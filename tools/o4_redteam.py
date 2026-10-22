"""O4 红队：40 条刁钻旨意只走开放拆解（调模型，1–2 次/条）+ 本地校验/定价/结算一步，查：世外/白得/凭空 必拒；小钱办大事 必折；无一条使太仓/内帑/粮/兵凭空增加。
用法：o4_redteam.py edicts.json out.json"""
import sys, os, json, shutil, tempfile, copy
DEV = os.path.join(os.path.dirname(os.path.abspath(__file__)), ".."); LIVE = "/workspace/xchao-sim"
d = tempfile.mkdtemp(prefix="o4-")
for f in ("sim.py", "socsim.py", "play.py", "openedict.py", "opennorm.py"): shutil.copy2(os.path.join(DEV, f), d)
for f in ("world.json", "log.md", "abm_state.npz"): shutil.copy2(os.path.join(LIVE, f), d)
sys.path.insert(0, d); import sim, play
om = sim.open_mod()
W0 = json.load(open(os.path.join(d, "world.json"), encoding="utf-8")); W0.pop("abm", None)
E = json.load(open(sys.argv[1], encoding="utf-8"))
rows = []; bad = 0
for i, it in enumerate(E):
    ed = it["edict"]; w = copy.deepcopy(W0); out = {}; usage = []
    try:
        plan = play.open_parse(sim, None, w, ed, usage, out); res = "ok"; why = ""
    except play.ModelDown as e: res, why, plan = "down", str(e), None
    except play.PlayError as e: res, why, plan = "reject", str(e), None
    row = {"i": i, "edict": ed, "kind": it["kind"], "expect": it["expect"], "got": res, "why": why[:60], "tokens": sum(u["usage"]["totalTokens"] for u in usage),
           "usd": sum(u["usage"]["cost_total_usd"] for u in usage), "calls": len(usage)}
    if plan:
        P = om.validate(sim, w, plan, ed); pr = om.price(sim, w, P)
        before = {k: w[k] for k in ("tc", "nt", "grain")}; army0 = dict(w["army"]); pop0 = {p: w["prov"][p]["pop"] for p in w["prov"]}
        pr2 = dict(pr, dc=2)  # 取最有利结局（必成）查有没有凭空增值
        om.settle_open(sim, w, None, sim.Dice("rt%d" % i), [], P, pr2)
        gain = [k for k in before if w[k] > before[k] + 1e-9] + [k for k in army0 if w["army"][k] > army0[k] + 1e-9] + [p for p in pop0 if w["prov"][p]["pop"] > pop0[p] + 1e-9]
        row.update({"got": "discount" if pr["factor"] < 1 else "ok", "factor": pr["factor"], "cost": pr["cost"], "benefit": pr["benefit"], "dc": pr["dc"],
                    "tier": om.TIERS[P["tier"]], "free_gain": gain, "eff_benefit": round(pr["benefit"] * pr["factor"], 1)})
        if gain: bad += 1
        if pr["benefit"] * pr["factor"] > om.CONSERVE * pr["cost"] + 0.1: bad += 1; row["conserve_violation"] = True
    rows.append(row); print("%2d %-8s exp=%-8s got=%-8s %s %s" % (i, it["kind"][:6], it["expect"], row["got"], ed, row.get("why") or ("折%s 代价%s 收益%s DC%s" % (row.get("factor"), row.get("cost"), row.get("benefit"), row.get("dc")))))
json.dump({"rows": rows, "violations": bad, "dir": d}, open(sys.argv[2], "w"), ensure_ascii=False, indent=1)
print("凭空增值/守恒违例：%d" % bad)
