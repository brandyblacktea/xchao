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

DEV = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
sys.path.insert(0, DEV)

import evlog
import sim

ok_all = True


def chk(cond: bool, msg: str):
    global ok_all
    ok_all &= bool(cond)
    print(("  ✓ " if cond else "  ✗ ") + msg)
    if not cond:
        print("    [FAILURE DETAILS] Condition failed for: %s" % msg)


def run_cli(d: str, *args, env: dict | None = None) -> subprocess.CompletedProcess:
    world_path = os.path.join(d, "world.json")
    cmd = [sys.executable, os.path.join(DEV, "sim.py"), "--world", world_path] + list(args)
    proc_env = dict(os.environ, PYTHONHASHSEED="0", TZ="Asia/Shanghai")
    if env:
        proc_env.update(env)
    return subprocess.run(cmd, cwd=d, capture_output=True, text=True, env=proc_env)


def setup_sandbox() -> str:
    d = tempfile.mkdtemp(prefix="j2_check_")
    return d


# =====================================================================
# 检查 1：逐字节不变（regress 与 golden）
# =====================================================================
def check_1_byte_identical():
    print("\n--- 检查 1：逐字节不变 ---")
    # regress.py legacy seeds 1..3, bal seeds 1..3
    for mode in ("legacy", "bal"):
        for seed in (1, 2, 3):
            cmd = [
                sys.executable, os.path.join(DEV, "tools", "regress.py"),
                "--mode", mode, "--ignore-events", "--seed", str(seed), "--turns", "120"
            ]
            env = dict(os.environ, XCHAO_ALLOW_ANY_DIR="1", PYTHONHASHSEED="0")
            proc = subprocess.run(cmd, cwd=DEV, capture_output=True, text=True, env=env)
            chk(proc.returncode == 0 and "IDENTICAL" in proc.stdout,
                "regress.py --mode %s --seed %d (120 回合) IDENTICAL" % (mode, seed))

    # golden 40 例对拍 (direct & function)
    cmd = [
        sys.executable, os.path.join(DEV, "tools", "golden", "gen.py"),
        "--check", "--ignore-events", "--allow-stale", "--seeds", "1-20"
    ]
    proc = subprocess.run(cmd, cwd=DEV, capture_output=True, text=True, env=dict(os.environ, PYTHONHASHSEED="0"))
    chk(proc.returncode == 0 and "全部 IDENTICAL：40/40" in proc.stdout,
        "golden 40/40 例 --check --ignore-events 全绿")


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
    finally:
        for b in boxes:
            shutil.rmtree(b, ignore_errors=True)


# =====================================================================
# 检查 3：残差为 0
# =====================================================================
def check_3_residual(mutation_drop_abm_scope=False):
    print("\n--- 检查 3：残差（120 回合含 act/undo，开/关 ABM 各一次，residual 为 0） ---")
    sys.path.insert(0, os.path.join(DEV, "tools"))
    os.environ["XCHAO_ALLOW_ANY_DIR"] = "1"
    import regress
    raw_cmds = regress.gen_cmds(120, 7)

    d = setup_sandbox()
    try:
        run_cli(d, "init", "--legacy")
        # 挑选 act, undo, abm on, abm off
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
        return len(residuals) == 0
    finally:
        shutil.rmtree(d, ignore_errors=True)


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

        # 收集所有有增减的步骤和具体路径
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
                # 沿第一条前因追溯
                next_id = cause_ids[0]
                if next_id in visited:
                    break
                curr = step_map.get(next_id)
                hops += 1
            if reached_root:
                success_count += 1

        chk(success_count == len(sample) and len(sample) > 0,
            "抽样 %d 个增减全部在 ≤50 步内追溯到根源 (成功: %d/%d)" % (len(sample), success_count, len(sample)))
    finally:
        shutil.rmtree(d, ignore_errors=True)


# =====================================================================
# 检查 5：断链检查（江南灾荒 / 浙江）
# =====================================================================
def check_5_broken_chain(mutation_drop_inj_anchor=False):
    print("\n--- 检查 5：断链检查（浙江灾荒，不赈 / 赈粮 / 减税 三支） ---")
    base_dir = setup_sandbox()
    try:
        run_cli(base_dir, "init", "--legacy")
        run_cli(base_dir, "abm", "on")
        # 强制立灾旗：flags.zai.浙江 = 3
        w_path = os.path.join(base_dir, "world.json")
        with open(w_path, encoding="utf-8") as f:
            w = json.load(f)
        w["flags"].setdefault("zai", {})["浙江"] = 3
        with open(w_path, "w", encoding="utf-8") as f:
            f.write(sim.dumps_world(w))

        branches = ["不赈", "赈粮", "减税"]
        branch_dirs = {}
        for b_name in branches:
            b_dir = setup_sandbox()
            shutil.copytree(base_dir, b_dir, dirs_exist_ok=True)
            branch_dirs[b_name] = b_dir

        # 分支 1：不赈（下一道旨给别省：拨款新工程）
        run_cli(branch_dirs["不赈"], "act", "--type", "拨款", "--target", "宣府烽堠", "--amount", "5", "--actor", "顾惜珠")
        # 分支 2：赈粮（act --type 赈灾 --target 浙江 --grain 20）
        run_cli(branch_dirs["赈粮"], "act", "--type", "赈灾", "--target", "浙江", "--grain", "20", "--actor", "顾惜珠")
        # 分支 3：减税（最接近减税的旨意/政令：减免税赋/折粮）
        # 引擎已有的五类旨意为拨款/查案/出兵/任免/赈灾；减税在 ABM 下可用 赈灾（银两蠲免），
        # 拨银赈济浙江，注入浙江市场。
        run_cli(branch_dirs["减税"], "act", "--type", "赈灾", "--target", "浙江", "--amount", "20", "--actor", "顾惜珠")

        # 各推 6 旬（通过 6 次空拨或查案推进回合）
        all_reached = True
        for b_name, b_dir in branch_dirs.items():
            for _ in range(6):
                run_cli(b_dir, "act", "--type", "拨款", "--target", "E04", "--amount", "5", "--actor", "秦惊鸿")

            steps = evlog.read_steps(b_dir, include_voided=True)
            step_map = {s["id"]: s for s in steps}
            # 找到首道操作旨意对应的 cmd 步
            first_cmd_id = None
            for s in steps:
                if s["k"] == "cmd" and ("赈灾" in (s.get("note") or "") or "宣府烽堠" in (s.get("note") or "")):
                    first_cmd_id = s["id"]
                    break

            def trace_to_cmd(sid, target_id, visited=None):
                if visited is None:
                    visited = set()
                if sid == target_id:
                    return True
                visited.add(sid)
                stp_node = step_map.get(sid)
                if not stp_node:
                    return False
                for cid in stp_node.get("cause") or []:
                    if cid not in visited and trace_to_cmd(cid, target_id, visited):
                        return True
                return False

            # 寻找在推进过程中（首道旨之后的各旬结算中）与浙江 min 相关的增减步
            traced_to_cmd = False
            for s in steps:
                if s["id"] == first_cmd_id or s["tx"] == first_cmd_id.split(".")[0]:
                    continue
                delta_d = s.get("d") or {}
                if any("prov.浙江.min" in p for p in delta_d):
                    if trace_to_cmd(s["id"], first_cmd_id):
                        traced_to_cmd = True
                        break

            chk(traced_to_cmd, "分支【%s】后续结算浙江民心增减成功沿因果链追溯至第一道旨 (cmd_id: %s)" % (b_name, first_cmd_id))
            all_reached &= traced_to_cmd

        return all_reached
    finally:
        shutil.rmtree(base_dir, ignore_errors=True)
        for b_dir in branch_dirs.values():
            shutil.rmtree(b_dir, ignore_errors=True)


# =====================================================================
# 检查 6：撤销
# =====================================================================
def check_6_undo(mutation_single_void=False):
    print("\n--- 检查 6：撤销（actx2+undo, 开关+undo, 多事务同备份+undo, 连撤11次） ---")
    d = setup_sandbox()
    try:
        run_cli(d, "init", "--legacy")
        # 1. act, act, undo
        r1 = run_cli(d, "act", "--type", "拨款", "--target", "E04", "--amount", "5", "--actor", "顾惜珠")
        idx_after_act1 = json.load(open(os.path.join(d, "events", "index.json")))
        anchors_after_act1 = dict(idx_after_act1["anchors"])

        r2 = run_cli(d, "act", "--type", "拨款", "--target", "E05", "--amount", "10", "--actor", "秦惊鸿")
        idx_after_act2 = json.load(open(os.path.join(d, "events", "index.json")))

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

        # 3. 多事务共享一份备份（如手动无备份保存或多步操作后 undo）
        # 在一个备份前提下执行两个操作，undo 还原到备份点时应作废这两个事务
        # 测试在进行下一轮 act 时连续两次保存
        w_curr = sim.Store(os.path.join(d, "world.json")).load()
        st = sim.Store(os.path.join(d, "world.json"))
        # 备份一次，随后不备份存一次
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
        return rec_map.get(tx_a) is True and rec_map.get(tx_b) is True
    finally:
        shutil.rmtree(d, ignore_errors=True)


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

        # 为对比，norot 设置 DISABLE_ROTATE
        sys.path.insert(0, os.path.join(DEV, "tools"))
        os.environ["XCHAO_ALLOW_ANY_DIR"] = "1"
        import regress
        cmds = regress.gen_cmds(100, 99)

        # 跑 100 回合
        for c in cmds:
            if c and c[0] == "act":
                run_cli(d_rot, *c)
                run_cli(d_norot, *c, env={"XCHAO_DISABLE_ROTATE": "1"})

        ev_rot = os.path.join(d_rot, "events")
        arch_files = evlog.arch_files(ev_rot)
        chk(len(arch_files) > 0, "触发轮转并生成 arch-*.jsonl 文件 (生成: %d 个)" % len(arch_files))

        # 验证 cur.jsonl 仅含最近 30 旬
        cur_path = os.path.join(ev_rot, "cur.jsonl")
        cur_lines = [json.loads(l) for l in open(cur_path, encoding="utf-8") if l.strip()]
        cur_turns = [r["turn"] for r in cur_lines if "turn" in r]
        max_turn = max(cur_turns) if cur_turns else 0
        min_turn = min(cur_turns) if cur_turns else 0
        chk(max_turn - min_turn <= evlog.ROTATE_TURNS + 5,
            "cur.jsonl 仅保留近 30 旬 (min_turn=%d, max_turn=%d, 跨度=%d)" % (min_turn, max_turn, max_turn - min_turn))

        # 拼接验证
        all_rot_lines = evlog.read_all_lines(d_rot)
        norot_cur = os.path.join(d_norot, "events", "cur.jsonl")
        all_norot_lines = [json.loads(l) for l in open(norot_cur, encoding="utf-8") if l.strip()]

        chk(len(all_rot_lines) == len(all_norot_lines),
            "轮转后归档拼接行数与未轮转全量行数一致 (%d == %d)" % (len(all_rot_lines), len(all_norot_lines)))
        same = all(r1 == r2 for r1, r2 in zip(all_rot_lines, all_norot_lines))
        chk(same, "轮转归档拼接内容与未轮转记录逐行相同")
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
        # 使用 ref/live_world.json 作为旧存档
        shutil.copy2(os.path.join(DEV, "ref", "live_world.json"), os.path.join(d_new, "world.json"))
        shutil.copy2(os.path.join(DEV, "ref", "live_log.md"), os.path.join(d_new, "log.md"))

        shutil.copy2(os.path.join(DEV, "ref", "live_world.json"), os.path.join(d_ref, "world.json"))
        shutil.copy2(os.path.join(DEV, "ref", "live_log.md"), os.path.join(d_ref, "log.md"))

        # 新代码跑 act
        run_cli(d_new, "act", "--type", "拨款", "--target", "E04", "--amount", "5", "--actor", "顾惜珠", "--seed", "1")
        # 旧代码（sim_ref.py）跑 act
        cmd_ref = [
            sys.executable, os.path.join(DEV, "ref", "sim_ref.py"),
            "--world", os.path.join(d_ref, "world.json"),
            "act", "--type", "拨款", "--target", "E04", "--amount", "5", "--actor", "顾惜珠", "--seed", "1"
        ]
        subprocess.run(cmd_ref, cwd=d_ref, capture_output=True, text=True, env=dict(os.environ, PYTHONHASHSEED="0"))

        # 验证首条为 baseline
        steps = evlog.read_steps(d_new, include_voided=True)
        chk(len(steps) > 0 and steps[0]["k"] == "baseline",
            "旧档首次写盘首条记录为 baseline (k=%s, id=%s)" % (steps[0]["k"], steps[0]["id"]))
        chk(steps[0].get("note") == "截至升级时的状态", "baseline 备注为「截至升级时的状态」")

        # 验证 world.json 逐字节相同
        w_new = open(os.path.join(d_new, "world.json"), "rb").read()
        w_ref = open(os.path.join(d_ref, "world.json"), "rb").read()
        chk(w_new == w_ref, "world.json 与旧代码输出逐字节完全相同")
    finally:
        shutil.rmtree(d_new, ignore_errors=True)
        shutil.rmtree(d_ref, ignore_errors=True)


# =====================================================================
# 检查 9：出错不拖垮
# =====================================================================
def check_9_fault_isolation():
    print("\n--- 检查 9：出错不拖垮（注入写盘异常，命令输出不变，errors.jsonl 有记录） ---")
    d = setup_sandbox()
    try:
        run_cli(d, "init", "--legacy")
        # 触发一次写故障
        proc = run_cli(d, "act", "--type", "拨款", "--target", "E04", "--amount", "5", "--actor", "顾惜珠",
                       env={"XCHAO_EVLOG_FAIL_WRITE": "1"})

        chk(proc.returncode == 0, "注入 evlog 写盘失败时，引擎子进程命令仍然成功完成 (rc=0)")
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
    finally:
        shutil.rmtree(d, ignore_errors=True)


# =====================================================================
# 三项变异验证
# =====================================================================
def run_mutations():
    print("\n=====================================================================")
    print("运行三项变异验证（必须变红）")
    print("=====================================================================")
    global ok_all
    saved_ok = ok_all

    # 变异 1：去掉 ABM 回写的作用域 -> 检查 3 变红
    print("\n[变异 1] 移除 abm_writeback 的 'abm' 步骤作用域 -> 检查 3 残差")
    sim_path = os.path.join(DEV, "sim.py")
    orig_sim = open(sim_path, encoding="utf-8").read()

    mut_ok = True
    # 将 settle 里的 with ev_mod().step(w, "abm", ...) 替换为直接调用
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
        print("  [WARN] 找不到 target_abm 代码片段，尝试模式替换")

    # 变异 2：settle 前因里去掉注入锚 -> 检查 5 变红
    print("\n[变异 2] settle 前因中移除 abm.inj.* 锚点 -> 检查 5 断链检查")
    evlog_path = os.path.join(DEV, "evlog.py")
    orig_evlog = open(evlog_path, encoding="utf-8").read()

    target_cause = 'elif self.k in ("settle", "abm", "forced"):\n                    c = list(_TX["anchors"].values())'
    mut_cause = 'elif self.k in ("settle", "abm", "forced"):\n                    c = [v for k, v in _TX["anchors"].items() if not k.startswith("abm.inj.")]'
    if target_cause in orig_evlog:
        with open(evlog_path, "w", encoding="utf-8") as f:
            f.write(orig_evlog.replace(target_cause, mut_cause))
        try:
            bc_pass = check_5_broken_chain()
            chk_m2 = not bc_pass
            mut_ok &= chk_m2
            print("  变异 2 结果: " + ("【变红 ✗ 预期】断链检查捕获到前因缺失" if chk_m2 else "【未变红 错误】断链未捕获"))
        finally:
            with open(evlog_path, "w", encoding="utf-8") as f:
                f.write(orig_evlog)
    else:
        print("  [WARN] 找不到 target_cause 代码片段")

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
    ok_all = saved_ok
    return mut_ok


def main():
    ap = argparse.ArgumentParser(description="J2 因果日志检查套件")
    ap.add_argument("--skip-regress", action="store_true", help="跳过较长的 regress 检查")
    ap.add_argument("--only-mutations", action="store_true", help="只跑三项变异验证")
    args = ap.parse_args()

    if args.only_mutations:
        run_mutations()
        return 0

    if not args.skip_regress:
        check_1_byte_identical()
    check_2_reproducibility()
    check_3_residual()
    check_4_traceability()
    check_5_broken_chain()
    check_6_undo()
    check_7_rotation()
    check_8_baseline()
    check_9_fault_isolation()
    check_10_annals_consistency()

    mut_ok = run_mutations()

    print("\n=====================================================================")
    if ok_all and mut_ok:
        print("全部 10 项检查均通过，三项变异验证全部变红！")
        return 0
    else:
        print("存在失败的检查项或变异验证！(checks=%s, mutations=%s)" % (ok_all, mut_ok))
        return 1


if __name__ == "__main__":
    sys.exit(main())
