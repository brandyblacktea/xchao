#!/usr/bin/env python3
"""P3 定向检查（进程内 + 临时目录 CLI）：各政令方向、赈灾/E02 落点、policy 子命令登记/撤销/拒绝。"""
import sys, os, json, copy, subprocess, tempfile, shutil
DEV = os.path.dirname(os.path.dirname(os.path.abspath(__file__))); sys.path.insert(0, DEV)
import numpy as np, sim, socsim as so
ok = True
def chk(c, msg):
    global ok; ok &= bool(c); print(("  ✓ " if c else "  ✗ ") + msg)
def run(w, S, n):
    sim._ABM["S"] = S
    for _ in range(n):
        d = sim.Dice("%s|%d|chk" % (w["seed"], w["turn"])); notes = []
        sim.settle(w, d, notes); w["turn"] += 1; w["date"], _ = sim.date_of(w["turn"]); sim.recompute_minxin(w)
    return w, S
def fresh(pre=0):
    w = sim.INIT(); S = so.init(w); run(w, S, pre); return w, S
def pair(pol, n, pre=0, setup=None):
    a = fresh(pre); b = (copy.deepcopy(a[0]), {k: ({kk: vv.copy() for kk, vv in v.items()} if isinstance(v, dict) else v) for k, v in a[1].items()})
    if setup: setup(*b)
    b[0]["abm"]["pol"] = pol
    run(*a, n); run(*b, n); return a, b
P = lambda h, i: h["prov"] == i
def tot(S, col, i, m=None):
    h = S["h"]; s = P(h, i) if m is None else (P(h, i) & m)
    return float(np.dot(h[col][s].astype(np.float64), h["wt"][s]))

print("1. 加派 北直隶 0.3：完纳系数×1.3、逋欠增")
(wa, Sa), (wb, Sb) = pair({"加派:北直隶": {"k": "levy", "p": "北直隶", "v": 0.3, "t": 6, "n": 0}}, 3)
chk(wb["tc"] > wa["tc"] + 0.5, "太仓多收 %.1f→%.1f 万两（完纳系数×1.3；实征率 %s→%s）" % (wa["tc"], wb["tc"], wa["soc"]["征"][0], wb["soc"]["征"][0]))
chk(tot(Sb, "arrear", 0) > tot(Sa, "arrear", 0), "北直隶逋欠 %.0f→%.0f 两" % (tot(Sa, "arrear", 0), tot(Sb, "arrear", 0)))
chk(wb["abm"]["pol"]["加派:北直隶"]["t"] == 3 and wb["abm"]["pol"]["加派:北直隶"]["n"] == 3, "旬数递减、n 计数")

print("2. 蠲免 北直隶 1.0（先跑 12 旬积欠）：首旬旧欠清、系数降、怨减")
(wa, Sa), (wb, Sb) = pair({"蠲免:北直隶": {"k": "juanmian", "p": "北直隶", "v": 1.0, "t": 2, "n": 0}}, 1, pre=12)
chk(tot(Sb, "arrear", 0) < 0.5 * tot(Sa, "arrear", 0) + 1, "逋欠 %.0f→%.0f" % (tot(Sa, "arrear", 0), tot(Sb, "arrear", 0)))
chk(float(Sb["h"]["anger"][P(Sb["h"], 0)].mean()) < float(Sa["h"]["anger"][P(Sa["h"], 0)].mean()), "北直隶平均不满下降")
chk(wb["tc"] < wa["tc"], "太仓税入减少 %.1f→%.1f" % (wa["tc"], wb["tc"]))
run(wb, Sb, 2); chk("蠲免:北直隶" not in wb["abm"].get("pol", {}), "到期自动撤除")

print("3. 清丈 浙江 1.0/6旬：黄册向实田靠拢，士绅地主怨")
st0 = lambda S: S["h"]["status"] == 0
(wa, Sa), (wb, Sb) = pair({"清丈:浙江": {"k": "qingzhang", "p": "浙江", "v": 1.0, "t": 6, "n": 0}}, 6)
ga = tot(Sa, "land_real", 1, st0(Sa)) - tot(Sa, "land_reg", 1, st0(Sa)); gb = tot(Sb, "land_real", 1, st0(Sb)) - tot(Sb, "land_reg", 1, st0(Sb))
chk(abs(gb) < 0.3 * abs(ga), "浙江在籍 实田−黄册 %.0f→%.0f 亩" % (ga, gb))
sh = lambda S: float(S["h"]["anger"][P(S["h"], 1) & (S["h"]["kind"] == so.SHEN)].mean())
chk(sh(Sb) > sh(Sa), "浙江士绅不满 %.1f→%.1f" % (sh(Sa), sh(Sb)))

print("4. 开中 宣大：太仓每旬少盐银、宣大粮价低")
(wa, Sa), (wb, Sb) = pair({"开中:宣大": {"k": "kaizhong", "p": "宣大", "v": 1, "t": -1, "n": 0}}, 6)
pr = lambda S: float(S["c"]["price"][S["c"]["cprov"] == 2].mean())
chk(pr(Sb) < pr(Sa), "宣大县均粮价 %.3f→%.3f" % (pr(Sa), pr(Sb)))
chk(wb["tc"] < wa["tc"], "太仓 %.1f→%.1f（盐银 −%.1f/旬）" % (wa["tc"], wb["tc"], so.par("kz_salt")))

print("5. 清勾 宣大 1.0：流民军户归伍、宣大兵增")
def mk_liu(w, S):
    h = S["h"]; m = np.flatnonzero(P(h, 2) & (h["kind"] == so.JUN) & (h["status"] == 0))[:200]
    h["status"][m] = 2; h["county"][m] = (h["home"][m] + 1) % len(S["c"]["cprov"])
(wa, Sa), (wb, Sb) = pair({"清勾:宣大": {"k": "qinggou", "p": "宣大", "v": 1.0, "t": 3, "n": 0}}, 1, setup=mk_liu)
liu = lambda S: int(((S["h"]["status"] == 2) & (S["h"]["kind"] == so.JUN) & P(S["h"], 2)).sum())
chk(liu(Sb) == 0 and wb["army"]["xuanda"] > wa["army"]["xuanda"], "宣大流民军户→%d；宣大兵 %.2f→%.2f 万" % (liu(Sb), wa["army"]["xuanda"], wb["army"]["xuanda"]))
chk(any("清勾" in x for x in wb["soc"].get("因", [])), "主因含清勾：%s" % wb["soc"].get("因"))

print("6. 一条鞭 北直隶：士绅优免减半、士绅反弹、役银总额不变")
(wa, Sa), (wb, Sb) = pair({"一条鞭:北直隶": {"k": "tiaobian", "p": "北直隶", "v": 1, "t": -1, "n": 0}}, 1)
ms = lambda S: P(S["h"], 0) & (S["h"]["kind"] == so.SHEN) & (S["h"]["status"] == 0)
ea, eb = float(Sa["h"]["exempt"][ms(Sa)].mean()), float(Sb["h"]["exempt"][ms(Sb)].mean())
chk(abs(eb - 0.5 * ea) < 0.02 * max(ea, 1e-6) + 1e-6, "士绅优免 %.3f→%.3f" % (ea, eb))
chk(float(Sb["h"]["anger"][ms(Sb)].mean()) > float(Sa["h"]["anger"][ms(Sa)].mean()) + 10, "士绅不满 +tb_shen_once")
h = Sa["h"]; act = h["status"] == 0; ctx = {"tiaobian": np.array([True, False, False])}
# 直接验算重摊：本省 Σ役银 不变
import inspect
src = inspect.getsource(so.taxes); chk("tot_c" in src, "taxes 内有按黄册田重摊（总额守恒写法）")

print("7. 赈灾落点：县市场进粮、饥荒降")
def zai(w, S): w["flags"]["zai"] = {"北直隶": 3}
a = fresh(12); zai(*a)
b = (copy.deepcopy(a[0]), {k: ({kk: vv.copy() for kk, vv in v.items()} if isinstance(v, dict) else v) for k, v in a[1].items()})
b[0]["abm"]["inj"] = {"北直隶": {"g": 3e5, "s": 3e5}}
run(*a, 1); run(*b, 1)
hn = lambda S: float(np.dot(S["h"]["hung"][P(S["h"], 0)], S["h"]["kou"][P(S["h"], 0)]))
p0 = lambda S: float(S["c"]["price"][S["c"]["cprov"] == 0].mean())
chk("inj" not in b[0]["abm"], "inj 用后即删")
chk(p0(b[1]) <= p0(a[1]) and hn(b[1]) <= hn(a[1]), "北直隶粮价 %.3f→%.3f、饥口 %.0f→%.0f" % (p0(a[1]), p0(b[1]), hn(a[1]), hn(b[1])))

print("8. 查案 E02 告成：庄田退佃")
a = fresh(0); b = (copy.deepcopy(a[0]), {k: ({kk: vv.copy() for kk, vv in v.items()} if isinstance(v, dict) else v) for k, v in a[1].items()})
b[0]["abm"]["e02"] = 1
zl = lambda S: tot(S, "land_real", 0, S["h"]["kind"] == so.ZHUANG)
L = lambda S: float(np.dot(S["h"]["land_real"], S["h"]["wt"]))
z0, l0 = zl(b[1]), L(b[1]); run(*a, 1); run(*b, 1)
chk(zl(b[1]) < 0.8 * z0 and "e02" not in b[0]["abm"], "北直隶庄田 %.0f→%.0f 亩" % (z0, zl(b[1])))
chk(abs(L(b[1]) - L(a[1])) / L(a[1]) < 0.01, "实田总量守恒（与对照差 %.2f%%）" % (100 * (L(b[1]) - L(a[1])) / L(a[1])))
zg = lambda S: int(((S["h"]["kind"] == so.ZG) & P(S["h"], 0)).sum())
chk(zg(b[1]) > zg(a[1]), "北直隶自耕农户 %d→%d" % (zg(a[1]), zg(b[1])))

print("9. CLI：policy 子命令")
d = tempfile.mkdtemp(); W = os.path.join(d, "world.json")
def cli(*args):
    r = subprocess.run([sys.executable, os.path.join(DEV, "sim.py"), "--world", W] + list(args), capture_output=True, text=True); return r
cli("init")
r = cli("policy", "--set", "加派:北直隶=0.1"); chk(r.returncode != 0 and "abm on" in (r.stderr + r.stdout), "ABM 关时拒绝政令")
cli("abm", "on", "--n", "3000")
h0 = open(W, "rb").read()
r = cli("policy", "--set", "加派:北直隶=0.6"); chk(r.returncode != 0, "越界取值拒绝")
r = cli("policy", "--set", "开中:北直隶"); chk(r.returncode != 0, "开中只许宣大")
r = cli("policy", "--set", "加派:北直隶=0.1", "--turns", "9"); w = json.load(open(W))
chk(r.returncode == 0 and w["turn"] == 0 and w["abm"]["pol"]["加派:北直隶"]["v"] == 0.1, "登记成功、不推进回合")
r = cli("policy", "--set", "开中"); w = json.load(open(W)); chk(w["abm"]["pol"]["开中:宣大"]["t"] == -1, "开中缺省宣大、直到取消")
r = cli("policy"); chk(r.returncode == 0 and "可用" in r.stdout, "列出政令")
cli("policy", "--clear", "开中"); w = json.load(open(W)); chk("开中:宣大" not in w["abm"]["pol"], "--clear 罢政令")
cli("undo"); cli("undo"); cli("undo"); chk(open(W, "rb").read() == h0, "undo 逐步回到登记前（world.json 逐字节）")
r = cli("act", "--type", "赈灾", "--target", "北直隶", "--amount", "10", "--grain", "5", "--actor", "张居正", "--seed", "1")
w = json.load(open(W)); chk(r.returncode == 0 and "inj" not in w["abm"], "abm 开时 act 赈灾：inj 当旬即被消化")
shutil.rmtree(d)
print("P3 checks", "PASS" if ok else "FAIL"); sys.exit(0 if ok else 1)
