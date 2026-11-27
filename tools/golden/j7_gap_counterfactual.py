#!/usr/bin/env python3
"""J7-Slice2 三支反事实对照驱动（不赈 / 赈粮 / 减税）。

从同一个浙江灾害出生后的隔离快照分叉，分别运行：
1. 不赈对照组
2. 赈粮干预组（调用真实 sim.do_zhenzai，干预判定独立记账）
3. 减税干预组（调用真实 sim.cmd_policy 颁行 蠲免:浙江=0.5）

三支使用完全相同的逐旬外生随机流（天气/随机事件骰值与顺序），
输出分单位到账、市场后缺口、民心、状态转移及相对「不赈」的首个因果分叉回合与 J2 前因链。
"""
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
    import argparse
    args = argparse.Namespace(set=spec, clear=None, turns=turns)
    buf = io.StringIO()
    with contextlib.redirect_stdout(buf):
        sim.cmd_policy(st, args)
    return json.loads(buf.getvalue())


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
        "j7_steps": j7_steps,
        "final_j7": st.load().get("j7"),
    }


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

        def _first_diverge(other):
            for a, b in zip(r_none["traj"], other["traj"]):
                ma, mb = a["metrics"], b["metrics"]
                if (
                    ma.get("gap_bps") != mb.get("gap_bps")
                    or ma.get("grain_direct_shi") != mb.get("grain_direct_shi")
                    or ma.get("tax_relief_saved_liang") != mb.get("tax_relief_saved_liang")
                    or a["state"] != b["state"]
                ):
                    return {
                        "turn": b["turn"],
                        "none_gap_bps": ma.get("gap_bps"),
                        "branch_gap_bps": mb.get("gap_bps"),
                        "none_grain_direct_shi": ma.get("grain_direct_shi"),
                        "branch_grain_direct_shi": mb.get("grain_direct_shi"),
                        "none_tax_saved_liang": ma.get("tax_relief_saved_liang"),
                        "branch_tax_saved_liang": mb.get("tax_relief_saved_liang"),
                        "none_state": a["state"],
                        "branch_state": b["state"],
                        "j7_steps": [{"id": s["id"], "k": s["k"], "cause": s["cause"]} for s in other["j7_steps"]],
                    }
            return None

        return {
            "ok": True,
            "birth_turn": birth_res["回合"] - 1,
            "birth_event": birth_res["随机事件"],
            "exog_turns": len(r_none["exog"]),
            "branches": {
                "不赈": r_none,
                "赈粮": r_grain,
                "减税": r_tax,
            },
            "divergence": {
                "赈粮_vs_不赈": _first_diverge(r_grain),
                "减税_vs_不赈": _first_diverge(r_tax),
            },
        }
    finally:
        shutil.rmtree(tmp, ignore_errors=True)


if __name__ == "__main__":
    rep = run_counterfactual(synthetic_stress=True)
    summary = {
        "ok": rep["ok"],
        "birth_turn": rep["birth_turn"],
        "exog_turns": rep["exog_turns"],
        "divergence": rep["divergence"],
        "final_states": {
            k: {
                "active": v["final_j7"].get("active"),
                "history": v["final_j7"].get("history"),
                "j7_steps": [{"id": s["id"], "k": s["k"], "cause": s["cause"]} for s in v["j7_steps"]],
            }
            for k, v in rep["branches"].items()
        },
    }
    print(json.dumps(summary, ensure_ascii=False, indent=2))
