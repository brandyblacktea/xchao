#!/usr/bin/env python3
"""宣大 h2 首次亏空太仓核账与 h1 同口径对照只读诊断驱动（隔离进程运行，不改动受保护规则文件）。

核心内容：
1. 复用 PR #248 的固定种子与锁定边患组合，完整复现 h2（20261129-h2 受控胜 d20=16）与 h1（20261129-h1 自然胜）各 360 旬；
2. 逐旬校验无观测探针 vs 带观测探针的太仓、四地区民心、全国民心及随机事件输入完全一致（零副作用）；
3. 结合真实 J2 步（step.d['tc']）与 sim.eff 原位拆账（税入、常备军饷、逐案剿抚费、实际出兵费用、赈灾与其余太仓项），
   在引擎实际 r1 舍入口径下逐旬严格闭合（期初 + 各项净额 == 期末）；
4. 精确定位 h2 首次跨零旬、跨零 J2 步与前因链、跨零前后余额及同旬欠饷步，并分列亏空前后与 h1 同口径收支对照。
"""
import argparse
import collections
import datetime
import json
import os
import shutil
import socket
import subprocess
import sys
import tempfile
import time

REPO_ROOT_DEFAULT = os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
if REPO_ROOT_DEFAULT not in sys.path:
    sys.path.insert(0, REPO_ROOT_DEFAULT)

from tools.golden.xuanda_local_rebellion_diag import (  # noqa: E402
    PROVS3,
    PROVS4,
    GateRejectionError,
    ModelCallBlockedError,
    _count_pi_usage_lines,
    _load_modules,
    _read_pi_usage_entries,
    _world_digest,
)


def _to_tenth(val: float) -> int:
    """将 0.1 万两精度浮点安全转换为整数（单位：0.1 万两），消除二进制浮点尾差。"""
    return int(round(float(val) * 10.0))


def _from_tenth(val: int) -> float:
    """将整数毫厘（0.1 万两）还原为 1 位小数浮点。"""
    return round(val / 10.0, 1)


def run_treasury_branch(
    engine_dir: str,
    seed: str,
    intervention_turn: int,
    target_eid: str,
    years: int = 10,
    force_d20: int | None = None,
    enable_observer: bool = True,
    max_turns: int | None = None,
    inject_tax_obs_bias: float = 0.0,
    inject_tax_obs_with_prov: bool = False,
    inject_no_obs_d100_delta: int = 0,
    inject_no_obs_drop_turn: int | None = None,
    inject_no_obs_turn: int = 127,
) -> dict:
    """运行单支 360 旬轨迹并采集太仓原位流水与 J2 步拆账，执行完整 G2–G5 与 J2 零残差门禁。"""
    sim, socsim, evlog, auto, al, play_mod = _load_modules(engine_dir)
    os.environ["XCHAO_EVLOG_STRICT"] = "1"
    os.environ["XCHAO_PI"] = "/bin/false"

    sim_here = os.path.abspath(sim.HERE)
    pi_here_before = _count_pi_usage_lines(sim_here)

    total_turns = max_turns if max_turns is not None else (years * 36)
    tmp_dir = tempfile.mkdtemp(prefix=f"xchao-tc-{seed}-")
    pi_tmp_before = _count_pi_usage_lines(tmp_dir)
    t0 = time.perf_counter()

    # 保存原始引用以便 finally 严格复原
    orig_sim_init = sim.INIT
    orig_eff = sim.eff
    orig_settle = sim.settle
    orig_rebel_tick = sim.rebel_tick
    orig_abm_step = sim.abm_step
    orig_abm_writeback = sim.abm_writeback
    orig_random_event = sim.random_event
    orig_forced_events = sim.forced_events
    orig_do_chubing = sim.do_chubing
    orig_do_zhenzai = sim.do_zhenzai
    orig_do_bokuan = sim.do_bokuan
    orig_do_chaan = sim.do_chaan
    orig_do_shangci = sim.do_shangci
    orig_close_events = sim.close_events
    orig_dice_d = sim.Dice.d
    orig_today = auto.today
    orig_soc_save = socsim.save
    orig_soc_load = socsim.load
    orig_store_backup = sim.Store.backup
    orig_evlog_walk = evlog._walk_snap
    orig_evlog_rotate = evlog.rotate_if_needed
    orig_tick_done = auto._tick_done
    orig_by_edict = auto._by_edict
    orig_tick_log = auto._tick_log
    orig_write_inbox = auto.write_inbox
    orig_cmd_inbox = auto.cmd_inbox
    orig_run_duties = auto.run_duties
    orig_handlers = dict(sim.HANDLERS)
    orig_play_call_model = play_mod.call_model
    orig_play_pi = play_mod.PI
    orig_sock_connect = socket.socket.connect
    orig_create_conn = socket.create_connection
    orig_subproc_popen = subprocess.Popen
    orig_subproc_run = subprocess.run

    npz_mem_cache: dict[str, dict] = {}
    inbox_seen_cache: dict[str, set[str]] = {}
    inbox_unread_cache: dict[str, list[dict]] = {}

    g5_ctx = {
        "python_model_call_attempts": 0,
        "model_call_traces": [],
        "network_block_attempts": 0,
        "subprocess_block_attempts": 0,
    }

    combo_ctx = {
        "in_rukou": False,
        "in_raid_expire": False,
        "slot_dice": None,
        "slot_today": None,
        "in_target_chubing": False,
        "force_d20": None,
    }

    obs_ctx = {
        "phase_stack": [],
        "cur_turn_idx": 0,
        "in_duty": False,
        "cur_rebel": None,
        "cur_action": None,
        "cur_random_event": None,
        "cur_close_case": None,
        "last_ab": None,
        "settle_inc_mil_recorded": False,
        "cur_turn_txs": [],
    }

    turn_summaries: list[dict] = []
    turn_random_events: list[str] = []
    turn_random_detail: list[dict] = []
    turn_tc_records: list[dict] = []
    all_tc_txs: list[dict] = []
    arrears_turns: list[dict] = []
    cases_meta: dict[str, dict] = {}
    chubing_stats = collections.defaultdict(lambda: {"count": 0, "cost_x10": 0})
    intervention_record: dict = {}
    first_deficit_turn: int | None = None
    arrears_count = 0
    rukou_count = 0
    raid_expire_count = 0
    raid_upgrade_settled_count = 0
    nan_inf_violations: list[str] = []
    bounds_violations: list[str] = []

    def _is_allowed_trial_cmd(cmd) -> bool:
        return (
            isinstance(cmd, (list, tuple))
            and len(cmd) >= 4
            and os.path.abspath(str(cmd[0])) == os.path.abspath(sys.executable)
            and os.path.abspath(str(cmd[1])) == os.path.join(sim_here, "sim.py")
            and "play" not in cmd
            and "--world" in cmd
        )

    def _guarded_call_model(*cm_args, **cm_kwargs):
        label = cm_kwargs.get("label") if "label" in cm_kwargs else (cm_args[3] if len(cm_args) > 3 else "?")
        g5_ctx["python_model_call_attempts"] += 1
        g5_ctx["model_call_traces"].append(f"play.call_model(label={label!r})")
        raise ModelCallBlockedError(f"G5 禁止调用 play.call_model(label={label!r})")

    def _blocked_sock_connect(sock_self, *s_args, **s_kwargs):
        g5_ctx["network_block_attempts"] += 1
        raise ModelCallBlockedError(f"G5 禁止 socket.connect: {s_args!r}")

    def _blocked_create_conn(*s_args, **s_kwargs):
        g5_ctx["network_block_attempts"] += 1
        raise ModelCallBlockedError(f"G5 禁止 socket.create_connection: {s_args!r}")

    def _blocked_subproc_run(*p_args, **p_kwargs):
        cmd = p_args[0] if p_args else p_kwargs.get("args")
        if _is_allowed_trial_cmd(cmd):
            return orig_subproc_run(*p_args, **p_kwargs)
        g5_ctx["subprocess_block_attempts"] += 1
        raise ModelCallBlockedError(f"G5 禁止外部子进程 run: {p_args[:1]!r}")

    class _GuardedPopen(orig_subproc_popen):
        def __init__(self, *p_args, **p_kwargs):
            cmd = p_args[0] if p_args else p_kwargs.get("args")
            if _is_allowed_trial_cmd(cmd):
                super().__init__(*p_args, **p_kwargs)
                return
            g5_ctx["subprocess_block_attempts"] += 1
            raise ModelCallBlockedError(f"G5 禁止外部子进程 Popen: {p_args[:1]!r}")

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
                inbox_unread_cache.setdefault(p, []).append(dict(r, 身份=role_tag))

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
            print("● %s［%d级·%s·%s］%s%s" % (o["id"], o.get("lvl", 0), auto.LVL_CN.get(o.get("lvl", 0), ""), o.get("身份", "主办"), o.get("text", ""), co_str))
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
                        _fast_walk_snap(item, f"{prefix}.{item[kf]}", out, lists_out=lists_out, skip_root_meta=skip_root_meta)
            else:
                if lists_out is not None:
                    if not obj:
                        lists_out[prefix] = []
                    elif all(isinstance(x, (int, float, str, bool)) or x is None for x in obj):
                        lists_out[prefix] = list(obj)
                    else:
                        lists_out[prefix] = json.loads(json.dumps(obj))
                for idx, item in enumerate(obj):
                    _fast_walk_snap(item, f"{prefix}.{idx}", out, lists_out=lists_out, skip_root_meta=skip_root_meta)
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

    def _snapshot_inc_mil(w, ab):
        """按 sim.py:639-652 原位复算未舍入税入（按省）与常备军饷，只读不写。"""
        if w.get("bal"):
            cf = lambda n: ab["coef"][n] if ab is not None and n in ab["coef"] else (0.45 + w["prov"][n]["min"] / 100.0)
        elif ab is None:
            cf = lambda n: 0.7 + w["prov"][n]["min"] / 200.0
        else:
            cf = lambda n: ab["coef"][n] if n in ab["coef"] else (0.7 + w["prov"][n]["min"] / 200.0)
        inc_by_prov = {}
        inc_total = 0.0
        for n, p in w["prov"].items():
            tax_mult = 0.9 if (n == "浙江" and w["flags"].get("wo")) else 1.0
            val = p["tax"] * tax_mult * cf(n) / 36.0
            inc_by_prov[n] = val
            inc_total += val
        if inject_tax_obs_bias and obs_ctx["cur_turn_idx"] == 0:
            # 负例注入：只改探针观测税入，引擎流水与账面净额保持原样
            if inject_tax_obs_with_prov and "其余诸省" in inc_by_prov:
                inc_by_prov["其余诸省"] += float(inject_tax_obs_bias)
            inc_total += float(inject_tax_obs_bias)
        ar = w["army"]
        troops = ar["jingying"] + ar["xuanda"] + ar["jizhen"] + ar["newarmy"]
        mil = troops * 10.0 / 36.0
        return {
            "raw_inc": inc_total,
            "raw_mil": mil,
            "inc_by_prov": inc_by_prov,
            "wo_active": bool(w["flags"].get("wo")),
            "troops": {k: float(ar[k]) for k in ("jingying", "xuanda", "jizhen", "newarmy")},
        }

    def hooked_eff(w, k, v, notes=None):
        adj_v = v
        if w.get("bal") and w.get("abm"):
            if combo_ctx["in_rukou"] and k == "beilu" and v == -10:
                adj_v = -35
            elif combo_ctx["in_raid_expire"] and k == "min:宣大" and v == -5:
                adj_v = -1

        if not enable_observer or k != "tc":
            return orig_eff(w, k, adj_v, notes)

        tc_before = float(w["tc"])
        top_phase = obs_ctx["phase_stack"][-1] if obs_ctx["phase_stack"] else "unknown"

        # 若为 settle 步首次写 tc（即 sim.py:652 eff(w, "tc", r1(inc - mil))），原位快照未舍入税入与军饷
        inc_mil_info = None
        if top_phase == "settle" and not obs_ctx["settle_inc_mil_recorded"]:
            inc_mil_info = _snapshot_inc_mil(w, obs_ctx["last_ab"])
            obs_ctx["settle_inc_mil_recorded"] = True

        res = orig_eff(w, k, adj_v, notes)
        tc_after = float(w["tc"])
        dtc_x10 = _to_tenth(tc_after) - _to_tenth(tc_before)

        if top_phase == "settle" and inc_mil_info is not None:
            cat = "settle_inc_mil"
            detail = {
                "raw_inc_exact": float(inc_mil_info["raw_inc"]),
                "raw_mil_exact": float(inc_mil_info["raw_mil"]),
                "inc_by_prov_exact": {p: float(x) for p, x in inc_mil_info["inc_by_prov"].items()},
                "raw_inc": round(inc_mil_info["raw_inc"], 6),
                "raw_mil": round(inc_mil_info["raw_mil"], 6),
                "inc_r1": sim.r1(inc_mil_info["raw_inc"]),
                "mil_r1": sim.r1(inc_mil_info["raw_mil"]),
                "obs_r1_inc_minus_mil": sim.r1(inc_mil_info["raw_inc"] - inc_mil_info["raw_mil"]),
                "engine_r1_net": float(adj_v),
                "inc_by_prov": {p: round(x, 6) for p, x in inc_mil_info["inc_by_prov"].items()},
                "troops": inc_mil_info["troops"],
                "wo_active": inc_mil_info["wo_active"],
            }
        elif top_phase == "rebel_tick":
            cat = "rebel_sup"
            rb = obs_ctx["cur_rebel"] or {}
            detail = {"eid": rb.get("id"), "t": rb.get("t"), "rank": rb.get("rank"), "s": rb.get("s"), "ko": rb.get("ko")}
        elif top_phase == "do_chubing":
            cat = "chubing"
            act = obs_ctx["cur_action"] or {}
            tgt = act.get("target") or "北虏"
            chubing_stats[tgt]["count"] += 1
            chubing_stats[tgt]["cost_x10"] += (-dtc_x10)
            detail = {"via": "duty" if obs_ctx["in_duty"] else "edict", "target": tgt, "actor": act.get("actor")}
        elif top_phase == "do_zhenzai":
            cat = "zhenzai"
            act = obs_ctx["cur_action"] or {}
            detail = {"via": "duty" if obs_ctx["in_duty"] else "edict", "target": act.get("target"), "actor": act.get("actor")}
        elif top_phase == "do_bokuan":
            cat = "bokuan"
            act = obs_ctx["cur_action"] or {}
            detail = {"via": "duty" if obs_ctx["in_duty"] else "edict", "target": act.get("target"), "actor": act.get("actor")}
        elif top_phase == "do_chaan":
            cat = "chaan"
            act = obs_ctx["cur_action"] or {}
            detail = {"via": "duty" if obs_ctx["in_duty"] else "edict", "target": act.get("target"), "actor": act.get("actor")}
        elif top_phase == "random_event":
            ev_nm = obs_ctx["cur_random_event"] or "unknown"
            if dtc_x10 < 0:
                cat = "random_loss"
            elif dtc_x10 > 0:
                cat = "random_gain"
            else:
                cat = "random_zero"
            detail = {"event": ev_nm}
        elif top_phase == "close_events":
            cat = "close_loot"
            detail = dict(obs_ctx["cur_close_case"] or {})
        elif top_phase == "abm_writeback":
            cat = "abm_dtc"
            detail = {}
        else:
            cat = "other"
            detail = {"phase": top_phase, "arg_v": adj_v}

        tx = {
            "seq": len(all_tc_txs),
            "turn": int(w["turn"]),
            "loop_k": obs_ctx["cur_turn_idx"],
            "cat": cat,
            "phase": top_phase,
            "tc_before": tc_before,
            "tc_after": tc_after,
            "tc_before_x10": _to_tenth(tc_before),
            "tc_after_x10": _to_tenth(tc_after),
            "dtc_x10": dtc_x10,
            "dtc": _from_tenth(dtc_x10),
            "detail": detail,
        }
        obs_ctx["cur_turn_txs"].append(tx)
        all_tc_txs.append(tx)
        return res

    def hooked_abm_step(w, notes):
        ab = orig_abm_step(w, notes)
        if enable_observer:
            obs_ctx["last_ab"] = ab
        return ab

    def hooked_abm_writeback(w, ab, notes):
        if enable_observer:
            obs_ctx["phase_stack"].append("abm_writeback")
        try:
            return orig_abm_writeback(w, ab, notes)
        finally:
            if enable_observer:
                obs_ctx["phase_stack"].pop()

    def hooked_close_events(w, notes):
        if enable_observer:
            obs_ctx["phase_stack"].append("close_events")
            for e in w["active"]:
                if e.get("k") == "case" and e.get("p", 0) >= 100 and e.get("loot"):
                    obs_ctx["cur_close_case"] = {"eid": e["id"], "t": e["t"], "loot": e["loot"]}
        try:
            return orig_close_events(w, notes)
        finally:
            if enable_observer:
                obs_ctx["cur_close_case"] = None
                obs_ctx["phase_stack"].pop()

    def hooked_rebel_tick(w, e, ab, notes, rank):
        t_cur = int(w["turn"])
        if enable_observer:
            obs_ctx["phase_stack"].append("rebel_tick")
            obs_ctx["cur_rebel"] = {"id": e["id"], "t": e["t"], "rank": rank, "s": int(e["s"]), "ko": int(e.get("ko", 0))}
            if e["id"] not in cases_meta:
                cases_meta[e["id"]] = {
                    "id": e["id"], "t": e["t"], "src": e.get("src"),
                    "first_tick_turn": t_cur, "last_tick_turn": t_cur,
                    "tc_cost_x10": 0, "ko_ticks_charged": 0, "max_s": int(e["s"]),
                }
            meta = cases_meta[e["id"]]
            meta["last_tick_turn"] = t_cur
            meta["max_s"] = max(meta["max_s"], int(e["s"]))
            tc_b = float(w["tc"])
        try:
            res = orig_rebel_tick(w, e, ab, notes, rank)
        finally:
            if enable_observer:
                tc_a = float(w["tc"])
                cost_x10 = _to_tenth(tc_b) - _to_tenth(tc_a)
                if cost_x10 > 0:
                    meta = cases_meta[e["id"]]
                    meta["tc_cost_x10"] += cost_x10
                    meta["ko_ticks_charged"] += 1
                obs_ctx["cur_rebel"] = None
                obs_ctx["phase_stack"].pop()
        return res

    def hooked_settle(w, dice, notes):
        nonlocal raid_expire_count
        fl = w["flags"]
        raid_before = fl.get("raid")
        if raid_before == 1 and w.get("bal") and w.get("abm"):
            combo_ctx["in_raid_expire"] = True
        if enable_observer:
            obs_ctx["phase_stack"].append("settle")
            obs_ctx["settle_inc_mil_recorded"] = False
        try:
            res = orig_settle(w, dice, notes)
        finally:
            combo_ctx["in_raid_expire"] = False
            if enable_observer:
                obs_ctx["phase_stack"].pop()
        if raid_before == 1 and w.get("bal") and w.get("abm"):
            for i, n in enumerate(notes):
                if n == "北虏扰边未应，宣大民心 −5":
                    notes[i] = "北虏扰边未应，宣大民心 −1"
                    raid_expire_count += 1
        return res

    def hooked_run_duties(sim_mod, w, notes, seedbase):
        if enable_observer:
            obs_ctx["in_duty"] = True
        try:
            return orig_run_duties(sim_mod, w, notes, seedbase)
        finally:
            if enable_observer:
                obs_ctx["in_duty"] = False

    def hooked_do_chubing(w, a, dice, notes):
        if combo_ctx["force_d20"] is not None and getattr(a, "target", None) == target_eid:
            combo_ctx["in_target_chubing"] = True
        if enable_observer:
            obs_ctx["phase_stack"].append("do_chubing")
            obs_ctx["cur_action"] = {"type": "出兵", "target": getattr(a, "target", None), "actor": getattr(a, "actor", None)}
        try:
            return orig_do_chubing(w, a, dice, notes)
        finally:
            combo_ctx["in_target_chubing"] = False
            if enable_observer:
                obs_ctx["cur_action"] = None
                obs_ctx["phase_stack"].pop()

    def hooked_do_zhenzai(w, a, dice, notes):
        if enable_observer:
            obs_ctx["phase_stack"].append("do_zhenzai")
            obs_ctx["cur_action"] = {"type": "赈灾", "target": getattr(a, "target", None), "actor": getattr(a, "actor", None)}
        try:
            return orig_do_zhenzai(w, a, dice, notes)
        finally:
            if enable_observer:
                obs_ctx["cur_action"] = None
                obs_ctx["phase_stack"].pop()

    def hooked_do_bokuan(w, a, dice, notes):
        if enable_observer:
            obs_ctx["phase_stack"].append("do_bokuan")
            obs_ctx["cur_action"] = {"type": "拨款", "target": getattr(a, "target", None), "actor": getattr(a, "actor", None)}
        try:
            return orig_do_bokuan(w, a, dice, notes)
        finally:
            if enable_observer:
                obs_ctx["cur_action"] = None
                obs_ctx["phase_stack"].pop()

    def hooked_do_chaan(w, a, dice, notes):
        if enable_observer:
            obs_ctx["phase_stack"].append("do_chaan")
            obs_ctx["cur_action"] = {"type": "查案", "target": getattr(a, "target", None), "actor": getattr(a, "actor", None)}
        try:
            return orig_do_chaan(w, a, dice, notes)
        finally:
            if enable_observer:
                obs_ctx["cur_action"] = None
                obs_ctx["phase_stack"].pop()

    def hooked_do_shangci(w, a, dice, notes):
        if enable_observer:
            obs_ctx["phase_stack"].append("do_shangci")
            obs_ctx["cur_action"] = {"type": "赏赐", "target": getattr(a, "target", None), "actor": getattr(a, "actor", None)}
        try:
            return orig_do_shangci(w, a, dice, notes)
        finally:
            if enable_observer:
                obs_ctx["cur_action"] = None
                obs_ctx["phase_stack"].pop()

    def hooked_random_event(w, dice, notes):
        use_dice = combo_ctx["slot_dice"] if combo_ctx["slot_dice"] is not None else dice
        pre_beilu = int(w["beilu"])
        before_len = len(getattr(use_dice, "log", []))
        if enable_observer:
            obs_ctx["phase_stack"].append("random_event")
            obs_ctx["cur_random_event"] = None
        try:
            out = orig_random_event(w, use_dice, notes)
        finally:
            if enable_observer:
                obs_ctx["cur_random_event"] = None
                obs_ctx["phase_stack"].pop()
        after_log = list(getattr(use_dice, "log", []))[before_len:]
        if w.get("bal") and w.get("abm") and out.get("事件") == "北虏扰边":
            if pre_beilu < 80 and w["beilu"] >= 80 and w["flags"].get("raid") == 2:
                use_dice._raid_upgraded = (id(w), w["turn"])
        if use_dice is not dice:
            dice.log.extend(use_dice.log)
            use_dice.log.clear()
        turn_random_events.append(out.get("事件", "无事"))
        ev_nm = out.get("事件")
        if enable_observer:
            # 将本旬随机事件写回关联事件名（因 eff 在 random_event 内部运行，此时补写 detail.event）
            for tx in obs_ctx["cur_turn_txs"]:
                if tx["phase"] == "random_event" and tx["detail"].get("event") == "unknown":
                    tx["detail"]["event"] = ev_nm

        # 探针开启与关闭两端均完整记录槽次、旬号、实际 d100 与事件标签
        rec_k = int(obs_ctx["cur_turn_idx"])
        rec_d100 = out.get("d100")
        if not enable_observer and inject_no_obs_drop_turn is not None and rec_k == inject_no_obs_drop_turn:
            return out
        if not enable_observer and inject_no_obs_d100_delta and rec_k == inject_no_obs_turn and isinstance(rec_d100, int):
            rec_d100 = ((rec_d100 - 1 + inject_no_obs_d100_delta) % 100) + 1
        turn_random_detail.append({
            "slot": combo_ctx["slot_today"],
            "loop_k": rec_k,
            "turn": int(w["turn"]),
            "d100": rec_d100,
            "event": ev_nm,
            "prov": out.get("省"),
            "beike": out.get("被劾"),
            "rand_dice": after_log,
        })
        return out

    def hooked_forced_events(w, dice, notes):
        nonlocal rukou_count, arrears_count, raid_upgrade_settled_count, first_deficit_turn
        t_cur = int(w["turn"])
        upg = getattr(dice, "_raid_upgraded", None)
        if combo_ctx["slot_dice"] is not None:
            upg = upg or getattr(combo_ctx["slot_dice"], "_raid_upgraded", None)
        will_rukou = w["beilu"] >= 80
        if will_rukou:
            combo_ctx["in_rukou"] = True
        before_log_len = len(getattr(dice, "log", []))
        if enable_observer:
            obs_ctx["phase_stack"].append("forced_events")
        try:
            out = orig_forced_events(w, dice, notes)
        finally:
            combo_ctx["in_rukou"] = False
            if enable_observer:
                obs_ctx["phase_stack"].pop()
        after_log = list(getattr(dice, "log", []))[before_log_len:]
        if will_rukou and w.get("bal") and w.get("abm"):
            rukou_count += 1
            if upg == (id(w), w["turn"]) and w["flags"].get("raid") == 2:
                w["flags"].pop("raid", None)
                raid_upgrade_settled_count += 1
            if hasattr(dice, "_raid_upgraded"):
                dice._raid_upgraded = None
            if combo_ctx["slot_dice"] is not None and hasattr(combo_ctx["slot_dice"], "_raid_upgraded"):
                combo_ctx["slot_dice"]._raid_upgraded = None
        for m in out:
            if m.startswith("太仓亏空拖欠军饷"):
                arrears_count += 1
                if first_deficit_turn is None:
                    first_deficit_turn = t_cur
                if enable_observer:
                    arrears_turns.append({
                        "turn": t_cur,
                        "tc_at_trigger": float(w["tc"]),
                        "msg": m,
                        "mutiny": "边军哗变" in m,
                        "dice": after_log,
                    })
        return out

    def hooked_dice_d(self, n, why):
        if combo_ctx["in_target_chubing"] and combo_ctx["force_d20"] is not None and n == 20 and why == "主判":
            v = combo_ctx["force_d20"]
            combo_ctx["force_d20"] = None
            self.log.append("%s:d%d=%d" % (why, n, v))
            return v
        return orig_dice_d(self, n, why)

    try:
        seed_val: int | str = int(seed) if str(seed).isdigit() else str(seed)

        def _seeded_init():
            w0 = orig_sim_init()
            w0["seed"] = seed_val
            return w0

        sim.INIT = _seeded_init
        rc, out, err = al._run_inproc_cli(tmp_dir, "init")
        sim.INIT = orig_sim_init
        if rc != 0:
            raise RuntimeError(f"init 失败: rc={rc} {out} {err}")

        w_init = json.load(open(os.path.join(tmp_dir, "world.json"), encoding="utf-8"))

        # 安装隔离钩子与 G5 进程内阻断
        socsim.save = _cached_soc_save
        socsim.load = _cached_soc_load
        sim.Store.backup = lambda self: None
        evlog._walk_snap = _fast_walk_snap
        evlog.rotate_if_needed = _fast_rotate
        auto._tick_done = lambda st, slot: None
        auto._by_edict = lambda st, w, C: (None, 0)
        auto._tick_log = _fast_tick_log
        auto.write_inbox = _fast_write_inbox
        auto.cmd_inbox = _fast_cmd_inbox
        auto.CMDS["inbox"] = _fast_cmd_inbox
        auto.today = lambda: combo_ctx["slot_today"] if combo_ctx["slot_today"] else orig_today()
        auto.run_duties = hooked_run_duties

        sim.eff = hooked_eff
        sim.settle = hooked_settle
        sim.rebel_tick = hooked_rebel_tick
        sim.abm_step = hooked_abm_step
        sim.abm_writeback = hooked_abm_writeback
        sim.close_events = hooked_close_events
        sim.random_event = hooked_random_event
        sim.forced_events = hooked_forced_events
        sim.do_chubing = hooked_do_chubing
        sim.do_zhenzai = hooked_do_zhenzai
        sim.do_bokuan = hooked_do_bokuan
        sim.do_chaan = hooked_do_chaan
        sim.do_shangci = hooked_do_shangci
        sim.HANDLERS["出兵"] = hooked_do_chubing
        sim.HANDLERS["赈灾"] = hooked_do_zhenzai
        sim.HANDLERS["拨款"] = hooked_do_bokuan
        sim.HANDLERS["查案"] = hooked_do_chaan
        sim.HANDLERS["赏赐"] = hooked_do_shangci
        sim.Dice.d = hooked_dice_d

        play_mod.PI = "/bin/false"
        play_mod.call_model = _guarded_call_model
        socket.socket.connect = _blocked_sock_connect
        socket.create_connection = _blocked_create_conn
        subprocess.Popen = _GuardedPopen
        subprocess.run = _blocked_subproc_run

        for init_cmd in (("abm", "on"), ("auto", "on", "--by", "验收")):
            rc, out, err = al._run_inproc_cli(tmp_dir, *init_cmd)
            if rc != 0:
                raise RuntimeError(f"配置命令失败 {init_cmd}: rc={rc} {out} {err}")

        npz_path = os.path.join(tmp_dir, "abm_state.npz")
        if os.path.abspath(npz_path) in npz_mem_cache:
            orig_soc_save(npz_mem_cache[os.path.abspath(npz_path)], npz_path)

        d0 = datetime.date(2026, 11, 1)
        bot_pihong = 0
        for k in range(total_turns):
            slot = (d0 + datetime.timedelta(days=k)).isoformat()
            combo_ctx["slot_today"] = slot
            w_start = json.load(open(os.path.join(tmp_dir, "world.json"), encoding="utf-8"))
            tc_start_x10 = _to_tenth(w_start["tc"])
            obs_ctx["cur_turn_idx"] = k
            if enable_observer:
                obs_ctx["cur_turn_txs"] = []

            if k == intervention_turn:
                if os.path.abspath(npz_path) in npz_mem_cache:
                    orig_soc_save(npz_mem_cache[os.path.abspath(npz_path)], npz_path)
                plan = f"act --type 出兵 --target {target_eid} --troops 2 --amount 4 --src 太仓 --actor 秦惊鸿"
                rc_z, zout, zerr = al._run_inproc_cli(tmp_dir, "zou", "--who", "秦惊鸿", "--text", f"请平{target_eid}", "--plan", plan)
                if rc_z != 0:
                    raise RuntimeError(f"上奏失败: rc={rc_z} {zout} {zerr}")
                zeid = json.loads(zout)["上奏"]
                for cmd_args in (
                    ("piao", zeid, "--who", "沈清漪", "--text", "拟准"),
                    ("pihong", zeid, "--who", "魏芷凝", "--text", "照拟"),
                ):
                    rc_s, sout, serr = al._run_inproc_cli(tmp_dir, *cmd_args)
                    if rc_s != 0:
                        raise RuntimeError(f"步骤失败 {cmd_args}: rc={rc_s} {sout} {serr}")
                slot_seed = "%s|%d|tick|%s|0" % (w_start["seed"], w_start["turn"], slot)
                combo_ctx["slot_dice"] = sim.Dice(slot_seed)
                combo_ctx["force_d20"] = force_d20
                rc_c, cout, cerr = al._run_inproc_cli(tmp_dir, "zou", "--confirm", zeid)
                combo_ctx["slot_dice"] = None
                combo_ctx["force_d20"] = None
                if rc_c != 0:
                    raise RuntimeError(f"准奏失败: rc={rc_c} {cout} {cerr}")
                cobj = json.loads(cout)
                intervention_record = {
                    "turn": k,
                    "zou_id": zeid,
                    "target_eid": target_eid,
                    "pre_tc": float(w_start["tc"]),
                    "d20": cobj["判定"]["d20"],
                    "result": cobj["判定"]["结果"],
                    "dc": cobj["判定"]["DC"],
                }

            rc_t, out_t, err_t = al._run_inproc_cli(tmp_dir, "tick", "--slot", slot)
            if rc_t != 0:
                raise RuntimeError(f"tick 失败 k={k}: rc={rc_t} {out_t} {err_t}")

            w_after_tick = json.load(open(os.path.join(tmp_dir, "world.json"), encoding="utf-8"))
            turn_now = int(w_after_tick["turn"])
            al._check_finite_recursive(w_after_tick, f"turn{turn_now}.world", nan_inf_violations)
            for p in PROVS4:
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

            # 假 bot 应对
            last_line = out_t.strip().splitlines()[-1] if out_t.strip() else ""
            wake = [x for x in last_line.replace("唤醒谁:", "").strip().split("、") if x and x != "无"]
            for p_who in wake:
                _, ib, _ = al._run_inproc_cli(tmp_dir, "inbox", "--who", p_who, "--new")
                for line in ib.splitlines():
                    if not line.startswith("●"):
                        continue
                    rid = line.split("［")[0][2:].strip()
                    txt = line
                    parts = rid.split("·")
                    if "灾" in rid and "未赈" not in rid:
                        pv = next((x for x in PROVS4 if x in txt), "北直隶")
                        al._run_inproc_cli(tmp_dir, "duty", "--who", p_who, "--type", "赈灾", "--target", pv, "--amount", "5")
                    elif len(parts) > 1 and parts[1] in ("虏", "入寇", "倭"):
                        tgt = "倭寇" if "倭" in rid else "北虏"
                        amt = "2" if "倭" in rid else "6"
                        al._run_inproc_cli(tmp_dir, "duty", "--who", p_who, "--type", "出兵", "--target", tgt, "--amount", amt)
                    elif "3级" in txt:
                        al._run_inproc_cli(tmp_dir, "zou", "--who", p_who, "--text", f"臣{p_who}谨奏：{rid}")
                    else:
                        al._run_inproc_cli(tmp_dir, "reply", rid, "--who", p_who, "--do", "领办", "--text", "臣领办")
                if p_who in ("沈清漪", "谢昭宁"):
                    w_tmp = json.load(open(os.path.join(tmp_dir, "world.json"), encoding="utf-8"))
                    for e in [e for e in w_tmp["active"] if e.get("src") == "zou" and e.get("stage") == "待票拟"]:
                        al._run_inproc_cli(tmp_dir, "piao", e["id"], "--who", p_who, "--text", "拟准")

            w_tmp = json.load(open(os.path.join(tmp_dir, "world.json"), encoding="utf-8"))
            for e in [e for e in w_tmp["active"] if e.get("src") == "zou" and e.get("stage") == "待批红"]:
                ph_txt = "留中" if (bot_pihong % 3 == 2) else "照拟"
                al._run_inproc_cli(tmp_dir, "pihong", e["id"], "--who", "魏芷凝", "--text", ph_txt)
                bot_pihong += 1

            if k % 3 == 2:
                w_tmp = json.load(open(os.path.join(tmp_dir, "world.json"), encoding="utf-8"))
                for e in [e for e in w_tmp["active"] if e.get("src") == "zou" and e.get("stage") == "待圣裁"]:
                    al._run_inproc_cli(tmp_dir, "play", f"准 {e['id']}")

            w_end_t = json.load(open(os.path.join(tmp_dir, "world.json"), encoding="utf-8"))
            tc_end_x10 = _to_tenth(w_end_t["tc"])

            turn_summaries.append({
                "turn": k,
                "post_turn": int(w_end_t["turn"]),
                "tc": float(w_end_t["tc"]),
                "min_4": {p: int(w_end_t["prov"][p]["min"]) for p in PROVS4},
                "minxin": int(w_end_t["minxin"]),
                "beilu": int(w_end_t["beilu"]),
            })

            if enable_observer:
                txs = obs_ctx["cur_turn_txs"]
                sum_dtc_x10 = sum(x["dtc_x10"] for x in txs)
                if tc_start_x10 + sum_dtc_x10 != tc_end_x10:
                    raise GateRejectionError(
                        f"第 {k} 旬太仓未闭合: start={_from_tenth(tc_start_x10)} + sum={_from_tenth(sum_dtc_x10)} != end={_from_tenth(tc_end_x10)}",
                        {"turn": k, "reason": "tc_balance_closure_mismatch"},
                    )

                settle_txs = [x for x in txs if x["cat"] == "settle_inc_mil"]
                if len(settle_txs) != 1:
                    raise GateRejectionError(
                        f"第 {k} 旬 settle_inc_mil 预期 1 条，实得 {len(settle_txs)}",
                        {"turn": k, "reason": "settle_inc_mil_count_mismatch"},
                    )
                st_info = settle_txs[0]["detail"]
                raw_inc_exact = st_info.pop("raw_inc_exact")
                raw_mil_exact = st_info.pop("raw_mil_exact")
                inc_by_prov_exact = st_info.pop("inc_by_prov_exact")
                prov_sum_exact = sum(inc_by_prov_exact.values())

                # 在计算舍入尾差前，逐旬核对未舍入分省税入和、r1(raw_inc - raw_mil)、原引擎调用参数与实际太仓写入量一致
                if abs(prov_sum_exact - raw_inc_exact) > 1e-9:
                    raise GateRejectionError(
                        f"第 {k} 旬拆账失败：未舍入分省税入和 {prov_sum_exact:.6f} != 观测总税入 {raw_inc_exact:.6f}",
                        {
                            "turn": k,
                            "reason": "raw_inc_prov_sum_mismatch",
                            "prov_sum": round(prov_sum_exact, 6),
                            "raw_inc": round(raw_inc_exact, 6),
                        },
                    )
                obs_r1_net = sim.r1(raw_inc_exact - raw_mil_exact)
                obs_r1_net_x10 = _to_tenth(obs_r1_net)
                engine_arg_x10 = _to_tenth(st_info["engine_r1_net"])
                engine_r1_net_x10 = settle_txs[0]["dtc_x10"]
                if obs_r1_net_x10 != engine_arg_x10:
                    raise GateRejectionError(
                        f"第 {k} 旬拆账失败：观测 r1(raw_inc-raw_mil)={obs_r1_net} != 引擎 eff 调用参数 {st_info['engine_r1_net']}",
                        {
                            "turn": k,
                            "reason": "obs_r1_net_vs_engine_arg_mismatch",
                            "obs_r1_inc_minus_mil": obs_r1_net,
                            "engine_arg_tc": st_info["engine_r1_net"],
                        },
                    )
                if engine_arg_x10 != engine_r1_net_x10:
                    raise GateRejectionError(
                        f"第 {k} 旬拆账失败：引擎 eff 调用参数 {st_info['engine_r1_net']} != 实际太仓写入差 {_from_tenth(engine_r1_net_x10)}",
                        {
                            "turn": k,
                            "reason": "engine_arg_vs_actual_write_mismatch",
                            "engine_arg_tc": st_info["engine_r1_net"],
                            "actual_tc_write": _from_tenth(engine_r1_net_x10),
                        },
                    )
                if abs((raw_inc_exact - raw_mil_exact) - float(st_info["engine_r1_net"])) > 0.05 + 1e-9:
                    raise GateRejectionError(
                        f"第 {k} 旬拆账失败：原始净额 {raw_inc_exact - raw_mil_exact:.6f} 与写入值 {st_info['engine_r1_net']} 偏差超过单步舍入界 0.05",
                        {"turn": k, "reason": "raw_net_exceeds_r1_bound"},
                    )

                rebel_txs = [x for x in txs if x["cat"] == "rebel_sup"]
                chubing_txs = [x for x in txs if x["cat"] == "chubing"]
                zhenzai_txs = [x for x in txs if x["cat"] == "zhenzai"]
                rnd_gain_x10 = sum(x["dtc_x10"] for x in txs if x["cat"] == "random_gain")
                rnd_loss_x10 = sum(x["dtc_x10"] for x in txs if x["cat"] == "random_loss")
                other_x10 = sum(x["dtc_x10"] for x in txs if x["cat"] in ("bokuan", "chaan", "close_loot", "abm_dtc", "other"))

                # 前置分省和、r1(inc-mil)与实写校验均通过后，再计算并校验单片 r1 舍入尾差（必然 <= 0.1）
                inc_r1_x10 = _to_tenth(st_info["inc_r1"])
                mil_r1_x10 = _to_tenth(st_info["mil_r1"])
                rounding_tail_x10 = engine_r1_net_x10 - (inc_r1_x10 - mil_r1_x10)
                if abs(rounding_tail_x10) > 1:
                    raise GateRejectionError(
                        f"第 {k} 旬 r1 舍入尾差异常: {_from_tenth(rounding_tail_x10)}",
                        {"turn": k, "reason": "rounding_tail_exceeds_0_1"},
                    )

                turn_tc_records.append({
                    "turn": k,
                    "tc_start": _from_tenth(tc_start_x10),
                    "tc_end": _from_tenth(tc_end_x10),
                    "tc_start_x10": tc_start_x10,
                    "tc_end_x10": tc_end_x10,
                    "net_x10": tc_end_x10 - tc_start_x10,
                    "settle_inc_mil_x10": engine_r1_net_x10,
                    "raw_inc": st_info["raw_inc"],
                    "raw_mil": st_info["raw_mil"],
                    "inc_r1_x10": inc_r1_x10,
                    "mil_r1_x10": mil_r1_x10,
                    "rounding_tail_x10": rounding_tail_x10,
                    "breakdown_verified": True,
                    "inc_by_prov": st_info["inc_by_prov"],
                    "rebel_sup_x10": sum(x["dtc_x10"] for x in rebel_txs),
                    "rebel_by_case_x10": {x["detail"]["eid"]: x["dtc_x10"] for x in rebel_txs},
                    "chubing_x10": sum(x["dtc_x10"] for x in chubing_txs),
                    "chubing_by_target_x10": {
                        tgt: sum(x["dtc_x10"] for x in chubing_txs if x["detail"]["target"] == tgt)
                        for tgt in sorted(set(x["detail"]["target"] for x in chubing_txs))
                    },
                    "zhenzai_x10": sum(x["dtc_x10"] for x in zhenzai_txs),
                    "random_gain_x10": rnd_gain_x10,
                    "random_loss_x10": rnd_loss_x10,
                    "other_x10": other_x10,
                    "min_xd_end": int(w_end_t["prov"]["宣大"]["min"]),
                    "minxin_end": int(w_end_t["minxin"]),
                    "txs": txs,
                })

        # 落盘 npz，读取完整 J2 步并校验门禁
        if os.path.abspath(npz_path) in npz_mem_cache:
            orig_soc_save(npz_mem_cache[os.path.abspath(npz_path)], npz_path)
        w_end = json.load(open(os.path.join(tmp_dir, "world.json"), encoding="utf-8"))
        valid_steps = evlog.read_steps(tmp_dir, include_voided=False)
        by_id = {s["id"]: s for s in valid_steps}

        conservation_res = al.check_conservation_and_residuals(tmp_dir, w_init, w_end)
        max_step_dmin = 0
        step_dmin_violations = []
        for s in valid_steps:
            if s.get("k") == "init":
                continue
            sd = s.get("d") or {}
            for p in PROVS3:
                pk = f"prov.{p}.min"
                if pk in sd and sd[pk][0] is not None and sd[pk][1] is not None:
                    dm_step = abs(int(sd[pk][1]) - int(sd[pk][0]))
                    if dm_step > max_step_dmin:
                        max_step_dmin = dm_step
                    if dm_step > al.MAX_SINGLE_XUN_DMIN:
                        step_dmin_violations.append({"id": s["id"], "turn": s["turn"], "prov": p, "delta": int(sd[pk][1]) - int(sd[pk][0])})
        numeric_pass = (len(nan_inf_violations) == 0 and len(bounds_violations) == 0 and len(step_dmin_violations) == 0)
        spam_res = al.check_event_spam(turn_random_events, max_consecutive=al.MAX_EVENT_STREAK)

        pi_here_entries_after = _read_pi_usage_entries(sim_here)
        pi_here_after = len(pi_here_entries_after)
        pi_here_delta = pi_here_after - pi_here_before
        pi_tmp_delta = _count_pi_usage_lines(tmp_dir) - pi_tmp_before
        g5_attempt_total = g5_ctx["python_model_call_attempts"] + g5_ctx["network_block_attempts"] + g5_ctx["subprocess_block_attempts"]
        g5_zero_pass = (g5_attempt_total == 0) and (pi_here_delta == 0) and (pi_tmp_delta == 0)

        hard_gates = {
            "G2_conservation": conservation_res["pass"],
            "G3_numeric_valid": numeric_pass,
            "G4_event_spam": spam_res["pass"],
            "G5_zero_model_calls": g5_zero_pass,
            "j2_residual_count": conservation_res["residual_count"],
            "max_step_dmin": max_step_dmin,
            "max_event_streak": spam_res["max_consecutive_non_none"],
            "pi_usage_here_delta": pi_here_delta,
            "python_model_call_attempts": g5_ctx["python_model_call_attempts"],
            "all_pass": bool(conservation_res["pass"] and numeric_pass and spam_res["pass"] and g5_zero_pass and conservation_res["residual_count"] == 0),
        }
        if not hard_gates["all_pass"]:
            raise GateRejectionError(f"硬门禁拒绝 seed={seed}: {hard_gates}", hard_gates)

        # J2 步粒度 vs 原位拆账逐旬对照 & 首次跨零 J2 步溯源
        tc_ledger_analysis = None
        if enable_observer:
            j2_tc_steps = [s for s in valid_steps if s.get("k") != "init" and "tc" in (s.get("d") or {})]
            j2_by_turn = collections.defaultdict(list)
            j2_by_kind_x10 = collections.defaultdict(int)
            for s in j2_tc_steps:
                ov, nv = s["d"]["tc"]
                dx10 = _to_tenth(nv) - _to_tenth(ov)
                j2_by_turn[int(s["turn"])].append({
                    "id": s["id"],
                    "k": s["k"],
                    "note": s.get("note"),
                    "tc_before": ov,
                    "tc_after": nv,
                    "dtc_x10": dx10,
                    "dtc": _from_tenth(dx10),
                    "cause": s.get("cause"),
                    "cause_resolvable": all(c in by_id for c in (s.get("cause") or [])),
                })
                j2_by_kind_x10[s["k"]] += dx10

            for rec in turn_tc_records:
                t_idx = rec["turn"]
                if not rec.get("breakdown_verified"):
                    raise GateRejectionError(
                        f"旬 {t_idx} 拆账校验未完成",
                        {"turn": t_idx, "reason": "breakdown_not_verified"},
                    )
                j2_turn_sum_x10 = sum(x["dtc_x10"] for x in j2_by_turn[t_idx])
                if j2_turn_sum_x10 != rec["net_x10"]:
                    raise GateRejectionError(
                        f"旬 {t_idx} J2 净变动与太仓不符: {j2_turn_sum_x10} != {rec['net_x10']}",
                        {"turn": t_idx, "reason": "j2_vs_tc_net_mismatch"},
                    )

            # 首次跨零（tc_before >= 0 and tc_after < 0）
            cross_tx = next((tx for tx in all_tc_txs if tx["tc_before_x10"] >= 0 and tx["tc_after_x10"] < 0), None)
            cross_j2_step = next(
                (s for s in j2_tc_steps if _to_tenth(s["d"]["tc"][0]) >= 0 and _to_tenth(s["d"]["tc"][1]) < 0),
                None,
            )
            cross_detail = None
            if cross_tx is not None and cross_j2_step is not None:
                ct = int(cross_j2_step["turn"])
                same_turn_forced = next((s for s in valid_steps if s.get("turn") == ct and s.get("k") == "forced"), None)
                same_turn_arr = next((a for a in arrears_turns if a["turn"] == ct), None)
                cause_steps = [
                    {"id": cid, "turn": by_id[cid]["turn"], "k": by_id[cid]["k"], "note": by_id[cid].get("note")}
                    for cid in (cross_j2_step.get("cause") or [])
                    if cid in by_id
                ]
                cross_detail = {
                    "turn": ct,
                    "tx": cross_tx,
                    "j2_step": {
                        "id": cross_j2_step["id"],
                        "k": cross_j2_step["k"],
                        "turn": ct,
                        "note": cross_j2_step.get("note"),
                        "tc_before": cross_j2_step["d"]["tc"][0],
                        "tc_after": cross_j2_step["d"]["tc"][1],
                        "tc_net": _from_tenth(_to_tenth(cross_j2_step["d"]["tc"][1]) - _to_tenth(cross_j2_step["d"]["tc"][0])),
                        "cause": cross_j2_step.get("cause"),
                        "cause_resolvable": all(c in by_id for c in (cross_j2_step.get("cause") or [])),
                        "cause_steps": cause_steps,
                    },
                    "turn_breakdown": turn_tc_records[ct],
                    "same_turn_arrears": same_turn_arr,
                    "same_turn_forced_j2_step": {
                        "id": same_turn_forced["id"],
                        "k": same_turn_forced["k"],
                        "dice": same_turn_forced.get("dice"),
                        "cause": same_turn_forced.get("cause"),
                        "cause_resolvable": all(c in by_id for c in (same_turn_forced.get("cause") or [])),
                        "d": same_turn_forced.get("d"),
                    } if same_turn_forced else None,
                }

            def _agg_tc_range(t_lo: int, t_hi: int) -> dict | None:
                sub = [r for r in turn_tc_records if t_lo <= r["turn"] <= t_hi]
                if not sub:
                    return None
                if not all(r.get("breakdown_verified") for r in sub):
                    raise GateRejectionError(
                        f"[{t_lo},{t_hi}] 存在未通过拆账前置校验的旬",
                        {"range": [t_lo, t_hi], "reason": "breakdown_not_verified"},
                    )
                tc_s_x10 = sub[0]["tc_start_x10"]
                tc_e_x10 = sub[-1]["tc_end_x10"]
                raw_inc_sum = sum(r["raw_inc"] for r in sub)
                raw_mil_sum = sum(r["raw_mil"] for r in sub)
                inc_r1_sum_x10 = sum(r["inc_r1_x10"] for r in sub)
                mil_r1_sum_x10 = sum(r["mil_r1_x10"] for r in sub)
                rounding_tail_x10 = sum(r["rounding_tail_x10"] for r in sub)
                settle_inc_mil_x10 = sum(r["settle_inc_mil_x10"] for r in sub)
                rebel_sup_x10 = sum(r["rebel_sup_x10"] for r in sub)
                chubing_x10 = sum(r["chubing_x10"] for r in sub)
                zhenzai_x10 = sum(r["zhenzai_x10"] for r in sub)
                rnd_gain_x10 = sum(r["random_gain_x10"] for r in sub)
                rnd_loss_x10 = sum(r["random_loss_x10"] for r in sub)
                other_x10 = sum(r["other_x10"] for r in sub)

                rebel_case_x10 = collections.defaultdict(int)
                chubing_tgt_x10 = collections.defaultdict(int)
                prov_inc = collections.defaultdict(float)
                j2_kind_x10 = collections.defaultdict(int)
                for r in sub:
                    for eid, val in r["rebel_by_case_x10"].items():
                        rebel_case_x10[eid] += val
                    for tgt, val in r["chubing_by_target_x10"].items():
                        chubing_tgt_x10[tgt] += val
                    for pv, val in r["inc_by_prov"].items():
                        prov_inc[pv] += val
                    for stp in j2_by_turn[r["turn"]]:
                        j2_kind_x10[stp["k"]] += stp["dtc_x10"]

                computed_net_x10 = settle_inc_mil_x10 + rebel_sup_x10 + chubing_x10 + zhenzai_x10 + rnd_gain_x10 + rnd_loss_x10 + other_x10
                actual_net_x10 = tc_e_x10 - tc_s_x10
                if computed_net_x10 != actual_net_x10 or sum(j2_kind_x10.values()) != actual_net_x10:
                    raise GateRejectionError(
                        f"[{t_lo},{t_hi}] 闭账失败: in_situ={computed_net_x10}, j2={sum(j2_kind_x10.values())}, actual={actual_net_x10}",
                        {"range": [t_lo, t_hi], "reason": "period_closure_mismatch"},
                    )

                return {
                    "turn_range": [t_lo, t_hi],
                    "turns_count": len(sub),
                    "tc_start": _from_tenth(tc_s_x10),
                    "tc_end": _from_tenth(tc_e_x10),
                    "actual_net": _from_tenth(actual_net_x10),
                    "engine_r1_closed_exact": True,
                    "breakdown_checks_all_passed": True,
                    "j2_and_balance_closed_exact": True,
                    "in_situ_items": {
                        "settle_inc_mil_net_r1": _from_tenth(settle_inc_mil_x10),
                        "raw_inc_sum": round(raw_inc_sum, 2),
                        "raw_mil_sum": round(raw_mil_sum, 2),
                        "raw_inc_minus_mil": round(raw_inc_sum - raw_mil_sum, 2),
                        "inc_r1_per_turn_sum": _from_tenth(inc_r1_sum_x10),
                        "mil_r1_per_turn_sum": _from_tenth(mil_r1_sum_x10),
                        "r1_rounding_tail": _from_tenth(rounding_tail_x10),
                        "raw_inc_by_prov": {p: round(v, 2) for p, v in prov_inc.items()},
                        "rebel_sup_total": _from_tenth(rebel_sup_x10),
                        "rebel_sup_by_case": {k: _from_tenth(v) for k, v in sorted(rebel_case_x10.items(), key=lambda kv: (kv[1], kv[0]))},
                        "chubing_total": _from_tenth(chubing_x10),
                        "chubing_by_target": {k: _from_tenth(v) for k, v in sorted(chubing_tgt_x10.items())},
                        "zhenzai_total": _from_tenth(zhenzai_x10),
                        "random_gain_feng": _from_tenth(rnd_gain_x10),
                        "random_loss_tan": _from_tenth(rnd_loss_x10),
                        "other": _from_tenth(other_x10),
                    },
                    "j2_steps_by_kind_net": {k: _from_tenth(v) for k, v in sorted(j2_kind_x10.items())},
                }

            # 补充案号出生步到 cases_meta
            for eid, meta in cases_meta.items():
                bs = next((s for s in valid_steps if s.get("k") in ("forced", "abm", "random") and (s.get("d") or {}).get(f"active.{eid}.id") == [None, eid]), None)
                meta["birth_j2_step"] = {"id": bs["id"], "turn": bs["turn"], "k": bs["k"]} if bs else None
                meta["tc_cost"] = _from_tenth(meta["tc_cost_x10"])

            # 分期统计
            cut = first_deficit_turn
            periods = {"full_360": _agg_tc_range(0, total_turns - 1)}
            if cut is not None:
                if cut > 0:
                    periods["pre_deficit"] = _agg_tc_range(0, cut - 1)
                periods["crossing_turn_only"] = _agg_tc_range(cut, cut)
                periods["post_deficit_from_crossing"] = _agg_tc_range(cut, total_turns - 1)
                if cut + 1 <= total_turns - 1:
                    periods["post_deficit_after_crossing"] = _agg_tc_range(cut + 1, total_turns - 1)
            else:
                periods["pre_deficit"] = _agg_tc_range(0, total_turns - 1)
                periods["post_deficit_from_crossing"] = None

            tc_ledger_analysis = {
                "granularity_note": (
                    "sim.settle 在同一 J2 'settle' 步内合并写入税入减常备军饷 (eff(w,'tc',r1(inc-mil))) 与各排名前两件高势叛乱剿抚费 (eff(w,'tc',-2))；"
                    "故除从 J2 步读取 step.d['tc'] 净额外，本驱动通过 sim.eff 原位前后快照逐笔拆账，并校验期初 + 各项实写回净额 == 期末（0.1 万两精度零误差闭合）。"
                ),
                "first_zero_crossing": cross_detail,
                "periods": periods,
                "rebel_cases_charged": sorted(
                    [
                        {k: v for k, v in m.items() if k != "tc_cost_x10"}
                        for m in cases_meta.values()
                        if m["ko_ticks_charged"] > 0
                    ],
                    key=lambda x: (-x["tc_cost"], x["id"]),
                ),
                "j2_total_by_kind_all_360": {k: _from_tenth(v) for k, v in sorted(j2_by_kind_x10.items())},
                "crossing_window_turns_188_195": [
                    {k: v for k, v in turn_tc_records[t].items() if k not in ("inc_by_prov", "txs")}
                    for t in range(max(0, (cut or 191) - 3), min(total_turns, (cut or 191) + 5))
                ] if cut is not None else None,
            }

        return {
            "seed": seed,
            "years": years,
            "turns": total_turns,
            "elapsed_sec": round(time.perf_counter() - t0, 2),
            "enable_observer": enable_observer,
            "intervention": intervention_record,
            "end_summary": {
                "turn": int(w_end["turn"]),
                "min_4region": {p: int(w_end["prov"][p]["min"]) for p in PROVS4},
                "minxin": int(w_end["minxin"]),
                "pop_xuanda": float(w_end["prov"]["宣大"]["pop"]),
                "tc": float(w_end["tc"]),
                "nt": float(w_end["nt"]),
                "first_deficit_turn": first_deficit_turn,
                "arrears_count": arrears_count,
                "rukou_count": rukou_count,
                "raid_expire_count": raid_expire_count,
                "raid_upgrade_settled_count": raid_upgrade_settled_count,
                "world_digest_no_wallclock": _world_digest(w_end),
            },
            "hard_gates": hard_gates,
            "treasury": tc_ledger_analysis,
            "_turn_summaries": turn_summaries,
            "_turn_random_detail": turn_random_detail,
        }
    finally:
        sim.INIT = orig_sim_init
        sim.eff = orig_eff
        sim.settle = orig_settle
        sim.rebel_tick = orig_rebel_tick
        sim.abm_step = orig_abm_step
        sim.abm_writeback = orig_abm_writeback
        sim.close_events = orig_close_events
        sim.random_event = orig_random_event
        sim.forced_events = orig_forced_events
        sim.do_chubing = orig_do_chubing
        sim.do_zhenzai = orig_do_zhenzai
        sim.do_bokuan = orig_do_bokuan
        sim.do_chaan = orig_do_chaan
        sim.do_shangci = orig_do_shangci
        sim.HANDLERS.clear()
        sim.HANDLERS.update(orig_handlers)
        sim.Dice.d = orig_dice_d
        auto.today = orig_today
        auto.run_duties = orig_run_duties
        socsim.save = orig_soc_save
        socsim.load = orig_soc_load
        sim.Store.backup = orig_store_backup
        evlog._walk_snap = orig_evlog_walk
        evlog.rotate_if_needed = orig_evlog_rotate
        auto._tick_done = orig_tick_done
        auto._by_edict = orig_by_edict
        auto._tick_log = orig_tick_log
        auto.write_inbox = orig_write_inbox
        auto.cmd_inbox = orig_cmd_inbox
        auto.CMDS["inbox"] = orig_cmd_inbox
        play_mod.call_model = orig_play_call_model
        play_mod.PI = orig_play_pi
        socket.socket.connect = orig_sock_connect
        socket.create_connection = orig_create_conn
        subprocess.Popen = orig_subproc_popen
        subprocess.run = orig_subproc_run
        shutil.rmtree(tmp_dir, ignore_errors=True)


def _check_observer_equivalence(label: str, obs_res: dict, no_obs_res: dict, expected_turns: int = 360) -> dict:
    """核对带观测与无观测两条轨迹的 360 旬太仓、四地区民心、全国民心及随机事件输入（含槽次/旬号/d100/事件标签）逐旬完整且一致。"""
    obs_ts = obs_res.get("_turn_summaries") or []
    no_ts = no_obs_res.get("_turn_summaries") or []
    if len(obs_ts) != expected_turns or len(no_ts) != expected_turns:
        raise GateRejectionError(
            f"{label} 逐旬摘要数量不完整: with_obs={len(obs_ts)}, no_obs={len(no_ts)}, expected={expected_turns}",
            {"label": label, "reason": "turn_summaries_incomplete", "with_obs": len(obs_ts), "no_obs": len(no_ts)},
        )

    for i in range(expected_turns):
        if obs_ts[i].get("turn") != i or no_ts[i].get("turn") != i or obs_ts[i] != no_ts[i]:
            raise GateRejectionError(
                f"{label} 第 {i} 旬世界状态不一致: with_obs={obs_ts[i]}, no_obs={no_ts[i]}",
                {"label": label, "reason": "turn_summary_mismatch", "turn": i, "with_obs": obs_ts[i], "no_obs": no_ts[i]},
            )

    same_digest = obs_res["end_summary"]["world_digest_no_wallclock"] == no_obs_res["end_summary"]["world_digest_no_wallclock"]
    if not same_digest:
        raise GateRejectionError(
            f"{label} 期末世界摘要不一致",
            {"label": label, "reason": "world_digest_mismatch"},
        )

    obs_rd = obs_res.get("_turn_random_detail") or []
    no_rd = no_obs_res.get("_turn_random_detail") or []
    if len(obs_rd) != expected_turns or len(no_rd) != expected_turns:
        raise GateRejectionError(
            f"{label} 随机输入记录不完整: with_obs={len(obs_rd)}, no_obs={len(no_rd)}, expected={expected_turns}",
            {
                "label": label,
                "reason": "random_input_incomplete",
                "with_obs_count": len(obs_rd),
                "no_obs_count": len(no_rd),
                "expected_turns": expected_turns,
            },
        )

    d0 = datetime.date(2026, 11, 1)
    for i in range(expected_turns):
        expected_slot = (d0 + datetime.timedelta(days=i)).isoformat()
        r_obs = obs_rd[i]
        r_no = no_rd[i]
        for side_name, rec in (("with_obs", r_obs), ("no_obs", r_no)):
            d100_v = rec.get("d100")
            ev_v = rec.get("event")
            if (
                not isinstance(rec, dict)
                or rec.get("slot") != expected_slot
                or rec.get("loop_k") != i
                or rec.get("turn") != i
                or not isinstance(d100_v, int)
                or isinstance(d100_v, bool)
                or not (1 <= d100_v <= 100)
                or not isinstance(ev_v, str)
                or not ev_v
            ):
                raise GateRejectionError(
                    f"{label} {side_name} 第 {i} 旬随机输入条目缺失或格式不合法: {rec}",
                    {"label": label, "reason": "random_input_malformed", "side": side_name, "turn": i, "record": rec},
                )
        if r_obs != r_no:
            raise GateRejectionError(
                f"{label} 第 {i} 旬（slot={expected_slot}）随机输入不一致: with_obs(d100={r_obs.get('d100')}, event={r_obs.get('event')}) != no_obs(d100={r_no.get('d100')}, event={r_no.get('event')})",
                {
                    "label": label,
                    "reason": "random_input_mismatch",
                    "turn": i,
                    "slot": expected_slot,
                    "with_obs": {"d100": r_obs.get("d100"), "event": r_obs.get("event"), "turn": r_obs.get("turn"), "slot": r_obs.get("slot")},
                    "no_obs": {"d100": r_no.get("d100"), "event": r_no.get("event"), "turn": r_no.get("turn"), "slot": r_no.get("slot")},
                },
            )

    return {
        "label": label,
        "turns_checked": expected_turns,
        "random_inputs_checked": len(obs_rd),
        "random_inputs_complete": True,
        "per_turn_tc_min_random_identical": True,
        "final_world_digest_identical": same_digest,
        "world_digest_no_wallclock": no_obs_res["end_summary"]["world_digest_no_wallclock"],
        "no_obs_hard_gates": no_obs_res["hard_gates"],
    }


def _strip_private(d: dict) -> dict:
    return {k: v for k, v in d.items() if not k.startswith("_")}


def run_neg_tests(engine_abs: str) -> dict:
    """运行两项独立门禁反例（含 d100 篡改/漏记、税入拆账 +1 万两偏移），全部在隔离进程中断言退出码为 1。"""
    neg_dir = tempfile.mkdtemp(prefix="xchao-tc-neg-")
    script_path = os.path.abspath(__file__)
    try:
        print("  [1/4] 采集真实 360 旬 h2 带观测/无观测基准对用于随机等价反例...")
        h2_obs = run_treasury_branch(engine_abs, "20261129-h2", 48, "E07", years=10, force_d20=16, enable_observer=True)
        h2_no_obs = run_treasury_branch(engine_abs, "20261129-h2", 48, "E07", years=10, force_d20=16, enable_observer=False)
        clean_eq = _check_observer_equivalence("h2", h2_obs, h2_no_obs, expected_turns=360)
        assert clean_eq["random_inputs_checked"] == 360 and clean_eq["per_turn_tc_min_random_identical"]

        fix_path = os.path.join(neg_dir, "h2_pair_360.json")
        with open(fix_path, "w", encoding="utf-8") as f:
            json.dump(
                {
                    "obs": {
                        "end_summary": h2_obs["end_summary"],
                        "hard_gates": h2_obs["hard_gates"],
                        "_turn_summaries": h2_obs["_turn_summaries"],
                        "_turn_random_detail": h2_obs["_turn_random_detail"],
                    },
                    "no_obs": {
                        "end_summary": h2_no_obs["end_summary"],
                        "hard_gates": h2_no_obs["hard_gates"],
                        "_turn_summaries": h2_no_obs["_turn_summaries"],
                        "_turn_random_detail": h2_no_obs["_turn_random_detail"],
                    },
                },
                f,
                ensure_ascii=False,
            )

        def _spawn_neg(mode_name: str, extra_args: list[str], out_name: str) -> tuple[int, dict, str]:
            out_p = os.path.join(neg_dir, out_name)
            cmd = [sys.executable, "-B", "-u", script_path, "--engine-dir", engine_abs, "--mode", mode_name, "--out", out_p] + extra_args
            proc = subprocess.run(cmd, capture_output=True, text=True, check=False)
            payload = json.load(open(out_p, encoding="utf-8")) if os.path.isfile(out_p) else {}
            return proc.returncode, payload, (proc.stdout + proc.stderr).strip()

        print("  [2/4] 反例 1a：保持太仓/民心/摘要不变，只改无观测侧第 127 旬 d100...")
        rc_d100, pay_d100, log_d100 = _spawn_neg("neg-random-d100", ["--neg-fixture-json", fix_path], "neg_d100.json")
        assert rc_d100 == 1 and pay_d100.get("rejected") is True, (rc_d100, pay_d100, log_d100)
        assert pay_d100["rejected_branch"]["hard_gates"]["reason"] == "random_input_mismatch", pay_d100

        print("  [3/4] 反例 1b：保持太仓/民心/摘要不变，只漏记无观测侧第 127 旬随机输入...")
        rc_miss, pay_miss, log_miss = _spawn_neg("neg-random-missing", ["--neg-fixture-json", fix_path], "neg_missing.json")
        assert rc_miss == 1 and pay_miss.get("rejected") is True, (rc_miss, pay_miss, log_miss)
        assert pay_miss["rejected_branch"]["hard_gates"]["reason"] == "random_input_incomplete", pay_miss

        print("  [4/5] 反例 2a：只把探针观测税入加 1 万两（分省观测与引擎不变）...")
        rc_tax, pay_tax, log_tax = _spawn_neg("neg-tax-bias", [], "neg_tax.json")
        assert rc_tax == 1 and pay_tax.get("rejected") is True, (rc_tax, pay_tax, log_tax)
        assert pay_tax["rejected_branch"]["hard_gates"]["reason"] == "raw_inc_prov_sum_mismatch", pay_tax

        print("  [5/5] 反例 2b：探针分省与总税入同步加 1 万两（保持引擎 eff 参数与账面净额不变）...")
        rc_tax2, pay_tax2, log_tax2 = _spawn_neg("neg-tax-bias", ["--tax-bias-with-prov"], "neg_tax_prov.json")
        assert rc_tax2 == 1 and pay_tax2.get("rejected") is True, (rc_tax2, pay_tax2, log_tax2)
        assert pay_tax2["rejected_branch"]["hard_gates"]["reason"] == "obs_r1_net_vs_engine_arg_mismatch", pay_tax2

        return {
            "clean_pair_random_inputs_checked": clean_eq["random_inputs_checked"],
            "neg_random_d100": {
                "exit_code": rc_d100,
                "rejected": True,
                "details": pay_d100["rejected_branch"],
            },
            "neg_random_missing": {
                "exit_code": rc_miss,
                "rejected": True,
                "details": pay_miss["rejected_branch"],
            },
            "neg_tax_bias_plus_1": {
                "exit_code": rc_tax,
                "rejected": True,
                "details": pay_tax["rejected_branch"],
            },
            "neg_tax_bias_with_prov_plus_1": {
                "exit_code": rc_tax2,
                "rejected": True,
                "details": pay_tax2["rejected_branch"],
            },
            "all_neg_tests_rejected_as_expected": True,
        }
    finally:
        shutil.rmtree(neg_dir, ignore_errors=True)


def main():
    os.environ["XCHAO_EVLOG_STRICT"] = "1"
    os.environ["XCHAO_PI"] = "/bin/false"
    parser = argparse.ArgumentParser(description="宣大 h2 首次亏空太仓核账与 h1 对照只读诊断驱动")
    parser.add_argument("--engine-dir", default=REPO_ROOT_DEFAULT, help="规则仓库工作区目录")
    parser.add_argument(
        "--mode",
        choices=("all", "h2", "h1", "neg-random-d100", "neg-random-missing", "neg-tax-bias", "neg-tests"),
        default="all",
    )
    parser.add_argument("--neg-fixture-json", default="", help="可选：360 旬正例对 JSON（供 neg-random-* 子进程复用）")
    parser.add_argument("--tax-bias-with-prov", action="store_true", help="neg-tax-bias 同步偏置观测其余诸省税入（测试 r1 与引擎实写校验）")
    parser.add_argument("--out", default="", help="输出脱敏 JSON 路径")
    args = parser.parse_args()

    engine_abs = os.path.abspath(args.engine_dir)
    import numpy as np
    out: dict = {
        "engine_dir": engine_abs,
        "python_version": sys.version.split()[0],
        "numpy_version": np.__version__,
    }

    def _write_out():
        if args.out:
            os.makedirs(os.path.dirname(os.path.abspath(args.out)), exist_ok=True)
            with open(args.out, "w", encoding="utf-8") as f:
                json.dump(out, f, ensure_ascii=False, indent=2)

    try:
        if args.mode == "neg-tests":
            print("[NEG-TESTS] 运行随机输入等价与税入拆账独立反例套件...")
            out["neg_tests"] = run_neg_tests(engine_abs)
            _write_out()
            print("  PASS: 四项独立反例均按预期拒绝且子进程退出码均为 1")
            if args.out:
                print(f"[DONE] 结果已写入 {args.out}")
            return

        if args.mode in ("neg-random-d100", "neg-random-missing"):
            if args.neg_fixture_json:
                pair = json.load(open(args.neg_fixture_json, encoding="utf-8"))
                obs_fix = pair["obs"]
                no_obs_fix = pair["no_obs"]
                assert obs_fix["_turn_summaries"] == no_obs_fix["_turn_summaries"]
                assert obs_fix["end_summary"]["world_digest_no_wallclock"] == no_obs_fix["end_summary"]["world_digest_no_wallclock"]
                if args.mode == "neg-random-d100":
                    orig_d = no_obs_fix["_turn_random_detail"][127]["d100"]
                    no_obs_fix["_turn_random_detail"][127]["d100"] = ((orig_d - 1 + 1) % 100) + 1
                    _check_observer_equivalence("h2_neg_random_d100", obs_fix, no_obs_fix, expected_turns=360)
                else:
                    del no_obs_fix["_turn_random_detail"][127]
                    _check_observer_equivalence("h2_neg_random_missing", obs_fix, no_obs_fix, expected_turns=360)
            else:
                h2_obs = run_treasury_branch(engine_abs, "20261129-h2", 48, "E07", years=10, force_d20=16, enable_observer=True)
                if args.mode == "neg-random-d100":
                    h2_no_obs = run_treasury_branch(
                        engine_abs, "20261129-h2", 48, "E07", years=10, force_d20=16, enable_observer=False,
                        inject_no_obs_d100_delta=1, inject_no_obs_turn=127,
                    )
                    _check_observer_equivalence("h2_neg_random_d100", h2_obs, h2_no_obs, expected_turns=360)
                else:
                    h2_no_obs = run_treasury_branch(
                        engine_abs, "20261129-h2", 48, "E07", years=10, force_d20=16, enable_observer=False,
                        inject_no_obs_drop_turn=127,
                    )
                    _check_observer_equivalence("h2_neg_random_missing", h2_obs, h2_no_obs, expected_turns=360)
            raise AssertionError("反例未被拒绝")

        if args.mode == "neg-tax-bias":
            print("[NEG-TAX-BIAS] 运行 h2 探针观测税入 +1 万两反例（引擎流水与账面净额不变）...")
            run_treasury_branch(
                engine_abs, "20261129-h2", 48, "E07", years=10, force_d20=16, enable_observer=True,
                max_turns=3, inject_tax_obs_bias=1.0, inject_tax_obs_with_prov=args.tax_bias_with_prov,
            )
            raise AssertionError("观测税入 +1 万两反例未被拒绝")

        if args.mode in ("all", "h2"):
            print("[1/4] 运行 h2 (20261129-h2 受控胜 d20=16, 带太仓核账探针, 360 旬)...")
            h2_obs = run_treasury_branch(engine_abs, "20261129-h2", 48, "E07", years=10, force_d20=16, enable_observer=True)
            print("[2/4] 运行 h2 无观测探针同档逐旬对照 (360 旬)...")
            h2_no_obs = run_treasury_branch(engine_abs, "20261129-h2", 48, "E07", years=10, force_d20=16, enable_observer=False)
            h2_eq = _check_observer_equivalence("h2", h2_obs, h2_no_obs, expected_turns=360)
            assert h2_obs["end_summary"]["first_deficit_turn"] == 191, h2_obs["end_summary"]
            assert h2_obs["end_summary"]["tc"] == -669.0 and h2_obs["end_summary"]["arrears_count"] == 169, h2_obs["end_summary"]
            out["h2_controlled_win"] = _strip_private(h2_obs)
            out["h2_observer_equivalence"] = h2_eq
            es2 = h2_obs["end_summary"]
            print(f"  h2 PASS ({h2_obs['elapsed_sec']}s): 4地区={es2['min_4region']} tc={es2['tc']} 首次亏空={es2['first_deficit_turn']} 欠饷={es2['arrears_count']} G2-G5={h2_obs['hard_gates']['all_pass']} res={h2_obs['hard_gates']['j2_residual_count']} | 无观测=360/360(含360随机输入)一致")

        if args.mode in ("all", "h1"):
            print("[3/4] 运行 h1 (20261129-h1 自然胜, 带太仓核账探针, 360 旬)...")
            h1_obs = run_treasury_branch(engine_abs, "20261129-h1", 51, "E08", years=10, force_d20=None, enable_observer=True)
            print("[4/4] 运行 h1 无观测探针同档逐旬对照 (360 旬)...")
            h1_no_obs = run_treasury_branch(engine_abs, "20261129-h1", 51, "E08", years=10, force_d20=None, enable_observer=False)
            h1_eq = _check_observer_equivalence("h1", h1_obs, h1_no_obs, expected_turns=360)
            assert h1_obs["end_summary"]["tc"] == 191.8 and h1_obs["end_summary"]["arrears_count"] == 0, h1_obs["end_summary"]
            out["h1_natural_win"] = _strip_private(h1_obs)
            out["h1_observer_equivalence"] = h1_eq
            es1 = h1_obs["end_summary"]
            print(f"  h1 PASS ({h1_obs['elapsed_sec']}s): 4地区={es1['min_4region']} tc={es1['tc']} 首次亏空={es1['first_deficit_turn']} 欠饷={es1['arrears_count']} G2-G5={h1_obs['hard_gates']['all_pass']} res={h1_obs['hard_gates']['j2_residual_count']} | 无观测=360/360(含360随机输入)一致")
    except GateRejectionError as exc:
        out["rejected"] = True
        out["rejected_branch"] = {"error": str(exc), "hard_gates": exc.hard_gates}
        _write_out()
        print(f"[REJECTED] {exc}", file=sys.stderr)
        sys.exit(1)

    _write_out()
    if args.out:
        print(f"[DONE] 结果已写入 {args.out}")


if __name__ == "__main__":
    main()
