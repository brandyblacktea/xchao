#!/usr/bin/env python3
"""宣大地方民变来源与恢复只读诊断驱动（隔离进程运行，不改动任何受保护规则文件）。

覆盖内容：
1. 两个短程最小边界夹具（ABM 独立立案 vs 既有必发案被 ABM 合并加势，含 src、扣分、calm 与 J2 前因核对）；
2. h1（20261129-h1 自然胜）无观测探针 vs 带观测探针 360 旬同档逐旬对照（证明记录器零副作用）；
3. h1（自然胜）与 h2（20261129-h2 受控胜 d20=16）各 360 旬逐案证据、ABM 信号、逐旬核账闭合与 G2–G5/J2 零残差核验；
4. h1 的 E10 边际隔离对照（自首次确证 ABM 合并后的下一旬起，仅在 E10 仍在且当旬 soc.乱[宣大]>0 时短接 rebel_tick 单次 -1）。
"""
import argparse
import collections
import copy
import datetime
import hashlib
import json
import os
import shutil
import socket
import subprocess
import sys
import tempfile
import time

REPO_ROOT_DEFAULT = os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
PROVS4 = ("北直隶", "浙江", "宣大", "其余诸省")
PROVS3 = ("北直隶", "浙江", "宣大")


class ModelCallBlockedError(RuntimeError):
    """在诊断分支中触发模型入口时抛出的阻断异常。"""


class GateRejectionError(RuntimeError):
    """G2–G5 硬门禁任一未通过时抛出的拒绝异常，携带结构化硬门禁摘要。"""

    def __init__(self, message: str, hard_gates: dict):
        super().__init__(message)
        self.hard_gates = hard_gates


def _read_pi_usage_entries(target_dir: str) -> list[dict]:
    """读取指定目录下 pi_usage.jsonl 的非空 JSON 记录列表（不存在时返回空表）。"""
    path = os.path.join(os.path.abspath(target_dir), "pi_usage.jsonl")
    if not os.path.isfile(path):
        return []
    entries = []
    with open(path, encoding="utf-8", errors="replace") as f:
        for ln in f:
            s = ln.strip()
            if not s:
                continue
            try:
                entries.append(json.loads(s))
            except ValueError:
                entries.append({"raw": s})
    return entries


def _count_pi_usage_lines(target_dir: str) -> int:
    """统计指定目录下 pi_usage.jsonl 的非空记录行数（不存在时返回 0）。"""
    return len(_read_pi_usage_entries(target_dir))


def _load_modules(engine_dir: str):
    """按给定规则工作区装载引擎、模型入口与 J3 长跑工具（导入 play 前先锁定 XCHAO_PI=/bin/false）。"""
    os.environ["XCHAO_EVLOG_STRICT"] = "1"
    os.environ["XCHAO_PI"] = "/bin/false"
    engine_dir = os.path.abspath(engine_dir)
    if engine_dir not in sys.path:
        sys.path.insert(0, engine_dir)
    import sim
    import socsim
    import evlog
    import auto
    import play as play_mod
    play_mod.PI = "/bin/false"

    tools_parent = engine_dir if os.path.isdir(os.path.join(engine_dir, "tools")) else REPO_ROOT_DEFAULT
    if tools_parent not in sys.path:
        sys.path.append(tools_parent)
    from tools import abm_longrun as al
    return sim, socsim, evlog, auto, al, play_mod


def _strip_wallclock(w: dict) -> dict:
    """剔除仅含墙钟时刻的 auto.last_adv.at 字段，用于确定性快照比对。"""
    c = copy.deepcopy(w)
    if isinstance(c.get("auto"), dict) and isinstance(c["auto"].get("last_adv"), dict):
        c["auto"]["last_adv"].pop("at", None)
    return c


def _world_digest(w: dict) -> str:
    """计算脱去墙钟时刻后的世界快照 SHA-256。"""
    raw = json.dumps(_strip_wallclock(w), ensure_ascii=False, sort_keys=True, separators=(",", ":")).encode("utf-8")
    return hashlib.sha256(raw).hexdigest()


def run_short_fixtures(engine_dir: str) -> dict:
    """运行两个短程最小边界夹具，直接调用现行入口并核验 J2 步与前因链。"""
    sim, _, evlog, _, _, _ = _load_modules(engine_dir)
    os.environ["XCHAO_EVLOG_STRICT"] = "1"
    results = {}

    # 夹具 1：ABM 独立立案（src='ABM'）-> rebel_tick 不扣宣大民心 -> calm 清除案件
    with tempfile.TemporaryDirectory(prefix="fixture-abm-indep-") as td:
        wp = os.path.join(td, "world.json")
        w = sim.INIT()
        w["bal"] = 1
        w["abm"] = {"n": 1000, "provs": list(PROVS3), "lpop": [w["prov"][p]["pop"] for p in PROVS3]}
        w["turn"] = 10
        w["prov"]["宣大"]["min"] = 30
        sim.recompute_minxin(w)
        with open(wp, "w", encoding="utf-8") as f:
            f.write(sim.dumps_world(w))
        st = sim.Store(wp)

        # 事务 1：ABM 独立起事立案
        evlog.begin(st, w)
        c1 = evlog.cmd_step(w, who="系统", note="夹具1-ABM独立立案")
        notes_birth = []
        ab_birth = {"dmin": {"宣大": 0}, "rebel": [{"prov": "宣大", "kou": 0.8}], "calm": []}
        with evlog.step(w, "abm", who="系统", cause=[c1], note="ABM 独立起事"):
            sim.abm_writeback(w, ab_birth, notes_birth)
        st.save(w, backup=False)

        e_born = sim.find_ev(w, "宣大民变", ("rebel",))
        assert e_born is not None and e_born.get("src") == "ABM", f"预期 ABM 独立立案带 src='ABM'，实得 {e_born}"
        eid = e_born["id"]
        s_after_birth = e_born["s"]

        # 事务 2：直接调用 rebel_tick（模拟平衡+ABM 开启的旬度结算）
        evlog.begin(st, w)
        c2 = evlog.cmd_step(w, who="系统", note="夹具1-rebel_tick验证")
        min_before_tick = w["prov"]["宣大"]["min"]
        notes_tick = []
        with evlog.step(w, "settle", who="系统", cause=[c2], note="rebel_tick 结算"):
            sim.rebel_tick(w, e_born, {"dmin": {"宣大": 0}}, notes_tick, rank=1)
        st.save(w, backup=False)
        min_after_tick = w["prov"]["宣大"]["min"]
        s_after_tick = e_born["s"]
        assert min_after_tick - min_before_tick == 0, f"ABM 独立案不应再扣宣大民心，实得 {min_before_tick}->{min_after_tick}"

        # 事务 3：ABM 发出 calm 信号，校验 src='ABM' 案被移除
        evlog.begin(st, w)
        c3 = evlog.cmd_step(w, who="系统", note="夹具1-ABM散尽")
        notes_calm = []
        ab_calm = {"dmin": {"宣大": 0}, "rebel": [], "calm": ["宣大"]}
        with evlog.step(w, "abm", who="系统", cause=[c3], note="ABM 散尽平息"):
            sim.abm_writeback(w, ab_calm, notes_calm)
        st.save(w, backup=False)
        still_active_after_calm = sim.find_ev(w, "宣大民变", ("rebel",)) is not None
        assert not still_active_after_calm, "ABM 独立案在 calm 后应销案"

        steps = evlog.read_steps(st, include_voided=False)
        by_id = {s["id"]: s for s in steps}
        residuals = [s for s in steps if s.get("k") == "residual"]
        assert len(residuals) == 0, f"夹具 1 出现 J2 残差: {residuals}"

        birth_step = next(s for s in steps if s.get("k") == "abm" and f"active.{eid}.id" in (s.get("d") or {}))
        tick_step = next(s for s in steps if s.get("k") == "settle" and f"active.{eid}.s" in (s.get("d") or {}))
        calm_step = next(s for s in steps if s.get("k") == "abm" and (s.get("d") or {}).get(f"active.{eid}.id") == [eid, None])

        results["fixture_abm_independent"] = {
            "case_id": eid,
            "birth_src": "ABM",
            "birth_s": s_after_birth,
            "birth_j2_step": {
                "id": birth_step["id"],
                "k": birth_step["k"],
                "cause": birth_step["cause"],
                "cause_resolvable": all(c in by_id for c in birth_step["cause"]),
                "d_src": birth_step["d"].get(f"active.{eid}.src"),
                "d_s": birth_step["d"].get(f"active.{eid}.s"),
            },
            "rebel_tick": {
                "rank": 1,
                "xuanda_min_before": min_before_tick,
                "xuanda_min_after": min_after_tick,
                "actual_dmin": min_after_tick - min_before_tick,
                "s_before": s_after_birth,
                "s_after": s_after_tick,
                "j2_step_id": tick_step["id"],
                "j2_cause_resolvable": all(c in by_id for c in tick_step["cause"]),
                "j2_d_xuanda_min": tick_step["d"].get("prov.宣大.min"),
            },
            "calm_handling": {
                "removed": not still_active_after_calm,
                "notes": notes_calm,
                "j2_step_id": calm_step["id"],
                "j2_cause_resolvable": all(c in by_id for c in calm_step["cause"]),
                "j2_d_case_id": calm_step["d"].get(f"active.{eid}.id"),
            },
            "residual_count": len(residuals),
            "pass": True,
        }

    # 夹具 2：既有必发民变案（src=None）被 ABM 合并加势 -> src 仍为空 -> rebel_tick 实扣 -1 -> calm 不清除
    with tempfile.TemporaryDirectory(prefix="fixture-forced-merge-") as td:
        wp = os.path.join(td, "world.json")
        w = sim.INIT()
        w["bal"] = 1
        w["abm"] = {"n": 1000, "provs": list(PROVS3), "lpop": [w["prov"][p]["pop"] for p in PROVS3]}
        w["turn"] = 10
        w["beilu"] = 40
        w["tc"] = 200.0
        w["prov"]["北直隶"]["min"] = 35
        w["prov"]["浙江"]["min"] = 35
        w["prov"]["其余诸省"]["min"] = 35
        w["prov"]["宣大"]["min"] = 18
        sim.recompute_minxin(w)
        # 确保全国民心 < 30 以进入必发民变分支
        for p in ("北直隶", "浙江", "其余诸省"):
            w["prov"][p]["min"] = 25
        sim.recompute_minxin(w)
        assert w["minxin"] < 30
        with open(wp, "w", encoding="utf-8") as f:
            f.write(sim.dumps_world(w))
        st = sim.Store(wp)

        # 事务 1：必发民变开案（找一个确定性种子使 d20<=10）
        dice_forced = None
        for idx in range(100):
            cand = sim.Dice(f"fixture-forced-seed-{idx}")
            if cand.r.randint(1, 20) <= 10:
                dice_forced = sim.Dice(f"fixture-forced-seed-{idx}")
                break
        assert dice_forced is not None

        evlog.begin(st, w)
        c1 = evlog.cmd_step(w, who="系统", note="夹具2-必发民变开案")
        notes_f = []
        with evlog.step(w, "forced", who="系统", dice=dice_forced, cause=[c1], note="必发民变"):
            fe_out = sim.forced_events(w, dice_forced, notes_f)
        st.save(w, backup=False)
        e_forced = sim.find_ev(w, "宣大民变", ("rebel",))
        assert e_forced is not None and e_forced.get("src") is None, f"必发开案预期 src=None，实得 {e_forced}"
        eid = e_forced["id"]
        s_after_forced = e_forced["s"]

        # 事务 2：ABM 起事信号命中既有必发案 -> 势 +5，src 仍为空
        evlog.begin(st, w)
        c2 = evlog.cmd_step(w, who="系统", note="夹具2-ABM合并加势")
        notes_merge = []
        s_pre_merge = e_forced["s"]
        src_pre_merge = e_forced.get("src")
        ab_merge = {"dmin": {"宣大": 0}, "rebel": [{"prov": "宣大", "kou": 0.6}], "calm": []}
        with evlog.step(w, "abm", who="系统", cause=[c2], note="ABM 合并加势"):
            sim.abm_writeback(w, ab_merge, notes_merge)
        st.save(w, backup=False)
        s_post_merge = e_forced["s"]
        src_post_merge = e_forced.get("src")
        assert s_post_merge == s_pre_merge + 5 and src_post_merge is None

        # 事务 3：rebel_tick 结算 -> 因 src 仍为空，实扣宣大民心 -1
        evlog.begin(st, w)
        c3 = evlog.cmd_step(w, who="系统", note="夹具2-rebel_tick验证")
        min_before_tick = w["prov"]["宣大"]["min"]
        s_before_tick = e_forced["s"]
        notes_tick = []
        with evlog.step(w, "settle", who="系统", cause=[c3], note="rebel_tick 结算"):
            sim.rebel_tick(w, e_forced, {"dmin": {"宣大": 0}}, notes_tick, rank=1)
        st.save(w, backup=False)
        min_after_tick = w["prov"]["宣大"]["min"]
        s_after_tick = e_forced["s"]
        assert min_after_tick - min_before_tick == -1, f"既有必发案应实扣 -1，实得 {min_before_tick}->{min_after_tick}"

        # 事务 4：ABM 发出 calm 信号 -> 因 src!=ABM，案件不被清除（J2 无状态差分，由包装器原位前后值佐证）
        evlog.begin(st, w)
        c4 = evlog.cmd_step(w, who="系统", note="夹具2-ABM散尽对必发案无效")
        notes_calm = []
        active_before_calm = sim.find_ev(w, "宣大民变", ("rebel",)) is not None
        ab_calm = {"dmin": {"宣大": 0}, "rebel": [], "calm": ["宣大"]}
        with evlog.step(w, "abm", who="系统", cause=[c4], note="ABM 散尽检查", always_emit=True):
            sim.abm_writeback(w, ab_calm, notes_calm)
        st.save(w, backup=False)
        active_after_calm = sim.find_ev(w, "宣大民变", ("rebel",)) is not None
        assert active_before_calm and active_after_calm, "必发案（src=None）不应被 ABM calm 销案"

        steps = evlog.read_steps(st, include_voided=False)
        by_id = {s["id"]: s for s in steps}
        residuals = [s for s in steps if s.get("k") == "residual"]
        assert len(residuals) == 0, f"夹具 2 出现 J2 残差: {residuals}"

        birth_step = next(s for s in steps if s.get("k") == "forced" and f"active.{eid}.id" in (s.get("d") or {}))
        merge_step = next(s for s in steps if s.get("k") == "abm" and f"active.{eid}.s" in (s.get("d") or {}))
        tick_step = next(s for s in steps if s.get("k") == "settle" and "prov.宣大.min" in (s.get("d") or {}))
        calm_step = next(s for s in steps if s.get("k") == "abm" and s.get("note") == "ABM 散尽检查")

        results["fixture_forced_case_abm_merge"] = {
            "case_id": eid,
            "forced_out": fe_out,
            "birth_src": None,
            "birth_s": s_after_forced,
            "birth_j2_step": {
                "id": birth_step["id"],
                "k": birth_step["k"],
                "dice": birth_step.get("dice"),
                "cause": birth_step["cause"],
                "cause_resolvable": all(c in by_id for c in birth_step["cause"]),
            },
            "abm_merge": {
                "s_before": s_pre_merge,
                "s_after": s_post_merge,
                "src_before": src_pre_merge,
                "src_after": src_post_merge,
                "notes": notes_merge,
                "j2_step_id": merge_step["id"],
                "j2_cause_resolvable": all(c in by_id for c in merge_step["cause"]),
                "j2_d_s": merge_step["d"].get(f"active.{eid}.s"),
                "j2_d_src": merge_step["d"].get(f"active.{eid}.src"),
            },
            "rebel_tick": {
                "rank": 1,
                "xuanda_min_before": min_before_tick,
                "xuanda_min_after": min_after_tick,
                "actual_dmin": min_after_tick - min_before_tick,
                "s_before": s_before_tick,
                "s_after": s_after_tick,
                "j2_step_id": tick_step["id"],
                "j2_cause_resolvable": all(c in by_id for c in tick_step["cause"]),
                "j2_d_xuanda_min": tick_step["d"].get("prov.宣大.min"),
            },
            "calm_handling": {
                "active_before": active_before_calm,
                "active_after": active_after_calm,
                "removed": not active_after_calm,
                "notes": notes_calm,
                "j2_step_id": calm_step["id"],
                "j2_d_empty": (calm_step.get("d") or {}) == {},
                "log_granularity_note": "ABM calm 信号未修改 src=None 案件，故 J2 无状态差分；已由包装器调用前后 active 存在性与 notes=[] 原位佐证。",
            },
            "residual_count": len(residuals),
            "pass": True,
        }

    return results


def run_branch(
    engine_dir: str,
    seed: str,
    intervention_turn: int,
    target_eid: str,
    years: int = 10,
    force_d20: int | None = None,
    enable_observer: bool = True,
    e10_isolate_after_merge_turn: int | None = None,
    max_turns: int | None = None,
    inject_g3_oob_turn: int | None = None,
    inject_g5_mode: str = "none",
    block_model_calls: bool = True,
) -> dict:
    """运行单支隔离诊断（复用锁定边患组合与真实平叛奏章流程），执行完整 G2–G5 与 J2 零残差门禁。

    参数：
    - enable_observer=False：无观测探针基线模式，仅施加锁定边患组合与指定旬平叛奏章，用于验证观测器零副作用。
    - e10_isolate_after_merge_turn：若给定（如 55），则自下一旬（56）起仅在 E10 仍在且当旬 soc.乱[宣大]>0 时短接 rebel_tick 单次 -1。
    - max_turns：若给定，则仅运行前 max_turns 旬（用于短程负例验证）；默认运行 years * 36 旬。
    - inject_g3_oob_turn：若给定（如 0），在该零基旬 ABM 执行后向 world.soc.饥[2] 写入 101.0 落盘，随后恢复。
    - inject_g5_mode：'none' | 'blocked' | 'real_entry' | 'log_only'，用于注入真实 play 入口模型调用负例。
    - block_model_calls：True 时在进程内阻断并计数 play.call_model、外部子进程与网络访问（默认开启）。
    """
    sim, socsim, evlog, auto, al, play_mod = _load_modules(engine_dir)
    os.environ["XCHAO_EVLOG_STRICT"] = "1"
    os.environ["XCHAO_PI"] = "/bin/false"

    sim_here = os.path.abspath(sim.HERE)
    pi_here_before = _count_pi_usage_lines(sim_here)

    total_turns = max_turns if max_turns is not None else (years * 36)
    y10_start = (years - 1) * 36
    tmp_dir = tempfile.mkdtemp(prefix=f"xchao-diag-{seed}-")
    pi_tmp_before = _count_pi_usage_lines(tmp_dir)
    t0 = time.perf_counter()

    # 保存所有原始引用，确保 finally 严格复原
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
    orig_handlers_cb = sim.HANDLERS["出兵"]
    orig_handlers_zz = sim.HANDLERS["赈灾"]
    orig_play_call_model = play_mod.call_model
    orig_play_pi = play_mod.PI
    orig_sock_connect = socket.socket.connect
    orig_create_conn = socket.create_connection
    orig_subproc_popen = subprocess.Popen
    orig_subproc_run = subprocess.run

    npz_mem_cache: dict[str, dict] = {}
    inbox_seen_cache: dict[str, set[str]] = {}
    inbox_unread_cache: dict[str, list[dict]] = {}

    # G5 进程内模型入口与阻断上下文
    g5_ctx = {
        "python_model_call_attempts": 0,
        "model_call_traces": [],
        "blocked_exceptions": [],
        "network_block_attempts": 0,
        "subprocess_block_attempts": 0,
        "injected_cli_rcs": [],
    }
    g3_soc_ji_xd_trace: list[dict] = []

    # 锁定组合与奏章干预的最小运行上下文
    combo_ctx = {
        "in_rukou": False,
        "in_raid_expire": False,
        "slot_dice": None,
        "slot_today": None,
        "in_target_chubing": False,
        "force_d20": None,
        "e10_short_circuit_active": False,
    }

    # 观测数据容器（仅 enable_observer=True 时填充）
    obs_ctx = {
        "phase_stack": [],
        "cur_turn_idx": 0,
        "cur_turn_deltas": None,
        "cur_rebel_eid": None,
        "cur_rebel_is_xuanda": False,
        "in_forced_rukou": False,
        "in_forced_arrears": False,
    }
    turn_summaries: list[dict] = []
    turn_random_events: list[str] = []
    turn_random_detail: list[dict] = []
    turn_accounting: list[dict] = []
    cases_map: dict[str, dict] = {}
    abm_create_events: list[dict] = []
    abm_merge_signals: list[dict] = []
    abm_calm_signals: list[dict] = []
    e10_short_circuit_turns: list[dict] = []
    intervention_record: dict = {}
    first_deficit_turn: int | None = None
    arrears_count = 0
    rukou_count = 0
    raid_expire_count = 0
    raid_upgrade_settled_count = 0
    nan_inf_violations: list[str] = []
    bounds_violations: list[str] = []

    def _guarded_call_model(*cm_args, **cm_kwargs):
        label = cm_kwargs.get("label") if "label" in cm_kwargs else (cm_args[3] if len(cm_args) > 3 else "?")
        g5_ctx["python_model_call_attempts"] += 1
        g5_ctx["model_call_traces"].append(f"play.call_model(label={label!r})")
        if block_model_calls:
            raise ModelCallBlockedError(f"G5 禁止在诊断分支调用真实模型入口 play.call_model(label={label!r})")
        return orig_play_call_model(*cm_args, **cm_kwargs)

    def _blocked_sock_connect(sock_self, *s_args, **s_kwargs):
        g5_ctx["network_block_attempts"] += 1
        raise ModelCallBlockedError(f"G5 禁止 socket.connect 网络访问: {s_args!r}")

    def _blocked_create_conn(*s_args, **s_kwargs):
        g5_ctx["network_block_attempts"] += 1
        raise ModelCallBlockedError(f"G5 禁止 socket.create_connection 网络访问: {s_args!r}")

    def _is_allowed_trial_cmd(cmd) -> bool:
        return (
            isinstance(cmd, (list, tuple))
            and len(cmd) >= 4
            and os.path.abspath(str(cmd[0])) == os.path.abspath(sys.executable)
            and os.path.abspath(str(cmd[1])) == os.path.join(sim_here, "sim.py")
            and "play" not in cmd
            and "--world" in cmd
        )

    def _blocked_subproc_run(*p_args, **p_kwargs):
        cmd = p_args[0] if p_args else p_kwargs.get("args")
        if _is_allowed_trial_cmd(cmd):
            return orig_subproc_run(*p_args, **p_kwargs)
        g5_ctx["subprocess_block_attempts"] += 1
        raise ModelCallBlockedError(f"G5 禁止外部子进程 run: {p_args[:1]!r}")

    def _make_guarded_popen():
        class _GuardedPopen(orig_subproc_popen):
            def __init__(self, *p_args, **p_kwargs):
                cmd = p_args[0] if p_args else p_kwargs.get("args")
                if _is_allowed_trial_cmd(cmd):
                    super().__init__(*p_args, **p_kwargs)
                    return
                g5_ctx["subprocess_block_attempts"] += 1
                raise ModelCallBlockedError(f"G5 禁止外部子进程 Popen: {p_args[:1]!r}")
        return _GuardedPopen

    _BlockedPopen = _make_guarded_popen()

    def _new_turn_deltas():
        return {
            "abm_dmin": 0,
            "local_rebel_xuanda": 0,
            "local_rebel_by_case": collections.defaultdict(int),
            "national_rebel": 0,
            "rukou_local": 0,
            "rukou_national": 0,
            "arrears": 0,
            "raid_expire": 0,
            "chubing": 0,
            "zhenzai": 0,
            "random_event": 0,
            "other": 0,
            "other_detail": [],
        }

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
            print(
                "● %s［%d级·%s·%s］%s%s"
                % (o["id"], o.get("lvl", 0), auto.LVL_CN.get(o.get("lvl", 0), ""), o.get("身份", "主办"), o.get("text", ""), co_str)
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

    def _ensure_case(eid: str, title: str, birth_turn: int, birth_source: str, src_val):
        if eid not in cases_map:
            cases_map[eid] = {
                "id": eid,
                "t": title,
                "birth_turn": birth_turn,
                "birth_source": birth_source,
                "birth_src": src_val,
                "src_at_end": src_val,
                "src_changes": [],
                "first_active_turn": birth_turn,
                "last_active_turn": birth_turn,
                "closed_by": None,
                "ticks": [],
            }
        return cases_map[eid]

    # ---------- 锁定组合 + 可选 E10 边际隔离 + 可选观测包装 ----------
    def hooked_eff(w, k, v, notes=None):
        # E10 边际隔离：仅在条件满足时短接 rebel_tick 对宣大单次 -1
        if combo_ctx["e10_short_circuit_active"] and k == "min:宣大" and v == -1:
            return

        # 锁定边患组合（平衡与 ABM 同开）
        adj_v = v
        if w.get("bal") and w.get("abm"):
            if combo_ctx["in_rukou"] and k == "beilu" and v == -10:
                adj_v = -35
            elif combo_ctx["in_raid_expire"] and k == "min:宣大" and v == -5:
                adj_v = -1

        if not enable_observer or obs_ctx["cur_turn_deltas"] is None or k not in ("min:宣大", "minxin"):
            return orig_eff(w, k, adj_v, notes)

        m_before = int(w["prov"]["宣大"]["min"])
        res = orig_eff(w, k, adj_v, notes)
        m_after = int(w["prov"]["宣大"]["min"])
        dm = m_after - m_before
        td = obs_ctx["cur_turn_deltas"]
        top_phase = obs_ctx["phase_stack"][-1] if obs_ctx["phase_stack"] else "unknown"

        if top_phase == "rebel_tick":
            if obs_ctx["cur_rebel_is_xuanda"] and k == "min:宣大":
                td["local_rebel_xuanda"] += dm
                td["local_rebel_by_case"][obs_ctx["cur_rebel_eid"]] += dm
            elif k == "minxin":
                td["national_rebel"] += dm
            else:
                td["other"] += dm
                td["other_detail"].append({"phase": top_phase, "k": k, "dm": dm})
        elif top_phase == "forced_events":
            if k == "min:宣大" and adj_v == -10:
                td["rukou_local"] += dm
            elif k == "minxin" and adj_v == -1:
                td["rukou_national"] += dm
            elif k == "min:宣大" and adj_v == -5:
                td["arrears"] += dm
            else:
                td["other"] += dm
                td["other_detail"].append({"phase": top_phase, "k": k, "v": adj_v, "dm": dm})
        elif top_phase == "settle_raid":
            td["raid_expire"] += dm
        elif top_phase == "do_chubing":
            td["chubing"] += dm
        elif top_phase == "do_zhenzai":
            td["zhenzai"] += dm
        elif top_phase == "random_event":
            td["random_event"] += dm
        else:
            td["other"] += dm
            td["other_detail"].append({"phase": top_phase, "k": k, "v": adj_v, "dm": dm})
        return res

    def hooked_abm_step(w, notes):
        ab = orig_abm_step(w, notes)
        if inject_g3_oob_turn is not None and int(w["turn"]) == inject_g3_oob_turn:
            if isinstance(w.get("soc"), dict) and isinstance(w["soc"].get("饥"), list) and len(w["soc"]["饥"]) >= 3:
                w["soc"]["饥"][2] = 101.0
        if enable_observer and obs_ctx["cur_turn_deltas"] is not None and ab is not None and "宣大" in ab.get("dmin", {}):
            # sim.settle 第 659 行直接写 p["min"] = clamp(p["min"] + ab["dmin"][n])，其间无其他民心改写
            m_before = int(w["prov"]["宣大"]["min"])
            m_after = sim.clamp(m_before + int(ab["dmin"]["宣大"]))
            obs_ctx["cur_turn_deltas"]["abm_dmin"] += (m_after - m_before)
        return ab

    def hooked_abm_writeback(w, ab, notes):
        if not enable_observer:
            return orig_abm_writeback(w, ab, notes)
        t_cur = int(w["turn"])
        # 观测前记录宣大在办民变状态
        old_xd = sim.find_ev(w, "宣大民变", ("rebel",))
        old_snap = dict(old_xd) if old_xd is not None else None
        calm_has_xd = "宣大" in (ab.get("calm") or [])
        rebel_xd_items = [rb for rb in (ab.get("rebel") or []) if rb.get("prov") == "宣大"]

        res = orig_abm_writeback(w, ab, notes)

        new_xd = sim.find_ev(w, "宣大民变", ("rebel",))
        if calm_has_xd:
            removed = (old_snap is not None) and (new_xd is None)
            abm_calm_signals.append({
                "turn": t_cur,
                "hit_eid": old_snap["id"] if old_snap else None,
                "hit_src": old_snap.get("src") if old_snap else None,
                "removed": removed,
            })
            if removed and old_snap["id"] in cases_map:
                cases_map[old_snap["id"]]["closed_by"] = {"turn": t_cur, "reason": "abm_calm"}

        for rb in rebel_xd_items:
            if old_snap is not None and new_xd is not None and new_xd["id"] == old_snap["id"]:
                c_rec = _ensure_case(new_xd["id"], new_xd["t"], t_cur, "unknown", new_xd.get("src"))
                s_before = int(old_snap["s"])
                s_after = int(new_xd["s"])
                abm_merge_signals.append({
                    "turn": t_cur,
                    "eid": new_xd["id"],
                    "kou": rb["kou"],
                    "s_before": s_before,
                    "s_after": s_after,
                    "increased": s_after > s_before,
                    "capped_at_100": s_before >= 100 and s_after == 100,
                    "src_before": old_snap.get("src"),
                    "src_after": new_xd.get("src"),
                })
                if new_xd.get("src") != c_rec["src_at_end"]:
                    c_rec["src_changes"].append({"turn": t_cur, "old": c_rec["src_at_end"], "new": new_xd.get("src")})
                    c_rec["src_at_end"] = new_xd.get("src")
            elif old_snap is None and new_xd is not None:
                _ensure_case(new_xd["id"], new_xd["t"], t_cur, "abm_writeback", new_xd.get("src"))
                abm_create_events.append({
                    "turn": t_cur,
                    "eid": new_xd["id"],
                    "kou": rb["kou"],
                    "s": int(new_xd["s"]),
                    "src": new_xd.get("src"),
                })
        return res

    def hooked_rebel_tick(w, e, ab, notes, rank):
        t_cur = int(w["turn"])
        pv = next((n for n in w["prov"] if e["t"].startswith(n)), None)
        is_xd = (pv == "宣大")
        abm_pv = (ab is not None) and (pv in ab["dmin"])
        soc_luan_xd = float((w.get("soc") or {}).get("乱", [0.0, 0.0, 0.0])[2]) if is_xd else 0.0

        # E10 边际隔离判定：自首次确证 ABM 合并后的下一旬起，仅对 E10 且当旬 soc.乱[宣大]>0 时短接单次 -1
        do_short_circuit = (
            e10_isolate_after_merge_turn is not None
            and t_cur >= e10_isolate_after_merge_turn + 1
            and e["id"] == "E10"
            and is_xd
            and abm_pv
            and rank <= 2
            and e.get("src") != "ABM"
            and soc_luan_xd > 0.0
        )

        m_before = int(w["prov"]["宣大"]["min"])
        tc_before = float(w["tc"])
        s_before = int(e["s"])
        src_val = e.get("src")

        if enable_observer:
            obs_ctx["phase_stack"].append("rebel_tick")
            obs_ctx["cur_rebel_eid"] = e["id"]
            obs_ctx["cur_rebel_is_xuanda"] = is_xd
        if do_short_circuit:
            combo_ctx["e10_short_circuit_active"] = True
        try:
            res = orig_rebel_tick(w, e, ab, notes, rank)
        finally:
            combo_ctx["e10_short_circuit_active"] = False
            if enable_observer:
                obs_ctx["phase_stack"].pop()
                obs_ctx["cur_rebel_eid"] = None
                obs_ctx["cur_rebel_is_xuanda"] = False

        m_after = int(w["prov"]["宣大"]["min"])
        tc_after = float(w["tc"])
        s_after = int(e["s"])
        still_in = any(x["id"] == e["id"] for x in w["active"])

        if do_short_circuit:
            e10_short_circuit_turns.append({
                "turn": t_cur,
                "eid": e["id"],
                "rank": rank,
                "soc_luan_xd": soc_luan_xd,
                "xuanda_min": m_before,
                "s_before": s_before,
                "s_after": s_after,
                "tc_cost": round(tc_before - tc_after, 2),
            })

        if enable_observer and is_xd:
            c_rec = _ensure_case(e["id"], e["t"], t_cur, "unknown", src_val)
            c_rec["last_active_turn"] = t_cur
            c_rec["src_at_end"] = e.get("src")
            c_rec["ticks"].append({
                "turn": t_cur,
                "rank": rank,
                "s_before": s_before,
                "s_after": s_after,
                "src": src_val,
                "soc_luan_xd": soc_luan_xd,
                "actual_dmin_xuanda": m_after - m_before,
                "actual_tc_cost": round(tc_before - tc_after, 2),
                "short_circuited": do_short_circuit,
            })
            if not still_in:
                c_rec["closed_by"] = {"turn": t_cur, "reason": "rebel_tick_dispersed"}
        return res

    def hooked_settle(w, dice, notes):
        nonlocal raid_expire_count
        fl = w["flags"]
        raid_before = fl.get("raid")
        if raid_before == 1 and w.get("bal") and w.get("abm"):
            combo_ctx["in_raid_expire"] = True
            if enable_observer:
                obs_ctx["phase_stack"].append("settle_raid")
        try:
            res = orig_settle(w, dice, notes)
        finally:
            if combo_ctx["in_raid_expire"]:
                combo_ctx["in_raid_expire"] = False
                if enable_observer:
                    obs_ctx["phase_stack"].pop()
        if raid_before == 1 and w.get("bal") and w.get("abm"):
            for i, n in enumerate(notes):
                if n == "北虏扰边未应，宣大民心 −5":
                    notes[i] = "北虏扰边未应，宣大民心 −1"
                    raid_expire_count += 1
        return res

    def hooked_random_event(w, dice, notes):
        use_dice = combo_ctx["slot_dice"] if combo_ctx["slot_dice"] is not None else dice
        pre_beilu = int(w["beilu"])
        before_len = len(getattr(use_dice, "log", []))
        if enable_observer:
            obs_ctx["phase_stack"].append("random_event")
        try:
            out = orig_random_event(w, use_dice, notes)
        finally:
            if enable_observer:
                obs_ctx["phase_stack"].pop()
        after_log = list(getattr(use_dice, "log", []))[before_len:]
        if w.get("bal") and w.get("abm") and out.get("事件") == "北虏扰边":
            if pre_beilu < 80 and w["beilu"] >= 80 and w["flags"].get("raid") == 2:
                use_dice._raid_upgraded = (id(w), w["turn"])
        if use_dice is not dice:
            dice.log.extend(use_dice.log)
            use_dice.log.clear()
        turn_random_events.append(out.get("事件", "无事"))
        if enable_observer:
            turn_random_detail.append({
                "turn": int(w["turn"]),
                "d100": out.get("d100"),
                "event": out.get("事件"),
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
        old_xd = sim.find_ev(w, "宣大民变", ("rebel",)) if enable_observer else None
        if will_rukou:
            combo_ctx["in_rukou"] = True
        if enable_observer:
            obs_ctx["phase_stack"].append("forced_events")
        try:
            out = orig_forced_events(w, dice, notes)
        finally:
            combo_ctx["in_rukou"] = False
            if enable_observer:
                obs_ctx["phase_stack"].pop()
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
        if enable_observer and old_xd is None:
            new_xd = sim.find_ev(w, "宣大民变", ("rebel",))
            if new_xd is not None:
                _ensure_case(new_xd["id"], new_xd["t"], t_cur, "forced_events", new_xd.get("src"))
        return out

    def hooked_do_chubing(w, a, dice, notes):
        if combo_ctx["force_d20"] is not None and getattr(a, "target", None) == target_eid:
            combo_ctx["in_target_chubing"] = True
        if enable_observer:
            obs_ctx["phase_stack"].append("do_chubing")
        try:
            return orig_do_chubing(w, a, dice, notes)
        finally:
            combo_ctx["in_target_chubing"] = False
            if enable_observer:
                obs_ctx["phase_stack"].pop()

    def hooked_do_zhenzai(w, a, dice, notes):
        if enable_observer:
            obs_ctx["phase_stack"].append("do_zhenzai")
        try:
            return orig_do_zhenzai(w, a, dice, notes)
        finally:
            if enable_observer:
                obs_ctx["phase_stack"].pop()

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

        # 安装隔离钩子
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

        sim.eff = hooked_eff
        sim.settle = hooked_settle
        sim.rebel_tick = hooked_rebel_tick
        sim.abm_step = hooked_abm_step
        sim.abm_writeback = hooked_abm_writeback
        sim.random_event = hooked_random_event
        sim.forced_events = hooked_forced_events
        sim.do_chubing = hooked_do_chubing
        sim.do_zhenzai = hooked_do_zhenzai
        sim.HANDLERS["出兵"] = hooked_do_chubing
        sim.HANDLERS["赈灾"] = hooked_do_zhenzai
        sim.Dice.d = hooked_dice_d

        play_mod.PI = "/bin/false"
        if inject_g5_mode != "log_only":
            play_mod.call_model = _guarded_call_model
        if block_model_calls:
            socket.socket.connect = _blocked_sock_connect
            socket.create_connection = _blocked_create_conn
            subprocess.Popen = _BlockedPopen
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
            min_xd_start = int(w_start["prov"]["宣大"]["min"])
            if enable_observer:
                obs_ctx["cur_turn_idx"] = k
                obs_ctx["cur_turn_deltas"] = _new_turn_deltas()

            # 指定旬平叛奏章流程（上奏 -> 票拟 -> 批红 -> 准奏；随机事件用同槽空推进种子）
            if k == intervention_turn:
                if os.path.abspath(npz_path) in npz_mem_cache:
                    orig_soc_save(npz_mem_cache[os.path.abspath(npz_path)], npz_path)
                plan = f"act --type 出兵 --target {target_eid} --troops 2 --amount 4 --src 太仓 --actor 秦惊鸿"
                rc_z, zout, zerr = al._run_inproc_cli(
                    tmp_dir, "zou", "--who", "秦惊鸿", "--text", f"请平{target_eid}", "--plan", plan
                )
                if rc_z != 0:
                    raise RuntimeError(f"上奏失败: rc={rc_z} {zout} {zerr}")
                zeid = json.loads(zout)["上奏"]
                rc_p, pout, perr = al._run_inproc_cli(tmp_dir, "piao", zeid, "--who", "沈清漪", "--text", "拟准")
                if rc_p != 0:
                    raise RuntimeError(f"票拟失败: rc={rc_p} {pout} {perr}")
                rc_ph, phout, pherr = al._run_inproc_cli(tmp_dir, "pihong", zeid, "--who", "魏芷凝", "--text", "照拟")
                if rc_ph != 0:
                    raise RuntimeError(f"批红失败: rc={rc_ph} {phout} {pherr}")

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
                    "slot": slot,
                    "zou_id": zeid,
                    "target_eid": target_eid,
                    "pre_minxin": int(w_start["minxin"]),
                    "pre_xuanda_min": min_xd_start,
                    "pre_tc": float(w_start["tc"]),
                    "d20": cobj["判定"]["d20"],
                    "result": cobj["判定"]["结果"],
                    "dc": cobj["判定"]["DC"],
                    "total": cobj["判定"]["合计"],
                    "forced_messages": cobj.get("必发", []),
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
            if k < 5 and "饥" in soc_now and len(soc_now["饥"]) >= 3:
                g3_soc_ji_xd_trace.append({"turn_after": turn_now, "soc_ji_xd": soc_now["饥"][2]})

            if inject_g5_mode != "none" and k == 0:
                if inject_g5_mode != "log_only":
                    if getattr(play_mod.call_model, "__name__", "") != "_guarded_call_model":
                        raise RuntimeError("play.call_model 探针已被移除或失效")
                try:
                    rc_g5, _, _ = al._run_inproc_cli(tmp_dir, "play", "请拟定治河方略")
                    g5_ctx["injected_cli_rcs"].append(rc_g5)
                except ModelCallBlockedError as exc:
                    g5_ctx["blocked_exceptions"].append(str(exc))

            # 假 bot 应对（与 tools/abm_longrun.py 逐行同逻辑）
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
            min_xd_end = int(w_end_t["prov"]["宣大"]["min"])

            # 逐旬精简摘要（供无观测对照逐旬核对）
            turn_summaries.append({
                "turn": k,
                "post_turn": int(w_end_t["turn"]),
                "min_4": {p: int(w_end_t["prov"][p]["min"]) for p in PROVS4},
                "minxin": int(w_end_t["minxin"]),
                "tc": float(w_end_t["tc"]),
                "beilu": int(w_end_t["beilu"]),
                "soc_luan_xd": float((w_end_t.get("soc") or {}).get("乱", [0.0, 0.0, 0.0])[2]),
                "rebels": [
                    {"id": e["id"], "t": e["t"], "s": int(e["s"]), "src": e.get("src")}
                    for e in w_end_t["active"]
                    if e.get("k") == "rebel"
                ],
            })

            if enable_observer:
                td = obs_ctx["cur_turn_deltas"]
                total_dm = (
                    td["abm_dmin"]
                    + td["local_rebel_xuanda"]
                    + td["national_rebel"]
                    + td["rukou_local"]
                    + td["rukou_national"]
                    + td["arrears"]
                    + td["raid_expire"]
                    + td["chubing"]
                    + td["zhenzai"]
                    + td["random_event"]
                    + td["other"]
                )
                expected_end = min_xd_start + total_dm
                if expected_end != min_xd_end:
                    raise AssertionError(
                        f"第 {k} 旬核账未闭合: start={min_xd_start} + sum={total_dm} ({expected_end}) != end={min_xd_end} td={td}"
                    )
                turn_accounting.append({
                    "turn": k,
                    "min_start": min_xd_start,
                    "min_end": min_xd_end,
                    "net": min_xd_end - min_xd_start,
                    "tc_end": float(w_end_t["tc"]),
                    "abm_dmin": td["abm_dmin"],
                    "local_rebel_xuanda": td["local_rebel_xuanda"],
                    "local_rebel_by_case": dict(td["local_rebel_by_case"]),
                    "national_rebel": td["national_rebel"],
                    "rukou_local": td["rukou_local"],
                    "rukou_national": td["rukou_national"],
                    "arrears": td["arrears"],
                    "raid_expire": td["raid_expire"],
                    "chubing": td["chubing"],
                    "zhenzai": td["zhenzai"],
                    "random_event": td["random_event"],
                    "other": td["other"],
                })
                obs_ctx["cur_turn_deltas"] = None

        # 落盘最终 npz 并读取全部有效 J2 步
        if os.path.abspath(npz_path) in npz_mem_cache:
            orig_soc_save(npz_mem_cache[os.path.abspath(npz_path)], npz_path)
        w_end = json.load(open(os.path.join(tmp_dir, "world.json"), encoding="utf-8"))
        valid_steps = evlog.read_steps(tmp_dir, include_voided=False)
        by_id = {s["id"]: s for s in valid_steps}

        # G2–G5 硬门禁校验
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
        pi_here_added_rcs = [e.get("rc") for e in pi_here_entries_after[pi_here_before:]]
        pi_tmp_after = _count_pi_usage_lines(tmp_dir)
        pi_tmp_delta = pi_tmp_after - pi_tmp_before
        g5_attempt_total = (
            g5_ctx["python_model_call_attempts"]
            + g5_ctx["network_block_attempts"]
            + g5_ctx["subprocess_block_attempts"]
        )
        g5_zero_pass = (g5_attempt_total == 0) and (pi_here_delta == 0) and (pi_tmp_delta == 0)

        rejected_reasons: list[str] = []
        if not conservation_res["pass"]:
            rejected_reasons.append(f"G2_conservation(residual={conservation_res['residual_count']})")
        if not numeric_pass:
            rejected_reasons.append(f"G3_numeric_valid(bounds={bounds_violations[:5]}, nan_inf={nan_inf_violations[:3]}, dmin={step_dmin_violations[:3]})")
        if not spam_res["pass"]:
            rejected_reasons.append(f"G4_event_spam(max_streak={spam_res['max_consecutive_non_none']})")
        if not g5_zero_pass:
            rejected_reasons.append(
                f"G5_zero_model_calls(attempts={g5_ctx['python_model_call_attempts']}, "
                f"net={g5_ctx['network_block_attempts']}, subproc={g5_ctx['subprocess_block_attempts']}, "
                f"pi_here_delta={pi_here_delta}, pi_tmp_delta={pi_tmp_delta})"
            )
        if conservation_res["residual_count"] != 0 and conservation_res["pass"]:
            rejected_reasons.append(f"j2_residual_nonzero({conservation_res['residual_count']})")

        hard_gates = {
            "G2_conservation": conservation_res["pass"],
            "G3_numeric_valid": numeric_pass,
            "G4_event_spam": spam_res["pass"],
            "G5_zero_model_calls": g5_zero_pass,
            "j2_residual_count": conservation_res["residual_count"],
            "max_step_dmin": max_step_dmin,
            "max_event_streak": spam_res["max_consecutive_non_none"],
            "bounds_violations": bounds_violations[:10],
            "nan_inf_violations": nan_inf_violations[:10],
            "g3_soc_ji_xd_trace": g3_soc_ji_xd_trace,
            "play_pi_bound": play_mod.PI,
            "pi_usage_here_path": os.path.join(sim_here, "pi_usage.jsonl"),
            "pi_usage_here_before": pi_here_before,
            "pi_usage_here_after": pi_here_after,
            "pi_usage_here_delta": pi_here_delta,
            "pi_usage_here_added_rcs": pi_here_added_rcs,
            "pi_usage_world_delta": pi_tmp_delta,
            "python_model_call_attempts": g5_ctx["python_model_call_attempts"],
            "network_block_attempts": g5_ctx["network_block_attempts"],
            "subprocess_block_attempts": g5_ctx["subprocess_block_attempts"],
            "model_call_traces": g5_ctx["model_call_traces"],
            "blocked_exceptions": g5_ctx["blocked_exceptions"],
            "injected_cli_rcs": g5_ctx["injected_cli_rcs"],
            "block_model_calls": block_model_calls,
            "rejected_reasons": rejected_reasons,
            "all_pass": bool(conservation_res["pass"] and numeric_pass and spam_res["pass"] and g5_zero_pass and conservation_res["residual_count"] == 0),
        }
        if not hard_gates["all_pass"]:
            raise GateRejectionError(
                f"硬门禁拒绝 seed={seed}: {'; '.join(rejected_reasons)}",
                hard_gates,
            )

        # 关联 J2 出生步与首次 ABM 合并步
        cases_summary = []
        if enable_observer:
            active_end_ids = {e["id"] for e in w_end["active"] if e.get("k") == "rebel"}
            for eid, c in sorted(cases_map.items()):
                birth_step = next(
                    (s for s in valid_steps if s.get("k") in ("forced", "abm") and (s.get("d") or {}).get(f"active.{eid}.id") == [None, eid]),
                    None,
                )
                ticks = c["ticks"]
                y10_ticks = [x for x in ticks if x["turn"] >= y10_start]
                pre_def_ticks = [x for x in ticks if first_deficit_turn is None or x["turn"] < first_deficit_turn]
                post_def_ticks = [x for x in ticks if first_deficit_turn is not None and x["turn"] >= first_deficit_turn]
                cases_summary.append({
                    "id": eid,
                    "t": c["t"],
                    "birth_turn": c["birth_turn"],
                    "birth_source": c["birth_source"],
                    "birth_src": c["birth_src"],
                    "src_at_end": c["src_at_end"],
                    "src_changes": c["src_changes"],
                    "birth_j2_step": {
                        "id": birth_step["id"],
                        "turn": birth_step["turn"],
                        "k": birth_step["k"],
                        "cause": birth_step["cause"],
                        "cause_resolvable": all(cid in by_id for cid in (birth_step.get("cause") or [])),
                        "d_s": birth_step["d"].get(f"active.{eid}.s"),
                        "d_src": birth_step["d"].get(f"active.{eid}.src"),
                    } if birth_step else None,
                    "first_active_turn": c["first_active_turn"],
                    "last_active_turn": c["last_active_turn"],
                    "still_active_at_end": eid in active_end_ids,
                    "closed_by": c["closed_by"],
                    "total_tick_turns": len(ticks),
                    "total_actual_dmin_xuanda": sum(x["actual_dmin_xuanda"] for x in ticks),
                    "total_actual_tc_cost": round(sum(x["actual_tc_cost"] for x in ticks), 2),
                    "y10_tick_turns": len(y10_ticks),
                    "y10_ranks": sorted(set(x["rank"] for x in y10_ticks)),
                    "y10_actual_dmin_xuanda": sum(x["actual_dmin_xuanda"] for x in y10_ticks),
                    "y10_actual_tc_cost": round(sum(x["actual_tc_cost"] for x in y10_ticks), 2),
                    "pre_deficit_actual_dmin_xuanda": sum(x["actual_dmin_xuanda"] for x in pre_def_ticks),
                    "pre_deficit_actual_tc_cost": round(sum(x["actual_tc_cost"] for x in pre_def_ticks), 2),
                    "post_deficit_actual_dmin_xuanda": sum(x["actual_dmin_xuanda"] for x in post_def_ticks),
                    "post_deficit_actual_tc_cost": round(sum(x["actual_tc_cost"] for x in post_def_ticks), 2),
                    "rank_histogram": dict(collections.Counter(x["rank"] for x in ticks)),
                    "first_5_ticks": ticks[:5],
                    "y10_first_5_ticks": y10_ticks[:5],
                })

            # 关联首次 ABM 合并步 J2
            first_abm_merge = None
            if abm_merge_signals:
                fm = abm_merge_signals[0]
                fm_step = next(
                    (s for s in valid_steps if s.get("k") == "abm" and s.get("turn") == fm["turn"] and f"active.{fm['eid']}.s" in (s.get("d") or {})),
                    None,
                )
                first_abm_merge = dict(fm)
                if fm_step:
                    first_abm_merge["j2_step"] = {
                        "id": fm_step["id"],
                        "turn": fm_step["turn"],
                        "k": fm_step["k"],
                        "note": fm_step.get("note"),
                        "cause": fm_step["cause"],
                        "cause_resolvable": all(cid in by_id for cid in (fm_step.get("cause") or [])),
                        "d_s": fm_step["d"].get(f"active.{fm['eid']}.s"),
                        "d_src": fm_step["d"].get(f"active.{fm['eid']}.src"),
                    }
            fm_turn = first_abm_merge["turn"] if first_abm_merge else None
            calm_after_fm = [x for x in abm_calm_signals if fm_turn is not None and x["turn"] >= fm_turn]
            abm_signals_summary = {
                "observation_range_turns": [0, total_turns - 1],
                "abm_create_count": len(abm_create_events),
                "abm_create_events": abm_create_events,
                "abm_merge_total_count": len(abm_merge_signals),
                "abm_merge_increased_count": sum(1 for x in abm_merge_signals if x["increased"]),
                "abm_merge_capped_100_count": sum(1 for x in abm_merge_signals if x["capped_at_100"]),
                "first_abm_merge": first_abm_merge,
                "abm_calm_total_count_360": len(abm_calm_signals),
                "abm_calm_after_first_merge_count": len(calm_after_fm),
                "abm_calm_after_first_merge_range": [fm_turn, total_turns - 1] if fm_turn is not None else None,
                "abm_calm_events": abm_calm_signals[:10],
            }
        else:
            abm_signals_summary = None

        # 汇总核账（全期 / 末年 / 亏空前后）
        def _agg_acc(rows):
            if not rows:
                return None
            keys = ("abm_dmin", "local_rebel_xuanda", "national_rebel", "rukou_local", "rukou_national", "arrears", "raid_expire", "chubing", "zhenzai", "random_event", "other")
            by_case = collections.defaultdict(int)
            for r in rows:
                for cid, val in r["local_rebel_by_case"].items():
                    by_case[cid] += val
            totals = {k: sum(r[k] for r in rows) for k in keys}
            net_sum = sum(totals.values())
            actual_net = rows[-1]["min_end"] - rows[0]["min_start"]
            assert net_sum == actual_net, f"区间核账不闭合: {net_sum} != {actual_net}"
            return {
                "turn_range": [rows[0]["turn"], rows[-1]["turn"]],
                "turns_count": len(rows),
                "min_start": rows[0]["min_start"],
                "min_end": rows[-1]["min_end"],
                "net_change": actual_net,
                "items": totals,
                "local_rebel_by_case": dict(by_case),
                "closed_exact": True,
            }

        accounting_summary = None
        if enable_observer:
            y10_rows = [r for r in turn_accounting if r["turn"] >= y10_start]
            pre_def_rows = [r for r in turn_accounting if first_deficit_turn is None or r["turn"] < first_deficit_turn]
            post_def_rows = [r for r in turn_accounting if first_deficit_turn is not None and r["turn"] >= first_deficit_turn]
            accounting_summary = {
                "full_360": _agg_acc(turn_accounting),
                "year10_324_359": _agg_acc(y10_rows),
                "pre_deficit": _agg_acc(pre_def_rows),
                "post_deficit": _agg_acc(post_def_rows),
                "year10_per_turn": y10_rows,
            }

        return {
            "seed": seed,
            "years": years,
            "turns": total_turns,
            "elapsed_sec": round(time.perf_counter() - t0, 2),
            "enable_observer": enable_observer,
            "e10_isolate_after_merge_turn": e10_isolate_after_merge_turn,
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
                "active_rebels_end": [
                    {"id": e["id"], "t": e["t"], "s": int(e["s"]), "src": e.get("src")}
                    for e in w_end["active"]
                    if e.get("k") == "rebel"
                ],
                "world_digest_no_wallclock": _world_digest(w_end),
            },
            "hard_gates": hard_gates,
            "cases": cases_summary,
            "abm_signals": abm_signals_summary,
            "accounting": accounting_summary,
            "e10_short_circuit": {
                "count": len(e10_short_circuit_turns),
                "first_5": e10_short_circuit_turns[:5],
                "last_5": e10_short_circuit_turns[-5:],
            } if e10_isolate_after_merge_turn is not None else None,
            "_turn_summaries": turn_summaries,
            "_turn_random_detail": turn_random_detail,
            "_j2_steps": valid_steps,
        }
    finally:
        sim.INIT = orig_sim_init
        sim.eff = orig_eff
        sim.settle = orig_settle
        sim.rebel_tick = orig_rebel_tick
        sim.abm_step = orig_abm_step
        sim.abm_writeback = orig_abm_writeback
        sim.random_event = orig_random_event
        sim.forced_events = orig_forced_events
        sim.do_chubing = orig_do_chubing
        sim.do_zhenzai = orig_do_zhenzai
        sim.close_events = orig_close_events
        sim.HANDLERS["出兵"] = orig_handlers_cb
        sim.HANDLERS["赈灾"] = orig_handlers_zz
        sim.Dice.d = orig_dice_d
        auto.today = orig_today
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


def _compare_pair_steps_and_random(base_res: dict, alt_res: dict) -> dict:
    """比较两支 360 旬轨迹的同槽随机输入（d100/事件/分支/骰）及首个改写 J2 步。"""
    b_rnd, a_rnd = base_res["_turn_random_detail"], alt_res["_turn_random_detail"]
    first_rand_mismatch = None
    if len(b_rnd) != 360 or len(a_rnd) != 360:
        first_rand_mismatch = {"reason": "length_mismatch", "base_len": len(b_rnd), "alt_len": len(a_rnd)}
    else:
        for i in range(360):
            br, ar = b_rnd[i], a_rnd[i]
            if (
                br["turn"] != i or ar["turn"] != i
                or br["d100"] != ar["d100"]
                or br["event"] != ar["event"]
                or br["prov"] != ar["prov"]
                or br["beike"] != ar["beike"]
                or br["rand_dice"] != ar["rand_dice"]
            ):
                first_rand_mismatch = {"turn": i, "base": br, "alt": ar}
                break

    b_steps, a_steps = base_res["_j2_steps"], alt_res["_j2_steps"]
    a_by_id = {s["id"]: s for s in a_steps}
    first_j2_diff = None
    for i in range(min(len(b_steps), len(a_steps))):
        bs, as_ = b_steps[i], a_steps[i]
        bd = {k: v for k, v in (bs.get("d") or {}).items() if k != "auto.last_adv.at"}
        ad = {k: v for k, v in (as_.get("d") or {}).items() if k != "auto.last_adv.at"}
        if bs.get("k") != as_.get("k") or bd != ad:
            diff_keys = sorted(set(bd.keys()) ^ set(ad.keys()))
            for k in sorted(set(bd.keys()) & set(ad.keys())):
                if bd[k] != ad[k]:
                    diff_keys.append(k)
            first_j2_diff = {
                "step_index": i,
                "turn": bs.get("turn"),
                "base_step": {
                    "id": bs["id"], "k": bs["k"], "note": bs.get("note"),
                    "d_diff": {k: bd.get(k) for k in diff_keys},
                },
                "alt_step": {
                    "id": as_["id"], "k": as_["k"], "note": as_.get("note"),
                    "cause": as_.get("cause"),
                    "cause_resolvable": all(c in a_by_id for c in (as_.get("cause") or [])),
                    "d_diff": {k: ad.get(k) for k in diff_keys},
                },
                "diff_keys": sorted(set(diff_keys)),
            }
            break

    return {
        "random_aligned_360": first_rand_mismatch is None,
        "first_random_mismatch": first_rand_mismatch,
        "first_j2_diff": first_j2_diff,
        "xuanda_min_diff": alt_res["end_summary"]["min_4region"]["宣大"] - base_res["end_summary"]["min_4region"]["宣大"],
        "tc_diff": round(alt_res["end_summary"]["tc"] - base_res["end_summary"]["tc"], 2),
        "e10_dmin_diff": (
            alt_res["accounting"]["full_360"]["local_rebel_by_case"].get("E10", 0)
            - base_res["accounting"]["full_360"]["local_rebel_by_case"].get("E10", 0)
        ),
    }


def _strip_private(d: dict) -> dict:
    return {k: v for k, v in d.items() if not k.startswith("_")}


def _prepare_isolated_engine_copy(src_engine_dir: str) -> str:
    """将规则工作区关键 Python 文件与 tools/ 拷贝至临时隔离目录，用于无副作用测试真实 pi_usage.jsonl 写入。"""
    src = os.path.abspath(src_engine_dir)
    dst = tempfile.mkdtemp(prefix="xchao-iso-engine-")
    for fn in os.listdir(src):
        fp = os.path.join(src, fn)
        if fn.endswith(".py") and os.path.isfile(fp):
            shutil.copy2(fp, os.path.join(dst, fn))
    for sub in ("api", "tools"):
        sp = os.path.join(src, sub)
        if os.path.isdir(sp):
            shutil.copytree(sp, os.path.join(dst, sub), ignore=shutil.ignore_patterns("__pycache__", "*.pyc"))
    return dst


def run_neg_tests(engine_dir: str) -> dict:
    """运行独立的 G3 与 G5 负例验证，实跑各分支子进程并核对原始非零退出码与拒绝原因。"""
    script_path = os.path.abspath(__file__)
    engine_abs = os.path.abspath(engine_dir)
    neg_out: dict = {}

    def _run_sub(sub_engine: str, extra_args: list[str], extra_env: dict[str, str] | None = None) -> tuple[int, dict, str]:
        tmp_json = tempfile.mktemp(prefix="xchao-neg-", suffix=".json")
        cmd = [sys.executable, "-B", "-u", script_path, "--engine-dir", sub_engine] + extra_args + ["--out", tmp_json]
        sub_env = os.environ.copy()
        if extra_env:
            sub_env.update(extra_env)
        proc = subprocess.run(cmd, cwd=engine_abs, env=sub_env, capture_output=True, text=True)
        payload = json.load(open(tmp_json, encoding="utf-8")) if os.path.isfile(tmp_json) else {}
        if os.path.isfile(tmp_json):
            os.remove(tmp_json)
        return proc.returncode, payload, (proc.stdout or "") + "\n" + (proc.stderr or "")

    # 1. G3 负例：第 0 旬向 world.soc.饥[2] 写入 101.0 实际落盘、次旬自然恢复，必须在当旬由 G3 拒绝
    print("  [NEG-G3] 注入第 0 旬 world.soc.饥[宣大]=101.0（次旬自然恢复）...")
    rc_g3, data_g3, log_g3 = _run_sub(engine_abs, ["--mode", "h1", "--max-turns", "3", "--inject-g3-oob"])
    assert rc_g3 == 1, f"G3 负例预期退出码 1，实得 {rc_g3}\n{log_g3}"
    hg_g3 = data_g3["rejected_branch"]["hard_gates"]
    trace_g3 = hg_g3["g3_soc_ji_xd_trace"]
    assert not hg_g3["G3_numeric_valid"] and not hg_g3["all_pass"], hg_g3
    assert any("soc.饥[宣大]=101.0" in x for x in hg_g3["bounds_violations"]), hg_g3
    assert trace_g3[0]["soc_ji_xd"] == 101.0 and trace_g3[1]["soc_ji_xd"] <= 100.0, trace_g3
    neg_out["neg_g3_soc_ji_oob"] = {
        "exit_code": rc_g3,
        "G3_numeric_valid": hg_g3["G3_numeric_valid"],
        "bounds_violations": hg_g3["bounds_violations"],
        "soc_ji_xd_trace": trace_g3,
        "rejected_reasons": hg_g3["rejected_reasons"],
        "pass": True,
    }
    print(f"    PASS: exit={rc_g3}, trace={trace_g3}, reason={hg_g3['rejected_reasons']}")

    # 2. G5 负例 A：四个实际运行分支分别注入 1 次 play 入口调用（进程内计数与阻断，无日志同样拒绝）
    branch_cases = (
        ("h1", ["--mode", "h1", "--max-turns", "3", "--inject-g5-call", "blocked"]),
        ("h1-no-obs", ["--mode", "h1-no-obs", "--max-turns", "3", "--inject-g5-call", "blocked"]),
        ("h2", ["--mode", "h2", "--max-turns", "3", "--inject-g5-call", "blocked"]),
        ("e10", ["--mode", "e10", "--max-turns", "60", "--inject-g5-call", "blocked"]),
    )
    neg_g5_branches: dict = {}
    for bname, bargs in branch_cases:
        print(f"  [NEG-G5/{bname}] 注入真实 play 入口调用（进程内计数+阻断）...")
        rc_b, data_b, log_b = _run_sub(engine_abs, bargs)
        assert rc_b == 1, f"G5 {bname} 负例预期退出码 1，实得 {rc_b}\n{log_b}"
        hg_b = data_b["rejected_branch"]["hard_gates"]
        assert not hg_b["G5_zero_model_calls"] and not hg_b["all_pass"], hg_b
        assert hg_b["python_model_call_attempts"] >= 1, hg_b
        neg_g5_branches[bname] = {
            "exit_code": rc_b,
            "G5_zero_model_calls": hg_b["G5_zero_model_calls"],
            "python_model_call_attempts": hg_b["python_model_call_attempts"],
            "pi_usage_here_delta": hg_b["pi_usage_here_delta"],
            "model_call_traces": hg_b["model_call_traces"],
            "rejected_reasons": hg_b["rejected_reasons"],
            "pass": True,
        }
        print(f"    PASS: exit={rc_b}, attempts={hg_b['python_model_call_attempts']}, delta={hg_b['pi_usage_here_delta']}")
    neg_out["neg_g5_all_branches_blocked"] = neg_g5_branches

    # 3. G5 负例 B：以写本地标记并退出 21 的无网络本地替身作为继承的 XCHAO_PI，分别在独立隔离规则副本运行 real_entry 与 log_only
    decoy_dir = tempfile.mkdtemp(prefix="xchao-decoy-pi-")
    iso_re = _prepare_isolated_engine_copy(engine_abs)
    iso_lo = _prepare_isolated_engine_copy(engine_abs)
    try:
        marker_path = os.path.join(decoy_dir, "decoy_invoked.log")
        decoy_path = os.path.join(decoy_dir, "decoy_pi.py")
        with open(decoy_path, "w", encoding="utf-8") as f:
            f.write(
                f"#!{sys.executable}\n"
                "import sys\n"
                f"with open({marker_path!r}, 'a', encoding='utf-8') as mf:\n"
                "    mf.write('invoked\\n')\n"
                "sys.exit(21)\n"
            )
        os.chmod(decoy_path, 0o755)
        decoy_env = {"XCHAO_PI": decoy_path}

        print("  [NEG-G5/real_entry] 继承本地退出-21 替身下运行隔离规则副本（须始终只用 /bin/false）...")
        rc_re, data_re, log_re = _run_sub(iso_re, ["--mode", "h1", "--max-turns", "3", "--inject-g5-call", "real_entry"], extra_env=decoy_env)
        assert rc_re == 1, f"G5 real_entry 负例预期退出码 1，实得 {rc_re}\n{log_re}"
        hg_re = data_re["rejected_branch"]["hard_gates"]
        re_entries = _read_pi_usage_entries(iso_re)
        re_rcs = [e.get("rc") for e in re_entries]
        assert not os.path.exists(marker_path), "替身被启动，违反 /bin/false 强制隔离"
        assert hg_re["play_pi_bound"] == "/bin/false" and not hg_re["G5_zero_model_calls"], hg_re
        assert hg_re["pi_usage_here_delta"] == 2 and len(re_entries) == 2 and re_rcs == [1, 1], (hg_re, re_entries)
        assert hg_re["python_model_call_attempts"] == 1, hg_re

        print("  [NEG-G5/log_only] 继承本地退出-21 替身下绕过符号包装运行隔离规则副本...")
        rc_lo, data_lo, log_lo = _run_sub(iso_lo, ["--mode", "h1", "--max-turns", "3", "--inject-g5-call", "log_only"], extra_env=decoy_env)
        assert rc_lo == 1, f"G5 log_only 负例预期退出码 1，实得 {rc_lo}\n{log_lo}"
        hg_lo = data_lo["rejected_branch"]["hard_gates"]
        lo_entries = _read_pi_usage_entries(iso_lo)
        lo_rcs = [e.get("rc") for e in lo_entries]
        assert not os.path.exists(marker_path), "替身被启动，违反 /bin/false 强制隔离"
        assert hg_lo["play_pi_bound"] == "/bin/false" and not hg_lo["G5_zero_model_calls"], hg_lo
        assert hg_lo["pi_usage_here_delta"] == 2 and len(lo_entries) == 2 and lo_rcs == [1, 1], (hg_lo, lo_entries)
        assert hg_lo["python_model_call_attempts"] == 0, hg_lo

        decoy_invocations = sum(1 for _ in open(marker_path, encoding="utf-8")) if os.path.isfile(marker_path) else 0
        neg_out["neg_g5_isolated_here_pi_usage"] = {
            "inherited_decoy_exit_code": 21,
            "decoy_invocations": decoy_invocations,
            "forced_play_pi": "/bin/false",
            "real_entry_with_probe": {
                "exit_code": rc_re,
                "G5_zero_model_calls": hg_re["G5_zero_model_calls"],
                "python_model_call_attempts": hg_re["python_model_call_attempts"],
                "pi_usage_here_delta": hg_re["pi_usage_here_delta"],
                "pi_usage_added_rcs": re_rcs,
                "injected_cli_rcs": hg_re["injected_cli_rcs"],
                "rejected_reasons": hg_re["rejected_reasons"],
                "pass": True,
            },
            "log_only_without_symbol_probe": {
                "exit_code": rc_lo,
                "G5_zero_model_calls": hg_lo["G5_zero_model_calls"],
                "python_model_call_attempts": hg_lo["python_model_call_attempts"],
                "pi_usage_here_delta": hg_lo["pi_usage_here_delta"],
                "pi_usage_added_rcs": lo_rcs,
                "injected_cli_rcs": hg_lo["injected_cli_rcs"],
                "rejected_reasons": hg_lo["rejected_reasons"],
                "pass": True,
            },
        }
        print(
            f"    PASS: decoy_invocations={decoy_invocations}; "
            f"real_entry(exit={rc_re}, delta=2, rcs={re_rcs}); log_only(exit={rc_lo}, delta=2, rcs={lo_rcs})"
        )
    finally:
        shutil.rmtree(decoy_dir, ignore_errors=True)
        shutil.rmtree(iso_re, ignore_errors=True)
        shutil.rmtree(iso_lo, ignore_errors=True)

    return neg_out


def main():
    os.environ["XCHAO_EVLOG_STRICT"] = "1"
    os.environ["XCHAO_PI"] = "/bin/false"
    parser = argparse.ArgumentParser(description="宣大地方民变来源与恢复只读诊断驱动")
    parser.add_argument("--engine-dir", default=REPO_ROOT_DEFAULT, help="规则仓库工作区目录")
    parser.add_argument(
        "--mode",
        choices=("all", "fixtures", "observer", "h1", "h1-no-obs", "h2", "e10", "neg-g3", "neg-g5", "neg-tests"),
        default="all",
    )
    parser.add_argument("--max-turns", type=int, default=None, help="限制推进旬数（用于短程负例验证）")
    parser.add_argument("--inject-g3-oob", action="store_true", help="第 0 旬写入 world.soc.饥[宣大]=101.0 落盘越界负例")
    parser.add_argument(
        "--inject-g5-call",
        choices=("none", "blocked", "real_entry", "log_only"),
        default="none",
        help="注入一次真实 play 模型入口调用负例",
    )
    parser.add_argument("--out", default="", help="输出脱敏 JSON 路径")
    args = parser.parse_args()

    engine_abs = os.path.abspath(args.engine_dir)
    if args.inject_g5_call in ("real_entry", "log_only") and os.path.exists(os.path.join(engine_abs, ".git")):
        raise SystemExit("安全边界：real_entry/log_only 会向 sim.HERE 写入 pi_usage.jsonl，请通过隔离副本目录或 --mode neg-tests 运行")

    out: dict = {
        "engine_dir": engine_abs,
        "python_version": sys.version.split()[0],
    }
    import numpy as np
    out["numpy_version"] = np.__version__

    g3_oob_turn = 0 if (args.inject_g3_oob or args.mode == "neg-g3") else None
    g5_mode = "blocked" if (args.mode == "neg-g5" and args.inject_g5_call == "none") else args.inject_g5_call
    block_calls = g5_mode not in ("real_entry", "log_only")
    max_turns_eff = args.max_turns
    if max_turns_eff is None and args.mode in ("neg-g3", "neg-g5"):
        max_turns_eff = 3

    def _write_out():
        if args.out:
            os.makedirs(os.path.dirname(os.path.abspath(args.out)), exist_ok=True)
            with open(args.out, "w", encoding="utf-8") as f:
                json.dump(out, f, ensure_ascii=False, indent=2)

    try:
        if args.mode == "neg-tests":
            print("[NEG-TESTS] 运行独立 G3 与 G5 负例套件...")
            out["neg_tests"] = run_neg_tests(engine_abs)
            _write_out()
            if args.out:
                print(f"[DONE] 结果已写入 {args.out}")
            return

        if args.mode in ("all", "fixtures"):
            print("[1/5] 运行两个短程最小边界夹具...")
            out["fixtures"] = run_short_fixtures(engine_abs)
            print("  夹具 1 (ABM独立立案): PASS | 夹具 2 (必发案ABM合并): PASS")

        h1_obs = None
        if args.mode in ("all", "observer", "h1", "e10", "neg-g3", "neg-g5"):
            turns_lbl = max_turns_eff or 360
            h1_inject_g3 = g3_oob_turn if args.mode != "e10" else None
            h1_inject_g5 = g5_mode if args.mode != "e10" else "none"
            h1_block_calls = block_calls if args.mode != "e10" else True
            print(f"[2/5] 运行 h1 (20261129-h1 自然胜, 带观测探针, {turns_lbl} 旬)...")
            h1_obs = run_branch(
                engine_abs, "20261129-h1", 51, "E08", years=10, force_d20=None, enable_observer=True,
                max_turns=max_turns_eff, inject_g3_oob_turn=h1_inject_g3, inject_g5_mode=h1_inject_g5, block_model_calls=h1_block_calls,
            )
            out["h1_natural_win"] = _strip_private(h1_obs)
            es = h1_obs["end_summary"]
            print(
                f"  h1 完成 ({h1_obs['elapsed_sec']}s): 4地区={es['min_4region']} tc={es['tc']} 欠饷={es['arrears_count']} "
                f"G2-G5={h1_obs['hard_gates']['all_pass']} res={h1_obs['hard_gates']['j2_residual_count']}"
            )

        if args.mode == "h1-no-obs":
            turns_lbl = max_turns_eff or 360
            print(f"[3/5] 运行 h1 无观测探针 ({turns_lbl} 旬)...")
            h1_no_obs = run_branch(
                engine_abs, "20261129-h1", 51, "E08", years=10, force_d20=None, enable_observer=False,
                max_turns=max_turns_eff, inject_g3_oob_turn=g3_oob_turn, inject_g5_mode=g5_mode, block_model_calls=block_calls,
            )
            out["h1_no_observer"] = _strip_private(h1_no_obs)

        if args.mode in ("all", "observer"):
            print("[3/5] 运行 h1 无观测探针同档逐旬对照 (360 旬)...")
            h1_no_obs = run_branch(engine_abs, "20261129-h1", 51, "E08", years=10, force_d20=None, enable_observer=False)
            first_obs_diff = None
            for i in range(360):
                if h1_obs["_turn_summaries"][i] != h1_no_obs["_turn_summaries"][i]:
                    first_obs_diff = {"turn": i, "with_obs": h1_obs["_turn_summaries"][i], "no_obs": h1_no_obs["_turn_summaries"][i]}
                    break
            same_digest = (
                h1_obs["end_summary"]["world_digest_no_wallclock"]
                == h1_no_obs["end_summary"]["world_digest_no_wallclock"]
            )
            assert first_obs_diff is None and same_digest, f"观测器引入变化: diff={first_obs_diff} same_digest={same_digest}"
            out["observer_equivalence"] = {
                "turns_checked": 360,
                "per_turn_identical": first_obs_diff is None,
                "final_world_digest_identical": same_digest,
                "world_digest_no_wallclock": h1_no_obs["end_summary"]["world_digest_no_wallclock"],
                "no_obs_hard_gates": h1_no_obs["hard_gates"],
            }
            print(f"  无观测对照 PASS: 360/360 逐旬完全一致，末态摘要={h1_no_obs['end_summary']['world_digest_no_wallclock'][:16]}")

        if args.mode in ("all", "h2"):
            turns_lbl = max_turns_eff or 360
            print(f"[4/5] 运行 h2 (20261129-h2 受控胜 d20=16, {turns_lbl} 旬)...")
            h2_obs = run_branch(
                engine_abs, "20261129-h2", 48, "E07", years=10, force_d20=16, enable_observer=True,
                max_turns=max_turns_eff, inject_g3_oob_turn=g3_oob_turn, inject_g5_mode=g5_mode, block_model_calls=block_calls,
            )
            out["h2_controlled_win"] = _strip_private(h2_obs)
            es2 = h2_obs["end_summary"]
            print(
                f"  h2 完成 ({h2_obs['elapsed_sec']}s): 4地区={es2['min_4region']} tc={es2['tc']} 首次亏空={es2['first_deficit_turn']} "
                f"欠饷={es2['arrears_count']} G2-G5={h2_obs['hard_gates']['all_pass']} res={h2_obs['hard_gates']['j2_residual_count']}"
            )

        if args.mode in ("all", "e10"):
            fm = (h1_obs["abm_signals"] or {}).get("first_abm_merge")
            assert fm is not None and fm["eid"] == "E10", f"未在 h1 确证 E10 的首次 ABM 合并: {fm}"
            fm_turn = int(fm["turn"])
            turns_lbl = max_turns_eff or 360
            print(f"[5/5] 运行 h1 的 E10 边际隔离对照（自第 {fm_turn + 1} 旬起短接 E10 单次 -1, {turns_lbl} 旬）...")
            h1_e10 = run_branch(
                engine_abs, "20261129-h1", 51, "E08", years=10, force_d20=None, enable_observer=True,
                e10_isolate_after_merge_turn=fm_turn,
                max_turns=max_turns_eff, inject_g3_oob_turn=g3_oob_turn, inject_g5_mode=g5_mode, block_model_calls=block_calls,
            )
            out["h1_e10_marginal_isolation"] = _strip_private(h1_e10)
            es3 = h1_e10["end_summary"]
            if max_turns_eff is None or max_turns_eff == 360:
                cmp_e10 = _compare_pair_steps_and_random(h1_obs, h1_e10)
                out["h1_e10_comparison"] = cmp_e10
                print(
                    f"  E10 对照完成 ({h1_e10['elapsed_sec']}s): 4地区={es3['min_4region']} tc={es3['tc']} "
                    f"短接={h1_e10['e10_short_circuit']['count']}旬 随机360对齐={cmp_e10['random_aligned_360']} "
                    f"首改J2={cmp_e10['first_j2_diff']['alt_step']['id'] if cmp_e10['first_j2_diff'] else None}"
                )
            else:
                print(f"  E10 短程完成 ({h1_e10['elapsed_sec']}s): 短接={h1_e10['e10_short_circuit']['count']}旬")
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
