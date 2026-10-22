"""A5 试跑：空跑 30 天（R1 每天一旬），假 bot 按收件箱照规矩应对（不调模型），出叫醒/便宜行事/上奏用量表，并查上限从未被突破。
用法：a5_dryrun.py [--days 30] → /tmp/a5_dryrun.json"""
import os, sys, json, datetime, argparse
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from z_common import *
NOPI = {"XCHAO_PI": "/bin/false"}
def T(d, *a): return cli(d, *a, env=NOPI)
ap = argparse.ArgumentParser(); ap.add_argument("--days", type=int, default=30); A = ap.parse_args()
rows = []; bad = []
for abm, seed, sc in [(x, y, "常") for x in (True, False) for y in (1, 2, 3)] + [(True, 1, "危"), (False, 2, "危")]:
        d = mk("a5-", abm=abm); w = W(d); w["seed"] = "%s-a5s%d" % (w["seed"], seed)
        if sc == "危":  # 危局：太仓将空、北虏逼近、党争炽、诸省民心低
            w["tc"] = 120.0; w["beilu"] = 78; w["dang"] = 82
            for p_ in w["prov"].values(): p_["min"] = 35
        json.dump(w, open(os.path.join(d, "world.json"), "w", encoding="utf-8"), ensure_ascii=False)
        T(d, "auto", "on", "--by", "试跑")
        st = {"wakes": 0, "wake_days0": 0, "max_day": 0, "max_xun": 0, "duty_ok": 0, "duty_rej": 0, "zou": 0, "piao": 0, "pihong": 0, "liuzhong_due": 0, "zhun": 0,
              "duty_spent": 0.0, "calls": 0, "edict_days": 0}
        d0 = datetime.date(2026, 11, 1); per_day = {}
        for k in range(A.days):
            slot = (d0 + datetime.timedelta(days=k)).isoformat()
            if k % 10 == 9:  # 皇上偶尔下旨（当天 tick 应不空推）
                T(d, "act", "--type", "查案", "--target", "E01", "--actor", "温若兰"); st["edict_days"] += 1
                w = W(d); w["auto"]["last_adv"]["date"] = slot; json.dump(w, open(os.path.join(d, "world.json"), "w", encoding="utf-8"), ensure_ascii=False)
            rc, out, err = T(d, "tick", "--slot", slot)
            if rc: bad.append("tick rc%d %s %s" % (rc, slot, (out + err)[-120:])); continue
            wake = [x for x in out.strip().splitlines()[-1].replace("唤醒谁:", "").strip().split("、") if x and x != "无"]
            st["wakes"] += len(wake); st["wake_days0"] += not wake; per_day[slot] = len(wake); st["max_day"] = max(st["max_day"], len(wake))
            if len(wake) > 3: bad.append("单日叫醒 %d>3 %s" % (len(wake), slot))
            if len(wake) > 2 * 1: bad.append("单旬叫醒 %d>2 %s" % (len(wake), slot))
            for p in wake:  # 假 bot：看收件箱、按规矩应对
                rc, ib, _ = T(d, "inbox", "--who", p, "--new"); w = W(d)
                for line in ib.splitlines():
                    if not line.startswith("●"): continue
                    rid = line.split("［")[0][2:].strip(); txt = line
                    if "灾" in rid and "未赈" not in rid:
                        pv = next((x for x in ("北直隶", "浙江", "宣大", "其余诸省") if x in txt), "北直隶")
                        rc, o, _ = T(d, "duty", "--who", p, "--type", "赈灾", "--target", pv, "--amount", "5")
                        st["duty_ok" if rc == 0 else "duty_rej"] += 1; st["duty_spent"] += 5 if rc == 0 else 0
                    elif rid.split("·")[1] in ("虏", "入寇", "倭"):
                        rc, o, _ = T(d, "duty", "--who", p, "--type", "出兵", "--target", "倭寇" if "倭" in rid else "北虏", "--amount", "2" if "倭" in rid else "6")
                        st["duty_ok" if rc == 0 else "duty_rej"] += 1; st["duty_spent"] += (2 if "倭" in rid else 6) if rc == 0 else 0
                    elif "3级" in txt:
                        rc, o, _ = T(d, "zou", "--who", p, "--text", "臣%s谨奏：%s" % (p, rid)); st["zou"] += rc == 0
                    else: T(d, "reply", rid, "--who", p, "--do", "领办", "--text", "臣领办")
                if p in ("沈清漪", "谢昭宁"):
                    for e in [e for e in W(d)["active"] if e.get("src") == "zou" and e.get("stage") == "待票拟"]:
                        st["piao"] += T(d, "piao", e["id"], "--who", p, "--text", "拟准")[0] == 0
            # 魏芷凝 19:00：批红（每第三件留中）
            for i, e in enumerate([e for e in W(d)["active"] if e.get("src") == "zou" and e.get("stage") == "待批红"]):
                st["pihong"] += T(d, "pihong", e["id"], "--who", "魏芷凝", "--text", "留中" if (st["pihong"] % 3 == 2) else "照拟")[0] == 0
            # 皇上每三日看一次待圣裁之奏，准之（无拟办只记准）
            if k % 3 == 2:
                for e in [e for e in W(d)["active"] if e.get("src") == "zou" and e.get("stage") == "待圣裁"]:
                    st["liuzhong_due"] += e.get("tag") == "留中逾期"; rc, o, _ = T(d, "play", "准 %s" % e["id"]); st["zhun"] += rc == 0
        w = W(d); s = w["auto"]["spent"]
        if s.get("all", 0) > w["auto"]["cfg"]["duty_month"] + 1e-9: bad.append("月额超 %s" % s)
        for kx, v in (w["auto"].get("zn") or {}).items():
            if v > w["auto"]["cfg"]["zou_per_xun"]: bad.append("旬上奏超 %s %s" % (kx, v))
        st["zou_new_max_xun"] = max((w["auto"].get("zn") or {"_": 0}).values()); st["zou_left"] = len(w["auto"].get("zq") or [])
        for kx, v in (s.get("xun") or {}).items():
            if v > w["auto"]["cfg"]["duty_xun_org"] + 1e-9: bad.append("旬衙门额超 %s %s" % (kx, v))
        pu = os.path.join(d, "pi_usage.jsonl"); st["calls"] = sum(1 for _ in open(pu)) if os.path.exists(pu) else 0
        st.update({"景": sc, "abm": "开" if abm else "关", "seed": seed, "turn": w["turn"], "tc": w["tc"], "days": A.days, "per_day_avg": round(st["wakes"] / A.days, 2),
                   "month_est": round(st["wakes"] / A.days * 30, 1)})
        rows.append(st); print(json.dumps(st, ensure_ascii=False))
json.dump({"rows": rows, "bad": bad}, open("/tmp/a5_dryrun.json", "w"), ensure_ascii=False, indent=1)
print("违例：%d %s" % (len(bad), bad[:5])); print("A5 试跑：" + ("通过" if not bad and all(r["calls"] == 0 for r in rows) else "失败"))
