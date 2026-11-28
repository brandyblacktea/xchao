#!/usr/bin/env python3
"""J7-Slice2 三支反事实对照驱动（不赈 / 赈粮 / 减税）。

从同一个浙江灾害出生后的隔离快照分叉，分别运行：
1. 不赈对照组
2. 赈粮干预组（调用真实 sim.do_zhenzai，干预判定独立记账）
3. 减税干预组（调用真实 sim.cmd_policy 颁行 蠲免:浙江=0.5）

三支使用完全相同的逐旬外生随机流（天气/随机事件骰值与顺序），
逐支定位实际首个结算差异的真实 J2 settle 步号，沿 cause 链回溯到
赈粮命令或蠲免生效前因并证明全部引用可解；输出逐旬分单位到账、
实际写回、市场后缺口、民心、状态与外生输入。
"""
import argparse
import contextlib
import copy
import io
import json
import os
import shutil
import sys
import tempfile

ROOT = os.path.abspath(os.path.join(os.path.dirname(__file__), "..", ".."))
if ROOT not in sys.path:
    sys.path.insert(0, ROOT)

import evlog  # noqa: E402
import sim  # noqa: E402
import socsim  # noqa: E402


class _MemStore:
    """隔离临时目录存档封装，复用真实 sim.Store 与备份/evlog 机制。"""

    def __init__(self, tmpdir):
        self.dir = tmpdir
        self._st = sim.Store(os.path.join(tmpdir, "world.json"))

    def init_world(self, enable_j7=True, seed="j7-cf-seed", bal=True):
        if os.path.exists(self.dir):
            shutil.rmtree(self.dir)
        os.makedirs(self.dir, exist_ok=True)
        w = sim.INIT()
        if not bal:
            w.pop("bal", None)
        w["seed"] = seed
        w["turn"] = 8  # 9月，处于夏秋之交、市场与秋粮征税敏感期
        w["date"], _ = sim.date_of(w["turn"])
        w["tc"] = 200.0
        w["grain"] = 200.0
        if enable_j7:
            w["j7"] = {
                "schemaVersion": 1,
                "enabled": True,
                "provs": ["浙江"],
                "active": {},
                "cooldownUntilTurn": {},
                "history": [],
            }
        evlog.begin(self._st, w, is_init=True)
        S = socsim.init(w, n=3000)
        w["abm"] = {
            "v": 2,
            "n": 3000,
            "provs": ["北直隶", "浙江", "宣大"],
            "lpop": [w["prov"][p]["pop"] for p in ("北直隶", "浙江", "宣大")],
        }
        self._st.save(w, abm_state=S, backup=False)
        return self._st

    def clone_to(self, dst_dir):
        if os.path.exists(dst_dir):
            shutil.rmtree(dst_dir)
        shutil.copytree(self.dir, dst_dir)
        return sim.Store(os.path.join(dst_dir, "world.json"))


def _run_act_cmd(st, typ="拨款", target="工部", amount="0.1", grain=None, actor="沈清漪", seed="1"):
    args = sim.build_parser([]).parse_args(
        ["act", "--type", typ, "--target", target, "--amount", str(amount), "--actor", actor, "--seed", str(seed)]
        + (["--grain", str(grain)] if grain is not None else [])
    )
    buf = io.StringIO()
    with contextlib.redirect_stdout(buf):
        sim.cmd_act(st, args)
    return json.loads(buf.getvalue())


def _run_policy_cmd(st, spec, turns=12):
    args = argparse.Namespace(set=spec, clear=None, turns=turns)
    buf = io.StringIO()
    with contextlib.redirect_stdout(buf):
        sim.cmd_policy(st, args)
    return json.loads(buf.getvalue())


def _find_zj_disaster_seed(ms, max_tries=500):
    """在轻量副本中快速寻找能于当旬触发浙江灾害的确定性指令种子（random_event 骰流与 ABM 无关）。"""
    probe_dir = tempfile.mkdtemp(prefix="j7_cf_probe_")
    try:
        base_w = ms._st.load()
        base_w.pop("abm", None)
        base_w.pop("j7", None)
        for i in range(max_tries):
            s_try = str(1000 + i)
            p_dir = os.path.join(probe_dir, "p")
            if os.path.exists(p_dir):
                shutil.rmtree(p_dir)
            os.makedirs(p_dir, exist_ok=True)
            st_p = sim.Store(os.path.join(p_dir, "world.json"))
            st_p.save(copy.deepcopy(base_w), backup=False)
            res = _run_act_cmd(st_p, typ="拨款", target="工部", amount="0.1", actor="沈清漪", seed=s_try)
            ev = res.get("随机事件") or {}
            if ev.get("事件") == "水旱蝗灾" and ev.get("省") == "浙江":
                return s_try
        raise RuntimeError("未在 %d 次尝试内找到浙江灾害种子" % max_tries)
    finally:
        shutil.rmtree(probe_dir, ignore_errors=True)


def _inject_high_stress_zj(st):
    """在浙江灾害出生后构造可稳定触发缺口告警的合成高压初始态（保持合法 J2 出生事实）。"""
    w = st.load()
    S = socsim.load(st.npz, w)
    h = S["h"]
    c = S["c"]
    zj_h = h["prov"] == 1
    zj_c = c["cprov"] == 1
    h["grain"][zj_h] = 0.0
    h["silver"][zj_h] = 0.01
    h["hung"][zj_h] = 0.65
    h["anger"][zj_h] = 68.0
    c["mstock"][zj_c] = 0.0
    c["inbound"][zj_c] = 0.0
    st.save(w, abm_state=S, backup=False)


def _step_one_turn_common_exog(st, exog_seed, pre_edict_fn=None):
    """用共享外生随机流推进一旬（真实 evlog 事务 + settle + random_event + forced_events + save）。"""
    w = st.load()
    evlog.begin(st, w)
    c_id = evlog.cmd_step(w, who="皇上", note="cf-turn")
    if w.get("abm"):
        sim._ABM["S"] = socsim.load(st.npz, w)
    edict_note = None
    if pre_edict_fn is not None:
        with evlog.step(w, "edict", who="沈清漪", cause=[c_id], note="赈灾·浙江"):
            edict_note = pre_edict_fn(w)
    dice = sim.Dice(exog_seed)
    notes = []
    sim.settle(w, dice, notes)
    with evlog.step(w, "random", who="系统", seed=exog_seed, dice=dice) as rnd_ev:
        ev = sim.random_event(w, dice, notes)
        rnd_ev.set_rk(ev.get("事件"))
    with evlog.step(w, "forced", who="系统", seed=exog_seed, dice=dice):
        sim.forced_events(w, dice, notes)
    w["turn"] += 1
    w["date"], _ = sim.date_of(w["turn"])
    evlog.fold_last(w, lambda: sim.recompute_minxin(w))
    st.save(w, abm_state=sim._ABM.get("S") if w.get("abm") else None)
    return {"turn": w["turn"] - 1, "event": ev, "dice": dice.log, "edict_note": edict_note}


def _collect_trajectory(st, branch_name, turns=12, mode="none"):
    traj = []
    exog = []
    relief_roll = None
    if mode == "tax":
        _run_policy_cmd(st, "蠲免:浙江=0.5", turns=12)

    for idx in range(turns):
        pre_fn = None
        if idx == 0 and mode == "grain":
            def _do_zhenzai(w):
                nonlocal relief_roll
                r_dice = sim.Dice("j7-cf-relief-roll-1")
                a = sim.build_parser([]).parse_args(
                    ["act", "--type", "赈灾", "--target", "浙江", "--amount", "0", "--grain", "12", "--actor", "沈清漪"]
                )
                notes_r = []
                j, _wei, _e = sim.do_zhenzai(w, a, r_dice, notes_r)
                relief_roll = {"判定": j, "骰": r_dice.log, "注": notes_r}
                return relief_roll
            pre_fn = _do_zhenzai

        exog_seed = "j7-cf-exog-%d" % idx
        step_res = _step_one_turn_common_exog(st, exog_seed, pre_edict_fn=pre_fn)
        w = st.load()
        j7 = w.get("j7") or {}
        ep = (j7.get("active") or {}).get("浙江")
        if ep is None and j7.get("history"):
            ep = j7["history"][-1]
        jm = (ep or {}).get("lastMetrics") or {}
        traj.append({
            "turn": step_res["turn"],
            "min_zj": w["prov"]["浙江"]["min"],
            "state": (ep or {}).get("state"),
            "consecHit": (ep or {}).get("consecHit"),
            "consecOk": (ep or {}).get("consecOk"),
            "alertStepId": (ep or {}).get("alertStepId"),
            "resolvedStepId": (ep or {}).get("resolvedStepId"),
            "metrics": jm,
        })
        ev = step_res["event"]
        exog.append({
            "turn": step_res["turn"],
            "event": ev.get("事件"),
            "prov": ev.get("省"),
            "d100": ev.get("d100"),
            "dice": step_res["dice"],
        })
    steps = evlog.read_steps(st, include_voided=False)
    j7_steps = [s for s in steps if s.get("k") in ("j7_gap", "j7_gap_resolved")]
    return {
        "branch": branch_name,
        "relief_roll": relief_roll,
        "traj": traj,
        "exog": exog,
        "all_steps": steps,
        "j7_steps": j7_steps,
        "final_j7": st.load().get("j7"),
    }


def _resolve_cause_chain(steps_by_id, start_step_id):
    """从指定 J2 步号沿 cause 边追溯全部分叉前因，验证每条引用均可解且未作废。"""
    visited = []
    seen = set()
    queue = [start_step_id]
    all_ok = True
    while queue:
        sid = queue.pop(0)
        if sid in seen:
            continue
        seen.add(sid)
        stp = steps_by_id.get(sid)
        if stp is None or stp.get("voided"):
            all_ok = False
            continue
        visited.append({
            "id": stp["id"],
            "tx": stp.get("tx"),
            "turn": stp.get("turn"),
            "k": stp.get("k"),
            "who": stp.get("who"),
            "note": stp.get("note"),
            "cause": list(stp.get("cause") or []),
        })
        for cid in stp.get("cause") or []:
            if cid not in seen:
                queue.append(cid)
    return visited, all_ok


def _locate_first_settle_divergence(r_base, r_other, expected_intervention_note):
    """逐旬比对 settle 步与度量，定位实际首个结算差异的 J2 settle 步号并追溯至干预前因。"""
    base_settle_by_turn = {
        s["turn"]: s for s in r_base["all_steps"]
        if s.get("k") == "settle" and s.get("note") != "月账"
    }
    other_settle_by_turn = {
        s["turn"]: s for s in r_other["all_steps"]
        if s.get("k") == "settle" and s.get("note") != "月账"
    }
    other_by_id = {s["id"]: s for s in r_other["all_steps"]}

    for a, b in zip(r_base["traj"], r_other["traj"]):
        t = b["turn"]
        sa = base_settle_by_turn.get(t)
        sb = other_settle_by_turn.get(t)
        da = (sa or {}).get("d")
        db = (sb or {}).get("d")
        ma, mb = a["metrics"], b["metrics"]
        if (
            da != db
            or ma.get("gap_bps") != mb.get("gap_bps")
            or ma.get("grain_direct_shi") != mb.get("grain_direct_shi")
            or ma.get("tax_relief_juan_bps") != mb.get("tax_relief_juan_bps")
            or ma.get("tax_relief_saved_liang") != mb.get("tax_relief_saved_liang")
            or a["state"] != b["state"]
        ):
            settle_id = sb["id"] if sb else None
            chain, chain_ok = _resolve_cause_chain(other_by_id, settle_id) if settle_id else ([], False)
            # 确认 j7_steps 中全部 cause 亦可解
            j7_ok = True
            for js in r_other["j7_steps"]:
                _, ok_j = _resolve_cause_chain(other_by_id, js["id"])
                j7_ok = j7_ok and ok_j
            intervention = next(
                (item for item in chain if expected_intervention_note in str(item.get("note") or "")),
                None,
            )
            return {
                "first_diverge_turn": t,
                "first_diverge_settle_step_id": settle_id,
                "causal_chain_ids": [item["id"] for item in chain],
                "causal_chain": chain,
                "intervention_cause_step": intervention,
                "all_causes_resolvable": bool(chain_ok and j7_ok and intervention is not None),
                "none_gap_bps": ma.get("gap_bps"),
                "branch_gap_bps": mb.get("gap_bps"),
                "none_grain_direct_shi": ma.get("grain_direct_shi"),
                "branch_grain_direct_shi": mb.get("grain_direct_shi"),
                "none_tax_juan_bps": ma.get("tax_relief_juan_bps"),
                "branch_tax_juan_bps": mb.get("tax_relief_juan_bps"),
                "none_tax_saved_liang": ma.get("tax_relief_saved_liang"),
                "branch_tax_saved_liang": mb.get("tax_relief_saved_liang"),
                "none_state": a["state"],
                "branch_state": b["state"],
                "j7_steps": [{"id": s["id"], "k": s["k"], "cause": s["cause"]} for s in r_other["j7_steps"]],
            }
    return None


def run_counterfactual(synthetic_stress=True):
    """运行三支反事实并返回完整比对报告。"""
    tmp = tempfile.mkdtemp(prefix="j7_cf_")
    try:
        base_dir = os.path.join(tmp, "base")
        ms = _MemStore(base_dir)
        base_st = ms.init_world(enable_j7=True, seed="j7-cf-root", bal=True)
        birth_seed = _find_zj_disaster_seed(ms)
        birth_res = _run_act_cmd(base_st, typ="拨款", target="工部", amount="0.1", actor="沈清漪", seed=birth_seed)
        assert birth_res["随机事件"].get("省") == "浙江", birth_res["随机事件"]
        if synthetic_stress:
            _inject_high_stress_zj(base_st)

        st_none = ms.clone_to(os.path.join(tmp, "b_none"))
        st_grain = ms.clone_to(os.path.join(tmp, "b_grain"))
        st_tax = ms.clone_to(os.path.join(tmp, "b_tax"))

        r_none = _collect_trajectory(st_none, "不赈", turns=12, mode="none")
        r_grain = _collect_trajectory(st_grain, "赈粮", turns=12, mode="grain")
        r_tax = _collect_trajectory(st_tax, "减税", turns=12, mode="tax")

        assert r_none["exog"] == r_grain["exog"] == r_tax["exog"], "三支外生输入不一致"

        return {
            "ok": True,
            "birth_turn": birth_res["回合"] - 1,
            "birth_event": birth_res["随机事件"],
            "exog_turns": len(r_none["exog"]),
            "exog_per_turn": r_none["exog"],
            "branches": {
                "不赈": r_none,
                "赈粮": r_grain,
                "减税": r_tax,
            },
            "divergence": {
                "赈粮_vs_不赈": _locate_first_settle_divergence(r_none, r_grain, "赈灾·浙江"),
                "减税_vs_不赈": _locate_first_settle_divergence(r_none, r_tax, "政令：蠲免:浙江"),
            },
        }
    finally:
        shutil.rmtree(tmp, ignore_errors=True)


def _format_public_report(rep, nat=None):
    out = {
        "ok": rep["ok"],
        "birth_turn": rep["birth_turn"],
        "exog_turns": rep["exog_turns"],
        "exog_per_turn": rep["exog_per_turn"],
        "divergence": rep["divergence"],
        "branches": {
            k: {
                "relief_roll": v["relief_roll"],
                "traj": v["traj"],
                "final_j7": v["final_j7"],
                "j7_steps": [{"id": s["id"], "k": s["k"], "cause": s["cause"]} for s in v["j7_steps"]],
            }
            for k, v in rep["branches"].items()
        },
    }
    if nat is not None:
        out["natural_seed_check"] = {
            "ok": nat["ok"],
            "birth_turn": nat["birth_turn"],
            "divergence": nat["divergence"],
            "final_states": {k: v["final_j7"].get("history") for k, v in nat["branches"].items()},
        }
    return out


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description="J7-Slice2 三支反事实对照")
    parser.add_argument("--out", default="", help="可选：将完整 JSON 报告写入文件")
    args = parser.parse_args()
    rep = run_counterfactual(synthetic_stress=True)
    nat = run_counterfactual(synthetic_stress=False)
    pub = _format_public_report(rep, nat=nat)
    text = json.dumps(pub, ensure_ascii=False, indent=2)
    if args.out:
        with open(args.out, "w", encoding="utf-8") as f:
            f.write(text)
    print(text)
