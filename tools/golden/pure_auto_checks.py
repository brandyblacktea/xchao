#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""阶段 1 纯自主验收门禁与报告校验器（G1–G5 + Canonical 比对 + 四类自检检查器）。

本模块仅负责只读校验与报告规范化，不修改引擎、不读生产存档、不执行模型调用。
退出码口径（与《实施卡：阶段1 J5-T1》第二节一致）：
  0: 所选 profile 的运行门禁全部通过（baseline-v1.5 仍标记 stage1Qualified=False）
  1: 完整运行但数值/刷屏/容量门槛失败
  2: 配置/工具/证据缺项、制品校验失败或未跑满
  3: 外部干预或模型调用企图（安全/零成本门禁触发）
"""

from __future__ import annotations

import copy
import datetime
import glob
import hashlib
import json
import math
import os
import re
from typing import Any

import numpy as np

EXIT_PASS = 0
EXIT_THRESHOLD_FAIL = 1
EXIT_EVIDENCE_INCOMPLETE = 2
EXIT_SECURITY_INTERVENTION = 3

ALL_PROVS = ("北直隶", "浙江", "宣大", "其余诸省")
ABM_PROVS = ("北直隶", "浙江", "宣大")
SEEDS = ("20261021-s1", "20261021-s2", "20261021-s3")

CONSERVATION_PATHS = (
    "tc",
    "nt",
    "grain",
    "prov.北直隶.grain",
    "prov.浙江.grain",
    "prov.宣大.grain",
    "prov.其余诸省.grain",
    "prov.北直隶.pop",
    "prov.浙江.pop",
    "prov.宣大.pop",
    "prov.其余诸省.pop",
)

# 明确声明的规范化豁免路径清单（其余任何字段保留原始比对，不通过静默规范化藏差异）
OPERATIONAL_EXEMPTIONS = (
    "backups/world-<TS>-t<TURN>.{json,npz}: 仅规范化文件名墙钟时间戳前缀，保留回合、次序与文件内容/NPZ数组对比",
    "abm_state.npz: 仅对比数组名、shape、dtype 与 np.array_equal 逐项值，豁免 ZIP 容器头部时间戳",
    "report.elapsed_sec / worker_ms: 仅报告外壳运行耗时",
)

MINXIN_MIN = 35.0
MINXIN_MAX = 65.0
MAX_DELTA_MIN_PER_STEP = 15.0
SPAM_STREAK_LIMIT = 3
LEGACY_QUEUE_CAP = 64
MAX_WAIT_TURNS_DEFAULT = 36


def _is_finite_number(val: Any) -> bool:
    if isinstance(val, bool):
        return False
    if isinstance(val, (int, float)):
        return math.isfinite(float(val))
    return False


def get_nested_path(obj: dict[str, Any], dotted: str) -> Any:
    cur: Any = obj
    for part in dotted.split("."):
        if not isinstance(cur, dict) or part not in cur:
            raise KeyError(dotted)
        cur = cur[part]
    return cur


def load_evlog_records(world_dir: str) -> tuple[list[dict[str, Any]], list[str]]:
    """按归档 + cur.jsonl 顺序读取全部 J2 事件记录，同时检查 errors.jsonl。"""
    ev_dir = os.path.join(world_dir, "events")
    err_files = glob.glob(os.path.join(ev_dir, "**", "errors.jsonl"), recursive=True)
    non_empty_errs: list[str] = []
    for ef in sorted(err_files):
        if os.path.isfile(ef) and os.path.getsize(ef) > 0:
            non_empty_errs.append(ef)

    if not os.path.isdir(ev_dir):
        return [], non_empty_errs

    arch_entries: list[tuple[tuple[int, int, str], str]] = []
    for p in glob.glob(os.path.join(ev_dir, "arch-*.jsonl")):
        base = os.path.basename(p)[5:-6]
        parts = base.split("-")
        if len(parts) == 2 and parts[0].lstrip("-").isdigit() and parts[1].lstrip("-").isdigit():
            arch_entries.append(((int(parts[0]), int(parts[1]), base), p))
    arch_entries.sort(key=lambda x: x[0])

    paths = [p for _, p in arch_entries]
    cur_path = os.path.join(ev_dir, "cur.jsonl")
    if os.path.isfile(cur_path):
        paths.append(cur_path)

    records: list[dict[str, Any]] = []
    for p in paths:
        with open(p, encoding="utf-8") as f:
            for line in f:
                ln = line.strip()
                if ln:
                    records.append(json.loads(ln))
    return records, non_empty_errs


def _tx_num(tx_id: Any) -> int | None:
    if isinstance(tx_id, str) and len(tx_id) >= 2 and tx_id.startswith("T") and tx_id[1:].isdigit():
        return int(tx_id[1:])
    return None


def check_g1_minxin(snapshots_or_world: list[dict[str, Any]] | dict[str, Any]) -> dict[str, Any]:
    """G1 门禁：第 360 旬末全部 4 地区民心须位于 [35, 65]；缺地区或缺截面为证据缺项（exit 2）。"""
    if isinstance(snapshots_or_world, dict):
        # 离线单条记录校验（供 selftest minxin 负例）
        target_snap = snapshots_or_world
        target_label = f"turn={target_snap.get('turn', '?')}"
        snaps = [target_snap]
    else:
        snaps = snapshots_or_world
        target_snap = None
        for item in snaps:
            if item.get("turn") == 360:
                target_snap = item
                break
        target_label = "turn=360"

    if target_snap is None:
        return {
            "gate": "G1",
            "passed": False,
            "evidence_error": f"缺少 {target_label} 四地区民心截面",
            "violations": [],
            "prov_min": {},
        }

    prov = target_snap.get("prov")
    if not isinstance(prov, dict):
        return {
            "gate": "G1",
            "passed": False,
            "evidence_error": f"{target_label} 缺少 prov 字段",
            "violations": [],
            "prov_min": {},
        }

    prov_min: dict[str, float] = {}
    violations: list[dict[str, Any]] = []
    missing: list[str] = []

    for pv in ALL_PROVS:
        entry = prov.get(pv)
        if not isinstance(entry, dict) or "min" not in entry or not _is_finite_number(entry["min"]):
            missing.append(pv)
            continue
        val = float(entry["min"])
        prov_min[pv] = val
        if not (MINXIN_MIN <= val <= MINXIN_MAX):
            violations.append({"prov": pv, "min": val, "range": [MINXIN_MIN, MINXIN_MAX]})

    if missing:
        return {
            "gate": "G1",
            "passed": False,
            "evidence_error": f"{target_label} 缺失或非法地区字段：{missing}",
            "violations": violations,
            "prov_min": prov_min,
        }

    return {
        "gate": "G1",
        "passed": len(violations) == 0,
        "evidence_error": None,
        "turn_checked": target_snap.get("turn"),
        "prov_min": prov_min,
        "violations": violations,
        "sample_count": len(snaps),
    }


def check_g2_conservation_and_j2(
    world_dir: str,
    baseline_world: dict[str, Any],
    end_world: dict[str, Any],
    phase2_tx_seq_start: int,
    evlog_records: list[dict[str, Any]] | None = None,
    non_empty_errs: list[str] | None = None,
) -> dict[str, Any]:
    """G2 门禁：Phase 2 各步 d 合成与期末-期初逐项对齐（≤1e-6）、零 residual、无 errors.jsonl。"""
    if evlog_records is None or non_empty_errs is None:
        evlog_records, non_empty_errs = load_evlog_records(world_dir)

    if non_empty_errs:
        return {
            "gate": "G2",
            "passed": False,
            "evidence_error": None,
            "reason": f"发现非空 evlog errors.jsonl：{non_empty_errs}",
            "non_empty_errors": non_empty_errs,
            "residual_count": None,
            "paths": {},
        }

    if not evlog_records:
        return {
            "gate": "G2",
            "passed": False,
            "evidence_error": "events/ 为空或缺少 J2 事件日志",
            "residual_count": 0,
            "paths": {},
        }

    voided_txs = {
        rec["void"]
        for rec in evlog_records
        if isinstance(rec, dict) and isinstance(rec.get("void"), str)
    }
    residual_records = [
        rec
        for rec in evlog_records
        if isinstance(rec, dict) and rec.get("k") == "residual" and rec.get("tx") not in voided_txs
    ]

    # 按事务号与步序号排序 Phase 2 全部有效步骤（剔除作废事务与 residual 记录本身）
    phase2_steps: list[dict[str, Any]] = []
    for rec in evlog_records:
        if not isinstance(rec, dict) or "void" in rec:
            continue
        tx_id = rec.get("tx")
        if tx_id in voided_txs:
            continue
        txn = _tx_num(tx_id)
        if txn is not None and txn >= phase2_tx_seq_start and rec.get("k") != "residual":
            phase2_steps.append(rec)

    phase2_steps.sort(key=lambda r: (_tx_num(r.get("tx")) or 0, int(r.get("seq") or 0)))

    if not phase2_steps:
        return {
            "gate": "G2",
            "passed": False,
            "evidence_error": f"Phase 2（tx>={phase2_tx_seq_start}）没有任何 J2 步骤记录",
            "residual_count": len(residual_records),
            "paths": {},
        }

    path_results: dict[str, Any] = {}
    violations: list[str] = []
    missing_paths: list[str] = []

    for p in CONSERVATION_PATHS:
        try:
            v0 = float(get_nested_path(baseline_world, p))
            v1 = float(get_nested_path(end_world, p))
        except (KeyError, TypeError, ValueError):
            missing_paths.append(p)
            continue

        step_sum = 0.0
        cur_chain = v0
        chain_gaps = 0
        touched_steps = 0
        for stp in phase2_steps:
            d = stp.get("d")
            if not isinstance(d, dict) or p not in d:
                continue
            pair = d[p]
            if not isinstance(pair, list) or len(pair) != 2:
                continue
            ov = float(pair[0]) if pair[0] is not None else 0.0
            nv = float(pair[1]) if pair[1] is not None else 0.0
            if abs(cur_chain - ov) > 1e-6:
                chain_gaps += 1
            step_sum += nv - ov
            cur_chain = nv
            touched_steps += 1

        world_diff = v1 - v0
        err_sum = abs(world_diff - step_sum)
        err_chain = abs(v1 - cur_chain)
        ok = (err_sum <= 1e-6) and (err_chain <= 1e-6) and (chain_gaps == 0)
        path_results[p] = {
            "start": v0,
            "end": v1,
            "world_diff": world_diff,
            "j2_step_sum": step_sum,
            "abs_err": max(err_sum, err_chain),
            "chain_gaps": chain_gaps,
            "touched_steps": touched_steps,
            "ok": ok,
        }
        if not ok:
            violations.append(f"{p}: world_diff={world_diff}, sum={step_sum}, err={max(err_sum, err_chain):.3e}, gaps={chain_gaps}")

    if missing_paths:
        return {
            "gate": "G2",
            "passed": False,
            "evidence_error": f"守恒路径缺失：{missing_paths}",
            "residual_count": len(residual_records),
            "paths": path_results,
        }

    passed = (len(residual_records) == 0) and (len(violations) == 0)
    return {
        "gate": "G2",
        "passed": passed,
        "evidence_error": None,
        "residual_count": len(residual_records),
        "phase2_step_count": len(phase2_steps),
        "violations": violations,
        "paths": path_results,
    }


def _find_non_finite(obj: Any, prefix: str = "", limit: int = 10) -> list[str]:
    bad: list[str] = []

    def _walk(cur: Any, pfx: str) -> None:
        if len(bad) >= limit:
            return
        if isinstance(cur, bool):
            return
        if isinstance(cur, float):
            if not math.isfinite(cur):
                bad.append(f"{pfx}={cur!r}")
            return
        if isinstance(cur, dict):
            for k, v in cur.items():
                sub = f"{pfx}.{k}" if pfx else str(k)
                _walk(v, sub)
                if len(bad) >= limit:
                    return
        elif isinstance(cur, (list, tuple)):
            for idx, item in enumerate(cur):
                _walk(item, f"{pfx}[{idx}]")
                if len(bad) >= limit:
                    return

    _walk(obj, prefix)
    return bad


def inspect_world_and_npz_finiteness(
    world_obj: dict[str, Any],
    npz_path: str,
    turn: int,
) -> dict[str, Any]:
    """只读检查单步完整 world 树与完整 abm_state.npz 全部数值数组有限性，不改写任何文件或随机数。"""
    non_finite_world = _find_non_finite(world_obj, f"step(t={turn}).world")
    if os.path.islink(npz_path) or not os.path.isfile(npz_path):
        return {
            "turn": turn,
            "world_ok": not non_finite_world,
            "npz_ok": False,
            "non_finite_world": non_finite_world,
            "non_finite_npz": [],
            "npz_arrays_checked": 0,
            "evidence_error": f"turn={turn} 缺少或非法 ABM 状态文件（禁止符号链接）：{npz_path}",
        }

    non_finite_npz: list[str] = []
    npz_arrays = 0
    try:
        with np.load(npz_path, allow_pickle=False) as zf:
            for name in sorted(zf.files):
                arr = zf[name]
                npz_arrays += 1
                if np.issubdtype(arr.dtype, np.floating) or np.issubdtype(arr.dtype, np.complexfloating):
                    if not np.isfinite(arr).all():
                        bad_n = int((~np.isfinite(arr)).sum())
                        non_finite_npz.append(f"t={turn}:{name}:non_finite={bad_n}")
    except Exception as exc:  # noqa: BLE001
        return {
            "turn": turn,
            "world_ok": not non_finite_world,
            "npz_ok": False,
            "non_finite_world": non_finite_world,
            "non_finite_npz": [],
            "npz_arrays_checked": npz_arrays,
            "evidence_error": f"turn={turn} 读取 NPZ 失败（{npz_path}）：{exc}",
        }

    return {
        "turn": turn,
        "world_ok": not non_finite_world,
        "npz_ok": not non_finite_npz,
        "non_finite_world": non_finite_world,
        "non_finite_npz": non_finite_npz,
        "npz_arrays_checked": npz_arrays,
        "evidence_error": None,
    }


def check_g3_numeric_bounds_and_steps(
    baseline_world: dict[str, Any],
    end_world: dict[str, Any],
    npz_path: str,
    xun_snapshots: list[dict[str, Any]],
    phase2_tx_seq_start: int,
    evlog_records: list[dict[str, Any]],
    step_finiteness: dict[str, Any] | None = None,
) -> dict[str, Any]:
    """G3 门禁：全过程逐旬完整 world+NPZ 无 NaN/Inf、有界字段合法、逐旬与 J2 结算步 |Δmin|<=15。"""
    non_finite_world = _find_non_finite(end_world, "world")

    if os.path.islink(npz_path) or not os.path.isfile(npz_path):
        return {
            "gate": "G3",
            "passed": False,
            "evidence_error": f"缺少或非法 ABM 状态文件：{npz_path}",
            "violations": [],
        }

    non_finite_npz: list[str] = []
    npz_arrays = 0
    try:
        with np.load(npz_path, allow_pickle=False) as zf:
            for name in sorted(zf.files):
                arr = zf[name]
                npz_arrays += 1
                if np.issubdtype(arr.dtype, np.floating) or np.issubdtype(arr.dtype, np.complexfloating):
                    if not np.isfinite(arr).all():
                        bad_n = int((~np.isfinite(arr)).sum())
                        non_finite_npz.append(f"{name}:non_finite={bad_n}")
    except Exception as exc:  # noqa: BLE001
        return {
            "gate": "G3",
            "passed": False,
            "evidence_error": f"读取 NPZ 失败（{npz_path}）：{exc}",
            "violations": [],
        }

    # A5 强制校验：逐旬推进必须留有完整 world 与 NPZ 有限性检查计数；缺证或计数不足必须标 incomplete
    if not isinstance(step_finiteness, dict):
        return {
            "gate": "G3",
            "passed": False,
            "evidence_error": "缺少全过程逐旬完整 world/NPZ 有限性检查证据（step_finiteness=None）",
            "violations": [],
        }
    expected_steps = len(xun_snapshots)
    world_checked_count = step_finiteness.get("world_checked_count")
    npz_checked_count = step_finiteness.get("npz_checked_count")
    step_ev_errs = step_finiteness.get("step_evidence_errors") or []
    first_world_non_finite = step_finiteness.get("first_world_non_finite")
    first_npz_non_finite = step_finiteness.get("first_npz_non_finite")

    if step_ev_errs:
        return {
            "gate": "G3",
            "passed": False,
            "evidence_error": f"逐旬完整 world/NPZ 检查发生缺证错误：{step_ev_errs[0]}",
            "world_checked_count": world_checked_count,
            "npz_checked_count": npz_checked_count,
            "violations": [],
        }
    if (
        expected_steps == 0
        or not isinstance(world_checked_count, int)
        or not isinstance(npz_checked_count, int)
        or world_checked_count != expected_steps
        or npz_checked_count != expected_steps
    ):
        return {
            "gate": "G3",
            "passed": False,
            "evidence_error": (
                f"逐旬完整 world/NPZ 有限性检查计数不完整："
                f"world_checked={world_checked_count}, npz_checked={npz_checked_count}, expected={expected_steps}"
            ),
            "world_checked_count": world_checked_count,
            "npz_checked_count": npz_checked_count,
            "violations": [],
        }

    if isinstance(first_world_non_finite, dict):
        paths = first_world_non_finite.get("paths") or []
        non_finite_world = list(paths[:10]) + non_finite_world
    if isinstance(first_npz_non_finite, dict):
        arrs = first_npz_non_finite.get("arrays") or []
        non_finite_npz = list(arrs[:10]) + non_finite_npz

    bound_violations: list[dict[str, Any]] = []
    xun_jump_violations: list[dict[str, Any]] = []
    max_abs_xun_dmin = 0.0

    prev_prov_min: dict[str, float] = {}
    base_prov = baseline_world.get("prov") or {}
    for pv in ALL_PROVS:
        if pv not in base_prov or not _is_finite_number(base_prov[pv].get("min")):
            return {
                "gate": "G3",
                "passed": False,
                "evidence_error": f"baseline_world 缺少省民心字段：{pv}",
                "violations": [],
            }
        prev_prov_min[pv] = float(base_prov[pv]["min"])

    for snap in xun_snapshots:
        turn = snap.get("turn")
        sn_non_fin = _find_non_finite(snap, f"snap(t={turn})")
        if sn_non_fin:
            non_finite_world.extend(sn_non_fin[:5])
        prov = snap.get("prov") or {}
        mx = snap.get("minxin")
        if not _is_finite_number(mx) or not (0.0 <= float(mx) <= 100.0):
            bound_violations.append({"turn": turn, "field": "minxin", "value": mx})

        for pv in ALL_PROVS:
            pv_obj = prov.get(pv) or {}
            vmin = pv_obj.get("min")
            if not _is_finite_number(vmin) or not (0.0 <= float(vmin) <= 100.0):
                bound_violations.append({"turn": turn, "field": f"prov.{pv}.min", "value": vmin})
                continue
            fmin = float(vmin)
            dmin = abs(fmin - prev_prov_min[pv])
            if dmin > max_abs_xun_dmin:
                max_abs_xun_dmin = dmin
            if dmin > MAX_DELTA_MIN_PER_STEP + 1e-9:
                xun_jump_violations.append(
                    {"turn": turn, "prov": pv, "prev": prev_prov_min[pv], "curr": fmin, "abs_delta": dmin}
                )
            prev_prov_min[pv] = fmin

        soc = snap.get("soc")
        if isinstance(soc, dict):
            for metric in ("怨", "饥"):
                arr = soc.get(metric)
                if isinstance(arr, list):
                    for idx, val in enumerate(arr):
                        if not _is_finite_number(val) or not (0.0 <= float(val) <= 100.0):
                            bound_violations.append(
                                {"turn": turn, "field": f"soc.{metric}[{idx}]", "value": val}
                            )

    j2_jump_violations: list[dict[str, Any]] = []
    max_abs_j2_dmin = 0.0
    voided_txs = {
        rec["void"]
        for rec in evlog_records
        if isinstance(rec, dict) and isinstance(rec.get("void"), str)
    }
    for rec in evlog_records:
        if not isinstance(rec, dict) or "void" in rec:
            continue
        if rec.get("tx") in voided_txs:
            continue
        txn = _tx_num(rec.get("tx"))
        if txn is None or txn < phase2_tx_seq_start:
            continue
        d = rec.get("d")
        if not isinstance(d, dict):
            continue
        for pv in ALL_PROVS:
            key = f"prov.{pv}.min"
            if key in d and isinstance(d[key], list) and len(d[key]) == 2:
                ov, nv = d[key][0], d[key][1]
                if _is_finite_number(ov) and _is_finite_number(nv):
                    step_d = abs(float(nv) - float(ov))
                    if step_d > max_abs_j2_dmin:
                        max_abs_j2_dmin = step_d
                    if step_d > MAX_DELTA_MIN_PER_STEP + 1e-9:
                        j2_jump_violations.append(
                            {
                                "id": rec.get("id"),
                                "k": rec.get("k"),
                                "turn": rec.get("turn"),
                                "prov": pv,
                                "old": ov,
                                "new": nv,
                                "abs_delta": step_d,
                            }
                        )

    passed = (
        not non_finite_world
        and not non_finite_npz
        and not bound_violations
        and not xun_jump_violations
        and not j2_jump_violations
    )
    return {
        "gate": "G3",
        "passed": passed,
        "evidence_error": None,
        "npz_arrays_checked": npz_arrays,
        "world_checked_count": world_checked_count,
        "npz_checked_count": npz_checked_count,
        "first_world_non_finite": first_world_non_finite,
        "first_npz_non_finite": first_npz_non_finite,
        "non_finite_world": non_finite_world[:10],
        "non_finite_npz": non_finite_npz[:10],
        "bound_violations": bound_violations[:20],
        "max_abs_xun_dmin": round(max_abs_xun_dmin, 4),
        "xun_jump_violations": xun_jump_violations[:20],
        "max_abs_j2_step_dmin": round(max_abs_j2_dmin, 4),
        "j2_jump_violations": j2_jump_violations[:20],
    }


def check_notification_stream(
    events: list[dict[str, Any]],
    streak_limit: int = SPAM_STREAK_LIMIT,
    max_wait_turns: int = MAX_WAIT_TURNS_DEFAULT,
) -> dict[str, Any]:
    """检查提案/通知流是否刷屏；明确区分持续 waiting（允许）与连续重发（>3 旬拒绝）。"""
    # 按 (actor, episode, kind) 追踪连续重发与 waiting 持续旬数
    emitted_streaks: dict[tuple[str, str, str], tuple[int, int]] = {}
    waiting_streaks: dict[tuple[str, str, str], tuple[int, int]] = {}
    max_emit_streak = 0
    max_wait_streak = 0
    emit_violations: list[dict[str, Any]] = []
    wait_violations: list[dict[str, Any]] = []
    wait_only_count = 0

    ordered = sorted(events, key=lambda x: int(x.get("turn", 0)))
    for ev in ordered:
        turn = int(ev.get("turn", 0))
        actor = str(ev.get("actor") or ev.get("charId") or "")
        episode = str(ev.get("episode") or "")
        kind = str(ev.get("kind") or "")
        status = str(ev.get("status") or "sent")
        key = (actor, episode, kind)

        if status == "waiting":
            wait_only_count += 1
            prev_t, prev_len = waiting_streaks.get(key, (-999, 0))
            cur_len = prev_len + 1 if turn == prev_t + 1 else 1
            waiting_streaks[key] = (turn, cur_len)
            if cur_len > max_wait_streak:
                max_wait_streak = cur_len
            if cur_len > max_wait_turns:
                wait_violations.append(
                    {"actor": actor, "episode": episode, "kind": kind, "turn": turn, "wait_turns": cur_len}
                )
            continue

        prev_t, prev_len = emitted_streaks.get(key, (-999, 0))
        cur_len = prev_len + 1 if turn == prev_t + 1 else 1
        emitted_streaks[key] = (turn, cur_len)
        if cur_len > max_emit_streak:
            max_emit_streak = cur_len
        if cur_len > streak_limit:
            emit_violations.append(
                {
                    "actor": actor,
                    "episode": episode,
                    "kind": kind,
                    "turn": turn,
                    "streak": cur_len,
                    "status": status,
                }
            )

    return {
        "passed": len(emit_violations) == 0 and len(wait_violations) == 0,
        "max_emit_streak": max_emit_streak,
        "max_wait_streak": max_wait_streak,
        "wait_only_events": wait_only_count,
        "emit_violations": emit_violations,
        "wait_violations": wait_violations,
    }


def _valid_nonneg_int(val: Any) -> int | None:
    if isinstance(val, bool) or not isinstance(val, int) or val < 0:
        return None
    return val


def check_g4_spam_and_capacity(
    xun_snapshots: list[dict[str, Any]],
    synthetic_notifications: list[dict[str, Any]] | None = None,
) -> dict[str, Any]:
    """G4 门禁：非无事随机事件连续 ≤3、旧队列 defer+zq <=64（缺输入禁默认0，queue另列），及新域 unsupported 标注。"""
    if not xun_snapshots:
        return {
            "gate": "G4",
            "passed": False,
            "evidence_error": "缺少逐旬快照，无法校验 G4 刷屏与队列容量",
            "random_event_max_streak": 0,
            "random_violations": [],
            "legacy_queue": {},
            "new_domains": {
                "j5_working_memory": "unsupported",
                "j6_proposals": "unsupported",
                "j7_unread_observations": "unsupported",
            },
            "synthetic_notification_check": {"status": "unsupported"},
        }

    max_random_streak = 0
    cur_event = ""
    cur_streak = 0
    random_violations: list[dict[str, Any]] = []

    peak_defer = 0
    peak_zq = 0
    peak_total_legacy = 0
    peak_duty_queue: int | None = None
    peak_inbox_unread = 0
    queue_violations: list[dict[str, Any]] = []
    first_total_legacy: int | None = None
    last_total_legacy = 0

    for snap in xun_snapshots:
        turn = int(snap.get("turn", 0))
        ev_name = str(snap.get("random_event") or "")
        if ev_name and ev_name != "无事":
            if ev_name == cur_event:
                cur_streak += 1
            else:
                cur_event = ev_name
                cur_streak = 1
            if cur_streak > max_random_streak:
                max_random_streak = cur_streak
            if cur_streak > SPAM_STREAK_LIMIT:
                random_violations.append({"turn": turn, "event": ev_name, "streak": cur_streak})
        else:
            cur_event = ""
            cur_streak = 0

        if "defer_len" not in snap or "zq_len" not in snap:
            return {
                "gate": "G4",
                "passed": False,
                "evidence_error": f"turn={turn} 缺少 defer_len 或 zq_len 容量输入（禁止默认按 0 处理）",
                "random_event_max_streak": max_random_streak,
                "random_violations": random_violations[:20],
                "legacy_queue": {},
            }
        d_len = _valid_nonneg_int(snap.get("defer_len"))
        z_len = _valid_nonneg_int(snap.get("zq_len"))
        if d_len is None or z_len is None:
            return {
                "gate": "G4",
                "passed": False,
                "evidence_error": (
                    f"turn={turn} 队列容量输入缺失或非法（禁止默认按 0 处理）："
                    f"defer_len={snap.get('defer_len')!r}, zq_len={snap.get('zq_len')!r}"
                ),
                "random_event_max_streak": max_random_streak,
                "random_violations": random_violations[:20],
                "legacy_queue": {},
            }

        tot = d_len + z_len
        dq_len = _valid_nonneg_int(snap.get("duty_queue_len"))
        if dq_len is not None:
            peak_duty_queue = dq_len if peak_duty_queue is None else max(peak_duty_queue, dq_len)
        inbox_unread = _valid_nonneg_int(snap.get("inbox_unread")) or 0
        if first_total_legacy is None:
            first_total_legacy = tot
        last_total_legacy = tot
        peak_defer = max(peak_defer, d_len)
        peak_zq = max(peak_zq, z_len)
        peak_total_legacy = max(peak_total_legacy, tot)
        peak_inbox_unread = max(peak_inbox_unread, inbox_unread)
        if tot > LEGACY_QUEUE_CAP:
            queue_violations.append({"turn": turn, "defer_len": d_len, "zq_len": z_len, "total": tot})

    notif_check = (
        check_notification_stream(synthetic_notifications)
        if synthetic_notifications is not None
        else {"status": "unsupported", "note": "baseline-v1.5 未实现 J6/J7 提案通知流，长跑不喂合成序列"}
    )
    notif_ok = notif_check.get("passed", True)

    passed = (len(random_violations) == 0) and (len(queue_violations) == 0) and notif_ok
    return {
        "gate": "G4",
        "passed": passed,
        "evidence_error": None,
        "random_event_max_streak": max_random_streak,
        "random_violations": random_violations[:20],
        "legacy_queue": {
            "cap": LEGACY_QUEUE_CAP,
            "peak_defer": peak_defer,
            "peak_zq": peak_zq,
            "peak_total": peak_total_legacy,
            "start_total": first_total_legacy if first_total_legacy is not None else 0,
            "end_total": last_total_legacy,
            "growth": last_total_legacy - (first_total_legacy if first_total_legacy is not None else 0),
            "peak_duty_queue": peak_duty_queue,
            "peak_inbox_unread": peak_inbox_unread,
            "violations": queue_violations[:20],
        },
        "new_domains": {
            "j5_working_memory": "unsupported",
            "j6_proposals": "unsupported",
            "j7_unread_observations": "unsupported",
        },
        "synthetic_notification_check": notif_check,
    }


def check_g5_cost_and_intervention(probe_summary: dict[str, Any]) -> dict[str, Any]:
    """G5 门禁：Phase 2 零外部非时间干预、零 Python/网络/子进程模型企图、pi_usage 增量为 0。"""
    ext_attempts = int(probe_summary.get("external_intervention_attempts", 0))
    py_model_attempts = int(probe_summary.get("python_model_call_attempts", 0))
    pi_delta = probe_summary.get("pi_usage_line_delta")
    net_blocks = int(probe_summary.get("network_block_attempts", 0))
    sub_blocks = int(probe_summary.get("subprocess_block_attempts", 0))

    if pi_delta is None:
        return {
            "gate": "G5",
            "passed": False,
            "security_violation": False,
            "evidence_error": "缺少 pi_usage_line_delta 统计",
        }

    security_violation = any(
        x > 0 for x in (ext_attempts, py_model_attempts, int(pi_delta), net_blocks, sub_blocks)
    )
    return {
        "gate": "G5",
        "passed": not security_violation,
        "security_violation": security_violation,
        "evidence_error": None,
        "external_intervention_attempts": ext_attempts,
        "python_model_call_attempts": py_model_attempts,
        "pi_usage_line_delta": int(pi_delta),
        "network_block_attempts": net_blocks,
        "subprocess_block_attempts": sub_blocks,
        "ts_runtime_model_calls": probe_summary.get("ts_runtime_model_calls", "not_covered_in_cli"),
    }


def canonical_json_bytes(obj: Any) -> bytes:
    return json.dumps(obj, ensure_ascii=False, sort_keys=True, separators=(",", ":")).encode("utf-8")


def sha256_bytes(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


_BACKUP_NAME_RX = re.compile(r"^world-\d{14,20}-t(\d+)\.(json|npz)$")


def compare_npz_arrays(path_a: str, path_b: str) -> list[str]:
    diffs: list[str] = []
    with np.load(path_a, allow_pickle=False) as za, np.load(path_b, allow_pickle=False) as zb:
        names_a = sorted(za.files)
        names_b = sorted(zb.files)
        if names_a != names_b:
            diffs.append(f"NPZ 数组列表不一致: A={names_a} B={names_b}")
            return diffs
        for name in names_a:
            aa = za[name]
            ab = zb[name]
            if aa.shape != ab.shape or aa.dtype != ab.dtype:
                diffs.append(f"NPZ[{name}] shape/dtype 不一致: A=({aa.shape},{aa.dtype}) B=({ab.shape},{ab.dtype})")
            elif not np.array_equal(aa, ab, equal_nan=False):
                diffs.append(f"NPZ[{name}] 元素值不一致")
    return diffs


def compare_directories_canonical(dir_a: str, dir_b: str) -> dict[str, Any]:
    """跨 PYTHONHASHSEED（及短程等价）目录规范化对照：严格按 §七 清单比对全量文件。"""
    diffs: list[str] = []

    def _collect(root: str) -> dict[str, str]:
        if os.path.islink(root):
            raise ValueError(f"规范化比对目录不得为符号链接：{root}")
        out: dict[str, str] = {}
        for dp, dns, fns in os.walk(root, followlinks=False):
            for dn in dns:
                sub = os.path.join(dp, dn)
                if os.path.islink(sub):
                    raise ValueError(f"规范化比对目录内存在禁止的符号链接目录：{sub}")
            for fn in fns:
                if fn.startswith("."):
                    continue
                full = os.path.join(dp, fn)
                if os.path.islink(full):
                    raise ValueError(f"规范化比对目录内存在禁止的符号链接文件：{full}")
                rel = os.path.relpath(full, root).replace("\\", "/")
                out[rel] = full
        return out

    files_a = _collect(dir_a)
    files_b = _collect(dir_b)

    # 备份按序配对（仅规范化文件名里的墙钟前缀为 <TS>），非备份文件保留精确相对路径
    def _split_files(fmap: dict[str, str]):
        non_bk: dict[str, str] = {}
        bk_json: list[tuple[int, str, str]] = []
        bk_npz: list[tuple[int, str, str]] = []
        for rel, full in sorted(fmap.items()):
            if rel.startswith("backups/"):
                base = os.path.basename(rel)
                m = _BACKUP_NAME_RX.match(base)
                if not m:
                    non_bk[rel] = full
                    continue
                turn_no = int(m.group(1))
                ext = m.group(2)
                if ext == "json":
                    bk_json.append((turn_no, base, full))
                else:
                    bk_npz.append((turn_no, base, full))
            else:
                non_bk[rel] = full
        bk_json.sort(key=lambda x: x[1])
        bk_npz.sort(key=lambda x: x[1])
        return non_bk, bk_json, bk_npz

    non_bk_a, bk_j_a, bk_n_a = _split_files(files_a)
    non_bk_b, bk_j_b, bk_n_b = _split_files(files_b)

    keys_a = set(non_bk_a.keys())
    keys_b = set(non_bk_b.keys())
    if keys_a != keys_b:
        diffs.append(f"目录非备份文件集合不一致: onlyA={sorted(keys_a - keys_b)} onlyB={sorted(keys_b - keys_a)}")

    file_hashes_a: dict[str, str] = {}
    for rel in sorted(keys_a & keys_b):
        pa, pb = non_bk_a[rel], non_bk_b[rel]
        if rel == "abm_state.npz":
            npz_diffs = compare_npz_arrays(pa, pb)
            if npz_diffs:
                diffs.extend(npz_diffs)
            with np.load(pa, allow_pickle=False) as zf:
                h = hashlib.sha256()
                for n in sorted(zf.files):
                    h.update(n.encode("utf-8"))
                    h.update(str(zf[n].shape).encode("utf-8"))
                    h.update(str(zf[n].dtype).encode("utf-8"))
                    h.update(zf[n].tobytes())
                file_hashes_a[rel] = h.hexdigest()
        else:
            with open(pa, "rb") as fa:
                ba = fa.read()
            with open(pb, "rb") as fb:
                bb = fb.read()
            file_hashes_a[rel] = sha256_bytes(ba)
            if ba != bb:
                diffs.append(f"文件内容不一致: {rel} (shaA={sha256_bytes(ba)[:12]} shaB={sha256_bytes(bb)[:12]})")

    if len(bk_j_a) != len(bk_j_b):
        diffs.append(f"backups json 数量不一致: A={len(bk_j_a)} B={len(bk_j_b)}")
    else:
        for idx, ((ta, na, pa), (tb, nb, pb)) in enumerate(zip(bk_j_a, bk_j_b)):
            if ta != tb:
                diffs.append(f"backups[{idx}] 回合不一致: A={na}(t={ta}) B={nb}(t={tb})")
            with open(pa, "rb") as fa:
                ba = fa.read()
            with open(pb, "rb") as fb:
                bb = fb.read()
            if ba != bb:
                diffs.append(f"backups[{idx}] json 内容不一致: {na} vs {nb}")

    if len(bk_n_a) != len(bk_n_b):
        diffs.append(f"backups npz 数量不一致: A={len(bk_n_a)} B={len(bk_n_b)}")
    else:
        for idx, ((ta, na, pa), (tb, nb, pb)) in enumerate(zip(bk_n_a, bk_n_b)):
            if ta != tb:
                diffs.append(f"backups npz[{idx}] 回合不一致: A={na}(t={ta}) B={nb}(t={tb})")
            npz_diffs = compare_npz_arrays(pa, pb)
            if npz_diffs:
                diffs.extend([f"backups[{idx}]({na}): {d}" for d in npz_diffs])

    return {
        "identical": len(diffs) == 0,
        "diffs": diffs,
        "checked_files_count": len(keys_a & keys_b),
        "checked_backup_json_count": min(len(bk_j_a), len(bk_j_b)),
        "checked_backup_npz_count": min(len(bk_n_a), len(bk_n_b)),
        "canonical_hashes": file_hashes_a,
        "operational_exemptions": list(OPERATIONAL_EXEMPTIONS),
    }


CATCHUP_COMMON_WORLD_KEYS = (
    "turn",
    "date",
    "seed",
    "diff",
    "bal",
    "tc",
    "nt",
    "grain",
    "prov",
    "army",
    "beilu",
    "wokou",
    "dang",
    "minxin",
    "fac",
    "loy",
    "flags",
    "active",
    "acc",
    "lastm",
    "nid",
    "soc",
    "zh",
    "cos",
    "abm",
    "org_ext",
    "roster",
    "posts",
)

CATCHUP_EXPECTED_OPERATIONAL_DIFFS = (
    "auto.woke / auto.defer / auto.queue / auto.seen / auto.hui / auto.hn / auto.last_adv: 逐日 tick 执行 pick_wakes 叫醒并推进 defer；catchup 静默补算要求 wake=[] 且保留待办直至下次正常 tick 唤醒",
    "ticks.jsonl: 逐日 tick 记 r='推进'；catchup 记 r='补' 与 wake=[]",
    "backups/: catchup 在单笔 J2 事务开始留 1 份备份；逐日 tick 每日留 1 份并保留最近 10 份",
    "inbox/*.jsonl / events/*: 记录口径随 wake/defer/单事务打包不同而正常分化",
)


def compare_catchup_numerical(tick_dir: str, catchup_dir: str, catchup_stdout_obj: dict[str, Any]) -> dict[str, Any]:
    """对比逐日 tick 与批量 auto catchup 的共同数值与 ABM NPZ 精确结果。"""
    diffs: list[str] = []

    if catchup_stdout_obj.get("wake") != []:
        diffs.append(f"catchup wake 不为空：{catchup_stdout_obj.get('wake')!r}")

    with open(os.path.join(tick_dir, "world.json"), encoding="utf-8") as f:
        w_tick = json.load(f)
    with open(os.path.join(catchup_dir, "world.json"), encoding="utf-8") as f:
        w_cu = json.load(f)

    compared_fields: list[str] = []
    for key in CATCHUP_COMMON_WORLD_KEYS:
        has_a = key in w_tick
        has_b = key in w_cu
        if not has_a and not has_b:
            continue
        compared_fields.append(key)
        va = w_tick.get(key)
        vb = w_cu.get(key)
        if canonical_json_bytes(va) != canonical_json_bytes(vb):
            diffs.append(f"world.{key} 不一致: tick={json.dumps(va, ensure_ascii=False)[:120]} vs catchup={json.dumps(vb, ensure_ascii=False)[:120]}")

    npz_a = os.path.join(tick_dir, "abm_state.npz")
    npz_b = os.path.join(catchup_dir, "abm_state.npz")
    if os.path.isfile(npz_a) and os.path.isfile(npz_b):
        npz_diffs = compare_npz_arrays(npz_a, npz_b)
        diffs.extend(npz_diffs)
    else:
        diffs.append("缺少 abm_state.npz，无法比对 ABM 数组")

    return {
        "identical": len(diffs) == 0,
        "diffs": diffs,
        "compared_world_fields": compared_fields,
        "npz_compared": True,
        "catchup_wake": catchup_stdout_obj.get("wake"),
        "expected_operational_diffs": list(CATCHUP_EXPECTED_OPERATIONAL_DIFFS),
    }


def determine_suite_exit_code(
    runs: list[dict[str, Any]],
    hashseed_checks: list[dict[str, Any]],
    catchup_check: dict[str, Any] | None,
    equiv_check: dict[str, Any] | None,
    manifest_ok: bool,
) -> int:
    """严格按退出码优先级汇总总退出码：3(安全/模型) > 2(缺项/不完整) > 1(阈值/确定性失败) > 0。"""
    if not manifest_ok:
        return EXIT_EVIDENCE_INCOMPLETE
    for run in runs:
        if run.get("security_violation"):
            return EXIT_SECURITY_INTERVENTION
    for comparison in (catchup_check, equiv_check):
        if comparison and comparison.get("exit_code") == EXIT_SECURITY_INTERVENTION:
            return EXIT_SECURITY_INTERVENTION
    for run in runs:
        if run.get("incomplete") or run.get("evidence_error"):
            return EXIT_EVIDENCE_INCOMPLETE
    if catchup_check is None or not catchup_check.get("ran_ok"):
        return EXIT_EVIDENCE_INCOMPLETE
    if equiv_check is None or not equiv_check.get("ran_ok"):
        return EXIT_EVIDENCE_INCOMPLETE

    for run in runs:
        if not run.get("all_gates_passed"):
            return EXIT_THRESHOLD_FAIL
    for hs in hashseed_checks:
        if not hs.get("identical"):
            return EXIT_THRESHOLD_FAIL
    if not catchup_check.get("identical"):
        return EXIT_THRESHOLD_FAIL
    if not equiv_check.get("identical"):
        return EXIT_THRESHOLD_FAIL
    return EXIT_PASS
