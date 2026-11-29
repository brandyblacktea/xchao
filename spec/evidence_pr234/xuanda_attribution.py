#!/usr/bin/env python3
"""宣大边患与十年民心隔离归因只读诊断脚本（支持任意工作区 --engine-dir 与 --self-test 回归）。"""
import argparse
import json
import os
import shutil
import sys
import tempfile

SEEDS = ["20261021-s1", "20261021-s2", "20261021-s3"]


def _load_repo_modules(engine_dir: str):
    engine_dir = os.path.abspath(engine_dir)
    if engine_dir not in sys.path:
        sys.path.insert(0, engine_dir)
    import sim
    import socsim
    import evlog
    import auto

    tools_parent = engine_dir
    if not os.path.isdir(os.path.join(tools_parent, "tools")):
        tools_parent = os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
    if tools_parent not in sys.path:
        sys.path.append(tools_parent)
    from tools import abm_longrun as al
    return sim, socsim, evlog, auto, al


def _validate_j3_report(rep: dict) -> tuple[bool, str]:
    runs = rep.get("runs") or []
    if not runs:
        return False, "empty_runs"
    r0 = runs[0]
    th = r0.get("thresholds") or {}
    for k in ("conservation", "numeric_valid", "event_spam", "zero_model_calls"):
        if not (th.get(k) or {}).get("pass", False):
            return False, f"hard_gate_failed:{k}"
    res_cnt = (th.get("conservation") or {}).get("residual_count")
    if res_cnt != 0:
        return False, f"residual_nonzero:{res_cnt}"
    return True, "ok"


def _run_one(engine_dir: str, seed: str, years: int, isolate_border: bool):
    """在隔离临时目录跑单支 J3 十年（360 旬），返回完整逐旬轨迹与 J2 因果统计。"""
    sim, socsim, evlog, auto, al = _load_repo_modules(engine_dir)
    y10_start_turn = (years - 1) * 36  # 零基旬号：10 年末年为 324..359 共 36 旬

    turn_records = []
    arrears_events = []
    forced_ctx = {"active": False, "cur_turn_arrears_dmin": 0, "cur_turn_arrears_min_pair": None}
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
        "arrears_actual_drop_count": 0,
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
        if forced_ctx["active"] and w.get("tc", 0) < 0 and k == "min:宣大" and v == -5:
            before_m = w["prov"]["宣大"]["min"]
            res = orig_eff(w, k, v)
            after_m = w["prov"]["宣大"]["min"]
            forced_ctx["cur_turn_arrears_min_pair"] = (before_m, after_m)
            forced_ctx["cur_turn_arrears_dmin"] += (after_m - before_m)
            return res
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
        forced_ctx["active"] = True
        forced_ctx["cur_turn_arrears_dmin"] = 0
        forced_ctx["cur_turn_arrears_min_pair"] = None
        try:
            out = orig_forced_events(w, dice, notes)
        finally:
            forced_ctx["active"] = False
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
                if t_cur >= y10_start_turn:
                    border_stats["arrears_count_y10"] += 1
                border_stats["arrears_nominal_dmin_xuanda"] -= 5
                if border_stats["first_arrears_turn"] is None:
                    border_stats["first_arrears_turn"] = t_cur
                d20_val = None
                for item in after_log:
                    if isinstance(item, str) and item.startswith("哗变:d20="):
                        d20_val = int(item.split("=", 1)[1])
                        border_stats["huabian_rolls"].append({"turn": t_cur, "d20": d20_val})
                mutiny = "边军哗变" in m
                if mutiny:
                    border_stats["huabian_mutiny_count"] += 1
                mpair = forced_ctx["cur_turn_arrears_min_pair"]
                dmin = forced_ctx["cur_turn_arrears_dmin"]
                if dmin < 0:
                    border_stats["arrears_actual_drop_count"] += 1
                arrears_events.append({
                    "turn": t_cur,
                    "tc": w.get("tc"),
                    "min_before": mpair[0] if mpair else None,
                    "min_after": mpair[1] if mpair else None,
                    "dmin": dmin,
                    "huabian_d20": d20_val,
                    "mutiny": mutiny,
                })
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

    gate_ok, gate_reason = _validate_j3_report(rep)
    if not gate_ok:
        raise RuntimeError(f"J3 hard gate failed for seed={seed} isolate_border={isolate_border}: {gate_reason}")

    # 从真实落盘 J2 步及军饷效应上下文精确统计实际写回差额（不依赖被隔离的 beilu）
    steps = captured["steps"]
    arrears_turns = {ev["turn"] for ev in arrears_events}
    arrears_j2_steps_list = [s for s in steps if s.get("k") == "forced" and s.get("turn") in arrears_turns]
    actual_wb = {
        "raid_expire_actual_dmin_xuanda": 0,
        "rukou_actual_dmin_xuanda": 0,
        "rukou_actual_dpop_xuanda": 0.0,
        "rukou_actual_darmy_xuanda": 0.0,
        "arrears_actual_dmin_xuanda": sum(ev["dmin"] for ev in arrears_events),
        "arrears_j2_steps": len(arrears_j2_steps_list),
    }
    for s in steps:
        d = s.get("d") or {}
        if s.get("k") == "settle" and "flags.raid" in d and "prov.宣大.min" in d:
            old_v, new_v = d["flags.raid"]
            if old_v == 1 and new_v is None:
                m_old, m_new = d["prov.宣大.min"]
                actual_wb["raid_expire_actual_dmin_xuanda"] += (m_new - m_old)
        elif s.get("k") == "forced":
            if "beilu" in d and d["beilu"][1] < d["beilu"][0] and "prov.宣大.min" in d:
                actual_wb["rukou_actual_dmin_xuanda"] += (d["prov.宣大.min"][1] - d["prov.宣大.min"][0])
                if "prov.宣大.pop" in d:
                    actual_wb["rukou_actual_dpop_xuanda"] = round(actual_wb["rukou_actual_dpop_xuanda"] + (d["prov.宣大.pop"][1] - d["prov.宣大.pop"][0]), 2)
                if "army.xuanda" in d:
                    actual_wb["rukou_actual_darmy_xuanda"] = round(actual_wb["rukou_actual_darmy_xuanda"] + (d["army.xuanda"][1] - d["army.xuanda"][0]), 2)

    border_stats["actual_writeback"] = actual_wb
    border_stats["huabian_rolls_count"] = len(border_stats["huabian_rolls"])
    border_stats["huabian_first_roll"] = border_stats["huabian_rolls"][0] if border_stats["huabian_rolls"] else None
    border_stats["huabian_rolls_sample"] = border_stats["huabian_rolls"][:5]
    border_stats["arrears_events_sample"] = arrears_events[:8]
    del border_stats["huabian_rolls"]

    return {
        "report": rep["runs"][0],
        "turn_records": turn_records,
        "border_stats": border_stats,
        "arrears_turns": arrears_turns,
        "steps": steps,
    }


def _compare_pair(norm, attr, years: int = 10):
    expected_turns = years * 36
    n_recs, a_recs = norm["turn_records"], attr["turn_records"]
    first_main_mismatch = None
    first_forced_dice_mismatch = None

    if len(n_recs) != expected_turns or len(a_recs) != expected_turns:
        first_main_mismatch = {
            "reason": "length_mismatch",
            "expected_turns": expected_turns,
            "normal_len": len(n_recs),
            "attr_len": len(a_recs),
        }
    else:
        for i in range(expected_turns):
            nr, ar = n_recs[i], a_recs[i]
            if nr.get("turn") != i or ar.get("turn") != i:
                first_main_mismatch = {
                    "reason": "turn_order_mismatch",
                    "expected_turn": i,
                    "normal_turn": nr.get("turn"),
                    "attr_turn": ar.get("turn"),
                }
                break
            n_non_border = nr.get("event") if nr.get("event") != "北虏扰边" else "__BORDER__"
            a_non_border = ar.get("event") if ar.get("event") != "北虏扰边" else "__BORDER__"
            if (
                nr.get("d100") != ar.get("d100")
                or n_non_border != a_non_border
                or nr.get("prov") != ar.get("prov")
                or nr.get("beike") != ar.get("beike")
                or nr.get("rand_dice") != ar.get("rand_dice")
            ):
                reason = "rand_dice_mismatch" if nr.get("rand_dice") != ar.get("rand_dice") and nr.get("d100") == ar.get("d100") and n_non_border == a_non_border else "main_random_mismatch"
                first_main_mismatch = {
                    "reason": reason,
                    "turn": i,
                    "normal": {
                        "d100": nr.get("d100"), "event": nr.get("event"), "prov": nr.get("prov"),
                        "beike": nr.get("beike"), "rand_dice": nr.get("rand_dice"),
                    },
                    "attr": {
                        "d100": ar.get("d100"), "event": ar.get("event"), "prov": ar.get("prov"),
                        "beike": ar.get("beike"), "rand_dice": ar.get("rand_dice"),
                    },
                }
                break

        for i in range(expected_turns):
            nr, ar = n_recs[i], a_recs[i]
            if first_forced_dice_mismatch is None and nr.get("forced_dice") != ar.get("forced_dice"):
                first_forced_dice_mismatch = {
                    "turn": i,
                    "normal_forced_dice": nr.get("forced_dice"),
                    "attr_forced_dice": ar.get("forced_dice"),
                }
                break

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
    a_by_id = {s["id"]: s for s in a_steps}
    first_rukou_step = next((s for s in n_steps if s.get("k") == "forced" and any("beilu" in k or "宣大" in k for k in (s.get("d") or {}))), None)
    attr_arrears_turns = attr.get("arrears_turns") or set()
    first_arrears_attr = next((s for s in a_steps if s.get("k") == "forced" and s.get("turn") in attr_arrears_turns), None)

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

    return {
        "expected_turns": expected_turns,
        "normal_turns": len(n_recs),
        "attr_turns": len(a_recs),
        "main_random_aligned_360": first_main_mismatch is None,
        "first_main_mismatch": first_main_mismatch,
        "first_forced_dice_mismatch": first_forced_dice_mismatch,
        "first_j2_diverge": first_diverge,
        "first_rukou_j2_step": _trace(first_rukou_step, by_id),
        "first_arrears_attr_j2_step": _trace(first_arrears_attr, a_by_id),
    }


def _run_self_tests(engine_dir: str) -> int:
    """运行 5 项针对性反例与民心非零实扣回归测试。"""
    sim, _, evlog, _, _ = _load_repo_modules(engine_dir)

    def _rec(t, d100=50, ev="风调雨顺", pv="浙江", bk=None, rd=None):
        return {"turn": t, "d100": d100, "event": ev, "prov": pv, "beike": bk, "rand_dice": rd or ["主:d100=50"], "forced_dice": []}

    # 反例 1：1 行对空轨迹
    r1 = _compare_pair({"turn_records": [_rec(0)], "steps": []}, {"turn_records": [], "steps": [], "arrears_turns": set()}, years=10)
    assert not r1["main_random_aligned_360"] and r1["first_main_mismatch"]["reason"] == "length_mismatch", r1

    # 反例 2：缺行 / 乱序旬号
    full_a = [_rec(i) for i in range(360)]
    bad_order = [_rec(i) for i in range(360)]
    bad_order[10], bad_order[11] = bad_order[11], bad_order[10]
    r2 = _compare_pair({"turn_records": full_a, "steps": []}, {"turn_records": bad_order, "steps": [], "arrears_turns": set()}, years=10)
    assert not r2["main_random_aligned_360"] and r2["first_main_mismatch"]["reason"] == "turn_order_mismatch", r2

    # 反例 3：主骰/事件相同但 rand_dice 查缉骰 4->13 变动
    full_b = [_rec(i, rd=["主:d100=50", "查缉:d20=4"]) for i in range(360)]
    full_c = [_rec(i, rd=["主:d100=50", "查缉:d20=4"]) for i in range(360)]
    full_c[42]["rand_dice"] = ["主:d100=50", "查缉:d20=13"]
    r3 = _compare_pair({"turn_records": full_b, "steps": []}, {"turn_records": full_c, "steps": [], "arrears_turns": set()}, years=10)
    assert not r3["main_random_aligned_360"] and r3["first_main_mismatch"]["reason"] == "rand_dice_mismatch" and r3["first_main_mismatch"]["turn"] == 42, r3

    # 反例 4：J3 守恒失败 / 残差 1 必须判失败
    bad_rep = {"runs": [{"thresholds": {"conservation": {"pass": False, "residual_count": 1}, "numeric_valid": {"pass": True}, "event_spam": {"pass": True}, "zero_model_calls": {"pass": True}}}]}
    ok, reason = _validate_j3_report(bad_rep)
    assert not ok and "conservation" in reason, (ok, reason)

    # 回归 5：民心非零（min=18）且隔离组禁写 beilu 时，军饷实扣 -5（18->13）及 J2 forced 步与前因可解
    w = sim.INIT()
    w["turn"] = 275
    w["tc"] = -0.2
    w["beilu"] = 40
    w["prov"]["宣大"]["min"] = 18
    w["minxin"] = 50
    w["flags"].pop("raid", None)
    dice = sim.Dice("reg-arrears-nonzero")
    notes = []
    pre_min = w["prov"]["宣大"]["min"]
    orig_eff = sim.eff
    with tempfile.TemporaryDirectory() as td:
        wp = os.path.join(td, "world.json")
        with open(wp, "w", encoding="utf-8") as f:
            json.dump(w, f, ensure_ascii=False)
        st = sim.Store(wp)
        old_bytes = open(wp, "rb").read()
        evlog.begin(st, w, is_init=False)
        with evlog.step(w, "settle", always_emit=True) as s0:
            pass
        try:
            def iso_eff(ww, k, v):
                if k == "beilu":
                    return
                return orig_eff(ww, k, v)
            sim.eff = iso_eff
            with evlog.step(w, "forced", dice=dice, always_emit=True):
                fe_out = sim.forced_events(w, dice, notes)
        finally:
            sim.eff = orig_eff
        evlog.commit_save(st, old_bytes, w, backup=False)
        post_min = w["prov"]["宣大"]["min"]
        assert any(x.startswith("太仓亏空拖欠军饷") for x in fe_out), fe_out
        assert pre_min == 18 and post_min == 13 and (post_min - pre_min) == -5, (pre_min, post_min)
        steps = evlog.read_steps(st, include_voided=False)
        by_id = {s["id"]: s for s in steps}
        fstep = next(s for s in steps if s.get("k") == "forced")
        assert fstep["d"].get("prov.宣大.min") == [18, 13] and fstep["cause"] and all(c in by_id for c in fstep["cause"]), fstep

    print("[SELF-TEST] 5/5 passed: length_mismatch, turn_order_mismatch, rand_dice_mismatch, j3_gate_fail, arrears_nonzero_min_18_to_13")
    return 0


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--engine-dir", required=True)
    parser.add_argument("--years", type=int, default=10)
    parser.add_argument("--normal-only", action="store_true")
    parser.add_argument("--self-test", action="store_true")
    parser.add_argument("--out", default="")
    args = parser.parse_args()

    if args.self_test:
        sys.exit(_run_self_tests(args.engine_dir))
    if not args.out:
        parser.error("--out is required unless --self-test is set")

    out = {"engine_dir": os.path.abspath(args.engine_dir), "years": args.years, "seeds": {}}
    all_aligned = True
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
            cmp_res = _compare_pair(norm, attr, years=args.years)
            if not cmp_res["main_random_aligned_360"]:
                all_aligned = False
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
    if not args.normal_only and not all_aligned:
        sys.exit(1)


if __name__ == "__main__":
    main()
