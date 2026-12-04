#!/usr/bin/env python3
"""地方民变合流后民心结算候选——第一步重复性验证、最小账本对照与失败收口隔离驱动。

依据 spec/SPEC.md §7.6.8 与 spec/实施卡_阶段1_地方民变合流民心结算候选_2026-12-04.md：
1. 核验受保护 13 个规则文件零改动；
2. 实跑五类最小账本夹具（ABM 独立立案、同案合流保持旧结算、仅同省未证实、散尽权限差异、名次限制与夹值归零）；
3. 复用 PR #248 精确 h1（20261129-h1）与 h2（20261129-h2）360 旬同档轨迹，带与不带观测探针 360/360 一致，G2–G5 通过、J2 零残差；
4. 在 h1 第 55 旬合流（T000071.5）与第 56 旬（T000073.2）做同快照、同外生输入反事实分叉与全期 308 旬 E10 结算拆分，
   实证「同一案号、同省、同一结算旬内 ABM 对该案施加过重复民心扣分」这一命题不成立；
5. 提供独立负例 --mode neg-claim（若强行将同省/从乱量/曾加势充当重复证明，门禁必须退出码 1 拒绝），
   从而在隔离工作区严格停步于诊断收口并保留旧规则（零修改受保护规则文件）。
"""
import argparse
import collections
import copy
import datetime
import hashlib
import json
import os
import shutil
import subprocess
import sys
import tempfile

REPO_ROOT_DEFAULT = os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
if REPO_ROOT_DEFAULT not in sys.path:
    sys.path.insert(0, REPO_ROOT_DEFAULT)

from tools.golden.xuanda_local_rebellion_diag import (  # noqa: E402
    GateRejectionError,
    _load_modules,
    run_branch,
)

PROTECTED_RULE_FILES = (
    "sim.py",
    "auto.py",
    "shangci.py",
    "xiangbing.py",
    "qi.py",
    "zonghui.py",
    "openedict.py",
    "opennorm.py",
    "socsim.py",
    "play.py",
    "evlog.py",
    "api/org/authority_change.py",
    "api/org/dispatch.py",
)


def check_protected_tree(engine_dir: str) -> dict:
    """计算 13 个受保护规则文件 SHA-256 及与 engine_manifest.json 的一致情况。"""
    hashes = {}
    for rel in PROTECTED_RULE_FILES:
        p = os.path.join(engine_dir, rel)
        hashes[rel] = hashlib.sha256(open(p, "rb").read()).hexdigest()

    manifest_path = os.path.join(engine_dir, "engine_manifest.json")
    manifest = json.load(open(manifest_path, encoding="utf-8"))
    active_art = (manifest.get("artifacts") or {}).get("v1.5.2-j7seam-17d5483")
    manifest_match = False
    python_tree_digest = None
    if isinstance(active_art, dict) and isinstance(active_art.get("pythonFiles"), dict):
        py_files = active_art["pythonFiles"]
        manifest_match = all(py_files.get(rel) == f"sha256:{hashes[rel]}" for rel in PROTECTED_RULE_FILES)
        python_tree_digest = active_art.get("pythonTreeDigest")
    git_dirty_protected = []
    if os.path.exists(os.path.join(engine_dir, ".git")):
        proc = subprocess.run(
            ["git", "diff", "--name-only", "origin/master", "--"] + list(PROTECTED_RULE_FILES),
            cwd=engine_dir,
            capture_output=True,
            text=True,
            check=False,
        )
        if proc.returncode == 0 and proc.stdout.strip():
            git_dirty_protected = [x.strip() for x in proc.stdout.strip().splitlines() if x.strip()]
    return {
        "engine_dir": engine_dir,
        "protected_file_count": len(PROTECTED_RULE_FILES),
        "protected_hashes": hashes,
        "manifest_v152_python_tree_digest": python_tree_digest,
        "manifest_v152_all_match": manifest_match,
        "git_diff_against_origin_master": git_dirty_protected,
        "zero_protected_edits": (len(git_dirty_protected) == 0 and manifest_match),
    }


def _clone_abm_state(S: dict) -> dict:
    return {
        k: (dict((kk, vv.copy()) for kk, vv in v.items()) if isinstance(v, dict) else copy.deepcopy(v))
        for k, v in S.items()
    }


def run_minimal_ledger_fixtures(engine_dir: str) -> dict:
    """实际调用现有 sim.rebel_tick / sim.abm_writeback / sim.eff 验证五类最小账本行为。"""
    sim, socsim, evlog, auto, al, play_mod = _load_modules(engine_dir)
    os.environ["XCHAO_EVLOG_STRICT"] = "1"
    os.environ["XCHAO_PI"] = "/bin/false"
    tmp_base = tempfile.mkdtemp(prefix="xchao-overlap-fix-")

    try:
        def _init_world(tag: str, xd_min: int = 30, turn: int = 10) -> tuple[str, dict]:
            d = os.path.join(tmp_base, tag)
            os.makedirs(d, exist_ok=True)
            w = sim.INIT()
            w["bal"] = 1
            w["turn"] = turn
            w["prov"]["宣大"]["min"] = xd_min
            sim.recompute_minxin(w)
            w["abm"] = {"n": 30000, "provs": ["北直隶", "浙江", "宣大"], "lpop": [100.0, 100.0, 100.0]}
            w["soc"] = {"乱": [0.0, 0.0, 2.0]}
            evlog.begin(sim.Store(d), w)
            return d, w

        def _base_ab(dmin_xd: int = 1, rebel_xd: float = 0.0, calm_xd: bool = False) -> dict:
            ab = {
                "coef": {"北直隶": 0.8, "浙江": 0.8, "宣大": 0.8},
                "dmin": {"北直隶": 0, "浙江": 0, "宣大": dmin_xd},
                "dpop": {},
                "dout": 0.0,
                "dtc": 0.0,
                "darmy": {},
                "rebel": ([{"prov": "宣大", "kou": rebel_xd}] if rebel_xd > 0 else []),
                "calm": (["宣大"] if calm_xd else []),
                "why": [],
            }
            return ab

        # 夹具 1：ABM 独立立案（src="ABM"）→ rebel_tick 跳过本省 -1，满势仍扣剿抚费 -2
        d1, w1 = _init_world("f1", xd_min=30)
        ab1 = _base_ab(dmin_xd=1, rebel_xd=1.2)
        notes1: list[str] = []
        with evlog.step(w1, "abm", who="系统"):
            sim.abm_writeback(w1, ab1, notes1)
        e_abm = next(e for e in w1["active"] if e.get("k") == "rebel" and e["t"] == "宣大民变")
        e_abm["s"] = 100
        min_b1 = int(w1["prov"]["宣大"]["min"])
        tc_b1 = float(w1["tc"])
        with evlog.step(w1, "settle", who="系统"):
            sim.rebel_tick(w1, e_abm, ab1, notes1, rank=1)
        f1 = {
            "eid": e_abm["id"],
            "src": e_abm.get("src"),
            "min_xd_before": min_b1,
            "min_xd_after": int(w1["prov"]["宣大"]["min"]),
            "dmin_actual": int(w1["prov"]["宣大"]["min"]) - min_b1,
            "tc_delta": round(float(w1["tc"]) - tc_b1, 1),
        }
        assert f1["src"] == "ABM" and f1["dmin_actual"] == 0 and f1["tc_delta"] == -2.0, f1

        # 夹具 2：同案合流（src=None 必发案经 abm_writeback 合并加势 s+=5），保留 src=None 且 abm_writeback 零民心写回，rebel_tick 保留 -1
        d2, w2 = _init_world("f2", xd_min=30)
        e_forced = sim.new_ev(w2, t="宣大民变", who="兵部", k="rebel", s=60, due=0, p=0)
        assert e_forced.get("src") is None
        ab2 = _base_ab(dmin_xd=1, rebel_xd=0.61)
        notes2: list[str] = []
        min_b_settle = int(w2["prov"]["宣大"]["min"])
        w2["prov"]["宣大"]["min"] = sim.clamp(w2["prov"]["宣大"]["min"] + ab2["dmin"]["宣大"])
        min_after_abm_dmin = int(w2["prov"]["宣大"]["min"])
        with evlog.step(w2, "settle", who="系统"):
            sim.rebel_tick(w2, e_forced, ab2, notes2, rank=1)
        min_after_rt = int(w2["prov"]["宣大"]["min"])
        with evlog.step(w2, "abm", who="系统"):
            sim.abm_writeback(w2, ab2, notes2)
        min_after_wb = int(w2["prov"]["宣大"]["min"])
        f2 = {
            "eid": e_forced["id"],
            "src_after_merge": e_forced.get("src"),
            "s_after_rt_and_wb": e_forced["s"],
            "min_xd_pre": min_b_settle,
            "min_xd_after_ab_dmin": min_after_abm_dmin,
            "min_xd_after_rebel_tick": min_after_rt,
            "min_xd_after_abm_writeback": min_after_wb,
            "rebel_tick_deduct": min_after_rt - min_after_abm_dmin,
            "abm_writeback_min_delta": min_after_wb - min_after_rt,
        }
        assert f2["src_after_merge"] is None and f2["rebel_tick_deduct"] == -1 and f2["abm_writeback_min_delta"] == 0, f2

        # 夹具 3：仅同省存在 soc.乱>0 且无同案重复证明 → rebel_tick 保留 -1
        d3, w3 = _init_world("f3", xd_min=30)
        e_prov_only = sim.new_ev(w3, t="宣大民变", who="兵部", k="rebel", s=50, due=0, p=0)
        ab3 = _base_ab(dmin_xd=1, rebel_xd=0.0)
        with evlog.step(w3, "settle", who="系统"):
            sim.rebel_tick(w3, e_prov_only, ab3, [], rank=2)
        f3 = {
            "eid": e_prov_only["id"],
            "soc_luan_xd": w3["soc"]["乱"][2],
            "ab_dmin_xd": ab3["dmin"]["宣大"],
            "dmin_actual": int(w3["prov"]["宣大"]["min"]) - 30,
        }
        assert f3["dmin_actual"] == -1, f3

        # 夹具 4：ABM 散尽（calm）权限对比：ABM 自生案被撤消，合流后的非 ABM 原案不越权移除
        d4, w4 = _init_world("f4", xd_min=30)
        e_abm4 = sim.new_ev(w4, t="浙江民变", who="兵部", k="rebel", s=50, due=0, p=0, src="ABM")
        e_forced4 = sim.new_ev(w4, t="宣大民变", who="兵部", k="rebel", s=75, due=0, p=0)
        ab4 = {"coef": {}, "dmin": {"北直隶": 0, "浙江": 0, "宣大": 0}, "dpop": {}, "dout": 0.0, "dtc": 0.0, "darmy": {}, "rebel": [], "calm": ["浙江", "宣大"], "why": []}
        with evlog.step(w4, "abm", who="系统"):
            sim.abm_writeback(w4, ab4, [])
        f4 = {
            "abm_case_removed_by_calm": e_abm4 not in w4["active"],
            "merged_forced_case_preserved": e_forced4 in w4["active"],
            "forced_case_src": e_forced4.get("src"),
        }
        assert f4["abm_case_removed_by_calm"] and f4["merged_forced_case_preserved"] and f4["forced_case_src"] is None, f4

        # 夹具 5：名次限制（rank=3>2）与夹值归零边界（min=0 时截断实扣为 0）
        d5, w5 = _init_world("f5", xd_min=30)
        e_r3 = sim.new_ev(w5, t="宣大民变", who="兵部", k="rebel", s=100, due=0, p=0)
        tc_b5 = float(w5["tc"])
        with evlog.step(w5, "settle", who="系统"):
            sim.rebel_tick(w5, e_r3, _base_ab(), [], rank=3)
        r3_dmin = int(w5["prov"]["宣大"]["min"]) - 30
        r3_dtc = round(float(w5["tc"]) - tc_b5, 1)

        w5["prov"]["宣大"]["min"] = 0
        with evlog.step(w5, "settle", who="系统"):
            sim.rebel_tick(w5, e_r3, _base_ab(), [], rank=1)
        clamp_dmin = int(w5["prov"]["宣大"]["min"]) - 0
        f5 = {
            "rank3_dmin": r3_dmin,
            "rank3_tc_delta": r3_dtc,
            "clamp_at_zero_dmin": clamp_dmin,
        }
        assert f5["rank3_dmin"] == 0 and f5["rank3_tc_delta"] == 0.0 and f5["clamp_at_zero_dmin"] == 0, f5

        return {
            "fixture_1_abm_independent": f1,
            "fixture_2_confirmed_overlap_preserved": f2,
            "fixture_3_same_prov_unverified": f3,
            "fixture_4_disband_perm_diff": f4,
            "fixture_5_rank_and_clamp_boundaries": f5,
            "all_pass": True,
        }
    finally:
        shutil.rmtree(tmp_base, ignore_errors=True)


def _run_branch_with_random_capture(
    engine_dir: str,
    seed: str,
    intervention_turn: int,
    target_eid: str,
    *,
    years: int = 10,
    force_d20: int | None = None,
    enable_observer: bool = True,
    capture_j2_turns: tuple[int, int] | None = None,
) -> dict:
    """在 run_branch 外层无侵入记录全部随机事件输入 (slot, loop_k, turn, d100, event, prov, beike)，
    使 enable_observer=True 与 False 两侧均产出完整逐旬随机输入；可选采集指定旬区间的有效 J2 步。
    """
    sim, _socsim, evlog, auto, _al, _play_mod = _load_modules(engine_dir)
    prev_random_event = sim.random_event
    prev_read_steps = evlog.read_steps
    rand_log: list[dict] = []
    captured_steps: list[dict] = []

    def w_random(w, dice, notes):
        res = prev_random_event(w, dice, notes)
        rand_log.append({
            "loop_k": len(rand_log),
            "slot": auto.today(),
            "turn": int(w["turn"]),
            "d100": res.get("d100"),
            "event": res.get("事件"),
            "prov": res.get("省"),
            "beike": res.get("被劾"),
        })
        return res

    def w_read_steps(save_dir, include_voided=False):
        steps = prev_read_steps(save_dir, include_voided=include_voided)
        if capture_j2_turns is not None and not include_voided and not captured_steps:
            t_lo, t_hi = capture_j2_turns
            captured_steps.extend(
                copy.deepcopy(s)
                for s in steps
                if isinstance(s.get("turn"), int) and t_lo <= s["turn"] <= t_hi
            )
        return steps

    sim.random_event = w_random
    if capture_j2_turns is not None:
        evlog.read_steps = w_read_steps
    try:
        out = run_branch(
            engine_dir,
            seed,
            intervention_turn,
            target_eid,
            years=years,
            force_d20=force_d20,
            enable_observer=enable_observer,
        )
    finally:
        sim.random_event = prev_random_event
        if capture_j2_turns is not None:
            evlog.read_steps = prev_read_steps

    out["_turn_random_detail"] = rand_log
    if capture_j2_turns is not None:
        out["_captured_j2_steps"] = captured_steps
    return out


def _check_observer_equivalence(
    label: str,
    obs_res: dict,
    no_obs_res: dict,
    expected_turns: int = 360,
) -> dict:
    """严格核验观测开关两侧 360 旬世界状态摘要、期末摘要及全部随机事件输入 (slot, turn, d100, event 等)。"""
    obs_sum = obs_res.get("_turn_summaries")
    no_obs_sum = no_obs_res.get("_turn_summaries")
    if (
        not isinstance(obs_sum, list)
        or not isinstance(no_obs_sum, list)
        or len(obs_sum) != expected_turns
        or len(no_obs_sum) != expected_turns
    ):
        raise GateRejectionError(
            f"{label} 世界摘要长度异常: obs={len(obs_sum) if isinstance(obs_sum, list) else None}, "
            f"no_obs={len(no_obs_sum) if isinstance(no_obs_sum, list) else None}, 期望={expected_turns}",
            {"reason": "turn_summaries_incomplete", "label": label, "expected_turns": expected_turns},
        )
    for i in range(expected_turns):
        if obs_sum[i] != no_obs_sum[i]:
            raise GateRejectionError(
                f"{label} 观测开关世界摘要不一致 turn_idx={i}",
                {"reason": "turn_summary_mismatch", "label": label, "index": i},
            )
    d_obs = (obs_res.get("end_summary") or {}).get("world_digest_no_wallclock")
    d_no = (no_obs_res.get("end_summary") or {}).get("world_digest_no_wallclock")
    if d_obs != d_no:
        raise GateRejectionError(
            f"{label} 期末 world_digest_no_wallclock 不一致: obs={d_obs} vs no_obs={d_no}",
            {"reason": "world_digest_mismatch", "label": label, "obs_digest": d_obs, "no_obs_digest": d_no},
        )

    obs_rand = obs_res.get("_turn_random_detail")
    no_obs_rand = no_obs_res.get("_turn_random_detail")
    if (
        not isinstance(obs_rand, list)
        or not isinstance(no_obs_rand, list)
        or len(obs_rand) != expected_turns
        or len(no_obs_rand) != expected_turns
    ):
        raise GateRejectionError(
            f"{label} 随机事件输入记录不完整: obs={len(obs_rand) if isinstance(obs_rand, list) else None}, "
            f"no_obs={len(no_obs_rand) if isinstance(no_obs_rand, list) else None}, 期望={expected_turns}",
            {
                "reason": "random_input_incomplete",
                "label": label,
                "obs_len": len(obs_rand) if isinstance(obs_rand, list) else None,
                "no_obs_len": len(no_obs_rand) if isinstance(no_obs_rand, list) else None,
                "expected_turns": expected_turns,
            },
        )

    seen_slots: set[str] = set()
    seen_turns: set[int] = set()
    for i in range(expected_turns):
        o = obs_rand[i]
        n = no_obs_rand[i]
        for side_name, rec in (("obs", o), ("no_obs", n)):
            if not isinstance(rec, dict):
                raise GateRejectionError(
                    f"{label} {side_name} 第 {i} 项随机输入不是对象",
                    {"reason": "random_input_malformed", "label": label, "side": side_name, "index": i},
                )
            d100_val = rec.get("d100")
            turn_val = rec.get("turn")
            slot_val = rec.get("slot")
            ev_val = rec.get("event")
            if (
                not isinstance(slot_val, str)
                or not slot_val
                or isinstance(turn_val, bool)
                or not isinstance(turn_val, int)
                or isinstance(d100_val, bool)
                or not isinstance(d100_val, int)
                or not (1 <= d100_val <= 100)
                or not isinstance(ev_val, str)
                or not ev_val
            ):
                raise GateRejectionError(
                    f"{label} {side_name} 第 {i} 项随机输入字段无效: {rec}",
                    {"reason": "random_input_malformed", "label": label, "side": side_name, "index": i, "record": rec},
                )
        if o["slot"] in seen_slots or o["turn"] in seen_turns:
            raise GateRejectionError(
                f"{label} 存在重复槽次或旬号: slot={o['slot']} turn={o['turn']}",
                {"reason": "random_input_malformed", "label": label, "index": i, "record": o},
            )
        seen_slots.add(o["slot"])
        seen_turns.add(o["turn"])

        if any(o.get(k) != n.get(k) for k in ("loop_k", "slot", "turn", "d100", "event", "prov", "beike")):
            raise GateRejectionError(
                f"{label} 观测开关随机输入不一致 index={i} (slot={o.get('slot')}, turn={o.get('turn')}): obs={o} vs no_obs={n}",
                {
                    "reason": "random_input_mismatch",
                    "label": label,
                    "index": i,
                    "slot": o.get("slot"),
                    "turn": o.get("turn"),
                    "obs": o,
                    "no_obs": n,
                },
            )

    obs_sha = hashlib.sha256(json.dumps(obs_rand, ensure_ascii=False, sort_keys=True).encode("utf-8")).hexdigest()
    no_obs_sha = hashlib.sha256(json.dumps(no_obs_rand, ensure_ascii=False, sort_keys=True).encode("utf-8")).hexdigest()
    return {
        "turns_verified": expected_turns,
        "world_digest_no_wallclock": d_obs,
        "obs_random_sha256": obs_sha,
        "no_obs_random_sha256": no_obs_sha,
        "random_sha256_equal": (obs_sha == no_obs_sha),
    }


def _extract_turn_j2_summary(steps: list[dict], turn: int) -> list[dict]:
    out = []
    for s in steps:
        if s.get("turn") != turn:
            continue
        d = s.get("d") or {}
        if s.get("k") in ("settle", "abm", "forced") or "prov.宣大.min" in d or any(k.startswith("active.E10") for k in d):
            out.append({
                "id": s.get("id"),
                "turn": s.get("turn"),
                "k": s.get("k"),
                "op": s.get("op"),
                "cause": s.get("cause"),
                "d_xd_min": d.get("prov.宣大.min"),
                "d_e10_s": d.get("active.E10.s"),
                "d_e10_src": d.get("active.E10.src"),
            })
    return out


def run_h1_overlap_evidence(engine_dir: str, *, include_random_pair: bool = False) -> dict:
    """复跑 h1（20261129-h1）全 360 旬同档对照，并提取合流前后与全期同案同省同旬重复性证据表。"""
    sim, socsim, evlog, auto, al, play_mod = _load_modules(engine_dir)

    orig_abs = socsim.absorb_ledger_shocks
    orig_agg = socsim.aggregate
    orig_as = sim.abm_step
    orig_aw = sim.abm_writeback
    orig_rt = sim.rebel_tick
    orig_settle = sim.settle

    per_turn = collections.defaultdict(dict)
    snapshots: dict[int, tuple[dict, dict]] = {}

    def w_abs(S, w):
        t = int(w["turn"])
        mp_b = float(S["g"]["min_prev"][2])
        xd_b = int(w["prov"]["宣大"]["min"])
        res = orig_abs(S, w)
        per_turn[t]["shock_absorbed_xd"] = round(xd_b - mp_b, 4)
        per_turn[t]["min_prev_after_absorb_xd"] = round(float(S["g"]["min_prev"][2]), 4)
        return res

    def w_agg(S):
        st = orig_agg(S)
        import numpy as np
        h = S["h"]
        p = h["prov"]
        wt = h["wt"].astype(np.float64)
        s_ = h["status"]
        kw = h["kou"].astype(np.float64) * wt
        m_all = (p == 2) & ((s_ == 0) | (s_ == 2) | (s_ == 3))
        ang_all = float(np.dot(kw[m_all], h["anger"][m_all]) / kw[m_all].sum())
        fam_all = float(np.dot(kw[m_all], (h["hung"][m_all] > socsim.par("famine_hung"))) / kw[m_all].sum())
        min_incl = 100.0 - ang_all - float(socsim.par("min_famine_k")) * fam_all
        S["_probe_xd"] = (float(st["min_abm"][2]), float(min_incl), float(st["luan"][2]))
        return st

    def w_as(w, notes):
        t = int(w["turn"])
        xd_b = int(w["prov"]["宣大"]["min"])
        ab = orig_as(w, notes)
        S = sim._ABM["S"]
        ml, mi, lk = S.get("_probe_xd", (None, None, None))
        per_turn[t]["xd_before_settle"] = xd_b
        per_turn[t]["ab_dmin_xd"] = int(ab["dmin"]["宣大"])
        per_turn[t]["ab_rebel_xd_kou"] = next((float(r["kou"]) for r in ab["rebel"] if r["prov"] == "宣大"), 0.0)
        per_turn[t]["ab_calm_xd"] = ("宣大" in ab["calm"])
        per_turn[t]["min_abm_live_only"] = round(ml, 4) if ml is not None else None
        per_turn[t]["min_abm_incl_luan"] = round(mi, 4) if mi is not None else None
        per_turn[t]["luan_excl_effect"] = round(ml - mi, 4) if ml is not None else None
        per_turn[t]["luan_kou_xd"] = round(lk, 4) if lk is not None else None
        return ab

    def w_settle(w, dice, notes):
        t = int(w["turn"])
        if t in (55, 56) and sim._ABM.get("S") is not None:
            snapshots[t] = (copy.deepcopy(w), _clone_abm_state(sim._ABM["S"]))
        per_turn[t]["settle_xd_pre"] = int(w["prov"]["宣大"]["min"])
        res = orig_settle(w, dice, notes)
        per_turn[t]["settle_xd_post"] = int(w["prov"]["宣大"]["min"])
        return res

    def w_rt(w, e, ab, notes, rank):
        t = int(w["turn"])
        b = int(w["prov"]["宣大"]["min"])
        res = orig_rt(w, e, ab, notes, rank)
        a = int(w["prov"]["宣大"]["min"])
        if e.get("id") == "E10":
            per_turn[t]["e10_rank"] = rank
            per_turn[t]["e10_src"] = e.get("src")
            per_turn[t]["e10_s_post_rt"] = int(e["s"])
            per_turn[t]["e10_tick_xd_before"] = b
            per_turn[t]["e10_tick_xd_after"] = a
            per_turn[t]["e10_actual_deduct"] = a - b
        return res

    def w_aw(w, ab, notes):
        t = int(w["turn"])
        b = int(w["prov"]["宣大"]["min"])
        e10_b = next((int(e["s"]) for e in w["active"] if e["id"] == "E10"), None)
        res = orig_aw(w, ab, notes)
        a = int(w["prov"]["宣大"]["min"])
        e10_a = next((int(e["s"]) for e in w["active"] if e["id"] == "E10"), None)
        e10_src = next((e.get("src") for e in w["active"] if e["id"] == "E10"), None)
        per_turn[t]["aw_xd_before"] = b
        per_turn[t]["aw_xd_after"] = a
        per_turn[t]["aw_xd_delta"] = a - b
        per_turn[t]["aw_e10_s_before"] = e10_b
        per_turn[t]["aw_e10_s_after"] = e10_a
        per_turn[t]["aw_e10_src"] = e10_src
        return res

    socsim.absorb_ledger_shocks = w_abs
    socsim.aggregate = w_agg
    sim.abm_step = w_as
    sim.settle = w_settle
    sim.rebel_tick = w_rt
    sim.abm_writeback = w_aw
    try:
        h1_obs = _run_branch_with_random_capture(
            engine_dir,
            "20261129-h1",
            51,
            "E08",
            years=10,
            force_d20=None,
            enable_observer=True,
            capture_j2_turns=(51, 58),
        )
    finally:
        socsim.absorb_ledger_shocks = orig_abs
        socsim.aggregate = orig_agg
        sim.abm_step = orig_as
        sim.settle = orig_settle
        sim.rebel_tick = orig_rt
        sim.abm_writeback = orig_aw

    h1_no_obs = _run_branch_with_random_capture(
        engine_dir,
        "20261129-h1",
        51,
        "E08",
        years=10,
        force_d20=None,
        enable_observer=False,
    )
    h1_equiv = _check_observer_equivalence("h1", h1_obs, h1_no_obs, expected_turns=360)

    rand_by_turn = {r["turn"]: r for r in h1_obs["_turn_random_detail"]}
    j2_steps_51_58 = h1_obs.get("_captured_j2_steps") or []
    for t in range(51, 59):
        if t in rand_by_turn:
            per_turn[t]["random_input"] = rand_by_turn[t]
        per_turn[t]["j2_steps"] = _extract_turn_j2_summary(j2_steps_51_58, t)

    # 对第 55、56 旬保存的真实快照执行同快照同外生输入反事实对比（有无 E10 在 active 中）
    counterfactuals = {}
    for t_snap in (55, 56):
        w_snap, S_snap = snapshots[t_snap]
        w_with = copy.deepcopy(w_snap)
        S_with = _clone_abm_state(S_snap)
        ab_with = socsim.step(S_with, w_with, [])

        w_without = copy.deepcopy(w_snap)
        w_without["active"] = [e for e in w_without["active"] if e["id"] != "E10"]
        S_without = _clone_abm_state(S_snap)
        ab_without = socsim.step(S_without, w_without, [])

        counterfactuals[f"turn_{t_snap}"] = {
            "xd_min_pre_settle": int(w_snap["prov"]["宣大"]["min"]),
            "random_input": rand_by_turn.get(t_snap),
            "j2_steps": _extract_turn_j2_summary(j2_steps_51_58, t_snap),
            "with_E10": {
                "ab_dmin_xd": int(ab_with["dmin"]["宣大"]),
                "rebel_xd": [r for r in ab_with["rebel"] if r["prov"] == "宣大"],
                "calm_xd": "宣大" in ab_with["calm"],
                "luan_xd_post": round(float(S_with["g"]["stats"][2][3]), 4),
                "min_prev_post": round(float(S_with["g"]["min_prev"][2]), 4),
            },
            "without_E10_same_snapshot_same_rng": {
                "ab_dmin_xd": int(ab_without["dmin"]["宣大"]),
                "rebel_xd": [r for r in ab_without["rebel"] if r["prov"] == "宣大"],
                "calm_xd": "宣大" in ab_without["calm"],
                "luan_xd_post": round(float(S_without["g"]["stats"][2][3]), 4),
                "min_prev_post": round(float(S_without["g"]["min_prev"][2]), 4),
            },
            "ab_dmin_xd_identical": int(ab_with["dmin"]["宣大"]) == int(ab_without["dmin"]["宣大"]),
        }

    rows = [dict(turn=t, **per_turn[t]) for t in sorted(per_turn)]
    e10_rows = [r for r in rows if "e10_actual_deduct" in r]
    rebel_hits = [r for r in e10_rows if r["ab_rebel_xd_kou"] > 0]
    neg_dmin_rows = [r for r in e10_rows if r["ab_dmin_xd"] < 0]
    neg_luan_excl_rows = [r for r in e10_rows if (r.get("luan_excl_effect") or 0) < 0]
    aw_nonzero = [r for r in rows if r.get("aw_xd_delta", 0) != 0]

    # 校验核心反证条件：若没有任何同时满足同案/同省/同旬且 ABM 实际给出同向负写入与独立可归因的证据，则重复命题不成立
    duplicate_proven = bool(
        any(r.get("aw_xd_delta", 0) < 0 for r in rows)
        or any(r["ab_dmin_xd"] < 0 and r["ab_rebel_xd_kou"] > 0 for r in e10_rows)
        or counterfactuals["turn_55"]["with_E10"]["ab_dmin_xd"] < counterfactuals["turn_55"]["without_E10_same_snapshot_same_rng"]["ab_dmin_xd"]
        or counterfactuals["turn_56"]["with_E10"]["ab_dmin_xd"] < counterfactuals["turn_56"]["without_E10_same_snapshot_same_rng"]["ab_dmin_xd"]
    )
    assert not duplicate_proven, "意外发现重复扣分证据，须重新人工核审"

    res = {
        "h1_end_summary": h1_obs["end_summary"],
        "h1_hard_gates": h1_obs["hard_gates"],
        "h1_observer_equivalence_360": h1_equiv,
        "h1_cases": h1_obs["cases"],
        "h1_abm_signals": h1_obs["abm_signals"],
        "h1_accounting": h1_obs["accounting"],
        "e10_full_stats": {
            "e10_tick_turns": len(e10_rows),
            "e10_actual_deduct_sum": sum(r["e10_actual_deduct"] for r in e10_rows),
            "e10_ab_dmin_xd_pos_turns": sum(1 for r in e10_rows if r["ab_dmin_xd"] > 0),
            "e10_ab_dmin_xd_zero_turns": sum(1 for r in e10_rows if r["ab_dmin_xd"] == 0),
            "e10_ab_dmin_xd_neg_turns": len(neg_dmin_rows),
            "e10_ab_dmin_xd_sum": sum(r["ab_dmin_xd"] for r in e10_rows),
            "abm_writeback_xd_min_nonzero_turns": len(aw_nonzero),
            "rebel_hit_turns_while_e10": len(rebel_hits),
            "rebel_hit_with_neg_dmin_turns": sum(1 for r in rebel_hits if r["ab_dmin_xd"] < 0),
            "neg_dmin_turns_with_luan_excl_raising_min": sum(1 for r in neg_dmin_rows if (r.get("luan_excl_effect") or 0) > 0),
            "neg_luan_excl_turns_count": len(neg_luan_excl_rows),
            "neg_luan_excl_with_neg_dmin_count": sum(1 for r in neg_luan_excl_rows if r["ab_dmin_xd"] < 0),
        },
        "turns_51_to_58_trace": [r for r in rows if 51 <= r["turn"] <= 58],
        "turn_55_56_replay_inputs": {
            "turn_55": rand_by_turn.get(55),
            "turn_56": rand_by_turn.get(56),
        },
        "counterfactuals_same_snapshot_same_rng": counterfactuals,
        "non_decomposable_quantities": (
            "socsim.step 仅输出按省封顶整数 dmin∈[-3,+3]（100 - 平均不满 - 30×饥民率 对照上旬 min_prev），"
            "将户级饥荒(_unmet)、欠赋(_arrear_flag)、不满回落(anger_relax)、上旬账本冲击吸收(absorb_ledger_shocks)、"
            "起事转入 ST_LUAN(revolt) 与散尽回籍(disband) 混合为单一省级净增量，不按案件 ID 记账；"
            "E10 结算期间的 8 次负 ab['dmin'] 均无法进一步拆解到单案归因。"
        ),
        "duplicate_impact_proven": duplicate_proven,
        "decision": "STOP_AND_PRESERVE_EXISTING_RULES",
    }
    if include_random_pair:
        res["_random_equiv_bundle"] = {
            "obs": {
                "end_summary": {"world_digest_no_wallclock": h1_obs["end_summary"]["world_digest_no_wallclock"]},
                "_turn_summaries": h1_obs["_turn_summaries"],
                "_turn_random_detail": h1_obs["_turn_random_detail"],
            },
            "no_obs": {
                "end_summary": {"world_digest_no_wallclock": h1_no_obs["end_summary"]["world_digest_no_wallclock"]},
                "_turn_summaries": h1_no_obs["_turn_summaries"],
                "_turn_random_detail": h1_no_obs["_turn_random_detail"],
            },
        }
    return res


def _is_int(v) -> bool:
    return isinstance(v, int) and not isinstance(v, bool)


def run_negative_claim_gate(h1_evidence: dict) -> None:
    """独立负例门禁：按实际送入证据核验字段完整性、内部一致性与同案重复证据缺失，绝不硬编码失败原因。"""
    if not isinstance(h1_evidence, dict):
        raise GateRejectionError(
            "证据负载不是对象，拒绝放行并保留旧规则",
            {
                "reason": "invalid_or_incomplete_evidence",
                "missing_or_invalid": ["root_not_dict"],
                "rule_modification_allowed": False,
                "decision": "STOP_AND_PRESERVE_EXISTING_RULES",
            },
        )
    ev = (
        h1_evidence.get("h1_overlap_evidence", h1_evidence)
        if ("h1_overlap_evidence" in h1_evidence and "e10_full_stats" not in h1_evidence)
        else h1_evidence
    )

    invalid: list[str] = []
    traces = ev.get("turns_51_to_58_trace")
    t55 = t56 = None
    if not isinstance(traces, list):
        invalid.append("turns_51_to_58_trace")
    else:
        t55 = next((r for r in traces if isinstance(r, dict) and r.get("turn") == 55), None)
        t56 = next((r for r in traces if isinstance(r, dict) and r.get("turn") == 56), None)
        for tn, tr in ((55, t55), (56, t56)):
            if tr is None:
                invalid.append(f"turn_{tn}_trace")
            else:
                for kf in ("ab_dmin_xd", "aw_xd_delta", "e10_actual_deduct"):
                    if not _is_int(tr.get(kf)):
                        invalid.append(f"turn_{tn}.{kf}")

    cfs = ev.get("counterfactuals_same_snapshot_same_rng")
    cf55 = cf56 = None
    if not isinstance(cfs, dict):
        invalid.append("counterfactuals_same_snapshot_same_rng")
    else:
        cf55 = cfs.get("turn_55")
        cf56 = cfs.get("turn_56")
        for tn, cf in ((55, cf55), (56, cf56)):
            if not isinstance(cf, dict):
                invalid.append(f"counterfactuals.turn_{tn}")
                continue
            w_e = cf.get("with_E10")
            wo_e = cf.get("without_E10_same_snapshot_same_rng")
            if not isinstance(w_e, dict) or not _is_int(w_e.get("ab_dmin_xd")):
                invalid.append(f"turn_{tn}.with_E10.ab_dmin_xd")
            if not isinstance(wo_e, dict) or not _is_int(wo_e.get("ab_dmin_xd")):
                invalid.append(f"turn_{tn}.without_E10_same_snapshot_same_rng.ab_dmin_xd")
            if not isinstance(cf.get("ab_dmin_xd_identical"), bool):
                invalid.append(f"turn_{tn}.ab_dmin_xd_identical")

    st = ev.get("e10_full_stats")
    if not isinstance(st, dict):
        invalid.append("e10_full_stats")
    else:
        for kf in (
            "e10_tick_turns",
            "e10_ab_dmin_xd_pos_turns",
            "e10_ab_dmin_xd_zero_turns",
            "e10_ab_dmin_xd_neg_turns",
            "abm_writeback_xd_min_nonzero_turns",
            "rebel_hit_with_neg_dmin_turns",
        ):
            if not _is_int(st.get(kf)) or st.get(kf) < 0:
                invalid.append(f"e10_full_stats.{kf}")
        if (
            _is_int(st.get("e10_tick_turns"))
            and _is_int(st.get("e10_ab_dmin_xd_pos_turns"))
            and _is_int(st.get("e10_ab_dmin_xd_zero_turns"))
            and _is_int(st.get("e10_ab_dmin_xd_neg_turns"))
        ):
            if st["e10_tick_turns"] <= 0 or (
                st["e10_ab_dmin_xd_pos_turns"] + st["e10_ab_dmin_xd_zero_turns"] + st["e10_ab_dmin_xd_neg_turns"]
                != st["e10_tick_turns"]
            ):
                invalid.append("e10_full_stats.dmin_partition_sum")

    dup_flag = ev.get("duplicate_impact_proven")
    if not isinstance(dup_flag, bool):
        invalid.append("duplicate_impact_proven")

    if invalid:
        raise GateRejectionError(
            f"所提交证据字段缺失或格式无效，拒绝放行并需人工核验（继续保留旧规则）: {', '.join(invalid)}",
            {
                "reason": "invalid_or_incomplete_evidence",
                "missing_or_invalid": invalid,
                "rule_modification_allowed": False,
                "decision": "STOP_AND_PRESERVE_EXISTING_RULES",
            },
        )

    conflicts: list[str] = []
    if dup_flag is True:
        conflicts.append("duplicate_impact_proven=True 与无重复负门禁命题冲突")
    for tn, tr, cf in ((55, t55, cf55), (56, t56, cf56)):
        w_dm = cf["with_E10"]["ab_dmin_xd"]
        wo_dm = cf["without_E10_same_snapshot_same_rng"]["ab_dmin_xd"]
        if tr["ab_dmin_xd"] < 0:
            conflicts.append(f"第{tn}旬实跑 ab_dmin_xd={tr['ab_dmin_xd']} < 0")
        if tr["aw_xd_delta"] != 0:
            conflicts.append(f"第{tn}旬 abm_writeback 写回差额 aw_xd_delta={tr['aw_xd_delta']} != 0")
        if w_dm != tr["ab_dmin_xd"]:
            conflicts.append(f"第{tn}旬反事实 with_E10.ab_dmin_xd={w_dm} != 实跑 ab_dmin_xd={tr['ab_dmin_xd']}")
        if w_dm < wo_dm:
            conflicts.append(f"第{tn}旬反事实 with_E10({w_dm}) < without_E10({wo_dm})")
        if cf["ab_dmin_xd_identical"] != (w_dm == wo_dm):
            conflicts.append(f"第{tn}旬 ab_dmin_xd_identical={cf['ab_dmin_xd_identical']} 与实际比较 ({w_dm} == {wo_dm}) 矛盾")

    if st["abm_writeback_xd_min_nonzero_turns"] != 0:
        conflicts.append(f"abm_writeback_xd_min_nonzero_turns={st['abm_writeback_xd_min_nonzero_turns']} != 0")
    if st["rebel_hit_with_neg_dmin_turns"] != 0:
        conflicts.append(f"rebel_hit_with_neg_dmin_turns={st['rebel_hit_with_neg_dmin_turns']} != 0")

    if conflicts:
        raise GateRejectionError(
            "所提交证据与无重复前提冲突或读数存在内部矛盾，拒绝自动采信并须人工复核（继续保留旧规则）: "
            + "；".join(conflicts),
            {
                "reason": "conflicting_or_manual_review_required",
                "conflicts": conflicts,
                "observed": {
                    "duplicate_impact_proven": dup_flag,
                    "turn_55_ab_dmin_xd": t55["ab_dmin_xd"],
                    "turn_55_with_E10_dmin": cf55["with_E10"]["ab_dmin_xd"],
                    "turn_55_without_E10_dmin": cf55["without_E10_same_snapshot_same_rng"]["ab_dmin_xd"],
                    "turn_55_aw_xd_delta": t55["aw_xd_delta"],
                    "turn_56_ab_dmin_xd": t56["ab_dmin_xd"],
                    "turn_56_with_E10_dmin": cf56["with_E10"]["ab_dmin_xd"],
                    "turn_56_without_E10_dmin": cf56["without_E10_same_snapshot_same_rng"]["ab_dmin_xd"],
                    "turn_56_aw_xd_delta": t56["aw_xd_delta"],
                    "abm_writeback_xd_min_nonzero_turns": st["abm_writeback_xd_min_nonzero_turns"],
                    "rebel_hit_with_neg_dmin_turns": st["rebel_hit_with_neg_dmin_turns"],
                },
                "rule_modification_allowed": False,
                "decision": "STOP_AND_PRESERVE_EXISTING_RULES",
            },
        )

    raise GateRejectionError(
        f"拒绝放行合并候选：虽存在同省 E10 合流与隔离线索，但实际送检证据显示当旬 ABM 对宣大实写 dmin 分别为 "
        f"{t55['ab_dmin_xd']:+d}/{t56['ab_dmin_xd']:+d}（aw_xd_delta 分别为 {t55['aw_xd_delta']}/{t56['aw_xd_delta']}）、"
        f"同快照去除 E10 后 ab_dmin_xd 仍为 {cf55['without_E10_same_snapshot_same_rng']['ab_dmin_xd']:+d}/"
        f"{cf56['without_E10_same_snapshot_same_rng']['ab_dmin_xd']:+d}，"
        f"全期 {st['e10_tick_turns']} 个 E10 结算旬中 abm_writeback 写回 min 非零为 {st['abm_writeback_xd_min_nonzero_turns']} 旬、"
        f"ABM 起事信号下 dmin<0 为 {st['rebel_hit_with_neg_dmin_turns']} 旬，不满足 SPEC §7.6.8 同案同省同旬重复影响证明条件；停步并保留旧规则。",
        {
            "reason": "duplicate_same_case_same_turn_impact_unproven",
            "t55_ab_dmin_xd": t55["ab_dmin_xd"],
            "t55_without_E10_dmin": cf55["without_E10_same_snapshot_same_rng"]["ab_dmin_xd"],
            "t55_aw_xd_delta": t55["aw_xd_delta"],
            "t56_ab_dmin_xd": t56["ab_dmin_xd"],
            "t56_without_E10_dmin": cf56["without_E10_same_snapshot_same_rng"]["ab_dmin_xd"],
            "t56_aw_xd_delta": t56["aw_xd_delta"],
            "e10_tick_turns": st["e10_tick_turns"],
            "abm_writeback_xd_min_nonzero_turns": st["abm_writeback_xd_min_nonzero_turns"],
            "rebel_hit_with_neg_dmin_turns": st["rebel_hit_with_neg_dmin_turns"],
            "counterfactual_55_dmin_equal": cf55["ab_dmin_xd_identical"],
            "counterfactual_56_dmin_equal": cf56["ab_dmin_xd_identical"],
            "rule_modification_allowed": False,
            "decision": "STOP_AND_PRESERVE_EXISTING_RULES",
        },
    )


def _make_conflicting_evidence(ev: dict) -> dict:
    """构造与无重复结论矛盾的独立反例（第55旬 dmin=-2、第56旬 dmin=-1、writeback 非零且 duplicate_impact_proven=True）。"""
    c = copy.deepcopy(ev)
    for r in c["turns_51_to_58_trace"]:
        if r["turn"] == 55:
            r["ab_dmin_xd"] = -2
        elif r["turn"] == 56:
            r["ab_dmin_xd"] = -1
    c["counterfactuals_same_snapshot_same_rng"]["turn_55"]["with_E10"]["ab_dmin_xd"] = -2
    c["counterfactuals_same_snapshot_same_rng"]["turn_55"]["ab_dmin_xd_identical"] = False
    c["counterfactuals_same_snapshot_same_rng"]["turn_56"]["with_E10"]["ab_dmin_xd"] = -1
    c["counterfactuals_same_snapshot_same_rng"]["turn_56"]["ab_dmin_xd_identical"] = False
    c["e10_full_stats"]["abm_writeback_xd_min_nonzero_turns"] = 1
    c["duplicate_impact_proven"] = True
    return c


def _load_or_run_random_bundle(engine_dir: str, bundle_path: str) -> dict:
    if bundle_path:
        return json.load(open(bundle_path, encoding="utf-8"))
    h1_obs = _run_branch_with_random_capture(engine_dir, "20261129-h1", 51, "E08", years=10, force_d20=None, enable_observer=True)
    h1_no_obs = _run_branch_with_random_capture(engine_dir, "20261129-h1", 51, "E08", years=10, force_d20=None, enable_observer=False)
    return {
        "obs": {
            "end_summary": {"world_digest_no_wallclock": h1_obs["end_summary"]["world_digest_no_wallclock"]},
            "_turn_summaries": h1_obs["_turn_summaries"],
            "_turn_random_detail": h1_obs["_turn_random_detail"],
        },
        "no_obs": {
            "end_summary": {"world_digest_no_wallclock": h1_no_obs["end_summary"]["world_digest_no_wallclock"]},
            "_turn_summaries": h1_no_obs["_turn_summaries"],
            "_turn_random_detail": h1_no_obs["_turn_random_detail"],
        },
    }


def main():
    os.environ["XCHAO_EVLOG_STRICT"] = "1"
    os.environ["XCHAO_PI"] = "/bin/false"
    parser = argparse.ArgumentParser(description="地方民变合流民心结算候选——第一步重复性验证与保留旧规则证据脚本")
    parser.add_argument("--engine-dir", default=REPO_ROOT_DEFAULT, help="规则仓库工作区目录")
    parser.add_argument(
        "--mode",
        choices=("all", "fixtures", "evidence", "h2", "neg-claim", "neg-conflict", "neg-random-d100", "neg-random-missing"),
        default="all",
    )
    parser.add_argument("--evidence-json", default="", help="可选：供 --mode neg-claim / neg-conflict 复用的已采 h1 证据 JSON")
    parser.add_argument("--neg-fixture-json", default="", help="可选：供随机输入反例复用的 360 旬同档观测对照包 JSON")
    parser.add_argument("--out", default="", help="输出脱敏 JSON 路径")
    args = parser.parse_args()

    engine_abs = os.path.abspath(args.engine_dir)
    import numpy as np
    out: dict = {
        "schema_version": "xuanda-local-rebel-overlap-v2",
        "generated_at_utc": datetime.datetime.now(datetime.timezone.utc).isoformat(),
        "mode": args.mode,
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
        out["protected_tree"] = check_protected_tree(engine_abs)
        assert out["protected_tree"]["zero_protected_edits"], f"受保护文件或清单存在改动: {out['protected_tree']}"

        if args.mode == "neg-claim":
            print("[NEG-CLAIM] 按实际送检证据验证无同案重复或内部冲突命题...")
            raw = json.load(open(args.evidence_json, encoding="utf-8")) if args.evidence_json else run_h1_overlap_evidence(engine_abs)
            ev = raw.get("h1_overlap_evidence", raw) if (isinstance(raw, dict) and "h1_overlap_evidence" in raw and "e10_full_stats" not in raw) else raw
            if isinstance(ev, dict) and isinstance(ev.get("e10_full_stats"), dict):
                out["h1_evidence_summary"] = ev["e10_full_stats"]
            run_negative_claim_gate(ev)
            raise AssertionError("neg-claim 未拒绝")

        if args.mode == "neg-conflict":
            print("[NEG-CONFLICT] 验证证据读数与无重复结论矛盾时必须识别冲突并拒绝...")
            raw = json.load(open(args.evidence_json, encoding="utf-8")) if args.evidence_json else run_h1_overlap_evidence(engine_abs)
            ev = raw.get("h1_overlap_evidence", raw) if (isinstance(raw, dict) and "h1_overlap_evidence" in raw and "e10_full_stats" not in raw) else raw
            ev_conflict = _make_conflicting_evidence(ev)
            out["h1_conflict_summary"] = ev_conflict["e10_full_stats"]
            run_negative_claim_gate(ev_conflict)
            raise AssertionError("neg-conflict 未拒绝")

        if args.mode == "neg-random-d100":
            print("[NEG-RANDOM-D100] 保持世界摘要与期末摘要不变，篡改单旬 d100 验证随机输入等价门禁必须失败...")
            bundle = _load_or_run_random_bundle(engine_abs, args.neg_fixture_json)
            obs_b = copy.deepcopy(bundle["obs"])
            no_obs_b = copy.deepcopy(bundle["no_obs"])
            orig_d100 = int(no_obs_b["_turn_random_detail"][127]["d100"])
            no_obs_b["_turn_random_detail"][127]["d100"] = (orig_d100 % 100) + 1
            out["tamper_meta"] = {
                "index": 127,
                "slot": no_obs_b["_turn_random_detail"][127]["slot"],
                "orig_d100": orig_d100,
                "tampered_d100": no_obs_b["_turn_random_detail"][127]["d100"],
            }
            _check_observer_equivalence("h1(neg-random-d100)", obs_b, no_obs_b, expected_turns=360)
            raise AssertionError("neg-random-d100 未拒绝")

        if args.mode == "neg-random-missing":
            print("[NEG-RANDOM-MISSING] 保持世界摘要与期末摘要不变，删去单旬随机记录验证完整性门禁必须失败...")
            bundle = _load_or_run_random_bundle(engine_abs, args.neg_fixture_json)
            obs_b = copy.deepcopy(bundle["obs"])
            no_obs_b = copy.deepcopy(bundle["no_obs"])
            dropped = no_obs_b["_turn_random_detail"].pop(127)
            out["missing_meta"] = {
                "dropped_index": 127,
                "dropped_slot": dropped["slot"],
                "remaining_len": len(no_obs_b["_turn_random_detail"]),
            }
            _check_observer_equivalence("h1(neg-random-missing)", obs_b, no_obs_b, expected_turns=360)
            raise AssertionError("neg-random-missing 未拒绝")

        if args.mode in ("all", "fixtures"):
            print("[1/4] 实跑五类最小账本夹具（现行保留规则）...")
            out["minimal_ledger_fixtures"] = run_minimal_ledger_fixtures(engine_abs)
            print("  最小账本 5/5 PASS (abm_independent, overlap_preserved, same_prov_unverified, disband_perm_diff, rank3+clamp0)")

        ev_cached = None
        rand_bundle = None
        if args.mode in ("all", "evidence"):
            print("[2/4] 复跑 h1 (20261129-h1 自然胜, 360 旬同档开关对照含全量随机输入 + 第 55/56 旬同快照反事实)...")
            ev_cached = run_h1_overlap_evidence(engine_abs, include_random_pair=(args.mode == "all"))
            rand_bundle = ev_cached.pop("_random_equiv_bundle", None)
            out["h1_overlap_evidence"] = ev_cached
            es = ev_cached["h1_end_summary"]
            st = ev_cached["e10_full_stats"]
            eq1 = ev_cached["h1_observer_equivalence_360"]
            print(
                f"  h1 PASS: 4地区={es['min_4region']} tc={es['tc']} G2-G5={ev_cached['h1_hard_gates']['all_pass']} "
                f"res={ev_cached['h1_hard_gates']['j2_residual_count']} | 随机等价={eq1['turns_verified']}/360(sha相等={eq1['random_sha256_equal']}) "
                f"| E10结算={st['e10_tick_turns']}旬 ab_dmin_xd(正/零/负)={st['e10_ab_dmin_xd_pos_turns']}/{st['e10_ab_dmin_xd_zero_turns']}/{st['e10_ab_dmin_xd_neg_turns']} "
                f"写回min非零={st['abm_writeback_xd_min_nonzero_turns']} 起事且负dmin={st['rebel_hit_with_neg_dmin_turns']} "
                f"| duplicate_proven={ev_cached['duplicate_impact_proven']}"
            )

        if args.mode in ("all", "h2"):
            print("[3/4] 复跑 h2 (20261129-h2 受控胜 d20=16, 360 旬同档开关对照含全量随机输入)...")
            h2_obs = _run_branch_with_random_capture(engine_abs, "20261129-h2", 48, "E07", years=10, force_d20=16, enable_observer=True)
            h2_no_obs = _run_branch_with_random_capture(engine_abs, "20261129-h2", 48, "E07", years=10, force_d20=16, enable_observer=False)
            h2_equiv = _check_observer_equivalence("h2", h2_obs, h2_no_obs, expected_turns=360)
            assert h2_obs["end_summary"]["first_deficit_turn"] == 191 and h2_obs["end_summary"]["arrears_count"] == 169
            out["h2_attribution_baseline"] = {
                "end_summary": h2_obs["end_summary"],
                "hard_gates": h2_obs["hard_gates"],
                "observer_equivalence_360": h2_equiv,
                "h2_cases": h2_obs["cases"],
                "h2_accounting": h2_obs["accounting"],
            }
            es2 = h2_obs["end_summary"]
            print(
                f"  h2 PASS: 4地区={es2['min_4region']} tc={es2['tc']} 首次亏空={es2['first_deficit_turn']} 欠饷={es2['arrears_count']} "
                f"随机等价={h2_equiv['turns_verified']}/360(sha相等={h2_equiv['random_sha256_equal']}) "
                f"G2-G5={h2_obs['hard_gates']['all_pass']} res={h2_obs['hard_gates']['j2_residual_count']}"
            )

        if args.mode == "all":
            print("[4/4] 在独占临时目录逐一以子进程实跑四项独立反例并核验退出码、reason 与实际输出...")
            tmp_neg = tempfile.mkdtemp(prefix="xchao-overlap-neg-")
            try:
                ev_p = os.path.join(tmp_neg, "h1_ev.json")
                rand_p = os.path.join(tmp_neg, "h1_rand_bundle.json")
                with open(ev_p, "w", encoding="utf-8") as f:
                    json.dump(ev_cached, f, ensure_ascii=False)
                with open(rand_p, "w", encoding="utf-8") as f:
                    json.dump(rand_bundle, f, ensure_ascii=False)

                neg_specs = [
                    ("neg_claim", "neg-claim", ["--evidence-json", ev_p], "duplicate_same_case_same_turn_impact_unproven"),
                    ("neg_conflict", "neg-conflict", ["--evidence-json", ev_p], "conflicting_or_manual_review_required"),
                    ("neg_random_d100", "neg-random-d100", ["--neg-fixture-json", rand_p], "random_input_mismatch"),
                    ("neg_random_missing", "neg-random-missing", ["--neg-fixture-json", rand_p], "random_input_incomplete"),
                ]
                neg_results = {}
                for key, sub_mode, extra_args, expected_reason in neg_specs:
                    neg_out_p = os.path.join(tmp_neg, f"{key}_out.json")
                    assert not os.path.exists(neg_out_p)
                    cmd = [
                        sys.executable,
                        "-B",
                        "-u",
                        os.path.abspath(__file__),
                        "--engine-dir",
                        engine_abs,
                        "--mode",
                        sub_mode,
                        *extra_args,
                        "--out",
                        neg_out_p,
                    ]
                    proc = subprocess.run(cmd, capture_output=True, text=True, check=False)
                    assert proc.returncode == 1, (key, proc.returncode, proc.stdout, proc.stderr)
                    assert os.path.isfile(neg_out_p), f"{key} 未生成输出文件 {neg_out_p}"
                    neg_payload = json.load(open(neg_out_p, encoding="utf-8"))
                    assert neg_payload.get("mode") == sub_mode, (key, neg_payload.get("mode"))
                    assert neg_payload.get("rejected") is True, (key, neg_payload)
                    hg = (neg_payload.get("rejected_branch") or {}).get("hard_gates") or {}
                    assert hg.get("reason") == expected_reason, (key, expected_reason, hg)
                    if key == "neg_conflict":
                        obs_c = hg.get("observed") or {}
                        assert (
                            obs_c.get("turn_55_ab_dmin_xd") == -2
                            and obs_c.get("turn_56_ab_dmin_xd") == -1
                            and obs_c.get("duplicate_impact_proven") is True
                        ), obs_c
                    if key == "neg_random_d100":
                        assert hg.get("index") == 127 and hg.get("obs", {}).get("d100") != hg.get("no_obs", {}).get("d100"), hg
                    if key == "neg_random_missing":
                        assert hg.get("obs_len") == 360 and hg.get("no_obs_len") == 359, hg
                    neg_results[key] = {
                        "mode": sub_mode,
                        "exit_code": proc.returncode,
                        "rejected": True,
                        "reason": hg["reason"],
                        "error": neg_payload["rejected_branch"]["error"],
                        "hard_gates": hg,
                    }
                    print(f"  {sub_mode} PASS: 实际退出码={proc.returncode}, reason={hg['reason']}")
                out["negative_gates"] = neg_results
            finally:
                shutil.rmtree(tmp_neg, ignore_errors=True)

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
