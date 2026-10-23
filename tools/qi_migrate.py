#!/usr/bin/env python3
"""期约账迁移（部署用，一次性；19:41 圣裁「期限改用游戏时日」）：把现有真实日期承诺改记为游戏时日期约，并把存档/规则里的真实日期注文改成游戏时日、引期约号。
折算（圣裁所准）：10/25 之事 → 1 月；10/28 之事 → 2 月；皇庄清单 1 月、皇庄清点资产册 2 月。均从迁移时的本旬起算。
缺省只演示（不写档）；--apply 才执行（须先部署含 qi.py 的代码）。--also-liu：连刘飞燕清单一并立（全量迁移时带上）。
出处（只读查得）：总会汇总.md、xchao-status/{苏婉诗,刘飞燕,秦惊鸿,柳如烟,沈清漪,总览,顾惜珠}.md、world.json _note/huangchan、rules.md、起居注 R1 mu_rent。
用法：qi_migrate.py [--dir /workspace/xchao-sim] [--also-liu] [--apply] [--by …]"""
import argparse, json, os, re, subprocess, sys
ap = argparse.ArgumentParser(); ap.add_argument("--dir", default="/workspace/xchao-sim"); ap.add_argument("--also-liu", action="store_true")
ap.add_argument("--apply", action="store_true"); ap.add_argument("--by", default="圣裁 2026-10-23 19:41：期限改用游戏时日")
a = ap.parse_args(); BY = a.by
# (键, 主人, 事, 期限, refs, 原真实日期出处)
ITEMS = [("liu", "刘飞燕", "交皇庄（草场）、皇店清单，附租额（送沈知微、顾惜珠、沈清漪）", "1月", "mu_rent", "刘飞燕.md「25日交皇庄草场清单」；总会汇总.md 10/25"),
         ("su", "苏婉诗", "皇庄清点资产册：清单到后汇总资产总表与章程呈御览，逐处校 mu_rent", "2月", "mu_rent,@liu", "苏婉诗.md「清单25日才到」；总会汇总.md「10/25 之后」"),
         ("qin", "秦惊鸿", "送两份细则：礼部火器测算科、户部开海禁运", "1月", "", "秦惊鸿.md「10-25前送」"),
         ("liuy", "柳如烟", "朝贡与商舶分账规矩送户部", "1月", "", "柳如烟.md「10/25送户部」"),
         ("shen", "沈清漪", "律法方案交票拟", "1月", "", "总览.md「律法方案约10/25交票拟」"),
         ("gu", "顾惜珠", "户部方案：税制方案、开海细则、实学经费送阁", "2月", "", "顾惜珠.md「10/28送税制方案、开海细则、实学经费」")]
if not a.also_liu: ITEMS = [x for x in ITEMS if x[0] != "liu"]
D = a.dir; wp = os.path.join(D, "world.json"); w = json.load(open(wp, encoding="utf-8"))
print("存档：%s（第%d回合 %s）；期约账：%s" % (D, w["turn"], w["date"], "已有 %d 条" % len(w["qi"]["items"]) if w.get("qi") else "无"))
if w.get("qi") and any("皇庄" in i["what"] for i in w["qi"]["items"]): sys.exit("已有皇庄期约，不重迁")
n0 = (w.get("qi") or {}).get("n", 1); ids = {k: "C%02d" % (n0 + i) for i, (k, *_) in enumerate(ITEMS)}
def refs(r): return ",".join(ids.get(x[1:], x) if x.startswith("@") else x for x in r.split(",") if x and (not x.startswith("@") or x[1:] in ids))
cmds = [["qi", "add", "--who", who, "--what", what, "--due", due] + (["--refs", refs(r)] if refs(r) else []) + ["--by", "%s（原：%s）" % (BY, src)] for k, who, what, due, r, src in ITEMS]
L_ = ids.get("liu", "清单期约"); G_ = ids["gu"]
NOTE = {"_note": "数值均为暂定初始值，待皇庄清单（期约%s）、户部方案（期约%s）后重校" % (L_, G_), "huangchan": "待刘飞燕皇庄/皇店清单（期约%s）" % L_}
RULES = ("待 10/25 皇庄清单、10/28 户部方案后重校", "待皇庄清单（期约 %s）、户部方案（期约 %s）后重校" % (L_, G_))
for (k, who, what, due, r, src), c in zip(ITEMS, cmds): print("  %s  python3 sim.py %s" % (ids[k], " ".join(("'%s'" % x if re.search(r"[ （：，]", x) else x) for x in c)))
for k, v in NOTE.items(): print("  world.json %s：%r → %r" % (k, w.get(k), v))
rp = os.path.join(D, "rules.md"); rt = open(rp, encoding="utf-8").read() if os.path.exists(rp) else ""
print("  rules.md：%s" % ("「%s」→「%s」" % RULES if RULES[0] in rt else "无此句，不改"))
if not a.apply: print("（演示，未写档；部署时加 --apply）"); sys.exit(0)
if not os.path.exists(os.path.join(D, "qi.py")): sys.exit("目标目录无 qi.py：先部署开发版代码")
for c in cmds:
    p = subprocess.run([sys.executable, "sim.py"] + c, cwd=D, capture_output=True, text=True)
    print(p.stdout.strip() or p.stderr.strip())
    if p.returncode: sys.exit("失败，停")
# 注文：经 sim 的 Store 存档（留备份、可 undo），记起居注一行（「期约」行，不算旨、不顶槽）
sys.path.insert(0, D); import sim
st = sim.Store(wp); am = None; w = st.load()
if w.get("auto"): am = sim.auto_mod(); am.lock(st, w); w = st.load()
old = {k: w.get(k) for k in NOTE}; w.update(NOTE); st.save(w)
st.append_log("- R%d %s｜期约 迁移注文：_note、huangchan 改游戏时日（%s）｜据 %s" % (w["turn"], w["date"], "、".join(sorted(set(ids.values()) & {L_, G_})), BY))
if am: am.unlock()
if RULES[0] in rt: open(rp, "w", encoding="utf-8").write(rt.replace(RULES[0], RULES[1]))
print(subprocess.run([sys.executable, "sim.py", "qi", "list"], cwd=D, capture_output=True, text=True).stdout)
