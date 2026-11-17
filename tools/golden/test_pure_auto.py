#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""阶段 1 纯自主验收工具正负例单元测试（V-NEG-01~04 + 门禁 + Canonical 边界 + 短程真引擎对照）。

运行命令：
  python3 -B -m unittest discover -s tools/golden -p test_pure_auto.py
"""

from __future__ import annotations

import json
import os
import shutil
import socket
import subprocess
import sys
import tempfile
import unittest

import numpy as np

THIS_DIR = os.path.dirname(os.path.abspath(__file__))
REPO_ROOT = os.path.dirname(os.path.dirname(THIS_DIR))
if THIS_DIR not in sys.path:
    sys.path.insert(0, THIS_DIR)
if REPO_ROOT not in sys.path:
    sys.path.insert(0, REPO_ROOT)

import pure_auto  # noqa: E402
import pure_auto_checks as checks  # noqa: E402


def _make_world(min_map: dict[str, float], grain_val: float = 100.0, pop_val: float = 10.0) -> dict:
    """构造测试用的最小完整 world 字典。"""
    prov = {}
    for pv in checks.ALL_PROVS:
        prov[pv] = {
            "min": float(min_map[pv]),
            "grain": float(grain_val),
            "pop": float(pop_val),
            "tax": 1.0,
        }
    return {
        "turn": 0,
        "date": "嘉靖元年正月上旬",
        "tc": 1000.0,
        "nt": 200.0,
        "grain": 400.0,
        "minxin": 50.0,
        "prov": prov,
        "soc": {"怨": [5.0] * 3, "饥": [2.0] * 3},
    }


def _write_npz(path: str, arrays: dict[str, np.ndarray]) -> None:
    np.savez(path, **arrays)


class TestPureAutoGatesAndSecurity(unittest.TestCase):
    """验收门禁 G1–G5、四类负例与隔离防线单测。"""

    def setUp(self) -> None:
        self.tmpdir = tempfile.mkdtemp(prefix="xchao-test-pa-")

    def tearDown(self) -> None:
        shutil.rmtree(self.tmpdir, ignore_errors=True)

    def test_G1_四地区民心正负例与缺失证据报错(self) -> None:
        """G1：四省均在 [35,65] 通过；其余诸省=30 判 FAIL；缺省或无 360 旬截面报 evidence_error。"""
        ok_rec = {
            "turn": 360,
            "prov": {
                "北直隶": {"min": 45},
                "浙江": {"min": 55},
                "宣大": {"min": 35},
                "其余诸省": {"min": 65},
            },
        }
        r_ok = checks.check_g1_minxin([ok_rec])
        self.assertTrue(r_ok["passed"])
        self.assertIsNone(r_ok["evidence_error"])

        bad_rec = {
            "turn": 360,
            "prov": {
                "北直隶": {"min": 50},
                "浙江": {"min": 52},
                "宣大": {"min": 48},
                "其余诸省": {"min": 30},
            },
        }
        r_bad = checks.check_g1_minxin([bad_rec])
        self.assertFalse(r_bad["passed"])
        self.assertIsNone(r_bad["evidence_error"])
        self.assertEqual(r_bad["violations"][0]["prov"], "其余诸省")
        self.assertEqual(r_bad["violations"][0]["min"], 30.0)

        missing_prov_rec = {
            "turn": 360,
            "prov": {"北直隶": {"min": 50}, "浙江": {"min": 50}, "宣大": {"min": 50}},
        }
        r_miss = checks.check_g1_minxin([missing_prov_rec])
        self.assertFalse(r_miss["passed"])
        self.assertIn("其余诸省", r_miss["evidence_error"])

        r_no360 = checks.check_g1_minxin([{"turn": 359, "prov": ok_rec["prov"]}])
        self.assertFalse(r_no360["passed"])
        self.assertIn("360", r_no360["evidence_error"])

    def test_G2_守恒步合算与残差及错误日志检测(self) -> None:
        """G2：逐项步骤链闭合且无 residual/errors 通过；残差>0、错差>1e-6 或非空 errors.jsonl 失败。"""
        w0 = _make_world({"北直隶": 50, "浙江": 50, "宣大": 50, "其余诸省": 50}, grain_val=100.0, pop_val=10.0)
        w1 = _make_world({"北直隶": 49, "浙江": 50, "宣大": 50, "其余诸省": 50}, grain_val=95.0, pop_val=10.0)
        w1["tc"] = 1025.0
        w1["prov"]["北直隶"]["grain"] = 95.0
        w1["prov"]["浙江"]["grain"] = 100.0
        w1["prov"]["宣大"]["grain"] = 100.0
        w1["prov"]["其余诸省"]["grain"] = 100.0

        ev_dir = os.path.join(self.tmpdir, "events")
        os.makedirs(ev_dir, exist_ok=True)
        steps = [
            {
                "id": "T000002.1",
                "tx": "T000002",
                "seq": 1,
                "turn": 1,
                "k": "tax",
                "d": {"tc": [1000.0, 1025.0], "prov.北直隶.grain": [100.0, 95.0]},
            }
        ]
        with open(os.path.join(ev_dir, "cur.jsonl"), "w", encoding="utf-8") as f:
            for s in steps:
                f.write(json.dumps(s, ensure_ascii=False) + "\n")

        g2_ok = checks.check_g2_conservation_and_j2(self.tmpdir, w0, w1, phase2_tx_seq_start=2)
        self.assertTrue(g2_ok["passed"], g2_ok)
        self.assertEqual(g2_ok["residual_count"], 0)

        # 注入一条未作废 residual，必须失败
        with open(os.path.join(ev_dir, "cur.jsonl"), "a", encoding="utf-8") as f:
            f.write(json.dumps({"id": "T000002.2", "tx": "T000002", "seq": 2, "turn": 1, "k": "residual", "d": {"tc": 0.1}}) + "\n")
        g2_res = checks.check_g2_conservation_and_j2(self.tmpdir, w0, w1, phase2_tx_seq_start=2)
        self.assertFalse(g2_res["passed"])
        self.assertEqual(g2_res["residual_count"], 1)

        # 注入非空 errors.jsonl，必须失败
        with open(os.path.join(ev_dir, "errors.jsonl"), "w", encoding="utf-8") as f:
            f.write('{"err":"boom"}\n')
        g2_err = checks.check_g2_conservation_and_j2(self.tmpdir, w0, w1, phase2_tx_seq_start=2)
        self.assertFalse(g2_err["passed"])
        self.assertTrue(g2_err["non_empty_errors"])

    def test_G3_数值有界与逐旬及J2单步跳变上限(self) -> None:
        """G3：NaN/Inf、soc 越界、逐旬 |Δmin|>15 及 J2 单步 |Δmin|>15 均须拦截，且校验逐旬计数完整。"""
        base_m = {"北直隶": 50, "浙江": 50, "宣大": 50, "其余诸省": 50}
        w0 = _make_world(base_m)
        w1 = _make_world(base_m)
        npz = os.path.join(self.tmpdir, "abm_state.npz")
        _write_npz(npz, {"x": np.array([1.0, 2.0], dtype=np.float64)})

        snap_ok = [{"turn": 1, "minxin": 50, "prov": w1["prov"], "soc": {"怨": [1.0], "饥": [2.0]}}]
        fin_ok = {
            "world_checked_count": 1,
            "npz_checked_count": 1,
            "expected_steps": 1,
            "first_world_non_finite": None,
            "first_npz_non_finite": None,
            "step_evidence_errors": [],
        }
        g3_ok = checks.check_g3_numeric_bounds_and_steps(
            w0, w1, npz, snap_ok, 2, [], step_finiteness=fin_ok
        )
        self.assertTrue(g3_ok["passed"], g3_ok)

        # 1) 缺少逐旬有限性检查计数须判证据不完整
        g3_missing_fin = checks.check_g3_numeric_bounds_and_steps(w0, w1, npz, snap_ok, 2, [])
        self.assertFalse(g3_missing_fin["passed"])
        self.assertIsNotNone(g3_missing_fin["evidence_error"])

        # 2) NPZ 含 NaN 失败
        _write_npz(npz, {"x": np.array([1.0, float("nan")], dtype=np.float64)})
        g3_nan = checks.check_g3_numeric_bounds_and_steps(
            w0, w1, npz, snap_ok, 2, [], step_finiteness=fin_ok
        )
        self.assertFalse(g3_nan["passed"])
        self.assertTrue(g3_nan["non_finite_npz"])

        # 3) 恢复正常 NPZ，但逐旬单省跌 16 点失败
        _write_npz(npz, {"x": np.array([1.0, 2.0], dtype=np.float64)})
        w_jump = _make_world({"北直隶": 33.5, "浙江": 50, "宣大": 50, "其余诸省": 50})
        snap_jump = [{"turn": 1, "minxin": 50, "prov": w_jump["prov"], "soc": {"怨": [1.0], "饥": [2.0]}}]
        g3_xun = checks.check_g3_numeric_bounds_and_steps(
            w0, w_jump, npz, snap_jump, 2, [], step_finiteness=fin_ok
        )
        self.assertFalse(g3_xun["passed"])
        self.assertGreater(g3_xun["max_abs_xun_dmin"], 15.0)

        # 4) 即使回合末拉平，只要单条 J2 步骤 Δmin=18 仍须失败
        evs_big_step = [
            {
                "id": "T000002.1",
                "tx": "T000002",
                "seq": 1,
                "turn": 1,
                "k": "zai",
                "d": {"prov.宣大.min": [50.0, 32.0]},
            }
        ]
        g3_j2 = checks.check_g3_numeric_bounds_and_steps(
            w0, w1, npz, snap_ok, 2, evs_big_step, step_finiteness=fin_ok
        )
        self.assertFalse(g3_j2["passed"])
        self.assertGreater(g3_j2["max_abs_j2_step_dmin"], 15.0)

    def test_G3_中间步world或NPZ非有限末态恢复仍捕获与缺证拒认(self) -> None:
        """A5：第 1 旬非摘要 world 字段或 abm_state.npz 含 NaN/Inf，即使末态恢复全有限仍须抓红。"""
        base_m = {"北直隶": 50, "浙江": 50, "宣大": 50, "其余诸省": 50}
        w0 = _make_world(base_m)
        w2_clean = _make_world(base_m)
        w2_clean["turn"] = 2
        npz_path = os.path.join(self.tmpdir, "abm_state.npz")

        # 1) 中间步 t=1 的 world 非摘要字段出现 NaN，t=2 已恢复正常
        w1_bad = _make_world(base_m)
        w1_bad["turn"] = 1
        w1_bad["extra_non_summary"] = {"coeff": float("nan")}
        _write_npz(npz_path, {"pop": np.array([1.0, 2.0], dtype=np.float64)})
        r1 = checks.inspect_world_and_npz_finiteness(w1_bad, npz_path, 1)
        self.assertFalse(r1["world_ok"])
        self.assertTrue(r1["npz_ok"])
        r2 = checks.inspect_world_and_npz_finiteness(w2_clean, npz_path, 2)
        self.assertTrue(r2["world_ok"])

        snaps = [
            {"turn": 1, "minxin": 50, "prov": w1_bad["prov"], "soc": {"怨": [1.0], "饥": [2.0]}},
            {"turn": 2, "minxin": 50, "prov": w2_clean["prov"], "soc": {"怨": [1.0], "饥": [2.0]}},
        ]
        g3_mid_world = checks.check_g3_numeric_bounds_and_steps(
            w0,
            w2_clean,
            npz_path,
            snaps,
            2,
            [],
            step_finiteness={
                "world_checked_count": 2,
                "npz_checked_count": 2,
                "expected_steps": 2,
                "first_world_non_finite": {"turn": 1, "paths": r1["non_finite_world"]},
                "first_npz_non_finite": None,
                "step_evidence_errors": [],
            },
        )
        self.assertFalse(g3_mid_world["passed"])
        self.assertIsNone(g3_mid_world["evidence_error"])
        self.assertTrue(g3_mid_world["non_finite_world"])
        self.assertEqual(g3_mid_world["first_world_non_finite"]["turn"], 1)

        # 2) 中间步 t=1 的 abm_state.npz 含 Inf，t=2 重写成正常有限数组
        _write_npz(npz_path, {"pop": np.array([1.0, float("inf")], dtype=np.float64)})
        w1_clean = _make_world(base_m)
        w1_clean["turn"] = 1
        r_npz_bad = checks.inspect_world_and_npz_finiteness(w1_clean, npz_path, 1)
        self.assertTrue(r_npz_bad["world_ok"])
        self.assertFalse(r_npz_bad["npz_ok"])
        # 末态恢复为全有限 NPZ
        _write_npz(npz_path, {"pop": np.array([1.0, 2.0], dtype=np.float64)})

        g3_mid_npz = checks.check_g3_numeric_bounds_and_steps(
            w0,
            w2_clean,
            npz_path,
            snaps,
            2,
            [],
            step_finiteness={
                "world_checked_count": 2,
                "npz_checked_count": 2,
                "expected_steps": 2,
                "first_world_non_finite": None,
                "first_npz_non_finite": {"turn": 1, "arrays": r_npz_bad["non_finite_npz"]},
                "step_evidence_errors": [],
            },
        )
        self.assertFalse(g3_mid_npz["passed"])
        self.assertIsNone(g3_mid_npz["evidence_error"])
        self.assertTrue(g3_mid_npz["non_finite_npz"])
        self.assertEqual(g3_mid_npz["first_npz_non_finite"]["turn"], 1)

        # 3) 计数少一步须直接报 evidence_error（incomplete）
        g3_short = checks.check_g3_numeric_bounds_and_steps(
            w0,
            w2_clean,
            npz_path,
            snaps,
            2,
            [],
            step_finiteness={
                "world_checked_count": 2,
                "npz_checked_count": 1,
                "expected_steps": 2,
                "first_world_non_finite": None,
                "first_npz_non_finite": None,
                "step_evidence_errors": [],
            },
        )
        self.assertFalse(g3_short["passed"])
        self.assertIn("不完整", g3_short["evidence_error"])

    def test_G4_刷屏连续上限与持续waiting区分及旧队列容量(self) -> None:
        """G4：连续 4 旬同灾情重发必须 FAIL；连续 4 旬 status=waiting 必须 PASS；defer+zq>64 失败。"""
        spam = [
            {"turn": t, "actor": "顾惜珠", "episode": "ep-zai-1", "kind": "上奏", "status": "sent"}
            for t in (1, 2, 3, 4)
        ]
        res_spam = checks.check_notification_stream(spam)
        self.assertFalse(res_spam["passed"])
        self.assertEqual(res_spam["max_emit_streak"], 4)

        waiting = [
            {"turn": t, "actor": "顾惜珠", "episode": "ep-zai-1", "kind": "上奏", "status": "waiting"}
            for t in (1, 2, 3, 4)
        ]
        res_wait = checks.check_notification_stream(waiting)
        self.assertTrue(res_wait["passed"])
        self.assertEqual(res_wait["wait_only_events"], 4)

        snaps_over_cap = [
            {"turn": 1, "random_event": "无事", "defer_len": 40, "zq_len": 25, "duty_queue_len": 0, "inbox_unread": 1},
        ]
        g4_cap = checks.check_g4_spam_and_capacity(snaps_over_cap)
        self.assertFalse(g4_cap["passed"])
        self.assertEqual(g4_cap["legacy_queue"]["peak_total"], 65)
        self.assertEqual(g4_cap["new_domains"]["j5_working_memory"], "unsupported")

    def test_G4_world真实auto键采样到门禁正负例与缺失缺证(self) -> None:
        """A2 端到端：真实 world.auto 经 _snapshot_from_world_and_step 采样再进 G4，禁止 queue 冒充 zq。"""
        base_m = {"北直隶": 50, "浙江": 50, "宣大": 50, "其余诸省": 50}

        # 1) 负例：auto.zq 65 条、auto.queue=[] -> 真实采样 zq_len=65 -> G4 FAIL
        w_zq_over = _make_world(base_m)
        w_zq_over["turn"] = 1
        w_zq_over["auto"] = {"defer": [], "zq": [{"id": f"Z{i}"} for i in range(65)], "queue": []}
        snap_over = pure_auto._snapshot_from_world_and_step(w_zq_over, self.tmpdir, None)
        self.assertEqual(snap_over["defer_len"], 0)
        self.assertEqual(snap_over["zq_len"], 65)
        self.assertEqual(snap_over["duty_queue_len"], 0)
        g4_fail = checks.check_g4_spam_and_capacity([snap_over])
        self.assertFalse(g4_fail["passed"])
        self.assertIsNone(g4_fail["evidence_error"])
        self.assertEqual(g4_fail["legacy_queue"]["peak_zq"], 65)
        self.assertEqual(g4_fail["legacy_queue"]["peak_total"], 65)

        # 2) 正例：defer=30, zq=34 (合计 64 <= 64), queue=65 (独立观察不混入容量门禁) -> PASS
        w_ok = _make_world(base_m)
        w_ok["turn"] = 1
        w_ok["auto"] = {
            "defer": [{"k": "d"} for _ in range(30)],
            "zq": [{"k": "z"} for _ in range(34)],
            "queue": [{"k": "q"} for _ in range(65)],
        }
        snap_ok = pure_auto._snapshot_from_world_and_step(w_ok, self.tmpdir, None)
        self.assertEqual(snap_ok["defer_len"], 30)
        self.assertEqual(snap_ok["zq_len"], 34)
        self.assertEqual(snap_ok["duty_queue_len"], 65)
        g4_pass = checks.check_g4_spam_and_capacity([snap_ok])
        self.assertTrue(g4_pass["passed"], g4_pass)
        self.assertEqual(g4_pass["legacy_queue"]["peak_total"], 64)
        self.assertEqual(g4_pass["legacy_queue"]["peak_duty_queue"], 65)

        # 3) 真实 new_auto() 未初始化 zq 键（存在合法 auto 与 defer=[]）：zq_len=0 -> PASS
        w_new_auto = _make_world(base_m)
        w_new_auto["turn"] = 1
        w_new_auto["auto"] = {"defer": [], "queue": []}
        snap_new = pure_auto._snapshot_from_world_and_step(w_new_auto, self.tmpdir, None)
        self.assertEqual(snap_new["defer_len"], 0)
        self.assertEqual(snap_new["zq_len"], 0)
        self.assertTrue(checks.check_g4_spam_and_capacity([snap_new])["passed"])

        # 4) 缺失证据：无 auto / 无 defer / 非列表 zq / 缺 zq_len 键均不得默认按 0，必须报 evidence_error
        for bad_label, w_bad in (
            ("missing_auto", _make_world(base_m)),
            ("missing_defer", {**_make_world(base_m), "auto": {"zq": []}}),
            ("corrupt_zq", {**_make_world(base_m), "auto": {"defer": [], "zq": "bad"}}),
        ):
            with self.subTest(bad=bad_label):
                snap_bad = pure_auto._snapshot_from_world_and_step(w_bad, self.tmpdir, None)
                g4_miss = checks.check_g4_spam_and_capacity([snap_bad])
                self.assertFalse(g4_miss["passed"])
                self.assertIsNotNone(g4_miss["evidence_error"])

        g4_missing_key = checks.check_g4_spam_and_capacity([{"turn": 1, "random_event": "无事", "defer_len": 0}])
        self.assertFalse(g4_missing_key["passed"])
        self.assertIsNotNone(g4_missing_key["evidence_error"])

    def test_防火墙_play_act_duty拦截前零引擎执行(self) -> None:
        """A1：封口后分别注入 play/act/duty，必须在 finally 采集计数并先断言引擎执行增量=0、干预计数=1。"""
        art = pure_auto.resolve_and_verify_artifact("v1.5-j1-aa0f6fa")
        self.assertTrue(art["ok"])

        # Phase 2 命令白名单单元测试
        self.assertTrue(pure_auto.is_allowed_phase2_command(["tick", "--slot", "2030-01-01", "--json"])[0])
        self.assertTrue(pure_auto.is_allowed_phase2_command(["auto", "catchup", "--until", "2030-01-10", "--max-xun", "90", "--json"])[0])
        for illegal in (
            ["play", "准 E01"],
            ["act", "--type", "拨款", "--target", "E04", "--amount", "10", "--actor", "顾惜珠"],
            ["duty", "--who", "顾惜珠", "--type", "赈灾"],
            ["auto", "on"],
            ["zh", "on"],
        ):
            self.assertFalse(pure_auto.is_allowed_phase2_command(illegal)[0])

        world_dir = os.path.join(self.tmpdir, "w_fw")
        pure_auto.phase1_controlled_init(world_dir, "20261021-s1", 2, art, hashseed=0)
        rt = pure_auto.WorkerPhase2Runtime(artifact_dir=art["artifactDir"], world_path=os.path.join(world_dir, "world.json"))
        rt.seal_and_install_probes()
        try:
            rc, _ = rt.dispatch(["tick", "--slot", "2030-01-01", "--json"], now_str="2030-01-01T12:00:00")
            self.assertEqual(rc, 0)
            self.assertEqual(rt.engine_executions, 1)

            for cmd_label, bad_cmd in (
                ("play", ["play", "准 E03"]),
                ("act", ["act", "--type", "拨款", "--target", "E04", "--amount", "10", "--actor", "顾惜珠"]),
                ("duty", ["duty", "--who", "顾惜珠", "--type", "赈灾", "--target", "宣大", "--amount", "5"]),
            ):
                with self.subTest(cmd=cmd_label):
                    before_exec = rt.engine_executions
                    before_interv = rt.external_intervention_attempts
                    raised_exc: BaseException | None = None
                    try:
                        rt.dispatch(bad_cmd, now_str="2030-01-02T12:00:00")
                    except BaseException as exc:  # noqa: BLE001
                        raised_exc = exc
                    finally:
                        exec_delta = rt.engine_executions - before_exec
                        interv_delta = rt.external_intervention_attempts - before_interv

                    self.assertEqual(
                        exec_delta,
                        0,
                        f"{cmd_label} 越权命令在拦截前已进入引擎（exec_delta={exec_delta}, exc={raised_exc!r}）",
                    )
                    self.assertEqual(
                        interv_delta,
                        1,
                        f"{cmd_label} 未触发命令门禁干预计数（interv_delta={interv_delta}, exc={raised_exc!r}）",
                    )
                    self.assertIsInstance(raised_exc, pure_auto.SecurityInterventionError)
        finally:
            rt.restore_probes()

    def test_模型入口探针与网络子进程拦截及退出码优先级(self) -> None:
        """独立验证 play.call_model/socket/subprocess 探针与退出码优先级 3 > 2 > 1 > 0。"""
        art = pure_auto.resolve_and_verify_artifact("v1.5-j1-aa0f6fa")
        self.assertTrue(art["ok"])

        world_dir = os.path.join(self.tmpdir, "w_mod")
        pure_auto.phase1_controlled_init(world_dir, "20261021-s1", 2, art, hashseed=0)
        rt = pure_auto.WorkerPhase2Runtime(artifact_dir=art["artifactDir"], world_path=os.path.join(world_dir, "world.json"))
        rt.seal_and_install_probes()
        try:
            raised_mod: BaseException | None = None
            try:
                rt._play_mod.call_model("sys", "usr", model="dark-test")
            except BaseException as exc:  # noqa: BLE001
                raised_mod = exc
            self.assertEqual(rt.python_model_call_attempts, 1)
            self.assertIsInstance(raised_mod, pure_auto.ModelCallBlockedError)

            with self.assertRaises(pure_auto.SecurityInterventionError):
                socket.create_connection(("127.0.0.1", 9), timeout=0.1)
            self.assertGreaterEqual(rt.network_block_attempts, 1)

            with self.assertRaises(pure_auto.SecurityInterventionError):
                subprocess.run(["/bin/true"])
            self.assertGreaterEqual(rt.subprocess_block_attempts, 1)
        finally:
            rt.restore_probes()

        # 验证退出码优先级 3 > 2 > 1 > 0
        self.assertEqual(
            checks.determine_suite_exit_code(
                [{"security_violation": True, "incomplete": True, "all_gates_passed": False}],
                [{"identical": False}],
                {"ran_ok": True, "identical": True},
                {"ran_ok": True, "identical": True},
                manifest_ok=True,
            ),
            checks.EXIT_SECURITY_INTERVENTION,
        )
        self.assertEqual(
            checks.determine_suite_exit_code(
                [{"security_violation": False, "incomplete": True, "all_gates_passed": False}],
                [{"identical": True}],
                {"ran_ok": True, "identical": True},
                {"ran_ok": True, "identical": True},
                manifest_ok=True,
            ),
            checks.EXIT_EVIDENCE_INCOMPLETE,
        )

    def _build_valid_resume_fixture(self, work_base: str, art: dict) -> tuple[str, dict]:
        """构造完整合法的已跑满归属场次目录，用于 resume 校验正负例。"""
        import uuid

        run_id = "s1-360-hs0"
        seed_str = "20261021-s1"
        turns = 360
        hashseed = 0
        profile = "baseline-v1.5"
        run_dir = pure_auto._prepare_owned_dir(
            os.path.join(work_base, run_id),
            role="worker_run",
            run_identity={"runId": run_id, "seed": seed_str, "turns": turns, "hashseed": hashseed, "profile": profile},
            label="test.run_dir",
        )
        world_dir = pure_auto._prepare_owned_dir(
            os.path.join(run_dir, "world"),
            role="worker_world",
            run_identity={"seed": seed_str, "turns": turns, "runId": run_id},
            label="test.world_dir",
        )
        save_ns = str(uuid.uuid5(uuid.NAMESPACE_URL, f"https://xchao.sim/pure-auto/{seed_str}/{turns}"))
        w_end = _make_world({"北直隶": 50, "浙江": 50, "宣大": 50, "其余诸省": 50})
        w_end.update({"turn": turns, "seed": seed_str, "abm": {"on": True}, "auto": {"defer": [], "zq": []}, "org_ext": {"revision": 1}})
        with open(os.path.join(world_dir, "world.json"), "w", encoding="utf-8") as f:
            json.dump(w_end, f, ensure_ascii=False)
        _write_npz(os.path.join(world_dir, "abm_state.npz"), {"x": np.array([1.0], dtype=np.float64)})
        os.makedirs(os.path.join(world_dir, "backups"), exist_ok=True)
        with open(os.path.join(world_dir, "backups", "world-20300101000001-t360.json"), "w", encoding="utf-8") as f:
            json.dump({"turn": turns}, f)

        p1 = {"seed": seed_str, "turns": turns, "saveNamespace": save_ns, "hashseedUsedForInit": hashseed}
        with open(os.path.join(run_dir, "phase1_audit.json"), "w", encoding="utf-8") as f:
            json.dump(p1, f, ensure_ascii=False)
        with open(os.path.join(run_dir, "xun_trajectory.jsonl"), "w", encoding="utf-8") as tf:
            for t in range(1, turns + 1):
                tf.write(json.dumps({"turn": t, "defer_len": 0, "zq_len": 0}) + "\n")

        fp = pure_auto.compute_execution_fingerprint(
            profile=profile, run_id=run_id, seed_str=seed_str, turns=turns, hashseed=hashseed, artifact_info=art
        )
        art_hashes = pure_auto.collect_run_artifact_hashes(run_dir)
        summary = {
            "run_id": run_id,
            "seed": seed_str,
            "turns": turns,
            "turns_target": turns,
            "turns_completed": turns,
            "hashseed": hashseed,
            "pythonhashseed": "0",
            "incomplete": False,
            "security_violation": False,
            "all_gates_passed": True,
            "raw_exit_code": 0,
            "phase1": p1,
            "step_finiteness": {"world_checked_count": turns, "npz_checked_count": turns, "step_evidence_errors": []},
            "gates": {"G3": {"world_checked_count": turns, "npz_checked_count": turns}},
            "execution_fingerprint": fp["sha256"],
            "execution_fingerprint_detail": fp["detail"],
            "source_code_sha256": fp["sourceCodeSha256"],
            "artifact_hashes": art_hashes,
        }
        with open(os.path.join(run_dir, "worker_summary.json"), "w", encoding="utf-8") as sf:
            json.dump(summary, sf, ensure_ascii=False, indent=2)
        return run_dir, summary

    def test_resume执行指纹与产物完整性校验拒复用(self) -> None:
        """A3：完整吻合可复用；错源码/错seed/错hashseed/world.turn=0/残缺轨迹/篡改备份均拒复用。"""
        art = pure_auto.resolve_and_verify_artifact("v1.5-j1-aa0f6fa")
        self.assertTrue(art["ok"])

        # 正例：完整归属 + 指纹 + 产物哈希一致 -> 允许复用
        base_ok = os.path.join(self.tmpdir, "resume_ok")
        os.makedirs(base_ok, exist_ok=True)
        run_dir, base_sum = self._build_valid_resume_fixture(base_ok, art)
        vr_ok = pure_auto.verify_resume_candidate(
            run_dir=run_dir, run_id="s1-360-hs0", seed_str="20261021-s1", turns=360, hashseed=0, artifact_info=art
        )
        self.assertTrue(vr_ok["valid"], vr_ok["reasons"])

        cases = [
            "wrong_seed",
            "wrong_hashseed",
            "stale_source_fp",
            "world_turn_zero",
            "truncated_trajectory",
            "tampered_backup",
        ]
        for case in cases:
            with self.subTest(case=case):
                wb = os.path.join(self.tmpdir, f"resume_{case}")
                os.makedirs(wb, exist_ok=True)
                rd, orig = self._build_valid_resume_fixture(wb, art)
                sum_path = os.path.join(rd, "worker_summary.json")
                if case == "wrong_seed":
                    orig["seed"] = "WRONG-SEED"
                    with open(sum_path, "w", encoding="utf-8") as f:
                        json.dump(orig, f)
                elif case == "wrong_hashseed":
                    orig["hashseed"] = 42
                    orig["pythonhashseed"] = "42"
                    with open(sum_path, "w", encoding="utf-8") as f:
                        json.dump(orig, f)
                elif case == "stale_source_fp":
                    orig["execution_fingerprint"] = "sha256:" + "0" * 64
                    orig["execution_fingerprint_detail"]["sourceCodeSha256"] = "sha256:" + "0" * 64
                    with open(sum_path, "w", encoding="utf-8") as f:
                        json.dump(orig, f)
                elif case == "world_turn_zero":
                    wp = os.path.join(rd, "world", "world.json")
                    with open(wp, encoding="utf-8") as f:
                        w = json.load(f)
                    w["turn"] = 0
                    with open(wp, "w", encoding="utf-8") as f:
                        json.dump(w, f)
                elif case == "truncated_trajectory":
                    tp = os.path.join(rd, "xun_trajectory.jsonl")
                    with open(tp, encoding="utf-8") as f:
                        lines = f.readlines()
                    with open(tp, "w", encoding="utf-8") as f:
                        f.writelines(lines[:-1])
                elif case == "tampered_backup":
                    bp = os.path.join(rd, "world", "backups", "world-20300101000001-t360.json")
                    with open(bp, "w", encoding="utf-8") as f:
                        f.write('{"turn":999}')

                res = pure_auto._spawn_worker_run(
                    run_id="s1-360-hs0",
                    seed_str="20261021-s1",
                    turns=360,
                    hashseed=0,
                    artifact_info=art,
                    work_base=wb,
                    resume=True,
                    strict_no_rerun=True,
                )
                self.assertFalse(res.get("reused_from_resume"))
                self.assertTrue(res.get("incomplete"))
                self.assertTrue(res.get("resume_rejected_reasons"))

    def test_A3_实际依赖与运行配置物理变异使缓存失效(self) -> None:
        """真实改组织初始化模块及运行配置，指纹必须变化、旧缓存必须拒复用，恢复后重新合法。"""
        art = pure_auto.resolve_and_verify_artifact("v1.5-j1-aa0f6fa")
        for rel in ("src/lib/org/changes/enable.ts", "tsconfig.json", "package-lock.json"):
            with self.subTest(dependency=rel):
                base = os.path.join(self.tmpdir, rel.replace("/", "_"))
                rd, _ = self._build_valid_resume_fixture(base, art)
                args = dict(run_dir=rd, run_id="s1-360-hs0", seed_str="20261021-s1", turns=360, hashseed=0, artifact_info=art)
                original_fp = pure_auto.compute_source_code_hashes()[1]
                full = os.path.join(REPO_ROOT, rel)
                with open(full, "rb") as f:
                    original = f.read()
                try:
                    # 仅临时物理变异，正式提交不改生产依赖；顶层throw会使组织初始化导入失败。
                    changed = original + b'\nthrow new Error("A3 dependency mutation");\n' if rel.endswith(".ts") else original + b"\n "
                    with open(full, "wb") as f:
                        f.write(changed)
                    self.assertNotEqual(original_fp, pure_auto.compute_source_code_hashes()[1])
                    rejected = pure_auto.verify_resume_candidate(**args)
                    self.assertFalse(rejected["valid"], "实际依赖变更后旧缓存被误复用")
                    self.assertTrue(any("指纹" in reason for reason in rejected["reasons"]))
                finally:
                    with open(full, "wb") as f:
                        f.write(original)
                self.assertEqual(original_fp, pure_auto.compute_source_code_hashes()[1])
                self.assertTrue(pure_auto.verify_resume_candidate(**args)["valid"])

    def test_A6_辅助对照状态完整性及安全退出码不能被终态相同掩盖(self) -> None:
        """缺摘要、缺步、异常退出与安全企图均拒绝辅助对照，且退出3优先传播。"""
        import copy

        path = os.path.join(self.tmpdir, "aux_summary.json")
        good = {
            "mode": "tick", "gate_scope": "comparison", "turns_target": 90,
            "turns_completed": 90, "turn_start": 1, "turn_end": 91,
            "incomplete": False, "evidence_error": None, "all_gates_passed": True,
            "security_violation": False,
            "step_finiteness": {"world_checked_count": 90, "npz_checked_count": 90, "expected_steps": 90,
                                 "first_world_non_finite": None, "first_npz_non_finite": None, "step_evidence_errors": []},
            "gates": {"G5": {"passed": True, "security_violation": False, "pi_usage_line_delta": 0,
                               "external_intervention_attempts": 0, "python_model_call_attempts": 0,
                               "network_block_attempts": 0, "subprocess_block_attempts": 0}},
        }
        def check(summary, rc=0):
            if summary is None:
                if os.path.exists(path):
                    os.remove(path)
            else:
                with open(path, "w", encoding="utf-8") as f:
                    json.dump(summary, f)
            return pure_auto.validate_comparison_worker(path, rc, turns=90, start_turn=1, mode="tick")

        self.assertTrue(check(good)["passed"])
        cases = [("missing", None, 0), ("exit2", good, 2), ("exit1", good, 1), ("exit3", None, 3)]
        for field, value in (("incomplete", True), ("evidence_error", "缺少证据"), ("security_violation", True),
                             ("turns_completed", 89), ("gate_scope", "baseline")):
            bad = copy.deepcopy(good); bad[field] = value; cases.append((field, bad, 0))
        for field in ("world_checked_count", "npz_checked_count"):
            bad = copy.deepcopy(good); bad["step_finiteness"].pop(field); cases.append((field, bad, 0))
        bad = copy.deepcopy(good); bad["gates"]["G5"]["python_model_call_attempts"] = 1
        cases.append(("model_attempt", bad, 0))
        for name, summary, rc in cases:
            with self.subTest(case=name):
                result = check(summary, rc)
                self.assertFalse(result["passed"], name)
                self.assertIn(result["exit_code"], (2, 3))
        for field, bad_value in (("gates", []), ("step_finiteness", "broken")):
            bad = copy.deepcopy(good); bad[field] = bad_value
            with self.subTest(bad_nested_type=field):
                self.assertEqual(check(bad)["exit_code"], 2)
        bad = copy.deepcopy(good); bad["gates"]["G5"] = "broken"
        self.assertEqual(check(bad)["exit_code"], 2)
        for value in (None, "bad", -1, False, 0.0):
            bad = copy.deepcopy(good); bad["gates"]["G5"]["network_block_attempts"] = value
            with self.subTest(invalid_counter=value):
                result = check(bad)
                self.assertFalse(result["passed"])
                self.assertEqual(result["exit_code"], 2)
        combined = pure_auto.combine_comparison_statuses([
            {"branch": "tick", "passed": False, "exit_code": 2, "error": "缺证"},
            {"branch": "catchup", "passed": False, "exit_code": 3, "error": "模型企图"},
        ])
        self.assertEqual(combined["exit_code"], 3)
        security = {"ran_ok": False, "identical": False, "exit_code": 3}
        self.assertEqual(checks.determine_suite_exit_code([], [], security, None, True), 3)
        # 原六场G1仍必须看到第360旬；辅助范围不能偷偷修改检查器阈值。
        self.assertFalse(checks.check_g1_minxin([{"turn": 90, "prov": {}}])["passed"])

    def test_A4_预校验目录所有权与符号链接逃逸保全(self) -> None:
        """A4：非法 profile/未知 artifact/无标记目录/符号链接逃逸均拒办并保全 preexisting/keep.txt。"""
        # 1. 不存在的新目录用于非法 profile 拒绝时返回 exit 2 且 stage1Qualified=False
        refuse_out = os.path.join(self.tmpdir, "refuse_out")
        rc = pure_auto.run_suite("stage1-release", "v1.5-j1-aa0f6fa", refuse_out)
        self.assertEqual(rc, checks.EXIT_EVIDENCE_INCOMPLETE)
        with open(os.path.join(refuse_out, "suite_report.json"), encoding="utf-8") as f:
            rep = json.load(f)
        self.assertFalse(rep["stage1Qualified"])

        # 2. 用户已有非空目录 + 哨兵文件 keep.txt：绝不删除或改写
        sentinel_dir = os.path.join(self.tmpdir, "preexisting")
        os.makedirs(sentinel_dir, exist_ok=True)
        keep_path = os.path.join(sentinel_dir, "keep.txt")
        with open(keep_path, "w", encoding="utf-8") as f:
            f.write("SENTINEL-MUST-SURVIVE")
        with open(os.path.join(sentinel_dir, "world.json"), "w", encoding="utf-8") as f:
            json.dump({"turn": 0, "seed": "20261021-s1"}, f)

        # (a) run_suite 非法 profile -> exit 2 且哨兵保全
        rc_bad_prof = pure_auto.run_suite("not-implemented", "v1.5-j1-aa0f6fa", sentinel_dir)
        self.assertEqual(rc_bad_prof, checks.EXIT_EVIDENCE_INCOMPLETE)
        with open(keep_path, encoding="utf-8") as f:
            self.assertEqual(f.read(), "SENTINEL-MUST-SURVIVE")

        # (b) run_suite 未知 artifact -> exit 2 且哨兵保全
        rc_bad_art = pure_auto.run_suite("baseline-v1.5", "nonexistent-artifact", sentinel_dir)
        self.assertEqual(rc_bad_art, checks.EXIT_EVIDENCE_INCOMPLETE)
        with open(keep_path, encoding="utf-8") as f:
            self.assertEqual(f.read(), "SENTINEL-MUST-SURVIVE")

        # (c) run_suite / run_selftest / worker 直接指向无归属标记的用户已有目录 -> 拒办且哨兵保全
        with self.assertRaises(pure_auto.DirectoryOwnershipError):
            pure_auto.run_suite("baseline-v1.5", "v1.5-j1-aa0f6fa", sentinel_dir)
        self.assertTrue(os.path.isfile(keep_path))

        with self.assertRaises(pure_auto.DirectoryOwnershipError):
            pure_auto.run_selftest(sentinel_dir, artifact_id="v1.5-j1-aa0f6fa")
        self.assertTrue(os.path.isfile(keep_path))

        art = pure_auto.resolve_and_verify_artifact("v1.5-j1-aa0f6fa")
        with self.assertRaises(pure_auto.DirectoryOwnershipError):
            pure_auto.run_worker_simulation(
                world_dir=sentinel_dir,
                artifact_dir=art["artifactDir"],
                turns=1,
                phase2_tx_seq_start=1,
                baseline_world_path=os.path.join(sentinel_dir, "world.json"),
                out_summary_path=os.path.join(sentinel_dir, "sum.json"),
            )
        self.assertTrue(os.path.isfile(keep_path))

        # (d) pure_auto_setup.ts 对无归属标记目录必须拒绝修改 world.json
        p_ts = subprocess.run(
            [
                shutil.which("npx") or "npx",
                "tsx",
                os.path.join(REPO_ROOT, "tools", "golden", "pure_auto_setup.ts"),
                "--world-dir",
                sentinel_dir,
                "--namespace",
                "00000000-0000-4000-8000-000000000001",
                "--artifact-id",
                art["artifactId"],
                "--python-tree-digest",
                art["pythonTreeDigest"],
            ],
            cwd=REPO_ROOT,
            capture_output=True,
            text=True,
        )
        self.assertNotEqual(p_ts.returncode, 0)
        with open(keep_path, encoding="utf-8") as f:
            self.assertEqual(f.read(), "SENTINEL-MUST-SURVIVE")

        # (e) 符号链接逃逸路径必须被所有入口拒绝且不破坏目标文件
        sym_out = os.path.join(self.tmpdir, "sym_out")
        os.symlink(sentinel_dir, sym_out)
        with self.assertRaises(ValueError):
            pure_auto.run_suite("baseline-v1.5", "v1.5-j1-aa0f6fa", sym_out)
        with self.assertRaises(ValueError):
            pure_auto.run_selftest(sym_out, artifact_id="v1.5-j1-aa0f6fa")
        with open(keep_path, encoding="utf-8") as f:
            self.assertEqual(f.read(), "SENTINEL-MUST-SURVIVE")

    def test_Canonical规范化边界(self) -> None:
        """Canonical 仅豁免备份墙钟前缀与 NPZ zip 头，绝不掩盖内容差异，且拒绝符号链接。"""
        dir_a = os.path.join(self.tmpdir, "cmp_a")
        dir_b = os.path.join(self.tmpdir, "cmp_b")
        for d in (dir_a, dir_b):
            os.makedirs(os.path.join(d, "backups"), exist_ok=True)
            with open(os.path.join(d, "world.json"), "w", encoding="utf-8") as f:
                f.write('{"turn":1,"minxin":50}')
            _write_npz(os.path.join(d, "abm_state.npz"), {"p": np.array([1.0, 2.0])})

        with open(os.path.join(dir_a, "backups", "world-20261116000001-t1.json"), "w", encoding="utf-8") as f:
            f.write('{"turn":1}')
        with open(os.path.join(dir_b, "backups", "world-20261116000009-t1.json"), "w", encoding="utf-8") as f:
            f.write('{"turn":1}')
        _write_npz(os.path.join(dir_a, "backups", "world-20261116000001-t1.npz"), {"p": np.array([1.0])})
        _write_npz(os.path.join(dir_b, "backups", "world-20261116000009-t1.npz"), {"p": np.array([1.0])})

        same = checks.compare_directories_canonical(dir_a, dir_b)
        self.assertTrue(same["identical"], same["diffs"])

        # 若 world.json 差一个值或 NPZ 不同，必须明确判 DIFF
        with open(os.path.join(dir_b, "world.json"), "w", encoding="utf-8") as f:
            f.write('{"turn":1,"minxin":49.9}')
        diff1 = checks.compare_directories_canonical(dir_a, dir_b)
        self.assertFalse(diff1["identical"])

        with open(os.path.join(dir_b, "world.json"), "w", encoding="utf-8") as f:
            f.write('{"turn":1,"minxin":50}')
        _write_npz(os.path.join(dir_b, "abm_state.npz"), {"p": np.array([1.0, 2.0001])})
        diff2 = checks.compare_directories_canonical(dir_a, dir_b)
        self.assertFalse(diff2["identical"])

    def test_短程真实引擎Phase1加Phase2与未包装CLI等价(self) -> None:
        """实跑 4 旬 Phase 1（audited commit_no_advance 定种 + TS 组织物化）+ Phase 2 与原生 CLI 逐文件等价。"""
        art = pure_auto.resolve_and_verify_artifact("v1.5-j1-aa0f6fa")
        self.assertTrue(art["ok"])
        eq = pure_auto.run_short_equivalence(art, os.path.join(self.tmpdir, "equiv_work"), turns=4)
        self.assertTrue(eq["ran_ok"], eq)
        self.assertTrue(eq["identical"], eq.get("diffs"))


if __name__ == "__main__":
    unittest.main()
