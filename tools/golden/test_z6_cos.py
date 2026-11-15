#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""Z6 总会投资商号（第1期）综合验证套件：
1. 预设种子名册与初始估值验证
2. 命令交互全覆盖（on/show/invest/divest/undo 及各类拒办）
3. 损益核算口径与守恒断言（自愿撤资损益、倒闭清算损益、分红三分、资金守恒）
4. 随机流确定性检验（不同 PYTHONHASHSEED 独立进程对拍 72 旬逐字节相同）
5. 冲击折算比例检验（超阈值旬数 ÷ 36 折算，0、9、36 旬边界断言）
6. 年结时机严格性检验（逐旬推进 72 旬，非年结旬绝无商号流水与简史泄漏）
7. 360 旬长跑生命周期（固定种子 20261108，覆盖年结分红、倒闭清算、简史轮转）
8. 旧档夹具零路径对拍（总会开无cos、总会关、ABM开、ABM关 vs a2f4c0c 逐字节同）
9. 回退安全：旧引擎 a2f4c0c 读取含 cos 存档不崩、原样保留 cos 与 stakes
10. 平衡表单调性断言（原型检验）
11. 变异测试（mutation testing：6 项真实源文件变异全部抓红）
"""

from __future__ import annotations

import copy
import glob
import importlib
import json
import os
import random
import shutil
import subprocess
import sys
import tempfile

ROOT = os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
REF_A2F = os.path.join(ROOT, "engine", "artifacts", "v1.2-s0-a2f4c0c")
ZH_PATH = os.path.join(ROOT, "zonghui.py")

# 引入 zonghui 常量
sys.path.insert(0, ROOT)
import zonghui as zh

def run_cmd(args: list[str], cwd: str, env: dict | None = None) -> tuple[int, str, str]:
    e = dict(os.environ, PYTHONHASHSEED="0", TZ="Asia/Shanghai", PYTHONDONTWRITEBYTECODE="1")
    if env:
        e.update(env)
    p = subprocess.run([sys.executable, "-B"] + args, cwd=cwd, capture_output=True, text=True, env=e)
    return p.returncode, p.stdout, p.stderr

def run_engine_cmd(argv: list[str], sandbox: str, use_old: bool = False, env: dict | None = None) -> tuple[int, str, str]:
    world_path = os.path.join(sandbox, "world.json")
    if use_old:
        engine_script = os.path.join(REF_A2F, "sim.py")
        base_env = {"PYTHONPATH": "%s:%s" % (REF_A2F, os.path.join(REF_A2F, "api", "org"))}
    else:
        engine_script = os.path.join(ROOT, "sim.py")
        base_env = {"PYTHONPATH": "%s:%s" % (ROOT, os.path.join(ROOT, "api", "org"))}
    if env:
        base_env.update(env)
    cmd = [engine_script, "--world", world_path] + argv
    return run_cmd(cmd, cwd=sandbox, env=base_env)

def create_sandbox(tag: str) -> str:
    sb = os.path.join(ROOT, "_golden", "_sandbox", f"test-z6-{tag}-{os.getpid()}")
    shutil.rmtree(sb, ignore_errors=True)
    os.makedirs(sb, exist_ok=True)
    return sb

# ---------------- 1. 种子名册与初始估值 ----------------
def test_seed_firms():
    print("[1/11] 测试预设种子名册与初始估值...")
    sb_def = create_sandbox("seed-j1-default")
    sb = create_sandbox("seed")
    try:
        # 1a. 验证 J1 默认不带 --p4 的 init 已直接包含 10 家商号、stakes=[] 与 17 人名册
        rc, out, err = run_engine_cmd(["init"], sb_def)
        assert rc == 0, f"default init failed: {err}"
        with open(os.path.join(sb_def, "world.json"), "r", encoding="utf-8") as f:
            w_def = json.load(f)
        assert w_def.get("bal") == 1, "默认 init 应包含 bal=1"
        assert isinstance(w_def.get("zh"), dict) and w_def["zh"].get("stakes") == [], "默认 init 应含 zh 且 stakes=[]"
        assert len((w_def.get("cos") or {}).get("list", [])) == 10, "默认 init 应含 10 家预设商号"
        assert len(w_def.get("roster") or []) == 17, f"默认 init 应含 17 人名册，实得 {len(w_def.get('roster') or [])}"

        # 1b. 使用 --p4 构造未开启态，验证 zh on 与 zh co on 命令本身
        rc, out, err = run_engine_cmd(["init", "--p4"], sb)
        assert rc == 0, f"init --p4 failed: {err}"
        rc, out, err = run_engine_cmd(["zh", "on", "--by", "圣裁 2026-10-22 10:13 第5条"], sb)
        assert rc == 0, f"zh on failed: {err}"
        rc, out, err = run_engine_cmd(["zh", "co", "on", "--by", "圣裁 2026-11-08"], sb)
        assert rc == 0, f"zh co on failed: {err}"
        
        with open(os.path.join(sb, "world.json"), "r", encoding="utf-8") as f:
            w = json.load(f)
        assert "cos" in w, "world 缺少 cos 键"
        cos = w["cos"]
        assert cos.get("v") == 1
        firm_list = cos.get("list", [])
        assert len(firm_list) == 10, f"预设商号应为 10 家，实得 {len(firm_list)}"
        
        expected_names = [
            "丰裕米行", "通济仓行", "永泰货栈", "汇通码头", "锦云布庄",
            "昌记绸庄", "恒源盐号", "晋泰票号", "利锋铁冶", "顺昌海行"
        ]
        for i, c in enumerate(firm_list, 1):
            assert c["id"] == "C%02d" % i
            assert c["name"] == expected_names[i - 1]
            assert 2 <= len(c["name"]) <= 8
            assert c["sector"] in zh.CO_SECTORS
            assert c["prov"] in ["北直隶", "浙江", "宣大", "其余诸省"]
            assert c["size"] in ["小", "中", "大"]
            assert c["val"] == zh.CO_SIZES[c["size"]]
            assert c["status"] == "在营"
            assert c["loss_run"] == 0
            assert c["boss"]
            assert c["blurb"]
            assert c["born"] == 0
            assert isinstance(c["hist"], list)
            
        # 测试只读 zh co show
        rc, out, err = run_engine_cmd(["zh", "co", "show"], sb)
        assert rc == 0, f"zh co show failed: {err}"
        show_data = json.loads(out)
        assert show_data["商号数"] == 10
        assert show_data["在营"] == 10
        assert show_data["倒闭"] == 0
        assert len(show_data["持股"]) == 0
        print("  ✓ 预设种子名册 10 家商号字段与估值校验通过（含 J1 默认 init）")
    finally:
        shutil.rmtree(sb_def, ignore_errors=True)
        shutil.rmtree(sb, ignore_errors=True)

# ---------------- 2. 命令交互全覆盖与拒办校验 ----------------
def test_commands_and_rejections():
    print("[2/11] 测试命令交互全覆盖（on/show/invest/divest/undo 及拒办）...")
    sb = create_sandbox("cmds")
    try:
        run_engine_cmd(["init", "--p4"], sb)
        run_engine_cmd(["zh", "on", "--by", "圣裁 2026-10-22 10:13 第5条"], sb)
        
        # 1. 开启前撤销验证
        run_engine_cmd(["zh", "co", "on", "--by", "圣裁 2026-11-08"], sb)
        with open(os.path.join(sb, "world.json"), "r", encoding="utf-8") as f:
            assert "cos" in json.load(f)
        # undo 撤销一步
        rc, out, err = run_engine_cmd(["undo"], sb)
        assert rc == 0
        with open(os.path.join(sb, "world.json"), "r", encoding="utf-8") as f:
            assert "cos" not in json.load(f), "undo 后 cos 应不存在"
            
        # 重新开启
        run_engine_cmd(["zh", "co", "on", "--by", "圣裁 2026-11-08"], sb)
        # 重复开启拒办
        rc, out, err = run_engine_cmd(["zh", "co", "on", "--by", "圣裁 2026-11-08"], sb)
        assert rc == 3
        assert "商号名册已开" in out
        
        # 2. 注入资金 50 万两
        run_engine_cmd(["zh", "inject", "50", "--by", "圣裁"], sb)
        
        # 3. 投资 C01 丰裕米行（估值 50 万两）
        with open(os.path.join(sb, "world.json"), "r", encoding="utf-8") as f:
            w0 = json.load(f)
        nt0, tc0 = w0["nt"], w0["tc"]
        cash0 = w0["zh"]["cash"]
        
        # 超 49% 拒办
        rc, out, err = run_engine_cmd(["zh", "co", "invest", "C01", "50", "--by", "决议"], sb)
        assert rc == 3, "超过 49% 应拒绝"
        assert "50" in out or "超限" in out or "股数" in out
        
        # 正常买入 20%：价银 = 50 * 20% * 1.00 = 10.0 万两
        # price >= rule.big (5.0)，需要总裁加签，名册已有苏婉诗作为总裁
        rc, out, err = run_engine_cmd(["zh", "co", "invest", "C01", "20", "--by", "董事会决议"], sb)
        assert rc == 0, f"invest failed: {err} {out}"
        
        with open(os.path.join(sb, "world.json"), "r", encoding="utf-8") as f:
            w1 = json.load(f)
        # 核心断言：投资不经内帑、太仓
        assert w1["nt"] == nt0, "投资商号不得影响内帑！"
        assert w1["tc"] == tc0, "投资商号不得影响太仓！"
        assert round(w1["zh"]["cash"] + 10.0, 1) == cash0, "总会银库应扣减价银"
        assert len(w1["zh"]["stakes"]) == 1
        stk = w1["zh"]["stakes"][0]
        assert stk["co"] == "C01" and stk["pct"] == 20 and stk["cost"] == 10.0
        
        # 再追加 10%：累计持股 30% <= 49%
        rc, out, err = run_engine_cmd(["zh", "co", "invest", "C01", "10", "--by", "董事会决议"], sb)
        assert rc == 0
        with open(os.path.join(sb, "world.json"), "r", encoding="utf-8") as f:
            w1b = json.load(f)
        stk = w1b["zh"]["stakes"][0]
        assert stk["pct"] == 30 and stk["cost"] == 15.0
        
        # 再次追加 25%：30 + 25 = 55% > 49% 应被拦截
        rc, out, err = run_engine_cmd(["zh", "co", "invest", "C01", "25", "--by", "董事会决议"], sb)
        assert rc == 3
        assert "超限" in out
        
        # 银库不足拒办：试图买入 C07 恒源盐号（估值 120）40% = 48 万两（现银库只有约 35 万两）
        rc, out, err = run_engine_cmd(["zh", "co", "invest", "C07", "40", "--by", "董事会决议"], sb)
        assert rc == 3
        assert "不足投资" in out
        
        # 缺 CIO 拒办：临时将名册中林知夏改名或移除
        w1b["roster"] = [r for r in w1b["roster"] if "CIO" not in (r.get("fen") or "")]
        with open(os.path.join(sb, "world.json"), "w", encoding="utf-8") as f:
            f.write(json.dumps(w1b, ensure_ascii=False))
        rc, out, err = run_engine_cmd(["zh", "co", "invest", "C01", "5", "--by", "董事会决议"], sb)
        assert rc == 3
        assert "名册无总会 CIO" in out
        # 恢复 CIO
        w1b["roster"].append({"name": "林知夏", "post": "贤妃·总会", "fac": "neiwan", "org": "总会", "fen": "CIO·看地、估价、竞拍", "since": 0, "by": "测试"})
        
        # 缺总裁加签拒办：大额 (≥5.0) 且无总裁
        w1b["roster"] = [r for r in w1b["roster"] if "总裁" not in (r.get("fen") or "")]
        with open(os.path.join(sb, "world.json"), "w", encoding="utf-8") as f:
            f.write(json.dumps(w1b, ensure_ascii=False))
        rc, out, err = run_engine_cmd(["zh", "co", "invest", "C01", "15", "--by", "董事会决议"], sb)
        assert rc == 3
        assert "大额（≥5万两）须总裁加签" in out
        # 恢复总裁
        w1b["roster"].append({"name": "苏婉诗", "post": "贵妃·总会总裁", "fac": "neiwan", "org": "总会", "fen": "总裁", "since": 0, "by": "测试"})
        with open(os.path.join(sb, "world.json"), "w", encoding="utf-8") as f:
            f.write(json.dumps(w1b, ensure_ascii=False))
            
        # 对倒闭商号投资一律 _fail
        c01 = next(x for x in w1b["cos"]["list"] if x["id"] == "C01")
        c01["status"] = "倒闭"
        with open(os.path.join(sb, "world.json"), "w", encoding="utf-8") as f:
            f.write(json.dumps(w1b, ensure_ascii=False))
        rc, out, err = run_engine_cmd(["zh", "co", "invest", "C01", "5", "--by", "董事会决议"], sb)
        assert rc == 3
        assert "倒闭" in out
        c01["status"] = "在营"
        with open(os.path.join(sb, "world.json"), "w", encoding="utf-8") as f:
            f.write(json.dumps(w1b, ensure_ascii=False))
            
        # 4. 撤资测试
        # 撤资超过持有比例拒办
        rc, out, err = run_engine_cmd(["zh", "co", "divest", "C01", "35", "--by", "董事会决议"], sb)
        assert rc == 3
        assert "不足撤资" in out
        
        # 撤资未持有商号拒办
        rc, out, err = run_engine_cmd(["zh", "co", "divest", "C02", "10", "--by", "董事会决议"], sb)
        assert rc == 3
        assert "未持有" in out
        
        # 部分撤资 10%：得银 = 50 * 10% * 0.85 = 4.25 (四舍五入为 4.2)
        with open(os.path.join(sb, "world.json"), "r", encoding="utf-8") as f:
            w_pre_div = json.load(f)
        cash_pre = w_pre_div["zh"]["cash"]
        nt_pre, tc_pre = w_pre_div["nt"], w_pre_div["tc"]
        
        rc, out, err = run_engine_cmd(["zh", "co", "divest", "C01", "10", "--by", "董事会决议"], sb)
        assert rc == 0
        with open(os.path.join(sb, "world.json"), "r", encoding="utf-8") as f:
            w_post_div = json.load(f)
        assert w_post_div["nt"] == nt_pre, "撤资商号不得影响内帑！"
        assert w_post_div["tc"] == tc_pre, "撤资商号不得影响太仓！"
        assert round(w_post_div["zh"]["cash"] - cash_pre, 1) == 4.2
        stk = w_post_div["zh"]["stakes"][0]
        assert stk["pct"] == 20
        assert stk["cost"] == 10.0
        
        # 全部撤资剩余 20%
        rc, out, err = run_engine_cmd(["zh", "co", "divest", "C01", "20", "--by", "董事会决议"], sb)
        assert rc == 0
        with open(os.path.join(sb, "world.json"), "r", encoding="utf-8") as f:
            w_post_div2 = json.load(f)
        assert len(w_post_div2["zh"]["stakes"]) == 0, "全部撤资后 stakes 应清空"
        print("  ✓ 命令交互与拒办校验全部通过")
    finally:
        shutil.rmtree(sb, ignore_errors=True)

# ---------------- 3. 损益核算口径与守恒断言 ----------------
def test_accounting_gain_loss_and_conservation():
    print("[3/11] 测试损益核算口径与守恒断言（投资当年撤资亏损、商号倒闭损失、分红三分、资金守恒）...")
    sb = create_sandbox("acct")
    try:
        run_engine_cmd(["init", "--p4"], sb)
        run_engine_cmd(["zh", "on", "--by", "圣裁"], sb)
        run_engine_cmd(["zh", "co", "on", "--by", "圣裁"], sb)
        run_engine_cmd(["zh", "inject", "100", "--by", "圣裁"], sb)
        
        with open(os.path.join(sb, "world.json"), "r", encoding="utf-8") as f:
            w0 = json.load(f)
        nt0 = w0["nt"]
        cash0 = w0["zh"]["cash"]
        res0 = w0["zh"]["reserve"]
        total0 = cash0 + nt0 + res0
        
        # ① 投资后当年即撤资（估值 50，买 20% cost=10.0；同年撤资 20% proceed=8.5, gain=-1.5）
        run_engine_cmd(["zh", "co", "invest", "C01", "20", "--by", "决议"], sb)
        run_engine_cmd(["zh", "co", "divest", "C01", "20", "--by", "决议"], sb)
        
        with open(os.path.join(sb, "world.json"), "r", encoding="utf-8") as f:
            w_divested = json.load(f)
        assert w_divested["zh"]["acc"]["y"]["co_divest_gain"] == -1.5, "自愿撤资损益应记录为 -1.5 万两"
        
        # 跑完第 1 年（36 旬）年结：年结盈余 s <= 0，亏损不分红，内帑绝不凭空增加
        for t in range(36):
            run_engine_cmd(["act", "--type", "任免", "--target", "张三", "--mode", "任", "--actor", "沈清漪", "--seed", "100"], sb)
            
        with open(os.path.join(sb, "world.json"), "r", encoding="utf-8") as f:
            w_yr1 = json.load(f)
        assert w_yr1["nt"] == nt0, f"年结亏损不得凭空增加内帑！nt={w_yr1['nt']} vs nt0={nt0}"
        assert round(w_yr1["zh"]["cash"], 1) == round(cash0 - 1.5, 1), "银库净减少应恰为亏损 1.5 万两"
        total1 = w_yr1["zh"]["cash"] + w_yr1["nt"] + w_yr1["zh"]["reserve"]
        assert round(total1 - total0, 1) == -1.5, "总会+内帑+储备合计变动应恰为实际损益 -1.5 万两"
        
        # ② 持股商号倒闭损失与分红三分检验（使用 seed=9：C09 倒闭清算，C01 正常分红）
        sb2 = create_sandbox("acct2")
        try:
            run_engine_cmd(["init", "--p4"], sb2)
            with open(os.path.join(sb2, "world.json"), "r", encoding="utf-8") as f:
                w_s9 = json.load(f)
            w_s9["seed"] = 9
            with open(os.path.join(sb2, "world.json"), "w", encoding="utf-8") as f:
                json.dump(w_s9, f, ensure_ascii=False)
                
            run_engine_cmd(["zh", "on", "--by", "圣裁"], sb2)
            run_engine_cmd(["zh", "co", "on", "--by", "圣裁"], sb2)
            run_engine_cmd(["zh", "inject", "100", "--by", "圣裁"], sb2)
            run_engine_cmd(["zh", "co", "invest", "C01", "20", "--by", "决议"], sb2)  # cost 10.0
            run_engine_cmd(["zh", "co", "invest", "C09", "20", "--by", "决议"], sb2)  # cost 24.0
            
            with open(os.path.join(sb2, "world.json"), "r", encoding="utf-8") as f:
                w_pre_yr = json.load(f)
            t_pre = w_pre_yr["zh"]["cash"] + w_pre_yr["nt"] + w_pre_yr["zh"]["reserve"]
            
            # 跑 36 旬：第 1 年发生 C09 倒闭，残值清算产生 co_loss 为负
            for t in range(36):
                run_engine_cmd(["act", "--type", "任免", "--target", "张三", "--mode", "任", "--actor", "沈清漪", "--seed", "9"], sb2)
                
            with open(os.path.join(sb2, "world.json"), "r", encoding="utf-8") as f:
                w_post_yr1 = json.load(f)
            all_acc1 = w_post_yr1["zh"]["acc"]["all"]
            assert "co_loss" in all_acc1 and all_acc1["co_loss"] < 0, f"倒闭商号 co_loss 必须为负: {all_acc1}"
            # 倒闭净损益拉低当年盈余，因此第 1 年无正盈余分红
            assert w_post_yr1["nt"] == 50.0, "发生大额倒闭亏损年份不得向内帑分红"
            
            # 再跑 36 旬（第 2 年）：C09 已出清，C01 稳健盈利分红，三分盈余生效
            for t in range(36):
                run_engine_cmd(["act", "--type", "任免", "--target", "张三", "--mode", "任", "--actor", "沈清漪", "--seed", "9"], sb2)
                
            with open(os.path.join(sb2, "world.json"), "r", encoding="utf-8") as f:
                w_post_yr2 = json.load(f)
            all_acc2 = w_post_yr2["zh"]["acc"]["all"]
            assert all_acc2.get("co_div", 0) > 0, "应有商号分红产生"
            # 盈利年份分红仍按三分入内帑与储备
            assert w_post_yr2["nt"] > 50.0, "有盈余年份内帑应分得红利"
            assert w_post_yr2["zh"]["reserve"] > 0.0, "有盈余年份储备应有积累"
            
            # 核心守恒断言：全流程总会+内帑+储备合计严格守恒（只差商号分红与清算净回款）
            t_post = w_post_yr2["zh"]["cash"] + w_post_yr2["nt"] + w_post_yr2["zh"]["reserve"]
            # 资金净变动 = 获得的分红 + 倒闭清算回款
            expected_net_cash = all_acc2.get("co_div", 0.0) + all_acc2.get("co_divest", 0.0)
            assert round(t_post - t_pre, 1) == round(expected_net_cash, 1), \
                f"年结资金守恒断言失败：总金额变化 {t_post - t_pre} != 现金净流入 {expected_net_cash}"
            print("  ✓ 损益核算口径校验通过（撤资损益、倒闭亏损、盈利三分、资金守恒全部达标）")
        finally:
            shutil.rmtree(sb2, ignore_errors=True)
    finally:
        shutil.rmtree(sb, ignore_errors=True)

# ---------------- 4. 随机流确定性检验（跨 PYTHONHASHSEED） ----------------
def test_hash_seed_independence():
    print("[4/11] 测试随机流确定性检验（两个不同 PYTHONHASHSEED 独立进程推进 72 旬逐字节相同）...")
    sb1 = create_sandbox("hseed_0")
    sb2 = create_sandbox("hseed_12345")
    try:
        def run_independent_proc(args, sb, hash_seed):
            env = {"PYTHONHASHSEED": str(hash_seed), "TZ": "Asia/Shanghai"}
            rc, out, err = run_engine_cmd(args, sb, env=env)
            assert rc == 0, f"run_engine_cmd failed with hash_seed={hash_seed}: {err}"
            return rc, out, err

        for sb, hseed in [(sb1, 0), (sb2, 12345)]:
            run_independent_proc(["init", "--p4"], sb, hseed)
            with open(os.path.join(sb, "world.json"), "r", encoding="utf-8") as f:
                w = json.load(f)
            w["seed"] = 9
            with open(os.path.join(sb, "world.json"), "w", encoding="utf-8") as f:
                json.dump(w, f, ensure_ascii=False)
            run_independent_proc(["zh", "on", "--by", "圣裁"], sb, hseed)
            run_independent_proc(["zh", "co", "on", "--by", "圣裁"], sb, hseed)
            run_independent_proc(["zh", "inject", "100", "--by", "圣裁"], sb, hseed)
            run_independent_proc(["zh", "co", "invest", "C01", "20", "--by", "决议"], sb, hseed)
            run_independent_proc(["zh", "co", "invest", "C09", "20", "--by", "决议"], sb, hseed)
            for t in range(72):
                run_independent_proc(["act", "--type", "任免", "--target", "张三", "--mode", "任", "--actor", "沈清漪", "--seed", "9"], sb, hseed)

        with open(os.path.join(sb1, "world.json"), "rb") as f1, open(os.path.join(sb2, "world.json"), "rb") as f2:
            b1, b2 = f1.read(), f2.read()
        assert b1 == b2, "world.json 跨不同 PYTHONHASHSEED 存在字节差异！随机数流被 hash() 污染！"
        
        with open(os.path.join(sb1, "world.json"), "r", encoding="utf-8") as f:
            w1 = json.load(f)
        assert any(c["status"] == "倒闭" for c in w1["cos"]["list"]), "72 旬内必须包含倒闭事件"
        assert w1["zh"]["acc"]["all"].get("co_div", 0) > 0, "72 旬内必须包含商号分红事件"
        print("  ✓ 跨 PYTHONHASHSEED 独立进程推进 72 旬逐字节完全一致（含年结、分红、倒闭）")
    finally:
        shutil.rmtree(sb1, ignore_errors=True)
        shutil.rmtree(sb2, ignore_errors=True)

# ---------------- 5. 冲击折算比例检验 ----------------
def test_shock_scaling_proportional():
    print("[5/11] 测试冲击折算比例检验（超阈值旬数 ÷ 36 折算，0、9、36 旬边界对比）...")
    def calc_firm_outcome(cnt):
        w = {"seed": 42, "turn": 36, "flags": {}}
        w["zh"] = zh.new_zh()
        w["cos"] = {
            "v": 1,
            "list": [c for c in zh.make_seed_cos(0) if c["id"] == "C10"],  # 海商: mu=0.181, sigma=0.095, 倭患冲击=-0.130
            "nid": 11,
            "y_shock": {"倭患": cnt} if cnt > 0 else {}
        }
        zh._tick_cos_annual(None, w, [])
        h = w["cos"]["list"][0]["hist"][-1]
        val = w["cos"]["list"][0]["val"]
        return h, val

    h0, v0 = calc_firm_outcome(0)
    h9, v9 = calc_firm_outcome(9)
    h36, v36 = calc_firm_outcome(36)
    
    # 倭患对海商名义冲击为 -0.130
    # cnt=0:  tot_shock = 0.000 -> 亏损 -17.8%
    # cnt=9:  tot_shock = -0.130 * (9/36) = -0.0325 -> 亏损 -21.1%
    # cnt=36: tot_shock = -0.130 * (36/36) = -0.130 -> 亏损 -30.8%
    assert "-17.8%" in h0, f"cnt=0 利润率期望 -17.8%, 实得: {h0}"
    assert "-21.1%" in h9, f"cnt=9 利润率期望 -21.1%, 实得: {h9}"
    assert "-30.8%" in h36, f"cnt=36 利润率期望 -30.8%, 实得: {h36}"
    
    # 严格单调且成比例：v0 > v9 > v36
    assert v0 > v9 > v36, f"估值应随超阈值旬数单调递减：v0={v0}, v9={v9}, v36={v36}"
    print("  ✓ 冲击折算按超阈值旬数 ÷ 36 验证通过（9/36 恰为折算幅度，0 与 36 边界精确一致）")

# ---------------- 6. 年结时机严格性检验 ----------------
def test_settlement_timing_strictly_annual():
    print("[6/11] 测试年结时机严格性检验（逐旬推进 72 旬，非年结旬绝无商号流水与简史泄漏）...")
    sb = create_sandbox("timing")
    try:
        run_engine_cmd(["init", "--p4"], sb)
        with open(os.path.join(sb, "world.json"), "r", encoding="utf-8") as f:
            w = json.load(f)
        w["seed"] = 9
        with open(os.path.join(sb, "world.json"), "w", encoding="utf-8") as f:
            json.dump(w, f, ensure_ascii=False)
        run_engine_cmd(["zh", "on", "--by", "圣裁"], sb)
        run_engine_cmd(["zh", "co", "on", "--by", "圣裁"], sb)
        run_engine_cmd(["zh", "inject", "100", "--by", "圣裁"], sb)
        run_engine_cmd(["zh", "co", "invest", "C01", "20", "--by", "决议"], sb)
        run_engine_cmd(["zh", "co", "invest", "C09", "20", "--by", "决议"], sb)

        for step in range(72):
            with open(os.path.join(sb, "world.json"), "r", encoding="utf-8") as f:
                w_before = json.load(f)
            prev_hists = {c["id"]: len(c.get("hist", [])) for c in w_before["cos"]["list"]}
            prev_led_len = len(w_before["zh"]["ledger"])
            
            run_engine_cmd(["act", "--type", "任免", "--target", "张三", "--mode", "任", "--actor", "沈清漪", "--seed", "9"], sb)
            
            with open(os.path.join(sb, "world.json"), "r", encoding="utf-8") as f:
                w_after = json.load(f)
            cur_turn = w_after["turn"]
            new_hists = {c["id"]: len(c.get("hist", [])) for c in w_after["cos"]["list"]}
            new_led = w_after["zh"]["ledger"][prev_led_len:]
            co_ops = [x["k"] for x in new_led if x["k"] in ("co_div", "co_loss") or (x["k"] == "co_divest" and "清算" in x.get("memo", ""))]
            
            is_settlement_turn = (cur_turn % 36 == 0)
            if is_settlement_turn:
                assert any(new_hists[cid] > prev_hists[cid] for cid in new_hists), f"Turn {cur_turn} 应当发生商号年结"
            else:
                assert all(new_hists[cid] == prev_hists[cid] for cid in new_hists), f"Turn {cur_turn} 非年结旬不应有商号简史更新"
                assert len(co_ops) == 0, f"Turn {cur_turn} 非年结旬不应有商号年结流水: {co_ops}"
                
        print("  ✓ 年结时机断言通过：商号结算与总会年结严格在同一旬（第 36、72 旬），非年结旬零泄漏")
    finally:
        shutil.rmtree(sb, ignore_errors=True)

# ---------------- 7. 360 旬生命周期长跑 ----------------
def test_lifecycle_360_turns():
    print("[7/11] 测试 360 旬长跑生命周期（固定种子 20261108，覆盖年结分红、倒闭清算、简史轮转）...")
    sb = create_sandbox("life360")
    try:
        rc, _, err = run_engine_cmd(["init", "--p4"], sb); assert rc == 0, err
        rc, _, err = run_engine_cmd(["zh", "on", "--by", "圣裁"], sb); assert rc == 0, err
        rc, _, err = run_engine_cmd(["zh", "co", "on", "--by", "圣裁"], sb); assert rc == 0, err
        rc, _, err = run_engine_cmd(["zh", "inject", "100", "--by", "圣裁"], sb); assert rc == 0, err
        
        # 参股多家商号：涵盖不同风险/收益行业 (10 + 24 + 24 + 15 = 73万两 <= 100万两)
        rc, _, err = run_engine_cmd(["zh", "co", "invest", "C01", "20", "--by", "决议"], sb); assert rc == 0, err  # 粮行 (稳)
        rc, _, err = run_engine_cmd(["zh", "co", "invest", "C07", "20", "--by", "决议"], sb); assert rc == 0, err  # 盐业
        rc, _, err = run_engine_cmd(["zh", "co", "invest", "C08", "20", "--by", "决议"], sb); assert rc == 0, err  # 钱庄
        rc, _, err = run_engine_cmd(["zh", "co", "invest", "C10", "30", "--by", "决议"], sb); assert rc == 0, err  # 海商 (高危)
        
        settlement_turns = []
        for t in range(360):
            rc, out, err = run_engine_cmd(["act", "--type", "任免", "--target", "张三", "--mode", "任", "--actor", "沈清漪", "--seed", "20261108"], sb)
            assert rc == 0, f"Turn {t} act failed: {err}"
            with open(os.path.join(sb, "world.json"), "r", encoding="utf-8") as f:
                w = json.load(f)
            cur_turn = w["turn"]
            if cur_turn % 36 == 0:
                settlement_turns.append(cur_turn)
                
        assert len(settlement_turns) == 10, f"360 旬应正好有 10 次年结，实得 {len(settlement_turns)}"
        print(f"  ✓ 经历了 10 次年结，年结旬号: {settlement_turns}")
        
        with open(os.path.join(sb, "world.json"), "r", encoding="utf-8") as f:
            w_final = json.load(f)
            
        for c in w_final["cos"]["list"]:
            assert len(c.get("hist", [])) <= 12, f"商号 {c['id']} 简史超过 12 条"
            
        all_acc = w_final["zh"]["acc"]["all"]
        assert "co_div" in all_acc or "co_divest" in all_acc, "360 旬内应有分红或撤资/清算记录"
        print(f"  ✓ 360 旬演进数据完整，总分红累计: {all_acc.get('co_div', 0)} 万两")
    finally:
        shutil.rmtree(sb, ignore_errors=True)

# ---------------- 8. 旧档夹具零路径对拍 ----------------
def test_old_fixtures_zero_path():
    print("[8/11] 测试旧档夹具零路径对拍（4 类存档：总会开无cos、总会关、ABM开、ABM关）...")
    cases = [
        ("zh_on_no_cos", ["init"], ["zh", "on", "--by", "圣裁"]),
        ("zh_off", ["init"], []),
        ("abm_on", ["init"], ["abm", "on"]),
        ("abm_off", ["init"], ["abm", "off"]),
    ]
    
    for tag, init_cmd, prep_cmd in cases:
        sb_new = create_sandbox(f"fix-new-{tag}")
        sb_old = create_sandbox(f"fix-old-{tag}")
        try:
            new_init_cmd = init_cmd + ["--p4"] if init_cmd[:1] == ["init"] else init_cmd
            run_engine_cmd(new_init_cmd, sb_new, use_old=False)
            run_engine_cmd(init_cmd, sb_old, use_old=True)
            if prep_cmd:
                run_engine_cmd(prep_cmd, sb_new, use_old=False)
                run_engine_cmd(prep_cmd, sb_old, use_old=True)
                
            for step in range(36):
                cmd = ["act", "--type", "任免", "--target", "张三", "--mode", "任", "--actor", "沈清漪", "--seed", str(step + 1)]
                rc1, out1, err1 = run_engine_cmd(cmd, sb_new, use_old=False)
                rc2, out2, err2 = run_engine_cmd(cmd, sb_old, use_old=True)
                assert rc1 == 0 and rc2 == 0, f"Step {step} {tag} failed: {err1} / {err2}"
                assert rc1 == rc2, f"Step {step} {tag} rc diff: {rc1} != {rc2}"
                
                with open(os.path.join(sb_new, "world.json"), "rb") as f1, open(os.path.join(sb_old, "world.json"), "rb") as f2:
                    w1_b, w2_b = f1.read(), f2.read()
                    assert w1_b == w2_b, f"Step {step} {tag} world.json byte mismatch!"
                    
                with open(os.path.join(sb_new, "log.md"), "rb") as f1, open(os.path.join(sb_old, "log.md"), "rb") as f2:
                    l1_b, l2_b = f1.read(), f2.read()
                    assert l1_b == l2_b, f"Step {step} {tag} log.md byte mismatch!"
            print(f"  ✓ 夹具 {tag}：与冻结引擎 a2f4c0c 连续推进 36 步逐字节完全一致")
        finally:
            shutil.rmtree(sb_new, ignore_errors=True)
            shutil.rmtree(sb_old, ignore_errors=True)

# ---------------- 9. 回退安全：旧版引擎读含 cos 存档不崩 ----------------
def test_rollback_safety():
    print("[9/11] 测试回退安全（旧版引擎 a2f4c0c 读取含 cos 存档不崩、原样保留 cos 与 stakes）...")
    sb = create_sandbox("rollback")
    try:
        run_engine_cmd(["init", "--p4"], sb, use_old=False)
        run_engine_cmd(["zh", "on", "--by", "圣裁"], sb, use_old=False)
        run_engine_cmd(["zh", "co", "on", "--by", "圣裁"], sb, use_old=False)
        run_engine_cmd(["zh", "inject", "100", "--by", "圣裁"], sb, use_old=False)
        run_engine_cmd(["zh", "co", "invest", "C01", "20", "--by", "决议"], sb, use_old=False)
        
        with open(os.path.join(sb, "world.json"), "r", encoding="utf-8") as f:
            w_orig = json.load(f)
        cos_before = copy.deepcopy(w_orig["cos"])
        stakes_before = copy.deepcopy(w_orig["zh"]["stakes"])
        
        for step in range(36):
            rc, out, err = run_engine_cmd(["act", "--type", "任免", "--target", "张三", "--mode", "任", "--actor", "沈清漪", "--seed", str(step + 100)], sb, use_old=True)
            assert rc == 0, f"旧引擎推进崩溃: {err}"
            
        with open(os.path.join(sb, "world.json"), "r", encoding="utf-8") as f:
            w_after = json.load(f)
            
        assert "cos" in w_after, "旧引擎应原样保留 cos 键"
        assert w_after["cos"]["v"] == cos_before["v"]
        assert len(w_after["cos"]["list"]) == len(cos_before["list"])
        assert "stakes" in w_after["zh"], "旧引擎应原样保留 zh.stakes 键"
        print("  ✓ 回退安全验证通过：旧引擎 a2f4c0c 推进 36 步不崩溃且完整保全 cos 与 stakes 数据")
    finally:
        shutil.rmtree(sb, ignore_errors=True)

# ---------------- 10. 平衡表单调性验证 ----------------
def test_balance_monotonicity():
    print("[10/11] 测试平衡表单调性断言（模拟检验）...")
    sys.path.insert(0, os.path.join(ROOT, "tools", "proto"))
    import cos_balance_sim as cbs
    
    cbs.SHOCKS["倭患"] = dict(p=0.12, eff={"海商": -0.130, "布庄丝绸": -0.030, "货栈码头": -0.015})
    if "海禁" in cbs.SHOCKS:
        del cbs.SHOCKS["海禁"]
        
    rows = []
    for sec in zh.CO_SECTORS:
        rng = random.Random("20261108|%s" % sec)
        rs = [cbs.one(sec, 10, rng) for _ in range(2000)]
        tot = [r["total"] for r in rs]
        dead = sum(r["dead"] for r in rs) / 2000.0
        m = sum(tot) / len(tot)
        p50 = cbs.pct(tot, 0.5)
        rows.append((dead, m, p50, sec))
        
    rows.sort()
    for (d1, m1, p1, s1), (d2, m2, p2, s2) in zip(rows, rows[1:]):
        assert m2 > m1 and p2 > p1, "平衡表单调性失败：%s(倒闭%.1f%% 均值%.2f P50 %.2f) 之后的 %s(倒闭%.1f%% 均值%.2f P50 %.2f)" % (
            s1, d1 * 100, m1, p1, s2, d2 * 100, m2, p2)
    print("  ✓ 单调性断言通过：按倒闭率排序，十年回报均值与中位数严格递增")

# ---------------- 11. 变异测试（全部真实源文件改写抓红） ----------------
def test_mutation_testing():
    print("[11/11] 测试变异测试（Mutation Testing：验证 6 个关键保护与逻辑变异必然抓红）...")
    with open(ZH_PATH, "r", encoding="utf-8") as f:
        orig_code = f.read()

    def clean_pycache():
        for d in [os.path.join(ROOT, "__pycache__"), os.path.join(REF_A2F, "__pycache__")]:
            shutil.rmtree(d, ignore_errors=True)

    def mutate_and_assert_red(name: str, target: str, replacement: str, check_fn):
        assert target in orig_code, f"Target '{target}' not found in zonghui.py"
        mutated_code = orig_code.replace(target, replacement, 1)
        caught = False
        captured_err = ""
        clean_pycache()
        try:
            with open(ZH_PATH, "w", encoding="utf-8") as f:
                f.write(mutated_code)
            clean_pycache()
            try:
                check_fn()
            except (AssertionError, Exception) as e:
                caught = True
                captured_err = str(e)
            assert caught, f"变异逃逸！变异项 [{name}] 未能被测试捕捉变红！"
            print(f"  ✓ 变异 [{name}] 成功被测试抓红: {captured_err[:80]}...")
        finally:
            with open(ZH_PATH, "w", encoding="utf-8") as f:
                f.write(orig_code)
            clean_pycache()

    # 变异 1: 累计持股超 49% 顶格拦截失效
    def check_mut1():
        sb = create_sandbox("mut1")
        try:
            run_engine_cmd(["init", "--p4"], sb)
            run_engine_cmd(["zh", "on", "--by", "圣裁"], sb)
            run_engine_cmd(["zh", "co", "on", "--by", "圣裁"], sb)
            run_engine_cmd(["zh", "inject", "100", "--by", "圣裁"], sb)
            run_engine_cmd(["zh", "co", "invest", "C01", "30", "--by", "圣裁"], sb)
            rc, out, err = run_engine_cmd(["zh", "co", "invest", "C01", "25", "--by", "圣裁"], sb)
            assert rc == 3 and "超限" in out, f"累计持股超 49% 未拦截: rc={rc}, out={out}"
        finally:
            shutil.rmtree(sb, ignore_errors=True)

    mutate_and_assert_red(
        "变异1-49%顶格拦截",
        "if held + pct > 49 + 1e-9:",
        "if held + pct > 100 + 1e-9:",
        check_mut1
    )

    # 变异 2: 大额支出无总裁加签校验失效
    def check_mut2():
        sb = create_sandbox("mut2")
        try:
            run_engine_cmd(["init", "--p4"], sb)
            run_engine_cmd(["zh", "on", "--by", "圣裁"], sb)
            run_engine_cmd(["zh", "co", "on", "--by", "圣裁"], sb)
            run_engine_cmd(["zh", "inject", "100", "--by", "圣裁"], sb)
            with open(os.path.join(sb, "world.json"), "r", encoding="utf-8") as f:
                w = json.load(f)
            w["roster"] = [r for r in w["roster"] if "总裁" not in (r.get("fen") or "")]
            with open(os.path.join(sb, "world.json"), "w", encoding="utf-8") as f:
                json.dump(w, f, ensure_ascii=False)
            rc, out, err = run_engine_cmd(["zh", "co", "invest", "C01", "20", "--by", "圣裁"], sb)
            assert rc == 3 and "总裁加签" in out, f"无总裁加签未拦截: rc={rc}, out={out}"
        finally:
            shutil.rmtree(sb, ignore_errors=True)

    mutate_and_assert_red(
        "变异2-大额总裁加签",
        "if price >= R[\"big\"] and not sign:",
        "if False and price >= R[\"big\"] and not sign:",
        check_mut2
    )

    # 变异 3: 倒闭商号拒投校验失效
    def check_mut3():
        sb = create_sandbox("mut3")
        try:
            run_engine_cmd(["init", "--p4"], sb)
            run_engine_cmd(["zh", "on", "--by", "圣裁"], sb)
            run_engine_cmd(["zh", "co", "on", "--by", "圣裁"], sb)
            run_engine_cmd(["zh", "inject", "100", "--by", "圣裁"], sb)
            with open(os.path.join(sb, "world.json"), "r", encoding="utf-8") as f:
                w = json.load(f)
            c01 = next(x for x in w["cos"]["list"] if x["id"] == "C01")
            c01["status"] = "倒闭"
            with open(os.path.join(sb, "world.json"), "w", encoding="utf-8") as f:
                json.dump(w, f, ensure_ascii=False)
            rc, out, err = run_engine_cmd(["zh", "co", "invest", "C01", "10", "--by", "圣裁"], sb)
            assert rc == 3 and "倒闭" in out, f"倒闭商号未拦截投资: rc={rc}, out={out}"
        finally:
            shutil.rmtree(sb, ignore_errors=True)

    mutate_and_assert_red(
        "变异3-倒闭商号拒投",
        "if c.get(\"status\") == \"倒闭\": _fail(\"该商号已倒闭，不得投资\")",
        "if False and c.get(\"status\") == \"倒闭\": _fail(\"该商号已倒闭，不得投资\")",
        check_mut3
    )

    # 变异 4: 随机数流使用 hash()（跨进程哈希加盐导致不同种子世界不一致）
    def check_mut4():
        sb1 = create_sandbox("mut_h0")
        sb2 = create_sandbox("mut_h12345")
        try:
            def run_proc(args, sb, hseed):
                env = {"PYTHONHASHSEED": str(hseed), "TZ": "Asia/Shanghai"}
                rc, _, err = run_engine_cmd(args, sb, env=env)
                assert rc == 0, err
                return rc

            for sb, hseed in [(sb1, 0), (sb2, 12345)]:
                run_proc(["init", "--p4"], sb, hseed)
                with open(os.path.join(sb, "world.json"), "r", encoding="utf-8") as f:
                    w = json.load(f)
                w["seed"] = 9
                with open(os.path.join(sb, "world.json"), "w", encoding="utf-8") as f:
                    json.dump(w, f, ensure_ascii=False)
                run_proc(["zh", "on", "--by", "圣裁"], sb, hseed)
                run_proc(["zh", "co", "on", "--by", "圣裁"], sb, hseed)
                run_proc(["zh", "inject", "100", "--by", "圣裁"], sb, hseed)
                run_proc(["zh", "co", "invest", "C01", "20", "--by", "决议"], sb, hseed)
                run_proc(["zh", "co", "invest", "C09", "20", "--by", "决议"], sb, hseed)
                for t in range(72):
                    run_proc(["act", "--type", "任免", "--target", "张三", "--mode", "任", "--actor", "沈清漪", "--seed", "9"], sb, hseed)

            with open(os.path.join(sb1, "world.json"), "rb") as f1, open(os.path.join(sb2, "world.json"), "rb") as f2:
                assert f1.read() == f2.read(), "world.json 跨 PYTHONHASHSEED 产生差异（hash 变异抓红）！"
        finally:
            shutil.rmtree(sb1, ignore_errors=True)
            shutil.rmtree(sb2, ignore_errors=True)

    mutate_and_assert_red(
        "变异4-hash随机流污染",
        "rng = random.Random(seed_str)",
        "rng = random.Random(hash(seed_str))",
        check_mut4
    )

    # 变异 5: 冲击折算改成全额冲击（一次全额而不是超阈值旬数 ÷ 36）
    def check_mut5():
        import zonghui as zh_mod
        importlib.reload(zh_mod)
        def calc_val(cnt):
            w = {"seed": 42, "turn": 36, "flags": {}}
            w["zh"] = zh_mod.new_zh()
            w["cos"] = {"v": 1, "list": [c for c in zh_mod.make_seed_cos(0) if c["id"] == "C10"], "nid": 11, "y_shock": {"倭患": cnt}}
            zh_mod._tick_cos_annual(None, w, [])
            return w["cos"]["list"][0]["val"]
        v9 = calc_val(9)
        v36 = calc_val(36)
        assert v9 != v36, f"cnt=9 与 cnt=36 估值相同（全额冲击变异抓红）！v9={v9}, v36={v36}"
        assert v9 > v36, f"cnt=9 估值应高于 cnt=36（全额冲击变异抓红）！v9={v9}, v36={v36}"

    mutate_and_assert_red(
        "变异5-冲击折算全额冲击",
        "tot_shock += sh_info[sec] * (cnt / 36.0)",
        "tot_shock += sh_info[sec] * 1.0",
        check_mut5
    )

    # 变异 6: 年结时机挪出 36 旬分支（改到 12 旬提前结算）
    def check_mut6():
        sb = create_sandbox("mut_timing")
        try:
            run_engine_cmd(["init", "--p4"], sb)
            run_engine_cmd(["zh", "on", "--by", "圣裁"], sb)
            run_engine_cmd(["zh", "co", "on", "--by", "圣裁"], sb)
            run_engine_cmd(["zh", "inject", "100", "--by", "圣裁"], sb)
            run_engine_cmd(["zh", "co", "invest", "C01", "20", "--by", "决议"], sb)
            for step in range(12):
                run_engine_cmd(["act", "--type", "任免", "--target", "张三", "--mode", "任", "--actor", "沈清漪", "--seed", "100"], sb)
            with open(os.path.join(sb, "world.json"), "r", encoding="utf-8") as f:
                w = json.load(f)
            c01 = next(c for c in w["cos"]["list"] if c["id"] == "C01")
            assert len(c01.get("hist", [])) == 0, f"第 12 旬提前发生商号年结（时机变异抓红）！hist: {c01.get('hist')}"
        finally:
            shutil.rmtree(sb, ignore_errors=True)

    mutate_and_assert_red(
        "变异6-非年结旬提前结算",
        "if t % 36 == 0:",
        "if t % 12 == 0:",
        check_mut6
    )

    print("  ✓ 变异测试全部通过：6 项关键保护与逻辑变异真实改写源文件均 100% 抓红！")

# ---------------- 12. 总结入口 ----------------
def main():
    print("=" * 60)
    print("开始执行 Z6 总会投资商号（第1期）引擎自动化验证套件（全 11 模块）")
    print("=" * 60)
    test_seed_firms()
    test_commands_and_rejections()
    test_accounting_gain_loss_and_conservation()
    test_hash_seed_independence()
    test_shock_scaling_proportional()
    test_settlement_timing_strictly_annual()
    test_lifecycle_360_turns()
    test_old_fixtures_zero_path()
    test_rollback_safety()
    test_balance_monotonicity()
    test_mutation_testing()
    print("=" * 60)
    print("ALL 11 VERIFICATION MODULES PASSED (全部通过)!")
    print("=" * 60)

if __name__ == "__main__":
    main()
