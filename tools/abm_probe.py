#!/usr/bin/env python3
"""诊断：无事件逐季打印三省实数存量（万石）：户粮、商粮、镇仓；粮价；饥民%；不满。"""
import sys, os; sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
import numpy as np, sim, socsim
w = sim.INIT(); S = socsim.init(w); sim._ABM["S"] = S
yrs = int(sys.argv[1]) if len(sys.argv) > 1 else 3
for t in range(yrs * 36):
    d = sim.Dice("%s|%d|probe" % (w["seed"], w["turn"])); notes = []
    sim.settle(w, d, notes); w["turn"] += 1; w["date"], _ = sim.date_of(w["turn"])
    if w["turn"] % 6 == 0:
        h = S["h"]; c = S["c"]; wt = h["wt"].astype(float)
        hg = np.bincount(h["prov"], weights=h["grain"] * wt, minlength=3) / 1e4
        cw = np.array([wt[h["prov"] == i][0] for i in range(3)])
        ms = np.bincount(c["cprov"], weights=c["mstock"], minlength=3) * cw / 1e4
        sv = np.bincount(h["prov"], weights=h["silver"] * wt, minlength=3) / 1e4
        dbt = np.bincount(h["prov"], weights=h["debt"] * wt, minlength=3) / 1e4
        s = w["soc"]
        print(w["turn"], w["date"], "户粮", hg.round(0), "商粮", ms.round(0), "户银", sv.round(0), "债", dbt.round(1), "价", s["价"], "饥", s["饥"], "怨", s["怨"], "流", s["流"], "乱", s["乱"])
