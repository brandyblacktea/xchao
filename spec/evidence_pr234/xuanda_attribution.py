#!/usr/bin/env python3
"""宣大边患与十年民心隔离归因只读诊断脚本（隔离目录运行，不改动仓库规则）。"""
import argparse
import json
import os
import shutil
import sys
import tempfile

SEEDS = ["20261021-s1", "20261021-s2", "20261021-s3"]


def _load_repo_modules(engine_dir: str):
    repo_root = "/home/antigravity/brandyblacktea/xchao-sim"
    if repo_root not in sys.path:
        sys.path.append(repo_root)
    if engine_dir not in sys.path:
        sys.path.insert(0, engine_dir)
    import sim
    import socsim
    import evlog
    import auto
    return sim, socsim, evlog, auto


def _run_one(engine_dir: str, seed: str, years: int, isolate_border: bool):
    """在隔离临时目录跑单支 J3 十年（360 旬），返回完整逐旬轨迹与 J2 因果统计。"""
    sim, socsim, evlog, auto = _load_repo_modules(engine_dir)
    from tools import abm_longrun as al

    turn_records = []
    border_stats = {
        "raid_events": 0,
        "raid_expire_penalties": 0,
        "raid_expire_nominal_dmin": 0,
        "rukou_count": 0,
        "rukou_nominal_dmin_xuanda": 0,
        "rukou_nominal_dpop_xuanda": 0.0,
        "rukou_nominal_darmy_xuanda": 0.0,
        "rukou_nominal_dminxin": 0,
        "arrears_count_360": 0,
        "arrears_count_y10": 0,
        "arrears_nominal_dmin_xuanda": 0,
        "huabian_rolls": [],
        "huabian_mutiny_count": 0,
        "chubing_beilu_count": 0,
        "chubing_beilu_silver": 0.0,
        "first_raid_turn": None,
        "first_rukou_turn": None,
        "first_arrears_turn": None,
    }

    orig_eff = sim.eff
    orig_random_event = sim.random_event
    orig_forced_events = sim.forced_events
    orig_settle = sim.settle
    orig_do_chubing = sim.do_chubing

    def hooked_eff(w, k, v):
        if isolate_border and k == "beilu":
            return
        return orig_eff(w, k, v)

    def hooked_settle(w, dice, notes):
        res = orig_settle(w, dice, notes)
        if not isolate_border:
            for n in notes:
                if "北虏扰边未应，宣大民心 −5" in n:
                    border_stats["raid_expire_penalties"] += 1
                    border_stats["raid_expire_nominal_dmin"] -= 5
        return res

    def hooked_random_event(w, dice, notes):
        before_len = len(getattr(dice, "log", []))
        out = orig_random_event(w, dice, notes)
        after_log = list(getattr(dice, "log", []))[before_len:]
        orig_ev = out.get("事件")
        if orig_ev == "北虏扰边":
            border_stats["raid_events"] += 1
            if border_stats["first_raid_turn"] is None:
                border_stats["first_raid_turn"] = int(w["turn"])
            if isolate_border:
                w["flags"].pop("raid", None)
                out["事件"] = "无事"
                out["后果"] = "[归因隔离] 边患已隔离"
        turn_records.append({
            "turn": int(w["turn"]),
            "d100": out.get("d100"),
            "event": orig_ev,
            "prov": out.get("省"),
            "beike": out.get("被劾"),
            "rand_dice": after_log,
            "forced_dice": [],
            "tc": w.get("tc"),
            "min_3prov": {p: w["prov"][p]["min"] for p in ("北直隶", "浙江", "宣大")},
            "min_other": w["prov"]["其余诸省"]["min"],
            "pop_xuanda": w["prov"]["宣大"]["pop"],
        })
        return out

    def hooked_forced_events(w, dice, notes):
        before_len = len(getattr(dice, "log", []))
        out = orig_forced_events(w, dice, notes)
        after_log = list(getattr(dice, "log", []))[before_len:]
        if turn_records:
            turn_records[-1]["forced_dice"] = after_log
        t_cur = int(w["turn"])
        for m in out:
            if m.startswith("北虏入寇"):
                border_stats["rukou_count"] += 1
                border_stats["rukou_nominal_dmin_xuanda"] -= 10
                border_stats["rukou_nominal_dpop_xuanda"] -= 2.0
                border_stats["rukou_nominal_darmy_xuanda"] -= 0.5
                border_stats["rukou_nominal_dminxin"] -= 1
                if border_stats["first_rukou_turn"] is None:
                    border_stats["first_rukou_turn"] = t_cur
            elif m.startswith("太仓亏空拖欠军饷"):
                border_stats["arrears_count_360"] += 1
                if t_cur > 324:
                    border_stats["arrears_count_y10"] += 1
                border_stats["arrears_nominal_dmin_xuanda"] -= 5
                if border_stats["first_arrears_turn"] is None:
                    border_stats["first_arrears_turn"] = t_cur
                for item in after_log:
                    if isinstance(item, str) and item.startswith("哗变:d20="):
                        border_stats["huabian_rolls"].append({"turn": t_cur, "d20": int(item.split("=", 1)[1])})
                if "边军哗变" in m:
                    border_stats["huabian_mutiny_count"] += 1
        return out

    def hooked_do_chubing(w, a, dice, notes):
        if getattr(a, "target", None) == "北虏":
            border_stats["chubing_beilu_count"] += 1
            amt = float(getattr(a, "amount", 0) or 0)
            border_stats["chubing_beilu_silver"] += amt
        return orig_do_chubing(w, a, dice, notes)

    sim.eff = hooked_eff
    sim.settle = hooked_settle
    sim.random_event = hooked_random_event
    sim.forced_events = hooked_forced_events
    sim.do_chubing = hooked_do_chubing
    sim.HANDLERS["出兵"] = hooked_do_chubing

    captured = {"steps": [], "world": None}
    orig_rmtree = shutil.rmtree

    def capture_rmtree(path, *a, **kw):
        wpath = os.path.join(path, "world.json")
        if os.path.exists(wpath):
            captured["world"] = json.load(open(wpath, encoding="utf-8"))
            st = sim.Store(wpath)
            captured["steps"] = evlog.read_steps(st, include_voided=False)
        return orig_rmtree(path, *a, **kw)

    shutil.rmtree = capture_rmtree
    try:
        tmp_json = tempfile.mktemp(prefix="xuanda_j3_", suffix=".json")
        ns = argparse.Namespace(
            years=years, seeds=seed, suite=False, require_minxin=False,
            json_out=tmp_json, md_out="", mutate_conservation=None, mutate_spam=False,
        )
        al.run_j3_mode(ns)
        rep = json.load(open(tmp_json, encoding="utf-8"))
        os.remove(tmp_json)
    finally:
        shutil.rmtree = orig_rmtree
        sim.eff = orig_eff
        sim.settle = orig_settle
        sim.random_event = orig_random_event
        sim.forced_events = orig_forced_events
        sim.do_chubing = orig_do_chubing
        sim.HANDLERS["出兵"] = orig_do_chubing

    # 从真实落盘 J2 步精确统计实际写回差额
    steps = captured["steps"]
    actual_wb = {
        "raid_expire_actual_dmin_xuanda": 0,
        "rukou_actual_dmin_xuanda": 0,
        "rukou_actual_dpop_xuanda": 0.0,
        "rukou_actual_darmy_xuanda": 0.0,
        "arrears_actual_dmin_xuanda": 0,
        "arrears_j2_steps": 0,
    }
    for s in steps:
        d = s.get("d") or {}
        if s.get("k") == "settle" and "flags.raid" in d and "prov.宣大.min" in d:
            old_v, new_v = d["flags.raid"]
            if old_v == 1 and new_v is None:
                m_old, m_new = d["prov.宣大.min"]
                # 注：同一 settle 步可能含自然回漂，故单列入寇与亏空精确 forced 步写回
                actual_wb["raid_expire_actual_dmin_xuanda"] += (m_new - m_old)
        elif s.get("k") == "forced":
            if "beilu" in d and d["beilu"][1] < d["beilu"][0] and "prov.宣大.min" in d:
                actual_wb["rukou_actual_dmin_xuanda"] += (d["prov.宣大.min"][1] - d["prov.宣大.min"][0])
                if "prov.宣大.pop" in d:
                    actual_wb["rukou_actual_dpop_xuanda"] = round(actual_wb["rukou_actual_dpop_xuanda"] + (d["prov.宣大.pop"][1] - d["prov.宣大.pop"][0]), 2)
                if "army.xuanda" in d:
                    actual_wb["rukou_actual_darmy_xuanda"] = round(actual_wb["rukou_actual_darmy_xuanda"] + (d["army.xuanda"][1] - d["army.xuanda"][0]), 2)
            if d.get("tc") is None and "beilu" in d and d["beilu"][1] > d["beilu"][0]:
                actual_wb["arrears_j2_steps"] += 1
                if "prov.宣大.min" in d:
                    actual_wb["arrears_actual_dmin_xuanda"] += (d["prov.宣大.min"][1] - d["prov.宣大.min"][0])

    border_stats["actual_writeback"] = actual_wb
    border_stats["huabian_rolls_count"] = len(border_stats["huabian_rolls"])
    border_stats["huabian_first_roll"] = border_stats["huabian_rolls"][0] if border_stats["huabian_rolls"] else None
    # 压缩 huabian_rolls 列表以保持报告精简
    border_stats["huabian_rolls_sample"] = border_stats["huabian_rolls"][:5]
    del border_stats["huabian_rolls"]

    return {
        "report": rep["runs"][0],
        "turn_records": turn_records,
        "border_stats": border_stats,
        "steps": steps,
    }


def _compare_pair(norm, attr):
    n_recs, a_recs = norm["turn_records"], attr["turn_records"]
    first_main_mismatch = None
    first_forced_dice_mismatch = None
    for i in range(min(len(n_recs), len(a_recs))):
        nr, ar = n_recs[i], a_recs[i]
        n_non_border = nr["event"] if nr["event"] != "北虏扰边" else "__BORDER__"
        a_non_border = ar["event"] if ar["event"] != "北虏扰边" else "__BORDER__"
        if first_main_mismatch is None and (
            nr["d100"] != ar["d100"] or n_non_border != a_non_border or nr["prov"] != ar["prov"] or nr["beike"] != ar["beike"]
        ):
            first_main_mismatch = {
                "turn": nr["turn"],
                "normal": {"d100": nr["d100"], "event": nr["event"], "prov": nr["prov"], "beike": nr["beike"]},
                "attr": {"d100": ar["d100"], "event": ar["event"], "prov": ar["prov"], "beike": ar["beike"]},
            }
        if first_forced_dice_mismatch is None and nr["forced_dice"] != ar["forced_dice"]:
            first_forced_dice_mismatch = {
                "turn": nr["turn"],
                "normal_forced_dice": nr["forced_dice"],
                "attr_forced_dice": ar["forced_dice"],
            }

    n_steps, a_steps = norm["steps"], attr["steps"]
    first_diverge = None
    for i in range(min(len(n_steps), len(a_steps))):
        ns, as_ = n_steps[i], a_steps[i]
        nd = {k: v for k, v in (ns.get("d") or {}).items() if k != "auto.last_adv.at"}
        ad = {k: v for k, v in (as_.get("d") or {}).items() if k != "auto.last_adv.at"}
        if ns.get("k") != as_.get("k") or nd != ad:
            diff_keys = sorted(set(nd.keys()) ^ set(ad.keys()))
            for k in sorted(set(nd.keys()) & set(ad.keys())):
                if nd[k] != ad[k]:
                    diff_keys.append(k)
            first_diverge = {
                "step_index": i,
                "turn": ns.get("turn"),
                "normal_step": {"id": ns.get("id"), "k": ns.get("k"), "note": ns.get("note"), "cause": ns.get("cause")},
                "attr_step": {"id": as_.get("id"), "k": as_.get("k"), "note": as_.get("note"), "cause": as_.get("cause")},
                "diff_keys": sorted(set(diff_keys)),
            }
            break

    by_id = {s["id"]: s for s in n_steps}
    first_rukou_step = next((s for s in n_steps if s.get("k") == "forced" and any("beilu" in k or "宣大" in k for k in (s.get("d") or {}))), None)
    first_arrears_attr = next((s for s in a_steps if s.get("k") == "forced" and (s.get("d") or {}).get("beilu", [0, 0])[1] > (s.get("d") or {}).get("beilu", [0, 0])[0]), None)

    def _trace(stp, ref_by_id):
        if not stp:
            return None
        return {
            "id": stp["id"],
            "turn": stp.get("turn"),
            "k": stp.get("k"),
            "note": stp.get("note"),
            "cause": stp.get("cause"),
            "d_xuanda": {k: v for k, v in (stp.get("d") or {}).items() if "宣大" in k or "beilu" in k or "raid" in k or k == "tc"},
            "cause_resolvable": all(c in ref_by_id for c in (stp.get("cause") or [])),
        }

    a_by_id = {s["id"]: s for s in a_steps}
    return {
        "main_random_aligned_360": first_main_mismatch is None,
        "first_main_mismatch": first_main_mismatch,
        "first_forced_dice_mismatch": first_forced_dice_mismatch,
        "first_j2_diverge": first_diverge,
        "first_rukou_j2_step": _trace(first_rukou_step, by_id),
        "first_arrears_attr_j2_step": _trace(first_arrears_attr, a_by_id),
    }


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--engine-dir", required=True)
    parser.add_argument("--years", type=int, default=10)
    parser.add_argument("--normal-only", action="store_true")
    parser.add_argument("--out", required=True)
    args = parser.parse_args()

    out = {"engine_dir": args.engine_dir, "years": args.years, "seeds": {}}
    for seed in SEEDS:
        norm = _run_one(args.engine_dir, seed, args.years, isolate_border=False)
        n_es = norm["report"]["end_summary"]
        entry = {
            "normal": {
                "min_4region": {**n_es["min_3prov"], "其余诸省": n_es["min_other"]},
                "g1_pass": all(35 <= v <= 65 for v in n_es["min_3prov"].values()),
                "pop_xuanda": n_es["pop_3prov"]["宣大"],
                "tc": n_es["tc"],
                "active_rebels": n_es.get("active_rebels"),
                "forced_events_y10": n_es.get("forced_events"),
                "border_stats": norm["border_stats"],
                "hard_gates": {k: v["pass"] for k, v in norm["report"]["thresholds"].items()},
                "residual_count": norm["report"]["thresholds"]["conservation"]["residual_count"],
            }
        }
        if not args.normal_only:
            attr = _run_one(args.engine_dir, seed, args.years, isolate_border=True)
            cmp_res = _compare_pair(norm, attr)
            a_es = attr["report"]["end_summary"]
            entry["attribution_no_border"] = {
                "min_4region": {**a_es["min_3prov"], "其余诸省": a_es["min_other"]},
                "g1_range_ref": all(35 <= v <= 65 for v in a_es["min_3prov"].values()),
                "pop_xuanda": a_es["pop_3prov"]["宣大"],
                "tc": a_es["tc"],
                "active_rebels": a_es.get("active_rebels"),
                "forced_events_y10": a_es.get("forced_events"),
                "border_stats": attr["border_stats"],
                "hard_gates": {k: v["pass"] for k, v in attr["report"]["thresholds"].items()},
                "residual_count": attr["report"]["thresholds"]["conservation"]["residual_count"],
            }
            entry["comparison"] = cmp_res
            print(
                f"[{seed}] main_aligned_360={cmp_res['main_random_aligned_360']} forced_mismatch={cmp_res['first_forced_dice_mismatch']} "
                f"| arrears_360={attr['border_stats']['arrears_count_360']} actual_dmin={attr['border_stats']['actual_writeback']['arrears_actual_dmin_xuanda']}"
            )
        else:
            print(f"[{seed}] NORMAL min={entry['normal']['min_4region']} pop_xd={entry['normal']['pop_xuanda']} g1={entry['normal']['g1_pass']}")
        out["seeds"][seed] = entry
    with open(args.out, "w", encoding="utf-8") as f:
        json.dump(out, f, ensure_ascii=False, indent=2)


if __name__ == "__main__":
    main()
