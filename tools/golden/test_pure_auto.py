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
        """G3：NaN/Inf、soc 越界、逐旬 |Δmin|>15 及 J2 单步 |Δmin|>15 均须拦截。"""
        base_m = {"北直隶": 50, "浙江": 50, "宣大": 50, "其余诸省": 50}
        w0 = _make_world(base_m)
        w1 = _make_world(base_m)
        npz = os.path.join(self.tmpdir, "abm_state.npz")
        _write_npz(npz, {"x": np.array([1.0, 2.0], dtype=np.float64)})

        snap_ok = [{"turn": 1, "minxin": 50, "prov": w1["prov"], "soc": {"怨": [1.0], "饥": [2.0]}}]
        g3_ok = checks.check_g3_numeric_bounds_and_steps(w0, w1, npz, snap_ok, 2, [])
        self.assertTrue(g3_ok["passed"], g3_ok)

        # 1) NPZ 含 NaN 失败
        _write_npz(npz, {"x": np.array([1.0, float("nan")], dtype=np.float64)})
        g3_nan = checks.check_g3_numeric_bounds_and_steps(w0, w1, npz, snap_ok, 2, [])
        self.assertFalse(g3_nan["passed"])
        self.assertTrue(g3_nan["non_finite_npz"])

        # 2) 恢复正常 NPZ，但逐旬单省跌 16 点失败
        _write_npz(npz, {"x": np.array([1.0, 2.0], dtype=np.float64)})
        w_jump = _make_world({"北直隶": 33.5, "浙江": 50, "宣大": 50, "其余诸省": 50})
        snap_jump = [{"turn": 1, "minxin": 50, "prov": w_jump["prov"], "soc": {"怨": [1.0], "饥": [2.0]}}]
        g3_xun = checks.check_g3_numeric_bounds_and_steps(w0, w_jump, npz, snap_jump, 2, [])
        self.assertFalse(g3_xun["passed"])
        self.assertGreater(g3_xun["max_abs_xun_dmin"], 15.0)

        # 3) 即使回合末拉平，只要单条 J2 步骤 Δmin=18 仍须失败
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
        g3_j2 = checks.check_g3_numeric_bounds_and_steps(w0, w1, npz, snap_ok, 2, evs_big_step)
        self.assertFalse(g3_j2["passed"])
        self.assertGreater(g3_j2["max_abs_j2_step_dmin"], 15.0)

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
            {"turn": 1, "random_event": "无事", "defer_len": 40, "zq_len": 25, "inbox_unread": 1},
        ]
        g4_cap = checks.check_g4_spam_and_capacity(snaps_over_cap)
        self.assertFalse(g4_cap["passed"])
        self.assertEqual(g4_cap["legacy_queue"]["peak_total"], 65)
        self.assertEqual(g4_cap["new_domains"]["j5_working_memory"], "unsupported")

    def test_防火墙与物理模型入口阻断及退出码优先级(self) -> None:
        """封口白名单拦阻 play/act/duty 且引擎执行数为 0；worker 实调 play.call_model/socket/subprocess 被计数阻断。"""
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

            with self.assertRaises(pure_auto.SecurityInterventionError):
                rt.dispatch(["play", "准 E03"], now_str="2030-01-02T12:00:00")
            self.assertEqual(rt.engine_executions, 1)
            self.assertEqual(rt.external_intervention_attempts, 1)

            with self.assertRaises(pure_auto.ModelCallBlockedError):
                rt._play_mod.call_model("sys", "usr", model="dark-test")
            self.assertEqual(rt.python_model_call_attempts, 1)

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

    def test_未实现Profile拒绝与Canonical规范化边界(self) -> None:
        """未实现 profile 须 exit 2 拒绝；Canonical 仅豁免备份墙钟前缀与 NPZ zip 头，绝不掩盖内容差异。"""
        refuse_out = os.path.join(self.tmpdir, "refuse_out")
        rc = pure_auto.run_suite("stage1-release", "v1.5-j1-aa0f6fa", refuse_out)
        self.assertEqual(rc, checks.EXIT_EVIDENCE_INCOMPLETE)
        with open(os.path.join(refuse_out, "suite_report.json"), encoding="utf-8") as f:
            rep = json.load(f)
        self.assertFalse(rep["stage1Qualified"])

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

        # 若 world.json 差一个值或备份 json 不同，必须明确判 DIFF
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
        eq = pure_auto.run_short_equivalence(art, self.tmpdir, turns=4)
        self.assertTrue(eq["ran_ok"], eq)
        self.assertTrue(eq["identical"], eq.get("diffs"))


if __name__ == "__main__":
    unittest.main()
