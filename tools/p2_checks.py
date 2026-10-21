#!/usr/bin/env python3
"""P2 定向检查（进程内，不写文件）：v1 存档补齐、守恒、民变↔账本、平定→散众、开中开关、灾年一年内兼并/民变可见。"""
import sys, os, json, copy, importlib.util, tempfile
DEV = os.path.dirname(os.path.dirname(os.path.abspath(__file__))); sys.path.insert(0, DEV)
import numpy as np, sim, socsim
ok = True
def chk(c, msg):
    global ok; ok &= bool(c); print(("  ✓ " if c else "  ✗ ") + msg)
def run(w, S, n, events=False):
    for _ in range(n):
        d = sim.Dice("%s|%d|chk" % (w["seed"], w["turn"])); notes = []
        sim.settle(w, d, notes)
        if events: sim.random_event(w, d, notes); sim.forced_events(w, d, notes)
        w["turn"] += 1; w["date"], _ = sim.date_of(w["turn"]); sim.recompute_minxin(w)
        yield notes

print("1. v1 存档补齐")
if os.path.exists("/tmp/socsim_v1.py"):
    spec = importlib.util.spec_from_file_location("socsim_v1", "/tmp/socsim_v1.py"); v1 = importlib.util.module_from_spec(spec); spec.loader.exec_module(v1)
    w = sim.INIT(); S1 = v1.init(w); p = tempfile.mktemp(suffix=".npz"); v1.save(S1, p)
    S = socsim.load(p, w); os.remove(p)
    chk(all(k in S["c"] for k in ("mstock", "inbound", "msilver")) and "tun_stock" in S["g"] and int(S["g"]["version"]) == socsim.VERSION, "v1 npz 读入后补齐 P2 状态")
    sim._ABM["S"] = S; list(run(w, S, 3)); chk(w["soc"]["t"] == 2, "补齐后可连跑")

print("2. 守恒/无 NaN（一年，无事件）")
w = sim.INIT(); S = socsim.init(w); sim._ABM["S"] = S
land0 = float(np.dot(S["h"]["land_real"], S["h"]["wt"]))
list(run(w, S, 36))
h = S["h"]; land1 = float(np.dot(h["land_real"], h["wt"]))
fin = all(np.isfinite(v).all() for g in ("h", "c") for v in S[g].values() if v.dtype.kind == "f")
neg = min(float(h[k].min()) for k in ("grain", "silver", "debt", "land_real", "land_reg", "till"))
chk(fin and neg >= -1e-3, "全部浮点列有限、存量非负（min=%.4f）" % neg)
chk(abs(land1 - land0) / land0 < 0.01, "实田总量守恒（%.0f→%.0f 亩，逃户田归里内承接户）" % (land0, land1))
def over_rent(S):
    h = S["h"]; t = h["landlord"] >= 0
    tl = np.bincount(h["landlord"][t], weights=h["till"][t], minlength=len(h["kou"])) + np.where(t, 0, h["till"])
    rent = np.isin(h["kind"], (socsim.DIZHU, socsim.SHEN, socsim.ZHUANG))
    return float(np.maximum(tl - h["land_real"], 0)[rent].sum())
w0 = sim.INIT(); S0 = socsim.init(w0)
chk(over_rent(S) <= over_rent(S0) + 50.0, "田主超租总量不增（开局分佃遗留 %.0f 亩 → 一年后 %.0f 亩；P2 落籍不造田）" % (over_rent(S0), over_rent(S)))

print("3. 民变 → 账本立案；平定 → 散众")
w = sim.INIT(); S = socsim.init(w); sim._ABM["S"] = S
h = S["h"]; m = (h["county"] == 0); rp = socsim.PARAM["rev_p"]; socsim.PARAM["rev_p"] = (1.0,) + rp[1:]   # 本项只验链路，起事概率置 1
h["anger"][m] = 90; h["status"][m & (h["kind"] == socsim.DIAN)] = socsim.ST_LIU
notes = next(run(w, S, 1))
ev = sim.find_ev(w, "北直隶民变", ("rebel",))
chk(ev is not None and ev.get("src") == "ABM", "ABM 起事立案：%s" % [n for n in notes if "民变" in n or "起事" in n])
nl = int((h["status"] == socsim.ST_LUAN).sum()); chk(nl > 0, "从乱户 %d" % nl); socsim.PARAM["rev_p"] = rp
mx = w["prov"]["其余诸省"]["min"]; next(run(w, S, 1)); chk(w["prov"]["其余诸省"]["min"] <= mx, "ABM 民变每旬只扣其余诸省民心（%d→%d）" % (mx, w["prov"]["其余诸省"]["min"]))
e = sim.find_ev(w, "北直隶民变", ("rebel",))
if e: w["active"].remove(e)   # 模拟出兵平定（若已因从乱散尽自行了结则跳过）
next(run(w, S, 1)); chk(int((S["h"]["status"] == socsim.ST_LUAN).sum()) == 0, "账本平定后从乱户散归（剩 %d）" % int((S["h"]["status"] == socsim.ST_LUAN).sum()))

print("4. 开中开关（一年）")
res = {}
for kz in (False, True):
    w = sim.INIT(); w["army"]["xuanda"] = 20; S = socsim.init(w); sim._ABM["S"] = S; w["abm"]["kaizhong"] = kz
    list(run(w, S, 36)); res[kz] = (w["soc"]["价"][2], float(S["c"]["mstock"][S["c"]["cprov"] == 2].sum()))
chk(res[True][0] <= res[False][0], "开中：宣大粮价指数 %.2f→%.2f（宣大兵 20 万，军需大）" % (res[False][0], res[True][0]))

print("5. 灾年节奏（北直隶夏秋两季减产六成；灾起于元年五月，看到二年六月，约 13 个月）")
w = sim.INIT(); S = socsim.init(w); sim._ABM["S"] = S
j0 = w["soc"]["兼"][0]; seen = 0; mx = {"饥": 0, "流": 0}
for t in range(54):
    if 12 <= t <= 14 or 24 <= t <= 26:
        w["flags"].setdefault("zai", {})["北直隶"] = 3; S["c"]["disaster"][S["c"]["cprov"] == 0] = 0.6   # 夏秋两季减产六成
    notes = next(run(w, S, 1))
    seen += any("北直隶" in n and ("起事" in n or "蔓延" in n) for n in notes)
    for k in mx: mx[k] = max(mx[k], w["soc"][k][0])
s = w["soc"]; print("    灾后 北直隶：兼并 %s→%s%%  流民峰值 %s%%  饥民峰值 %s%%  从乱 %s 万口  民心 %d  因 %s" % (j0, s["兼"][0], mx["流"], mx["饥"], s["乱"][0], w["prov"]["北直隶"]["min"], s.get("因")))
chk(s["兼"][0] > j0 or mx["流"] >= 2, "灾后一年内兼并/流民可见")
chk(seen > 0 or s["乱"][0] > 0, "灾后一年内民变可见")
print("P2 检查：" + ("通过" if ok else "有失败")); sys.exit(0 if ok else 1)
