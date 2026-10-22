"""Z2 十年长跑（360 旬，无旨意、事件照常）：ABM 关/开 × 种子 1–3 × 三景：A 空账本、B 注资置产招租、C 清单入账（亩租未定）。
查：总会银库+储备的变化 = 流水合计（逐旬）；内帑变化 = −注资 + 分红（只此两路）；A/C 无凭空银；年结三分比例。"""
import os, sys, json, importlib.util, time
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from z_common import *
def load_sim(d):
    spec = importlib.util.spec_from_file_location("simz2_%s" % os.path.basename(d), os.path.join(d, "sim.py")); m = importlib.util.module_from_spec(spec)
    sys.modules[spec.name] = m; sys.path.insert(0, d); spec.loader.exec_module(m); return m
def scenario(kind, abm, seed):
    d = mk("z2-", abm=abm); cli(d, "zh", "on", "--by", "长跑")
    if kind == "B":
        cli(d, "zh", "inject", "100", "--by", "长跑"); cli(d, "zh", "bid", "通州货栈", "--need", "40", "--open", "--by", "长跑")
        cli(d, "zh", "bid", "崇文门铺面", "--need", "30", "--prov", "北直隶", "--kind", "铺面", "--by", "长跑")
        cli(d, "zh", "bid", "杭州码头地", "--need", "20", "--prov", "浙江", "--kind", "码头地", "--open", "--by", "长跑")
    if kind == "C":
        L = os.path.join(d, "清单.json"); json.dump([{"name": "京南皇庄%d" % i, "prov": "北直隶", "mu": 1.2, "val": 1000, "abm": 1} for i in range(3)], open(L, "w", encoding="utf-8"), ensure_ascii=False)
        cli(d, "zh", "load", L, "--by", "长跑")
    sim = load_sim(d); w = W(d); z = w["zh"]
    if abm: sim._ABM["S"] = sim.abm_mod().load(os.path.join(d, "abm_state.npz"), w)
    nt0, m0 = w["nt"], z["cash"] + z["reserve"]; all0 = dict(z["acc"]["all"]); bad = []; leased = False; maxcash = z["cash"]; years = []
    for t in range(360):
        if kind == "B" and not leased and z["assets"]:  # 第一处告成即招租（底租在上限内）
            s0 = z["assets"][0]; z["leases"].append({"id": "L90", "asset": s0["id"], "who": "晋商", "base": round(s0["val"] * z["rule"]["lease_cap"], 1), "share": 0.2, "left": 72, "good": 1}); leased = True
        pre = (z["cash"] + z["reserve"], dict(z["acc"]["all"]), w["nt"])
        dice = sim.Dice("z2|%s|%d|%d" % (kind, seed, t)); notes = []
        sim.settle(w, dice, notes); sim.random_event(w, dice, notes); sim.forced_events(w, dice, notes)
        w["turn"] += 1; w["date"], _ = sim.date_of(w["turn"]); sim.recompute_minxin(w)
        z = w["zh"]; dm = (z["cash"] + z["reserve"]) - pre[0]; dl = sum(z["acc"]["all"].values()) - sum(pre[1].values())
        if abs(dm - dl) > 0.11: bad.append("t%d 银库变化%.2f≠流水%.2f" % (t, dm, dl))
        dn = w["nt"] - pre[2]; dd = -(z["acc"]["all"].get("div", 0) - pre[1].get("div", 0))
        if abs(dn - dd) > 0.05: bad.append("t%d 内帑变化%.2f≠分红%.2f" % (t, dn, dd))
        maxcash = max(maxcash, z["cash"])
        for n in notes:
            if n.startswith("总会年结"): years.append(n)
    A = z["acc"]["all"]
    return {"景": kind, "ABM": "开" if abm else "关", "种子": seed, "违例": bad[:3], "内帑": "%.1f→%.1f" % (nt0, w["nt"]), "注资": A.get("xfer_in", 0),
            "租入": A.get("rent", 0), "管理费": -A.get("cost", 0), "置产": -A.get("capex", 0), "分红": -A.get("div", 0), "转储备": z.get("to_res", 0),
            "银库": z["cash"], "储备": z["reserve"], "资产": len(z["assets"]), "最高银库": maxcash, "年结": years[:2] + (["…共%d次" % len(years)] if len(years) > 2 else []),
            "弊案": sum(1 for e in w["active"] if str(e.get("t", "")).startswith("总会暗标弊案")), "pass": not bad}
t0 = time.time(); rows = []
for abm in (False, True):
    for seed in (1, 2, 3):
        for kind in "ABC":
            r = scenario(kind, abm, seed); rows.append(r)
            print(json.dumps(r, ensure_ascii=False))
for r in rows:
    chk(r["pass"], "%s景 ABM%s 种子%d：银库/内帑逐旬守恒 %s" % (r["景"], r["ABM"], r["种子"], r["违例"] or ""))
    if r["景"] in "AC": chk(r["租入"] == 0 and r["最高银库"] == 0 and r["分红"] == 0, "%s景 ABM%s 种子%d：无凭空银（租入0、银库始终0、无分红）" % (r["景"], r["ABM"], r["种子"]))
    if r["景"] == "B":
        surplus_ok = r["分红"] > 0 and abs(r["转储备"] - r["分红"] / 2) <= 0.1 * 10
        chk(surplus_ok, "B景 ABM%s 种子%d：每年分红入内帑、储备≈分红/2（4:2）：分红%.1f 转储备%.1f" % (r["ABM"], r["种子"], r["分红"], r["转储备"]))
        chk(r["租入"] <= (40 + 30 + 20) * (0.08 * 1.2 + 0.15) * 10, "B景 ABM%s 种子%d：十年租入%.1f ≤ 估值×(收益率+底租上限)×10年" % (r["ABM"], r["种子"], r["租入"]))
json.dump(rows, open("/tmp/z2_longrun.json", "w"), ensure_ascii=False, indent=1)
print("用时 %.0f 秒；Z2 长跑：%s" % (time.time() - t0, "通过" if OK[0] else "失败"))
