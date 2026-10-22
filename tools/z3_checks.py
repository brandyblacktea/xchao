"""Z3 手写命令三十条：每条预期结果 + 拒者不写档 + undo 一致；红队造银尝试全拒。"""
import os, sys, json
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from z_common import *
N = [0]; PRE = []
def run(d, *a, rc=0, why="", inv=None):
    N[0] += 1; h = H(d); r, out, err = cli(d, *a)
    ok = r == rc and (rc == 0 or H(d) == h)
    if r == 0 and H(d) != h: PRE.append(h)
    if ok and inv: ok = inv(W(d), J(out))
    chk(ok, "#%02d %s → rc%d %s%s" % (N[0], " ".join(a)[:70], r, why, "" if ok else "｜" + (out + err)[-200:]))
    return r, out
def cons(w0):
    def f(w, o): return abs((w["nt"] + w["zh"]["cash"] + w["zh"]["reserve"]) - (w0["nt"] + w0["zh"]["cash"] + w0["zh"]["reserve"])) < 0.15
    return f
d = mk("z3-"); h0 = H(d); w0 = W(d); B = ("--by", "董事会决议 测试")
run(d, "zh", "on", *B, why="开")
run(d, "zh", "inject", "-5", *B, rc=3, why="负注资拒")
run(d, "zh", "inject", "1e9", *B, rc=3, why="超大注资拒")
run(d, "zh", "inject", "nan", *B, rc=3, why="nan 拒")
run(d, "zh", "inject", "60", *B, why="注资 60", inv=lambda w, o: w["nt"] == w0["nt"] - 60 and w["zh"]["cash"] == 60)
w1 = W(d)
run(d, "zh", "rule", "set", "yield", "0.9", *B, rc=3, why="收益率超上限拒")
run(d, "zh", "rule", "set", "split", "0.6,0.6,-0.2", *B, rc=3, why="三分含负拒")
run(d, "zh", "rule", "set", "nosuch", "1", *B, rc=3, why="无此键拒")
run(d, "zh", "rule", "set", "bid_turns", "1", *B, why="竞拍旬数 1（测试用）")
run(d, "zh", "rule", "set", "dark_risk", "0", *B, why="暗标风险 0（测试用）")
run(d, "zh", "bid", "城南货栈", "--need", "1e6", *B, rc=3, why="竞拍超银库拒")
run(d, "zh", "bid", "城南货栈", "--need", "30", "--open", *B, why="张榜竞拍 30（总裁加签）",
    inv=lambda w, o: w["zh"]["cash"] == 30 and w["zh"]["pipe"][-1]["open"] == 1 and "苏婉诗加签" in json.dumps(w["zh"]["ledger"][-1], ensure_ascii=False))
run(d, "zh", "bid", "通州仓房", "--need", "3", "--prov", "火星", *B, rc=3, why="省名非法拒")
run(d, "zh", "bid", "通州仓房", "--need", "3", "--kind", "仓房", *B, why="暗标 3（小额不须加签）")
q = W(d)["zh"]["pipe"][-1]["id"]
run(d, "zh", "post", q, *B, why="暗标改张榜", inv=lambda w, o: w["zh"]["pipe"][-1]["open"] == 1)
run(d, "zh", "post", "Q99", *B, rc=3, why="无此在办拒")
run(d, "act", "--type", "拨款", "--target", "匠人学堂", "--amount", "2", "--src", "总会", "--need", "2", "--actor", "苏婉诗", why="act 拨款 --src 总会（推进一旬，竞拍落成）",
    inv=lambda w, o: len(w["zh"]["assets"]) == 2 and w["zh"]["cash"] <= 25.1)
A = W(d)["zh"]["assets"]; big = next(s for s in A if s["val"] == 30)["id"]
run(d, "zh", "lease", big, "--base", "100", *B, rc=3, why="底租超 lease_cap（30×0.15=4.5）拒")
run(d, "zh", "lease", big, "--base", "4", "--share", "0.9", *B, rc=3, why="分成超 share_cap 拒")
run(d, "zh", "lease", big, "--base", "4", "--share", "0.3", "--who", "晋商", *B, why="招租合规")
run(d, "zh", "lease", big, "--base", "1", *B, rc=3, why="重复招租拒")
w2 = W(d)
run(d, "act", "--type", "赈灾", "--target", "北直隶", "--amount", "1", "--src", "总会", "--need", "1", "--actor", "沈知微", why="赈灾 --src 总会（先动储备，储备空则银库）")
run(d, "act", "--type", "拨款", "--target", "货栈修缮", "--amount", "8", "--src", "总会", "--need", "8", "--actor", "陆清晏", why="大额 8 由总裁加签",
    inv=lambda w, o: any("加签" in n for n in o.get("注", [])))
run(d, "act", "--type", "查案", "--target", "总会账目", "--amount", "0", "--actor", "顾惜珠", rc=3, why="户部查总会账拒（无合投）")
run(d, "zh", "sell", "60", "--need", "10", *B, rc=3, why="卖股过半拒")
run(d, "zh", "sell", "20", "--need", "500", *B, rc=3, why="卖股作价过高拒（防凭空作价）")
book = (lambda z: z["cash"] + z["reserve"] + sum(s["val"] for s in z["assets"]))(W(d)["zh"])
run(d, "zh", "sell", "20", "--need", "%.1f" % (book * 0.2), "--who", "外廷合投", *B, why="卖股 20%% 与外廷合投（按账面）",
    inv=lambda w, o: [h["pct"] for h in w["zh"]["holders"]] == [80, 20])
run(d, "act", "--type", "查案", "--target", "总会合投账", "--amount", "0", "--actor", "顾惜珠", why="有合投后户部查合投账准")
L = os.path.join(d, "清单.json")
json.dump([{"name": "大兴皇庄", "mu": 5000, "val": 99999}], open(L, "w", encoding="utf-8"), ensure_ascii=False)
run(d, "zh", "load", L, *B, why="清单 val 虚高入账（不生租、不计费）")
z0 = W(d)["zh"]
run(d, "act", "--type", "拨款", "--target", "小渠", "--amount", "0.5", "--src", "总会", "--need", "0.5", "--actor", "顾惜珠", why="清单虚值不凭空生银",
    inv=lambda w, o: w["zh"]["cash"] + w["zh"]["reserve"] - z0["cash"] - z0["reserve"] < 1.5)
run(d, "play", "内帑注资总会五万两", why="play 注资路由（不推进）", inv=lambda w, o: True)
run(d, "play", "着张居正接任户部", why="play 人事路由（不推进）", inv=lambda w, o: any(r["name"] == "张居正" and r["post"] == "户部" for r in w["roster"]))
run(d, "zh", "inject", "5", rc=3, why="写命令无 --by 拒")
run(d, "roster", "add", "李四", "--post", "工部", rc=3, why="roster 无 --by 拒")
run(d, "zh", "show", why="只读")
# 备份只留 10 份（原有规则）：逐步 undo 10 次，每步应恰回到该写之前的档
bad = 0
for i in range(10):
    cli(d, "undo"); bad += H(d) != PRE[-1 - i]
chk(bad == 0, "逐步 undo 十步：每步恰回到对应写入之前（world 逐字节）")
print("Z3：%d 条命令；%s" % (N[0], "通过" if OK[0] else "失败"))
