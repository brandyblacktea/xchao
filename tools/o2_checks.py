"""O2 检查：开放旨意结算（CLI，正式存档拷贝，ABM 开）、每旬推进、告成/期满、廷议→准行、undo、确定性、开关。"""
import sys, os, json, shutil, subprocess, tempfile, hashlib
DEV = os.path.join(os.path.dirname(os.path.abspath(__file__)), "..")
sys.path.insert(0, DEV); sys.path.insert(0, os.path.join(DEV, "tools"))
import o1_checks_data as X
ok = True
def chk(c, m):
    global ok; ok &= bool(c); print(("✓ " if c else "✗ ") + m)
def mk():
    d = tempfile.mkdtemp(prefix="o2-")
    for f in ("world.json", "log.md", "abm_state.npz"): shutil.copy2(os.path.join(X.LIVE, f), d)
    for f in ("sim.py", "socsim.py", "play.py", "openedict.py", "opennorm.py"): shutil.copy2(os.path.join(DEV, f), d)
    return d
def cli(d, *a):
    p = subprocess.run([sys.executable, "sim.py"] + list(a), cwd=d, capture_output=True, text=True); return p.returncode, p.stdout, p.stderr
def W(d): return json.load(open(os.path.join(d, "world.json"), encoding="utf-8"))
def H(d): return hashlib.sha256(open(os.path.join(d, "world.json"), "rb").read()).hexdigest()
d = mk(); w0 = W(d)
rc, out, err = cli(d, "open", "--plan", json.dumps(X.EX["开海"], ensure_ascii=False), "--note", "开海禁，许浙闽通商")
chk(rc == 0, "开海 结算 rc=0 %s" % err[-200:]); r = json.loads(out); w1 = W(d)
chk(w1["turn"] == w0["turn"] + 1, "推进一旬"); chk(r["主项"] and all(any(e["id"] == i for e in w1["active"]) for i in r["主项"]), "立项/颁令：%s" % r["主项"])
chk(w1["tc"] < w0["tc"] - 25, "首付 30 万两实付（太仓 %.1f→%.1f）" % (w0["tc"], w1["tc"]))
print("  ", r["判定"]["结果"], r["开放"], [n for n in r["注"]][:4])
rc, st, _ = cli(d, "status"); chk("开放：" in st, "status 显示开放事项：" + [l for l in st.splitlines() if l.startswith("开放")][0])
# 确定性：另一拷贝同旨同回合 → 完全相同
d2 = mk(); cli(d2, "open", "--plan", json.dumps(X.EX["开海"], ensure_ascii=False), "--note", "开海禁，许浙闽通商"); chk(H(d) == H(d2), "同旨同回合 → world 逐字节相同")
# undo
rc, out, _ = cli(d, "undo"); chk(W(d) == w0, "undo 回到原样（world）")
chk(hashlib.sha256(open(os.path.join(d, "abm_state.npz"), "rb").read()).digest() == hashlib.sha256(open(os.path.join(X.LIVE, "abm_state.npz"), "rb").read()).digest(), "undo 回到原样（abm_state.npz）")
# 迁都：廷议 → 准行
rc, out, err = cli(d, "open", "--plan", json.dumps(X.EX["迁都"], ensure_ascii=False), "--note", "迁都南京"); r = json.loads(out); w = W(d)
tid = r["主项"][0]; e = next(x for x in w["active"] if x["id"] == tid)
chk(e["k"] == "decide" and e["src"] == "open" and w["tc"] >= w0["tc"] - 5, "迁都 先开廷议 %s（不花钱，tdc=%+d）" % (tid, e["tdc"]))
chk(any(tid in p for p in r["待圣裁"]), "廷议列入待圣裁")
rc, out, err = cli(d, "open", "--confirm", tid, "--note", "准迁都"); r2 = json.loads(out); w = W(d)
chk(rc == 0 and not any(x["id"] == tid for x in w["active"]), "准行：廷议销去")
chk("廷议" in r2["判定"]["DC构成"] and r2["判定"]["DC"] <= 20, "准行 DC 含廷议增减：%s=%d" % (r2["判定"]["DC构成"], r2["判定"]["DC"]))
print("  ", r2["判定"]["结果"], r2["主项"], r2["注"][:3])
rc, out, _ = cli(d, "open", "--confirm", tid); chk(rc == 3, "重复准行 → 拒")
# 开关
rc, out, _ = cli(d, "open", "off"); rc2, out2, _ = cli(d, "open", "--plan", json.dumps(X.EX["选秀"], ensure_ascii=False), "--note", "选秀")
chk(rc2 == 3 and "已关" in out2, "open off 后开放旨意拒办")
cli(d, "open", "on"); w = W(d); chk("open_off" not in w, "open on 恢复")
d3 = mk(); h = H(d3); rc, out, _ = cli(d3, "open", "on"); chk(H(d3) == h and "默认" in out, "默认已开时 open on 只记一行日志、不改存档")
chk(open(os.path.join(d3, "log.md"), encoding="utf-8").read().endswith("开放旨意开启（默认开，存档未改）\n"), "日志只多一行")
# 长跑：四例连办后 10 年（无旨意，事件开），不崩、告成/期满照常
import importlib.util
spec = importlib.util.spec_from_file_location("simx", os.path.join(d2, "sim.py")); sim = importlib.util.module_from_spec(spec); sys.path.insert(0, d2); sys.modules["simx"] = sim; spec.loader.exec_module(sim)
w = json.load(open(os.path.join(d2, "world.json"), encoding="utf-8")); w.pop("abm", None)  # 账本长跑（开放政令只动账本）
om = sim.open_mod()
for n in ("选秀", "修宫殿"):
    P = om.validate(sim, w, X.EX[n], n); om.cards(w, P); pr = om.price(sim, w, P); dice = sim.Dice("x%s" % n); notes = []
    om.settle_open(sim, w, None, dice, notes, P, pr)
seen = set(); tc0 = w["tc"]
for t in range(360):
    dice = sim.Dice("lr|%d" % t); notes = []
    sim.settle(w, dice, notes); sim.random_event(w, dice, notes); sim.forced_events(w, dice, notes)
    w["turn"] += 1; w["date"], _ = sim.date_of(w["turn"]); sim.recompute_minxin(w)
    for n in notes:
        if "告成" in n or "期满" in n or "停罢" in n or "搁置" in n: seen.add(n)
left = [e for e in w["active"] if e.get("src") == "open"]
chk(not left, "十年后开放事项全部了结：%s" % sorted(seen))
chk(all(isinstance(v, (int, float)) for v in (w["tc"], w["minxin"])), "十年账本无异常（太仓 %.0f→%.0f，民心 %d）" % (tc0, w["tc"], w["minxin"]))
# 政令：维持费、每旬效果、期满自销；太仓不支即停
w = json.load(open(os.path.join(X.LIVE, "world.json"), encoding="utf-8")); w.pop("abm", None)
P = om.validate(sim, w, X.EX["开海"], "开海"); pr = om.price(sim, w, P); pr["dc"] = 2
om.settle_open(sim, w, None, sim.Dice("ok3"), [], P, pr)
dec = next(e for e in w["active"] if e.get("k") == "decree"); tax0 = w["prov"]["浙江"]["tax"]; wk0 = w["wokou"]; tc0 = w["tc"]; ended = []
for t in range(40):
    notes = []; sim.settle(w, sim.Dice("d|%d" % t), notes); w["turn"] += 1; ended += [n for n in notes if "开海通商" in n]
chk(not any(e.get("k") == "decree" for e in w["active"]) and any("期满" in n for n in ended), "开海通商 36 旬期满自销：%s" % ended)
chk(w["prov"]["浙江"]["tax"] > tax0, "浙江税额 %.1f→%.1f（政令每旬摊入，总量约 +6%%）" % (tax0, w["prov"]["浙江"]["tax"]))
w2 = json.load(open(os.path.join(X.LIVE, "world.json"), encoding="utf-8")); w2.pop("abm", None)
P = om.validate(sim, w2, X.EX["开海"], "开海"); pr = om.price(sim, w2, P); pr["dc"] = 2; om.settle_open(sim, w2, None, sim.Dice("ok3"), [], P, pr)
w2["tc"] = 0.3; notes = []; w2["army"] = {k: 0 for k in w2["army"]}
for k in w2["prov"]: w2["prov"][k]["tax"] = 0
sim.settle(w2, sim.Dice("z"), notes); chk(any("停罢" in n for n in notes), "太仓不支维持费 → 政令停罢")
print("O2 检查：%s" % ("通过" if ok else "失败")); sys.exit(0 if ok else 1)
