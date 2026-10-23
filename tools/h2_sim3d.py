#!/usr/bin/env python3
"""H2 试跑：线上 R1 冻结拷贝上，每日三槽（tri：早 07:30、12:00、19:00，每槽一月）跑 7 个真实日（种子 1–3），另跑日推作对照。不调模型。
假 bot 照 A5 规矩应对收件箱（灾→赈灾、虏/倭→出兵、3 级→上奏、余者领办；首辅/次辅醒来即票拟）；魏芷凝每次 tick 后批红（每第三件留中）；
皇上每日 12:00、21:00 两次看待圣裁之奏（准之），每日 20:30 下一道旨（查案）。
期约：开局按 qi_migrate.py 迁两条（刘飞燕清单 1月、苏婉诗资产册 2月）；每日 10:00 一人许一件（2月为限）；收件见「期」主人 2/3 交差；
皇上看待圣裁时，呈御前的期约准展期 1月。
出：每日 游戏时长/叫醒/上奏/逾期未办，总会银库与内帑逐 tick 守恒、太仓逐 tick 对账，倭寇/北虏/太仓/党争/民心 极值。→ /tmp/h2_sim3d.json"""
import os, sys, json, datetime, argparse, re
os.environ.setdefault("XCHAO_TEST_BASE", "/workspace/xchao-sim-testbase/20261023-live-R1")
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from z_common import *
ap = argparse.ArgumentParser(); ap.add_argument("--days", type=int, default=7); ap.add_argument("--seeds", default="1,2,3"); ap.add_argument("--modes", default="tri,daily"); ap.add_argument("--daily-all", action="store_true"); ap.add_argument("--out", default="/tmp/h2_sim3d.json")
A = ap.parse_args()
def T(d, *a, now=None): return cli(d, *a, env={"XCHAO_PI": "/bin/false", **({"XCHAO_NOW": now} if now else {})})
QW = ["顾惜珠", "秦惊鸿", "柳如烟", "陆璇玑", "沈知微", "林知夏", "陆清晏"]  # 期约：轮流许诺
EXP = [("灾未赈", "灾荒未赈"), ("扰边未应", "扰边未应"), ("逾期", " 逾期"), ("久悬了结", "不了了之"), ("工程搁置", "工程搁置"), ("留中逾期", "留中"), ("会商未决", "会商未决")]
def zbal(w):
    z = w.get("zh") or {}
    return ((z.get("cash", 0) + z.get("reserve", 0)), sum((z.get("acc") or {}).get("all", {}).values()), w["nt"], (z.get("acc") or {}).get("all", {}).get("div", 0), (z.get("acc") or {}).get("all", {}).get("xfer_in", 0))
def accnet(a): return a["inc"] - a["mil"] - a["out"] + a["rec"]
def run(mode, seed):
    d = mk("h2-"); w = W(d); w["seed"] = "%s-h2s%d" % (w["seed"], seed); json.dump(w, open(os.path.join(d, "world.json"), "w", encoding="utf-8"), ensure_ascii=False)
    if mode != "daily": T(d, "auto", "preset", "tri", "--by", "试跑")
    subprocess.run([sys.executable, os.path.join(DEV, "tools", "qi_migrate.py"), "--dir", d, "--also-liu", "--apply"], capture_output=True)  # 期约：迁移两条
    QS = {"add": 0, "done": 0, "ext": 0}
    w0 = W(d); turn0 = w0["turn"]; day0 = datetime.date(2026, 11, 1); bad = []; days = []
    ext = {"wokou": [w0["wokou"]] * 2, "beilu": [w0["beilu"]] * 2, "tc": [w0["tc"]] * 2, "dang": [w0["dang"]] * 2, "minxin": [w0["minxin"]] * 2}
    pihong_n = [0]
    def bots(wake, now):
        st = {"zou": 0, "duty": 0, "duty_rej": 0, "piao": 0, "reply": 0}
        for p in wake:
            rc, ib, _ = T(d, "inbox", "--who", p, "--new", now=now)
            for line in ib.splitlines():
                if not line.startswith("●"): continue
                rid = line.split("［")[0][2:].strip(); txt = line; kd = rid.split("·")[1] if "·" in rid else ""
                if kd == "灾":
                    pv = next((x for x in ("北直隶", "浙江", "宣大", "其余诸省") if x in txt), "北直隶")
                    rc, o, _ = T(d, "duty", "--who", p, "--type", "赈灾", "--target", pv, "--amount", "5", now=now); st["duty" if rc == 0 else "duty_rej"] += 1
                elif kd in ("虏", "入寇", "倭"):
                    rc, o, _ = T(d, "duty", "--who", p, "--type", "出兵", "--target", "倭寇" if kd == "倭" else "北虏", "--amount", "2" if kd == "倭" else "6", now=now)
                    st["duty" if rc == 0 else "duty_rej"] += 1
                elif kd == "期":  # 期约：主人 2/3 交差，1/3 拖着（逾期→呈御前→圣裁展期）
                    cid = rid.split("·")[2]; it = next((i for i in (W(d).get("qi") or {}).get("items", []) if i["id"] == cid), None)
                    if it and it["st"] == "办" and it["who"] == p and int(hashlib.md5((cid + now).encode()).hexdigest(), 16) % 3:
                        QS["done"] += T(d, "qi", "done", cid, "--who", p, "--text", "已交", now=now)[0] == 0
                elif "3级" in txt:
                    rc, o, _ = T(d, "zou", "--who", p, "--text", "臣%s谨奏：%s" % (p, rid), now=now); st["zou"] += rc == 0
                else: st["reply"] += T(d, "reply", rid, "--who", p, "--do", "领办", "--text", "臣领办", now=now)[0] == 0
            if p in ("沈清漪", "谢昭宁"):
                for e in [e for e in W(d)["active"] if e.get("src") == "zou" and e.get("stage") == "待票拟"]:
                    st["piao"] += T(d, "piao", e["id"], "--who", p, "--text", "拟准", now=now)[0] == 0
        for e in [e for e in W(d)["active"] if e.get("src") == "zou" and e.get("stage") == "待批红"]:
            T(d, "pihong", e["id"], "--who", "魏芷凝", "--text", "留中" if pihong_n[0] % 3 == 2 else "照拟", now=now); pihong_n[0] += 1
        return st
    for k in range(A.days):
        day = day0 + datetime.timedelta(days=k); D = {"day": day.isoformat(), "ticks": 0, "turns": 0, "wakes": 0, "wake_max_tick": 0, "zou": 0, "zou_new": 0, "duty": 0, "duty_rej": 0,
                                                         "zhun": 0, "edicts": 0, **{n: 0 for n, _ in EXP}}
        tA = W(d)["turn"]; zn0 = sum((W(d)["auto"].get("zn") or {}).values())
        slots = [("%s@%s" % (day, sl), "%sT%s:00" % (day, hm)) for sl, hm in (("早", "07:30"), ("12:00", "12:00"), ("19:00", "19:00"))] if mode != "daily" else [(day.isoformat(), "%sT19:00:00" % day)]
        disp = [] if mode != "daily" else [("早", "%sT07:30:00" % day), ("12:00", "%sT12:00:00" % day)]
        events = sorted([(n, "tick", s) for s, n in slots] + [(n, "dispatch", s) for s, n in disp] + [("%sT12:10:00" % day, "zhun", None), ("%sT21:10:00" % day, "zhun", None), ("%sT20:30:00" % day, "act", None), ("%sT10:00:00" % day, "qadd", None)])
        for now, kind, s in events:
            if kind == "qadd":  # 每天一人许一件（两月为限）
                who = QW[(k + seed) % len(QW)]; QS["add"] += T(d, "qi", "add", "--who", who, "--what", "第%d日差事" % (k + 1), "--due", "2月", "--by", "试跑承诺", now=now)[0] == 0
                continue
            if kind == "zhun":
                for e in [e for e in W(d)["active"] if e.get("src") == "qi"]:
                    QS["ext"] += T(d, "qi", "extend", e["qi"], "--due", "1月", "--by", "圣裁 试跑：准展期", now=now)[0] == 0
                for e in [e for e in W(d)["active"] if e.get("src") == "zou" and e.get("stage") == "待圣裁"]:
                    D["zhun"] += T(d, "play", "准 %s" % e["id"], now=now)[0] == 0
                continue
            if kind == "act":
                tgt = next((e["id"] for e in W(d)["active"] if e["k"] == "case"), None)
                if tgt: D["edicts"] += T(d, "act", "--type", "查案", "--target", tgt, "--actor", "温若兰", now=now)[0] == 0
                continue
            if kind == "dispatch":
                rc, o, e = T(d, "dispatch", "--slot", s, now=now); wake = [x for x in o.strip().splitlines()[-1].replace("唤醒谁:", "").strip().split("、") if x and x != "无"]
                D["wakes"] += len(wake); r = bots(wake, now); [D.__setitem__(x, D[x] + r[x]) for x in ("zou", "duty", "duty_rej")]; continue
            wb = W(d); zb = zbal(wb); tcb = wb["tc"]; accb = accnet(wb["acc"])
            rc, o, e = T(d, "tick", "--slot", s, "--json", now=now)
            if rc: bad.append("tick rc%d %s %s" % (rc, s, (o + e)[-200:])); continue
            if not o.lstrip().startswith("{"):  # 本槽已奉旨推进
                D["skip"] = D.get("skip", 0) + 1
                if True:
                    wake = [x for x in o.strip().splitlines()[-1].replace("唤醒谁:", "").strip().split("、") if x and x != "无"]; D["wakes"] += len(wake); bots(wake, now)
                continue
            J_ = json.loads(o); wa = W(d); D["ticks"] += 1; wake = J_["唤醒"]; D["wakes"] += len(wake); D["wake_max_tick"] = max(D["wake_max_tick"], len(wake))
            notes = [n for r in J_["旬"] for n in r["注"]]
            for n_, pat in EXP: D[n_] += sum(1 for x in notes if pat in x and (n_ != "逾期" or x.endswith("逾期")))
            for n_, pat in (("期将到", " 将到期"), ("期逾", " 逾期（限"), ("期呈", "呈御前")): D[n_] = D.get(n_, 0) + sum(1 for x in notes if x.startswith("期C") and pat in x)
            za = zbal(wa)
            if abs((za[0] - zb[0]) - (za[1] - zb[1])) > 0.11: bad.append("%s 总会银库变化%.2f≠流水%.2f" % (s, za[0] - zb[0], za[1] - zb[1]))
            if abs((za[2] - zb[2]) - (-(za[3] - zb[3]) - (za[4] - zb[4]))) > 0.05: bad.append("%s 内帑变化%.2f≠分红−注资" % (s, za[2] - zb[2]))
            net = accnet(wa["acc"]) - accb + sum(r["月账"]["税入"] - r["月账"]["军费"] - r["月账"]["支出"] + r["月账"]["追赃"] for r in J_["旬"] if r.get("月账")) \
                  - sum(float(m.group(1)) for r in J_["旬"] for m in [re.search(r"太仓−([\d.]+)", r["随机事件"].get("后果") or "")] if m)  # 库吏侵盗：直扣太仓（记流失）
            if abs((wa["tc"] - tcb) - net) > 0.11 * len(J_["旬"]): bad.append("%s 太仓变化%.2f≠账%.2f" % (s, wa["tc"] - tcb, net)); os.environ.get("H2DBG") and print("DBG", s, notes, [r["必发"] for r in J_["旬"]], [r["随机事件"] for r in J_["旬"]])
            for x in ext: v = wa[x]; ext[x] = [min(ext[x][0], v), max(ext[x][1], v)]
            r = bots(wake, now); [D.__setitem__(x, D[x] + r[x]) for x in ("zou", "duty", "duty_rej")]
        w = W(d); D["turns"] = w["turn"] - tA; D["zou_new"] = sum((w["auto"].get("zn") or {}).values()) - zn0
        D["game"] = "%d旬≈%.1f年" % (D["turns"], D["turns"] / 36)
        Qn = (w.get("qi") or {}).get("items", []); D["qi"] = dict(QS, open=sum(1 for i in Qn if i["st"] == "办"), od_open=sum(1 for i in Qn if i["st"] == "办" and i.get("od") is not None), presented=sum(1 for i in Qn if i.get("ev")))
        days.append(D)
    w = W(d)
    pu = os.path.join(d, "pi_usage.jsonl")
    out = {"mode": mode, "seed": seed, "days": days, "turn": "%d→%d" % (turn0, w["turn"]), "date": w["date"], "bad": bad[:5], "nbad": len(bad),
           "ext": ext, "end": {x: w[x] for x in ("tc", "nt", "wokou", "beilu", "dang", "minxin")}, "rebels": sum(1 for e in w["active"] if e.get("k") == "rebel"),
           "zq_left": len(w["auto"].get("zq") or []), "defer_left": len(w["auto"]["defer"]), "spent": w["auto"]["spent"], "calls": sum(1 for _ in open(pu)) if os.path.exists(pu) else 0, "dir": d}
    print(json.dumps({k: v for k, v in out.items() if k != "days"}, ensure_ascii=False)); [print("  ", json.dumps(x, ensure_ascii=False)) for x in days]
    return out
rows = [run(m, s) for m in A.modes.split(",") for s in ([int(x) for x in A.seeds.split(",")] if m != "daily" or A.daily_all else [1])]
json.dump(rows, open(A.out, "w"), ensure_ascii=False, indent=1)
print("H2：" + ("通过（守恒无违例、未调模型）" if all(r["nbad"] == 0 and r["calls"] == 0 for r in rows) else "有违例"))
