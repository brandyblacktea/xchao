#!/usr/bin/env python3
"""期约账迁移（部署用，一次性）：把「10/25 皇庄清单」这条真实日期承诺改记为游戏时日期约。
缺省只演示（dry-run，不写档）；--apply 才执行，且须先把含 qi.py 的开发版代码部署到 --dir。
出处（只读查得）：
  总会汇总.md「10/25 皇庄（草场）清单…刘飞燕 → 沈知微/顾惜珠/沈清漪」「10/25 之后 汇总资产总表与章程，呈御览｜苏婉诗」；
  xchao-status/苏婉诗.md「现有产业清单25日才到，具体逐处改法待清单」；起居注 R1 mu_rent 改动「待10/25清单校」。
  → 总会这一侧的主人是 苏婉诗（总裁）；清单的交付方是 刘飞燕（御马监，非总会，--also-liu 另立一条）；沈知微 是收件方，林知夏 文中未涉。
用法：qi_migrate.py [--dir /workspace/xchao-sim] [--due 2月] [--liu-due 1月] [--also-liu] [--apply]"""
import argparse, json, os, subprocess, sys
ap = argparse.ArgumentParser(); ap.add_argument("--dir", default="/workspace/xchao-sim"); ap.add_argument("--due", default="2月")
ap.add_argument("--liu-due", default="1月"); ap.add_argument("--also-liu", action="store_true"); ap.add_argument("--apply", action="store_true")
a = ap.parse_args()
BY = "期约迁移 2026-10：原「10/25 皇庄清单」真实日期改记游戏时日（出处：总会汇总.md、苏婉诗.md、起居注 R1 mu_rent「待10/25清单校」）"
cmds = []
if a.also_liu:
    cmds.append(["qi", "add", "--who", "刘飞燕", "--what", "交皇庄（草场）、皇店清单，附租额（送沈知微、顾惜珠、沈清漪）", "--due", a.liu_due, "--refs", "mu_rent", "--by", BY])
cmds.append(["qi", "add", "--who", "苏婉诗", "--what", "皇庄清点资产册：清单到后汇总资产总表与章程呈御览，逐处校 mu_rent", "--due", a.due, "--refs", "mu_rent" + (",刘飞燕清单" if a.also_liu else ""), "--by", BY])
w = json.load(open(os.path.join(a.dir, "world.json"), encoding="utf-8"))
print("存档：%s（第%d回合 %s）；期约账：%s" % (a.dir, w["turn"], w["date"], "已有 %d 条" % len(w["qi"]["items"]) if w.get("qi") else "无"))
if w.get("qi") and any("皇庄" in i["what"] for i in w["qi"]["items"]): sys.exit("已有皇庄期约，不重迁")
for c in cmds: print("  python3 sim.py " + " ".join(("'%s'" % x if (" " in x or "（" in x) else x) for x in c))
if not a.apply: print("（演示，未写档；部署时加 --apply）"); sys.exit(0)
if not os.path.exists(os.path.join(a.dir, "qi.py")): sys.exit("目标目录无 qi.py：先部署开发版代码")
for c in cmds:
    p = subprocess.run([sys.executable, "sim.py"] + c, cwd=a.dir, capture_output=True, text=True)
    print(p.stdout.strip() or p.stderr.strip())
    if p.returncode: sys.exit("失败，停（已执行的可 sim.py undo 撤回）")
print(subprocess.run([sys.executable, "sim.py", "qi", "list"], cwd=a.dir, capture_output=True, text=True).stdout)
