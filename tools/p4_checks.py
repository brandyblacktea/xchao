#!/usr/bin/env python3
"""P4 定向检查：平衡开关（叛乱生灭/势极后果、查案经费、待圣裁了结、丰年不复利、税入敏感）、ABM 平衡（超租、加派民怨、危机折减、赈粮直放）、play 政令（离线）。"""
import sys, os, json, copy, subprocess, tempfile, shutil, io, contextlib
DEV = os.path.dirname(os.path.dirname(os.path.abspath(__file__))); sys.path.insert(0, DEV)
import numpy as np, sim, socsim as so
ok = True
def chk(c, msg):
    global ok; ok &= bool(c); print(("  ✓ " if c else "  ✗ ") + msg)
def LEG():
    w = sim.INIT(); w.pop("bal", None); return w   # 旧规则世界（P4 起 INIT 默认带平衡规则）
def tick(w, n=1, ev=False):
    for _ in range(n):
        d = sim.Dice("%s|%d|p4" % (w["seed"], w["turn"])); notes = []
        sim.settle(w, d, notes)
        if ev: sim.random_event(w, d, notes); sim.forced_events(w, d, notes)
        w["turn"] += 1; w["date"], _ = sim.date_of(w["turn"]); sim.recompute_minxin(w)
    return notes

print("1. 平衡开关：叛乱生灭与势极后果")
w = sim.INIT(); w["bal"] = 1; e = sim.new_ev(w, t="浙江民变", who="兵部", k="rebel", s=30, due=0, p=0)
for i in range(12): tick(w)
chk(sim.find_ev(w, e["id"]) is None, "浙江民心≥40：民变渐衰散去（%d 旬内）" % 12)
w = sim.INIT(); w["bal"] = 1; w["prov"]["浙江"]["min"] = 20; e = sim.new_ev(w, t="浙江民变", who="兵部", k="rebel", s=95, due=0, p=0)
tax0, pop0, tc_ctl = w["prov"]["浙江"]["tax"], w["prov"]["浙江"]["pop"], None
wc = copy.deepcopy(w); wc["active"] = [x for x in wc["active"] if x["id"] != e["id"]]
tick(w, 6); tick(wc, 6)
chk(w["prov"]["浙江"]["tax"] < tax0 and w["prov"]["浙江"]["pop"] < wc["prov"]["浙江"]["pop"], "势满 100：浙江税额 %.1f→%.1f、人口 %.1f（对照 %.1f）" % (tax0, w["prov"]["浙江"]["tax"], w["prov"]["浙江"]["pop"], wc["prov"]["浙江"]["pop"]))
chk(w["tc"] < wc["tc"] - 10, "剿抚费：太仓 %.1f（对照 %.1f）" % (w["tc"], wc["tc"]))
w0 = LEG(); e0 = sim.new_ev(w0, t="浙江民变", who="兵部", k="rebel", s=95, due=0, p=0); tick(w0, 6)
chk(w0["prov"]["浙江"]["tax"] == tax0 and sim.find_ev(w0, e0["id"])["s"] == 100, "关闭时照旧（势满无后果）")

print("2. 待圣裁久悬了结、丰年不复利、税入对民心敏感")
w = sim.INIT(); w["bal"] = 1; tick(w, 9)
chk(sim.find_ev(w, "E03") is None, "E03 逾期两月后了结（平衡开）")
w = LEG(); tick(w, 9); chk(sim.find_ev(w, "E03") is not None, "E03 关闭时照旧悬着")
class D:  # 固定掷出「丰」
    log = []
    def d(self, n, why): return next(lo for c, nm, lo, hi in sim.ev_table(w, 1) if c == "丰")
for bal, want in ((1, "两旬税额"), (0, "太仓 5%")):
    w = sim.INIT() if bal else LEG(); w["tc"] = 5000.0
    sim.random_event(w, D(), [])
    add = w["tc"] - 5000.0
    chk(abs(add - (sum(p["tax"] for p in w["prov"].values()) / 18.0 if bal else 250.0)) < 0.2, "丰年加 %.1f 万两（%s）" % (add, want))
w1 = sim.INIT(); w2 = LEG()
for x in (w1, w2):
    for p in x["prov"].values(): p["min"] = 20
tick(w1); tick(w2)
chk(w1["tc"] < w2["tc"], "民心 20 时税入：平衡开 %.1f < 关 %.1f" % (w1["tc"], w2["tc"]))

print("3. 查案经费与党争（CLI，临时目录）")
d = tempfile.mkdtemp(); W = os.path.join(d, "world.json")
cli = lambda *a: subprocess.run([sys.executable, os.path.join(DEV, "sim.py"), "--world", W] + list(a), capture_output=True, text=True)
cli("init", "--legacy"); r0 = json.loads(cli("act", "--type", "查案", "--target", "E01", "--actor", "温若兰", "--seed", "3").stdout)
cli("init", "--force", "--legacy"); cli("balance", "on"); r1 = json.loads(cli("act", "--type", "查案", "--target", "E01", "--actor", "温若兰", "--seed", "3").stdout)
w = json.load(open(W)); chk(any("办案经费" in x for x in r1["注"]), "平衡开：查案耗办案经费（注：%s）" % [x for x in r1["注"] if "经费" in x])
r = cli("status"); chk("平衡规则：开" in r.stdout, "status 显示平衡规则")
cli("undo"); cli("undo"); w = json.load(open(W)); chk(not w.get("bal") and w["turn"] == 0, "undo 两步回到开关前")
r = cli("balance", "--help"); chk(r.returncode == 0, "balance 子命令可用")
shutil.rmtree(d)

print("4. ABM：开局超租、加派民怨、危机折减、赈粮直放")
w = sim.INIT(); S = so.init(w); h = S["h"]; t = h["landlord"] >= 0
tl = np.bincount(h["landlord"][t], weights=h["till"][t], minlength=len(h["kou"])) + np.where(t, 0, h["till"])
rent = np.isin(h["kind"], (so.DIZHU, so.SHEN, so.ZHUANG)); over = float(np.maximum(tl - h["land_real"], 0)[rent].sum()); tot = float(h["land_real"][rent].sum())
chk(over < 0.03 * tot, "开局超租 %.0f 亩（出租田 %.0f 的 %.1f%%）" % (over, tot, 100 * over / tot))
def pair(pol, n):
    a = sim.INIT(); A = so.init(a); b = copy.deepcopy(a); B = {k: ({kk: vv.copy() for kk, vv in v.items()} if isinstance(v, dict) else v) for k, v in A.items()}
    b["abm"]["pol"] = pol
    sim._ABM["S"] = A; tick(a, n); sim._ABM["S"] = B; tick(b, n); return (a, A), (b, B)
(wa, Sa), (wb, Sb) = pair({"加派:北直隶": {"k": "levy", "p": "北直隶", "v": 0.3, "t": -1, "n": 0}}, 18)
an = lambda S: float(S["h"]["anger"][(S["h"]["prov"] == 0) & (S["h"]["status"] == 0)].mean())
chk(an(Sb) > an(Sa) + 4 and wb["prov"]["北直隶"]["min"] < wa["prov"]["北直隶"]["min"], "加派三成半年：北直隶不满 %.1f→%.1f、民心 %d→%d" % (an(Sa), an(Sb), wa["prov"]["北直隶"]["min"], wb["prov"]["北直隶"]["min"]))
st = {"famine": np.array([0.4, 0, 0]), "luan": np.array([0.0, 0, 0]), "pop": np.array([450.0, 520, 120])}
cr = np.clip(1 - so.par("crisis_famine") * st["famine"] - so.par("crisis_luan") * st["luan"] / st["pop"], so.par("crisis_floor"), 1)
chk(abs(cr[0] - 0.8) < 1e-9 and "crisis" in open(os.path.join(DEV, "socsim.py"), encoding="utf-8").read(), "危机折减：饥民 40%% → 系数 ×%.2f" % cr[0])
w = sim.INIT(); S = so.init(w); h = S["h"]; m = np.flatnonzero(h["prov"] == 0)[:500]; h["hung"][m] = 0.5
g0 = float(np.dot(h["grain"][m], h["wt"][m])); ctx = {}; w["abm"]["inj"] = {"北直隶": {"g": 1e5, "s": 0}}
so.relief_inject(S, w, ctx); g1 = float(np.dot(S["h"]["grain"][m], S["h"]["wt"][m]))
chk(g1 - g0 > 0.5 * 1e5 * so.par("relief_direct"), "赈粮直放饥户 %.0f 石（总赈 10 万石，直放比 %.1f）" % (g1 - g0, so.par("relief_direct")))

print("4b. 新局默认平衡规则、北虏≥70 不漂移")
chk(sim.INIT().get("bal") == 1, "INIT 默认 bal=1")
for bal in (1, 0):
    w = sim.INIT() if bal else LEG(); w["beilu"] = 75; w["turn"] = 1; tick(w)
    chk(w["beilu"] == (75 if bal else 76), "北虏 75 结算一旬后 %d（%s）" % (w["beilu"], "平衡开：不漂" if bal else "旧规则：+1"))
w = sim.INIT(); w["beilu"] = 60; w["turn"] = 1; tick(w); chk(w["beilu"] == 61, "北虏 <70 照常漂移")
d2 = tempfile.mkdtemp(); W2 = os.path.join(d2, "world.json")
r = subprocess.run([sys.executable, os.path.join(DEV, "sim.py"), "--world", W2, "init"], capture_output=True, text=True); chk(json.load(open(W2)).get("bal") == 1, "init 新局带平衡规则")
subprocess.run([sys.executable, os.path.join(DEV, "sim.py"), "--world", W2, "init", "--force", "--legacy"], capture_output=True); chk("bal" not in json.load(open(W2)), "init --legacy 旧规则新局")
shutil.rmtree(d2)

print("5. play 政令（离线，模型打桩）")
import play
d = tempfile.mkdtemp(); W = os.path.join(d, "world.json"); cli("init"); cli("abm", "on", "--n", "3000")
st_ = sim.Store(W)
def play_run(edict, reply):
    play.call_model = lambda *a, **k: reply
    class A: pass
    a = A(); a.edict = edict; a.json = True
    buf = io.StringIO()
    with contextlib.redirect_stdout(buf):
        try: play.run(sim, st_, a)
        except SystemExit as e: code = e.code
    return code, buf.getvalue()
code, out = play_run("北直隶每两加派一钱", '{"cmd":"policy","args":{"set":"加派:北直隶=0.1","turns":"9"}}')
w = json.load(open(W)); chk(code == 0 and w["abm"]["pol"]["加派:北直隶"]["t"] == 9 and w["turn"] == 0, "play 登记加派：不推进回合")
code, _ = play_run("朕意已决", '{"cmd":"policy","args":{"set":"清丈:浙江=1"}}'); chk(code == 3, "原话无相应字眼 → 拒绝")
code, _ = play_run("开海通商", '{"cmd":"policy","args":{"set":"开海:浙江=1"}}'); chk(code == 3, "未登记政令 → 拒绝")
shutil.rmtree(d)
print("P4 checks", "PASS" if ok else "FAIL"); sys.exit(0 if ok else 1)
