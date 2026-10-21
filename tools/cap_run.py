"""北虏漂移上限效果：纯账本、平衡开、随机事件开、无诏令，10 年（360 旬）。用法：cap_run.py <sim目录> <world.json> [seeds]"""
import sys, json, importlib.util
d, wf = sys.argv[1], sys.argv[2]; seeds = [int(x) for x in (sys.argv[3] if len(sys.argv) > 3 else "1,2,3,4,5").split(",")]
spec = importlib.util.spec_from_file_location("simx", d + "/sim.py"); sim = importlib.util.module_from_spec(spec); spec.loader.exec_module(sim)
for sd in seeds:
    w = json.load(open(wf, encoding="utf-8")); w["bal"] = 1; w["seed"] = "%s-%d" % (w.get("seed", "s"), sd)
    raids = 0; hi = 0; bsum = 0; mut = 0; row = []
    for t in range(360):
        d_ = sim.Dice("%s|%d|cap" % (w["seed"], w["turn"])); notes = []
        sim.settle(w, d_, notes); sim.random_event(w, d_, notes); out = sim.forced_events(w, d_, notes) or []
        raids += sum(1 for o in out if "北虏入寇" in o); mut += sum(1 for o in out if "哗变(" in o)
        w["turn"] += 1; w["date"], _ = sim.date_of(w["turn"]); sim.recompute_minxin(w)
        hi = max(hi, w["beilu"]); bsum += w["beilu"]
        if (t + 1) % 120 == 0: row.append("y%d 北虏%d 宣大民心%d 民心%d 太仓%.0f" % ((t + 1) // 36, w["beilu"], w["prov"]["宣大"]["min"], w["minxin"], w["tc"]))
    print("seed%d 入寇%2d次 哗变%d 北虏均%.0f 峰%d | %s" % (sd, raids, mut, bsum / 360, hi, " | ".join(row)))
