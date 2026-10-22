"""O4 平衡：四例各自颁行后 10 年账本长跑（ABM 摘除、事件开），对照不颁旨基线，种子 1-3：太仓/民心/倭寇/北虏。"""
import sys, os, json, importlib.util
DEV = os.path.join(os.path.dirname(os.path.abspath(__file__)), ".."); sys.path.insert(0, DEV); sys.path.insert(0, os.path.join(DEV, "tools"))
import o1_checks_data as X
spec = importlib.util.spec_from_file_location("simx", os.path.join(DEV, "sim.py")); sim = importlib.util.module_from_spec(spec); sys.modules["simx"] = sim; spec.loader.exec_module(sim)
om = sim.open_mod()
def run(name, seed):
    w = json.load(open(os.path.join(X.LIVE, "world.json"), encoding="utf-8")); w.pop("abm", None); ok = "-"
    if name:
        P = om.validate(sim, w, X.EX[name], name); om.cards(w, P); pr = om.price(sim, w, P)
        if name == "迁都": pr["dc"] = 12  # 直接视作准行后开工（不经廷议）
        r = om.settle_open(sim, w, None, sim.Dice("b|%s|%d" % (name, seed)), [], P, pr); ok = str(r.get("结果", r)) if isinstance(r, dict) else "ok"
    for t in range(360):
        d = sim.Dice("lr|%d|%d" % (seed, t)); n = []
        sim.settle(w, d, n); sim.random_event(w, d, n); sim.forced_events(w, d, n)
        w["turn"] += 1; w["date"], _ = sim.date_of(w["turn"]); sim.recompute_minxin(w)
    return w["tc"], w["minxin"], w["wokou"], w["beilu"], sum(1 for e in w["active"] if e.get("src") == "open")
print("%-6s %4s %8s %5s %5s %5s %4s" % ("例", "种子", "太仓", "民心", "倭寇", "北虏", "余项"))
for s in (1, 2, 3):
    b = run(None, s); print("%-6s %4d %8.0f %5d %5d %5d %4d" % ("基线", s) + b[:0] + ("",) * 0 if False else "%-6s %4d %8.0f %5d %5d %5d %4d" % (("基线", s) + b))
    for n in X.EX:
        r = run(n, s); print("%-6s %4d %8.0f %5d %5d %5d %4d   Δ太仓%+.0f Δ民心%+d" % ((n, s) + r + (r[0] - b[0], r[1] - b[1])))
