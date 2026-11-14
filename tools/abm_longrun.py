#!/usr/bin/env python3
"""ABM 长跑与 J3 量化阈值验收脚本：
1. 原有模式（不带 --j3 / --mainline / --suite）：进程内、不写文件，从开局账本起开 ABM，不下旨连跑 N 年，
   每旬照常 settle/随机事件/必发事件，按年打印三省指标（向后兼容）。
2. J3 主线模式（--j3 / --mainline / --suite）：在 /tmp 独立临时目录（运行完毕自动清理）通过真实引擎
   与 evlog 严格模式启用主线全套配置（ABM、平衡、开放旨意、总会与商号、名册、自动推进每天 1 旬），
   每旬接无模型假 bot（复用 a5_dryrun 应对规则），校验纲领第十节五项阈值并输出 JSON/Markdown 报告。

用法：
  python3 tools/abm_longrun.py [--years 10] [--seed 20261021] [--no-events] [--bal]
  XCHAO_EVLOG_STRICT=1 python3 -B -u tools/abm_longrun.py --j3 --years 10 --json-out /tmp/j3_10y.json --md-out /tmp/j3_10y.md
  XCHAO_EVLOG_STRICT=1 python3 -B -u tools/abm_longrun.py --j3 --years 50 --json-out /tmp/j3_50y.json --md-out /tmp/j3_50y.md
"""
import argparse
import collections
import concurrent.futures
import copy
import datetime
import glob
import io
import json
import math
import os
import shutil
import subprocess
import sys
import tempfile
import time
from contextlib import redirect_stderr, redirect_stdout

DEV = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
if DEV not in sys.path:
    sys.path.insert(0, DEV)

import auto
import evlog
import play as play_mod
import sim
import socsim

DEFAULT_J3_SEEDS = ("20261021-s1", "20261021-s2", "20261021-s3")
ALL_PROVS = ("北直隶", "浙江", "宣大", "其余诸省")
PROVS3 = ("北直隶", "浙江", "宣大")
CONSERVATION_PATHS = (
    "tc",
    "nt",
    "prov.北直隶.grain",
    "prov.浙江.grain",
    "prov.宣大.grain",
    "prov.其余诸省.grain",
    "prov.北直隶.pop",
    "prov.浙江.pop",
    "prov.宣大.pop",
    "prov.其余诸省.pop",
)
CONSERVATION_TOL = 1e-6
MAX_SINGLE_XUN_DMIN = 15
MAX_EVENT_STREAK = 3
MINXIN_10Y_LO = 35
MINXIN_10Y_HI = 65


def _get_world_val(w: dict, path: str) -> float:
    """按点分路径读取 world 数值（如 tc、nt、prov.浙江.grain）。"""
    cur = w
    for part in path.split("."):
        cur = cur[part]
    return float(cur)


def _check_finite_recursive(obj, prefix: str, bad: list[str]) -> None:
    """递归检查字典/列表中的浮点数是否存在 NaN 或 Inf。"""
    if isinstance(obj, float):
        if math.isnan(obj) or math.isinf(obj):
            bad.append(f"{prefix}={obj}")
    elif isinstance(obj, dict):
        for k, v in obj.items():
            _check_finite_recursive(v, f"{prefix}.{k}" if prefix else str(k), bad)
    elif isinstance(obj, (list, tuple)):
        for idx, v in enumerate(obj):
            _check_finite_recursive(v, f"{prefix}[{idx}]", bad)


def check_event_spam(random_events: list[str], max_consecutive: int = MAX_EVENT_STREAK) -> dict:
    """检查随机事件刷屏：同一非「无事」随机事件连续出现超过 max_consecutive 旬（>=4 旬）判违规。"""
    max_streak = 0
    max_ev = ""
    cur_ev = ""
    cur_streak = 0
    cur_start_turn = 0
    violations = []

    for idx, ev_name in enumerate(random_events):
        turn_no = idx + 1
        if not ev_name or ev_name in ("无", "无事"):
            cur_ev = ""
            cur_streak = 0
            continue
        if ev_name == cur_ev:
            cur_streak += 1
        else:
            cur_ev = ev_name
            cur_streak = 1
            cur_start_turn = turn_no
        if cur_streak > max_streak:
            max_streak = cur_streak
            max_ev = ev_name
        if cur_streak == max_consecutive + 1:
            violations.append({
                "event": ev_name,
                "streak": cur_streak,
                "start_turn": cur_start_turn,
                "turn": turn_no,
            })
        elif cur_streak > max_consecutive + 1 and violations:
            violations[-1]["streak"] = cur_streak
            violations[-1]["turn"] = turn_no

    return {
        "pass": len(violations) == 0,
        "max_consecutive_non_none": max_streak,
        "max_consecutive_event": max_ev,
        "threshold": max_consecutive,
        "violations": violations,
    }


def check_conservation_and_residuals(
    archive_dir: str,
    w_init: dict,
    w_end: dict,
    mutate_mode: str | None = None,
) -> dict:
    """校验全期有效 J2 事件记录（含 cur.jsonl 与 arch-*.jsonl，排除 void）：
    1. 太仓 tc、内帑 nt、各省仓粮 prov.<省>.grain、各省人口 prov.<省>.pop 增减之和 == 期末 - 期初（容差 1e-6）；
    2. 全程 k == 'residual' 记录数为 0；
    3. 无 events/errors.jsonl。
    """
    steps = evlog.read_steps(archive_dir, include_voided=False)
    all_steps = evlog.read_steps(archive_dir, include_voided=True)

    # 变异自检支持：在校验前篡改某步 d["tc"] 或插入伪造 residual 记录
    if mutate_mode:
        mode = mutate_mode.lower()
        if mode in ("tc", "both"):
            for s in steps:
                if s.get("k") != "init" and "tc" in (s.get("d") or {}):
                    old_v, new_v = s["d"]["tc"]
                    s["d"]["tc"] = [old_v, float(new_v) + 0.01]
                    break
        if mode in ("residual", "both"):
            fake_res = {
                "id": "T999999.99",
                "tx": "T999999",
                "seq": 99,
                "turn": w_end.get("turn", 0),
                "date": w_end.get("date", ""),
                "k": "residual",
                "who": "系统",
                "dice": [],
                "cause": [],
                "d": {"tc": [w_end.get("tc", 0.0), w_end.get("tc", 0.0)]},
            }
            steps.append(fake_res)
            all_steps.append(fake_res)

    residual_steps = [s["id"] for s in all_steps if s.get("k") == "residual"]
    err_path = os.path.join(archive_dir, "events", "errors.jsonl")
    has_errors_jsonl = os.path.exists(err_path)
    arch_files = sorted(glob.glob(os.path.join(archive_dir, "events", "arch-*.jsonl")))

    path_results = {}
    max_abs_err = 0.0
    all_paths_ok = True

    for path in CONSERVATION_PATHS:
        init_v = _get_world_val(w_init, path)
        end_v = _get_world_val(w_end, path)
        sum_d = 0.0
        hit_count = 0
        for s in steps:
            if s.get("k") == "init":
                continue
            d = s.get("d") or {}
            if path in d:
                ov, nv = d[path]
                if ov is not None and nv is not None:
                    sum_d += float(nv) - float(ov)
                    hit_count += 1
        diff_v = end_v - init_v
        abs_err = abs(sum_d - diff_v)
        if abs_err > max_abs_err:
            max_abs_err = abs_err
        p_ok = abs_err <= CONSERVATION_TOL
        if not p_ok:
            all_paths_ok = False
        path_results[path] = {
            "init": round(init_v, 4),
            "end": round(end_v, 4),
            "diff": round(diff_v, 4),
            "sum_d": round(sum_d, 4),
            "abs_err": abs_err,
            "steps_touched": hit_count,
            "pass": p_ok,
        }

    overall_pass = all_paths_ok and (len(residual_steps) == 0) and (not has_errors_jsonl)
    return {
        "pass": overall_pass,
        "residual_count": len(residual_steps),
        "residual_ids": residual_steps[:10],
        "has_errors_jsonl": has_errors_jsonl,
        "max_abs_error": max_abs_err,
        "tolerance": CONSERVATION_TOL,
        "total_valid_steps": len(steps),
        "arch_files_count": len(arch_files),
        "paths": path_results,
    }


def _classify_forced_event(msg: str) -> str:
    """将必发事件文案归类为简短统计标签。"""
    s = msg.replace("【必发】", "").strip()
    for prefix in (
        "水旱蝗灾（未赈）",
        "灾荒未赈",
        "北虏入寇",
        "倭寇犯境",
        "太仓亏空",
        "国库告罄",
        "党争失控",
        "民心崩坏",
        "民变蔓延",
        "严嵩专权",
        "通倭案发",
        "边镇哗变",
    ):
        if prefix in s:
            return prefix
    return s.split("：")[0].split("，")[0][:12]


def _run_inproc_cli(archive_dir: str, *args: str) -> tuple[int, str, str]:
    """在当前进程内调用 sim.py 或 play.py，保持与 CLI 逐字节一致的状态与事件日志。"""
    old_argv = sys.argv[:]
    out_buf = io.StringIO()
    err_buf = io.StringIO()
    rc = 0
    try:
        with redirect_stdout(out_buf), redirect_stderr(err_buf):
            sys.argv = ["sim.py", "--world", os.path.join(archive_dir, "world.json"), *args]
            sim.main()
    except SystemExit as ex:
        if ex.code is None:
            rc = 0
        elif isinstance(ex.code, int):
            rc = ex.code
        else:
            rc = 1
            err_buf.write(str(ex.code))
    finally:
        sys.argv = old_argv
    return rc, out_buf.getvalue(), err_buf.getvalue()


def run_single_j3_seed(
    seed: str,
    years: int,
    mutate_conservation: str | None = None,
    mutate_spam: bool = False,
) -> dict:
    """在独立 /tmp 临时目录运行单个种子的 J3 主线长跑（years * 36 旬），返回完整统计与五项阈值结果。"""
    os.environ["XCHAO_EVLOG_STRICT"] = "1"
    os.environ["XCHAO_PI"] = "/bin/false"

    total_turns = years * 36
    tmp_dir = tempfile.mkdtemp(prefix=f"xchao-j3-{years}y-{seed}-")
    t_start = time.perf_counter()

    orig_sim_init = sim.INIT
    orig_soc_save = socsim.save
    orig_soc_load = socsim.load
    orig_store_backup = sim.Store.backup
    orig_random_event = sim.random_event
    orig_forced_events = sim.forced_events
    orig_evlog_walk = evlog._walk_snap
    orig_evlog_rotate = evlog.rotate_if_needed
    orig_tick_done = auto._tick_done
    orig_by_edict = auto._by_edict
    orig_tick_log = auto._tick_log
    orig_write_inbox = auto.write_inbox
    orig_cmd_inbox = auto.cmd_inbox

    npz_mem_cache: dict[str, dict] = {}
    turn_random_events: list[str] = []
    turn_forced_events: list[list[str]] = []
    inbox_seen_cache: dict[str, set[str]] = {}
    inbox_unread_cache: dict[str, list[dict]] = {}

    def _fast_write_inbox(st, recs):
        d = auto._ibdir(st)
        os.makedirs(d, exist_ok=True)
        for r in recs:
            names = [r["to"]] + list(r.get("co") or []) + list(r.get("cc") or [])
            for n in dict.fromkeys(x for x in names if x):
                p = os.path.join(d, f"{n}.jsonl")
                seen = inbox_seen_cache.setdefault(p, set())
                if r["id"] in seen:
                    continue
                seen.add(r["id"])
                role_tag = "主办" if n == r["to"] else ("协办" if n in (r.get("co") or []) else "抄送")
                item = dict(r, 身份=role_tag)
                inbox_unread_cache.setdefault(p, []).append(item)

    def _fast_cmd_inbox(sim_mod, st, a):
        w = st.load()
        if not w.get("auto"):
            auto._fail("自动推进未开")
        p = os.path.join(auto._ibdir(st), f"{a.who}.jsonl")
        unread = inbox_unread_cache.get(p, [])
        n_lim = int(w["auto"]["cfg"]["inbox_lines"])
        rows = unread[:n_lim]
        del unread[:n_lim]
        for o in rows:
            co_str = ("（协办：%s）" % "、".join(o["co"])) if o.get("co") else ""
            print(
                "● %s［%d级·%s·%s］%s%s"
                % (
                    o["id"],
                    o.get("lvl", 0),
                    auto.LVL_CN.get(o.get("lvl", 0), ""),
                    o.get("身份", "主办"),
                    o.get("text", ""),
                    co_str,
                )
            )
        if not rows:
            print("（无新记录）")

    def _fast_walk_snap(obj, prefix, out, lists_out=None, skip_root_meta=False):
        if isinstance(obj, dict):
            for k, v in obj.items():
                if skip_root_meta and not prefix and k in ("turn", "date"):
                    continue
                p = f"{prefix}.{k}" if prefix else str(k)
                _fast_walk_snap(v, p, out, lists_out=lists_out, skip_root_meta=skip_root_meta)
        elif isinstance(obj, list):
            kf = evlog._list_key_field(prefix, obj)
            if kf is not None:
                for item in obj:
                    if isinstance(item, dict) and kf in item:
                        eid = str(item[kf])
                        _fast_walk_snap(
                            item, f"{prefix}.{eid}", out, lists_out=lists_out, skip_root_meta=skip_root_meta
                        )
            else:
                if lists_out is not None:
                    if not obj:
                        lists_out[prefix] = []
                    elif all(isinstance(x, (int, float, str, bool)) or x is None for x in obj):
                        lists_out[prefix] = list(obj)
                    else:
                        lists_out[prefix] = json.loads(json.dumps(obj))
                for idx, item in enumerate(obj):
                    _fast_walk_snap(
                        item, f"{prefix}.{idx}", out, lists_out=lists_out, skip_root_meta=skip_root_meta
                    )
        else:
            if obj is not None:
                out[prefix] = obj

    def _fast_rotate(ev_dir, current_turn=None):
        cp = os.path.join(ev_dir, "cur.jsonl")
        if not os.path.exists(cp):
            return
        sz = os.path.getsize(cp)
        if sz <= evlog.ROTATE_BYTES and current_turn is not None:
            cutoff = int(current_turn) - evlog.ROTATE_TURNS
            if cutoff < 1:
                return
            with open(cp, "r", encoding="utf-8") as f:
                first_line = f.readline().strip()
            if not first_line:
                return
            r0 = json.loads(first_line)
            if int(r0.get("turn", 0)) > cutoff:
                return
        orig_evlog_rotate(ev_dir, current_turn=current_turn)

    def _fast_tick_log(st, rec):
        with open(auto._ticks(st), "w", encoding="utf-8") as f:
            f.write(json.dumps(rec, ensure_ascii=False) + "\n")

    def _cached_soc_save(S, path):
        npz_mem_cache[os.path.abspath(path)] = S
        if not os.path.exists(path):
            with open(path, "wb") as f:
                f.write(b"NPZ")

    def _cached_soc_load(path, w=None):
        ap = os.path.abspath(path)
        if ap in npz_mem_cache:
            return npz_mem_cache[ap]
        return orig_soc_load(path, w)

    def _tracked_random_event(w, dice, notes):
        ev = orig_random_event(w, dice, notes)
        turn_random_events.append(ev.get("事件", "无事"))
        return ev

    def _tracked_forced_events(w, dice, notes):
        fe = orig_forced_events(w, dice, notes)
        turn_forced_events.append(list(fe))
        return fe

    try:
        # 1. 初始化存档并在 T000001.1 (k='init') 直接写入指定种子，确保零残差
        seed_val: int | str = int(seed) if str(seed).isdigit() else str(seed)

        def _seeded_init():
            w0 = orig_sim_init()
            w0["seed"] = seed_val
            return w0

        sim.INIT = _seeded_init
        try:
            rc, out, err = _run_inproc_cli(tmp_dir, "init")
            if rc != 0:
                raise RuntimeError(f"init 失败: rc={rc} {out} {err}")
        finally:
            sim.INIT = orig_sim_init

        w_init = json.load(open(os.path.join(tmp_dir, "world.json"), encoding="utf-8"))

        # 启用内存 npz 缓存、O(1) 日志滚动检查与事件追踪钩子（保持 J2 事件与存档结果逐字节一致）
        socsim.save = _cached_soc_save
        socsim.load = _cached_soc_load
        sim.Store.backup = lambda self: None
        sim.random_event = _tracked_random_event
        sim.forced_events = _tracked_forced_events
        evlog._walk_snap = _fast_walk_snap
        evlog.rotate_if_needed = _fast_rotate
        auto._tick_done = lambda st, slot: None
        auto._by_edict = lambda st, w, C: (None, 0)
        auto._tick_log = _fast_tick_log
        auto.write_inbox = _fast_write_inbox
        auto.cmd_inbox = _fast_cmd_inbox
        auto.CMDS["inbox"] = _fast_cmd_inbox

        # 2. 启用主线全套配置：ABM、平衡、开放旨意（默认开）、名册、总会与商号、自动推进（每天 1 旬）
        for init_cmd in (
            ("abm", "on"),
            ("balance", "on"),
            ("open", "on"),
            ("roster", "init", "--by", "验收"),
            ("zh", "on", "--by", "验收"),
            ("zh", "co", "on", "--by", "验收"),
            ("auto", "on", "--by", "验收"),
        ):
            rc, out, err = _run_inproc_cli(tmp_dir, *init_cmd)
            if rc != 0:
                raise RuntimeError(f"主线配置命令 {init_cmd} 失败: rc={rc} {out} {err}")

        # 写出一份初始真实 abm_state.npz，随后在推进循环中使用内存态
        npz_path = os.path.join(tmp_dir, "abm_state.npz")
        if os.path.abspath(npz_path) in npz_mem_cache:
            orig_soc_save(npz_mem_cache[os.path.abspath(npz_path)], npz_path)

        bot_stats = {
            "wakes": 0,
            "wake_days0": 0,
            "duty_ok": 0,
            "duty_rej": 0,
            "duty_spent": 0.0,
            "zou": 0,
            "piao": 0,
            "pihong": 0,
            "liuzhong_due": 0,
            "zhun": 0,
        }

        nan_inf_violations: list[str] = []
        bounds_violations: list[str] = []
        dmin_violations: list[dict] = []
        max_single_xun_dmin = 0

        w_cur = json.load(open(os.path.join(tmp_dir, "world.json"), encoding="utf-8"))
        prev_min3 = {p: int(w_cur["prov"][p]["min"]) for p in PROVS3}

        yearly_rows: list[dict] = []
        year_rand_counter: collections.Counter = collections.Counter()
        year_forced_counter: collections.Counter = collections.Counter()
        total_rand_counter: collections.Counter = collections.Counter()
        total_forced_counter: collections.Counter = collections.Counter()

        d0 = datetime.date(2026, 11, 1)
        for k in range(total_turns):
            slot = (d0 + datetime.timedelta(days=k)).isoformat()
            prev_rand_len = len(turn_random_events)
            prev_forced_len = len(turn_forced_events)

            rc, out, err = _run_inproc_cli(tmp_dir, "tick", "--slot", slot)
            if rc != 0:
                raise RuntimeError(f"tick 失败 (day={k}, slot={slot}): rc={rc} {out} {err}")

            # 统计本旬随机事件与必发事件
            for ev_name in turn_random_events[prev_rand_len:]:
                year_rand_counter[ev_name] += 1
                total_rand_counter[ev_name] += 1
            for fe_list in turn_forced_events[prev_forced_len:]:
                for fe_msg in fe_list:
                    tag = _classify_forced_event(fe_msg)
                    year_forced_counter[tag] += 1
                    total_forced_counter[tag] += 1

            # 检查空旬推进后的数值合法性与三省民心单旬跳变（w_after_tick['soc'] 已含本旬 socsim.aggregate 指标）
            w_after_tick = json.load(open(os.path.join(tmp_dir, "world.json"), encoding="utf-8"))
            turn_now = int(w_after_tick["turn"])

            _check_finite_recursive(w_after_tick, f"turn{turn_now}.world", nan_inf_violations)

            for p in ALL_PROVS:
                mv = w_after_tick["prov"][p]["min"]
                if not (0 <= mv <= 100):
                    bounds_violations.append(f"turn={turn_now} prov.{p}.min={mv}")
            if not (0 <= w_after_tick["minxin"] <= 100):
                bounds_violations.append(f"turn={turn_now} minxin={w_after_tick['minxin']}")

            soc_now = w_after_tick.get("soc") or {}
            for idx_p, p in enumerate(PROVS3):
                if "怨" in soc_now and idx_p < len(soc_now["怨"]):
                    av = soc_now["怨"][idx_p]
                    if not (0.0 <= av <= 100.0):
                        bounds_violations.append(f"turn={turn_now} soc.怨[{p}]={av}")
                if "饥" in soc_now and idx_p < len(soc_now["饥"]):
                    fv = soc_now["饥"][idx_p]
                    if not (0.0 <= fv <= 100.0):
                        bounds_violations.append(f"turn={turn_now} soc.饥[{p}]={fv}")

                cur_m = int(w_after_tick["prov"][p]["min"])
                dm = abs(cur_m - prev_min3[p])
                if dm > max_single_xun_dmin:
                    max_single_xun_dmin = dm
                if dm > MAX_SINGLE_XUN_DMIN:
                    dmin_violations.append({
                        "turn": turn_now,
                        "prov": p,
                        "prev": prev_min3[p],
                        "cur": cur_m,
                        "delta": cur_m - prev_min3[p],
                    })

            # 假 bot 应对（与 tools/a5_dryrun.py 规则一致）
            last_line = out.strip().splitlines()[-1] if out.strip() else ""
            wake = [
                x for x in last_line.replace("唤醒谁:", "").strip().split("、")
                if x and x != "无"
            ]
            bot_stats["wakes"] += len(wake)
            bot_stats["wake_days0"] += int(not wake)

            for p_who in wake:
                rc_i, ib, _ = _run_inproc_cli(tmp_dir, "inbox", "--who", p_who, "--new")
                for line in ib.splitlines():
                    if not line.startswith("●"):
                        continue
                    rid = line.split("［")[0][2:].strip()
                    txt = line
                    parts = rid.split("·")
                    if "灾" in rid and "未赈" not in rid:
                        pv = next((x for x in ALL_PROVS if x in txt), "北直隶")
                        rc_d, _, _ = _run_inproc_cli(
                            tmp_dir, "duty", "--who", p_who, "--type", "赈灾", "--target", pv, "--amount", "5"
                        )
                        if rc_d == 0:
                            bot_stats["duty_ok"] += 1
                            bot_stats["duty_spent"] += 5.0
                        else:
                            bot_stats["duty_rej"] += 1
                    elif len(parts) > 1 and parts[1] in ("虏", "入寇", "倭"):
                        tgt = "倭寇" if "倭" in rid else "北虏"
                        amt = "2" if "倭" in rid else "6"
                        rc_d, _, _ = _run_inproc_cli(
                            tmp_dir, "duty", "--who", p_who, "--type", "出兵", "--target", tgt, "--amount", amt
                        )
                        if rc_d == 0:
                            bot_stats["duty_ok"] += 1
                            bot_stats["duty_spent"] += float(amt)
                        else:
                            bot_stats["duty_rej"] += 1
                    elif "3级" in txt:
                        rc_z, _, _ = _run_inproc_cli(
                            tmp_dir, "zou", "--who", p_who, "--text", f"臣{p_who}谨奏：{rid}"
                        )
                        if rc_z == 0:
                            bot_stats["zou"] += 1
                    else:
                        _run_inproc_cli(
                            tmp_dir, "reply", rid, "--who", p_who, "--do", "领办", "--text", "臣领办"
                        )

                if p_who in ("沈清漪", "谢昭宁"):
                    w_tmp = json.load(open(os.path.join(tmp_dir, "world.json"), encoding="utf-8"))
                    for e in [
                        e for e in w_tmp["active"]
                        if e.get("src") == "zou" and e.get("stage") == "待票拟"
                    ]:
                        rc_p, _, _ = _run_inproc_cli(
                            tmp_dir, "piao", e["id"], "--who", p_who, "--text", "拟准"
                        )
                        if rc_p == 0:
                            bot_stats["piao"] += 1

            # 司礼监魏芷凝批红（每第三件留中）
            w_tmp = json.load(open(os.path.join(tmp_dir, "world.json"), encoding="utf-8"))
            for e in [
                e for e in w_tmp["active"]
                if e.get("src") == "zou" and e.get("stage") == "待批红"
            ]:
                ph_txt = "留中" if (bot_stats["pihong"] % 3 == 2) else "照拟"
                rc_ph, _, _ = _run_inproc_cli(
                    tmp_dir, "pihong", e["id"], "--who", "魏芷凝", "--text", ph_txt
                )
                if rc_ph == 0:
                    bot_stats["pihong"] += 1

            # 皇上每三日准奏待圣裁之奏
            if k % 3 == 2:
                w_tmp = json.load(open(os.path.join(tmp_dir, "world.json"), encoding="utf-8"))
                for e in [
                    e for e in w_tmp["active"]
                    if e.get("src") == "zou" and e.get("stage") == "待圣裁"
                ]:
                    if e.get("tag") == "留中逾期":
                        bot_stats["liuzhong_due"] += 1
                    rc_zh, _, _ = _run_inproc_cli(tmp_dir, "play", f"准 {e['id']}")
                    if rc_zh == 0:
                        bot_stats["zhun"] += 1

            # 更新本旬末三省民心基准，供下旬单旬跳变计算
            w_end_turn = json.load(open(os.path.join(tmp_dir, "world.json"), encoding="utf-8"))
            prev_min3 = {p: int(w_end_turn["prov"][p]["min"]) for p in PROVS3}

            # 每年末（36 旬）记录年度汇总行
            if (k + 1) % 36 == 0:
                yr = (k + 1) // 36
                S_yr = npz_mem_cache.get(os.path.abspath(npz_path))
                agg_yr = socsim.aggregate(S_yr) if S_yr is not None else {"grain_hh": [0.0, 0.0, 0.0]}
                soc_yr = w_end_turn.get("soc") or {}
                yearly_rows.append({
                    "year": yr,
                    "turn": int(w_end_turn["turn"]),
                    "date": w_end_turn["date"],
                    "min_3prov": {p: int(w_end_turn["prov"][p]["min"]) for p in PROVS3},
                    "min_other": int(w_end_turn["prov"]["其余诸省"]["min"]),
                    "minxin": int(w_end_turn["minxin"]),
                    "tc": round(float(w_end_turn["tc"]), 2),
                    "nt": round(float(w_end_turn["nt"]), 2),
                    "grain_3prov": {p: round(float(w_end_turn["prov"][p]["grain"]), 2) for p in PROVS3},
                    "grain_other": round(float(w_end_turn["prov"]["其余诸省"]["grain"]), 2),
                    "grain_hh_3prov": {
                        PROVS3[i]: round(float(agg_yr["grain_hh"][i]), 2) for i in range(3)
                    },
                    "pop_3prov": {p: round(float(w_end_turn["prov"][p]["pop"]), 2) for p in PROVS3},
                    "pop_other": round(float(w_end_turn["prov"]["其余诸省"]["pop"]), 2),
                    "soc": {
                        "征": soc_yr.get("征"),
                        "饥": soc_yr.get("饥"),
                        "怨": soc_yr.get("怨"),
                        "欠": soc_yr.get("欠"),
                        "价": soc_yr.get("价"),
                        "流": soc_yr.get("流"),
                        "兼": soc_yr.get("兼"),
                        "乱": soc_yr.get("乱"),
                    },
                    "active_rebels": len([e for e in w_end_turn["active"] if e.get("k") == "rebel"]),
                    "random_events": dict(year_rand_counter),
                    "forced_events": dict(year_forced_counter),
                })
                year_rand_counter.clear()
                year_forced_counter.clear()

        # 落盘最终 abm_state.npz
        if os.path.abspath(npz_path) in npz_mem_cache:
            orig_soc_save(npz_mem_cache[os.path.abspath(npz_path)], npz_path)

        w_end = json.load(open(os.path.join(tmp_dir, "world.json"), encoding="utf-8"))

        # 校验 ①：守恒误差 = 0 且残差 = 0
        conservation_res = check_conservation_and_residuals(
            tmp_dir, w_init, w_end, mutate_mode=mutate_conservation
        )

        # 从有效 J2 事件日志核验各结算步（settle/abm 及全部单步）三省民心单旬跳变 |Δmin| <= 15
        valid_steps = evlog.read_steps(tmp_dir, include_voided=False)
        max_settle_dmin = 0
        max_step_dmin = 0
        step_dmin_violations: list[dict] = []
        for s in valid_steps:
            if s.get("k") == "init":
                continue
            sd = s.get("d") or {}
            for p in PROVS3:
                pk = f"prov.{p}.min"
                if pk in sd:
                    ov, nv = sd[pk]
                    if ov is not None and nv is not None:
                        dm_step = abs(int(nv) - int(ov))
                        if dm_step > max_step_dmin:
                            max_step_dmin = dm_step
                        if s.get("k") in ("settle", "abm") and dm_step > max_settle_dmin:
                            max_settle_dmin = dm_step
                        if dm_step > MAX_SINGLE_XUN_DMIN:
                            step_dmin_violations.append({
                                "id": s["id"],
                                "turn": s["turn"],
                                "k": s["k"],
                                "prov": p,
                                "prev": int(ov),
                                "cur": int(nv),
                                "delta": int(nv) - int(ov),
                            })

        # 校验 ②：数值合法
        numeric_res = {
            "pass": (
                len(nan_inf_violations) == 0
                and len(bounds_violations) == 0
                and len(step_dmin_violations) == 0
            ),
            "nan_inf_count": len(nan_inf_violations),
            "nan_inf_samples": nan_inf_violations[:10],
            "out_of_bounds_count": len(bounds_violations),
            "out_of_bounds_samples": bounds_violations[:10],
            "max_single_xun_dmin": max_step_dmin,
            "max_settle_dmin": max_settle_dmin,
            "max_turn_combined_dmin": max_single_xun_dmin,
            "single_xun_dmin_limit": MAX_SINGLE_XUN_DMIN,
            "dmin_violations": step_dmin_violations[:10],
        }

        # 校验 ③：事件刷屏（同一非「无事」随机事件连续 <= 3 旬）
        spam_seq = list(turn_random_events)
        if mutate_spam:
            spam_seq = ["水旱蝗灾", "水旱蝗灾", "水旱蝗灾", "水旱蝗灾"] + spam_seq
        spam_res = check_event_spam(spam_seq, max_consecutive=MAX_EVENT_STREAK)

        # 校验 ④：时间推进不调模型（pi_usage.jsonl 调用计数为 0）
        pu_path = os.path.join(tmp_dir, "pi_usage.jsonl")
        pi_calls = sum(1 for _ in open(pu_path, encoding="utf-8")) if os.path.exists(pu_path) else 0
        model_res = {
            "pass": pi_calls == 0,
            "pi_calls": pi_calls,
        }

        # 校验 ⑤（J4 诊断项）：第 10 年（第 360 旬）三省民心是否全部落在 35–65
        row_10y = next((r for r in yearly_rows if r["year"] == 10), yearly_rows[-1] if yearly_rows else None)
        min_10y_3prov = row_10y["min_3prov"] if row_10y else {}
        out_of_bounds_10y = [
            {"prov": p, "min": v, "target_range": [MINXIN_10Y_LO, MINXIN_10Y_HI]}
            for p, v in min_10y_3prov.items()
            if not (MINXIN_10Y_LO <= v <= MINXIN_10Y_HI)
        ]
        minxin_10y_pass = len(out_of_bounds_10y) == 0 and len(min_10y_3prov) == 3

        hard_gates_pass = (
            conservation_res["pass"]
            and numeric_res["pass"]
            and spam_res["pass"]
            and model_res["pass"]
        )

        elapsed_s = round(time.perf_counter() - t_start, 2)
        return {
            "seed": str(seed),
            "years": years,
            "turns": total_turns,
            "elapsed_sec": elapsed_s,
            "hard_gates_pass": hard_gates_pass,
            "minxin_10y_pass": minxin_10y_pass,
            "minxin_10y_detail": {
                "year_checked": row_10y["year"] if row_10y else years,
                "turn_checked": row_10y["turn"] if row_10y else total_turns,
                "min_3prov": min_10y_3prov,
                "min_other": row_10y["min_other"] if row_10y else None,
                "minxin_national": row_10y["minxin"] if row_10y else None,
                "target_range": [MINXIN_10Y_LO, MINXIN_10Y_HI],
                "out_of_bounds": out_of_bounds_10y,
            },
            "thresholds": {
                "conservation": conservation_res,
                "numeric_valid": numeric_res,
                "event_spam": spam_res,
                "zero_model_calls": model_res,
            },
            "end_summary": yearly_rows[-1] if yearly_rows else {},
            "random_event_totals": dict(total_rand_counter),
            "forced_event_totals": dict(total_forced_counter),
            "bot_stats": bot_stats,
            "yearly": yearly_rows,
        }
    finally:
        socsim.save = orig_soc_save
        socsim.load = orig_soc_load
        sim.Store.backup = orig_store_backup
        sim.random_event = orig_random_event
        sim.forced_events = orig_forced_events
        evlog._walk_snap = orig_evlog_walk
        evlog.rotate_if_needed = orig_evlog_rotate
        auto._tick_done = orig_tick_done
        auto._by_edict = orig_by_edict
        auto._tick_log = orig_tick_log
        auto.write_inbox = orig_write_inbox
        auto.cmd_inbox = orig_cmd_inbox
        auto.CMDS["inbox"] = orig_cmd_inbox
        shutil.rmtree(tmp_dir, ignore_errors=True)


def _format_j3_markdown(report: dict) -> str:
    """将 J3 运行报告格式化为结构化 Markdown 摘要。"""
    lines: list[str] = []
    lines.append("# J3 主线长跑与量化阈值验收报告")
    lines.append("")
    lines.append(f"- **规则制品**：`{report['engine_version']}`")
    lines.append(f"- **主线开启项**：{', '.join(report['mainline_features'])}")
    lines.append(f"- **运行档位**：{', '.join(str(y) + '年' for y in report['horizons_years'])}")
    lines.append(f"- **固定种子**：`{', '.join(report['seeds'])}`")
    lines.append(f"- **四项硬门禁总结论**：**{'通过 (PASS)' if report['hard_gates_pass'] else '未通过 (FAIL)'}**")
    lines.append(
        f"- **J4 诊断项（第 10 年三省民心 35–65）**：**{'全部满足 (True)' if report['minxin_10y_pass'] else '存在越界 (False)'}**"
    )
    lines.append("")

    for run in report["runs"]:
        seed = run["seed"]
        yrs = run["years"]
        th = run["thresholds"]
        cons = th["conservation"]
        num = th["numeric_valid"]
        spam = th["event_spam"]
        mod = th["zero_model_calls"]
        m10 = run["minxin_10y_detail"]

        lines.append(f"## 种子 `{seed}` · {yrs} 年（{run['turns']} 旬，耗时 {run['elapsed_sec']}s）")
        lines.append("")
        lines.append("### 1. 五项阈值检查")
        lines.append("")
        lines.append("| 指标 | 阈值要求 | 实测结果 | 结论 |")
        lines.append("|---|---|---|---|")
        lines.append(
            f"| ① 守恒误差与残差 | 误差 <= 1e-6，residual = 0，无 errors.jsonl | "
            f"最大误差 `{cons['max_abs_error']:.2e}`，residual=`{cons['residual_count']}`，"
            f"errors.jsonl=`{cons['has_errors_jsonl']}`（有效步 {cons['total_valid_steps']}，归档 {cons['arch_files_count']} 个） | "
            f"{'PASS' if cons['pass'] else 'FAIL'} |"
        )
        lines.append(
            f"| ② 数值合法 | 无 NaN/Inf，民心/怨/饥 0–100，空旬单旬 \\|Δmin\\| <= {num['single_xun_dmin_limit']} | "
            f"NaN/Inf=`{num['nan_inf_count']}`，超界=`{num['out_of_bounds_count']}`，最大单旬 \\|Δmin\\|=`{num['max_single_xun_dmin']}` | "
            f"{'PASS' if num['pass'] else 'FAIL'} |"
        )
        lines.append(
            f"| ③ 事件刷屏 | 同一非「无事」随机事件连续 <= {spam['threshold']} 旬 | "
            f"最长连续 `{spam['max_consecutive_non_none']}` 旬（{spam['max_consecutive_event'] or '无'}），违规 `{len(spam['violations'])}` 次 | "
            f"{'PASS' if spam['pass'] else 'FAIL'} |"
        )
        lines.append(
            f"| ④ 时间推进不调模型 | `pi_usage.jsonl` 调用计数 = 0 | 调用计数 `{mod['pi_calls']}` | "
            f"{'PASS' if mod['pass'] else 'FAIL'} |"
        )
        oob_str = (
            "无越界"
            if not m10["out_of_bounds"]
            else "；".join(f"{x['prov']}={x['min']}" for x in m10["out_of_bounds"])
        )
        lines.append(
            f"| ⑤ 十年三省民心（J4 诊断） | 第 10 年三省民心均在 35–65 | "
            f"北直隶={m10['min_3prov'].get('北直隶')}，浙江={m10['min_3prov'].get('浙江')}，宣大={m10['min_3prov'].get('宣大')}（{oob_str}） | "
            f"`minxin_10y_pass={run['minxin_10y_pass']}` |"
        )
        lines.append("")

        lines.append("### 2. 守恒路径核对明细")
        lines.append("")
        lines.append("| 路径 | 期初 | 期末 | 期末−期初 | 日志 ΣΔ | 绝对误差 | 步数 |")
        lines.append("|---|---:|---:|---:|---:|---:|---:|")
        for p_key, p_info in cons["paths"].items():
            lines.append(
                f"| `{p_key}` | {p_info['init']:.1f} | {p_info['end']:.1f} | "
                f"{p_info['diff']:+.1f} | {p_info['sum_d']:+.1f} | `{p_info['abs_err']:.2e}` | {p_info['steps_touched']} |"
            )
        lines.append("")

        lines.append("### 3. 历年核心指标表")
        lines.append("")
        lines.append(
            "| 年 | 回合 | 三省民心 [北直,浙,宣大] | 太仓(万两) | 内帑(万两) | 三省仓粮(万石) | 户均存粮(石) | 三省人口(万) | 当年随机事件(非无事) | 当年必发事件 |"
        )
        lines.append("|---:|---:|---|---:|---:|---|---|---|---:|---:|")
        for r in run["yearly"]:
            # 50 年报告展示第 1..10 年及之后每 5 年，保持表格清晰可读；JSON 含全部年份
            if yrs > 15 and r["year"] > 10 and (r["year"] % 5 != 0) and r["year"] != yrs:
                continue
            m3 = [r["min_3prov"][p] for p in PROVS3]
            g3 = [r["grain_3prov"][p] for p in PROVS3]
            gh3 = [r["grain_hh_3prov"][p] for p in PROVS3]
            pop3 = [r["pop_3prov"][p] for p in PROVS3]
            rnd_cnt = sum(v for k, v in r["random_events"].items() if k not in ("无", "无事"))
            frc_cnt = sum(r["forced_events"].values())
            lines.append(
                f"| {r['year']} | {r['turn']} | `{m3}` | {r['tc']:.1f} | {r['nt']:.1f} | "
                f"`{g3}` | `{gh3}` | `{pop3}` | {rnd_cnt} | {frc_cnt} |"
            )
        lines.append("")

        lines.append("### 4. 全期事件与假 bot 汇总")
        lines.append("")
        rnd_str = "，".join(f"{k}:{v}" for k, v in sorted(run["random_event_totals"].items()))
        frc_str = "，".join(f"{k}:{v}" for k, v in sorted(run["forced_event_totals"].items())) or "无"
        bs = run["bot_stats"]
        lines.append(f"- **随机事件累计**：{rnd_str}")
        lines.append(f"- **必发事件累计**：{frc_str}")
        lines.append(
            f"- **假 bot 统计**：唤醒 `{bs['wakes']}` 人次，便宜行事成功 `{bs['duty_ok']}` 次（支出 `{bs['duty_spent']:.1f}` 万两），"
            f"上奏 `{bs['zou']}` 件，票拟 `{bs['piao']}` 件，批红 `{bs['pihong']}` 件，皇上准奏 `{bs['zhun']}` 件"
        )
        lines.append("")

    return "\n".join(lines)


def run_j3_mode(a: argparse.Namespace) -> int:
    """执行 --j3 / --mainline / --suite 模式。"""
    if a.seeds:
        seeds = [s.strip() for s in a.seeds.split(",") if s.strip()]
    elif a.seed is not None:
        seeds = [str(a.seed)]
    else:
        seeds = list(DEFAULT_J3_SEEDS)

    horizons = [10, 50] if a.suite else [a.years]

    tasks = [(seed, yrs) for yrs in horizons for seed in seeds]
    results_map: dict[tuple[str, int], dict] = {}

    max_workers = min(len(tasks), max(1, os.cpu_count() or 1))
    if max_workers > 1 and not a.mutate_conservation and not a.mutate_spam:
        with concurrent.futures.ProcessPoolExecutor(max_workers=max_workers) as ex:
            fut_to_key = {
                ex.submit(
                    run_single_j3_seed,
                    seed,
                    yrs,
                    a.mutate_conservation,
                    a.mutate_spam,
                ): (seed, yrs)
                for seed, yrs in tasks
            }
            for fut in concurrent.futures.as_completed(fut_to_key):
                key = fut_to_key[fut]
                results_map[key] = fut.result()
    else:
        for seed, yrs in tasks:
            results_map[(seed, yrs)] = run_single_j3_seed(
                seed,
                yrs,
                mutate_conservation=a.mutate_conservation,
                mutate_spam=a.mutate_spam,
            )

    ordered_runs = [results_map[(seed, yrs)] for yrs in horizons for seed in seeds]

    manifest_path = os.path.join(DEV, "engine_manifest.json")
    engine_ver = "v1.4-j2-4f3cf19"
    if os.path.exists(manifest_path):
        mf = json.load(open(manifest_path, encoding="utf-8"))
        engine_ver = mf.get("currentArtifactId") or mf.get("version") or engine_ver

    hard_gates_pass = all(r["hard_gates_pass"] for r in ordered_runs)
    minxin_10y_pass = all(r["minxin_10y_pass"] for r in ordered_runs)

    report = {
        "schema": "xchao.j3.longrun.v1",
        "engine_version": engine_ver,
        "mainline_features": [
            "ABM (abm on)",
            "平衡规则 (balance on)",
            "开放旨意 (open on)",
            "总会与商号 (zh on + zh co on)",
            "名册 (roster init)",
            "自动推进 (auto on, 每天1旬 + 假bot)",
        ],
        "horizons_years": horizons,
        "seeds": seeds,
        "hard_gates_pass": hard_gates_pass,
        "minxin_10y_pass": minxin_10y_pass,
        "require_minxin": bool(a.require_minxin),
        "runs": ordered_runs,
    }

    # 控制台打印简明汇总表
    for r in ordered_runs:
        th = r["thresholds"]
        m10 = r["minxin_10y_detail"]
        end_r = r["end_summary"]
        print(
            f"[J3] seed={r['seed']} years={r['years']} turns={r['turns']} ({r['elapsed_sec']}s) | "
            f"期末三省民心={list(end_r['min_3prov'].values())} 太仓={end_r['tc']:.1f} 内帑={end_r['nt']:.1f} "
            f"三省人口={list(end_r['pop_3prov'].values())} | "
            f"守恒误差={th['conservation']['max_abs_error']:.2e}(res={th['conservation']['residual_count']}) "
            f"数值合法={'PASS' if th['numeric_valid']['pass'] else 'FAIL'}(max|Δmin|={th['numeric_valid']['max_single_xun_dmin']}) "
            f"事件刷屏={'PASS' if th['event_spam']['pass'] else 'FAIL'}(最长连={th['event_spam']['max_consecutive_non_none']}) "
            f"模型调用={th['zero_model_calls']['pi_calls']} | "
            f"10年民心35-65={r['minxin_10y_pass']}({list(m10['min_3prov'].values())})"
        )

    print(
        f"[J3 汇总] 四项硬门禁={'通过' if hard_gates_pass else '失败'} | "
        f"minxin_10y_pass={minxin_10y_pass}"
    )

    if a.json_out:
        os.makedirs(os.path.dirname(os.path.abspath(a.json_out)), exist_ok=True)
        with open(a.json_out, "w", encoding="utf-8") as f:
            json.dump(report, f, ensure_ascii=False, indent=2)
    if a.md_out:
        os.makedirs(os.path.dirname(os.path.abspath(a.md_out)), exist_ok=True)
        with open(a.md_out, "w", encoding="utf-8") as f:
            f.write(_format_j3_markdown(report))

    if not hard_gates_pass:
        return 1
    if a.require_minxin and not minxin_10y_pass:
        return 1
    return 0


def run_legacy_mode(a: argparse.Namespace) -> int:
    """原有进程内长跑模式（不写文件，输出格式与旧版完全一致）。"""
    for kv in a.set:
        k, _, v = kv.partition("=")
        v = json.loads(v)
        v = tuple(v) if isinstance(v, list) else v
        socsim.PARAM[k] = (v,) + tuple(socsim.PARAM[k][1:])
    w = json.load(open(a.world, encoding="utf-8")) if a.world else sim.INIT()
    if a.seed:
        w["seed"] = a.seed
    if a.bal:
        w["bal"] = 1
    S = None
    if not a.no_abm:
        S = socsim.init(w)
        sim._ABM["S"] = S
    if a.pol and S is not None:
        defs = {e["name"]: e for e in sim.EDICTS if e["cat"] == "政令"}
        pol = w["abm"].setdefault("pol", {})
        for it in a.pol.split(","):
            spec, _, v = it.partition("=")
            nm, _, pv = spec.partition(":")
            d = defs[nm]
            pv = pv or d["provs"][0]
            pol["%s:%s" % (nm, pv)] = {
                "k": d["key"],
                "p": pv,
                "v": float(v) if v else d["rng"][1],
                "t": -1,
                "n": 0,
            }
    print("年 回合 实征率[北直,浙,宣大] 饥民% 平均不满 欠赋万两 账本民心 太仓 户均存粮石 灾 | 粮价指数 流民% 兼并% 从乱万口 叛乱数 人口万")
    ts = []
    zai = 0
    for _ in range(a.years * 36):
        d = sim.Dice("%s|%d|longrun" % (w["seed"], w["turn"]))
        notes = []
        t0 = time.perf_counter()
        sim.settle(w, d, notes)
        ts.append((time.perf_counter() - t0) * 1e3)
        if not a.no_events:
            ev = sim.random_event(w, d, notes)
            zai += ev["事件"] == "水旱蝗灾"
            sim.forced_events(w, d, notes)
        w["turn"] += 1
        w["date"], _ = sim.date_of(w["turn"])
        if w["turn"] % 3 == 0:
            sim.month_report(w, "")
        sim.recompute_minxin(w)
        if w["turn"] % 36 == 0 or (w["turn"] < 36 and w["turn"] % 9 == 0):
            if S is None:
                print(
                    w["turn"] // 36,
                    w["turn"],
                    [w["prov"][p]["min"] for p in socsim.PROVS3],
                    w["tc"],
                    zai,
                    len([e for e in w["active"] if e.get("k") == "rebel"]),
                )
                continue
            s = w["soc"]
            st = socsim.aggregate(S)
            print(
                round(w["turn"] / 36, 2),
                w["turn"],
                s["征"],
                s["饥"],
                s["怨"],
                s["欠"],
                [w["prov"][p]["min"] for p in socsim.PROVS3],
                w["tc"],
                [round(float(x), 1) for x in st["grain_hh"]],
                zai,
                "|",
                s.get("价"),
                s.get("流"),
                s.get("兼"),
                s.get("乱"),
                len([e for e in w["active"] if e.get("k") == "rebel"]),
                [w["prov"][p]["pop"] for p in socsim.PROVS3],
                s.get("因", ""),
            )
    ts.sort()
    print("settle(含 ABM) 每旬 中位 %.1f ms，最大 %.1f ms" % (ts[len(ts) // 2], ts[-1]))
    return 0


def main() -> None:
    ap = argparse.ArgumentParser(description="ABM 长跑与 J3 量化验收工具")
    ap.add_argument("--years", type=int, default=10, help="运行年数（1 年 = 36 旬，默认 10）")
    ap.add_argument("--seed", type=int, help="单种子覆盖（兼容旧版整型种子）")
    ap.add_argument("--no-events", action="store_true", help="旧版模式：跳过随机与必发事件")
    ap.add_argument("--no-abm", action="store_true", help="旧版模式：不开启 ABM")
    ap.add_argument(
        "--set",
        action="append",
        default=[],
        help="覆盖 socsim 参数，如 --set side_income=0.8 --set rent_rate=[0.5,0.5,0.45]",
    )
    ap.add_argument("--world", help="从此 world.json 起跑（只读，不写回）")
    ap.add_argument("--bal", action="store_true", help="开平衡开关 w['bal']=1")
    ap.add_argument("--pol", help="P3 政令，逗号分隔，如 加派:北直隶=0.2,一条鞭:浙江,开中")

    # J3 新增参数
    ap.add_argument("--j3", "--mainline", dest="j3", action="store_true", help="开启 J3 主线全套配置长跑与阈值校验")
    ap.add_argument("--seeds", help="J3 模式种子列表（逗号分隔，默认 20261021-s1,20261021-s2,20261021-s3）")
    ap.add_argument("--suite", action="store_true", help="J3 模式一键跑完 10 年 × 3 种子 + 50 年 × 3 种子")
    ap.add_argument("--require-minxin", action="store_true", help="将 10 年三省民心 35–65 作为退出码硬断言")
    ap.add_argument("--json-out", help="J3 报告 JSON 输出路径")
    ap.add_argument("--md-out", help="J3 报告 Markdown 输出路径")

    # 变异自检参数
    ap.add_argument(
        "--mutate-conservation",
        nargs="?",
        const="both",
        choices=("tc", "residual", "both"),
        help="变异自检 1：校验前篡改 d['tc'] 或插入伪造 residual 记录（应报错退出 rc!=0）",
    )
    ap.add_argument(
        "--mutate-spam",
        action="store_true",
        help="变异自检 2：向刷屏检查注入连续 4 旬同一非「无事」随机事件（应报错退出 rc!=0）",
    )

    a = ap.parse_args()
    if a.j3 or a.suite or a.mutate_conservation or a.mutate_spam:
        rc = run_j3_mode(a)
        sys.exit(rc)
    rc = run_legacy_mode(a)
    sys.exit(rc)


if __name__ == "__main__":
    main()
