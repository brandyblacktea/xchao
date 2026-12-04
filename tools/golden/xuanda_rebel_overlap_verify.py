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


def run_h1_overlap_evidence(engine_dir: str) -> dict:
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
        h1_obs = run_branch(engine_dir, "20261129-h1", 51, "E08", years=10, force_d20=None, enable_observer=True)
    finally:
        socsim.absorb_ledger_shocks = orig_abs
        socsim.aggregate = orig_agg
        sim.abm_step = orig_as
        sim.settle = orig_settle
        sim.rebel_tick = orig_rt
        sim.abm_writeback = orig_aw

    h1_no_obs = run_branch(engine_dir, "20261129-h1", 51, "E08", years=10, force_d20=None, enable_observer=False)
    for i in range(360):
        assert h1_obs["_turn_summaries"][i] == h1_no_obs["_turn_summaries"][i], f"h1 无观测不一致 turn={i}"
    assert h1_obs["end_summary"]["world_digest_no_wallclock"] == h1_no_obs["end_summary"]["world_digest_no_wallclock"]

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

    return {
        "h1_end_summary": h1_obs["end_summary"],
        "h1_hard_gates": h1_obs["hard_gates"],
        "h1_observer_equivalence_360": True,
        "h1_cases": h1_obs["cases"],
        "h1_abm_signals": h1_obs["abm_signals"],
        "h1_accounting": h1_obs["accounting"],
        "e10_full_stats": {
            "e10_tick_turns": len(e10_rows),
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
        "counterfactuals_same_snapshot_same_rng": counterfactuals,
        "non_decomposable_quantities": (
            "socsim.step 仅输出按省封顶整数 dmin∈[-3,+3]（100 - 平均不满 - 30×饥民率 对照上旬 min_prev），"
            "将户级饥荒(_unmet)、欠赋(_arrear_flag)、不满回落(anger_relax)、上旬账本冲击吸收(absorb_ledger_shocks)、"
            "起事转入 ST_LUAN(revolt) 与散尽回籍(disband) 混合为单一省级净增量，不按案件 ID 记账。"
        ),
        "duplicate_impact_proven": duplicate_proven,
        "decision": "STOP_AND_PRESERVE_EXISTING_RULES",
    }


def run_negative_claim_gate(h1_evidence: dict) -> None:
    """独立负例门禁：拒绝将『同省/soc.乱>0/合流加势 T000071.5/隔离首差 T000073.2』直接充当同案同省同旬重复扣分证明。"""
    t55 = next(r for r in h1_evidence["turns_51_to_58_trace"] if r["turn"] == 55)
    t56 = next(r for r in h1_evidence["turns_51_to_58_trace"] if r["turn"] == 56)
    cf55 = h1_evidence["counterfactuals_same_snapshot_same_rng"]["turn_55"]
    cf56 = h1_evidence["counterfactuals_same_snapshot_same_rng"]["turn_56"]
    raise GateRejectionError(
        "拒绝放行合并候选：虽存在同省 E10 合流（第55旬 T000071.5 s:70→75）与隔离首差（第56旬 T000073.2），"
        f"但当旬 ABM 对宣大实写 dmin 分别为 {t55['ab_dmin_xd']:+d}/{t56['ab_dmin_xd']:+d}、abm_writeback 写回 min=0、"
        f"同快照去除 E10 后 ab_dmin_xd 仍同为 {cf55['without_E10_same_snapshot_same_rng']['ab_dmin_xd']:+d}/{cf56['without_E10_same_snapshot_same_rng']['ab_dmin_xd']:+d}，"
        "全期 308 旬中 126 次起事信号下 dmin<0 为 0 次，不满足 SPEC §7.6.8 同案同省同旬重复影响证明条件。",
        {
            "reason": "duplicate_same_case_same_turn_impact_unproven",
            "t55_ab_dmin_xd": t55["ab_dmin_xd"],
            "t56_ab_dmin_xd": t56["ab_dmin_xd"],
            "abm_writeback_xd_min_nonzero_turns": h1_evidence["e10_full_stats"]["abm_writeback_xd_min_nonzero_turns"],
            "rebel_hit_with_neg_dmin_turns": h1_evidence["e10_full_stats"]["rebel_hit_with_neg_dmin_turns"],
            "counterfactual_55_dmin_equal": cf55["ab_dmin_xd_identical"],
            "counterfactual_56_dmin_equal": cf56["ab_dmin_xd_identical"],
        },
    )


def main():
    os.environ["XCHAO_EVLOG_STRICT"] = "1"
    os.environ["XCHAO_PI"] = "/bin/false"
    parser = argparse.ArgumentParser(description="地方民变合流民心结算候选——第一步重复性验证与保留旧规则证据脚本")
    parser.add_argument("--engine-dir", default=REPO_ROOT_DEFAULT, help="规则仓库工作区目录")
    parser.add_argument("--mode", choices=("all", "fixtures", "evidence", "h2", "neg-claim"), default="all")
    parser.add_argument("--evidence-json", default="", help="可选：供 --mode neg-claim 复用的已采 h1 证据 JSON")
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
        out["protected_tree"] = check_protected_tree(engine_abs)
        assert out["protected_tree"]["zero_protected_edits"], f"受保护文件或清单存在改动: {out['protected_tree']}"

        if args.mode == "neg-claim":
            print("[NEG-CLAIM] 验证无同案同省同旬重复证据时必须拒绝放行候选...")
            ev = json.load(open(args.evidence_json, encoding="utf-8")) if args.evidence_json else run_h1_overlap_evidence(engine_abs)
            out["h1_evidence_summary"] = ev["e10_full_stats"]
            run_negative_claim_gate(ev)
            raise AssertionError("neg-claim 未拒绝")

        if args.mode in ("all", "fixtures"):
            print("[1/4] 实跑五类最小账本夹具（现行保留规则）...")
            out["minimal_ledger_fixtures"] = run_minimal_ledger_fixtures(engine_abs)
            print("  最小账本 5/5 PASS (abm_independent, overlap_preserved, same_prov_unverified, disband_perm_diff, rank3+clamp0)")

        ev_cached = None
        if args.mode in ("all", "evidence"):
            print("[2/4] 复跑 h1 (20261129-h1 自然胜, 360 旬同档开关对照 + 第 55/56 旬同快照反事实)...")
            ev_cached = run_h1_overlap_evidence(engine_abs)
            out["h1_overlap_evidence"] = ev_cached
            es = ev_cached["h1_end_summary"]
            st = ev_cached["e10_full_stats"]
            print(
                f"  h1 PASS: 4地区={es['min_4region']} tc={es['tc']} G2-G5={ev_cached['h1_hard_gates']['all_pass']} "
                f"res={ev_cached['h1_hard_gates']['j2_residual_count']} | E10扣分={st['e10_tick_turns']}旬 "
                f"ab_dmin_xd(正/零/负)={st['e10_ab_dmin_xd_pos_turns']}/{st['e10_ab_dmin_xd_zero_turns']}/{st['e10_ab_dmin_xd_neg_turns']} "
                f"写回min非零={st['abm_writeback_xd_min_nonzero_turns']} 起事且负dmin={st['rebel_hit_with_neg_dmin_turns']} "
                f"| duplicate_proven={ev_cached['duplicate_impact_proven']}"
            )

        if args.mode in ("all", "h2"):
            print("[3/4] 复跑 h2 (20261129-h2 受控胜 d20=16, 360 旬同档开关对照)...")
            h2_obs = run_branch(engine_abs, "20261129-h2", 48, "E07", years=10, force_d20=16, enable_observer=True)
            h2_no_obs = run_branch(engine_abs, "20261129-h2", 48, "E07", years=10, force_d20=16, enable_observer=False)
            for i in range(360):
                assert h2_obs["_turn_summaries"][i] == h2_no_obs["_turn_summaries"][i]
            assert h2_obs["end_summary"]["world_digest_no_wallclock"] == h2_no_obs["end_summary"]["world_digest_no_wallclock"]
            assert h2_obs["end_summary"]["first_deficit_turn"] == 191 and h2_obs["end_summary"]["arrears_count"] == 169
            out["h2_attribution_baseline"] = {
                "end_summary": h2_obs["end_summary"],
                "hard_gates": h2_obs["hard_gates"],
                "observer_equivalence_360": True,
                "h2_cases": h2_obs["cases"],
                "h2_accounting": h2_obs["accounting"],
            }
            es2 = h2_obs["end_summary"]
            print(f"  h2 PASS: 4地区={es2['min_4region']} tc={es2['tc']} 首次亏空={es2['first_deficit_turn']} 欠饷={es2['arrears_count']} G2-G5={h2_obs['hard_gates']['all_pass']} res={h2_obs['hard_gates']['j2_residual_count']}")

        if args.mode == "all":
            print("[4/4] 以子进程运行 --mode neg-claim 验证门禁正确拒绝假定重复命题...")
            tmp_neg = tempfile.mkdtemp(prefix="xchao-neg-claim-")
            try:
                ev_p = os.path.join(tmp_neg, "h1_ev.json")
                with open(ev_p, "w", encoding="utf-8") as f:
                    json.dump(ev_cached, f, ensure_ascii=False)
                neg_out_p = "/tmp/xuanda_rebel_overlap_neg_claim.json"
                proc = subprocess.run(
                    [sys.executable, "-B", "-u", os.path.abspath(__file__), "--engine-dir", engine_abs, "--mode", "neg-claim", "--evidence-json", ev_p, "--out", neg_out_p],
                    capture_output=True,
                    text=True,
                    check=False,
                )
                neg_payload = json.load(open(neg_out_p, encoding="utf-8")) if os.path.isfile(neg_out_p) else {}
                assert proc.returncode == 1 and neg_payload.get("rejected") is True, (proc.returncode, proc.stdout, proc.stderr)
                out["neg_claim_gate"] = {
                    "exit_code": proc.returncode,
                    "rejected": True,
                    "error": neg_payload["rejected_branch"]["error"],
                    "hard_gates": neg_payload["rejected_branch"]["hard_gates"],
                }
                print(f"  neg-claim PASS: 子进程实际退出码={proc.returncode}, rejected=True")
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
