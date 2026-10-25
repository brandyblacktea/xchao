#!/usr/bin/env python3
"""S1 检查（不调模型）：赏赐 act --type 赏赐。
旧命令逐字节不变（对 git HEAD 旧码同底本同命令）；惰性（不用赏赐不导入 shangci、存档不添键）；扣银守恒（零头结转）；不足拒（退出码 3，不写档）；
赏人忠递减/封顶；赏将士该省民心；滥赏（厚赏/频赏/靡费）温和副作用；参数 shang show/set（--by、范围、undo）；算旨意（skip_if_edict）；undo；
play 本地解析「赏某某N两」（假 pi 不被调来解析）、validate 收手写 JSON、提示词去掉「赏赐财物」而余 reject 照旧。"""
import os, sys, json, glob, subprocess, tempfile, importlib.util, argparse
os.environ.setdefault("XCHAO_TEST_BASE", "/workspace/xchao-sim-testbase/20261023-live-R1")
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from z_common import *
NOPI = {"XCHAO_PI": "/bin/false"}
FAKE = {"XCHAO_PI": os.path.join(DEV, "tools", "fake_pi_canned.py")}
NOW = "2026-10-25T10:00:00"
def T(d, *a, now=NOW, env=None): return cli(d, *a, env=dict(env or NOPI, **({"XCHAO_NOW": now} if now else {})))
def LOG(d): return open(os.path.join(d, "log.md"), encoding="utf-8").read()
def setw(d, f):
    w = W(d); f(w); json.dump(w, open(os.path.join(d, "world.json"), "w", encoding="utf-8"), ensure_ascii=False)
def load_sim(d, name):
    sp = importlib.util.spec_from_file_location(name, os.path.join(d, "sim.py")); m = importlib.util.module_from_spec(sp); sys.modules[name] = m; sp.loader.exec_module(m); return m

# 0 旧命令逐字节不变：git HEAD 旧码 vs 开发版，同底本、同命令序列
old = tempfile.mkdtemp(prefix="s1-old-"); new = mk("s1-new-")
for f in ("world.json", "log.md", "abm_state.npz"): shutil.copy2(os.path.join(new, f), old)
REF = os.environ.get("S1_REF", "285c6e0")  # S1 之前的 master
names = subprocess.run(["git", "ls-tree", "--name-only", REF], cwd=DEV, capture_output=True, text=True).stdout.split()
for f in CODE:
    if f in names: open(os.path.join(old, f), "wb").write(subprocess.run(["git", "show", REF + ":" + f], cwd=DEV, capture_output=True).stdout)
SEQ = [["--help"], ["act", "--help"], ["status"], ["month"],
       ["act", "--type", "拨款", "--target", "E04", "--amount", "30", "--actor", "秦惊鸿", "--seed", "5"],
       ["act", "--type", "赈灾", "--target", "北直隶", "--amount", "10", "--actor", "顾惜珠", "--text"],  # --src 缺省（太仓）
       ["act", "--type", "拨款", "--target", "匠人学堂", "--amount", "5", "--src", "内帑", "--need", "5", "--actor", "苏婉诗"],
       ["act", "--type", "查案", "--target", "E01", "--actor", "温若兰", "--text"],
       ["act", "--type", "拨款", "--target", "E04", "--amount", "30"],  # 缺 actor
       ["undo"], ["status"], ["qi", "list"], ["auto", "show"]]
same = True
for c in SEQ:
    a, b = T(old, *c), T(new, *c)
    eq = a == b and H(old) == H(new) and LOG(old) == LOG(new)
    if not eq: print("  差：", c, a[0], b[0], a[1][-200:], "|", b[1][-200:])
    same &= eq
chk(same, "旧命令 %d 条（help/act help/status/四类/缺省 src/内帑/缺 actor/undo/qi/auto）对 HEAD 旧码 rc/stdout/stderr/world/log 逐字节同" % len(SEQ))
rc, o1, _ = T(old, "act", "--type", "营建", "--target", "x", "--actor", "顾惜珠"); rc2, o2, _ = T(new, "act", "--type", "营建", "--target", "x", "--actor", "顾惜珠")
chk(rc == rc2 == 2 and o2.replace("/募乡兵", "").replace("/查案/赏赐", "/查案") == o1 and "赏赐" in o2, "唯一有意差异：非法类别报错多列「赏赐」（退出码仍 2）")
chk("shang" not in W(new) and not glob.glob(os.path.join(new, "__pycache__", "shangci*")), "惰性：不用赏赐，不导入 shangci、存档无 shang 键")

# 1 命令：缺省内帑、缺省经办；不掷骰；推进一旬；起居注
d = mk("s1-"); w0 = W(d); t0 = w0["turn"]
rc, out, _ = T(d, "act", "--type", "赏赐", "--target", "秦惊鸿", "--amount", "0.005", "--note", "赏秦惊鸿五十两")
r = J(out); w = W(d)
chk(rc == 0 and w["turn"] == t0 + 1 and r["判定"]["DC构成"] == "赏赐·不掷骰" and r["主办"] == "苏婉诗", "赏赐 0.005：推进一旬、不掷骰、缺省内帑由苏婉诗经办")
chk(w["shang"]["frac"].get("银:内帑") == 0.005 and w["nt"] == w0["nt"] and w["loy"]["秦惊鸿"][0] == w0["loy"].get("秦惊鸿", [65])[0] + 1, "0.005 万两：内帑不扣（零头 0.005 结转）、忠 +1")
L = LOG(d).splitlines()[-1]; chk("赏赐 秦惊鸿 0.005万两（苏婉诗）｜赏赐·不掷骰 颁赏" in L, "起居注：" + L[:60])
rc, out, _ = T(d, "act", "--type", "赏赐", "--target", "宣大将士", "--amount", "1", "--src", "太仓", "--text")
chk(rc == 0 and "主办顾惜珠" in out and "判定 赏赐·不掷骰 → 颁赏" in out and "宣大民心 +1.00 → 实 +1" in out, "赏宣大将士 1 万两出太仓：户部经办、--text、民心 +1")
rc, out, _ = T(d, "undo"); chk(rc == 0 and W(d)["turn"] == t0 + 1 and W(d)["shang"]["hist"][-1]["to"] == "秦惊鸿", "undo 撤回赏赐（回到上一旬，赏赐账同撤）")
for bad, why in ((["--target", "张三", "--amount", "1"], "不在名册"), (["--target", "秦惊鸿"], "无数额"), (["--target", "秦惊鸿", "--amount", "1", "--src", "总会"], "src 只许内帑/太仓"),
                 (["--target", "辽东将士", "--amount", "1"], "不识之军镇")):
    h = H(d); rc, out, err = T(d, "act", "--type", "赏赐", *bad); chk(rc != 0 and H(d) == h, "拒：%s（rc=%d，不写档）" % (why, rc))

# 2 不足：退出码 3，不推进、不写档、不记起居注
d = mk("s1-"); setw(d, lambda w: w.update(nt=0.3)); h, lg = H(d), LOG(d)
rc, out, _ = T(d, "act", "--type", "赏赐", "--target", "秦惊鸿", "--amount", "0.5")
chk(rc == 3 and "不足" in J(out).get("错误", "") and H(d) == h and LOG(d) == lg, "内帑 0.3 赏 0.5：退出码 3，不推进、不写档、不记起居注")
rc, out, _ = T(d, "act", "--type", "赏赐", "--target", "秦惊鸿", "--amount", "0.3"); chk(rc == 0 and W(d)["nt"] == 0.0, "恰好够（0.3）：照赏，内帑扣到 0")

# 3 进程内：守恒、递减、封顶、将士、滥赏
d = mk("s1-"); sim = load_sim(d, "sim_s1"); SH = sim.shang_mod()
def A(**k): return argparse.Namespace(**dict({"src": "内帑", "amount": None, "target": None, "note": None, "actor": "苏婉诗"}, **k))
w = sim.Store(os.path.join(d, "world.json")).load(); w["shang"] = SH.new_shang(); w["shang"]["cfg"].update(freq_max=50, win_amt=10000)
nt0, out0 = w["nt"], w["acc"]["out"]; tot = 0.0; import random; R = random.Random(3)
for i in range(40):
    x = R.choice([0.003, 0.005, 0.012, 0.05, 0.1, 0.25, 1.0]); tot += x; w["turn"] += 1
    SH.settle(sim, w, A(target="顾惜珠", amount=str(x)), [])
    if abs((nt0 - w["nt"]) + w["shang"]["frac"].get("银:内帑", 0) - tot) > 1e-6: break
cut = round(nt0 - w["nt"], 6); fr = w["shang"]["frac"].get("银:内帑", 0)
chk(abs(cut + fr - tot) < 1e-6 and 0 <= fr < 0.1 and abs(w["acc"]["out"] - out0 - cut) < 1e-6 and abs(cut * 10 - round(cut * 10)) < 1e-6,
    "守恒：40 次随机小赏合 %.3f = 实扣 %.1f + 零头 %.3f（零头 <0.1，月账支出同记实扣）" % (tot, cut, fr))
w = sim.Store(os.path.join(d, "world.json")).load(); w["loy"]["秦惊鸿"] = [60, 50]; seq = []
for i in range(4):
    n = []; SH.settle(sim, w, A(target="秦惊鸿", amount="2"), n); seq.append(w["loy"]["秦惊鸿"][0])
chk(seq == [62, 63, 63, 63], "递减：同人 6 旬内连赏 2 万两×4（2.0×0.5^k=2/1/0.5/0.25，小数累到 0.75 未满 1）→ 忠 %s（小数结转）" % seq)
chk(w["loy"]["秦惊鸿"][1] == 50, "赏赐不动好感")
w["loy"]["秦惊鸿"] = [84, 50]; w["shang"]["hist"] = []; w["shang"]["frac"].pop("忠:秦惊鸿", None)
SH.settle(sim, w, A(target="秦惊鸿", amount="5"), []); a1 = w["loy"]["秦惊鸿"][0]; w["shang"]["hist"] = []
SH.settle(sim, w, A(target="秦惊鸿", amount="5"), []); chk(a1 == 85 and w["loy"]["秦惊鸿"][0] == 85, "封顶：忠 84 赏 → 85（loy_ceil），再赏不升")
w["shang"]["cfg"]["loy_ceil"] = 90; w["shang"]["hist"] = []; SH.settle(sim, w, A(target="秦惊鸿", amount="5"), []); chk(w["loy"]["秦惊鸿"][0] == 88, "参数 loy_ceil=90：再赏 +3（loy_cap）")
w = sim.Store(os.path.join(d, "world.json")).load(); b = {k: v["min"] for k, v in w["prov"].items()}; n = []
SH.settle(sim, w, A(target="京营将士", amount="1.5", src="太仓"), n)
chk(w["prov"]["北直隶"]["min"] == b["北直隶"] + 1 and all(w["prov"][k]["min"] == b[k] for k in b if k != "北直隶"), "京营将士 → 北直隶民心 +1（1.5 → 1 + 零头 0.5），余省不动")
SH.settle(sim, w, A(target="蓟镇官兵", amount="1", src="太仓"), n); chk(w["prov"]["北直隶"]["min"] == b["北直隶"] + 2 and "民:北直隶" not in w["shang"]["frac"], "同省 6 旬内再赏 1 万两：×0.5=0.5，加结转 0.5 → 实 +1（零头清）")
w = sim.Store(os.path.join(d, "world.json")).load(); dg0, mx0 = w["dang"], w["minxin"]; n = []
SH.settle(sim, w, A(target="顾惜珠", amount="1"), n); chk(w["dang"] == dg0 and not any("滥赏" in x for x in n), "1 万两赏一人：不算厚赏（> big_person 1 才算）")
SH.settle(sim, w, A(target="顾惜珠", amount="1.5"), n); chk(w["dang"] == dg0 + 1 and any("厚赏" in x for x in n), "1.5 万两赏一人：厚赏，党争 +1")
SH.settle(sim, w, A(target="宣大将士", amount="3", src="太仓"), n); chk(w["dang"] == dg0 + 1, "第 3 次（freq_max=3）：不算频赏")
n = []; SH.settle(sim, w, A(target="宣大将士", amount="3", src="太仓"), n); chk(w["dang"] == dg0 + 2 and any("频赏" in x for x in n), "第 4 次：频赏，党争 +1")
n = []; mx1 = w["minxin"]; SH.settle(sim, w, A(target="宣大将士", amount="21", src="太仓"), n)
chk(w["dang"] == dg0 + 4 and w["minxin"] == mx1 and any("厚赏" in x for x in n) and not any("靡费" in x for x in n), "21 万两赏将士：厚赏+频赏（党争 +2）；6 旬合计 29.5 ≤30 不算靡费")
n = []; mx1 = w["minxin"]; SH.settle(sim, w, A(target="顾惜珠", amount="0.6"), n)
chk(any("靡费" in x for x in n) and all(p["min"] <= 100 for p in w["prov"].values()) and w["dang"] == dg0 + 5, "再赏 0.6：合计 30.1 >30 靡费（全国民心 −1）+频赏")
w2 = sim.Store(os.path.join(d, "world.json")).load(); w2["shang"] = SH.new_shang(); w2["shang"]["hist"] = [{"t": w2["turn"] - 6, "to": "x", "amt": 99, "src": "太仓"}]
n = []; SH.settle(sim, w2, A(target="顾惜珠", amount="0.5"), n); chk(len(w2["shang"]["hist"]) == 1 and not n[2:], "窗口外（6 旬前）旧赏不计、自动剪掉")

# 4 参数命令
d = mk("s1-"); t0 = W(d)["turn"]
rc, out, _ = T(d, "shang", "show"); chk(rc == 0 and "loy_ceil = 85" in out and "groups" in out, "shang show（无 shang 键也可，只读）") ; chk("shang" not in W(d), "show 不写档")
chk(T(d, "shang", "set", "loy_ceil", "90")[0] != 0, "set 无 --by 拒"); chk(T(d, "shang", "set", "loy_ceil", "190", "--by", "试")[0] != 0, "超出范围拒")
chk(T(d, "shang", "set", "nope", "1", "--by", "试")[0] != 0, "不识之键拒")
rc, out, _ = T(d, "shang", "set", "big_person", "2", "--by", "圣裁 试"); w = W(d)
chk(rc == 0 and w["turn"] == t0 and w["shang"]["cfg"]["big_person"] == 2 and "｜赏赐参数 big_person：1.0 → 2.0｜据 圣裁 试" in LOG(d).splitlines()[-1], "set big_person 2：不推进、记档与起居注")
rc, out, _ = T(d, "shang", "set", "groups", json.dumps({"辽东": "北直隶", "宣大": "宣大"}, ensure_ascii=False), "--by", "试"); chk(rc == 0 and T(d, "act", "--type", "赏赐", "--target", "辽东将士", "--amount", "1", "--src", "太仓")[0] == 0, "groups 可改：加「辽东」后可赏辽东将士")
chk(T(d, "shang", "set", "groups", '{"x":"江南"}', "--by", "试")[0] != 0, "groups 值须省名")
u1 = T(d, "undo"); chk(u1[0] == 0 and "辽东" in json.dumps(W(d)["shang"]["cfg"], ensure_ascii=False) and W(d)["turn"] == t0, "undo 撤回赏辽东（参数改动是存档写入，自动推进下前一步是空旬时 undo 照旧不撤）")
T(d, "shang", "set", "big_person", "1", "--by", "试"); chk(W(d)["shang"]["cfg"]["big_person"] == 1, "改回：shang set 键 旧值")

# 5 算旨意（skip_if_edict）：今日已赏 → 当日 tick 不空推；赏赐参数改动（据 圣裁）不算旨
d = mk("s1-"); L0 = LOG(d).replace("（据：圣谕", "（据：董事会决议"); open(os.path.join(d, "log.md"), "w", encoding="utf-8").write(L0)
T(d, "act", "--type", "赏赐", "--target", "顾惜珠", "--amount", "0.003", now="2026-10-25T10:00:00"); t1 = W(d)["turn"]
rc, out, _ = T(d, "tick", "--slot", "2026-10-25", now="2026-10-25T19:00:00"); chk(rc == 0 and W(d)["turn"] == t1 and "本日已奉旨推进" in out, "今日赏赐（act）→ 19:00 tick 不空推")
d = mk("s1-"); open(os.path.join(d, "log.md"), "w", encoding="utf-8").write(L0); t1 = W(d)["turn"]
T(d, "shang", "set", "freq_max", "5", "--by", "圣裁 试"); rc, out, _ = T(d, "tick", "--slot", "2026-10-23", now="2026-10-23T19:00:00")
chk(W(d)["turn"] == t1 + 1, "赏赐参数改动（据 圣裁）不算旨：照推")

# 6 play：本地解析（假 pi 只写旬报，不被调来解析）；validate 收手写 JSON；提示词
d = mk("s1-"); t0 = W(d)["turn"]
rc, out, _ = T(d, "play", "赏顾惜珠三十两", "--json", env=FAKE); o = J(out)
chk(rc == 0 and o["命令"]["解析"] == "本地·赏赐" and o["命令"]["argv"][:6] == ["act", "--type", "赏赐", "--target", "顾惜珠", "--amount"] and o["命令"]["argv"][6] == "0.003", "play「赏顾惜珠三十两」→ 本地·赏赐 0.003")
chk(not any(u["label"].startswith("parse") for u in o["usage"]) and W(d)["turn"] == t0 + 1 and o["要点"]["骰"] == "赏赐不掷骰——照数颁赏", "解析未调模型；推进一旬；要点「骰」写不掷骰")
rc, out, _ = T(d, "play", "赏赐宣大将士一万两，出太仓", "--json", env=FAKE); o = J(out)
chk(rc == 0 and o["命令"]["argv"][-2:] == ["--src", "太仓"] and "--amount" in o["命令"]["argv"] and o["命令"]["argv"][o["命令"]["argv"].index("--amount") + 1] == "1", "play「赏赐宣大将士一万两，出太仓」→ 太仓 1 万两")
sim = load_sim(d, "sim_s1b"); import importlib; sys.path.insert(0, d); PL = importlib.import_module("play")
w = W(d)
for e, exp in (("赏秦惊鸿五十两", ("秦惊鸿", "0.005", None)), ("从内帑赏顾惜珠银三十两", ("顾惜珠", "0.003", "内帑")), ("赏京营将士两万两", ("京营将士", "2", None)),
               ("赏宣府边军1.5万两太仓", ("宣府边军", "1.5", "太仓")), ("赏赐秦惊鸿白银二千两", ("秦惊鸿", "0.2", None))):
    av = PL.shang_argv(sim, w, e); got = (av[4], av[6], av[av.index("--src") + 1] if "--src" in av else None) if av else None
    chk(got == exp, "本地解析「%s」→ %s" % (e, got))
for e in ("赏秦惊鸿", "赏张三五十两", "着林知夏接任户部", "赏秦惊鸿五十两，再拨银修烽堠"): chk(PL.shang_argv(sim, w, e) is None, "不本地办（交回原流程）：「%s」" % e)
cmd, argv = PL.validate(sim, {"cmd": "act", "args": {"type": "赏赐", "target": "宣大将士", "amount": "1", "src": "太仓", "level": "难", "troops": "3", "note": "犒劳宣大将士"}}, "犒劳宣大将士一万两", w)
chk(cmd == "act" and "--level" not in argv and "--troops" not in argv and "--src" in argv and "--actor" not in argv, "validate 手写 JSON：赏赐可缺 actor、丢弃不相干参数（level/troops）")
try: PL.validate(sim, {"cmd": "act", "args": {"type": "赏赐", "target": "宣大将士", "amount": "1", "note": "x"}}, "宣大将士辛苦", w); ok = False
except PL.PlayError: ok = True
chk(ok, "validate：原旨无赏/犒/恩赉字眼拒（防硬套）")
P = PL.parse_prompt(sim, w, "赏秦惊鸿五十两")
chk("赏赐财物" not in P and "赏赐（赏银）" in P and all(x in P for x in ("开海、通商、选秀", "科举、立法、改制、营建以外的杂事")), "提示词：去掉「赏赐财物」，余 reject 照旧，添赏赐规则")
chk("amount（仅 出兵/拨款/查案/赈灾/赏赐）" in P and "level（仅 任免/出兵/拨款/查案/赈灾）" in P, "提示词：参数「仅…」照类别全集标注")
print("S1 全部通过" if OK[0] else "S1 有失败"); sys.exit(0 if OK[0] else 1)
