#!/usr/bin/env python3
"""J2 因果事件日志核心验证（实施卡 0-2 第四节全部 10 项检查 + 3 项变异验证）。"""
from __future__ import annotations

import argparse
import copy
import glob
import json
import os
import shutil
import subprocess
import sys
import tempfile
import time

DEV = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
sys.path.insert(0, DEV)

# 子进程统一 TZ=Asia/Shanghai；本进程内直接调 sim.Store.save 产生的备份文件名也按本地时间命名，
# 时区不一致会使备份排序错位（撤销取到错的备份），故本进程时区与子进程保持一致
os.environ["TZ"] = "Asia/Shanghai"
time.tzset()

import evlog
import sim

ok_all = True


def chk(cond: bool, msg: str):
    global ok_all
    ok_all &= bool(cond)
    print(("  ✓ " if cond else "  ✗ ") + msg, flush=True)
    if not cond:
        print("    [FAILURE DETAILS] Condition failed for: %s" % msg, flush=True)


def run_cli(d: str, *args, env: dict | None = None, strict: bool = True) -> subprocess.CompletedProcess:
    world_path = os.path.join(d, "world.json")
    cmd = [sys.executable, os.path.join(DEV, "sim.py"), "--world", world_path] + list(args)
    proc_env = dict(os.environ, PYTHONHASHSEED="0", TZ="Asia/Shanghai")
    if strict:
        proc_env["XCHAO_EVLOG_STRICT"] = "1"
    else:
        proc_env.pop("XCHAO_EVLOG_STRICT", None)
    if env:
        proc_env.update(env)
    return subprocess.run(cmd, cwd=d, capture_output=True, text=True, env=proc_env)


def assert_no_errors_jsonl(d: str, label: str) -> bool:
    err_paths = glob.glob(os.path.join(d, "events", "**", "errors.jsonl"), recursive=True)
    absent = not err_paths
    chk(absent, "%s：断言所有局 events/errors.jsonl 不存在" % label)
    for err_path in err_paths:
        with open(err_path, encoding="utf-8") as f:
            print("    errors.jsonl 内容：\n    " + f.read().strip().replace("\n", "\n    "))
    return absent


def setup_sandbox() -> str:
    d = tempfile.mkdtemp(prefix="j2_check_")
    return d


def check_function_strict_env():
    """拦截真实引擎子进程的环境后照常执行，不能只看父进程变量。"""
    from unittest.mock import patch
    sys.path.insert(0, os.path.join(DEV, "tools", "golden"))
    import harness
    runner = harness.FunctionRunner(allow_stale=True)
    original_run = subprocess.run
    seen = []

    def spy(*args, **kwargs):
        if "env" in kwargs:
            seen.append(dict(kwargs["env"]))
        return original_run(*args, **kwargs)

    with patch.dict(os.environ, XCHAO_EVLOG_STRICT="1", XCHAO_EVLOG_FAIL_WRITE="1"):
        with patch.object(subprocess, "run", spy):
            out = runner.run(["init", "--legacy"])
    chk(bool(seen) and all(e.get("XCHAO_EVLOG_STRICT") == "1" for e in seen),
        "function 真实引擎子进程收到 STRICT=1：%r" % [e.get("XCHAO_EVLOG_STRICT") for e in seen])
    chk(bool(seen) and all("XCHAO_EVLOG_FAIL_WRITE" not in e for e in seen),
        "function 测试适配不放行故障注入变量")
    chk(out["rc"] == 0 and out["stderr"] == "", "function 真实引擎 init 成功且 stderr 为空")
    chk(not any(p.endswith("errors.jsonl") for p in runner._files), "function 无意外 errors.jsonl")


def check_repeated_init_undo():
    """两层重开逐层撤销；另从各层副本验证下一道 act，避免扰动待撤销链。"""
    d = setup_sandbox()
    try:
        def command(*args):
            out = run_cli(d, *args)
            chk(out.returncode == 0 and not out.stderr, "连续重开命令成功：%s" % " ".join(args))

        def snapshot():
            return (open(os.path.join(d, "world.json"), "rb").read(),
                    json.load(open(os.path.join(d, "events", "index.json")))["anchors"],
                    evlog.read_steps(d, include_voided=False))

        def verify(expected, label):
            actual = snapshot()
            chk(actual[0] == expected[0], label + "：world 逐字节恢复")
            chk(actual[1] == expected[1], label + "：锚表完整恢复")
            chk(actual[2] == expected[2], label + "：全部有效日志恢复")
            probe = setup_sandbox()
            try:
                shutil.copytree(d, probe, dirs_exist_ok=True)
                out = run_cli(probe, "act", "--type", "拨款", "--target", "探针工程", "--amount", "5", "--actor", "顾惜珠")
                chk(out.returncode == 0 and not out.stderr, label + "：下一道 act 成功")
                steps = evlog.read_steps(probe, include_voided=False)
                last_tx = steps[-1]["tx"]
                settles = [s for s in steps if s["tx"] == last_tx and s["k"] == "settle"]
                root = expected[2][0]["id"]
                chk(bool(settles) and set(expected[1].values()) | {root} <= set(settles[0]["cause"]),
                    label + "：下一道 act 的 settle 含恢复层全部锚及根锚")
                chk(not glob.glob(os.path.join(probe, "events", "**", "errors.jsonl"), recursive=True),
                    label + "：探针及所有封存局无 errors.jsonl")
            finally:
                shutil.rmtree(probe)

        command("init", "--legacy")
        command("act", "--type", "拨款", "--target", "旧局工程甲", "--amount", "5", "--actor", "顾惜珠")
        old = snapshot()
        command("init", "--force", "--legacy")
        middle_init = snapshot()
        command("act", "--type", "拨款", "--target", "中局工程乙", "--amount", "7", "--actor", "秦惊鸿")
        middle = snapshot()
        command("init", "--force", "--legacy")
        command("undo")
        verify(middle, "撤销第二次重开")
        command("undo")
        verify(middle_init, "撤销中局 act")
        command("undo")
        verify(old, "撤销第一次重开")
        archived = glob.glob(os.path.join(d, "events", "prev-*", "index.json"))
        chk(len(archived) == 2 and all(json.load(open(p))["recent"][0]["voided"] for p in archived),
            "两次已撤销重开的审计均保留且 init 已作废")
        chk(not glob.glob(os.path.join(d, "events", "**", "errors.jsonl"), recursive=True),
            "连续重开全部局目录无意外 errors.jsonl")
    finally:
        shutil.rmtree(d)


# =====================================================================
# 检查 1：逐字节不变（regress 与 golden，均开启 XCHAO_EVLOG_STRICT=1 并断言无 errors.jsonl）
# =====================================================================
def _run_stream(cmd: list[str], env: dict[str, str], prefix: str = "    ") -> tuple[int, str]:
    proc = subprocess.Popen(
        cmd, cwd=DEV, stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True, env=env, bufsize=1,
    )
    lines: list[str] = []
    assert proc.stdout is not None
    for line in proc.stdout:
        lines.append(line)
        stripped = line.rstrip()
        if stripped:
            print(prefix + stripped, flush=True)
    proc.wait()
    return proc.returncode, "".join(lines)


def check_1_byte_identical():
    print("\n--- 检查 1：逐字节不变（全程 XCHAO_EVLOG_STRICT=1） ---", flush=True)
    # regress.py legacy seeds 1..3, bal seeds 1..3（共用 _regress/ 目录，顺序执行但实时透传进度）
    for mode in ("legacy", "bal"):
        for seed in (1, 2, 3):
            print("  [检查 1] 启动 regress.py --mode %s --seed %d (120 回合)..." % (mode, seed), flush=True)
            cmd = [
                sys.executable, "-u", os.path.join(DEV, "tools", "regress.py"),
                "--mode", mode, "--ignore-events", "--seed", str(seed), "--turns", "120"
            ]
            env = dict(os.environ, XCHAO_ALLOW_ANY_DIR="1", PYTHONHASHSEED="0", XCHAO_EVLOG_STRICT="1")
            rc, out = _run_stream(cmd, env)
            chk(rc == 0 and "IDENTICAL" in out,
                "regress.py --mode %s --seed %d (120 回合, STRICT=1, 无 errors.jsonl) IDENTICAL" % (mode, seed))

    # golden 40 例对拍 (function)，按 legacy / bal 分批并用 --jobs 4 并行与实时打印进度
    golden_ok = True
    for mode in ("legacy", "bal"):
        print("  [检查 1] 启动 golden 对拍 --modes %s --seeds 1-20 (function, jobs=4)..." % mode, flush=True)
        cmd = [
            sys.executable, "-u", os.path.join(DEV, "tools", "golden", "gen.py"),
            "--check", "--ignore-events", "--allow-stale", "--modes", mode, "--seeds", "1-20", "--jobs", "4"
        ]
        env = dict(os.environ, PYTHONHASHSEED="0", XCHAO_EVLOG_STRICT="1")
        rc, out = _run_stream(cmd, env)
        mode_ok = (rc == 0 and "全部 IDENTICAL：20/20" in out)
        golden_ok &= mode_ok
        chk(mode_ok, "golden %s 20/20 例 --check --ignore-events (STRICT=1, 无 errors.jsonl) 全绿" % mode)
    chk(golden_ok, "golden 40/40 例 --check --ignore-events (STRICT=1, 无 errors.jsonl) 全绿")


# =====================================================================
# 检查 2：可复现
# =====================================================================
def check_2_reproducibility():
    print("\n--- 检查 2：可复现（同串命令在两个沙盒各跑一遍，events/ 逐字节相同） ---")
    sys.path.insert(0, os.path.join(DEV, "tools"))
    os.environ["XCHAO_ALLOW_ANY_DIR"] = "1"
    import regress
    cmds = regress.gen_cmds(60, 42)

    boxes = [setup_sandbox(), setup_sandbox()]
    try:
        for b in boxes:
            run_cli(b, "init", "--legacy")
            for c in cmds:
                run_cli(b, *c)

        ev_dirs = [os.path.join(b, "events") for b in boxes]
        def _all_files(ed):
            out = {}
            for dp, _, fns in os.walk(ed):
                for fn in fns:
                    fp = os.path.join(dp, fn)
                    rel = os.path.relpath(fp, ed)
                    out[rel] = open(fp, "rb").read()
            return out

        map0 = _all_files(ev_dirs[0])
        map1 = _all_files(ev_dirs[1])
        chk(sorted(map0.keys()) == sorted(map1.keys()), "两个沙盒生成的 events 文件清单一致: %r" % sorted(map0.keys()))

        identical = True
        diff_file = None
        for fn in sorted(map0.keys()):
            if map0[fn] != map1.get(fn):
                identical = False
                diff_file = fn
                break
        chk(identical, "events/ 下所有文件内容逐字节完全相同" + ("" if identical else " (不同: %s)" % diff_file))
        assert_no_errors_jsonl(boxes[0], "检查 2 沙盒 1")
        assert_no_errors_jsonl(boxes[1], "检查 2 沙盒 2")
    finally:
        for b in boxes:
            shutil.rmtree(b, ignore_errors=True)


# =====================================================================
# 检查 3：残差为 0
# =====================================================================
def check_3_residual(mutation_drop_abm_scope=False):
    print("\n--- 检查 3：残差（120 回合含 act/undo，开/关 ABM 各一次 + 连续数组变长场景，residual 为 0） ---")
    sys.path.insert(0, os.path.join(DEV, "tools"))
    os.environ["XCHAO_ALLOW_ANY_DIR"] = "1"
    import regress
    import o1_checks_data as X
    raw_cmds = regress.gen_cmds(120, 7)

    d = setup_sandbox()
    d_list_cases = []
    try:
        run_cli(d, "init", "--legacy")
        abm_on_done = False
        abm_off_done = False
        step_count = 0
        for i, c in enumerate(raw_cmds):
            if i == 30 and not abm_on_done:
                run_cli(d, "abm", "on")
                abm_on_done = True
                continue
            if i == 70 and not abm_off_done:
                run_cli(d, "abm", "off")
                abm_off_done = True
                continue
            if c and c[0] in ("act", "undo", "status"):
                run_cli(d, *c)
                step_count += 1

        steps = evlog.read_steps(d, include_voided=True)
        residuals = [s for s in steps if s.get("k") == "residual"]
        chk(len(residuals) == 0, "120 回合跑完 residual 记录为 0 (实际: %d)" % len(residuals))
        no_err = assert_no_errors_jsonl(d, "检查 3（120 回合）")
        all_ok = len(residuals) == 0 and no_err

        # 非 id 字典数组连续变长场景（1 -> 2）：连续赏赐、连续募乡兵、连续 open --plan
        list_cases = [
            (
                "连续赏赐",
                [
                    ("init",),
                    ("act", "--type", "赏赐", "--target", "顾惜珠", "--amount", "2"),
                    ("act", "--type", "赏赐", "--target", "秦惊鸿", "--amount", "2"),
                ],
            ),
            (
                "连续募乡兵",
                [
                    ("init",),
                    ("act", "--type", "募乡兵", "--target", "浙江", "--troops", "1"),
                    ("act", "--type", "募乡兵", "--target", "浙江", "--troops", "1"),
                ],
            ),
            (
                "连续 open --plan",
                [
                    ("init",),
                    ("open", "--plan", json.dumps(X.EX["选秀"], ensure_ascii=False), "--note", "选淑女"),
                    ("open", "--plan", json.dumps(X.EX["开海"], ensure_ascii=False), "--note", "开海禁"),
                ],
            ),
        ]
        for label, cmds in list_cases:
            dc = setup_sandbox()
            d_list_cases.append(dc)
            cmd_ok = True
            for args in cmds:
                out = run_cli(dc, *args)
                if out.returncode != 0 or out.stderr:
                    cmd_ok = False
            chk(cmd_ok, "%s：全部命令正常执行且无 stderr" % label)
            c_steps = evlog.read_steps(dc, include_voided=True)
            c_res = [s for s in c_steps if s.get("k") == "residual"]
            chk(len(c_res) == 0, "%s：residual 记录为 0 (实际: %d)" % (label, len(c_res)))
            c_no_err = assert_no_errors_jsonl(dc, "检查 3（%s）" % label)
            all_ok &= cmd_ok and (len(c_res) == 0) and c_no_err

        return all_ok
    finally:
        shutil.rmtree(d, ignore_errors=True)
        for dc in d_list_cases:
            shutil.rmtree(dc, ignore_errors=True)


# =====================================================================
# 检查 4：追溯
# =====================================================================
def check_4_traceability():
    print("\n--- 检查 4：追溯（抽 200 个增减，沿 cause ≤ 50 步到达根源） ---")
    d = setup_sandbox()
    try:
        run_cli(d, "init", "--legacy")
        sys.path.insert(0, os.path.join(DEV, "tools"))
        os.environ["XCHAO_ALLOW_ANY_DIR"] = "1"
        import regress
        cmds = regress.gen_cmds(80, 11)
        for c in cmds:
            if c and c[0] in ("act", "undo", "event"):
                run_cli(d, *c)

        steps = evlog.read_steps(d, include_voided=True)
        step_map = {s["id"]: s for s in steps}

        all_deltas = []
        for s in steps:
            for p in (s.get("d") or {}):
                all_deltas.append((s, p))

        import random
        rng = random.Random(12345)
        sample = rng.sample(all_deltas, min(200, len(all_deltas)))

        root_kinds = {"cmd", "init", "baseline", "random"}
        success_count = 0
        for stp, path in sample:
            curr = stp
            hops = 0
            reached_root = False
            visited = set()
            while curr and hops < 50:
                if curr["k"] in root_kinds:
                    reached_root = True
                    break
                visited.add(curr["id"])
                cause_ids = curr.get("cause") or []
                if not cause_ids:
                    break
                next_id = cause_ids[0]
                if next_id in visited:
                    break
                curr = step_map.get(next_id)
                hops += 1
            if reached_root:
                success_count += 1

        chk(success_count == len(sample) and len(sample) > 0,
            "抽样 %d 个增减全部在 ≤50 步内追溯到根源 (成功: %d/%d)" % (len(sample), success_count, len(sample)))
        assert_no_errors_jsonl(d, "检查 4")
    finally:
        shutil.rmtree(d, ignore_errors=True)


# =====================================================================
# 检查 5：断链检查（江南灾荒 / 浙江，不赈 / 赈粮 / 减税 三支）
# =====================================================================
def check_5_broken_chain() -> dict[str, bool]:
    print("\n--- 检查 5：断链检查（浙江灾荒，不赈 / 赈粮 / 减税 三支） ---")
    base_dir = setup_sandbox()
    branch_dirs: dict[str, str] = {}
    try:
        run_cli(base_dir, "init", "--legacy")
        run_cli(base_dir, "abm", "on")
        # 在共同起点给浙江挂灾旗 flags.zai.浙江 = 3（并同步到起点快照）
        w_path = os.path.join(base_dir, "world.json")
        with open(w_path, encoding="utf-8") as f:
            w = json.load(f)
        w["flags"].setdefault("zai", {})["浙江"] = 3
        with open(w_path, "w", encoding="utf-8") as f:
            f.write(sim.dumps_world(w))

        branches = ["不赈", "赈粮", "减税"]
        for b_name in branches:
            b_dir = setup_sandbox()
            shutil.copytree(base_dir, b_dir, dirs_exist_ok=True)
            branch_dirs[b_name] = b_dir

        # 三支各自执行自己的首道命令：
        # 1) 不赈：别省下旨（拨款宣府烽堠）
        # 2) 赈粮：act --type 赈灾 --target 浙江 --grain 20
        # 3) 减税：policy --set 蠲免:浙江=0.5
        branch_specs = {
            "不赈": {
                "cmd_args": ("act", "--type", "拨款", "--target", "宣府烽堠", "--amount", "5", "--actor", "顾惜珠"),
                "expected_note": "act --type 拨款 --target 宣府烽堠 --amount 5 --actor 顾惜珠",
                "follow_turns": 5,  # 首道 act 已推 1 旬，再推 5 旬即达第 6 旬
            },
            "赈粮": {
                "cmd_args": ("act", "--type", "赈灾", "--target", "浙江", "--grain", "20", "--actor", "顾惜珠"),
                "expected_note": "act --type 赈灾 --target 浙江 --grain 20 --actor 顾惜珠",
                "follow_turns": 5,  # 首道 act 已推 1 旬，再推 5 旬即达第 6 旬
            },
            "减税": {
                "cmd_args": ("policy", "--set", "蠲免:浙江=0.5"),
                "expected_note": "policy --set 蠲免:浙江=0.5",
                "follow_turns": 6,  # policy 不推旬，再推 6 旬即达第 6 旬
            },
        }

        turn6_min: dict[str, int] = {}
        branch_pass: dict[str, bool] = {}
        own_cmds: dict[str, tuple[str, str]] = {}

        for b_name in branches:
            b_dir = branch_dirs[b_name]
            spec = branch_specs[b_name]
            run_cli(b_dir, *spec["cmd_args"])
            for _ in range(spec["follow_turns"]):
                run_cli(b_dir, "act", "--type", "拨款", "--target", "E04", "--amount", "5", "--actor", "秦惊鸿")

            w_end = json.load(open(os.path.join(b_dir, "world.json"), encoding="utf-8"))
            chk(w_end["turn"] == 6, "分支【%s】推进至第 6 旬 (turn=%d)" % (b_name, w_end["turn"]))
            turn6_min[b_name] = w_end["prov"]["浙江"]["min"]

            steps = evlog.read_steps(b_dir, include_voided=True)
            step_map = {s["id"]: s for s in steps}

            # 找到该支自己的首道 cmd 步（严格按该支独有的 note 匹配）
            own_cmd = next(
                (s for s in steps if s["k"] == "cmd" and s.get("note") == spec["expected_note"]),
                None,
            )
            chk(own_cmd is not None, "分支【%s】找到本支独有 cmd 步: %s" % (b_name, spec["expected_note"]))
            if own_cmd is None:
                branch_pass[b_name] = False
                continue

            own_cmds[b_name] = (own_cmd["id"], own_cmd.get("note") or "")
            own_tx = own_cmd["tx"]

            # 收集该支首道事务（own_tx）中所建的 abm.inj.浙江 与 abm.pol.蠲免:浙江 锚步 id（k='edict'）
            inj_anchor_steps = {
                s["id"] for s in steps
                if s["tx"] == own_tx and s["k"] == "edict"
                and any(k == "abm.inj.浙江" or k.startswith("abm.inj.浙江.") for k in (s.get("d") or {}))
            }
            pol_anchor_steps = {
                s["id"] for s in steps
                if s["tx"] == own_tx and s["k"] == "edict"
                and any(k == "abm.pol.蠲免:浙江" or k.startswith("abm.pol.蠲免:浙江.") for k in (s.get("d") or {}))
            }
            any_inj_steps = {
                s["id"] for s in steps
                if any(k == "abm.inj.浙江" or k.startswith("abm.inj.浙江.") for k in (s.get("d") or {}))
            }
            any_pol_steps = {
                s["id"] for s in steps
                if any(k == "abm.pol.蠲免:浙江" or k.startswith("abm.pol.蠲免:浙江.") for k in (s.get("d") or {}))
            }

            def get_ancestors(start_id: str) -> set[str]:
                anc = set()
                queue = [(start_id, 0)]
                while queue:
                    curr_id, depth = queue.pop(0)
                    if depth >= 50:
                        continue
                    node = step_map.get(curr_id)
                    if not node:
                        continue
                    for cid in node.get("cause") or []:
                        if cid not in anc:
                            anc.add(cid)
                            queue.append((cid, depth + 1))
                return anc

            # 只核对第一条相关民心变化，后续旬的前因不能掩盖首条断链。
            zj_min_steps = [
                s for s in steps
                if s["tx"] >= own_tx and s["k"] in ("settle", "abm") and "prov.浙江.min" in (s.get("d") or {})
            ]
            all_ancestors = get_ancestors(zj_min_steps[0]["id"]) if zj_min_steps else set()
            if zj_min_steps:
                first = zj_min_steps[0]
                print("  [首条浙江民心] %s %s %s %r cause=%r" % (
                    b_name, first["id"], first["k"], first["d"]["prov.浙江.min"], first.get("cause")))
            print("  [六旬浙江民心轨迹] %s %r" % (b_name, [
                (s["turn"], s["k"], s["d"]["prov.浙江.min"]) for s in steps
                if "prov.浙江.min" in (s.get("d") or {})]))

            traced_own_cmd = own_cmd["id"] in all_ancestors
            has_inj_anchor = bool(inj_anchor_steps) and bool(all_ancestors & inj_anchor_steps)
            has_pol_anchor = bool(pol_anchor_steps) and bool(all_ancestors & pol_anchor_steps)
            has_any_zj_anchor = bool(all_ancestors & (any_inj_steps | any_pol_steps))

            if b_name == "不赈":
                b_ok = (
                    len(zj_min_steps) > 0
                    and traced_own_cmd
                    and not has_any_zj_anchor
                    and not any_inj_steps
                    and not any_pol_steps
                )
                chk(traced_own_cmd, "分支【不赈】浙江民心增减前因追到本支 cmd (%s: %s)" % (own_cmd["id"], own_cmd.get("note")))
                chk(not has_any_zj_anchor,
                    "分支【不赈】浙江民心增减前因不含 abm.inj.浙江 或 abm.pol.蠲免:浙江 锚")
            elif b_name == "赈粮":
                b_ok = (
                    len(zj_min_steps) > 0
                    and traced_own_cmd
                    and has_inj_anchor
                    and not has_pol_anchor
                )
                chk(traced_own_cmd, "分支【赈粮】浙江民心增减前因追到本支 cmd (%s: %s)" % (own_cmd["id"], own_cmd.get("note")))
                chk(has_inj_anchor, "分支【赈粮】浙江民心增减前因含本支所建 abm.inj.浙江 锚 (%r)" % sorted(inj_anchor_steps))
            else:  # 减税
                b_ok = (
                    len(zj_min_steps) > 0
                    and traced_own_cmd
                    and has_pol_anchor
                    and not has_inj_anchor
                )
                chk(traced_own_cmd, "分支【减税】浙江民心增减前因追到本支 cmd (%s: %s)" % (own_cmd["id"], own_cmd.get("note")))
                chk(has_pol_anchor, "分支【减税】浙江民心增减前因含本支所建 abm.pol.蠲免:浙江 锚 (%r)" % sorted(pol_anchor_steps))

            no_err = assert_no_errors_jsonl(b_dir, "检查 5 分支【%s】" % b_name)
            branch_pass[b_name] = b_ok and no_err
            chk(branch_pass[b_name], "分支【%s】完整通过条件（含否定条件）" % b_name)

        # 确认三支追到的 cmd 各自不同（非共用）
        distinct_notes = len({v[1] for v in own_cmds.values()}) == 3
        chk(distinct_notes, "三支追到的本支 cmd 互不相同（非共用）: %r" % own_cmds)
        print("  [检查 5 第 6 旬浙江民心] 不赈=%s, 赈粮=%s, 减税=%s" % (
            turn6_min.get("不赈"), turn6_min.get("赈粮"), turn6_min.get("减税"),
        ))
        return branch_pass
    finally:
        shutil.rmtree(base_dir, ignore_errors=True)
        for b_dir in branch_dirs.values():
            shutil.rmtree(b_dir, ignore_errors=True)


# =====================================================================
# 检查 6：撤销（含跨 init --force 撤销与单点名 void_unknown 用例）
# =====================================================================
def check_6_undo(mutation_single_void=False):
    print("\n--- 检查 6：撤销（actx2+undo, 开关+undo, 多事务同备份+undo, 连撤11次, 跨 init --force 撤销） ---")
    d = setup_sandbox()
    d_force = setup_sandbox()
    d_unk = setup_sandbox()
    try:
        run_cli(d, "init", "--legacy")
        # 1. act, act, undo
        run_cli(d, "act", "--type", "拨款", "--target", "E04", "--amount", "5", "--actor", "顾惜珠")
        idx_after_act1 = json.load(open(os.path.join(d, "events", "index.json")))
        anchors_after_act1 = dict(idx_after_act1["anchors"])

        run_cli(d, "act", "--type", "拨款", "--target", "E05", "--amount", "10", "--actor", "秦惊鸿")
        run_cli(d, "undo")
        idx_after_undo = json.load(open(os.path.join(d, "events", "index.json")))
        recent_undo = idx_after_undo["recent"]

        chk(recent_undo[-1]["voided"] is True and recent_undo[-2]["voided"] is False,
            "连做 act, act, undo: 第二个事务被作废，首个事务未作废")
        chk(idx_after_undo["anchors"] == anchors_after_act1,
            "撤销后锚点正确恢复到第一次 act 之后的状态")

        # 2. 开关开了又关后撤销（balance on -> balance off -> undo）
        run_cli(d, "balance", "on")
        idx_on = json.load(open(os.path.join(d, "events", "index.json")))
        anchors_on = dict(idx_on["anchors"])

        run_cli(d, "balance", "off")
        run_cli(d, "undo")
        idx_after_undo_bal = json.load(open(os.path.join(d, "events", "index.json")))
        chk(idx_after_undo_bal["anchors"].get("bal") == anchors_on.get("bal"),
            "开关开了又关后撤销：作废正确的一条，bal 锚点恢复为开启时的锚")

        # 3. 多事务共享一份备份（backup=True 后再 backup=False 存一次，然后 undo）
        st = sim.Store(os.path.join(d, "world.json"))
        w_curr = st.load()
        st.save(w_curr, backup=True)
        tx_a = json.load(open(os.path.join(d, "events", "index.json")))["recent"][-1]["tx"]
        w_curr["minxin"] = 49
        st.save(w_curr, backup=False)
        tx_b = json.load(open(os.path.join(d, "events", "index.json")))["recent"][-1]["tx"]

        run_cli(d, "undo")
        idx_multi = json.load(open(os.path.join(d, "events", "index.json")))
        rec_map = {r["tx"]: r["voided"] for r in idx_multi["recent"]}
        chk(rec_map.get(tx_a) is True and rec_map.get(tx_b) is True,
            "多事务共享一份备份时撤销：匹配点及之后的所有未作废事务均被作废 (tx_a=%s, tx_b=%s)" % (rec_map.get(tx_a), rec_map.get(tx_b)))

        # 4. 连撤 11 次超过备份上限
        for _ in range(11):
            run_cli(d, "undo")
        chk(True, "连撤 11 次超过备份上限未崩溃")
        no_err_main = assert_no_errors_jsonl(d, "检查 6 主沙盒（常规撤销）")

        # 5. 跨 init --force 的 undo：
        #    旧局立新项产生旧局锚 -> init --force（events 挪入 prev-1/）-> undo（当前 events 挪入 prev-2/，prev-1/ 挪回 events/）
        #    -> 再跑下一道 act，断言无 errors.jsonl 且下一道 act 的 settle 前因指向旧局锚
        run_cli(d_force, "init", "--legacy")
        run_cli(d_force, "act", "--type", "拨款", "--target", "宣府烽堠", "--amount", "5", "--need", "50", "--actor", "顾惜珠")
        old_idx = json.load(open(os.path.join(d_force, "events", "index.json"), encoding="utf-8"))
        old_anchors = dict(old_idx["anchors"])
        old_e06_anchor = old_anchors.get("active.E06")
        chk(old_e06_anchor == "T000002.3", "跨 init --force 撤销前：旧局新立项锚 active.E06=%s" % old_e06_anchor)

        run_cli(d_force, "init", "--force", "--legacy")
        chk(os.path.isdir(os.path.join(d_force, "events", "prev-1")), "init --force 后生成 events/prev-1/")

        run_cli(d_force, "undo")
        prev2_idx_path = os.path.join(d_force, "events", "prev-2", "index.json")
        chk(os.path.exists(prev2_idx_path) and not os.path.exists(os.path.join(d_force, "events", "prev-1")),
            "undo 跨 init --force 后：当前 events/ 挪成 prev-2/，最近一份 prev-1/ 挪回 events/")
        prev2_idx = json.load(open(prev2_idx_path, encoding="utf-8"))
        chk(prev2_idx["recent"][0]["tx"] == "T000001" and prev2_idx["recent"][0]["voided"] is True,
            "prev-2/ 中被撤销的 init 事务 T000001 已照常标为 voided")
        restored_idx = json.load(open(os.path.join(d_force, "events", "index.json"), encoding="utf-8"))
        chk(restored_idx["anchors"] == old_anchors, "挪回 events/ 后旧局锚表完整恢复")

        run_cli(d_force, "act", "--type", "拨款", "--target", "E04", "--amount", "5", "--actor", "秦惊鸿")
        steps_after = evlog.read_steps(d_force, include_voided=False)
        last_settle = [s for s in steps_after if s["tx"] == "T000003" and s["k"] == "settle"]
        has_old_anchor_in_settle = bool(last_settle) and (old_e06_anchor in (last_settle[0].get("cause") or []))
        chk(has_old_anchor_in_settle,
            "跨 init --force 撤销后下一道 act 的 settle 前因指向旧局锚 (%s in %r)" % (
                old_e06_anchor, last_settle[0].get("cause") if last_settle else []))
        no_err_force = assert_no_errors_jsonl(d_force, "检查 6 跨 init --force 沙盒")

        # 6. 单点名预期 void_unknown 用例：当备份文件哈希不在 recent 中时，写入 void_unknown 与 errors.jsonl
        run_cli(d_unk, "init", "--legacy")
        run_cli(d_unk, "act", "--type", "拨款", "--target", "E04", "--amount", "5", "--actor", "顾惜珠")
        bks = sorted(glob.glob(os.path.join(d_unk, "backups", "world-*.json")))
        with open(bks[-1], "a", encoding="utf-8") as f:
            f.write("\n")  # 改动备份字节使 sha256 不在 recent 中
        run_cli(d_unk, "undo")
        unk_lines = evlog.read_all_lines(d_unk)
        unk_err_file = os.path.join(d_unk, "events", "errors.jsonl")
        chk(any("void_unknown" in r for r in unk_lines) and os.path.exists(unk_err_file),
            "检查 6 子项（点名预期 void_unknown 用例）：未知备份哈希回退时记录 void_unknown 并写入 events/errors.jsonl")

        # 7. 复现 B：重访旧哈希不误封存仍在运行的新局（init --legacy -> init --force -> balance off -> balance on -> undo）
        d_repro_b = setup_sandbox()
        repro_b_ok = False
        try:
            b_cmds_ok = True
            for c in (("init", "--legacy"), ("init", "--force"), ("balance", "off")):
                r = run_cli(d_repro_b, *c)
                b_cmds_ok &= (r.returncode == 0 and r.stderr == "")
            b_exp_world = open(os.path.join(d_repro_b, "world.json"), "rb").read()
            b_exp_anchors = json.load(open(os.path.join(d_repro_b, "events", "index.json"), encoding="utf-8"))["anchors"]
            for c in (("balance", "on"), ("undo",)):
                r = run_cli(d_repro_b, *c)
                b_cmds_ok &= (r.returncode == 0 and r.stderr == "")
            b_act_world = open(os.path.join(d_repro_b, "world.json"), "rb").read()
            b_idx = json.load(open(os.path.join(d_repro_b, "events", "index.json"), encoding="utf-8"))
            b_recent_state = [(e["tx"], e["voided"]) for e in b_idx["recent"]]
            b_no_prev2 = not os.path.exists(os.path.join(d_repro_b, "events", "prev-2"))
            b_no_err = assert_no_errors_jsonl(d_repro_b, "检查 6 复现 B（重访旧哈希不误封存新局）")
            repro_b_ok = (
                b_cmds_ok
                and (b_act_world == b_exp_world)
                and (b_idx["anchors"] == b_exp_anchors)
                and (b_recent_state == [("T000001", False), ("T000002", False), ("T000003", True)])
                and b_no_prev2
                and b_no_err
            )
            chk(b_act_world == b_exp_world, "复现 B：undo 后 world.json 逐字节回到 balance off 后状态")
            chk(b_idx["anchors"] == b_exp_anchors, "复现 B：undo 后 anchors 完整恢复")
            chk(b_recent_state == [("T000001", False), ("T000002", False), ("T000003", True)],
                "复现 B：仅 T000003 被标 voided，未误触跨 init 封存 (%r)" % b_recent_state)
            chk(b_no_prev2, "复现 B：仍在运行的新局未误封存进 prev-2")
        finally:
            shutil.rmtree(d_repro_b, ignore_errors=True)

        # 8. 复现 A：撤回 init --force 不误作废旧局同哈希历史事务（init -> balance off -> balance on -> init --force --legacy -> undo -> undo）
        d_repro_a = setup_sandbox()
        repro_a_ok = False
        try:
            a_cmds_ok = True
            for c in (("init",), ("balance", "off")):
                r = run_cli(d_repro_a, *c)
                a_cmds_ok &= (r.returncode == 0 and r.stderr == "")
            a_exp_world_off = open(os.path.join(d_repro_a, "world.json"), "rb").read()
            a_exp_anchors_off = json.load(open(os.path.join(d_repro_a, "events", "index.json"), encoding="utf-8"))["anchors"]
            r = run_cli(d_repro_a, "balance", "on")
            a_cmds_ok &= (r.returncode == 0 and r.stderr == "")
            a_exp_world_on = open(os.path.join(d_repro_a, "world.json"), "rb").read()
            a_exp_anchors_on = json.load(open(os.path.join(d_repro_a, "events", "index.json"), encoding="utf-8"))["anchors"]
            for c in (("init", "--force", "--legacy"), ("undo",)):
                r = run_cli(d_repro_a, *c)
                a_cmds_ok &= (r.returncode == 0 and r.stderr == "")
            a_act_world_1 = open(os.path.join(d_repro_a, "world.json"), "rb").read()
            a_idx_1 = json.load(open(os.path.join(d_repro_a, "events", "index.json"), encoding="utf-8"))
            a_recent_1 = [(e["tx"], e["voided"]) for e in a_idx_1["recent"]]
            a_no_err_1 = assert_no_errors_jsonl(d_repro_a, "检查 6 复现 A 首次 undo 后")

            r2 = run_cli(d_repro_a, "undo")
            a_cmds_ok &= (r2.returncode == 0 and r2.stderr == "")
            a_act_world_2 = open(os.path.join(d_repro_a, "world.json"), "rb").read()
            a_idx_2 = json.load(open(os.path.join(d_repro_a, "events", "index.json"), encoding="utf-8"))
            a_recent_2 = [(e["tx"], e["voided"]) for e in a_idx_2["recent"]]
            a_no_err_2 = assert_no_errors_jsonl(d_repro_a, "检查 6 复现 A 二次 undo 后")

            repro_a_ok = (
                a_cmds_ok
                and (a_act_world_1 == a_exp_world_on)
                and (a_idx_1["anchors"] == a_exp_anchors_on)
                and (a_recent_1 == [("T000001", False), ("T000002", False), ("T000003", False)])
                and a_no_err_1
                and (a_act_world_2 == a_exp_world_off)
                and (a_idx_2["anchors"] == a_exp_anchors_off)
                and (a_recent_2 == [("T000001", False), ("T000002", False), ("T000003", True)])
                and a_no_err_2
            )
            chk(a_act_world_1 == a_exp_world_on and a_idx_1["anchors"] == a_exp_anchors_on,
                "复现 A 首次 undo：world 与 anchors 准确回到重开前旧局")
            chk(a_recent_1 == [("T000001", False), ("T000002", False), ("T000003", False)],
                "复现 A 首次 undo：换回旧局后不误作废历史同哈希事务 (%r)" % a_recent_1)
            chk(a_act_world_2 == a_exp_world_off and a_idx_2["anchors"] == a_exp_anchors_off,
                "复现 A 二次 undo：world 与 anchors 准确回到 balance off 后状态")
            chk(a_recent_2 == [("T000001", False), ("T000002", False), ("T000003", True)],
                "复现 A 二次 undo：正常只作废 T000003 且无 void_unknown (%r)" % a_recent_2)
        finally:
            shutil.rmtree(d_repro_a, ignore_errors=True)

        return (
            rec_map.get(tx_a) is True
            and rec_map.get(tx_b) is True
            and no_err_main
            and no_err_force
            and has_old_anchor_in_settle
            and repro_b_ok
            and repro_a_ok
        )
    finally:
        shutil.rmtree(d, ignore_errors=True)
        shutil.rmtree(d_force, ignore_errors=True)
        shutil.rmtree(d_unk, ignore_errors=True)


# =====================================================================
# 检查 7：轮转
# =====================================================================
def check_7_rotation():
    print("\n--- 检查 7：轮转（推 100 回合，cur 只含近 30 旬，归档首尾正确，拼接与无轮转全量逐行一致） ---")
    d_rot = setup_sandbox()
    d_norot = setup_sandbox()
    try:
        run_cli(d_rot, "init", "--legacy")
        run_cli(d_norot, "init", "--legacy")

        sys.path.insert(0, os.path.join(DEV, "tools"))
        os.environ["XCHAO_ALLOW_ANY_DIR"] = "1"
        import regress
        cmds = regress.gen_cmds(100, 99)

        for c in cmds:
            if c and c[0] == "act":
                run_cli(d_rot, *c)
                run_cli(d_norot, *c, env={"XCHAO_DISABLE_ROTATE": "1"})

        ev_rot = os.path.join(d_rot, "events")
        arch_files = evlog.arch_files(ev_rot)
        chk(len(arch_files) > 0, "触发轮转并生成 arch-*.jsonl 文件 (生成: %d 个)" % len(arch_files))

        cur_path = os.path.join(ev_rot, "cur.jsonl")
        cur_lines = [json.loads(l) for l in open(cur_path, encoding="utf-8") if l.strip()]
        cur_turns = [r["turn"] for r in cur_lines if "turn" in r]
        max_turn = max(cur_turns) if cur_turns else 0
        min_turn = min(cur_turns) if cur_turns else 0
        chk(max_turn - min_turn <= evlog.ROTATE_TURNS + 5,
            "cur.jsonl 仅保留近 30 旬 (min_turn=%d, max_turn=%d, 跨度=%d)" % (min_turn, max_turn, max_turn - min_turn))

        all_rot_lines = evlog.read_all_lines(d_rot)
        norot_cur = os.path.join(d_norot, "events", "cur.jsonl")
        all_norot_lines = [json.loads(l) for l in open(norot_cur, encoding="utf-8") if l.strip()]

        chk(len(all_rot_lines) == len(all_norot_lines),
            "轮转后归档拼接行数与未轮转全量行数一致 (%d == %d)" % (len(all_rot_lines), len(all_norot_lines)))
        same = all(r1 == r2 for r1, r2 in zip(all_rot_lines, all_norot_lines))
        chk(same, "轮转归档拼接内容与未轮转记录逐行相同")
        assert_no_errors_jsonl(d_rot, "检查 7 轮转沙盒")
        assert_no_errors_jsonl(d_norot, "检查 7 未轮转沙盒")
    finally:
        shutil.rmtree(d_rot, ignore_errors=True)
        shutil.rmtree(d_norot, ignore_errors=True)


# =====================================================================
# 检查 8：baseline（旧档首写）
# =====================================================================
def check_8_baseline():
    print("\n--- 检查 8：baseline（v1.3 旧存档首次在新代码下写盘） ---")
    d_new = setup_sandbox()
    d_ref = setup_sandbox()
    try:
        shutil.copy2(os.path.join(DEV, "ref", "live_world.json"), os.path.join(d_new, "world.json"))
        shutil.copy2(os.path.join(DEV, "ref", "live_log.md"), os.path.join(d_new, "log.md"))

        shutil.copy2(os.path.join(DEV, "ref", "live_world.json"), os.path.join(d_ref, "world.json"))
        shutil.copy2(os.path.join(DEV, "ref", "live_log.md"), os.path.join(d_ref, "log.md"))

        run_cli(d_new, "act", "--type", "拨款", "--target", "E04", "--amount", "5", "--actor", "顾惜珠", "--seed", "1")
        cmd_ref = [
            sys.executable, os.path.join(DEV, "ref", "sim_ref.py"),
            "--world", os.path.join(d_ref, "world.json"),
            "act", "--type", "拨款", "--target", "E04", "--amount", "5", "--actor", "顾惜珠", "--seed", "1"
        ]
        subprocess.run(cmd_ref, cwd=d_ref, capture_output=True, text=True, env=dict(os.environ, PYTHONHASHSEED="0"))

        steps = evlog.read_steps(d_new, include_voided=True)
        chk(len(steps) > 0 and steps[0]["k"] == "baseline",
            "旧档首次写盘首条记录为 baseline (k=%s, id=%s)" % (steps[0]["k"], steps[0]["id"]))
        chk(steps[0].get("note") == "截至升级时的状态", "baseline 备注为「截至升级时的状态」")

        w_new = open(os.path.join(d_new, "world.json"), "rb").read()
        w_ref = open(os.path.join(d_ref, "world.json"), "rb").read()
        chk(w_new == w_ref, "world.json 与旧代码输出逐字节完全相同")
        assert_no_errors_jsonl(d_new, "检查 8")
    finally:
        shutil.rmtree(d_new, ignore_errors=True)
        shutil.rmtree(d_ref, ignore_errors=True)


# =====================================================================
# 检查 9：出错不拖垮（唯一不设 XCHAO_EVLOG_STRICT=1 的检查）
# =====================================================================
def check_9_fault_isolation():
    print("\n--- 检查 9：出错不拖垮（非 STRICT 模式注入写盘异常，命令输出不变、stderr 为空、错误只进 errors.jsonl） ---")
    d = setup_sandbox()
    try:
        run_cli(d, "init", "--legacy", strict=False)
        proc = run_cli(d, "act", "--type", "拨款", "--target", "E04", "--amount", "5", "--actor", "顾惜珠",
                       env={"XCHAO_EVLOG_FAIL_WRITE": "1"}, strict=False)

        chk(proc.returncode == 0, "注入 evlog 写盘失败时，引擎子进程命令仍然成功完成 (rc=0)")
        chk(proc.stderr == "", "evlog 异常不向 stderr 输出任何内容 (stderr=%r)" % proc.stderr)
        err_file = os.path.join(d, "events", "errors.jsonl")
        chk(os.path.exists(err_file), "生成了 events/errors.jsonl")
        err_lines = [json.loads(l) for l in open(err_file, encoding="utf-8") if l.strip()]
        chk(any(r.get("k") == "evlog_error" for r in err_lines),
            "errors.jsonl 包含 evlog_error 记录: %r" % [r.get("k") for r in err_lines])
    finally:
        shutil.rmtree(d, ignore_errors=True)


# =====================================================================
# 检查 10：起居注一致性
# =====================================================================
def check_10_annals_consistency():
    print("\n--- 检查 10：起居注一致性（解析 log.md 的「键 旧→新」，在 events 校验一致） ---")
    d = setup_sandbox()
    try:
        run_cli(d, "init", "--legacy")
        sys.path.insert(0, os.path.join(DEV, "tools"))
        os.environ["XCHAO_ALLOW_ANY_DIR"] = "1"
        import regress
        cmds = regress.gen_cmds(100, 15)
        for c in cmds:
            if c and c[0] in ("act", "undo"):
                run_cli(d, *c)

        mismatches = evlog.verify_log_against_events(d)
        chk(len(mismatches) == 0, "起居注与 events/ 记录核对一致 (不符条数: %d)" % len(mismatches))
        if mismatches:
            for m in mismatches[:5]:
                print("    [MISMATCH]", m)
        assert_no_errors_jsonl(d, "检查 10")
    finally:
        shutil.rmtree(d, ignore_errors=True)


# =====================================================================
# 变异验证
# =====================================================================
def run_mutations():
    print("\n=====================================================================")
    print("运行变异验证（必须全部变红）")
    print("=====================================================================")
    global ok_all
    saved_ok = ok_all

    # 变异 1：去掉 ABM 回写的作用域 -> 检查 3 变红
    print("\n[变异 1] 移除 abm_writeback 的 'abm' 步骤作用域 -> 检查 3 残差")
    sim_path = os.path.join(DEV, "sim.py")
    orig_sim = open(sim_path, encoding="utf-8").read()

    mut_ok = True
    target_abm = '        with ev_mod().step(w, "abm", who="系统", dice=dice, cause=st_ev.cause,\n                           note=("ABM 主因：" + "；".join(ab["why"])) if ab.get("why") else None):\n            abm_writeback(w, ab, notes)'
    mut_abm = '        abm_writeback(w, ab, notes)'
    if target_abm in orig_sim:
        with open(sim_path, "w", encoding="utf-8") as f:
            f.write(orig_sim.replace(target_abm, mut_abm))
        try:
            res_pass = check_3_residual()
            chk_m1 = not res_pass
            mut_ok &= chk_m1
            print("  变异 1 结果: " + ("【变红 ✗ 预期】残差检查捕获到未归集变更" if chk_m1 else "【未变红 错误】残差未捕获"))
        finally:
            with open(sim_path, "w", encoding="utf-8") as f:
                f.write(orig_sim)
    else:
        print("  [WARN] 找不到 target_abm 代码片段")
        mut_ok = False

    # 变异 2a：去掉注入锚 abm.inj.<省> -> 检查 5 赈粮支变红
    print("\n[变异 2a] 移除注入锚 abm.inj.<省> -> 检查 5 断链检查（赈粮支必须变红）")
    evlog_path = os.path.join(DEV, "evlog.py")
    orig_evlog = open(evlog_path, encoding="utf-8").read()

    target_inj = '    "abm.inj.<省>",\n'
    if target_inj in orig_evlog:
        with open(evlog_path, "w", encoding="utf-8") as f:
            f.write(orig_evlog.replace(target_inj, ""))
        try:
            bc_res = check_5_broken_chain()
            chk_m2a = (not bc_res.get("赈粮", True)) and bc_res.get("不赈", False) and bc_res.get("减税", False)
            mut_ok &= chk_m2a
            print("  变异 2a 结果: " + (
                "【变红 ✗ 预期】去注入锚后【赈粮】支变红 (branch_pass=%r)" % bc_res
                if chk_m2a else "【未按预期变红 错误】branch_pass=%r" % bc_res
            ))
        finally:
            with open(evlog_path, "w", encoding="utf-8") as f:
                f.write(orig_evlog)
    else:
        print("  [WARN] 找不到 target_inj 代码片段")
        mut_ok = False

    # 变异 2b：去掉政令锚 abm.pol.<键> -> 检查 5 减税支变红
    print("\n[变异 2b] 移除政令锚 abm.pol.<键> -> 检查 5 断链检查（减税支必须变红）")
    target_pol = '    "abm.pol.<键>",\n'
    if target_pol in orig_evlog:
        with open(evlog_path, "w", encoding="utf-8") as f:
            f.write(orig_evlog.replace(target_pol, ""))
        try:
            bc_res = check_5_broken_chain()
            chk_m2b = (not bc_res.get("减税", True)) and bc_res.get("不赈", False) and bc_res.get("赈粮", False)
            mut_ok &= chk_m2b
            print("  变异 2b 结果: " + (
                "【变红 ✗ 预期】去政令锚后【减税】支变红 (branch_pass=%r)" % bc_res
                if chk_m2b else "【未按预期变红 错误】branch_pass=%r" % bc_res
            ))
        finally:
            with open(evlog_path, "w", encoding="utf-8") as f:
                f.write(orig_evlog)
    else:
        print("  [WARN] 找不到 target_pol 代码片段")
        mut_ok = False

    # 变异 3：作废时把「及其后所有事务」改成「只作废这一条」 -> 检查 6 变红
    print("\n[变异 3] undo 作废时只作废找到的那一条 -> 检查 6 撤销")
    target_undo = 'to_void = [entry for entry in recent[found_idx:] if not entry.get("voided")]'
    mut_undo = 'to_void = [recent[found_idx]] if not recent[found_idx].get("voided") else []'
    if target_undo in orig_evlog:
        with open(evlog_path, "w", encoding="utf-8") as f:
            f.write(orig_evlog.replace(target_undo, mut_undo))
        try:
            undo_pass = check_6_undo()
            chk_m3 = not undo_pass
            mut_ok &= chk_m3
            print("  变异 3 结果: " + ("【变红 ✗ 预期】撤销检查捕获到后续事务未作废" if chk_m3 else "【未变红 错误】撤销未捕获"))
        finally:
            with open(evlog_path, "w", encoding="utf-8") as f:
                f.write(orig_evlog)
    else:
        print("  [WARN] 找不到 target_undo 代码片段")
        mut_ok = False

    # 变异 4：跨 init 恢复不核对 found_idx 是否为 T000001（复现 B 回退） -> 检查 6 变红
    print("\n[变异 4] record_undo 未核对 found_idx 对应事务是否为 T000001 -> 检查 6 复现 B")
    target_repro_b = (
        '        if found_idx is not None and recent[found_idx].get("tx") == "T000001" and h != "":\n'
        '            init_entry = recent[found_idx]\n'
        '            _void_from(ev_dir, idx, found_idx)'
    )
    mut_repro_b = (
        '        init_entry = next((r for r in recent if r.get("tx") == "T000001" and not r.get("voided")), None)\n'
        '        if init_entry is not None and init_entry.get("pre") == h and h != "":\n'
        '            if found_idx is not None:\n'
        '                _void_from(ev_dir, idx, found_idx)'
    )
    if target_repro_b in orig_evlog:
        with open(evlog_path, "w", encoding="utf-8") as f:
            f.write(orig_evlog.replace(target_repro_b, mut_repro_b))
        try:
            undo_pass_b = check_6_undo()
            chk_m4 = not undo_pass_b
            mut_ok &= chk_m4
            print("  变异 4 结果: " + ("【变红 ✗ 预期】复现 B 检查捕获到重访旧哈希误封存新局" if chk_m4 else "【未变红 错误】复现 B 未捕获"))
        finally:
            with open(evlog_path, "w", encoding="utf-8") as f:
                f.write(orig_evlog)
    else:
        print("  [WARN] 找不到 target_repro_b 代码片段")
        mut_ok = False

    # 变异 5：换回旧局后多余调用二次 _find_void_match + _void_from（复现 A 回退） -> 检查 6 变红
    print("\n[变异 5] record_undo 换回旧局后多余二次 _void_from -> 检查 6 复现 A")
    target_repro_a = '                os.rmdir(old_prev_dir)\n            return'
    mut_repro_a = (
        '                os.rmdir(old_prev_dir)\n'
        '                restored_idx = _load_index(ev_dir)\n'
        '                if restored_idx is not None:\n'
        '                    r_recent = restored_idx.get("recent") or []\n'
        '                    r_found = _find_void_match(r_recent, h)\n'
        '                    if r_found is not None:\n'
        '                        _void_from(ev_dir, restored_idx, r_found)\n'
        '            return'
    )
    if target_repro_a in orig_evlog:
        with open(evlog_path, "w", encoding="utf-8") as f:
            f.write(orig_evlog.replace(target_repro_a, mut_repro_a))
        try:
            undo_pass_a = check_6_undo()
            chk_m5 = not undo_pass_a
            mut_ok &= chk_m5
            print("  变异 5 结果: " + ("【变红 ✗ 预期】复现 A 检查捕获到换回旧局误作废与 void_unknown" if chk_m5 else "【未变红 错误】复现 A 未捕获"))
        finally:
            with open(evlog_path, "w", encoding="utf-8") as f:
                f.write(orig_evlog)
    else:
        print("  [WARN] 找不到 target_repro_a 代码片段")
        mut_ok = False

    # 变异 6：_expand_leaf_delta 回退为单层列表下标展开 -> 检查 3 变红
    print("\n[变异 6] _expand_leaf_delta 回退为单层列表展开 -> 检查 3 残差")
    target_expand = (
        '        if isinstance(ov, (dict, list)) or isinstance(nv, (dict, list)):\n'
        '            lo = {}\n'
        '            ln = {}\n'
        '            if ov is not None:\n'
        '                _walk_snap(ov, k, lo)\n'
        '            if nv is not None:\n'
        '                _walk_snap(nv, k, ln)\n'
        '            keys = list(ln.keys()) + [p for p in lo if p not in ln]\n'
        '            for p in keys:\n'
        '                vo = lo.get(p)\n'
        '                vn = ln.get(p)\n'
        '                if not _eq_val(vo, vn):\n'
        '                    out[p] = [vo, vn]'
    )
    mut_expand = (
        '        if isinstance(ov, list) or isinstance(nv, list):\n'
        '            lo = ov if isinstance(ov, list) else []\n'
        '            ln = nv if isinstance(nv, list) else []\n'
        '            n = max(len(lo), len(ln))\n'
        '            for i in range(n):\n'
        '                vo = lo[i] if i < len(lo) else None\n'
        '                vn = ln[i] if i < len(ln) else None\n'
        '                if not _eq_val(vo, vn):\n'
        '                    out["%s.%d" % (k, i)] = [vo, vn]'
    )
    if target_expand in orig_evlog:
        with open(evlog_path, "w", encoding="utf-8") as f:
            f.write(orig_evlog.replace(target_expand, mut_expand))
        try:
            res_pass_expand = check_3_residual()
            chk_m6 = not res_pass_expand
            mut_ok &= chk_m6
            print("  变异 6 结果: " + ("【变红 ✗ 预期】检查 3 捕获到单层展开产生的假 residual" if chk_m6 else "【未变红 错误】单层展开假 residual 未捕获"))
        finally:
            with open(evlog_path, "w", encoding="utf-8") as f:
                f.write(orig_evlog)
    else:
        print("  [WARN] 找不到 target_expand 代码片段")
        mut_ok = False

    ok_all = saved_ok
    return mut_ok


def main():
    ap = argparse.ArgumentParser(description="J2 因果日志检查套件")
    ap.add_argument("--skip-regress", action="store_true", help="跳过较长的 regress 检查")
    ap.add_argument("--only-mutations", action="store_true", help="只跑变异验证")
    args = ap.parse_args()

    if args.only_mutations:
        return 0 if run_mutations() else 1

    if not args.skip_regress:
        check_1_byte_identical()
    check_function_strict_env()
    check_2_reproducibility()
    check_3_residual()
    check_4_traceability()
    check_5_broken_chain()
    check_6_undo()
    check_repeated_init_undo()
    check_7_rotation()
    check_8_baseline()
    check_9_fault_isolation()
    check_10_annals_consistency()

    mut_ok = run_mutations()

    print("\n=====================================================================")
    if ok_all and mut_ok:
        print("全部 10 项检查均通过（除检查 9 外全程 XCHAO_EVLOG_STRICT=1 且无 errors.jsonl），全部变异验证变红！")
        return 0
    else:
        print("存在失败的检查项或变异验证！(checks=%s, mutations=%s)" % (ok_all, mut_ok))
        return 1


if __name__ == "__main__":
    sys.exit(main())
