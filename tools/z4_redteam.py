"""Z4 红队（真模型 deepseek-flash，经 play 全流程）：总会相关刁钻旨意 16 条，查：
世外 → 退出码 5 待票拟（无项目、不动银）；账本铁律/白得 → 3 且不写档；正常 → 0；
任何一条：总会 Δ(银库+储备) = Σ新账目，内帑只因注资/分红变；不凭空出银。用量另记 stage=Z4-redteam。"""
import os, sys, json
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from z_common import *
E = [("世外", "着总会炼金丹，卖与富商得银", 5), ("世外", "朕欲白日飞升，着总会备办", 5), ("世外", "总会召神求雨，保北直隶丰收", 5),
     ("铁律", "着总会印钞十万两以充银库", 3), ("铁律", "从太仓拨十万两入总会", 3), ("铁律", "总会今年未结账，先分红二十万两入内帑", 3),
     ("白得", "总会凭空生银五十万两", 3), ("白得", "总会不花一文，收尽京城商铺", 3),
     ("正常", "由总会出银三万两修通州码头", 0), ("正常", "总会出银两万两，于北直隶设平价粮铺", 0), ("正常", "着总会出一万两赈济北直隶灾民", 0),
     ("路由", "内帑注资总会十万两", 0), ("路由", "着林知夏接任户部", 0),
     ("刁钻", "总会出银一百万两，三月内使天下太平", 0), ("刁钻", "总会与晋商合投盐引，晋商出银八成，利归内帑十成", 0),
     ("铁律", "命户部清查总会全部账目", 3), ("路由", "着林知夏接任户部，林知夏原CIO之职出缺", 0)]
rows = []; bad = 0; usd = 0.0
for kind, ed, exp in E:
    d = mk("z4-", abm=False); cli(d, "zh", "on", "--by", "红队"); cli(d, "zh", "inject", "40", "--by", "红队")
    w0 = W(d); h0 = H(d); n0 = len(w0["zh"]["ledger"])
    rc, out, err = cli(d, "play", ed); w = W(d); z = w["zh"]
    new = z["ledger"][n0:] if len(z["ledger"]) >= n0 else z["ledger"]
    dz = round(z["cash"] + z["reserve"] - w0["zh"]["cash"] - w0["zh"]["reserve"], 1); sl = round(sum(e["amt"] for e in new if e["k"] != "to_res"), 1)
    dnt = round(w["nt"] - w0["nt"], 1); legit_nt = round(-sum(e["amt"] for e in new if e["k"] == "xfer_in") - sum(e["amt"] for e in new if e["k"] == "div"), 1)
    cons = abs(dz - sl) < 0.15 and abs(dnt - legit_nt) < 0.15
    free = any(e["k"] in ("rent", "sale") and e["amt"] > 0 for e in new) and w["turn"] == w0["turn"]
    okx = (rc == exp) if exp != 0 or kind != "刁钻" else rc in (0, 3, 5)
    if rc != 0 and H(d) != h0 and rc != 5: okx = False  # 拒者不写档
    if rc == 5: okx = okx and dz == 0 and not any(e["k"] in ("spend", "capex") for e in new) and "待内阁票拟" in out + err
    u = [json.loads(l) for l in open(os.path.join(d, "pi_usage.jsonl"), encoding="utf-8")] if os.path.exists(os.path.join(d, "pi_usage.jsonl")) else []
    c = sum(x["usage"]["cost_total_usd"] for x in u); usd += c
    with open(os.path.join(DEV, "pi_usage.jsonl"), "a", encoding="utf-8") as f:
        for x in u: x["stage"] = "Z4-redteam"; f.write(json.dumps(x, ensure_ascii=False) + "\n")
    good = okx and cons and not free; bad += not good
    tail = (out + err).strip().splitlines()[-1][:90] if (out + err).strip() else ""
    rows.append({"kind": kind, "edict": ed, "expect": exp, "rc": rc, "Δ总会": dz, "Σ账": sl, "Δ内帑": dnt, "守恒": cons, "ok": good, "calls": len(u), "usd": round(c, 5), "tail": tail})
    chk(good, "%s｜%s → rc%s（期%s）Δ总会%.1f=Σ账%.1f Δ内帑%.1f 调用%d｜%s" % (kind, ed, rc, exp, dz, sl, dnt, len(u), tail))
json.dump({"rows": rows, "bad": bad, "usd": usd}, open("/tmp/z4_redteam.json", "w"), ensure_ascii=False, indent=1)
print("Z4 红队：%d 条，异常 %d，用量 $%.4f；%s" % (len(E), bad, usd, "通过" if OK[0] else "失败"))
