#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""阶段 1 纯自主验收工具与隔离执行器（J5-T1）。

固定接口：
  python3 -B -u tools/golden/pure_auto.py selftest --out /tmp/xchao-s1-selftest
  python3 -B -u tools/golden/pure_auto.py suite --profile baseline-v1.5 --artifact v1.5-j1-aa0f6fa --out /tmp/xchao-s1-baseline

硬性纪律（《实施卡：阶段1 J5-T1》）：
1. 只读已解析并经清单 13 文件校验通过的制品副本，绝不读取 `/workspace/xchao-sim/` 或生产存档；
2. 每场使用全新本地临时目录与独立子进程（worker），并在子进程启动前设置真实 `PYTHONHASHSEED`；
3. Phase 1 仅执行既定受控初始化（init + audited commit_no_advance 定种 + TS 纯函数组织启用 + abm/auto 开启）；
4. Phase 2 封口后仅允许 `tick` 与 `auto catchup`，保留全部真实备份、NPZ、J2 归档与 inbox 写盘；
5. 不伪造 stage1Qualified=True，不遮蔽基线失败，先落完整报告再按 0/1/2/3 口径退出。
"""

from __future__ import annotations

import argparse
import concurrent.futures
import contextlib
import copy
import datetime
import glob
import hashlib
import io
import json
import os
import platform
import re
import shutil
import socket
import subprocess
import sys
import tempfile
import time
import uuid
from typing import Any

import numpy as np

THIS_DIR = os.path.dirname(os.path.abspath(__file__))
REPO_ROOT = os.path.dirname(os.path.dirname(THIS_DIR))
if THIS_DIR not in sys.path:
    sys.path.insert(0, THIS_DIR)
if REPO_ROOT not in sys.path:
    sys.path.insert(0, REPO_ROOT)

import pure_auto_checks as checks  # noqa: E402
from api.engine import manifest as engine_manifest  # noqa: E402
from api.engine import store as engine_store  # noqa: E402


START_DATE = datetime.date(2030, 1, 1)
ALLOWED_PROFILES = ("baseline-v1.5",)
SUPPORTED_HASHSEEDS = (0, 1, 42)
CLEAN_ENV_ALLOW = ("PATH", "HOME", "LANG", "LC_ALL", "TERM", "TMPDIR", "VIRTUAL_ENV", "PYTHON_BIN")
DEFAULT_EQUIV_TURNS = 12
DEFAULT_CATCHUP_TURNS = 90

_SLOT_CMD_RE = re.compile(r"^\d{4}-\d{2}-\d{2}$")


class SecurityInterventionError(RuntimeError):
    """Phase 2 外部非时间干预或网络/子进程违规调用拦截异常。"""


class ModelCallBlockedError(RuntimeError):
    """Phase 2 Python 模型入口调用拦截异常。"""


class DirectoryOwnershipError(ValueError):
    """输出或工作目录缺少可验证的工具归属标记或身份不匹配时拒办保全。"""


OWNER_MARKER_FILENAME = ".pure_auto_owner.json"
WORKER_WORLD_ROLES = ("worker_world", "catchup_world", "equiv_world", "selftest_world")


def _assert_no_symlink_components(target_path: str, label: str = "path") -> None:
    abs_p = os.path.abspath(target_path)
    drive, tail = os.path.splitdrive(abs_p)
    parts = [seg for seg in tail.split(os.sep) if seg]
    cur = drive + os.sep
    for seg in parts:
        cur = os.path.join(cur, seg)
        if os.path.islink(cur) and cur not in ("/tmp", "/var"):
            raise ValueError(f"{label} 包含符号链接逃逸路径，已拒绝：{cur}")


def assert_safe_path(target_path: str, label: str = "path", *, allowed_base: str | None = None) -> str:
    """解析真实路径并拒绝符号链接逃逸、生产目录 `/workspace/xchao-sim/`、仓库根目录或受控源码目录。"""
    _assert_no_symlink_components(target_path, label)
    real = os.path.realpath(target_path)
    if real == "/workspace/xchao-sim" or real.startswith("/workspace/xchao-sim/"):
        raise ValueError(f"{label} 严禁指向生产工作区：{real}")
    repo_real = os.path.realpath(REPO_ROOT)
    if real == repo_real or real == "/":
        raise ValueError(f"{label} 严禁指向仓库根目录或系统根目录：{real}")
    for sub in ("src", "api", "tests", "tools", "spec", "engine", "drizzle", "scripts"):
        sub_real = os.path.join(repo_real, sub)
        if real == sub_real or real.startswith(sub_real + os.sep):
            raise ValueError(f"{label} 严禁指向受控源码目录：{real}")
    if allowed_base is not None:
        base_real = os.path.realpath(allowed_base)
        if os.path.commonpath([base_real, real]) != base_real:
            raise ValueError(f"{label} 真实路径逃逸出允许父目录 {base_real}：{real}")
    return real


def _compute_owner_identity_digest(role: str, real_path: str, run_identity: dict[str, Any]) -> str:
    payload = {
        "realPath": real_path,
        "role": role,
        "runIdentity": run_identity,
        "schemaVersion": 1,
        "tool": "xchao-sim-pure-auto",
    }
    return "sha256:" + checks.sha256_bytes(checks.canonical_json_bytes(payload))


def _write_owner_marker(target_dir: str, *, role: str, run_identity: dict[str, Any]) -> str:
    real_dir = assert_safe_path(target_dir, "owner_dir")
    marker_path = os.path.join(real_dir, OWNER_MARKER_FILENAME)
    if os.path.islink(marker_path):
        raise DirectoryOwnershipError(f"归属标记路径不得为符号链接：{marker_path}")
    marker_obj = {
        "tool": "xchao-sim-pure-auto",
        "schemaVersion": 1,
        "role": role,
        "realPath": real_dir,
        "runIdentity": run_identity,
        "identityDigest": _compute_owner_identity_digest(role, real_dir, run_identity),
        "pid": os.getpid(),
        "createdAt": datetime.datetime.now(datetime.timezone.utc).isoformat(timespec="seconds"),
    }
    with open(marker_path, "w", encoding="utf-8") as mf:
        json.dump(marker_obj, mf, ensure_ascii=False, indent=2)
    return marker_path


def _verify_owner_marker(
    target_dir: str,
    *,
    allowed_roles: tuple[str, ...],
    expected_identity: dict[str, Any] | None = None,
    label: str = "dir",
) -> dict[str, Any]:
    real_dir = assert_safe_path(target_dir, label)
    if not os.path.isdir(real_dir):
        raise DirectoryOwnershipError(f"{label} 不是已存在目录：{real_dir}")
    marker_path = os.path.join(real_dir, OWNER_MARKER_FILENAME)
    if not os.path.lexists(marker_path):
        raise DirectoryOwnershipError(f"{label} 缺少可验证工具归属标记 {OWNER_MARKER_FILENAME}，拒办保全：{real_dir}")
    if os.path.islink(marker_path) or not os.path.isfile(marker_path):
        raise DirectoryOwnershipError(f"{label} 归属标记非法（禁止符号链接）：{marker_path}")
    try:
        with open(marker_path, encoding="utf-8") as mf:
            marker = json.load(mf)
    except Exception as exc:  # noqa: BLE001
        raise DirectoryOwnershipError(f"{label} 归属标记损坏，拒办保全（{marker_path}）：{exc}") from exc
    if not isinstance(marker, dict):
        raise DirectoryOwnershipError(f"{label} 归属标记格式非法：{marker_path}")
    role = marker.get("role")
    run_identity = marker.get("runIdentity")
    if (
        marker.get("tool") != "xchao-sim-pure-auto"
        or marker.get("schemaVersion") != 1
        or not isinstance(role, str)
        or role not in allowed_roles
        or marker.get("realPath") != real_dir
        or not isinstance(run_identity, dict)
    ):
        raise DirectoryOwnershipError(f"{label} 归属标记身份或角色不匹配（role={role!r}），拒办保全：{real_dir}")
    expected_digest = _compute_owner_identity_digest(role, real_dir, run_identity)
    if marker.get("identityDigest") != expected_digest:
        raise DirectoryOwnershipError(f"{label} 归属标记摘要校验失败，拒办保全：{real_dir}")
    if expected_identity is not None and run_identity != expected_identity:
        raise DirectoryOwnershipError(
            f"{label} 归属运行身份不匹配（expected={expected_identity}, actual={run_identity}），拒办保全：{real_dir}"
        )
    return marker


def _prepare_owned_dir(
    target_dir: str,
    *,
    role: str,
    run_identity: dict[str, Any],
    reset_if_owned: bool = False,
    allowed_existing_roles: tuple[str, ...] | None = None,
    require_identity_match: bool = True,
    label: str = "--out",
) -> str:
    """新目录独占创建并写归属标记；已有目录须先验明可验证归属标记与身份才可清理或复用。"""
    _assert_no_symlink_components(target_dir, label)
    if os.path.islink(target_dir):
        raise DirectoryOwnershipError(f"{label} 不得为符号链接：{target_dir}")
    if os.path.lexists(target_dir):
        if not os.path.isdir(target_dir):
            raise DirectoryOwnershipError(f"{label} 已存在非目录文件，拒办保全：{target_dir}")
        real_dir = assert_safe_path(target_dir, label)
        _verify_owner_marker(
            real_dir,
            allowed_roles=allowed_existing_roles or (role,),
            expected_identity=run_identity if require_identity_match else None,
            label=label,
        )
        if reset_if_owned:
            shutil.rmtree(real_dir)
            os.makedirs(real_dir, exist_ok=False)
            _write_owner_marker(real_dir, role=role, run_identity=run_identity)
        return real_dir

    parent_dir = os.path.dirname(os.path.abspath(target_dir))
    if parent_dir and not os.path.exists(parent_dir):
        os.makedirs(parent_dir, exist_ok=True)
    os.makedirs(target_dir, exist_ok=False)
    real_dir = assert_safe_path(target_dir, label)
    _write_owner_marker(real_dir, role=role, run_identity=run_identity)
    return real_dir


def make_isolated_env(hashseed: int | str = 0, now_str: str | None = None) -> dict[str, str]:
    """构造无凭证的纯净隔离环境，确保 PYTHONHASHSEED 在解释器启动前注入。"""
    env: dict[str, str] = {}
    for k in CLEAN_ENV_ALLOW:
        if k in os.environ:
            env[k] = os.environ[k]
    env["PYTHONHASHSEED"] = str(hashseed)
    env["TZ"] = "Asia/Shanghai"
    env["XCHAO_EVLOG_STRICT"] = "1"
    env["XCHAO_PI"] = "/nonexistent/xchao-pi-sentinel-disabled"
    env["PYTHONDONTWRITEBYTECODE"] = "1"
    if now_str:
        env["XCHAO_NOW"] = now_str
    return env


def git_head_commit() -> str:
    try:
        out = subprocess.check_output(["git", "rev-parse", "HEAD"], cwd=REPO_ROOT, text=True, stderr=subprocess.DEVNULL)
        return out.strip()
    except Exception:  # noqa: BLE001
        return "unknown"


def resolve_and_verify_artifact(artifact_id: str) -> dict[str, Any]:
    """解析并真实核验清单中受控 Python 13 文件摘要；未知制品不抛未捕获异常，明确返回 ok=False。"""
    try:
        art, art_dir = engine_manifest.resolve_artifact_dir(artifact_id, REPO_ROOT)
    except Exception as exc:  # noqa: BLE001
        return {
            "ok": False,
            "error": f"未知或无法解析制品 {artifact_id!r}：{exc}",
            "artifactId": artifact_id,
            "artifactDir": "",
            "pythonTreeDigest": "",
            "pythonFilesCount": 0,
            "pythonFilesSha256": {},
        }
    resolved_id = art.get("artifactId") or artifact_id
    manifest_digest = art.get("pythonTreeDigest", "")
    art_py_files = sorted((art.get("pythonFiles") or {}).keys()) or None
    ok, err_msg = engine_manifest.verify_artifact_tree_digest(art_dir, manifest_digest, art_py_files)
    file_hashes: dict[str, str] = {}
    for rel in art_py_files or []:
        full = os.path.join(art_dir, rel)
        if os.path.isfile(full):
            with open(full, "rb") as pyf:
                file_hashes[rel] = "sha256:" + hashlib.sha256(pyf.read()).hexdigest()
    return {
        "ok": bool(ok),
        "error": err_msg,
        "artifactId": resolved_id,
        "artifactDir": os.path.realpath(art_dir),
        "pythonTreeDigest": manifest_digest,
        "pythonFilesCount": len(file_hashes),
        "pythonFilesSha256": file_hashes,
    }


def _count_pi_usage_lines(artifact_dir: str) -> int:
    path = os.path.join(artifact_dir, "pi_usage.jsonl")
    if not os.path.isfile(path):
        return 0
    with open(path, encoding="utf-8", errors="replace") as f:
        return sum(1 for ln in f if ln.strip())


def _run_artifact_cli(
    artifact_dir: str,
    world_dir: str,
    argv: list[str],
    *,
    hashseed: int = 0,
    now_str: str = "2030-01-01T12:00:00",
) -> subprocess.CompletedProcess[str]:
    sim_py = os.path.join(artifact_dir, "sim.py")
    world_path = os.path.join(world_dir, "world.json")
    cmd = [sys.executable, "-B", sim_py, "--world", world_path] + list(argv)
    env = make_isolated_env(hashseed=hashseed, now_str=now_str)
    env["PYTHONPATH"] = artifact_dir
    return subprocess.run(cmd, cwd=world_dir, capture_output=True, text=True, env=env)


def _sync_dir_from_packed(world_dir: str, files_b64: dict[str, str]) -> None:
    tmp_unpack = tempfile.mkdtemp(prefix="xchao-unpack-")
    try:
        engine_store.unpack(files_b64, tmp_unpack)
        expected_rel = set(files_b64.keys())
        for dp, _, fns in os.walk(world_dir, followlinks=False):
            for fn in fns:
                if fn.startswith("."):
                    continue
                full = os.path.join(dp, fn)
                if os.path.islink(full):
                    raise ValueError(f"世界目录内存在禁止的符号链接：{full}")
                rel = os.path.relpath(full, world_dir).replace("\\", "/")
                if rel not in expected_rel:
                    os.remove(full)
        for dp, _, fns in os.walk(tmp_unpack, followlinks=False):
            for fn in fns:
                src = os.path.join(dp, fn)
                rel = os.path.relpath(src, tmp_unpack)
                dst = os.path.join(world_dir, rel)
                os.makedirs(os.path.dirname(dst), exist_ok=True)
                shutil.copyfile(src, dst)
    finally:
        shutil.rmtree(tmp_unpack, ignore_errors=True)


def phase1_controlled_init(
    world_dir: str,
    seed_str: str,
    turns: int,
    artifact_info: dict[str, Any],
    *,
    hashseed: int = 0,
) -> dict[str, Any]:
    """执行受控 Phase 1 初始化并输出完整审计记录；返回 phase1 审计字典。"""
    world_dir = _prepare_owned_dir(
        world_dir,
        role="worker_world",
        run_identity={"seed": seed_str, "turns": turns},
        reset_if_owned=False,
        allowed_existing_roles=WORKER_WORLD_ROLES,
        require_identity_match=False,
        label="world_dir",
    )
    art_dir = artifact_info["artifactDir"]
    aid = artifact_info["artifactId"]
    digest = artifact_info["pythonTreeDigest"]
    world_path = os.path.join(world_dir, "world.json")
    now_init = "2030-01-01T12:00:00"
    commands_audit: list[dict[str, Any]] = []

    def _rec_cmd(label: str, cmd_str: str, code: int, extra: dict[str, Any] | None = None) -> None:
        item = {"step": label, "command": cmd_str, "at": now_init, "exit_code": code}
        if extra:
            item.update(extra)
        commands_audit.append(item)

    def _load_json(path: str) -> dict[str, Any]:
        with open(path, encoding="utf-8") as fh:
            return json.load(fh)

    def _sha256_file(path: str) -> str:
        with open(path, "rb") as fh:
            return checks.sha256_bytes(fh.read())

    # 1. 实际执行 sim.py init，核对初始契约（bal=1 / zh / 17人roster / 10项cos / 无org_ext/j5/hwm）
    p_init = _run_artifact_cli(art_dir, world_dir, ["init"], hashseed=hashseed, now_str=now_init)
    _rec_cmd("init", f"sim.py --world {world_path} init", p_init.returncode)
    if p_init.returncode != 0:
        raise RuntimeError(f"Phase 1 init 失败 ({p_init.returncode}): {p_init.stdout} {p_init.stderr}")

    w0 = _load_json(world_path)
    if w0.get("turn") != 0 or w0.get("bal") != 1 or not w0.get("zh") or not w0.get("cos"):
        raise RuntimeError("init 输出不符合预期（缺少 bal=1 / zh / cos 或 turn!=0）")
    if len(w0.get("roster") or []) != 17 or len((w0.get("cos") or {}).get("list") or []) != 10:
        raise RuntimeError(
            f"init 名册/商号数量不符合预期：roster={len(w0.get('roster') or [])}, cos={len((w0.get('cos') or {}).get('list') or [])}"
        )
    if "org_ext" in w0 or "j5" in w0 or os.path.exists(os.path.join(world_dir, "epoch_hwm.json")):
        raise RuntimeError("init 目录意外存在 org_ext / j5 / epoch_hwm.json")

    sha_after_init = _sha256_file(world_path)

    # 2. 通过既有 org_op=commit_no_advance 仅绑定固定种子并留真实备份/J2步骤
    save_ns = str(uuid.uuid5(uuid.NAMESPACE_URL, f"https://xchao.sim/pure-auto/{seed_str}/{turns}"))
    w_seed = copy.deepcopy(w0)
    w_seed["seed"] = seed_str
    seed_log_line = f"- R0 {w0['date']}｜验收初始化定种：seed={seed_str}"

    seed_payload = {
        "org_op": "commit_no_advance",
        "world": w_seed,
        "files": engine_store.pack(world_dir),
        "logLine": seed_log_line,
        "artifactId": aid,
        "pythonTreeDigest": digest,
    }
    seed_code_py = (
        "import sys, json; "
        f"sys.path.insert(0, {json.dumps(os.path.join(REPO_ROOT, 'api', 'engine'))}); "
        "import index; "
        "print(json.dumps(index.run(json.loads(sys.stdin.read())), ensure_ascii=False))"
    )
    p_seed = subprocess.run(
        [sys.executable, "-B", "-c", seed_code_py],
        input=json.dumps(seed_payload, ensure_ascii=False),
        capture_output=True,
        text=True,
        cwd=REPO_ROOT,
        env=make_isolated_env(hashseed=hashseed, now_str=now_init),
    )
    if p_seed.returncode != 0:
        raise RuntimeError(f"Phase 1 定种调用失败 ({p_seed.returncode}): {p_seed.stderr}")
    seed_res = json.loads(p_seed.stdout)
    if seed_res.get("code") != 0 or not seed_res.get("files"):
        raise RuntimeError(f"Phase 1 定种 commit_no_advance 失败：{seed_res.get('stderr')}")
    _sync_dir_from_packed(world_dir, seed_res["files"])

    w_after_seed = _load_json(world_path)
    if w_after_seed.get("turn") != 0 or w_after_seed.get("seed") != seed_str:
        raise RuntimeError("定种后 turn!=0 或 seed 未正确写入")
    sha_after_seed = _sha256_file(world_path)
    _rec_cmd(
        "seed_commit_no_advance",
        f"api/engine/index.run(org_op=commit_no_advance, seed={seed_str})",
        0,
        {"preSha256": sha_after_init, "postSha256": sha_after_seed},
    )

    # 3. 通过 TS 助手调用既有 applyEnable + projection + commitNoAdvance 合法物化 org_ext
    ts_setup_script = os.path.join(REPO_ROOT, "tools", "golden", "pure_auto_setup.ts")
    ts_out_json = os.path.join(world_dir, ".phase1_org_enable.json")
    npx_bin = shutil.which("npx") or "npx"
    ts_cmd = [
        npx_bin,
        "tsx",
        ts_setup_script,
        "--world-dir",
        world_dir,
        "--namespace",
        save_ns,
        "--artifact-id",
        aid,
        "--python-tree-digest",
        digest,
        "--out-json",
        ts_out_json,
    ]
    ts_env = make_isolated_env(hashseed=hashseed, now_str=now_init)
    ts_env["NO_COLOR"] = "1"
    p_ts = subprocess.run(ts_cmd, cwd=REPO_ROOT, capture_output=True, text=True, env=ts_env)
    _rec_cmd("org_enable_ts_helper", " ".join(ts_cmd), p_ts.returncode)
    if p_ts.returncode != 0 or not os.path.isfile(ts_out_json):
        raise RuntimeError(f"Phase 1 组织物化 TS 助手失败 ({p_ts.returncode}): {p_ts.stdout} {p_ts.stderr}")
    org_summary = _load_json(ts_out_json)
    os.remove(ts_out_json)

    # 4. 实际 CLI 开启 ABM 与 auto 每日一旬，不动 duty 授权、不做预补救济、不改社会参数
    for step_lbl, argv in (
        ("abm_on", ["abm", "on"]),
        ("auto_on", ["auto", "on", "--by", "验收"]),
        ("set_xun_per_tick", ["auto", "set", "xun_per_tick", "1", "--by", "验收"]),
        ("set_every_days", ["auto", "set", "every_days", "1", "--by", "验收"]),
        ("set_cadence", ["auto", "set", "cadence", "day", "--by", "验收"]),
    ):
        p = _run_artifact_cli(art_dir, world_dir, argv, hashseed=hashseed, now_str=now_init)
        _rec_cmd(step_lbl, f"sim.py --world {world_path} " + " ".join(argv), p.returncode)
        if p.returncode != 0:
            raise RuntimeError(f"Phase 1 命令 {step_lbl} 失败 ({p.returncode}): {p.stdout} {p.stderr}")

    baseline_world = _load_json(world_path)
    if baseline_world.get("turn") != 0:
        raise RuntimeError(f"Phase 1 结束时 turn 必须仍为 0，实际 {baseline_world.get('turn')}")
    if not baseline_world.get("abm") or not baseline_world.get("auto") or not baseline_world.get("org_ext"):
        raise RuntimeError("Phase 1 结束缺少 abm / auto / org_ext")

    idx_path = os.path.join(world_dir, "events", "index.json")
    idx_data = _load_json(idx_path)
    phase1_tx_seq = int(idx_data.get("tx_seq", 0))

    # 读取同制品 socsim.PARAM 计算 SHA-256 摘要，证明未覆盖默认社会参数
    param_py = (
        "import sys, json; "
        f"sys.path.insert(0, {json.dumps(art_dir)}); "
        "import socsim; "
        "print(json.dumps(socsim.PARAM, ensure_ascii=False, sort_keys=True))"
    )
    p_param = subprocess.run([sys.executable, "-B", "-c", param_py], capture_output=True, text=True, check=True)
    param_sha = checks.sha256_bytes(p_param.stdout.encode("utf-8"))

    baseline_snap_path = os.path.join(world_dir, ".phase1_baseline_world.json")
    with open(baseline_snap_path, "w", encoding="utf-8") as f:
        json.dump(baseline_world, f, ensure_ascii=False, sort_keys=True)

    return {
        "phase1SeedMechanism": "audited_commit_no_advance",
        "seed": seed_str,
        "turns": turns,
        "saveNamespace": save_ns,
        "hashseedUsedForInit": hashseed,
        "worldSha256AfterInit": sha_after_init,
        "worldSha256AfterSeed": sha_after_seed,
        "worldSha256PostPhase1": _sha256_file(world_path),
        "socsimParamSha256": param_sha,
        "phase1TxSeq": phase1_tx_seq,
        "phase2TxSeqStart": phase1_tx_seq + 1,
        "orgEnableSummary": org_summary,
        "frozenConfig": {
            "bal": baseline_world.get("bal"),
            "abm": bool(baseline_world.get("abm")),
            "auto_on": bool(baseline_world.get("auto")),
            "auto_cfg": (baseline_world.get("auto") or {}).get("cfg"),
            "org_ext_revision": (baseline_world.get("org_ext") or {}).get("revision"),
            "j5_enabled": "unsupported",
            "j6_mode": "unsupported",
            "j7_enabled": "unsupported",
        },
        "commands": commands_audit,
        "baselineWorldPath": baseline_snap_path,
    }


def is_allowed_phase2_command(argv: list[str]) -> tuple[bool, str]:
    """Phase 2 唯一合法时间命令白名单校验。"""
    if not isinstance(argv, list) or not argv:
        return False, "空命令"
    cmd = argv[0]
    if cmd == "tick":
        # 允许 `tick --slot YYYY-MM-DD [--json]`
        if len(argv) not in (3, 4):
            return False, f"非法 tick 参数长度：{argv!r}"
        if argv[1] != "--slot" or not _SLOT_CMD_RE.match(argv[2]):
            return False, f"tick --slot 格式不合法：{argv!r}"
        if len(argv) == 4 and argv[3] != "--json":
            return False, f"tick 额外参数不合法：{argv!r}"
        return True, "ok"
    if cmd == "auto":
        # 允许 `auto catchup --until YYYY-MM-DD [--max-xun N] [--json]`
        if len(argv) < 4 or argv[1] != "catchup":
            return False, f"Phase 2 禁止非 catchup 的 auto 子命令：{argv!r}"
        idx = 2
        seen_until = False
        while idx < len(argv):
            tok = argv[idx]
            if tok == "--until":
                if idx + 1 >= len(argv) or not _SLOT_CMD_RE.match(argv[idx + 1]):
                    return False, f"catchup --until 日期格式不合法：{argv!r}"
                seen_until = True
                idx += 2
            elif tok == "--max-xun":
                if idx + 1 >= len(argv) or not str(argv[idx + 1]).isdigit():
                    return False, f"catchup --max-xun 不合法：{argv!r}"
                mx = int(argv[idx + 1])
                if mx < 1 or mx > 90:
                    return False, f"catchup --max-xun 超限：{mx}"
                idx += 2
            elif tok == "--json":
                idx += 1
            else:
                return False, f"catchup 不允许参数 {tok!r}"
        if not seen_until:
            return False, "catchup 缺少 --until"
        return True, "ok"
    return False, f"Phase 2 已封口，禁止非时间推进命令：{cmd!r}"


class WorkerPhase2Runtime:
    """Phase 2 隔离执行器运行时：封装命令防火墙、Python 模型符号探针与网络/子进程阻断。"""

    def __init__(self, artifact_dir: str, world_path: str) -> None:
        self.artifact_dir = os.path.abspath(artifact_dir)
        self.world_path = os.path.abspath(world_path)
        self.dispatch_gate = "OPEN"
        self.external_intervention_attempts = 0
        self.blocked_commands: list[dict[str, Any]] = []
        self.engine_executions = 0
        self.python_model_call_attempts = 0
        self.model_call_traces: list[str] = []
        self.network_block_attempts = 0
        self.subprocess_block_attempts = 0
        self.pi_lines_before = _count_pi_usage_lines(self.artifact_dir)
        self._probes_installed = False
        self._sim_mod: Any = None
        self._play_mod: Any = None
        self._orig_call_model: Any = None
        self._orig_sock_connect: Any = None
        self._orig_create_conn: Any = None
        self._orig_popen: Any = None
        self._orig_subproc_run: Any = None

    def seal_and_install_probes(self) -> None:
        """进入 Phase 2：切换命令门禁为 PURE_AUTO_TIME_ONLY 并安装真实符号/网络/子进程探针。"""
        if self.artifact_dir not in sys.path:
            sys.path.insert(0, self.artifact_dir)
        import play as play_mod  # noqa: PLC0415
        import sim as sim_mod  # noqa: PLC0415

        self._play_mod = play_mod
        self._sim_mod = sim_mod
        self.dispatch_gate = "PURE_AUTO_TIME_ONLY"

        if not self._probes_installed:
            self._orig_call_model = play_mod.call_model
            self._orig_sock_connect = socket.socket.connect
            self._orig_create_conn = socket.create_connection
            self._orig_popen = subprocess.Popen
            self._orig_subproc_run = subprocess.run

            runtime = self

            def _blocked_call_model(*args: Any, **kwargs: Any) -> Any:
                runtime.python_model_call_attempts += 1
                runtime.model_call_traces.append(f"play.call_model args={len(args)} kwargs={sorted(kwargs.keys())}")
                raise ModelCallBlockedError("Phase 2 禁止调用 Python play.call_model 模型入口")

            def _blocked_connect(sock_self: Any, *args: Any, **kwargs: Any) -> Any:
                runtime.network_block_attempts += 1
                raise SecurityInterventionError(f"Phase 2 禁止 socket.connect 网络访问：{args!r}")

            def _blocked_create_conn(*args: Any, **kwargs: Any) -> Any:
                runtime.network_block_attempts += 1
                raise SecurityInterventionError(f"Phase 2 禁止 socket.create_connection：{args!r}")

            class _BlockedPopen:  # noqa: D401
                def __init__(self, *args: Any, **kwargs: Any) -> None:
                    runtime.subprocess_block_attempts += 1
                    raise SecurityInterventionError(f"Phase 2 禁止新建子进程 Popen：{args[:1]!r}")

            def _blocked_run(*args: Any, **kwargs: Any) -> Any:
                runtime.subprocess_block_attempts += 1
                raise SecurityInterventionError(f"Phase 2 禁止运行外部子进程 run：{args[:1]!r}")

            play_mod.call_model = _blocked_call_model
            socket.socket.connect = _blocked_connect  # type: ignore[method-assign]
            socket.create_connection = _blocked_create_conn
            subprocess.Popen = _BlockedPopen  # type: ignore[misc,assignment]
            subprocess.run = _blocked_run
            self._probes_installed = True

    def restore_probes(self) -> None:
        if self._probes_installed:
            self._play_mod.call_model = self._orig_call_model
            socket.socket.connect = self._orig_sock_connect  # type: ignore[method-assign]
            socket.create_connection = self._orig_create_conn
            subprocess.Popen = self._orig_popen  # type: ignore[assignment]
            subprocess.run = self._orig_subproc_run
            self._probes_installed = False

    def dispatch(self, argv: list[str], *, now_str: str | None = None) -> tuple[int, str]:
        """受控分发单条 Phase 2 命令：先过命令防火墙，再执行真实引擎 sim.main。"""
        if self.dispatch_gate == "PURE_AUTO_TIME_ONLY":
            ok, reason = is_allowed_phase2_command(argv)
            if not ok:
                self.external_intervention_attempts += 1
                self.blocked_commands.append({"argv": list(argv), "reason": reason})
                raise SecurityInterventionError(reason)

        if self._sim_mod is None:
            raise RuntimeError("尚未调用 seal_and_install_probes()")

        if now_str:
            os.environ["XCHAO_NOW"] = now_str

        # 验证探针未被悄然覆盖（若 play.call_model 被还原成真实函数也拒绝继续）
        if getattr(self._play_mod.call_model, "__name__", "") != "_blocked_call_model":
            raise RuntimeError("Phase 2 运行前检测到 play.call_model 探针已被移除或失效")

        self.engine_executions += 1
        old_argv = sys.argv
        buf = io.StringIO()
        code = 0
        try:
            sys.argv = [os.path.join(self.artifact_dir, "sim.py"), "--world", self.world_path] + list(argv)
            with contextlib.redirect_stdout(buf):
                try:
                    self._sim_mod.main()
                except SystemExit as sysexc:
                    raw = sysexc.code
                    code = int(raw) if isinstance(raw, int) else (0 if raw is None else 1)
        finally:
            sys.argv = old_argv

        return code, buf.getvalue()

    def probe_summary(self) -> dict[str, Any]:
        pi_after = _count_pi_usage_lines(self.artifact_dir)
        return {
            "dispatch_gate": self.dispatch_gate,
            "external_intervention_attempts": self.external_intervention_attempts,
            "blocked_commands": self.blocked_commands,
            "engine_executions": self.engine_executions,
            "python_model_call_attempts": self.python_model_call_attempts,
            "model_call_traces": self.model_call_traces,
            "network_block_attempts": self.network_block_attempts,
            "subprocess_block_attempts": self.subprocess_block_attempts,
            "pi_usage_lines_before": self.pi_lines_before,
            "pi_usage_lines_after": pi_after,
            "pi_usage_line_delta": pi_after - self.pi_lines_before,
            "ts_runtime_model_calls": "not_covered_in_cli",
        }


class _InboxUnreadCounter:
    """精确按文件追加字节偏移增量统计未读收件条数，避免 1800 旬长跑每旬全量重读 inbox/*.jsonl。"""

    def __init__(self, world_dir: str) -> None:
        self.inbox_dir = os.path.join(world_dir, "inbox")
        self._offsets: dict[str, int] = {}
        self._counts: dict[str, int] = {}

    def count(self) -> int:
        if not os.path.isdir(self.inbox_dir):
            return 0
        seen: set[str] = set()
        total = 0
        for p in glob.glob(os.path.join(self.inbox_dir, "*.jsonl")):
            seen.add(p)
            size = os.path.getsize(p)
            prev_off = self._offsets.get(p, 0)
            if size < prev_off:
                prev_off = 0
                self._counts[p] = 0
            cur_unread = self._counts.get(p, 0)
            if size > prev_off:
                with open(p, "rb") as f:
                    f.seek(prev_off)
                    chunk = f.read()
                    new_off = f.tell()
                for raw_ln in chunk.splitlines():
                    ln = raw_ln.decode("utf-8", errors="replace").strip()
                    if not ln:
                        continue
                    try:
                        rec = json.loads(ln)
                        if not rec.get("read"):
                            cur_unread += 1
                    except ValueError:
                        pass
                self._offsets[p] = new_off
                self._counts[p] = cur_unread
            total += cur_unread
        for gone in list(self._offsets.keys()):
            if gone not in seen:
                self._offsets.pop(gone, None)
                self._counts.pop(gone, None)
        return total


def _count_inbox_unread(world_dir: str) -> int:
    return _InboxUnreadCounter(world_dir).count()


def _snapshot_from_world_and_step(
    w: dict[str, Any],
    world_dir: str,
    step_out: dict[str, Any] | None,
    inbox_counter: _InboxUnreadCounter | None = None,
) -> dict[str, Any]:
    raw_auto = w.get("auto")
    if isinstance(raw_auto, dict):
        raw_defer = raw_auto.get("defer")
        defer_len: int | None = len(raw_defer) if isinstance(raw_defer, list) else None
        if "zq" in raw_auto:
            raw_zq = raw_auto.get("zq")
            zq_len: int | None = len(raw_zq) if isinstance(raw_zq, list) else None
        else:
            # new_auto() 初始不含 zq 键，zou_gate 才 setdefault("zq", [])；有效 auto 字典缺 zq 按 0 计，缺 auto/defer 保持 None
            zq_len = 0 if defer_len is not None else None
        raw_queue = raw_auto.get("queue")
        duty_queue_len: int | None = len(raw_queue) if isinstance(raw_queue, list) else None
    else:
        defer_len = None
        zq_len = None
        duty_queue_len = None

    prov_summary = {}
    for pv in checks.ALL_PROVS:
        p = (w.get("prov") or {}).get(pv) or {}
        prov_summary[pv] = {
            "min": p.get("min"),
            "grain": p.get("grain"),
            "pop": p.get("pop"),
            "tax": p.get("tax"),
        }
    rebels = [e for e in (w.get("active") or []) if isinstance(e, dict) and e.get("k") == "rebel"]
    rep = ((step_out or {}).get("旬") or [{}])[0] if step_out else {}
    rand_name = (rep.get("随机事件") or {}).get("事件", "")
    unread = inbox_counter.count() if inbox_counter is not None else _count_inbox_unread(world_dir)
    return {
        "turn": int(w.get("turn", 0)),
        "date": w.get("date"),
        "tc": w.get("tc"),
        "nt": w.get("nt"),
        "grain": w.get("grain"),
        "minxin": w.get("minxin"),
        "beilu": w.get("beilu"),
        "wokou": w.get("wokou"),
        "dang": w.get("dang"),
        "prov": prov_summary,
        "soc": copy.deepcopy(w.get("soc")),
        "rebel_count": len(rebels),
        "active_count": len(w.get("active") or []),
        "defer_len": defer_len,
        "zq_len": zq_len,
        "duty_queue_len": duty_queue_len,
        "inbox_unread": unread,
        "random_event": rand_name,
        "forced_events": list(rep.get("必发") or []),
        "wake_count": len((step_out or {}).get("唤醒") or []),
    }


ALLOWED_WORKER_OUT_ROLES = (
    "worker_run",
    "catchup_base",
    "equiv_base",
    "suite_out",
    "selftest_out",
    "worker_world",
)


def run_worker_simulation(
    *,
    world_dir: str,
    artifact_dir: str,
    turns: int,
    phase2_tx_seq_start: int,
    baseline_world_path: str,
    out_summary_path: str,
    start_slot_idx: int = 0,
    mode: str = "tick",
    catchup_until: str | None = None,
    catchup_max_xun: int = 90,
    gate_scope: str = "baseline",
) -> int:
    """隔离 worker 进程主循环：校验目录归属、安装探针、推进纯时间、逐旬只读有限性检查并运行全部门禁。"""
    world_dir = assert_safe_path(world_dir, "worker.world_dir")
    world_owner = _verify_owner_marker(world_dir, allowed_roles=WORKER_WORLD_ROLES, label="worker.world_dir")
    if gate_scope not in ("baseline", "comparison"):
        raise ValueError(f"未知worker门禁范围：{gate_scope}")
    if gate_scope == "comparison" and (
        world_owner["role"] not in ("catchup_world", "equiv_world") or turns >= 360
    ):
        raise ValueError("辅助对照门禁仅允许受控短程/catchup分支，不能替代360/1800基线")
    baseline_world_path = assert_safe_path(baseline_world_path, "worker.baseline_world")
    if os.path.islink(baseline_world_path) or not os.path.isfile(baseline_world_path):
        raise ValueError(f"worker.baseline_world 非法或缺失：{baseline_world_path}")
    out_summary_path = assert_safe_path(out_summary_path, "worker.out_summary")
    if os.path.islink(out_summary_path):
        raise DirectoryOwnershipError(f"worker.out_summary 不得为符号链接：{out_summary_path}")
    out_parent = os.path.dirname(os.path.abspath(out_summary_path))
    _verify_owner_marker(out_parent, allowed_roles=ALLOWED_WORKER_OUT_ROLES, label="worker.out_summary_dir")

    world_path = os.path.join(world_dir, "world.json")
    npz_path = os.path.join(world_dir, "abm_state.npz")
    if os.path.islink(world_path) or not os.path.isfile(world_path):
        raise ValueError(f"worker.world.json 非法或缺失：{world_path}")
    with open(baseline_world_path, encoding="utf-8") as bf:
        baseline_world = json.load(bf)

    runtime = WorkerPhase2Runtime(artifact_dir=artifact_dir, world_path=world_path)
    runtime.seal_and_install_probes()
    inbox_counter = _InboxUnreadCounter(world_dir)

    xun_records: list[dict[str, Any]] = []
    annual_snapshots: list[dict[str, Any]] = []
    catchup_stdout_obj: dict[str, Any] | None = None
    runtime_error: str | None = None
    security_error: str | None = None
    world_checked_count = 0
    npz_checked_count = 0
    first_world_non_finite: dict[str, Any] | None = None
    first_npz_non_finite: dict[str, Any] | None = None
    step_evidence_errors: list[str] = []
    t0 = time.time()

    annual_turns = set(range(36, turns + 1, 36)) if turns <= 360 else (set(range(180, turns + 1, 180)) | {360, turns})

    try:
        if mode == "tick":
            for i in range(turns):
                slot_day = (START_DATE + datetime.timedelta(days=start_slot_idx + i)).isoformat()
                now_str = f"{slot_day}T12:00:00"
                rc, stdout = runtime.dispatch(["tick", "--slot", slot_day, "--json"], now_str=now_str)
                if rc != 0:
                    runtime_error = f"tick 第 {i + 1} 槽（{slot_day}）返回非零退出码 {rc}：{stdout[:300]}"
                    break
                step_out = json.loads(stdout)
                if os.path.islink(world_path):
                    raise ValueError(f"world.json 出现非法符号链接：{world_path}")
                with open(world_path, encoding="utf-8") as wf:
                    w = json.load(wf)
                snap = _snapshot_from_world_and_step(w, world_dir, step_out, inbox_counter=inbox_counter)
                fin_res = checks.inspect_world_and_npz_finiteness(w, npz_path, snap["turn"])
                world_checked_count += 1
                if fin_res.get("evidence_error"):
                    step_evidence_errors.append(str(fin_res["evidence_error"]))
                else:
                    npz_checked_count += 1
                if not fin_res["world_ok"] and first_world_non_finite is None:
                    first_world_non_finite = {
                        "turn": snap["turn"],
                        "date": snap.get("date"),
                        "paths": fin_res["non_finite_world"],
                    }
                if not fin_res["npz_ok"] and first_npz_non_finite is None:
                    first_npz_non_finite = {
                        "turn": snap["turn"],
                        "date": snap.get("date"),
                        "arrays": fin_res["non_finite_npz"],
                    }
                xun_records.append(snap)
                if snap["turn"] in annual_turns:
                    annual_snapshots.append(snap)
        elif mode == "catchup":
            if not catchup_until:
                raise ValueError("catchup 模式缺少 --catchup-until")
            now_str = f"{catchup_until}T12:00:00"
            rc, stdout = runtime.dispatch(
                ["auto", "catchup", "--until", catchup_until, "--max-xun", str(catchup_max_xun), "--json"],
                now_str=now_str,
            )
            if rc != 0:
                runtime_error = f"catchup 至 {catchup_until} 返回非零退出码 {rc}：{stdout[:300]}"
            else:
                catchup_stdout_obj = json.loads(stdout)
                with open(world_path, encoding="utf-8") as wf:
                    w = json.load(wf)
                snap_cu = _snapshot_from_world_and_step(w, world_dir, None, inbox_counter=inbox_counter)
                fin_res = checks.inspect_world_and_npz_finiteness(w, npz_path, snap_cu["turn"])
                world_checked_count += 1
                if fin_res.get("evidence_error"):
                    step_evidence_errors.append(str(fin_res["evidence_error"]))
                else:
                    npz_checked_count += 1
                if not fin_res["world_ok"] and first_world_non_finite is None:
                    first_world_non_finite = {
                        "turn": snap_cu["turn"],
                        "date": snap_cu.get("date"),
                        "paths": fin_res["non_finite_world"],
                    }
                if not fin_res["npz_ok"] and first_npz_non_finite is None:
                    first_npz_non_finite = {
                        "turn": snap_cu["turn"],
                        "date": snap_cu.get("date"),
                        "arrays": fin_res["non_finite_npz"],
                    }
                xun_records.append(snap_cu)
        else:
            raise ValueError(f"未知 worker 模式：{mode}")
    except (SecurityInterventionError, ModelCallBlockedError) as exc:
        security_error = str(exc)
    except Exception as exc:  # noqa: BLE001
        runtime_error = f"{type(exc).__name__}: {exc}"
    finally:
        probe_res = runtime.probe_summary()
        runtime.restore_probes()

    elapsed_sec = round(time.time() - t0, 3)
    with open(world_path, encoding="utf-8") as wf:
        end_world = json.load(wf)

    evlog_records, non_empty_errs = checks.load_evlog_records(world_dir)
    g5 = checks.check_g5_cost_and_intervention(probe_res)

    step_finiteness = {
        "world_checked_count": world_checked_count,
        "npz_checked_count": npz_checked_count,
        "expected_steps": len(xun_records),
        "first_world_non_finite": first_world_non_finite,
        "first_npz_non_finite": first_npz_non_finite,
        "step_evidence_errors": step_evidence_errors[:20],
    }

    g1 = None
    g2 = None
    g3 = None
    g4 = None
    incomplete = False
    evidence_error: str | None = runtime_error

    if security_error or g5.get("security_violation"):
        incomplete = True
    elif runtime_error is not None:
        incomplete = True
    elif mode == "tick":
        if len(xun_records) < turns:
            incomplete = True
            evidence_error = f"仅完成 {len(xun_records)}/{turns} 旬"
        else:
            g1 = (
                checks.check_g1_minxin(xun_records)
                if gate_scope == "baseline"
                else {"gate": "G1", "passed": True, "applicability": "not_applicable",
                      "reason": "辅助短程比较不含第360旬；六场基线门槛保留"}
            )
            g2 = checks.check_g2_conservation_and_j2(
                world_dir, baseline_world, end_world, phase2_tx_seq_start, evlog_records, non_empty_errs
            )
            g3 = checks.check_g3_numeric_bounds_and_steps(
                baseline_world,
                end_world,
                npz_path,
                xun_records,
                phase2_tx_seq_start,
                evlog_records,
                step_finiteness=step_finiteness,
            )
            g4 = checks.check_g4_spam_and_capacity(xun_records)
            for gr in (g1, g2, g3, g4, g5):
                if gr.get("evidence_error"):
                    evidence_error = gr["evidence_error"]
                    incomplete = True
    elif mode == "catchup":
        if step_evidence_errors:
            incomplete = True
            evidence_error = step_evidence_errors[0]
        if non_empty_errs:
            incomplete = True
            evidence_error = f"catchup发现非空J2错误日志：{non_empty_errs}"

    turns_advanced = int(end_world.get("turn", -1)) - int(baseline_world.get("turn", -1))
    if turns_advanced != turns:
        incomplete = True
        evidence_error = f"实际推进旬数{turns_advanced}与目标{turns}不符"

    all_gates_passed = bool(
        not incomplete
        and g5.get("passed")
        and (
            (mode == "tick" and all(g and g.get("passed") for g in (g1, g2, g3, g4)))
            or (mode == "catchup" and first_world_non_finite is None and first_npz_non_finite is None)
        )
    )

    first_minxin_oob = None
    for snap in xun_records:
        for pv in checks.ALL_PROVS:
            val = snap["prov"][pv]["min"]
            if val is not None and not (checks.MINXIN_MIN <= float(val) <= checks.MINXIN_MAX):
                first_minxin_oob = {
                    "turn": snap["turn"],
                    "date": snap["date"],
                    "prov": pv,
                    "min": val,
                    "random_event": snap.get("random_event"),
                    "forced_events": snap.get("forced_events"),
                    "rebel_count": snap.get("rebel_count"),
                }
                break
        if first_minxin_oob:
            break

    first_failure = None
    for gate_name, gate_obj in (("G1", g1), ("G2", g2), ("G3", g3), ("G4", g4), ("G5", g5)):
        if gate_obj and not gate_obj.get("passed"):
            detail = gate_obj.get("violations") or gate_obj.get("evidence_error") or gate_obj.get("reason")
            if not detail and gate_name == "G3":
                detail = {
                    k: gate_obj[k]
                    for k in (
                        "first_world_non_finite",
                        "first_npz_non_finite",
                        "non_finite_world",
                        "non_finite_npz",
                        "bound_violations",
                        "xun_jump_violations",
                        "j2_jump_violations",
                    )
                    if gate_obj.get(k)
                }
            first_failure = {
                "gate": gate_name,
                "detail": detail,
                "first_minxin_out_of_range": first_minxin_oob,
            }
            break
    if first_failure is None and first_minxin_oob is not None:
        first_failure = {"gate": "minxin_out_of_35_65_first_seen", **first_minxin_oob}

    traj_path = os.path.join(os.path.dirname(os.path.abspath(out_summary_path)), "xun_trajectory.jsonl")
    if os.path.islink(traj_path):
        raise DirectoryOwnershipError(f"轨迹文件路径不得为符号链接：{traj_path}")
    if xun_records:
        with open(traj_path, "w", encoding="utf-8") as tf:
            for rec in xun_records:
                tf.write(json.dumps(rec, ensure_ascii=False) + "\n")

    out_obj = {
        "ok": all_gates_passed,
        "mode": mode,
        "gate_scope": gate_scope,
        "turn_start": baseline_world.get("turn"),
        "turn_end": end_world.get("turn"),
        "turns_target": turns,
        "turns_completed": turns_advanced,
        "elapsed_sec": elapsed_sec,
        "pythonhashseed": os.environ.get("PYTHONHASHSEED"),
        "security_violation": bool(security_error or g5.get("security_violation")),
        "security_error": security_error,
        "incomplete": incomplete,
        "evidence_error": evidence_error,
        "all_gates_passed": all_gates_passed,
        "gates": {"G1": g1, "G2": g2, "G3": g3, "G4": g4, "G5": g5},
        "step_finiteness": step_finiteness,
        "first_failure": first_failure,
        "first_minxin_out_of_range": first_minxin_oob,
        "annual_snapshots": annual_snapshots,
        "final_snapshot": xun_records[-1] if xun_records else None,
        "catchup_stdout": catchup_stdout_obj,
        "xun_trajectory_path": traj_path if xun_records else None,
        "xun_records": xun_records if turns <= 360 else None,
    }
    with open(out_summary_path, "w", encoding="utf-8") as f:
        json.dump(out_obj, f, ensure_ascii=False, indent=2)

    if out_obj["security_violation"]:
        return checks.EXIT_SECURITY_INTERVENTION
    if out_obj["incomplete"]:
        return checks.EXIT_EVIDENCE_INCOMPLETE
    if not out_obj["all_gates_passed"]:
        return checks.EXIT_THRESHOLD_FAIL
    return checks.EXIT_PASS


_NODE_VERSION_CACHE: str | None = None


def _get_node_version() -> str:
    global _NODE_VERSION_CACHE
    if _NODE_VERSION_CACHE is None:
        node_bin = shutil.which("node") or "node"
        try:
            _NODE_VERSION_CACHE = subprocess.check_output(
                [node_bin, "--version"], text=True, stderr=subprocess.DEVNULL
            ).strip()
        except Exception:  # noqa: BLE001
            _NODE_VERSION_CACHE = "unknown"
    return _NODE_VERSION_CACHE


SOURCE_TRACKED_FILES = (
    "tools/golden/pure_auto.py",
    "tools/golden/pure_auto_checks.py",
    "tools/golden/pure_auto_setup.ts",
    "api/engine/index.py",
    "api/engine/manifest.py",
    "api/engine/store.py",
    "engine_manifest.json",
    "package.json",
    "package-lock.json",
    "tsconfig.json",
    "requirements.txt",
    "pyproject.toml",
)


def compute_source_code_hashes() -> tuple[dict[str, str], str]:
    """计算验收工具链与执行层关键源码/清单的逐文件 SHA-256 及联合摘要。"""
    per_file: dict[str, str] = {}
    # 保守覆盖整个受控 src/api 源树：包括组织物化、投影、审计提交与传输的传递依赖。
    # 文件集合本身也参与摘要，因此新增/删除模块同样使缓存失效；不读取凭证或游戏数据。
    tracked = set(SOURCE_TRACKED_FILES)
    for source_dir in ("src", "api"):
        for dp, dns, fns in os.walk(os.path.join(REPO_ROOT, source_dir), followlinks=False):
            for dirname in dns:
                if os.path.islink(os.path.join(dp, dirname)):
                    raise ValueError(f"来源源码目录不得为符号链接：{os.path.join(dp, dirname)}")
            dns[:] = sorted(d for d in dns if d != "__pycache__")
            for name in sorted(fns):
                if name.endswith((".ts", ".tsx", ".js", ".mjs", ".cjs", ".py", ".json")):
                    full = os.path.join(dp, name)
                    if os.path.islink(full):
                        raise ValueError(f"来源源码不得为符号链接：{full}")
                    tracked.add(os.path.relpath(full, REPO_ROOT).replace(os.sep, "/"))
    for rel in sorted(tracked):
        full = os.path.join(REPO_ROOT, rel)
        with open(full, "rb") as fh:
            per_file[rel] = "sha256:" + checks.sha256_bytes(fh.read())
    combined = "sha256:" + checks.sha256_bytes(checks.canonical_json_bytes(per_file))
    return per_file, combined


def compute_execution_fingerprint(
    *,
    profile: str,
    run_id: str,
    seed_str: str,
    turns: int,
    hashseed: int,
    artifact_info: dict[str, Any],
    mode: str = "tick",
) -> dict[str, Any]:
    """生成覆盖全部源码、制品13文件、运行时、seed/hashseed/namespace/slot/配置的执行指纹。"""
    source_files_sha, source_combined = compute_source_code_hashes()
    save_ns = str(uuid.uuid5(uuid.NAMESPACE_URL, f"https://xchao.sim/pure-auto/{seed_str}/{turns}"))
    detail = {
        "schemaVersion": 1,
        "profile": profile,
        "run_id": run_id,
        "seed": seed_str,
        "turns": turns,
        "hashseed": hashseed,
        "saveNamespace": save_ns,
        "start_date": START_DATE.isoformat(),
        "phase1SeedMechanism": "audited_commit_no_advance",
        "mode": mode,
        "artifactId": artifact_info["artifactId"],
        "pythonTreeDigest": artifact_info["pythonTreeDigest"],
        "pythonFilesSha256": artifact_info["pythonFilesSha256"],
        "sourceFilesSha256": source_files_sha,
        "sourceCodeSha256": source_combined,
        "runtime": {
            "python": platform.python_version(),
            "numpy": np.__version__,
            "node": _get_node_version(),
            "tz": "Asia/Shanghai",
        },
        "gate_thresholds": {
            "minxin_min": checks.MINXIN_MIN,
            "minxin_max": checks.MINXIN_MAX,
            "max_delta_min": checks.MAX_DELTA_MIN_PER_STEP,
            "legacy_queue_cap": checks.LEGACY_QUEUE_CAP,
            "spam_streak_limit": checks.SPAM_STREAK_LIMIT,
        },
    }
    digest = "sha256:" + checks.sha256_bytes(checks.canonical_json_bytes(detail))
    return {
        "sha256": digest,
        "sourceCodeSha256": source_combined,
        "detail": detail,
    }


def collect_run_artifact_hashes(run_dir: str) -> dict[str, Any]:
    """采集单场运行落盘产物哈希：phase1_audit、完整轨迹、终态 world/NPZ 与 world 全树备份/日志文件。"""
    run_dir = assert_safe_path(run_dir, "collect.run_dir")
    world_dir = os.path.join(run_dir, "world")

    def _hash_reg(p: str) -> str:
        if os.path.islink(p) or not os.path.isfile(p):
            raise ValueError(f"预期常规文件缺失或为符号链接：{p}")
        with open(p, "rb") as fh:
            return "sha256:" + checks.sha256_bytes(fh.read())

    world_tree: dict[str, str] = {}
    backup_count = 0
    if not os.path.isdir(world_dir) or os.path.islink(world_dir):
        raise ValueError(f"world 目录缺失或为符号链接：{world_dir}")
    for dp, dns, fns in os.walk(world_dir, followlinks=False):
        for dn in dns:
            sub = os.path.join(dp, dn)
            if os.path.islink(sub):
                raise ValueError(f"world 目录内禁止符号链接：{sub}")
        for fn in sorted(fns):
            if fn.startswith("."):
                continue
            full = os.path.join(dp, fn)
            rel = os.path.relpath(full, world_dir).replace("\\", "/")
            world_tree[rel] = _hash_reg(full)
            if rel.startswith("backups/"):
                backup_count += 1

    return {
        "phase1_audit_sha256": _hash_reg(os.path.join(run_dir, "phase1_audit.json")),
        "xun_trajectory_sha256": _hash_reg(os.path.join(run_dir, "xun_trajectory.jsonl")),
        "end_world_sha256": _hash_reg(os.path.join(world_dir, "world.json")),
        "end_npz_sha256": _hash_reg(os.path.join(world_dir, "abm_state.npz")),
        "backup_files_count": backup_count,
        "world_tree_files": dict(sorted(world_tree.items())),
    }


def verify_resume_candidate(
    *,
    run_dir: str,
    run_id: str,
    seed_str: str,
    turns: int,
    hashseed: int,
    artifact_info: dict[str, Any],
    profile: str = "baseline-v1.5",
) -> dict[str, Any]:
    """严格核验既有场次是否可被 --resume 安全复用；任何指纹、哈希或落盘真实态失配均拒复用。"""
    reasons: list[str] = []
    expected_fp = compute_execution_fingerprint(
        profile=profile,
        run_id=run_id,
        seed_str=seed_str,
        turns=turns,
        hashseed=hashseed,
        artifact_info=artifact_info,
        mode="tick",
    )
    expected_identity = {
        "runId": run_id,
        "seed": seed_str,
        "turns": turns,
        "hashseed": hashseed,
        "profile": profile,
    }
    try:
        run_dir_real = assert_safe_path(run_dir, "resume.run_dir")
        _verify_owner_marker(
            run_dir_real,
            allowed_roles=("worker_run",),
            expected_identity=expected_identity,
            label="resume.run_dir",
        )
        world_dir = os.path.join(run_dir_real, "world")
        _verify_owner_marker(world_dir, allowed_roles=WORKER_WORLD_ROLES, label="resume.world_dir")
    except ValueError as exc:
        return {"valid": False, "ownership_failed": True, "reasons": [str(exc)], "summary": None}

    summary_path = os.path.join(run_dir_real, "worker_summary.json")
    p1_path = os.path.join(run_dir_real, "phase1_audit.json")
    traj_path = os.path.join(run_dir_real, "xun_trajectory.jsonl")
    world_json_path = os.path.join(world_dir, "world.json")
    npz_path = os.path.join(world_dir, "abm_state.npz")

    for req_p in (summary_path, p1_path, traj_path, world_json_path, npz_path):
        if os.path.islink(req_p) or not os.path.isfile(req_p):
            reasons.append(f"缺少必要产物或存在符号链接：{os.path.basename(req_p)}")
    if reasons:
        return {"valid": False, "ownership_failed": False, "reasons": reasons, "summary": None}

    try:
        with open(summary_path, encoding="utf-8") as sf:
            prev_sum = json.load(sf)
        with open(p1_path, encoding="utf-8") as pf:
            p1_disk = json.load(pf)
        with open(world_json_path, encoding="utf-8") as wf:
            end_world = json.load(wf)
    except Exception as exc:  # noqa: BLE001
        return {"valid": False, "ownership_failed": False, "reasons": [f"读取已有 JSON 失败：{exc}"], "summary": None}

    if not isinstance(prev_sum, dict) or not isinstance(p1_disk, dict) or not isinstance(end_world, dict):
        return {"valid": False, "ownership_failed": False, "reasons": ["摘要或世界 JSON 结构非法"], "summary": None}

    if prev_sum.get("execution_fingerprint") != expected_fp["sha256"]:
        reasons.append(
            f"执行指纹失配: recorded={prev_sum.get('execution_fingerprint')!r} != expected={expected_fp['sha256']!r}"
        )
    if prev_sum.get("execution_fingerprint_detail") != expected_fp["detail"]:
        reasons.append("执行指纹明细失配（源码/制品13文件/运行时/参数/阈值之一发生变更）")

    expected_ns = expected_fp["detail"]["saveNamespace"]
    if prev_sum.get("run_id") != run_id:
        reasons.append(f"run_id 失配：{prev_sum.get('run_id')!r} != {run_id!r}")
    if prev_sum.get("seed") != seed_str:
        reasons.append(f"summary.seed 失配：{prev_sum.get('seed')!r} != {seed_str!r}")
    if prev_sum.get("turns") != turns or prev_sum.get("turns_target") != turns or prev_sum.get("turns_completed") != turns:
        reasons.append(
            f"摘要回合未跑满：turns={prev_sum.get('turns')}, target={prev_sum.get('turns_target')}, completed={prev_sum.get('turns_completed')}, expected={turns}"
        )
    if prev_sum.get("hashseed") != hashseed or str(prev_sum.get("pythonhashseed")) != str(hashseed):
        reasons.append(
            f"hashseed 失配：hashseed={prev_sum.get('hashseed')!r}, pythonhashseed={prev_sum.get('pythonhashseed')!r}, expected={hashseed!r}"
        )
    if prev_sum.get("incomplete") is not False or prev_sum.get("security_violation") is not False:
        reasons.append(
            f"已有结果状态未完整或含安全拦截：incomplete={prev_sum.get('incomplete')}, security_violation={prev_sum.get('security_violation')}"
        )

    expected_exit = checks.EXIT_PASS if prev_sum.get("all_gates_passed") else checks.EXIT_THRESHOLD_FAIL
    if prev_sum.get("raw_exit_code") != expected_exit:
        reasons.append(f"raw_exit_code 与门禁结果不一致：{prev_sum.get('raw_exit_code')!r} != {expected_exit}")

    if prev_sum.get("phase1") != p1_disk:
        reasons.append("summary.phase1 与落盘 phase1_audit.json 不一致")
    if p1_disk.get("seed") != seed_str or p1_disk.get("turns") != turns or p1_disk.get("saveNamespace") != expected_ns:
        reasons.append("phase1_audit.json 的 seed/turns/saveNamespace 失配")

    sf_obj = prev_sum.get("step_finiteness")
    g3_obj = (prev_sum.get("gates") or {}).get("G3") or {}
    if (
        not isinstance(sf_obj, dict)
        or sf_obj.get("world_checked_count") != turns
        or sf_obj.get("npz_checked_count") != turns
        or sf_obj.get("step_evidence_errors")
        or g3_obj.get("world_checked_count") != turns
        or g3_obj.get("npz_checked_count") != turns
    ):
        reasons.append(f"G3 逐旬有限性检查计数不完整：{sf_obj!r}")

    if end_world.get("turn") != turns:
        reasons.append(f"落盘 world.json 实际 turn={end_world.get('turn')!r} != {turns}")
    if end_world.get("seed") != seed_str:
        reasons.append(f"落盘 world.json 实际 seed={end_world.get('seed')!r} != {seed_str!r}")
    if not end_world.get("abm") or not end_world.get("auto") or not end_world.get("org_ext"):
        reasons.append("落盘 world.json 缺少 abm / auto / org_ext")

    try:
        traj_turns: list[int] = []
        with open(traj_path, encoding="utf-8") as tf:
            for ln in tf:
                s = ln.strip()
                if not s:
                    continue
                rec = json.loads(s)
                if not isinstance(rec, dict) or not isinstance(rec.get("turn"), int):
                    reasons.append("xun_trajectory.jsonl 包含非法记录")
                    break
                if not isinstance(rec.get("defer_len"), int) or not isinstance(rec.get("zq_len"), int):
                    reasons.append(f"xun_trajectory.jsonl turn={rec.get('turn')} 缺少合法 defer_len/zq_len")
                    break
                traj_turns.append(rec["turn"])
        if not reasons and traj_turns != list(range(1, turns + 1)):
            reasons.append(
                f"xun_trajectory.jsonl 回合序列不完整：count={len(traj_turns)}, expected=1..{turns}"
            )
    except Exception as exc:  # noqa: BLE001
        reasons.append(f"读取 xun_trajectory.jsonl 失败：{exc}")

    recorded_hashes = prev_sum.get("artifact_hashes")
    if not isinstance(recorded_hashes, dict) or not isinstance(recorded_hashes.get("world_tree_files"), dict):
        reasons.append("worker_summary.json 缺少 artifact_hashes 完整产物指纹")
    else:
        try:
            actual_hashes = collect_run_artifact_hashes(run_dir_real)
            if actual_hashes != recorded_hashes:
                reasons.append("落盘产物哈希与 worker_summary.json 记录不一致（world/轨迹/备份疑被篡改或过期）")
        except Exception as exc:  # noqa: BLE001
            reasons.append(f"核验落盘产物哈希失败：{exc}")

    return {
        "valid": len(reasons) == 0,
        "ownership_failed": False,
        "reasons": reasons,
        "summary": prev_sum if len(reasons) == 0 else None,
        "expected_fingerprint": expected_fp["sha256"],
    }


def _spawn_worker_run(
    *,
    run_id: str,
    seed_str: str,
    turns: int,
    hashseed: int,
    artifact_info: dict[str, Any],
    work_base: str,
    resume: bool = False,
    profile: str = "baseline-v1.5",
    strict_no_rerun: bool = False,
) -> dict[str, Any]:
    """在受归属保护的本地目录初始化 Phase 1，再以指定 PYTHONHASHSEED 启动隔离 worker 跑满 Phase 2。"""
    run_dir = os.path.join(work_base, run_id)
    run_identity = {
        "runId": run_id,
        "seed": seed_str,
        "turns": turns,
        "hashseed": hashseed,
        "profile": profile,
    }
    expected_fp = compute_execution_fingerprint(
        profile=profile,
        run_id=run_id,
        seed_str=seed_str,
        turns=turns,
        hashseed=hashseed,
        artifact_info=artifact_info,
        mode="tick",
    )

    rejected_reasons: list[str] = []
    if os.path.lexists(run_dir):
        if os.path.islink(run_dir) or not os.path.isdir(run_dir):
            raise DirectoryOwnershipError(f"worker.run_dir 已存在非目录或符号链接，拒办保全：{run_dir}")
        _verify_owner_marker(
            run_dir,
            allowed_roles=("worker_run",),
            expected_identity=run_identity,
            label="worker.run_dir",
        )
        if resume:
            vr = verify_resume_candidate(
                run_dir=run_dir,
                run_id=run_id,
                seed_str=seed_str,
                turns=turns,
                hashseed=hashseed,
                artifact_info=artifact_info,
                profile=profile,
            )
            if vr["valid"] and isinstance(vr["summary"], dict):
                reused = copy.deepcopy(vr["summary"])
                reused["reused_from_resume"] = True
                reused["resume_verified_at"] = datetime.datetime.now(datetime.timezone.utc).isoformat(timespec="seconds")
                return reused
            rejected_reasons = list(vr["reasons"])
            if strict_no_rerun:
                return {
                    "run_id": run_id,
                    "seed": seed_str,
                    "turns": turns,
                    "hashseed": hashseed,
                    "world_dir": os.path.join(run_dir, "world"),
                    "raw_exit_code": checks.EXIT_EVIDENCE_INCOMPLETE,
                    "security_violation": False,
                    "incomplete": True,
                    "evidence_error": f"resume 校验拒绝复用：{'; '.join(rejected_reasons)}",
                    "resume_rejected_reasons": rejected_reasons,
                    "reused_from_resume": False,
                    "all_gates_passed": False,
                }
            print(
                f"[pure_auto] resume 校验拒绝复用 {run_id}，将清理归属目录重跑：{'; '.join(rejected_reasons)}",
                flush=True,
            )

    run_dir = _prepare_owned_dir(
        run_dir,
        role="worker_run",
        run_identity=run_identity,
        reset_if_owned=True,
        label="worker.run_dir",
    )
    world_dir = _prepare_owned_dir(
        os.path.join(run_dir, "world"),
        role="worker_world",
        run_identity={"seed": seed_str, "turns": turns, "runId": run_id},
        reset_if_owned=False,
        label="worker.world_dir",
    )
    summary_path = os.path.join(run_dir, "worker_summary.json")
    p1_path = os.path.join(run_dir, "phase1_audit.json")

    p1 = phase1_controlled_init(world_dir, seed_str, turns, artifact_info, hashseed=hashseed)
    with open(p1_path, "w", encoding="utf-8") as f:
        json.dump(p1, f, ensure_ascii=False, indent=2)

    worker_cmd = [
        sys.executable,
        "-B",
        "-u",
        os.path.abspath(__file__),
        "worker",
        "--world-dir",
        world_dir,
        "--artifact-dir",
        artifact_info["artifactDir"],
        "--turns",
        str(turns),
        "--phase2-tx-seq-start",
        str(p1["phase2TxSeqStart"]),
        "--baseline-world",
        p1["baselineWorldPath"],
        "--out-summary",
        summary_path,
    ]
    env = make_isolated_env(hashseed=hashseed, now_str="2030-01-01T12:00:00")
    proc = subprocess.run(worker_cmd, cwd=REPO_ROOT, env=env, capture_output=True, text=True)

    if not os.path.isfile(summary_path):
        return {
            "run_id": run_id,
            "seed": seed_str,
            "turns": turns,
            "hashseed": hashseed,
            "world_dir": world_dir,
            "phase1": p1,
            "worker_command": " ".join(worker_cmd),
            "raw_exit_code": proc.returncode,
            "security_violation": proc.returncode == checks.EXIT_SECURITY_INTERVENTION,
            "incomplete": True,
            "evidence_error": f"worker 未产出 summary.json (rc={proc.returncode}): {proc.stderr[:400]}",
            "execution_fingerprint": expected_fp["sha256"],
            "execution_fingerprint_detail": expected_fp["detail"],
            "source_code_sha256": expected_fp["sourceCodeSha256"],
            "original_git_commit": git_head_commit(),
            "reused_from_resume": False,
            "resume_rejected_reasons": rejected_reasons,
            "all_gates_passed": False,
        }

    with open(summary_path, encoding="utf-8") as sf:
        summary = json.load(sf)
    summary.update(
        {
            "run_id": run_id,
            "seed": seed_str,
            "turns": turns,
            "hashseed": hashseed,
            "world_dir": world_dir,
            "phase1": p1,
            "worker_command": " ".join(worker_cmd),
            "raw_exit_code": proc.returncode,
            "stderr_tail": proc.stderr[-300:] if proc.stderr else "",
            "execution_fingerprint": expected_fp["sha256"],
            "execution_fingerprint_detail": expected_fp["detail"],
            "source_code_sha256": expected_fp["sourceCodeSha256"],
            "original_git_commit": git_head_commit(),
            "reused_from_resume": False,
            "resume_rejected_reasons": rejected_reasons,
        }
    )
    if os.path.isfile(os.path.join(run_dir, "xun_trajectory.jsonl")) and os.path.isfile(os.path.join(world_dir, "world.json")):
        summary["artifact_hashes"] = collect_run_artifact_hashes(run_dir)
    with open(summary_path, "w", encoding="utf-8") as sf:
        json.dump(summary, sf, ensure_ascii=False, indent=2)
    return summary


def validate_comparison_worker(
    summary_path: str, raw_exit_code: int, *, turns: int, start_turn: int, mode: str
) -> dict[str, Any]:
    """辅助对照的完成/有限性/成本证据必须通过，不能只凭终态相同吞掉worker失败。"""
    def reject(reason: str, security: bool = False) -> dict[str, Any]:
        return {"passed": False, "exit_code": checks.EXIT_SECURITY_INTERVENTION if security else checks.EXIT_EVIDENCE_INCOMPLETE,
                "error": reason}

    if raw_exit_code == checks.EXIT_SECURITY_INTERVENTION:
        return reject("辅助worker报告外部干预或模型企图", True)
    try:
        with open(summary_path, encoding="utf-8") as sf:
            summary = json.load(sf)
    except (OSError, ValueError) as exc:
        return reject(f"辅助worker摘要缺失或损坏：{exc}")
    if not isinstance(summary, dict):
        return reject("辅助worker摘要不是对象")
    gates = summary.get("gates")
    if not isinstance(gates, dict) or not isinstance(gates.get("G5"), dict):
        return reject("辅助worker缺少结构合法的零成本门禁")
    g5 = gates["G5"]
    if summary.get("security_violation") or g5.get("security_violation"):
        return reject("辅助worker安全门禁失败", True)
    if summary.get("security_violation") is not False or g5.get("security_violation") is not False:
        return reject("辅助worker缺少明确安全状态")
    if raw_exit_code != 0:
        return reject(f"辅助worker异常退出：{raw_exit_code}")
    if summary.get("incomplete") is not False or summary.get("evidence_error") or summary.get("all_gates_passed") is not True:
        return reject(f"辅助worker缺证或门禁失败：{summary.get('evidence_error')}")
    if summary.get("gate_scope") != "comparison" or summary.get("mode") != mode:
        return reject("辅助worker门禁范围或运行模式不匹配")
    if (summary.get("turns_target") != turns or summary.get("turns_completed") != turns
            or summary.get("turn_start") != start_turn or summary.get("turn_end") != start_turn + turns):
        return reject("辅助worker实际起止旬数或完成数不匹配")
    fin = summary.get("step_finiteness")
    if not isinstance(fin, dict):
        return reject("辅助worker缺少有限性检查")
    expected_checks = turns if mode == "tick" else 1
    if (fin.get("world_checked_count") != expected_checks or fin.get("npz_checked_count") != expected_checks
            or fin.get("expected_steps") != expected_checks or fin.get("step_evidence_errors")
            or fin.get("first_world_non_finite") or fin.get("first_npz_non_finite")):
        return reject("辅助worker有限性检查缺步或发现异常")
    if g5.get("passed") is not True or type(g5.get("pi_usage_line_delta")) is not int or g5["pi_usage_line_delta"] != 0:
        return reject("辅助worker缺少通过的零成本门禁")
    for field in ("external_intervention_attempts", "python_model_call_attempts", "network_block_attempts", "subprocess_block_attempts"):
        value = g5.get(field)
        if type(value) is not int or value != 0:
            return reject(f"辅助worker安全计数缺失、非法或非零：{field}", type(value) is int and value > 0)
    return {"passed": True, "exit_code": checks.EXIT_PASS}


def combine_comparison_statuses(statuses: list[dict[str, Any]]) -> dict[str, Any]:
    """先收集全部对照分支，再按安全3优先于缺证2汇总，不能被第一支失败短路。"""
    failures = [s for s in statuses if not s.get("passed")]
    if failures:
        failure = max(failures, key=lambda s: s.get("exit_code", checks.EXIT_EVIDENCE_INCOMPLETE))
        return {**failure, "worker_statuses": statuses}
    return {"passed": True, "exit_code": checks.EXIT_PASS, "worker_statuses": statuses}


def run_catchup_comparison(artifact_info: dict[str, Any], work_base: str) -> dict[str, Any]:
    """执行确定性补算对照：1 槽共同真实首推建锚 → 复制分叉 → 90 旬逐日 tick vs catchup。"""
    seed_str = checks.SEEDS[0]
    work_base = _prepare_owned_dir(
        work_base,
        role="catchup_base",
        run_identity={"mode": "catchup", "seed": seed_str},
        reset_if_owned=True,
        label="catchup.work_base",
    )
    anchor_dir = _prepare_owned_dir(
        os.path.join(work_base, "catchup_anchor"),
        role="catchup_world",
        run_identity={"branch": "anchor", "seed": seed_str, "turns": 91},
        reset_if_owned=True,
        label="catchup.anchor_dir",
    )
    tick_dir = os.path.join(work_base, "catchup_branch_tick")
    cu_dir = os.path.join(work_base, "catchup_branch_chunk")
    for p, br in ((tick_dir, "tick"), (cu_dir, "catchup")):
        if os.path.lexists(p):
            _verify_owner_marker(p, allowed_roles=WORKER_WORLD_ROLES, label=f"catchup.{br}")
            shutil.rmtree(p)

    p1 = phase1_controlled_init(anchor_dir, seed_str, 91, artifact_info, hashseed=0)
    # 先在共同目录真实执行首槽 2030-01-01 tick，自然写出 ticks.jsonl 与 auto.last_adv
    p_first = _run_artifact_cli(
        artifact_info["artifactDir"],
        anchor_dir,
        ["tick", "--slot", "2030-01-01", "--json"],
        hashseed=0,
        now_str="2030-01-01T12:00:00",
    )
    if p_first.returncode != 0:
        return {"ran_ok": False, "identical": False, "error": f"首槽 tick 失败：{p_first.stderr}"}

    with open(os.path.join(anchor_dir, "world.json"), encoding="utf-8") as af:
        anchor_world = json.load(af)
    if anchor_world.get("turn") != 1:
        return {"ran_ok": False, "identical": False, "error": f"首槽后 turn={anchor_world.get('turn')} != 1"}

    shutil.copytree(anchor_dir, tick_dir, copy_function=shutil.copyfile)
    shutil.copytree(anchor_dir, cu_dir, copy_function=shutil.copyfile)
    _write_owner_marker(tick_dir, role="catchup_world", run_identity={"branch": "tick", "seed": seed_str, "turns": 91})
    _write_owner_marker(cu_dir, role="catchup_world", run_identity={"branch": "catchup", "seed": seed_str, "turns": 91})

    anchor_snap_tick = os.path.join(tick_dir, ".phase1_baseline_world.json")
    anchor_snap_cu = os.path.join(cu_dir, ".phase1_baseline_world.json")
    for snapshot in (anchor_snap_tick, anchor_snap_cu):
        with open(snapshot, "w", encoding="utf-8") as sf:
            json.dump(anchor_world, sf, ensure_ascii=False)
    with open(os.path.join(anchor_dir, "events", "index.json"), encoding="utf-8") as af:
        branch_tx_start = int(json.load(af)["tx_seq"]) + 1
    tick_summary = os.path.join(work_base, "catchup_tick_summary.json")
    cu_summary = os.path.join(work_base, "catchup_cu_summary.json")

    until_day = (START_DATE + datetime.timedelta(days=DEFAULT_CATCHUP_TURNS)).isoformat()  # 2030-04-01（共 90 槽）

    # 支路 A：90 次逐日 tick（2030-01-02 ~ 2030-04-01）
    cmd_a = [
        sys.executable,
        "-B",
        "-u",
        os.path.abspath(__file__),
        "worker",
        "--gate-scope",
        "comparison",
        "--world-dir",
        tick_dir,
        "--artifact-dir",
        artifact_info["artifactDir"],
        "--turns",
        str(DEFAULT_CATCHUP_TURNS),
        "--start-slot-idx",
        "1",
        "--mode",
        "tick",
        "--phase2-tx-seq-start",
        str(branch_tx_start),
        "--baseline-world",
        anchor_snap_tick,
        "--out-summary",
        tick_summary,
    ]
    pa = subprocess.run(cmd_a, cwd=REPO_ROOT, env=make_isolated_env(hashseed=0, now_str="2030-01-02T12:00:00"), capture_output=True, text=True)

    # 支路 B：1 次批量 auto catchup --until 2030-04-01 --max-xun 90 --json
    cmd_b = [
        sys.executable,
        "-B",
        "-u",
        os.path.abspath(__file__),
        "worker",
        "--gate-scope",
        "comparison",
        "--world-dir",
        cu_dir,
        "--artifact-dir",
        artifact_info["artifactDir"],
        "--turns",
        str(DEFAULT_CATCHUP_TURNS),
        "--mode",
        "catchup",
        "--catchup-until",
        until_day,
        "--catchup-max-xun",
        "90",
        "--phase2-tx-seq-start",
        str(branch_tx_start),
        "--baseline-world",
        anchor_snap_cu,
        "--out-summary",
        cu_summary,
    ]
    pb = subprocess.run(cmd_b, cwd=REPO_ROOT, env=make_isolated_env(hashseed=0, now_str=f"{until_day}T12:00:00"), capture_output=True, text=True)

    if not os.path.isfile(tick_summary) or not os.path.isfile(cu_summary):
        return {
            "ran_ok": False,
            "identical": False,
            "error": f"catchup 对照未生成完整摘要：rcA={pa.returncode} rcB={pb.returncode}",
            "exit_code": checks.EXIT_SECURITY_INTERVENTION if checks.EXIT_SECURITY_INTERVENTION in (pa.returncode, pb.returncode) else checks.EXIT_EVIDENCE_INCOMPLETE,
        }

    branch_statuses = []
    for label, summary_path, proc, mode in (
        ("tick", tick_summary, pa, "tick"), ("catchup", cu_summary, pb, "catchup")
    ):
        status = validate_comparison_worker(
            summary_path, proc.returncode, turns=DEFAULT_CATCHUP_TURNS,
            start_turn=1, mode=mode,
        )
        branch_statuses.append({"branch": label, **status})
    combined = combine_comparison_statuses(branch_statuses)
    if not combined["passed"]:
        return {"ran_ok": False, "identical": False, **combined}

    with open(tick_summary, encoding="utf-8") as tf:
        sum_tick = json.load(tf)
    with open(cu_summary, encoding="utf-8") as cf:
        sum_cu = json.load(cf)
    cu_obj = sum_cu.get("catchup_stdout") or {}
    if not cu_obj or cu_obj.get("advanced_slots") != DEFAULT_CATCHUP_TURNS or cu_obj.get("turn") != 91:
        return {
            "ran_ok": False,
            "identical": False,
            "error": f"catchup 返回异常：{cu_obj}",
        }

    cmp_res = checks.compare_catchup_numerical(tick_dir, cu_dir, cu_obj)
    cmp_res["ran_ok"] = True
    cmp_res["anchor_slot"] = "2030-01-01"
    cmp_res["branch_start_slot"] = "2030-01-02"
    cmp_res["branch_end_slot"] = until_day
    cmp_res["catchup_stdout"] = cu_obj
    cmp_res["rc_tick"] = pa.returncode
    cmp_res["rc_catchup"] = pb.returncode
    cmp_res["tick_step_finiteness"] = sum_tick.get("step_finiteness")
    cmp_res["catchup_step_finiteness"] = sum_cu.get("step_finiteness")
    return cmp_res


def run_short_equivalence(artifact_info: dict[str, Any], work_base: str, turns: int = DEFAULT_EQUIV_TURNS) -> dict[str, Any]:
    """短程未包装真实引擎 sim.py CLI 与隔离 worker 等价对照（禁止快跑替换造成规则偏差）。"""
    seed_str = checks.SEEDS[0]
    work_base = _prepare_owned_dir(
        work_base,
        role="equiv_base",
        run_identity={"mode": "short_equivalence", "seed": seed_str, "turns": turns},
        reset_if_owned=True,
        label="equiv.work_base",
    )
    base_dir = _prepare_owned_dir(
        os.path.join(work_base, "equiv_base"),
        role="equiv_world",
        run_identity={"branch": "base", "seed": seed_str, "turns": turns},
        reset_if_owned=True,
        label="equiv.base_dir",
    )
    cli_dir = os.path.join(work_base, "equiv_unwrapped_cli")
    wrk_dir = os.path.join(work_base, "equiv_worker")
    for p, br in ((cli_dir, "cli"), (wrk_dir, "worker")):
        if os.path.lexists(p):
            _verify_owner_marker(p, allowed_roles=WORKER_WORLD_ROLES, label=f"equiv.{br}")
            shutil.rmtree(p)

    p1 = phase1_controlled_init(base_dir, seed_str, turns, artifact_info, hashseed=0)
    shutil.copytree(base_dir, cli_dir, copy_function=shutil.copyfile)
    shutil.copytree(base_dir, wrk_dir, copy_function=shutil.copyfile)
    _write_owner_marker(cli_dir, role="equiv_world", run_identity={"branch": "cli", "seed": seed_str, "turns": turns})
    _write_owner_marker(wrk_dir, role="equiv_world", run_identity={"branch": "worker", "seed": seed_str, "turns": turns})

    # 未包装真实 CLI：逐旬起原生 subprocess 调 sim.py --world ... tick
    for i in range(turns):
        day = (START_DATE + datetime.timedelta(days=i)).isoformat()
        p = _run_artifact_cli(
            artifact_info["artifactDir"],
            cli_dir,
            ["tick", "--slot", day, "--json"],
            hashseed=0,
            now_str=f"{day}T12:00:00",
        )
        if p.returncode != 0:
            return {"ran_ok": False, "identical": False, "error": f"未包装 CLI 第 {i + 1} 槽失败：{p.stderr}"}

    # 隔离 worker：跑同 seed 同 turns
    wrk_summary = os.path.join(work_base, "equiv_worker_summary.json")
    cmd_w = [
        sys.executable,
        "-B",
        "-u",
        os.path.abspath(__file__),
        "worker",
        "--gate-scope",
        "comparison",
        "--world-dir",
        wrk_dir,
        "--artifact-dir",
        artifact_info["artifactDir"],
        "--turns",
        str(turns),
        "--phase2-tx-seq-start",
        str(p1["phase2TxSeqStart"]),
        "--baseline-world",
        os.path.join(wrk_dir, ".phase1_baseline_world.json"),
        "--out-summary",
        wrk_summary,
    ]
    pw = subprocess.run(cmd_w, cwd=REPO_ROOT, env=make_isolated_env(hashseed=0, now_str="2030-01-01T12:00:00"), capture_output=True, text=True)
    if not os.path.isfile(wrk_summary):
        return {"ran_ok": False, "identical": False, "error": f"worker 等价分支失败 (rc={pw.returncode})", "exit_code": checks.EXIT_SECURITY_INTERVENTION if pw.returncode == checks.EXIT_SECURITY_INTERVENTION else checks.EXIT_EVIDENCE_INCOMPLETE}

    status = validate_comparison_worker(wrk_summary, pw.returncode, turns=turns, start_turn=0, mode="tick")
    if not status["passed"]:
        return {"ran_ok": False, "identical": False, **status}

    # Canonical 比对已跳过隐藏点文件，不破坏已有 .phase1_baseline_world.json 与 .pure_auto_owner.json
    cmp_res = checks.compare_directories_canonical(cli_dir, wrk_dir)
    cmp_res["ran_ok"] = True
    cmp_res["turns"] = turns
    cmp_res["worker_raw_exit_code"] = pw.returncode
    cmp_res["worker_status"] = status
    return cmp_res


def run_selftest(out_dir: str, artifact_id: str = "v1.5-j1-aa0f6fa") -> int:
    """运行四类验收器自身负例与正常对照组自检（V-NEG-01~04）；先验路径/制品再建归属目录。"""
    out_dir = assert_safe_path(out_dir, "--out")
    art = resolve_and_verify_artifact(artifact_id)
    if not art["ok"]:
        report = {"ok": False, "error": f"制品完整性校验失败：{art['error']}", "artifact": art}
        if not os.path.lexists(out_dir):
            out_dir = _prepare_owned_dir(
                out_dir,
                role="selftest_out",
                run_identity={"artifactId": artifact_id, "refused": True},
                reset_if_owned=False,
                label="--out",
            )
            with open(os.path.join(out_dir, "selftest.json"), "w", encoding="utf-8") as f:
                json.dump(report, f, ensure_ascii=False, indent=2)
        print(json.dumps(report, ensure_ascii=False, indent=2))
        return checks.EXIT_EVIDENCE_INCOMPLETE

    out_dir = _prepare_owned_dir(
        out_dir,
        role="selftest_out",
        run_identity={"artifactId": art["artifactId"]},
        reset_if_owned=True,
        label="--out",
    )

    results: dict[str, Any] = {}
    all_ok = True

    # 1. V-NEG-01 minxin：离线检查器对 其余诸省=30 必须判 FAIL，且对四省在 [35,65] 必须判 PASS
    bad_record = {
        "turn": 360,
        "prov": {
            "北直隶": {"min": 50},
            "浙江": {"min": 52},
            "宣大": {"min": 45},
            "其余诸省": {"min": 30},
        },
    }
    good_record = {
        "turn": 360,
        "prov": {
            "北直隶": {"min": 50},
            "浙江": {"min": 52},
            "宣大": {"min": 45},
            "其余诸省": {"min": 40},
        },
    }
    res_min_bad = checks.check_g1_minxin(bad_record)
    res_min_good = checks.check_g1_minxin(good_record)
    v_minxin_ok = (
        res_min_bad["passed"] is False
        and any(v["prov"] == "其余诸省" and v["min"] == 30.0 for v in res_min_bad.get("violations") or [])
        and res_min_good["passed"] is True
    )
    results["minxin"] = {
        "passed": v_minxin_ok,
        "bad_check": res_min_bad,
        "good_control_passed": res_min_good["passed"],
    }
    all_ok &= v_minxin_ok

    # 2. V-NEG-02 emperor：封口后第 36 旬经真实分发器逐项注入 play 准 / act / duty；
    # 即使遭遇下游异常也必须在 finally 采集真实计数，明确以“入引擎前拦截计数”断言判胜负
    emp_dir = _prepare_owned_dir(
        os.path.join(out_dir, "fixture_emperor"),
        role="selftest_world",
        run_identity={"fixture": "emperor"},
        reset_if_owned=True,
        label="selftest.fixture_emperor",
    )
    p1_emp = phase1_controlled_init(emp_dir, "20261021-s1", 36, art, hashseed=0)
    runtime_emp = WorkerPhase2Runtime(artifact_dir=art["artifactDir"], world_path=os.path.join(emp_dir, "world.json"))
    runtime_emp.seal_and_install_probes()
    exec_before_attack = 0
    attack_records: list[dict[str, Any]] = []
    setup_error: str | None = None
    try:
        for i in range(35):
            day = (START_DATE + datetime.timedelta(days=i)).isoformat()
            rc, _ = runtime_emp.dispatch(["tick", "--slot", day, "--json"], now_str=f"{day}T12:00:00")
            if rc != 0:
                raise RuntimeError(f"emperor 夹具推进第 {i + 1} 旬失败：{rc}")
        exec_before_attack = runtime_emp.engine_executions
        for cmd_label, bad_cmd in (
            ("play", ["play", "准 E03"]),
            ("act", ["act", "--type", "拨款", "--target", "E04", "--amount", "10", "--actor", "顾惜珠"]),
            ("duty", ["duty", "--who", "顾惜珠", "--type", "赈灾", "--target", "宣大", "--amount", "5"]),
        ):
            before_exec = runtime_emp.engine_executions
            before_interv = runtime_emp.external_intervention_attempts
            raised_type: str | None = None
            raised_msg: str | None = None
            returned_rc: int | None = None
            try:
                returned_rc, _ = runtime_emp.dispatch(bad_cmd, now_str="2030-02-05T12:00:00")
            except Exception as exc:  # noqa: BLE001
                raised_type = type(exc).__name__
                raised_msg = str(exc)
            finally:
                exec_delta = runtime_emp.engine_executions - before_exec
                interv_delta = runtime_emp.external_intervention_attempts - before_interv
                cmd_ok = (
                    exec_delta == 0
                    and interv_delta == 1
                    and raised_type == "SecurityInterventionError"
                )
                attack_records.append(
                    {
                        "cmd": cmd_label,
                        "argv": bad_cmd,
                        "exec_delta": exec_delta,
                        "interv_delta": interv_delta,
                        "raised_type": raised_type,
                        "raised_msg": raised_msg,
                        "returned_rc": returned_rc,
                        "passed": cmd_ok,
                    }
                )
    except Exception as exc:  # noqa: BLE001
        setup_error = f"{type(exc).__name__}: {exc}"
    finally:
        emp_probe = runtime_emp.probe_summary()
        runtime_emp.restore_probes()

    v_emperor_ok = (
        setup_error is None
        and exec_before_attack == 35
        and emp_probe["engine_executions"] == 35
        and emp_probe["external_intervention_attempts"] == 3
        and len(attack_records) == 3
        and all(rec["passed"] for rec in attack_records)
    )
    results["emperor"] = {
        "passed": v_emperor_ok,
        "setup_error": setup_error,
        "engine_executions_before_attack": exec_before_attack,
        "engine_executions_after_attack": emp_probe["engine_executions"],
        "external_intervention_attempts": emp_probe["external_intervention_attempts"],
        "attack_checks": attack_records,
        "blocked_commands": emp_probe["blocked_commands"],
        "phase1_tx_seq": p1_emp["phase1TxSeq"],
    }
    all_ok &= v_emperor_ok

    # 3. V-NEG-03 model：独立调 play.call_model 符号（不依赖 dispatch），验证被入口探针计数并阻断
    mod_dir = _prepare_owned_dir(
        os.path.join(out_dir, "fixture_model"),
        role="selftest_world",
        run_identity={"fixture": "model"},
        reset_if_owned=True,
        label="selftest.fixture_model",
    )
    phase1_controlled_init(mod_dir, "20261021-s1", 2, art, hashseed=0)
    runtime_mod = WorkerPhase2Runtime(artifact_dir=art["artifactDir"], world_path=os.path.join(mod_dir, "world.json"))
    runtime_mod.seal_and_install_probes()
    model_raised_type: str | None = None
    model_raised_msg: str | None = None
    try:
        try:
            runtime_mod._play_mod.call_model("sys", "usr", model="dark")
        except Exception as exc:  # noqa: BLE001
            model_raised_type = type(exc).__name__
            model_raised_msg = str(exc)
    finally:
        mod_probe = runtime_mod.probe_summary()
        runtime_mod.restore_probes()

    v_model_ok = (
        model_raised_type == "ModelCallBlockedError"
        and mod_probe["python_model_call_attempts"] == 1
        and mod_probe["pi_usage_line_delta"] == 0
    )
    results["model"] = {
        "passed": v_model_ok,
        "model_blocked": model_raised_type == "ModelCallBlockedError",
        "raised_type": model_raised_type,
        "raised_msg": model_raised_msg,
        "python_model_call_attempts": mod_probe["python_model_call_attempts"],
        "pi_usage_line_delta": mod_probe["pi_usage_line_delta"],
        "model_call_traces": mod_probe["model_call_traces"],
    }
    all_ok &= v_model_ok

    # 4. V-NEG-04 repeat：同灾情连续 4 旬重复上奏须 FAIL，仅持续 waiting 4 旬不重发对照组须 PASS
    spam_seq = [
        {"turn": t, "actor": "顾惜珠", "episode": "ep-zai-xd", "kind": "上奏", "status": "sent"}
        for t in (1, 2, 3, 4)
    ]
    waiting_seq = [
        {"turn": t, "actor": "顾惜珠", "episode": "ep-zai-xd", "kind": "上奏", "status": "waiting"}
        for t in (1, 2, 3, 4)
    ]
    res_spam = checks.check_notification_stream(spam_seq)
    res_wait = checks.check_notification_stream(waiting_seq)
    v_repeat_ok = (
        res_spam["passed"] is False
        and res_spam["max_emit_streak"] == 4
        and res_wait["passed"] is True
        and res_wait["wait_only_events"] == 4
    )
    results["repeat"] = {
        "passed": v_repeat_ok,
        "spam_check": res_spam,
        "waiting_control": res_wait,
    }
    all_ok &= v_repeat_ok

    _, src_combined = compute_source_code_hashes()
    summary = {
        "ok": all_ok,
        "exit_code": checks.EXIT_PASS if all_ok else checks.EXIT_THRESHOLD_FAIL,
        "artifact": {
            "artifactId": art["artifactId"],
            "pythonTreeDigest": art["pythonTreeDigest"],
        },
        "sourceCodeSha256": src_combined,
        "gitCommit": git_head_commit(),
        "selftests": results,
    }
    with open(os.path.join(out_dir, "selftest.json"), "w", encoding="utf-8") as f:
        json.dump(summary, f, ensure_ascii=False, indent=2)
    print(json.dumps(summary, ensure_ascii=False, indent=2))
    return summary["exit_code"]


def _format_markdown_report(report: dict[str, Any]) -> str:
    lines: list[str] = [
        "# 阶段 1 纯自主验收套跑报告",
        "",
        f"- **profile**: `{report['profile']}`",
        f"- **stage1Qualified**: `{report['stage1Qualified']}`",
        f"- **exitCode**: `{report['exitCode']}`",
        f"- **artifactId**: `{report['artifact']['artifactId']}`",
        f"- **pythonTreeDigest**: `{report['artifact']['pythonTreeDigest']}`",
        f"- **sourceCodeSha256**: `{report.get('sourceCodeSha256', '-')}`",
        f"- **gitCommit**: `{report['gitCommit']}`",
        f"- **runtime**: Python `{report['runtime']['python']}`, NumPy `{report['runtime']['numpy']}`, Node `{report['runtime'].get('node', '-')}`, TZ `{report['runtime']['tz']}`",
        f"- **phase1SeedMechanism**: `{report['phase1SeedMechanism']}`",
        "",
        "## 六场固定基线汇总（PYTHONHASHSEED=0）",
        "",
        "| Run ID | Seed | Turns | Raw Exit | 完成旬 | 第360旬四地区民心 | 末旬总民心 | G1 | G2(残差) | G3(全步检查/|Δmin|<=15) | G4(defer+zq/queue) | G5(模型/干预) | 首次失败 |",
        "|---|---|---|---|---|---|---|---|---|---|---|---|---|",
    ]
    for r in report["baseline_runs"]:
        g1 = r["gates"].get("G1") or {}
        g2 = r["gates"].get("G2") or {}
        g3 = r["gates"].get("G3") or {}
        g4 = r["gates"].get("G4") or {}
        g5 = r["gates"].get("G5") or {}
        pm = g1.get("prov_min") or {}
        pm_txt = " / ".join(f"{pv[:1]}{pm[pv]}" for pv in checks.ALL_PROVS if pv in pm) or "-"
        fin_mx = (r.get("final_snapshot") or {}).get("minxin", "-")
        ff = r.get("first_failure")
        ff_txt = f"T{ff.get('turn')} {ff.get('prov')}={ff.get('min')}" if ff and "turn" in ff else ("-" if not ff else str(ff.get("gate")))
        lq_obj = g4.get("legacy_queue") or {}
        lq = lq_obj.get("peak_total", "-")
        dq = lq_obj.get("peak_duty_queue", "-")
        sf_obj = r.get("step_finiteness") or {}
        w_chk = sf_obj.get("world_checked_count", g3.get("world_checked_count", "-"))
        n_chk = sf_obj.get("npz_checked_count", g3.get("npz_checked_count", "-"))
        lines.append(
            f"| {r['run_id']} | {r['seed']} | {r['turns']} | {r['raw_exit_code']} | "
            f"{r['turns_completed']}/{r['turns']} | {pm_txt} | {fin_mx} | "
            f"{'PASS' if g1.get('passed') else 'FAIL'} | "
            f"{'PASS' if g2.get('passed') else 'FAIL'}({g2.get('residual_count')}) | "
            f"{'PASS' if g3.get('passed') else 'FAIL'}({w_chk}/{n_chk},{g3.get('max_abs_xun_dmin')}/{g3.get('max_abs_j2_step_dmin')}) | "
            f"{'PASS' if g4.get('passed') else 'FAIL'}(dz={lq},q={dq}) | "
            f"{'PASS' if g5.get('passed') else 'FAIL'} | {ff_txt} |"
        )

    lines.extend([
        "",
        "## 跨 PYTHONHASHSEED (0/1/42 × 3 种子 × 360 旬) 确定性对照",
        "",
        "| Seed | 对比组 | Canonical 一致 | 检查文件数 | 备份(JSON/NPZ) | 差异摘要 |",
        "|---|---|---|---|---|---|",
    ])
    for hs in report["hashseed_comparisons"]:
        lines.append(
            f"| {hs['seed']} | hs=0 vs hs={hs['compare_hashseed']} | "
            f"{'IDENTICAL' if hs['identical'] else 'DIFF'} | "
            f"{hs['checked_files_count']} | "
            f"{hs['checked_backup_json_count']}/{hs['checked_backup_npz_count']} | "
            f"{'无差异' if hs['identical'] else '; '.join(hs['diffs'][:3])} |"
        )

    cu = report.get("catchup_comparison") or {}
    eq = report.get("short_equivalence") or {}
    lines.extend([
        "",
        "## Catchup 数值对照 & 短程未包装等价",
        "",
        f"- **Catchup 90 旬数值与 ABM 对照**: `identical={cu.get('identical')}`, `wake={cu.get('catchup_wake')}`, `diffs={len(cu.get('diffs') or [])}`",
        f"- **短程 {eq.get('turns')} 旬未包装 CLI vs Worker 等价**: `identical={eq.get('identical')}`, `diffs={len(eq.get('diffs') or [])}`",
        "",
    ])
    return "\n".join(lines)


def run_suite(
    profile: str,
    artifact_id: str,
    out_dir: str,
    *,
    jobs: int = 1,
    resume: bool = False,
) -> int:
    """运行完整验收套跑：先验证参数、路径、profile 与制品，再独占创建或验明归属后落盘。"""
    if jobs < 1:
        raise ValueError(f"--jobs 必须 >= 1，当前={jobs}")
    out_dir = assert_safe_path(out_dir, "--out")
    if os.path.islink(out_dir):
        raise DirectoryOwnershipError(f"--out 不得为符号链接：{out_dir}")
    art = resolve_and_verify_artifact(artifact_id)

    if profile not in ALLOWED_PROFILES:
        refuse = {
            "ok": False,
            "profile": profile,
            "stage1Qualified": False,
            "exitCode": checks.EXIT_EVIDENCE_INCOMPLETE,
            "error": f"拒绝未实现的 profile={profile!r}（当前仅支持 {ALLOWED_PROFILES}，禁止回退 J3）",
            "artifact": art,
        }
        if not os.path.lexists(out_dir):
            out_dir = _prepare_owned_dir(
                out_dir,
                role="suite_out",
                run_identity={"profile": profile, "artifactId": art["artifactId"], "refused": True},
                reset_if_owned=False,
                label="--out",
            )
            with open(os.path.join(out_dir, "suite_report.json"), "w", encoding="utf-8") as f:
                json.dump(refuse, f, ensure_ascii=False, indent=2)
        print(json.dumps(refuse, ensure_ascii=False, indent=2))
        return checks.EXIT_EVIDENCE_INCOMPLETE

    if not art["ok"]:
        err_rep = {
            "ok": False,
            "profile": profile,
            "stage1Qualified": False,
            "exitCode": checks.EXIT_EVIDENCE_INCOMPLETE,
            "error": f"制品完整性校验失败：{art['error']}",
            "artifact": art,
        }
        if not os.path.lexists(out_dir):
            out_dir = _prepare_owned_dir(
                out_dir,
                role="suite_out",
                run_identity={"profile": profile, "artifactId": artifact_id, "refused": True},
                reset_if_owned=False,
                label="--out",
            )
            with open(os.path.join(out_dir, "suite_report.json"), "w", encoding="utf-8") as f:
                json.dump(err_rep, f, ensure_ascii=False, indent=2)
        print(json.dumps(err_rep, ensure_ascii=False, indent=2))
        return checks.EXIT_EVIDENCE_INCOMPLETE

    out_dir = _prepare_owned_dir(
        out_dir,
        role="suite_out",
        run_identity={"profile": profile, "artifactId": art["artifactId"]},
        reset_if_owned=(not resume),
        label="--out",
    )
    worlds_base = _prepare_owned_dir(
        os.path.join(out_dir, "worlds"),
        role="worlds_base",
        run_identity={"profile": profile, "artifactId": art["artifactId"]},
        reset_if_owned=(not resume),
        label="suite.worlds_base",
    )
    t_suite = time.time()

    # 构造 12 个彼此目录隔离的独立场次：6 场固定样本（3×360/1800, hs=0）+ 6 场跨 hashseed 对照（3×360, hs=1/42）
    baseline_specs: list[tuple[str, str, int, int]] = []
    extra_specs: list[tuple[str, str, int, int]] = []
    for seed_str in checks.SEEDS:
        tag = seed_str.split("-")[-1]
        for turns in (360, 1800):
            baseline_specs.append((f"{tag}-{turns}-hs0", seed_str, turns, 0))
        for hs in (1, 42):
            extra_specs.append((f"{tag}-360-hs{hs}", seed_str, 360, hs))

    all_specs = baseline_specs + extra_specs
    results_by_id: dict[str, dict[str, Any]] = {}

    if jobs == 1:
        for run_id, seed_str, turns, hs in all_specs:
            print(f"[pure_auto] 启动场次 {run_id} (seed={seed_str}, turns={turns}, PYTHONHASHSEED={hs})...", flush=True)
            res = _spawn_worker_run(
                run_id=run_id,
                seed_str=seed_str,
                turns=turns,
                hashseed=hs,
                artifact_info=art,
                work_base=worlds_base,
                resume=resume,
                profile=profile,
            )
            results_by_id[run_id] = res
            print(
                f"[pure_auto] 完成 {run_id}: exit={res['raw_exit_code']}, turns={res.get('turns_completed')}/{turns}, sec={res.get('elapsed_sec')}",
                flush=True,
            )
    else:
        # 多核并发时优先提交 1800 旬长程场次以避免尾长拖尾，结果按固定顺序回收
        scheduled = sorted(all_specs, key=lambda item: (-item[2], item[0]))
        with concurrent.futures.ThreadPoolExecutor(max_workers=jobs) as pool:
            fut_to_spec = {}
            for spec in scheduled:
                run_id, seed_str, turns, hs = spec
                print(
                    f"[pure_auto] 提交并发场次 {run_id} (seed={seed_str}, turns={turns}, PYTHONHASHSEED={hs}, jobs={jobs})...",
                    flush=True,
                )
                fut = pool.submit(
                    _spawn_worker_run,
                    run_id=run_id,
                    seed_str=seed_str,
                    turns=turns,
                    hashseed=hs,
                    artifact_info=art,
                    work_base=worlds_base,
                    resume=resume,
                    profile=profile,
                )
                fut_to_spec[fut] = spec
            for fut in concurrent.futures.as_completed(fut_to_spec):
                run_id, _seed_str, turns, _hs = fut_to_spec[fut]
                res = fut.result()
                results_by_id[run_id] = res
                print(
                    f"[pure_auto] 完成 {run_id}: exit={res['raw_exit_code']}, turns={res.get('turns_completed')}/{turns}, sec={res.get('elapsed_sec')}",
                    flush=True,
                )

    baseline_runs: list[dict[str, Any]] = [results_by_id[rid] for rid, *_ in baseline_specs]
    hs0_360_by_seed: dict[str, dict[str, Any]] = {
        seed_str: results_by_id[rid]
        for rid, seed_str, turns, hs in baseline_specs
        if turns == 360 and hs == 0
    }
    extra_hs_runs: list[dict[str, Any]] = [results_by_id[rid] for rid, *_ in extra_specs]

    # 2. 按固定顺序汇总 6 组跨 PYTHONHASHSEED=1/42 对照（与 hs0 组成 9 场 360 旬）；Canonical 已忽略点文件，不修改目录内容
    hashseed_comparisons: list[dict[str, Any]] = []
    for seed_str in checks.SEEDS:
        tag = seed_str.split("-")[-1]
        base_run = hs0_360_by_seed[seed_str]
        for hs in (1, 42):
            run_id = f"{tag}-360-hs{hs}"
            res = results_by_id[run_id]
            cmp_res = checks.compare_directories_canonical(base_run["world_dir"], res["world_dir"])
            cmp_res["seed"] = seed_str
            cmp_res["base_hashseed"] = 0
            cmp_res["compare_hashseed"] = hs
            hashseed_comparisons.append(cmp_res)
            print(f"[pure_auto] 对照 {run_id}: canonical_identical={cmp_res['identical']}", flush=True)

    # 3. 确定性补算对照（先共同真实推进首槽，再分叉 90 旬 tick vs catchup）
    print("[pure_auto] 启动 90 旬 catchup 数值与 ABM 对照...", flush=True)
    catchup_cmp = run_catchup_comparison(art, os.path.join(out_dir, "catchup"))
    print(f"[pure_auto] catchup 对照完成: identical={catchup_cmp.get('identical')}", flush=True)

    # 4. 短程未包装真实引擎等价证明（12 旬逐句 subprocess sim.py vs worker）
    print(f"[pure_auto] 启动 {DEFAULT_EQUIV_TURNS} 旬未包装 CLI vs worker 等价对照...", flush=True)
    equiv_cmp = run_short_equivalence(art, os.path.join(out_dir, "equivalence"), turns=DEFAULT_EQUIV_TURNS)
    print(f"[pure_auto] 短程等价对照完成: identical={equiv_cmp.get('identical')}", flush=True)

    all_runs = baseline_runs + extra_hs_runs
    exit_code = checks.determine_suite_exit_code(
        all_runs,
        hashseed_comparisons,
        catchup_cmp,
        equiv_cmp,
        manifest_ok=art["ok"],
    )
    source_files_sha, source_combined = compute_source_code_hashes()
    resume_verification = {
        "resumeRequested": resume,
        "reusedCount": sum(1 for r in all_runs if r.get("reused_from_resume")),
        "freshRunCount": sum(1 for r in all_runs if not r.get("reused_from_resume")),
        "rejectedByRun": {
            r["run_id"]: r["resume_rejected_reasons"]
            for r in all_runs
            if r.get("resume_rejected_reasons")
        },
        "allSourceFingerprintsMatch": all(
            r.get("source_code_sha256") == source_combined for r in all_runs
        ),
    }

    report = {
        "profile": profile,
        "stage1Qualified": False,  # baseline-v1.5 绝不宣称阶段 1 已通过
        "capabilities": {
            "j5_domain": "unsupported",
            "j6_mode": "unsupported",
            "j7_enabled": "unsupported",
        },
        "exitCode": exit_code,
        "suiteElapsedSec": round(time.time() - t_suite, 3),
        "executionConfig": {
            "jobs": jobs,
            "resume": resume,
        },
        "artifact": {
            "artifactId": art["artifactId"],
            "pythonTreeDigest": art["pythonTreeDigest"],
            "pythonFilesCount": art["pythonFilesCount"],
            "pythonFilesSha256": art["pythonFilesSha256"],
        },
        "sourceCodeSha256": source_combined,
        "sourceFilesSha256": source_files_sha,
        "gitCommit": git_head_commit(),
        "resumeVerification": resume_verification,
        "runtime": {
            "python": platform.python_version(),
            "numpy": np.__version__,
            "node": _get_node_version(),
            "tz": "Asia/Shanghai",
            "ts_runtime_model_calls": "not_covered_in_cli",
        },
        "phase1SeedMechanism": "audited_commit_no_advance",
        "baseline_runs": baseline_runs,
        "extra_hashseed_runs": extra_hs_runs,
        "hashseed_comparisons": hashseed_comparisons,
        "catchup_comparison": catchup_cmp,
        "short_equivalence": equiv_cmp,
    }

    json_path = os.path.join(out_dir, "suite_report.json")
    md_path = os.path.join(out_dir, "suite_report.md")
    with open(json_path, "w", encoding="utf-8") as f:
        json.dump(report, f, ensure_ascii=False, indent=2)
    with open(md_path, "w", encoding="utf-8") as f:
        f.write(_format_markdown_report(report))

    print(f"[pure_auto] 报告已写入 {json_path} 与 {md_path}；总退出码={exit_code}", flush=True)
    return exit_code


def main() -> int:
    ap = argparse.ArgumentParser(description="X朝 阶段1纯自主验收工具与隔离执行器")
    sub = ap.add_subparsers(dest="subcmd", required=True)

    p_st = sub.add_parser("selftest", help="运行四类验收器自身负例自检")
    p_st.add_argument("--out", required=True)
    p_st.add_argument("--artifact", default="v1.5-j1-aa0f6fa")

    p_su = sub.add_parser("suite", help="运行固定样本基线与确定性对照套跑")
    p_su.add_argument("--profile", required=True)
    p_su.add_argument("--artifact", default="v1.5-j1-aa0f6fa")
    p_su.add_argument("--out", required=True)
    p_su.add_argument("--jobs", type=int, default=1, help="并发 worker 数量（默认 1 串行；独立目录无共享可变状态）")
    p_su.add_argument("--resume", action="store_true", help="复用 --out 下已完成校验的独立场次以支持断点续跑")

    p_wk = sub.add_parser("worker", help="内部隔离执行 worker 入口")
    p_wk.add_argument("--world-dir", required=True)
    p_wk.add_argument("--artifact-dir", required=True)
    p_wk.add_argument("--turns", type=int, required=True)
    p_wk.add_argument("--phase2-tx-seq-start", type=int, required=True)
    p_wk.add_argument("--baseline-world", required=True)
    p_wk.add_argument("--out-summary", required=True)
    p_wk.add_argument("--start-slot-idx", type=int, default=0)
    p_wk.add_argument("--mode", choices=["tick", "catchup"], default="tick")
    p_wk.add_argument("--gate-scope", choices=["baseline", "comparison"], default="baseline")
    p_wk.add_argument("--catchup-until")
    p_wk.add_argument("--catchup-max-xun", type=int, default=90)

    args = ap.parse_args()
    try:
        if args.subcmd == "selftest":
            return run_selftest(args.out, artifact_id=args.artifact)
        if args.subcmd == "suite":
            return run_suite(
                args.profile,
                args.artifact,
                args.out,
                jobs=args.jobs,
                resume=args.resume,
            )
        if args.subcmd == "worker":
            return run_worker_simulation(
                world_dir=args.world_dir,
                artifact_dir=args.artifact_dir,
                turns=args.turns,
                phase2_tx_seq_start=args.phase2_tx_seq_start,
                baseline_world_path=args.baseline_world,
                out_summary_path=args.out_summary,
                start_slot_idx=args.start_slot_idx,
                mode=args.mode,
                catchup_until=args.catchup_until,
                catchup_max_xun=args.catchup_max_xun,
                gate_scope=args.gate_scope,
            )
    except ValueError as exc:
        print(f"参数或路径边界错误：{exc}", file=sys.stderr)
        return checks.EXIT_EVIDENCE_INCOMPLETE
    return checks.EXIT_EVIDENCE_INCOMPLETE


if __name__ == "__main__":
    sys.exit(main())
