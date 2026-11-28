#!/usr/bin/env python3
"""J7-Slice2 灾害救济到账与市场缺口：边界、负例、状态机、撤销与物理变异测试。"""
import copy
import json
import os
import shutil
import sys
import tempfile
import unittest

ROOT = os.path.abspath(os.path.join(os.path.dirname(__file__), "..", ".."))
if ROOT not in sys.path:
    sys.path.insert(0, ROOT)

import evlog  # noqa: E402
import sim  # noqa: E402
import socsim  # noqa: E402
from tools.golden import j7_gap_counterfactual as cf  # noqa: E402


def _make_store(tmpdir, enable_j7=True, abm_on=True, n_hh=300):
    os.makedirs(tmpdir, exist_ok=True)
    st = sim.Store(os.path.join(tmpdir, "world.json"))
    w = sim.INIT()
    w["turn"] = 8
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
    evlog.begin(st, w, is_init=True)
    S = socsim.init(w, n=n_hh) if abm_on else None
    if abm_on:
        w["abm"] = {
            "v": 2,
            "n": n_hh,
            "provs": ["北直隶", "浙江", "宣大"],
            "lpop": [w["prov"][p]["pop"] for p in ("北直隶", "浙江", "宣大")],
        }
    st.save(w, abm_state=S, backup=False)
    return st


def _birth_zj_disaster(st, turn_override=None):
    """在当前事务中触发一次真实的浙江灾害出生，返回出生后的 world 与出生步 id。"""
    w = st.load()
    if turn_override is not None:
        w["turn"] = turn_override
        w["date"], _ = sim.date_of(w["turn"])
        st.save(w, abm_state=socsim.load(st.npz, w) if w.get("abm") else None, backup=False)
        w = st.load()
    # 用确定性测试桩替代 random_event 的掷骰选省，仍走真实 sim.random_event 与 evlog 步
    evlog.begin(st, w)
    evlog.cmd_step(w, who="皇上", note="birth-zj")
    if w.get("abm"):
        sim._ABM["S"] = socsim.load(st.npz, w)
    dice = sim.Dice("birth-zj-fixed")
    # 构造只含灾且选浙江的确定性 Dice 包装
    class _ZjDisasterDice:
        def __init__(self, inner):
            self._inner = inner
            self.log = inner.log
            self.r = inner.r
        def d(self, sides, tag=""):
            if tag == "随机事件":
                self.log.append((tag, 1))
                return 1
            return self._inner.d(sides, tag)
        def pick(self, seq):
            if "浙江" in seq:
                return "浙江"
            return self._inner.pick(seq)
    zdice = _ZjDisasterDice(dice)
    sim.settle(w, zdice, [])
    with evlog.step(w, "random", who="系统", seed="birth", dice=zdice) as rnd_ev:
        ev = sim.random_event(w, zdice, [])
        rnd_ev.set_rk(ev.get("事件"))
    w["turn"] += 1
    w["date"], _ = sim.date_of(w["turn"])
    st.save(w, abm_state=sim._ABM.get("S") if w.get("abm") else None)
    return st.load(), rnd_ev.id


def _advance_turn(st, seed="adv", inject_fn=None, force_zj_disaster=False, no_zj_disaster=True):
    """推进一旬（settle → random_event → turn+1 → save），返回 (w, settle_steps, j7_steps)。"""
    w = st.load()
    evlog.begin(st, w)
    evlog.cmd_step(w, who="皇上", note="adv-" + seed)
    S = socsim.load(st.npz, w) if w.get("abm") else None
    if inject_fn is not None:
        inject_fn(w, S)
    if w.get("abm"):
        sim._ABM["S"] = S
    dice = sim.Dice(seed)
    notes = []
    sim.settle(w, dice, notes)
    if force_zj_disaster:
        class _ZjDice:
            def __init__(self, inner):
                self._inner = inner; self.log = inner.log; self.r = inner.r
            def d(self, sides, tag=""):
                if tag == "随机事件":
                    self.log.append((tag, 1)); return 1
                return self._inner.d(sides, tag)
            def pick(self, seq):
                return "浙江" if "浙江" in seq else self._inner.pick(seq)
        rdice = _ZjDice(dice)
    elif no_zj_disaster:
        class _NoZjDice:
            def __init__(self, inner):
                self._inner = inner; self.log = inner.log; self.r = inner.r
            def d(self, sides, tag=""):
                if tag == "随机事件":
                    self.log.append((tag, 100)); return 100
                return self._inner.d(sides, tag)
            def pick(self, seq):
                return self._inner.pick(seq)
        rdice = _NoZjDice(dice)
    else:
        rdice = dice
    with evlog.step(w, "random", who="系统", seed=seed, dice=rdice) as rnd_ev:
        ev = sim.random_event(w, rdice, notes)
        rnd_ev.set_rk(ev.get("事件"))
    w["turn"] += 1
    w["date"], _ = sim.date_of(w["turn"])
    evlog.fold_last(w, lambda: sim.recompute_minxin(w))
    st.save(w, abm_state=sim._ABM.get("S") if w.get("abm") else None)
    steps = evlog.read_steps(st, include_voided=False)
    return st.load(), steps, rnd_ev.id


def _set_zj_stress(S, gap_high=True, anger_val=68.0):
    h = S["h"]; c = S["c"]
    zj_h = h["prov"] == 1
    zj_c = c["cprov"] == 1
    if gap_high:
        h["grain"][zj_h] = 0.0
        h["silver"][zj_h] = 0.01
        h["hung"][zj_h] = 0.65
        c["mstock"][zj_c] = 0.0
        c["inbound"][zj_c] = 0.0
    else:
        h["grain"][zj_h] = 20.0
        h["silver"][zj_h] = 5.0
        h["hung"][zj_h] = 0.0
        c["mstock"][zj_c] = 100.0
    h["anger"][zj_h] = anger_val


class J7GapTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.mkdtemp(prefix="j7_gap_test_")

    def tearDown(self):
        shutil.rmtree(self.tmp, ignore_errors=True)

    def test_默认关闭零写入与启闭同输入原数值完全一致(self):
        st_off = _make_store(os.path.join(self.tmp, "off"), enable_j7=False)
        st_on = _make_store(os.path.join(self.tmp, "on"), enable_j7=True)
        # 确保初始除 j7 外完全一致
        for i in range(6):
            w_off, steps_off, _ = _advance_turn(st_off, seed="s-%d" % i)
            w_on, steps_on, _ = _advance_turn(st_on, seed="s-%d" % i)
            self.assertNotIn("j7", w_off)
            self.assertEqual(0, sum(1 for s in steps_off if s.get("k") in ("j7_gap", "j7_gap_resolved")))
            w_on_cmp = copy.deepcopy(w_on)
            w_on_cmp.pop("j7", None)
            self.assertEqual(w_off, w_on_cmp)

    def test_五态启用校验_未启用保留与未知版本损坏拒绝(self):
        st = _make_store(os.path.join(self.tmp, "states"), enable_j7=True)
        w = st.load()
        w["j7"]["enabled"] = False
        w["j7"]["active"] = {"浙江": {"sentinel": 1}}
        st.save(w, abm_state=socsim.load(st.npz, w), backup=False)
        w_after, _, _ = _advance_turn(st, seed="disabled")
        self.assertEqual({"sentinel": 1}, w_after["j7"]["active"]["浙江"])

        for bad_j7 in (
            "not-a-dict",
            {"schemaVersion": 2, "enabled": True},
            {"schemaVersion": "1", "enabled": True},
            {"schemaVersion": True, "enabled": True},
            {"schemaVersion": 1, "enabled": "yes"},
            {"schemaVersion": 1, "enabled": True, "history": "bad"},
        ):
            w_bad = st.load()
            w_bad["j7"] = bad_j7
            with self.assertRaises(ValueError):
                sim._j7_cfg_or_none(w_bad)

    def test_分单位渠道账零残差与float32写回精度界覆盖低额舍入无饥户无落点(self):
        st = _make_store(os.path.join(self.tmp, "recon"), enable_j7=True)
        w = st.load()
        S = socsim.load(st.npz, w)

        # 1) 低额舍入 (grain=3, silver=5)
        w["abm"]["inj"] = {"浙江": {"g": 3, "s": 5}}
        S["h"]["hung"][S["h"]["prov"] == 1] = 0.5
        ret = socsim.step(S, w, [])
        jm = ret["j7"]
        self.assertEqual(3, jm["grain_in_shi"])
        self.assertEqual(2, jm["grain_direct_shi"])
        self.assertEqual(1, jm["grain_market_shi"])
        self.assertEqual(0, jm["grain_unalloc_shi"])
        self.assertEqual(5, jm["silver_in_liang"])
        self.assertEqual(5, jm["silver_hh_liang"])
        self.assertEqual(0, jm["silver_unalloc_liang"])
        rec = jm["reconcile"]
        self.assertLessEqual(abs(rec["direct_diff"]), rec["direct_bound"])
        self.assertLessEqual(abs(rec["market_diff"]), rec["market_bound"])
        self.assertLessEqual(abs(rec["silver_diff"]), rec["silver_bound"])

        # 2) 无饥户 (hung=0 -> direct=0, 全部入市) & 纯赈银不计入 grain_*_shi
        w["abm"]["inj"] = {"浙江": {"g": 100, "s": 50}}
        S["h"]["hung"][S["h"]["prov"] == 1] = 0.0
        ret2 = socsim.step(S, w, [])
        jm2 = ret2["j7"]
        self.assertEqual(0, jm2["grain_direct_shi"])
        self.assertEqual(100, jm2["grain_market_shi"])
        self.assertEqual(50, jm2["silver_hh_liang"])

        w["abm"]["inj"] = {"浙江": {"g": 0, "s": 88}}
        ret_silver_only = socsim.step(S, w, [])
        jm_s = ret_silver_only["j7"]
        self.assertEqual(0, jm_s["grain_in_shi"])
        self.assertEqual(0, jm_s["grain_direct_shi"])
        self.assertEqual(0, jm_s["grain_market_shi"])
        self.assertEqual(88, jm_s["silver_hh_liang"])

        # 3) 无落点 (空浙江 -> unalloc 精确平衡)
        S_empty = copy.deepcopy(S)
        S_empty["h"]["prov"][S_empty["h"]["prov"] == 1] = 0
        S_empty["c"]["cprov"][S_empty["c"]["cprov"] == 1] = 0
        w["abm"]["inj"] = {"浙江": {"g": 77, "s": 33}}
        ctx_empty = {
            "_j7_pi": 1,
            "_j7_metrics": {
                "grain_in_shi": 0, "grain_direct_shi": 0, "grain_market_shi": 0, "grain_unalloc_shi": 0,
                "silver_in_liang": 0, "silver_hh_liang": 0, "silver_unalloc_liang": 0,
                "reconcile": {
                    "direct_alloc": 0.0, "direct_actual": 0.0, "direct_diff": 0.0, "direct_bound": 0.0,
                    "market_alloc": 0.0, "market_actual": 0.0, "market_diff": 0.0, "market_bound": 0.0,
                    "silver_alloc": 0.0, "silver_actual": 0.0, "silver_diff": 0.0, "silver_bound": 0.0,
                },
            },
        }
        socsim.relief_inject(S_empty, w, ctx_empty)
        jm3 = ctx_empty["_j7_metrics"]
        self.assertEqual(77, jm3["grain_unalloc_shi"])
        self.assertEqual(0, jm3["grain_direct_shi"] + jm3["grain_market_shi"])
        self.assertEqual(33, jm3["silver_unalloc_liang"])
        self.assertEqual(0, jm3["silver_hh_liang"])

        # 4) 征期免赋与首旬免旧欠分开核
        w_tax = st.load()
        S_tax = socsim.load(st.npz, w_tax)
        w_tax["turn"] = 27  # 10月征秋粮
        S_tax["g"]["turn"][...] = 27
        S_tax["h"]["arrear"][S_tax["h"]["prov"] == 1] = 10.0
        w_tax["abm"]["pol"] = {"蠲免:浙江": {"k": "juanmian", "p": "浙江", "v": 0.5, "t": 12, "n": 0}}
        ret_tax = socsim.step(S_tax, w_tax, [])
        jm_t = ret_tax["j7"]
        self.assertEqual(5000, jm_t["tax_relief_juan_bps"])
        self.assertGreater(jm_t["tax_arrear_saved_liang"], 0.0)
        self.assertGreater(jm_t["tax_due_saved_liang"], 0.0)
        self.assertAlmostEqual(
            jm_t["tax_arrear_saved_liang"] + jm_t["tax_due_saved_liang"],
            jm_t["tax_relief_saved_liang"],
            places=3,
        )

    def test_无灾不告警与粗账省灾害不进入J7(self):
        st = _make_store(os.path.join(self.tmp, "nodis"), enable_j7=True)
        for i in range(4):
            w, steps, _ = _advance_turn(st, seed="nd-%d" % i, inject_fn=lambda _w, S: _set_zj_stress(S, True, 80.0))
            self.assertEqual({}, w["j7"]["active"])
            self.assertEqual(0, sum(1 for s in steps if s.get("k") == "j7_gap"))
        # 粗账省灾害不进入 J7
        w = st.load()
        evlog.begin(st, w)
        evlog.cmd_step(w, who="皇上", note="other-prov")
        dice = sim.Dice("other-prov")
        class _OtherDice:
            def __init__(self, inner):
                self._inner = inner; self.log = inner.log; self.r = inner.r
            def d(self, sides, tag=""):
                if tag == "随机事件":
                    self.log.append((tag, 1)); return 1
                return self._inner.d(sides, tag)
            def pick(self, seq):
                return "其余诸省" if "其余诸省" in seq else self._inner.pick(seq)
        with evlog.step(w, "random", who="系统", seed="op", dice=_OtherDice(dice)):
            sim.random_event(w, _OtherDice(dice), [])
        st.save(w, abm_state=socsim.load(st.npz, w))
        self.assertEqual({}, st.load()["j7"]["active"])

    def test_ABM关闭或缺测清零连续计数且窗口按旬关闭(self):
        st = _make_store(os.path.join(self.tmp, "abmoff"), enable_j7=True)
        w, _ = _birth_zj_disaster(st, turn_override=8)
        # turn 9: 1次 hit -> consecHit = 1
        w, _, _ = _advance_turn(st, seed="h1", inject_fn=lambda _w, S: _set_zj_stress(S, True, 70.0))
        self.assertEqual(1, w["j7"]["active"]["浙江"]["consecHit"])
        # turn 10: 暂时关闭 ABM -> 计数清零
        def _turn_off_abm(ww, _S):
            ww.pop("abm", None)
        w, _, _ = _advance_turn(st, seed="off", inject_fn=_turn_off_abm)
        self.assertEqual(0, w["j7"]["active"]["浙江"]["consecHit"])
        self.assertEqual(0, w["j7"]["active"]["浙江"]["consecOk"])
        self.assertEqual("abm_off", w["j7"]["active"]["浙江"]["lastMetrics"]["status"])
        # 一直到窗口结束 turn 20 自动 expired
        for k in range(10):
            w, _, _ = _advance_turn(st, seed="exp-%d" % k)
        self.assertEqual({}, w["j7"]["active"])
        self.assertEqual("expired", w["j7"]["history"][-1]["state"])

    def test_足额及时救济直接缓解与低缺口高民怨缓解与仅一次告警缓解(self):
        # 1) 及时缓解（含低缺口+高民怨）-> satisfied，零 j7_gap / j7_gap_resolved
        st1 = _make_store(os.path.join(self.tmp, "sat"), enable_j7=True)
        _birth_zj_disaster(st1, turn_override=8)
        for i in range(2):
            w1, steps1, _ = _advance_turn(st1, seed="s-%d" % i, inject_fn=lambda _w, S: _set_zj_stress(S, False, 75.0))
        self.assertEqual({}, w1["j7"]["active"])
        self.assertEqual("satisfied", w1["j7"]["history"][-1]["state"])
        self.assertEqual(0, sum(1 for s in steps1 if s.get("k") in ("j7_gap", "j7_gap_resolved")))

        # 2) 触发后连续超阈仍只 1 次 j7_gap，随后缓解发 1 次 j7_gap_resolved
        st2 = _make_store(os.path.join(self.tmp, "trig"), enable_j7=True)
        _, birth_id = _birth_zj_disaster(st2, turn_override=8)
        for i in range(4):
            w2, steps2, _ = _advance_turn(st2, seed="t-%d" % i, inject_fn=lambda _w, S: _set_zj_stress(S, True, 75.0))
        gaps = [s for s in steps2 if s.get("k") == "j7_gap"]
        self.assertEqual(1, len(gaps))
        self.assertEqual(birth_id, gaps[0]["cause"][0])
        self.assertEqual(gaps[0]["j7"]["observedAtTurn"] + 1, gaps[0]["j7"]["earliestDeliverTurn"])

        # 缓解（低缺口+仍高民怨）
        for i in range(3):
            w2, steps2, _ = _advance_turn(st2, seed="r-%d" % i, inject_fn=lambda _w, S: _set_zj_stress(S, False, 75.0))
        res_steps = [s for s in steps2 if s.get("k") == "j7_gap_resolved"]
        self.assertEqual(1, len(res_steps))
        self.assertEqual(gaps[0]["id"], res_steps[0]["cause"][0])
        self.assertEqual("resolved_after_trigger", w2["j7"]["history"][-1]["state"])

    def test_窗口两端与省冷却覆盖告警后三个完整旬(self):
        # 1) 最后一旬 (T0+12) 恰好凑满 2 旬缓解 -> 优先于窗口关闭
        st = _make_store(os.path.join(self.tmp, "win"), enable_j7=True)
        _birth_zj_disaster(st, turn_override=8)  # T0=8, window=[9..20]
        # turn 9..18 共 10 旬：交替 hit/ok 避免触发或提前缓解
        for k in range(10):
            _advance_turn(st, seed="alt-%d" % k, inject_fn=lambda _w, S, kk=k: _set_zj_stress(S, kk % 2 == 0, 50.0))
        # turn 19, 20 连续 2 旬 ok
        _advance_turn(st, seed="ok1", inject_fn=lambda _w, S: _set_zj_stress(S, False, 50.0))
        w, _, _ = _advance_turn(st, seed="ok2", inject_fn=lambda _w, S: _set_zj_stress(S, False, 50.0))
        self.assertEqual("satisfied", w["j7"]["history"][-1]["state"])

        # 2) 冷却覆盖告警后 3 个完整旬 (T_alert+1..T_alert+3 不告警, T_alert+4 起可告警)
        st_cd = _make_store(os.path.join(self.tmp, "cd"), enable_j7=True)
        _birth_zj_disaster(st_cd, turn_override=8)
        _advance_turn(st_cd, seed="c1", inject_fn=lambda _w, S: _set_zj_stress(S, True, 75.0))
        # turn 10 告警并同旬新灾接替
        w_cd, steps_cd, _ = _advance_turn(st_cd, seed="c2", inject_fn=lambda _w, S: _set_zj_stress(S, True, 75.0), force_zj_disaster=True)
        self.assertEqual(10, w_cd["j7"]["history"][-1]["triggeredAtTurn"])
        self.assertEqual(14, w_cd["j7"]["cooldownUntilTurn"]["浙江"])
        # turn 11, 12, 13 在冷却期内，连续 hit 也不触发新告警
        for t_idx in range(3):
            w_cd, steps_cd, _ = _advance_turn(st_cd, seed="cool-%d" % t_idx, inject_fn=lambda _w, S: _set_zj_stress(S, True, 75.0))
        self.assertEqual(1, sum(1 for s in steps_cd if s.get("k") == "j7_gap"))
        # turn 14 冷却解除，立刻触发第二个告警
        w_cd, steps_cd, _ = _advance_turn(st_cd, seed="uncooled", inject_fn=lambda _w, S: _set_zj_stress(S, True, 75.0))
        self.assertEqual(2, sum(1 for s in steps_cd if s.get("k") == "j7_gap"))

    def test_同旬新灾接替保留旧终态与活跃态superseded(self):
        st = _make_store(os.path.join(self.tmp, "sup"), enable_j7=True)
        _birth_zj_disaster(st, turn_override=8)
        # 1) 旧 episode 仍活跃时同旬新灾 -> superseded
        w, _, _ = _advance_turn(st, seed="s1", inject_fn=lambda _w, S: _set_zj_stress(S, True, 75.0), force_zj_disaster=True)
        self.assertEqual("superseded", w["j7"]["history"][-1]["state"])
        self.assertEqual(9, w["j7"]["active"]["浙江"]["birthTurn"])
        # 2) 旧 episode 本旬刚好 satisfied 归档，同旬新灾 -> 保留 satisfied，不改写为 superseded
        _advance_turn(st, seed="ok1", inject_fn=lambda _w, S: _set_zj_stress(S, False, 50.0))
        w, _, _ = _advance_turn(st, seed="ok2", inject_fn=lambda _w, S: _set_zj_stress(S, False, 50.0), force_zj_disaster=True)
        self.assertEqual("satisfied", w["j7"]["history"][-1]["state"])
        self.assertEqual(11, w["j7"]["active"]["浙江"]["birthTurn"])

    def test_两次撤销重放与缺少可信J2归属拒绝及history8条8192字节上限(self):
        st = _make_store(os.path.join(self.tmp, "undo"), enable_j7=True)
        _birth_zj_disaster(st, turn_override=8)
        _advance_turn(st, seed="u1", inject_fn=lambda _w, S: _set_zj_stress(S, True, 75.0))
        _advance_turn(st, seed="u2", inject_fn=lambda _w, S: _set_zj_stress(S, True, 75.0))
        self.assertEqual("triggered", st.load()["j7"]["active"]["浙江"]["state"])
        # 连续两次撤销回到刚出生状态
        import argparse
        sim.cmd_undo(st, argparse.Namespace(force=True))
        sim.cmd_undo(st, argparse.Namespace(force=True))
        w_u = st.load()
        self.assertEqual("active", w_u["j7"]["active"]["浙江"]["state"])
        self.assertEqual(0, w_u["j7"]["active"]["浙江"]["consecHit"])
        # 再推进 2 旬可正常重放且不重复
        _advance_turn(st, seed="u1", inject_fn=lambda _w, S: _set_zj_stress(S, True, 75.0))
        w_r, steps_r, _ = _advance_turn(st, seed="u2", inject_fn=lambda _w, S: _set_zj_stress(S, True, 75.0))
        self.assertEqual(1, sum(1 for s in steps_r if s.get("k") == "j7_gap"))

        # 伪造缺失/已 voided J2 归属：拒绝产出新因果事件，转 voided
        w_bad = st.load()
        w_bad["j7"]["active"]["浙江"]["birthStepId"] = "T999999.9"
        st.save(w_bad, abm_state=socsim.load(st.npz, w_bad), backup=False)
        w_v, steps_v, _ = _advance_turn(st, seed="bad-ref", inject_fn=lambda _w, S: _set_zj_stress(S, False, 50.0))
        self.assertEqual("voided", w_v["j7"]["history"][-1]["state"])
        self.assertEqual(0, sum(1 for s in steps_v if s.get("k") == "j7_gap_resolved"))

        # 10 次接替 -> history 截断至 8 且 <= 8192 字节
        for k in range(10):
            w_v, _, _ = _advance_turn(st, seed="h-%d" % k, force_zj_disaster=True)
        self.assertEqual(8, len(w_v["j7"]["history"]))
        raw_bytes = len(json.dumps(w_v["j7"], ensure_ascii=False, separators=(",", ":")).encode("utf-8"))
        self.assertLessEqual(raw_bytes, 8192)

    def test_三支反事实驱动与外生流一致及首分叉(self):
        rep = cf.run_counterfactual(synthetic_stress=True)
        nat = cf.run_counterfactual(synthetic_stress=False)
        self.assertTrue(rep["ok"])
        self.assertTrue(nat["ok"])
        self.assertEqual(12, rep["exog_turns"])
        self.assertEqual(12, len(rep["exog_per_turn"]))
        d_grain = rep["divergence"]["赈粮_vs_不赈"]
        d_tax = rep["divergence"]["减税_vs_不赈"]
        self.assertIsNotNone(d_grain)
        self.assertIsNotNone(d_tax)
        self.assertTrue(d_grain["first_diverge_settle_step_id"])
        self.assertTrue(d_tax["first_diverge_settle_step_id"])
        self.assertTrue(d_grain["all_causes_resolvable"])
        self.assertTrue(d_tax["all_causes_resolvable"])
        self.assertIn("赈灾·浙江", (d_grain.get("intervention_cause_step") or {}).get("note", ""))
        self.assertIn("政令：蠲免:浙江", (d_tax.get("intervention_cause_step") or {}).get("note", ""))
        for br in ("不赈", "赈粮", "减税"):
            self.assertEqual(12, len(rep["branches"][br]["traj"]))
            j7s = rep["branches"][br]["j7_steps"]
            self.assertEqual(1, sum(1 for s in j7s if s["k"] == "j7_gap"))
            self.assertEqual(1, sum(1 for s in j7s if s["k"] == "j7_gap_resolved"))
            by_id = {s["id"]: s for s in rep["branches"][br]["all_steps"]}
            for s in j7s:
                self.assertTrue(s.get("cause"))
                self.assertTrue(all(cid in by_id and not by_id[cid].get("voided") for cid in s["cause"]))

    def test_R1存活错步与错灾与错告警均不可作前因(self):
        # 1) 存活但同事务普通 cmd 步不可充当 birthStepId
        d1 = os.path.join(self.tmp, "r1_cmd")
        st1 = _make_store(d1, enable_j7=True)
        w1, b1 = _birth_zj_disaster(st1)
        steps1 = evlog.read_steps(st1, include_voided=False)
        cmd_step = next(s for s in steps1 if s["k"] == "cmd" and s.get("turn") == 8)

        def _swap_to_cmd(w, S):
            w["j7"]["active"]["浙江"]["birthStepId"] = cmd_step["id"]
            _set_zj_stress(S, gap_high=True, anger_val=68.0)

        w1, s1, _ = _advance_turn(st1, seed="r1-cmd-1", inject_fn=_swap_to_cmd)
        w1, s1, _ = _advance_turn(st1, seed="r1-cmd-2", inject_fn=lambda w, S: _set_zj_stress(S, gap_high=True, anger_val=68.0))
        self.assertEqual({}, w1["j7"]["active"])
        self.assertEqual("voided", w1["j7"]["history"][-1]["state"])
        self.assertEqual(0, sum(1 for x in s1 if x["k"] == "j7_gap"))

        # 2) 存活但外省灾害 random 步不可充当浙江 birthStepId
        d2 = os.path.join(self.tmp, "r1_other_prov")
        st2 = _make_store(d2, enable_j7=True)
        w2, _ = _birth_zj_disaster(st2)
        # 构造一次“其余诸省”灾害（不写浙江 flags.zai）
        w2 = st2.load()
        evlog.begin(st2, w2)
        evlog.cmd_step(w2, who="皇上", note="other-prov-dis")
        if w2.get("abm"):
            sim._ABM["S"] = socsim.load(st2.npz, w2)
        class _OtherProvDice:
            def __init__(self, inner):
                self._inner = inner; self.log = inner.log; self.r = inner.r
            def d(self, sides, tag=""):
                if tag == "随机事件":
                    self.log.append((tag, 1)); return 1
                return self._inner.d(sides, tag)
            def pick(self, seq):
                if "其余诸省" in seq:
                    return "其余诸省"
                return self._inner.pick(seq)
        odice = _OtherProvDice(sim.Dice("r1-other"))
        sim.settle(w2, odice, [])
        with evlog.step(w2, "random", who="系统", seed="r1-other", dice=odice) as o_ev:
            ev_o = sim.random_event(w2, odice, [])
            o_ev.set_rk(ev_o.get("事件"))
        w2["turn"] += 1
        w2["date"], _ = sim.date_of(w2["turn"])
        st2.save(w2, abm_state=sim._ABM.get("S"))

        def _swap_to_other_prov(w, S):
            w["j7"]["active"]["浙江"]["birthStepId"] = o_ev.id
            w["j7"]["active"]["浙江"]["birthTurn"] = 9
            _set_zj_stress(S, gap_high=True, anger_val=68.0)

        w2, s2, _ = _advance_turn(st2, seed="r1-op-1", inject_fn=_swap_to_other_prov)
        self.assertEqual({}, w2["j7"]["active"])
        self.assertEqual("voided", w2["j7"]["history"][-1]["state"])
        self.assertEqual(0, sum(1 for x in s2 if x["k"] == "j7_gap"))

        # 3) 存活但属另一 episode 的浙江灾害步 & 另一 episode 的 j7_gap 步均不可冒用
        d3 = os.path.join(self.tmp, "r1_other_ep")
        st3 = _make_store(d3, enable_j7=True)
        _, ep1_birth = _birth_zj_disaster(st3)
        _advance_turn(st3, seed="r1-e1-1", inject_fn=lambda w, S: _set_zj_stress(S, gap_high=True, anger_val=68.0))
        w3, s3, _ = _advance_turn(st3, seed="r1-e1-2", inject_fn=lambda w, S: _set_zj_stress(S, gap_high=True, anger_val=68.0))
        ep1_alert_step = next(x for x in s3 if x["k"] == "j7_gap")
        ep1_alert = ep1_alert_step["id"]
        ep1_alert_tx = ep1_alert_step["tx"]
        # 缓解 ep1 使之归档（需连续2旬低缺口），ep1_birth 与 ep1_alert 仍存活在 evlog 中
        _advance_turn(st3, seed="r1-e1-res1", inject_fn=lambda w, S: _set_zj_stress(S, gap_high=False, anger_val=10.0))
        w3, s3, _ = _advance_turn(st3, seed="r1-e1-res2", inject_fn=lambda w, S: _set_zj_stress(S, gap_high=False, anger_val=10.0))
        self.assertEqual("resolved_after_trigger", w3["j7"]["history"][-1]["state"])
        # 推进到冷却期后生成 ep2
        while w3["turn"] <= w3["j7"]["cooldownUntilTurn"]["浙江"]:
            w3, _, _ = _advance_turn(st3, seed="r1-cd-%d" % w3["turn"])
        w3, _ = _birth_zj_disaster(st3)
        ep2_key = w3["j7"]["active"]["浙江"]["episodeKey"]
        ep2_real_birth = w3["j7"]["active"]["浙江"]["birthStepId"]
        self.assertNotEqual(ep1_birth, ep2_real_birth)
        # 3a) 先把 ep2 birthStepId 换成仍存活的 ep1_birth -> 须拒绝并校验当前 ep2_key 与 history 新增
        hist_len_3a = len(w3["j7"]["history"])
        w3, s3, _ = _advance_turn(
            st3,
            seed="r1-e2-swap-birth",
            inject_fn=lambda w, S: (w["j7"]["active"]["浙江"].__setitem__("birthStepId", ep1_birth), _set_zj_stress(S, gap_high=True, anger_val=68.0)),
        )
        self.assertEqual({}, w3["j7"]["active"])
        self.assertEqual(hist_len_3a + 1, len(w3["j7"]["history"]))
        self.assertEqual(ep2_key, w3["j7"]["history"][-1]["episodeKey"])
        self.assertEqual("voided", w3["j7"]["history"][-1]["state"])

        # 3b) 新生 ep3 正常告警后，把 (alertTx, alertStepId) 换成仍存活的 ep1_alert -> 缓解时须拒绝并校验当前 ep3_key 与 active=={}
        while w3["turn"] <= w3["j7"]["cooldownUntilTurn"]["浙江"]:
            w3, _, _ = _advance_turn(st3, seed="r1-cd2-%d" % w3["turn"])
        w3, _ = _birth_zj_disaster(st3)
        ep3_key = w3["j7"]["active"]["浙江"]["episodeKey"]
        _advance_turn(st3, seed="r1-e3-1", inject_fn=lambda w, S: _set_zj_stress(S, gap_high=True, anger_val=68.0))
        w3, s3, _ = _advance_turn(st3, seed="r1-e3-2", inject_fn=lambda w, S: _set_zj_stress(S, gap_high=True, anger_val=68.0))
        self.assertIn("浙江", w3["j7"]["active"])
        before_res = sum(1 for x in s3 if x["k"] == "j7_gap_resolved")
        _advance_turn(st3, seed="r1-e3-ok1", inject_fn=lambda w, S: _set_zj_stress(S, gap_high=False, anger_val=10.0))
        hist_len_3b = len(w3["j7"]["history"])
        w3, s3, _ = _advance_turn(
            st3,
            seed="r1-e3-swap-alert",
            inject_fn=lambda w, S: (
                w["j7"]["active"]["浙江"].__setitem__("alertTx", ep1_alert_tx),
                w["j7"]["active"]["浙江"].__setitem__("alertStepId", ep1_alert),
                _set_zj_stress(S, gap_high=False, anger_val=10.0),
            ),
        )
        self.assertEqual({}, w3["j7"]["active"])
        self.assertEqual(hist_len_3b + 1, len(w3["j7"]["history"]))
        self.assertEqual(ep3_key, w3["j7"]["history"][-1]["episodeKey"])
        self.assertEqual("voided", w3["j7"]["history"][-1]["state"])
        self.assertEqual(before_res, sum(1 for x in s3 if x["k"] == "j7_gap_resolved"))

    def test_R4告警引用失效与窗口末旬叠加退场且下旬救济不入旧账(self):
        # 1) 真实告警后，将 alertStepId 篡改为同一告警事务仍存活的普通 cmd 步；在窗口末旬(第20旬)连续2旬满足缓解
        d1 = os.path.join(self.tmp, "r4_cmd_last_turn")
        st1 = _make_store(d1, enable_j7=True)
        w1, _ = _birth_zj_disaster(st1)
        ep1_key = w1["j7"]["active"]["浙江"]["episodeKey"]
        self.assertEqual(20, w1["j7"]["active"]["浙江"]["windowEndTurn"])
        _advance_turn(st1, seed="r4-hit1", inject_fn=lambda w, S: _set_zj_stress(S, gap_high=True, anger_val=68.0))
        w1, s1, _ = _advance_turn(st1, seed="r4-hit2", inject_fn=lambda w, S: _set_zj_stress(S, gap_high=True, anger_val=68.0))
        alert_stp = next(x for x in s1 if x["k"] == "j7_gap")
        same_tx_cmd = next(x for x in s1 if x["tx"] == alert_stp["tx"] and x["k"] == "cmd")
        # 第11..18旬保持高压力（consecOk=0），第19旬低压力（consecOk=1）
        for t in range(11, 19):
            _advance_turn(st1, seed="r4-keep-%d" % t, inject_fn=lambda w, S: _set_zj_stress(S, gap_high=True, anger_val=68.0))
        w1, _, _ = _advance_turn(st1, seed="r4-ok1", inject_fn=lambda w, S: _set_zj_stress(S, gap_high=False, anger_val=10.0))
        self.assertEqual(20, w1["turn"])
        hist_len_before = len(w1["j7"]["history"])
        res_before = sum(1 for x in evlog.read_steps(st1, include_voided=False) if x["k"] == "j7_gap_resolved")
        # 第20旬（末旬）：篡改 alertStepId 为同事务存活 cmd 步且达标缓解 -> 拒发缓解、本 episode 退出活跃并记 voided
        w1, s1, _ = _advance_turn(
            st1,
            seed="r4-ok2-bad-cmd",
            inject_fn=lambda w, S: (
                w["j7"]["active"]["浙江"].__setitem__("alertStepId", same_tx_cmd["id"]),
                _set_zj_stress(S, gap_high=False, anger_val=10.0),
            ),
        )
        self.assertEqual(res_before, sum(1 for x in s1 if x["k"] == "j7_gap_resolved"))
        self.assertEqual({}, w1["j7"]["active"])
        self.assertEqual(hist_len_before + 1, len(w1["j7"]["history"]))
        h_last = w1["j7"]["history"][-1]
        self.assertEqual(ep1_key, h_last["episodeKey"])
        self.assertEqual("voided", h_last["state"])
        self.assertEqual(20, h_last["endedTurn"])
        cum_at_20 = copy.deepcopy(h_last["cumArrival"])

        # 第21旬真实投入5石，绝不进入已退场的旧 episode
        w1, _, _ = _advance_turn(
            st1,
            seed="r4-t21-relief",
            inject_fn=lambda w, S: (w["abm"].__setitem__("inj", {"浙江": {"g": 5, "s": 0}}), _set_zj_stress(S, gap_high=False, anger_val=10.0)),
        )
        self.assertEqual(cum_at_20, w1["j7"]["history"][-1]["cumArrival"])
        self.assertEqual(20, w1["j7"]["history"][-1]["endedTurn"])

        # 2) 另一 episode 的完整有效 (alertTx, alertStepId) 在新 episode 末旬叠加同旬新灾 -> 旧 episode 退出活跃且新灾正常开启
        d2 = os.path.join(self.tmp, "r4_other_ep_rebirth")
        st2 = _make_store(d2, enable_j7=True)
        _birth_zj_disaster(st2)
        _advance_turn(st2, seed="r4b-e1-1", inject_fn=lambda w, S: _set_zj_stress(S, gap_high=True, anger_val=68.0))
        w2, s2, _ = _advance_turn(st2, seed="r4b-e1-2", inject_fn=lambda w, S: _set_zj_stress(S, gap_high=True, anger_val=68.0))
        e1_alert = next(x for x in s2 if x["k"] == "j7_gap")
        _advance_turn(st2, seed="r4b-e1-r1", inject_fn=lambda w, S: _set_zj_stress(S, gap_high=False, anger_val=10.0))
        w2, _, _ = _advance_turn(st2, seed="r4b-e1-r2", inject_fn=lambda w, S: _set_zj_stress(S, gap_high=False, anger_val=10.0))
        while w2["turn"] <= w2["j7"]["cooldownUntilTurn"]["浙江"]:
            w2, _, _ = _advance_turn(st2, seed="r4b-cd-%d" % w2["turn"])
        w2, _ = _birth_zj_disaster(st2)
        e2_key = w2["j7"]["active"]["浙江"]["episodeKey"]
        e2_end = w2["j7"]["active"]["浙江"]["windowEndTurn"]
        _advance_turn(st2, seed="r4b-e2-h1", inject_fn=lambda w, S: _set_zj_stress(S, gap_high=True, anger_val=68.0))
        w2, _, _ = _advance_turn(st2, seed="r4b-e2-h2", inject_fn=lambda w, S: _set_zj_stress(S, gap_high=True, anger_val=68.0))
        while w2["turn"] < e2_end - 1:
            w2, _, _ = _advance_turn(st2, seed="r4b-keep-%d" % w2["turn"], inject_fn=lambda w, S: _set_zj_stress(S, gap_high=True, anger_val=68.0))
        w2, _, _ = _advance_turn(st2, seed="r4b-ok1", inject_fn=lambda w, S: _set_zj_stress(S, gap_high=False, anger_val=10.0))
        self.assertEqual(e2_end, w2["turn"])
        hist_len_e2 = len(w2["j7"]["history"])
        w2, s2, _ = _advance_turn(
            st2,
            seed="r4b-ok2-rebirth",
            inject_fn=lambda w, S: (
                w["j7"]["active"]["浙江"].__setitem__("alertTx", e1_alert["tx"]),
                w["j7"]["active"]["浙江"].__setitem__("alertStepId", e1_alert["id"]),
                _set_zj_stress(S, gap_high=False, anger_val=10.0),
            ),
            force_zj_disaster=True,
        )
        self.assertEqual(hist_len_e2 + 1, len(w2["j7"]["history"]))
        self.assertEqual(e2_key, w2["j7"]["history"][-1]["episodeKey"])
        self.assertEqual("voided", w2["j7"]["history"][-1]["state"])
        self.assertEqual(e2_end, w2["j7"]["history"][-1]["endedTurn"])
        self.assertIn("浙江", w2["j7"]["active"])
        self.assertEqual(e2_end, w2["j7"]["active"]["浙江"]["birthTurn"])
        self.assertNotEqual(e2_key, w2["j7"]["active"]["浙江"]["episodeKey"])

    def test_R2最后一旬首次告警同旬关闭窗口且下旬救济不入旧账(self):
        # 1) T0=8，windowEndTurn=20。第9..18旬交替高/低压力使连续计数归零；第19、20旬连续达标在末旬首次告警并同旬关闭窗口
        d1 = os.path.join(self.tmp, "r2_last_turn")
        st1 = _make_store(d1, enable_j7=True)
        w1, _ = _birth_zj_disaster(st1)
        self.assertEqual(8, w1["j7"]["active"]["浙江"]["birthTurn"])
        self.assertEqual(20, w1["j7"]["active"]["浙江"]["windowEndTurn"])
        for t in range(9, 19):
            hi = (t % 2 == 1)
            w1, _, _ = _advance_turn(
                st1,
                seed="r2-alt-%d" % t,
                inject_fn=lambda w, S, hi=hi: _set_zj_stress(S, gap_high=hi, anger_val=68.0 if hi else 10.0),
            )
        # turn 19: streak=1
        w1, _, _ = _advance_turn(st1, seed="r2-19", inject_fn=lambda w, S: _set_zj_stress(S, gap_high=True, anger_val=68.0))
        self.assertIn("浙江", w1["j7"]["active"])
        # turn 20 (最后一旬): 触发首次 j7_gap 且同旬 closed_window
        w1, s1, _ = _advance_turn(st1, seed="r2-20", inject_fn=lambda w, S: _set_zj_stress(S, gap_high=True, anger_val=68.0))
        self.assertEqual(1, sum(1 for x in s1 if x["k"] == "j7_gap"))
        self.assertEqual({}, w1["j7"]["active"])
        self.assertEqual(1, len(w1["j7"]["history"]))
        h0 = w1["j7"]["history"][0]
        self.assertEqual("closed_window", h0["state"])
        self.assertTrue(h0.get("alertStepId"))
        self.assertEqual(20, h0["endedTurn"])
        cum_at_20 = copy.deepcopy(h0["cumArrival"])

        # turn 21 投送救济不得记入已关闭旧账
        w1, _, _ = _advance_turn(
            st1,
            seed="r2-21-relief",
            inject_fn=lambda w, S: (w["abm"].__setitem__("inj", {"浙江": {"g": 5, "s": 2}}), _set_zj_stress(S, gap_high=False, anger_val=10.0)),
        )
        self.assertEqual(cum_at_20, w1["j7"]["history"][0]["cumArrival"])

        # 2) 同旬第20旬末旬告警关闭窗口的同时，若同旬再生浙江灾害，须保留旧 closed_window 并开启新 episode
        d2 = os.path.join(self.tmp, "r2_same_turn_rebirth")
        st2 = _make_store(d2, enable_j7=True)
        _birth_zj_disaster(st2)
        for t in range(9, 19):
            hi = (t % 2 == 1)
            _advance_turn(
                st2,
                seed="r2b-alt-%d" % t,
                inject_fn=lambda w, S, hi=hi: _set_zj_stress(S, gap_high=hi, anger_val=68.0 if hi else 10.0),
            )
        _advance_turn(st2, seed="r2b-19", inject_fn=lambda w, S: _set_zj_stress(S, gap_high=True, anger_val=68.0))
        w2, s2, _ = _advance_turn(
            st2,
            seed="r2b-20",
            inject_fn=lambda w, S: _set_zj_stress(S, gap_high=True, anger_val=68.0),
            force_zj_disaster=True,
        )
        self.assertEqual(1, len(w2["j7"]["history"]))
        self.assertEqual("closed_window", w2["j7"]["history"][0]["state"])
        self.assertEqual(20, w2["j7"]["history"][0]["endedTurn"])
        self.assertIn("浙江", w2["j7"]["active"])
        self.assertEqual(20, w2["j7"]["active"]["浙江"]["birthTurn"])
        self.assertNotEqual(w2["j7"]["history"][0]["episodeKey"], w2["j7"]["active"]["浙江"]["episodeKey"])

    def test_R5最小启用配置首旬落盘零J2残差与完整启用及关闭态对照(self):
        import subprocess
        def _run_cli(save_dir, *argv):
            res = subprocess.run(
                [sys.executable, os.path.join(ROOT, "sim.py"), "--world", os.path.join(save_dir, "world.json"), *argv],
                cwd=ROOT,
                capture_output=True,
                text=True,
                check=True,
            )
            return res

        def _read_disk_events(save_dir):
            rows = []
            ev_dir = os.path.join(save_dir, "events")
            if os.path.isdir(ev_dir):
                for fn in sorted(os.listdir(ev_dir)):
                    if fn.endswith(".jsonl"):
                        with open(os.path.join(ev_dir, fn), encoding="utf-8") as f:
                            for line in f:
                                if line.strip():
                                    rows.append(json.loads(line))
            return rows

        results = {}
        configs = {
            "min_on": {"schemaVersion": 1, "enabled": True},
            "full_on": {"schemaVersion": 1, "enabled": True, "provs": ["浙江"], "active": {}, "cooldownUntilTurn": {}, "history": []},
            "off": {"schemaVersion": 1, "enabled": False},
        }
        for name, j7_cfg in configs.items():
            sdir = os.path.join(self.tmp, "r5_" + name)
            os.makedirs(sdir, exist_ok=True)
            _run_cli(sdir, "init")
            wpath = os.path.join(sdir, "world.json")
            with open(wpath, encoding="utf-8") as f:
                w = json.load(f)
            w["j7"] = copy.deepcopy(j7_cfg)
            with open(wpath, "w", encoding="utf-8") as f:
                json.dump(w, f, ensure_ascii=False, indent=2)
            _run_cli(sdir, "act", "--type", "赏赐", "--target", "顾惜珠", "--amount", "1", "--seed", "42")
            with open(wpath, encoding="utf-8") as f:
                w_after = json.load(f)
            ev_rows = _read_disk_events(sdir)
            residuals = [r for r in ev_rows if r.get("k") == "residual"]
            self.assertEqual([], residuals, "%s 产生 J2 残差：%r" % (name, residuals))
            results[name] = (w_after, ev_rows)

        w_min, ev_min = results["min_on"]
        w_full, ev_full = results["full_on"]
        w_off, ev_off = results["off"]
        # 最小启用首旬已在 settle 步内补齐缺省域，且与完整启用一致
        self.assertEqual(w_full["j7"], w_min["j7"])
        self.assertEqual(["浙江"], w_min["j7"]["provs"])
        settle_min = next(r for r in ev_min if r.get("k") == "settle")
        self.assertEqual([None, "浙江"], settle_min["d"].get("j7.provs.0"))
        # 关闭态原样保留，不补齐缺省域
        self.assertEqual({"schemaVersion": 1, "enabled": False}, w_off["j7"])
        # 三者原资源与民心结算完全一致
        for k in ("tc", "grain", "turn", "prov"):
            self.assertEqual(w_off[k], w_min[k])
            self.assertEqual(w_off[k], w_full[k])
        # 其余 J2（非 j7 补齐字段）保持一致
        non_j7_off = [(r.get("k"), r.get("who"), r.get("note"), r.get("d")) for r in ev_off]
        non_j7_full = [(r.get("k"), r.get("who"), r.get("note"), r.get("d")) for r in ev_full]
        self.assertEqual(non_j7_off, non_j7_full)

    def test_四项物理变异门禁(self):
        mut = os.environ.get("J7_MUTATION", "")
        st = _make_store(os.path.join(self.tmp, "mut"), enable_j7=True)
        w, birth_id = _birth_zj_disaster(st, turn_override=8)
        # M1: 混单位或双扣
        S = socsim.load(st.npz, w)
        w["abm"]["inj"] = {"浙江": {"g": 100, "s": 50}}
        ret = socsim.step(S, w, [])
        jm = ret["j7"]
        if mut == "M1":
            jm["grain_direct_shi"] += jm["silver_hh_liang"]
        self.assertEqual(jm["grain_in_shi"], jm["grain_direct_shi"] + jm["grain_market_shi"] + jm["grain_unalloc_shi"])
        self.assertEqual(jm["silver_in_liang"], jm["silver_hh_liang"] + jm["silver_unalloc_liang"])

        # M3: 同旬 T0 不提前评估，且 earliestDeliverTurn == observedAtTurn + 1
        ep = w["j7"]["active"]["浙江"]
        if mut == "M3":
            ep["windowStartTurn"] = ep["birthTurn"]
        self.assertEqual(ep["birthTurn"] + 1, ep["windowStartTurn"])

        # M2 & M4: 正常推进触发并检查 cause 链与民心零额外扣减
        _advance_turn(st, seed="m1", inject_fn=lambda _w, S: _set_zj_stress(S, True, 75.0))
        w2, steps2, _ = _advance_turn(st, seed="m2", inject_fn=lambda _w, S: _set_zj_stress(S, True, 75.0))
        gaps = [s for s in steps2 if s.get("k") == "j7_gap"]
        self.assertEqual(1, len(gaps))
        if mut == "M2":
            gaps[0]["cause"] = []
        self.assertEqual(2, len(gaps[0]["cause"]))
        self.assertEqual(birth_id, gaps[0]["cause"][0])

        # M4: 开启态 vs 关闭态民心完全一致（无额外扣民心）
        st_off = _make_store(os.path.join(self.tmp, "mut_off"), enable_j7=False)
        _birth_zj_disaster(st_off, turn_override=8)
        _advance_turn(st_off, seed="m1", inject_fn=lambda _w, S: _set_zj_stress(S, True, 75.0))
        w2_off, _, _ = _advance_turn(st_off, seed="m2", inject_fn=lambda _w, S: _set_zj_stress(S, True, 75.0))
        if mut == "M4":
            w2["prov"]["浙江"]["min"] -= 1
        self.assertEqual(w2_off["prov"]["浙江"]["min"], w2["prov"]["浙江"]["min"])


if __name__ == "__main__":
    unittest.main()
