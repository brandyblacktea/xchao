#!/usr/bin/env python3
"""J9 离线补算与叫醒分离专项验证（实施卡 0-5 第四节全部测试 + 变异 1/2 + 90 旬 ABM 耗时实测）。"""
from __future__ import annotations

import argparse
import copy
import datetime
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
        print("    [FAILURE DETAILS] 断言失败: %s" % msg, flush=True)


def run_cli(d: str, *args, sim_path: str | None = None, env: dict | None = None, strict: bool = True) -> subprocess.CompletedProcess:
    world_path = os.path.join(d, "world.json")
    entry = sim_path or os.path.join(DEV, "sim.py")
    cmd = [sys.executable, entry, "--world", world_path] + list(args)
    proc_env = dict(os.environ, PYTHONHASHSEED="0", TZ="Asia/Shanghai")
    if strict:
        proc_env["XCHAO_EVLOG_STRICT"] = "1"
    else:
        proc_env.pop("XCHAO_EVLOG_STRICT", None)
    if env:
        proc_env.update(env)
    return subprocess.run(cmd, cwd=d, capture_output=True, text=True, env=proc_env)


def read_jsonl(path: str) -> list[dict]:
    if not os.path.exists(path):
        return []
    out = []
    with open(path, encoding="utf-8") as f:
        for ln in f:
            ln = ln.strip()
            if ln:
                out.append(json.loads(ln))
    return out


def all_evlog_records(d: str) -> list[dict]:
    ev_dir = os.path.join(d, "events")
    if not os.path.isdir(ev_dir):
        return []
    files = []
    for p in glob.glob(os.path.join(ev_dir, "arch-*.jsonl")):
        base = os.path.basename(p)[5:-6]
        parts = base.split("-")
        files.append(((int(parts[0]), int(parts[1])), p))
    files.sort(key=lambda x: x[0])
    paths = [p for _, p in files]
    cur = os.path.join(ev_dir, "cur.jsonl")
    if os.path.exists(cur):
        paths.append(cur)
    recs = []
    for p in paths:
        recs.extend(read_jsonl(p))
    return recs


def assert_no_errors_jsonl(d: str, label: str) -> bool:
    err_paths = glob.glob(os.path.join(d, "events", "**", "errors.jsonl"), recursive=True)
    absent = not err_paths
    chk(absent, "%s：events/errors.jsonl 不存在" % label)
    return absent


def check_preconditions_and_parity():
    print("\n=== 1. 前置检查、边界条件与旧命令逐字节对照 ===")
    d = tempfile.mkdtemp(prefix="j9_pre_")
    try:
        r = run_cli(d, "init", "--force")
        chk(r.returncode == 0, "init --force 成功")

        # 1) auto 未开时拒绝 catchup（退出码 3）且不写盘
        w_before = open(os.path.join(d, "world.json"), "rb").read()
        rc = run_cli(d, "auto", "catchup", "--until", "2026-11-10", "--json")
        chk(rc.returncode == 3, "auto 未开时 catchup 返回退出码 3（实际 %d）" % rc.returncode)
        chk(open(os.path.join(d, "world.json"), "rb").read() == w_before, "auto 未开时未改写 world.json")

        # 2) 旧命令非法子命令与 --help 逐字节对比冻结 v1.4
        v14_sim = os.path.join(DEV, "engine", "artifacts", "v1.4-j2-4f3cf19", "sim.py")
        if os.path.exists(v14_sim):
            for argv_pair in (["auto", "invalid_op"], ["auto", "--help"]):
                cur_r = run_cli(d, *argv_pair)
                old_r = run_cli(d, *argv_pair, sim_path=v14_sim)
                chk(
                    cur_r.returncode == old_r.returncode and cur_r.stdout == old_r.stdout and cur_r.stderr == old_r.stderr,
                    "旧命令 %s 与冻结 v1.4 输出/退出码逐字节一致" % " ".join(argv_pair),
                )

        # 开启 auto
        chk(run_cli(d, "auto", "on", "--by", "圣谕").returncode == 0, "auto on 成功")

        # 3) 参数格式错误（--until 与 --max-xun）
        r_bad_date = run_cli(d, "auto", "catchup", "--until", "2026-02-30")
        chk(r_bad_date.returncode == 3 and "YYYY-MM-DD" in r_bad_date.stdout, "非法日期 --until 返回 3")
        r_bad_max0 = run_cli(d, "auto", "catchup", "--until", "2026-11-10", "--max-xun", "0")
        r_bad_max91 = run_cli(d, "auto", "catchup", "--until", "2026-11-10", "--max-xun", "91")
        chk(r_bad_max0.returncode == 3 and r_bad_max91.returncode == 3, "--max-xun 越界（0 / 91）返回 3")

        # 4) cadence=slots 明确拒绝（退出码 2）并不写盘
        chk(run_cli(d, "auto", "set", "cadence", "slots", "--by", "圣谕").returncode == 0, "切换 cadence=slots")
        w_slots = open(os.path.join(d, "world.json"), "rb").read()
        r_slots = run_cli(d, "auto", "catchup", "--until", "2026-11-10", "--json")
        chk(r_slots.returncode == 2 and "cadence=slots 暂不支持 catchup" in r_slots.stdout, "cadence=slots 返回退出码 2 与约定错误")
        chk(open(os.path.join(d, "world.json"), "rb").read() == w_slots, "cadence=slots 被拒后未改写 world.json")

        # 切回 daily，检查 last_date >= until 幂等不写盘，及 every_days=2 仅非推进日
        chk(run_cli(d, "auto", "set", "cadence", "day", "--by", "圣谕").returncode == 0, "切回 cadence=day")
        chk(run_cli(d, "tick", "--slot", "2026-11-10").returncode == 0, "先推至 2026-11-10")
        w_noop_before = open(os.path.join(d, "world.json"), "rb").read()
        idx_before = open(os.path.join(d, "events", "index.json"), "rb").read()
        ticks_before = open(os.path.join(d, "ticks.jsonl"), "rb").read()
        r_noop = run_cli(d, "auto", "catchup", "--until", "2026-11-10", "--json")
        chk(r_noop.returncode == 0, "last_date >= until 返回 0")
        res_noop = json.loads(r_noop.stdout)
        chk(res_noop["done"] is True and res_noop["advanced_slots"] == 0 and res_noop["wake"] == [], "last_date >= until 返回 0 槽 done=true")
        chk(open(os.path.join(d, "world.json"), "rb").read() == w_noop_before, "last_date >= until 未改写 world.json")
        chk(open(os.path.join(d, "events", "index.json"), "rb").read() == idx_before, "last_date >= until 未新增 J2 事务")
        chk(open(os.path.join(d, "ticks.jsonl"), "rb").read() == ticks_before, "last_date >= until 未写 ticks.jsonl")
        assert_no_errors_jsonl(d, "前置检查")
    finally:
        shutil.rmtree(d, ignore_errors=True)


def check_catchup_and_wake_separation(sim_path: str | None = None, raise_on_fail: bool = False):
    """检查补算与叫醒分离：10 槽补算（含 1-3 级事件）、单事务/备份/零残差、补后正常 tick、幂等、undo 权限与回退。"""
    if not raise_on_fail:
        print("\n=== 2. 补算与叫醒分离 + 幂等 + 单事务撤销 ===")
    d = tempfile.mkdtemp(prefix="j9_sep_")
    try:
        now_t0 = {"XCHAO_NOW": "2026-11-01T19:00:00"}
        now_cu = {"XCHAO_NOW": "2026-11-11T19:00:00"}
        now_next = {"XCHAO_NOW": "2026-11-12T19:00:00"}

        def must_env(env_d, *args):
            res = run_cli(d, *args, sim_path=sim_path, env=env_d)
            if res.returncode != 0:
                raise AssertionError("命令失败 (%d): %s\nstdout=%s\nstderr=%s" % (res.returncode, " ".join(args), res.stdout, res.stderr))
            return res

        must_env(now_t0, "init", "--force")
        must_env(now_t0, "auto", "on", "--by", "测试")
        # 配置触发 1-3 级事件的条件（2 级会商：zai_up_min=70/dang_up=60；3 级上奏：月账=3；出处用「测试」避免触发 skip_if_edict）
        must_env(now_t0, "auto", "set", "wake_per_xun", "2", "--by", "测试")
        must_env(now_t0, "auto", "set", "wake_per_day", "3", "--by", "测试")
        must_env(now_t0, "auto", "set", "zai_up_min", "70", "--by", "测试")
        must_env(now_t0, "auto", "set", "dang_up", "60", "--by", "测试")
        must_env(now_t0, "auto", "route", "set", "月账", "--lvl", "3", "--by", "测试")
        # 基准槽 2026-11-01
        must_env(now_t0, "tick", "--slot", "2026-11-01")

        # 记录补算前快照与状态
        pre_world_bytes = open(os.path.join(d, "world.json"), "rb").read()
        pre_world = json.loads(pre_world_bytes.decode("utf-8"))
        pre_woke = copy.deepcopy(pre_world["auto"]["woke"])
        pre_idx = json.load(open(os.path.join(d, "events", "index.json"), encoding="utf-8"))
        pre_anchors = copy.deepcopy(pre_idx["anchors"])
        pre_tx_seq = pre_idx["tx_seq"]
        pre_bk_count = len(glob.glob(os.path.join(d, "backups", "world-*.json")))

        # 连补 10 槽（2026-11-02 ~ 2026-11-11）
        r_cu = must_env(now_cu, "auto", "catchup", "--until", "2026-11-11", "--json")
        cu_json = json.loads(r_cu.stdout)

        def assert_step(cond, msg):
            if raise_on_fail and not cond:
                raise AssertionError(msg)
            chk(cond, msg)

        assert_step(cu_json.get("done") is True and cu_json.get("advanced_slots") == 10 and cu_json.get("advanced_xun") == 10,
                    "连补 10 槽返回 done=true, advanced_slots=10, advanced_xun=10")
        assert_step(cu_json.get("wake") == [], "补算返回 wake == []")

        post_world = json.load(open(os.path.join(d, "world.json"), encoding="utf-8"))
        assert_step(post_world["turn"] == pre_world["turn"] + 10, "补算后回合推进 +10（%d → %d）" % (pre_world["turn"], post_world["turn"]))
        assert_step(post_world["auto"]["woke"] == pre_woke, "补算期间 w['auto']['woke'] 无新增唤醒记录")
        assert_step(post_world["auto"]["last_kind"] == "tick", "补算后 last_kind == 'tick'")
        assert_step(post_world["auto"]["last_adv"]["date"] == "2026-11-11", "补算后 last_adv.date == 末槽 2026-11-11")

        # 事件进入收件箱且 defer 已有待叫事件（含 1-3 级）
        defer = post_world["auto"]["defer"]
        assert_step(len(defer) >= 3, "补算期间可唤醒事件顺延至 defer（当前 %d 件）" % len(defer))
        assert_step(any(x.get("lvl") == 1 for x in defer) and any(x.get("lvl", 0) >= 2 for x in defer),
                    "defer 中确含 1 级与 2/3 级事件：%r" % sorted({x.get("lvl") for x in defer}))

        inbox_files = [fn for fn in os.listdir(os.path.join(d, "inbox")) if fn.endswith(".jsonl")]
        inbox_lvls = set()
        inbox_turns = set()
        for fn in inbox_files:
            for row in read_jsonl(os.path.join(d, "inbox", fn)):
                if "lvl" in row:
                    inbox_lvls.add(row["lvl"])
                if row.get("t", 0) > pre_world["turn"]:
                    inbox_turns.add(row["t"])
        assert_step({1, 3}.issubset(inbox_lvls), "inbox/*.jsonl 已写入多级别事件（实际级别：%s）" % sorted(inbox_lvls))
        assert_step(len(inbox_turns) >= 3, "inbox/*.jsonl 记录多旬补算事件（回合数 %d）" % len(inbox_turns))

        # 单事务、单备份、零残差、无 errors.jsonl
        post_idx = json.load(open(os.path.join(d, "events", "index.json"), encoding="utf-8"))
        assert_step(post_idx["tx_seq"] == pre_tx_seq + 1, "10 槽补算仅新增 1 个 J2 事务（tx_seq %d → %d）" % (pre_tx_seq, post_idx["tx_seq"]))
        post_bk_count = len(glob.glob(os.path.join(d, "backups", "world-*.json")))
        assert_step(post_bk_count == pre_bk_count + 1, "10 槽补算仅生成 1 份备份（%d → %d）" % (pre_bk_count, post_bk_count))
        recs_all = all_evlog_records(d)
        cu_tx_id = "T%06d" % post_idx["tx_seq"]
        cu_recs = [x for x in recs_all if x.get("tx") == cu_tx_id]
        residuals = [x for x in recs_all if x.get("k") == "residual"]
        assert_step(len(cu_recs) >= 10 and not residuals, "J2 事件日志存在整批步骤 (%d) 且 residual == 0" % len(cu_recs))
        if not raise_on_fail:
            assert_no_errors_jsonl(d, "10槽补算")
        else:
            if glob.glob(os.path.join(d, "events", "**", "errors.jsonl"), recursive=True):
                raise AssertionError("存在 errors.jsonl")

        # 核对 ticks.jsonl 中 10 槽全记 "补" 且 wake == []
        ticks = read_jsonl(os.path.join(d, "ticks.jsonl"))
        bu_ticks = [t for t in ticks if t.get("r") == "补"]
        assert_step([t["slot"] for t in bu_ticks] == ["2026-11-%02d" % i for i in range(2, 12)],
                    "ticks.jsonl 中 2026-11-02..11 均记为 r='补'")
        assert_step(all(t.get("wake") == [] and t.get("turn") and t.get("out") for t in bu_ticks),
                    "所有 r='补' 记录均含 wake=[]、turn、out")

        # 备份副本 A（用于测试正常 tick、幂等）与原目录 B（用于测试 undo / undo --force）
        d_tick = tempfile.mkdtemp(prefix="j9_tick_")
        try:
            shutil.copytree(d, d_tick, dirs_exist_ok=True)
            # 在 d_tick 验证对已补槽调 tick / catchup 幂等不重推
            r_dup = run_cli(d_tick, "tick", "--slot", "2026-11-05", sim_path=sim_path, env=now_next)
            w_after_dup = json.load(open(os.path.join(d_tick, "world.json"), encoding="utf-8"))
            assert_step(r_dup.returncode == 0 and "已办过，未重推" in r_dup.stdout and w_after_dup["turn"] == post_world["turn"],
                        "对已补槽 2026-11-05 再调 tick 幂等不重推")
            r_dup_cu = run_cli(d_tick, "auto", "catchup", "--until", "2026-11-11", "--json", sim_path=sim_path, env=now_cu)
            assert_step(r_dup_cu.returncode == 0 and json.loads(r_dup_cu.stdout)["advanced_slots"] == 0,
                        "对已补区间再调 catchup 幂等 0 槽")

            # 对下一正常槽 2026-11-12 调 tick：不误记「缺」，且唤醒人数 <= wake_per_xun(2) 与 wake_per_day(3)
            r_next = run_cli(d_tick, "tick", "--slot", "2026-11-12", "--json", sim_path=sim_path, env=now_next)
            assert_step(r_next.returncode == 0, "补算后下一正常槽 tick 成功")
            next_json = json.loads(r_next.stdout)
            wake_next = next_json.get("唤醒") or []
            assert_step(len(wake_next) <= 2, "补算后下次正常 tick 仅按单次上限唤醒（%d <= 2，名单：%r）" % (len(wake_next), wake_next))
            ticks_after_next = read_jsonl(os.path.join(d_tick, "ticks.jsonl"))
            assert_step(not any(t.get("r") == "缺" for t in ticks_after_next), "补算后下次正常 tick 未误记「缺」")
            w_after_next = json.load(open(os.path.join(d_tick, "world.json"), encoding="utf-8"))
            woke_day = w_after_next["auto"]["woke"].get("2026-11-12", {}).get("n", [])
            assert_step(len(woke_day) <= 3, "同日累计唤醒严格 <= wake_per_day (3)：%r" % woke_day)
        finally:
            shutil.rmtree(d_tick, ignore_errors=True)

        # 在原目录 d 验证 undo 权限与 undo --force 整批撤回
        r_undo_plain = run_cli(d, "undo", sim_path=sim_path, env=now_cu)
        assert_step(r_undo_plain.returncode == 3 and "undo --force" in r_undo_plain.stdout, "补算后不带 --force 调 undo 返回退出码 3")
        assert_step(open(os.path.join(d, "world.json"), "rb").read() != pre_world_bytes, "undo 被拒未改动 world.json")

        r_undo_force = run_cli(d, "undo", "--force", sim_path=sim_path, env=now_cu)
        assert_step(r_undo_force.returncode == 0, "undo --force 返回退出码 0")
        restored_world = json.load(open(os.path.join(d, "world.json"), encoding="utf-8"))
        assert_step(restored_world == pre_world, "undo --force 一次撤回整批 10 槽补算并完整恢复原世界")
        restored_idx = json.load(open(os.path.join(d, "events", "index.json"), encoding="utf-8"))
        assert_step(restored_idx["anchors"] == pre_anchors, "undo --force 完整恢复原锚表")
        assert_step(any(r.get("tx") == cu_tx_id and r.get("voided") for r in restored_idx["recent"]), "J2 recent 已把整批补算事务标 voided")
        # inbox 内高于回退回合的通知已标 void
        if not raise_on_fail:
            assert_no_errors_jsonl(d, "undo --force 后")
        chk_void = False
        for fn in os.listdir(os.path.join(d, "inbox")):
            if fn.endswith(".jsonl") and any("void" in x for x in read_jsonl(os.path.join(d, "inbox", fn))):
                chk_void = True
        assert_step(chk_void, "undo --force 后收件箱超回合记录已追加 void")
        # 验证再续接一次新 act 无残差
        must_env(now_cu, "act", "--type", "拨款", "--target", "E04", "--amount", "10", "--actor", "顾惜珠")
        if not raise_on_fail:
            assert_no_errors_jsonl(d, "undo 后继续 act")
    finally:
        shutil.rmtree(d, ignore_errors=True)


def check_max_xun_cap_and_chunks():
    print("\n=== 3. 90 旬硬上限与 --max-xun 分块 ===")
    d = tempfile.mkdtemp(prefix="j9_cap_")
    try:
        now_t0 = {"XCHAO_NOW": "2026-07-01T19:00:00"}
        until_day = (datetime.date(2026, 7, 1) + datetime.timedelta(days=100)).isoformat()
        now_cu = {"XCHAO_NOW": until_day + "T19:00:00"}

        def must(env_d, *args):
            res = run_cli(d, *args, env=env_d)
            if res.returncode != 0:
                raise AssertionError("命令失败: %s\n%s\n%s" % (" ".join(args), res.stdout, res.stderr))
            return res

        must(now_t0, "init", "--force")
        must(now_t0, "auto", "on", "--by", "测试")
        must(now_t0, "tick", "--slot", "2026-07-01")  # turn = 1

        # 2026-07-02 ~ 2026-10-09 正好 100 天
        chk(until_day == "2026-10-09", "构造 100 天漏槽目标日 %s" % until_day)

        idx0 = json.load(open(os.path.join(d, "events", "index.json"), encoding="utf-8"))
        bk0 = len(glob.glob(os.path.join(d, "backups", "world-*.json")))

        c1 = json.loads(must(now_cu, "auto", "catchup", "--until", until_day, "--max-xun", "30", "--json").stdout)
        chk(c1["abandoned_slots"] == 10 and c1["advanced_slots"] == 30 and c1["advanced_xun"] == 30
            and c1["remaining_slots"] == 60 and c1["remaining_xun"] == 60 and c1["done"] is False and c1["wake"] == [],
            "分块 1/3：弃 10 槽，推进 30 旬，余 60 旬，done=false")

        c2 = json.loads(must(now_cu, "auto", "catchup", "--until", until_day, "--max-xun", "30", "--json").stdout)
        chk(c2["abandoned_slots"] == 0 and c2["advanced_slots"] == 30 and c2["advanced_xun"] == 30
            and c2["remaining_slots"] == 30 and c2["remaining_xun"] == 30 and c2["done"] is False and c2["wake"] == [],
            "分块 2/3：弃 0 槽，推进 30 旬，余 30 旬，done=false")

        c3 = json.loads(must(now_cu, "auto", "catchup", "--until", until_day, "--max-xun", "30", "--json").stdout)
        chk(c3["abandoned_slots"] == 0 and c3["advanced_slots"] == 30 and c3["advanced_xun"] == 30
            and c3["remaining_slots"] == 0 and c3["remaining_xun"] == 0 and c3["done"] is True and c3["wake"] == [],
            "分块 3/3：弃 0 槽，推进 30 旬，余 0 旬，done=true（累计 90 旬）")

        idx3 = json.load(open(os.path.join(d, "events", "index.json"), encoding="utf-8"))
        bk3 = len(glob.glob(os.path.join(d, "backups", "world-*.json")))
        chk(idx3["tx_seq"] == idx0["tx_seq"] + 3, "3 次分块恰产生 3 个独立 J2 事务")
        chk(bk3 == bk0 + 3, "3 次分块恰产生 3 份新备份")

        ticks = read_jsonl(os.path.join(d, "ticks.jsonl"))
        que_slots = [t["slot"] for t in ticks if t.get("r") == "缺"]
        bu_slots = [t["slot"] for t in ticks if t.get("r") == "补"]
        chk(que_slots == ["2026-07-%02d" % i for i in range(2, 12)], "前 10 漏槽按序记为 '缺'（共 %d 条）" % len(que_slots))
        chk(len(bu_slots) == 90 and bu_slots[0] == "2026-07-12" and bu_slots[-1] == "2026-10-09",
            "最近 90 槽按序记为 '补'（%s..%s）" % (bu_slots[0], bu_slots[-1]))

        recs = all_evlog_records(d)
        chk(not any(x.get("k") == "residual" for x in recs), "分块 90 旬全程 residual == 0（含轮转归档）")
        assert_no_errors_jsonl(d, "分块 90 旬")
    finally:
        shutil.rmtree(d, ignore_errors=True)

    # 另验 xun_per_tick=3 + every_days=2：90//3 = 30 推进槽上限与非推进日记录
    d2 = tempfile.mkdtemp(prefix="j9_xpt3_")
    try:
        now_t2 = {"XCHAO_NOW": "2026-01-01T19:00:00"}
        now_cu2 = {"XCHAO_NOW": "2026-03-10T19:00:00"}
        run_cli(d2, "init", "--force", env=now_t2)
        run_cli(d2, "auto", "on", "--by", "测试", env=now_t2)
        run_cli(d2, "auto", "set", "xun_per_tick", "3", "--by", "测试", env=now_t2)
        run_cli(d2, "auto", "set", "every_days", "2", "--by", "测试", env=now_t2)
        run_cli(d2, "tick", "--slot", "2026-01-01", env=now_t2)
        # 2026-01-02..2026-03-10 共 68 天（约 34 个推进日 -> 丢弃超出 30 个的旧推进日）
        r_x = run_cli(d2, "auto", "catchup", "--until", "2026-03-10", "--max-xun", "90", "--json", env=now_cu2)
        chk(r_x.returncode == 0, "xun_per_tick=3 & every_days=2 catchup 成功")
        jx = json.loads(r_x.stdout)
        chk(jx["done"] is True and jx["advanced_slots"] == 30 and jx["advanced_xun"] == 90 and jx["abandoned_slots"] > 0,
            "xun_per_tick=3 时 cap_slots=30（90 旬）生效：%r" % jx)
        ticks2 = read_jsonl(os.path.join(d2, "ticks.jsonl"))
        chk(any(t.get("r") == "非推进日" for t in ticks2) and any(t.get("r") == "缺" for t in ticks2),
            "every_days=2 时正确区分 '非推进日' 与超窗 '缺'")
        assert_no_errors_jsonl(d2, "xun_per_tick=3")
    finally:
        shutil.rmtree(d2, ignore_errors=True)

    # 另验窗口第一槽 skip_if_edict 命中：不重复空推也不误阻后续补算槽
    d3 = tempfile.mkdtemp(prefix="j9_edict_")
    try:
        now_t3 = {"XCHAO_NOW": "2026-05-01T19:00:00"}
        now_cu3 = {"XCHAO_NOW": "2026-05-04T19:00:00"}
        run_cli(d3, "init", "--force", env=now_t3)
        run_cli(d3, "auto", "on", "--by", "测试", env=now_t3)
        run_cli(d3, "tick", "--slot", "2026-05-01", env=now_t3)  # turn=1
        # 同回合发一条「据：圣谕」指令（如 zh on --by 圣谕）触发 _by_edict
        r_edict = run_cli(d3, "zh", "on", "--by", "圣谕", env=now_t3)
        chk(r_edict.returncode == 0, "zh on --by 圣谕 成功")
        r_e = run_cli(d3, "auto", "catchup", "--until", "2026-05-04", "--json", env=now_cu3)
        je = json.loads(r_e.stdout)
        ticks3 = read_jsonl(os.path.join(d3, "ticks.jsonl"))
        chk(r_e.returncode == 0 and je["done"] is True and je["advanced_slots"] == 2 and je["turn"] == 3 and je["wake"] == [],
            "skip_if_edict 仅作用于窗口首槽，后续槽照常推进：%r" % je)
        chk([t["r"] for t in ticks3 if t["slot"] >= "2026-05-02"] == ["已由旨意推进", "补", "补"],
            "ticks.jsonl 记录顺序为 ['已由旨意推进', '补', '补']：%r" % ticks3)
        assert_no_errors_jsonl(d3, "skip_if_edict 补算")
    finally:
        shutil.rmtree(d3, ignore_errors=True)


def check_abm_benchmark_90xun() -> float:
    print("\n=== 4. 90 旬 ABM（3 万户）连续补算墙钟耗时实测 ===")
    d = tempfile.mkdtemp(prefix="j9_bench_")
    try:
        now_t0 = {"XCHAO_NOW": "2026-01-01T19:00:00"}
        until_90 = (datetime.date(2026, 1, 1) + datetime.timedelta(days=90)).isoformat()
        now_cu = {"XCHAO_NOW": until_90 + "T19:00:00"}
        for cmd in (
            ("init", "--force"),
            ("abm", "on", "--n", "30000"),
            ("zh", "on", "--by", "测试"),
            ("auto", "on", "--by", "测试"),
            ("tick", "--slot", "2026-01-01"),
        ):
            r = run_cli(d, *cmd, env=now_t0)
            if r.returncode != 0:
                raise AssertionError("基准前置失败: %s\n%s\n%s" % (cmd, r.stdout, r.stderr))

        t0 = time.monotonic()
        r = run_cli(d, "auto", "catchup", "--until", until_90, "--max-xun", "90", "--json", env=now_cu)
        elapsed = time.monotonic() - t0

        chk(r.returncode == 0, "ABM 90 旬单次 catchup 返回 0（耗时 %.3fs）" % elapsed)
        out = json.loads(r.stdout)
        chk(out["done"] is True and out["advanced_slots"] == 90 and out["advanced_xun"] == 90 and out["wake"] == [],
            "ABM 90 旬完成（turn=%d, date=%s, elapsed=%.3fs）" % (out["turn"], out["date"], elapsed))
        chk(elapsed < 15.0, "ABM 90 旬墙钟耗时 < 15s（实测 %.3fs）" % elapsed)
        recs = all_evlog_records(d)
        chk(not any(x.get("k") == "residual" for x in recs), "ABM 90 旬 residual == 0")
        assert_no_errors_jsonl(d, "ABM 90 旬")
        print("    [BENCHMARK] ABM(30000)+平衡+总会+名册+自动推进 90 旬连续 catchup 墙钟耗时 = %.3fs" % elapsed, flush=True)
        return elapsed
    finally:
        shutil.rmtree(d, ignore_errors=True)


def _copy_engine_sandbox() -> str:
    sd = tempfile.mkdtemp(prefix="j9_mut_")
    files = json.load(open(os.path.join(DEV, "engine_manifest.json"), encoding="utf-8"))["artifacts"]
    # 直接使用当前工作区 13 个引擎文件
    cur_id = json.load(open(os.path.join(DEV, "engine_manifest.json"), encoding="utf-8"))["currentArtifactId"]
    rel_list = sorted(files[cur_id]["pythonFiles"].keys())
    for rel in rel_list:
        dst = os.path.join(sd, rel)
        os.makedirs(os.path.dirname(dst), exist_ok=True)
        shutil.copy2(os.path.join(DEV, rel), dst)
    return sd


def check_mutations():
    print("\n=== 5. 变异自检（变异 1 / 变异 2，预期均须变红） ===")
    # 变异 1：在 cmd_catchup 中误调 pick_wakes
    sd1 = _copy_engine_sandbox()
    try:
        auto_p = os.path.join(sd1, "auto.py")
        src = open(auto_p, encoding="utf-8").read()
        target = '                slot_text = (report(sim, w, slot_reports[0], slot_recs) if xun_per_tick == 1 else report_n(sim, w, slot_reports, slot_recs, slot_before)) + "\\n唤醒谁: 无"\n                pending_ticks.append({"slot": sl, "r": "补", "turn": w["turn"], "wake": [], "recs": [r["id"] for r in slot_recs], "at": now(), "out": slot_text})'
        replacement = (
            '                with ev.step(w, "edict", who="系统", cause=[tick_id], note="误调叫醒"):\n'
            '                    wake, defer = pick_wakes(sim, w, [(d["to"], d["lvl"], d["id"], d["kind"]) for d in A["defer"]], sl, xun_per_tick); A["defer"] = defer\n'
            '                slot_text = (report(sim, w, slot_reports[0], slot_recs) if xun_per_tick == 1 else report_n(sim, w, slot_reports, slot_recs, slot_before)) + "\\n唤醒谁: 无"\n'
            '                pending_ticks.append({"slot": sl, "r": "补", "turn": w["turn"], "wake": wake, "recs": [r["id"] for r in slot_recs], "at": now(), "out": slot_text})'
        )
        assert target in src, "找不到变异 1 注入点"
        open(auto_p, "w", encoding="utf-8").write(src.replace(target, replacement, 1))
        mut1_red = False
        try:
            check_catchup_and_wake_separation(sim_path=os.path.join(sd1, "sim.py"), raise_on_fail=True)
        except AssertionError as ex:
            mut1_red = True
            print("  [MUTATION 1 RED] %s" % ex, flush=True)
        chk(mut1_red, "变异 1（cmd_catchup 误调 pick_wakes）确实变红")
    finally:
        shutil.rmtree(sd1, ignore_errors=True)

    # 变异 2：从 _tick_done 中移除 "补"
    sd2 = _copy_engine_sandbox()
    try:
        auto_p = os.path.join(sd2, "auto.py")
        src = open(auto_p, encoding="utf-8").read()
        target = 'if o.get("slot") == slot and o.get("r") in ("推进", "已由旨意推进", "非推进日", "补"): hit = o'
        replacement = 'if o.get("slot") == slot and o.get("r") in ("推进", "已由旨意推进", "非推进日"): hit = o'
        assert target in src, "找不到变异 2 注入点"
        open(auto_p, "w", encoding="utf-8").write(src.replace(target, replacement, 1))
        mut2_red = False
        try:
            check_catchup_and_wake_separation(sim_path=os.path.join(sd2, "sim.py"), raise_on_fail=True)
        except AssertionError as ex:
            mut2_red = True
            print("  [MUTATION 2 RED] %s" % ex, flush=True)
        chk(mut2_red, "变异 2（_tick_done 移除 '补'）确实变红")
    finally:
        shutil.rmtree(sd2, ignore_errors=True)


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--only-mutations", action="store_true")
    ap.add_argument("--only-bench", action="store_true")
    a = ap.parse_args()

    if a.only_mutations:
        check_mutations()
    elif a.only_bench:
        check_abm_benchmark_90xun()
    else:
        check_preconditions_and_parity()
        check_catchup_and_wake_separation()
        check_max_xun_cap_and_chunks()
        check_abm_benchmark_90xun()
        check_mutations()

    print("\n" + ("ALL J9 CHECKS PASSED" if ok_all else "J9 CHECKS FAILED"), flush=True)
    sys.exit(0 if ok_all else 1)


if __name__ == "__main__":
    main()
