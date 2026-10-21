#!/usr/bin/env python3
"""ABM 长跑（进程内、不写任何文件）：从开局账本起开 ABM，不下旨连跑 N 年，
每旬照常 settle/随机事件/必发事件（同 sim.py act，但跳过旨意本身），按年打印三省指标。
用法：python3 tools/abm_longrun.py [--years 10] [--seed 20261021] [--no-events]"""
import argparse, json, os, sys, time
DEV = os.path.dirname(os.path.dirname(os.path.abspath(__file__))); sys.path.insert(0, DEV)
import sim, socsim

def main():
    ap = argparse.ArgumentParser(); ap.add_argument("--years", type=int, default=10); ap.add_argument("--seed", type=int)
    ap.add_argument("--no-events", action="store_true"); ap.add_argument("--no-abm", action="store_true")
    ap.add_argument("--set", action="append", default=[], help="覆盖 socsim 参数，如 --set side_income=0.8 --set rent_rate=[0.5,0.5,0.45]")
    ap.add_argument("--world", help="从此 world.json 起跑（只读，不写回）"); ap.add_argument("--bal", action="store_true", help="开平衡开关 w['bal']=1")
    ap.add_argument("--pol", help='P3 政令，逗号分隔，如 加派:北直隶=0.2,一条鞭:浙江,开中（均直到取消）'); a = ap.parse_args()
    for kv in a.set:
        k, _, v = kv.partition("="); v = json.loads(v); v = tuple(v) if isinstance(v, list) else v
        socsim.PARAM[k] = (v,) + tuple(socsim.PARAM[k][1:])
    w = json.load(open(a.world, encoding="utf-8")) if a.world else sim.INIT()
    if a.seed: w["seed"] = a.seed
    if a.bal: w["bal"] = 1
    S = None
    if not a.no_abm: S = socsim.init(w); sim._ABM["S"] = S
    if a.pol and S is not None:
        defs = {e["name"]: e for e in sim.EDICTS if e["cat"] == "政令"}; pol = w["abm"].setdefault("pol", {})
        for it in a.pol.split(","):
            spec, _, v = it.partition("="); nm, _, pv = spec.partition(":"); d = defs[nm]; pv = pv or d["provs"][0]
            pol["%s:%s" % (nm, pv)] = {"k": d["key"], "p": pv, "v": float(v) if v else d["rng"][1], "t": -1, "n": 0}
    print("年 回合 实征率[北直,浙,宣大] 饥民% 平均不满 欠赋万两 账本民心 太仓 户均存粮石 灾 | 粮价指数 流民% 兼并% 从乱万口 叛乱数 人口万")
    ts = []; zai = 0
    for t in range(a.years * 36):
        d = sim.Dice("%s|%d|longrun" % (w["seed"], w["turn"])); notes = []
        t0 = time.perf_counter(); sim.settle(w, d, notes); ts.append((time.perf_counter() - t0) * 1e3)
        if not a.no_events:
            ev = sim.random_event(w, d, notes); zai += ev["事件"] == "水旱蝗灾"; sim.forced_events(w, d, notes)
        w["turn"] += 1; w["date"], _ = sim.date_of(w["turn"])
        if w["turn"] % 3 == 0: sim.month_report(w, "")
        sim.recompute_minxin(w)
        if w["turn"] % 36 == 0 or (w["turn"] < 36 and w["turn"] % 9 == 0):
            if S is None:
                print(w["turn"] // 36, w["turn"], [w["prov"][p]["min"] for p in socsim.PROVS3], w["tc"], zai, len([e for e in w["active"] if e.get("k") == "rebel"])); continue
            s = w["soc"]; st = socsim.aggregate(S)
            print(round(w["turn"] / 36, 2), w["turn"], s["征"], s["饥"], s["怨"], s["欠"], [w["prov"][p]["min"] for p in socsim.PROVS3], w["tc"],
                  [round(float(x), 1) for x in st["grain_hh"]], zai, "|", s.get("价"), s.get("流"), s.get("兼"), s.get("乱"),
                  len([e for e in w["active"] if e.get("k") == "rebel"]), [w["prov"][p]["pop"] for p in socsim.PROVS3], s.get("因", ""))
    ts.sort(); print("settle(含 ABM) 每旬 中位 %.1f ms，最大 %.1f ms" % (ts[len(ts) // 2], ts[-1]))

if __name__ == "__main__": main()
