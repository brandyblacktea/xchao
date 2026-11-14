# -*- coding: utf-8 -*-
"""Z0 人事动态化（world.roster）+ Z1–Z5 内帑皇产总会（world.zh）。纯标准库；只在 roster/zh 命令或存档里已有 roster/zh 时由 sim.py 惰性导入。
铁律：内帑与总会之间只走「注资」（inject）与「年结分红」（三分）两条路；太仓永不入总会；所有比例/门槛都是 zh.rule 里的参数，
只按董事会决议改（zh rule set … --by），每次改动记 log。"""
import json, re, os, sys, random

# ---------------- 参数（存档 zh.rule；以下只是新开时的初值） ----------------
RULE_SPEC = {  # 键: (初值, 下限, 上限, 说明)
    "split": ([0.4, 0.4, 0.2], None, None, "年度盈余三分：内帑/再投资/储备（和为 1；圣裁 10/22 10:13）"),
    "big": (5.0, 0.0, 1000.0, "大额支出贵妃加签门槛（万两；圣裁 10/22 10:13）"),
    "yield": (0.08, 0.0, 0.2, "置产自营年收益率（暂定，待清单校）"),
    "lease_cap": (0.15, 0.0, 0.3, "招租底租年额上限（占资产估值）"),
    "share_cap": (0.5, 0.0, 0.8, "招租分成上限"),
    "fee": (0.01, 0.0, 0.1, "管理费（年，占资产估值）"),
    "bid_turns": (6, 1, 72, "竞拍置产工期（旬）"),
    "dark_risk": (0.03, 0.0, 0.5, "暗标（未张榜）每旬出弊案的概率"),
    "dark_speed": (1.5, 1.0, 3.0, "暗标进度倍数"),
    "q_min": (1, 0, 3, "季账张榜：北直隶民心加（有租入的季才加）"),
    "div_neiwan": (1, 0, 3, "年结分红入内帑时内廷势加"),
    "zh_frac": (0.0, 0.0, 1.0, "皇庄占 ABM 庄田主的比例（10/25 清单定；0=不从 ABM 取租）"),
    "mu_rent": (0.0, 0.0, 1.0, "清单皇庄每亩年租（两；ABM 关时用；0=未定）"),
    "joint_audit": (1, 0, 1, "合投账可与户部互查（户部不共管总会账；圣裁 10/22 10:11）"),
    "audit_month": (None, 1, 12, "首次查账月（待皇上定）"),
}
def new_zh():
    return {"v": 1, "cash": 0.0, "reserve": 0.0, "grain": 0.0, "assets": [], "leases": [], "holders": [{"who": "内帑", "pct": 100}],
            "pipe": [], "ledger": [], "acc": {"q": {}, "y": {}, "all": {}}, "nid": 1,
            "rule": {k: (list(v[0]) if isinstance(v[0], list) else v[0]) for k, v in RULE_SPEC.items()}, "rule_log": []}
NEW_STAFF = [  # 圣裁 10/22 10:13 第5条：进名册
    {"name": "林知夏", "post": "贤妃·总会", "fac": "neiwan", "org": "总会", "fen": "CIO·看地、估价、竞拍"},
    {"name": "温婉宁", "post": "总会人力", "fac": "neiwan", "org": "总会", "fen": "总人力资源官"},
]
INFLOW = ("xfer_in", "rent", "sale")          # 进总会（注资来自内帑；租入/卖股来自外部）

# ---------------- 商号投资（Z6：world.cos、zh.stakes） ----------------
# 站主 2026-11-08 审定，改数须经站主
CO_SECTORS = {
    "粮行":   dict(mu=0.067, sigma=0.030, payout=0.85, size="中"),
    "货栈码头": dict(mu=0.091, sigma=0.035, payout=0.85, size="中"),
    "布庄丝绸": dict(mu=0.109, sigma=0.050, payout=0.80, size="中"),
    "盐业":   dict(mu=0.115, sigma=0.060, payout=0.80, size="大"),
    "钱庄":   dict(mu=0.120, sigma=0.060, payout=0.80, size="大"),
    "铁冶矿山": dict(mu=0.119, sigma=0.075, payout=0.75, size="大"),
    "海商":   dict(mu=0.181, sigma=0.095, payout=0.75, size="中"),
}
CO_SIZES = {"小": 20.0, "中": 50.0, "大": 120.0}
CO_CRISIS_P = {"粮行": 0.010, "货栈码头": 0.014, "布庄丝绸": 0.018, "盐业": 0.026, "钱庄": 0.032, "铁冶矿山": 0.038, "海商": 0.058}
CO_CRISIS_HIT = -0.25
CO_CRISIS_DEAD = 0.40
CO_LOSS_AMP = 1.5
CO_BANKRUPT_VAL = 0.30
CO_BANKRUPT_P = 0.50
CO_BANKRUPT_LOSS_RUN = 2
CO_BANKRUPT_LOSS_THR = -0.06
CO_RECOVER = (0.15, 0.35)
CO_SELL = 0.85
CO_BUY = 1.00

# 世界指标冲击（引擎无海禁，并入倭患；无动态税率，重税未接）
CO_SHOCKS = {
    "灾荒": {"粮行": +0.030, "货栈码头": -0.030, "布庄丝绸": -0.035, "钱庄": -0.020, "盐业": -0.010},
    "倭患": {"海商": -0.130, "布庄丝绸": -0.030, "货栈码头": -0.015},
    "北虏": {"盐业": -0.070, "货栈码头": -0.015, "铁冶矿山": +0.040},
    "民心": {k: -0.015 for k in CO_SECTORS},
}
SHOCK_WOKOU_THR = 60
SHOCK_BEILU_THR = 70
SHOCK_MINXIN_THR = 50

CO_PRESET_SEEDS = [
    {"name": "丰裕米行", "sector": "粮行", "prov": "北直隶", "size": "中", "boss": "高承德", "blurb": "通州水次仓侧老字号，专办漕粮转运与京城籴粜"},
    {"name": "通济仓行", "sector": "粮行", "prov": "其余诸省", "size": "中", "boss": "陆元祥", "blurb": "湖广粮道要埠仓栈，收聚两湖稻谷通济四方"},
    {"name": "永泰货栈", "sector": "货栈码头", "prov": "北直隶", "size": "中", "boss": "齐顺之", "blurb": "张家湾运河码头大栈，南来百货屯庋中转之所"},
    {"name": "汇通码头", "sector": "货栈码头", "prov": "浙江", "size": "中", "boss": "余敬亭", "blurb": "杭嘉湖运河交汇巨埠，兼领驳船转坝诸役"},
    {"name": "锦云布庄", "sector": "布庄丝绸", "prov": "浙江", "size": "中", "boss": "徐锦年", "blurb": "湖州辑里丝庄，采办各庄生丝供织造官作"},
    {"name": "昌记绸庄", "sector": "布庄丝绸", "prov": "其余诸省", "size": "中", "boss": "程以昌", "blurb": "南京三山街老绢铺，揽贩苏松棉布及江南绫罗"},
    {"name": "恒源盐号", "sector": "盐业", "prov": "宣大", "size": "大", "boss": "范永康", "blurb": "边镇中折大号，持两淮长芦引目召商中盐输边"},
    {"name": "晋泰票号", "sector": "钱庄", "prov": "宣大", "size": "大", "boss": "乔介卿", "blurb": "晋帮总号兼通南北，专司汇兑军饷及商帮贴现"},
    {"name": "利锋铁冶", "sector": "铁冶矿山", "prov": "北直隶", "size": "大", "boss": "鲁大勇", "blurb": "遵化铁场官商分冶，炼生熟铁料供工部军器所"},
    {"name": "顺昌海行", "sector": "海商", "prov": "浙江", "size": "中", "boss": "周克明", "blurb": "宁波海商巨室，舶聚闽广丝茶，探涉外洋潮候"},
]

def make_seed_cos(born_turn):
    cos = []
    for i, s in enumerate(CO_PRESET_SEEDS, 1):
        cos.append({
            "id": "C%02d" % i,
            "name": s["name"],
            "sector": s["sector"],
            "prov": s["prov"],
            "size": s["size"],
            "val": float(CO_SIZES[s["size"]]),
            "status": "在营",
            "loss_run": 0,
            "boss": s["boss"],
            "blurb": s["blurb"],
            "born": born_turn,
            "hist": []
        })
    return cos
class ZhError(Exception):
    pass

def r1(x): return round(x + 0.0, 1)
def _fail(msg):
    print(json.dumps({"错误": msg}, ensure_ascii=False)); sys.exit(3)
def _need_by(a):
    if not (getattr(a, "by", None) or "").strip(): _fail("须带 --by \"决议出处\"（董事会/圣裁/旨意）")
    return a.by.strip()

# ---------------- Z0 名册 ----------------
def materialize(sim, w):
    if "roster" in w: return False
    w["roster"] = [{"name": n, "post": p, "fac": f, "org": sim.ROSTER_META.get(n, ("朝廷", p))[0], "fen": sim.ROSTER_META.get(n, (None, p))[1],
                    "since": 0, "by": "ROSTER 常量" + ("（更正 10:50）" if n in sim.ROSTER_FIX else "")}
                   for n, (p, f) in ((n, sim.ROSTER_FIX.get(n, pf)) for n, pf in sim.ROSTER.items())]
    w.setdefault("roster_hist", [])
    return True
def holder(w, post=None, fen=None):
    for r in w.get("roster", []):
        if (post and r["post"] == post) or (fen and fen in (r.get("fen") or "")): return r["name"]
    return None
def cosigner(sim, w):
    """大额加签人：总会总裁（无名册时为苏婉诗）。"""
    if "roster" not in w: return "苏婉诗"
    return holder(w, fen="总裁")

def cmd_roster(sim, st, a):
    w = st.load(); op = a.op; names = a.names or []
    if op == "list":
        src = "存档 roster" if "roster" in w else "ROSTER 常量（存档无 roster）"
        rows = w["roster"] if "roster" in w else [{"name": n, "post": p, "fac": f, "org": sim.ROSTER_META.get(n, ("朝廷",))[0]} for n, (p, f) in sim.ROSTER.items()]
        print(json.dumps({"来源": src, "名册": rows, "去职": w.get("roster_gone", []), "人事决议": len(w.get("roster_hist", []))}, ensure_ascii=False, indent=1)); return
    by = _need_by(a)
    if op == "sync": return roster_sync(sim, st, w, by)
    ev = sim.ev_mod(); ev.begin(st, w); c_id = ev.cmd_step(w, who="皇上", note="roster " + op)
    with ev.step(w, "edict", who="皇上", cause=[c_id], note="人事 " + op):
        made = materialize(sim, w); R = w["roster"]; idx = {r["name"]: r for r in R}; moved = []
        if op == "init":
            if not made: _fail("名册已在存档里")
            msg = "名册入档（据 ROSTER 常量 %d 人）" % len(R)
        elif op == "add":
            if len(names) != 1 or not a.post: _fail("用法：roster add 姓名 --post 职务 [--fac 派系] [--org 朝廷|总会] [--fen 分管] --by …")
            n = names[0]
            if n in idx: _fail("%s 已在名册（%s）" % (n, idx[n]["post"]))
            org = a.org or ("总会" if "总会" in a.post else "朝廷")
            fac = sim.fac_key(a.fac) if a.fac else next((r["fac"] for r in R if r["post"] == a.post),
                                                         next((f for p, f in sim.ROSTER.values() if p == a.post), "neiwan" if org == "总会" else None))
            if fac not in sim.FAC_CN: _fail("须给 --fac（内阁/司礼监/都察院/锦衣卫/内廷）")
            R.append({"name": n, "post": a.post, "fac": fac, "org": org, "fen": a.fen or a.post, "since": w["turn"], "by": by})
            w["loy"][n] = list(sim.DEFAULT_LOY)
            if n in w.get("roster_gone", []): w["roster_gone"].remove(n)
            msg = "添 %s 任 %s（%s·%s）" % (n, a.post, org, sim.FAC_CN[fac])
        elif op == "replace":
            if len(names) != 2: _fail("用法：roster replace 旧人 新人 --by …")
            old, new = names
            if old not in idx: _fail("名册无 %s" % old)
            if old == new: _fail("新旧同人")
            r = idx[old]; tr = idx.get(new)  # 新人已在名册 → 调任：离原职（原职在办交同职者，无人则待圣裁），忠/好照旧
            if tr:
                R.remove(tr); succ = next((x["name"] for x in R if x["post"] == tr["post"] and x["name"] != old), None)
                for e in w["active"]:
                    who = str(e.get("who", "")).split("/")
                    if new not in who: continue
                    rest = [x for x in who if x != new]
                    if succ: e["who"] = "/".join(rest + ([succ] if succ not in rest else [])); moved.append("%s→%s" % (e["id"], succ))
                    elif rest: e["who"] = "/".join(rest); moved.append("%s→%s" % (e["id"], "/".join(rest)))
                    else: e["who"] = "皇上"; e["vacant"] = new; moved.append("%s→待圣裁（%s调任出缺）" % (e["id"], tr["post"]))
            R[R.index(r)] = dict(r, name=new, since=w["turn"], by=by, **({"from": tr["post"]} if tr else {}))
            w["loy"].pop(old, None)
            if not tr or new not in w["loy"]: w["loy"][new] = list(sim.DEFAULT_LOY)
            w.setdefault("roster_gone", []).append(old) if old not in w.get("roster_gone", []) else None
            if new in w["roster_gone"]: w["roster_gone"].remove(new)
            for e in w["active"]:
                who = str(e.get("who", "")).split("/")
                if old in who: e["who"] = "/".join(new if x == old else x for x in who); moved.append("%s→%s" % (e["id"], new))
            msg = ("%s 由 %s 自%s调任接任（忠/好照旧；%s）" % (r["post"], new, tr["post"], ("%s 在办交 %s" % (tr["post"], succ)) if succ else tr["post"] + " 出缺") if tr else
                   "%s 由 %s 接任（继承 %s；忠/好取默认 %d/%d）" % (r["post"], new, r["post"], sim.DEFAULT_LOY[0], sim.DEFAULT_LOY[1]))
        elif op == "remove":
            if len(names) != 1: _fail("用法：roster remove 姓名 --by …")
            n = names[0]
            if n not in idx: _fail("名册无 %s" % n)
            r = idx[n]; R.remove(r)
            w["loy"].pop(n, None)
            if n not in w.setdefault("roster_gone", []): w["roster_gone"].append(n)
            succ = next((x["name"] for x in R if x["post"] == r["post"]), None)
            for e in w["active"]:
                who = str(e.get("who", "")).split("/")
                if n not in who: continue
                rest = [x for x in who if x != n]
                if succ: e["who"] = "/".join(rest + ([succ] if succ not in rest else [])); moved.append("%s→%s" % (e["id"], succ))
                elif rest: e["who"] = "/".join(rest); moved.append("%s→%s" % (e["id"], "/".join(rest)))
                else: e["who"] = "皇上"; e["vacant"] = n; moved.append("%s→待圣裁（主办出缺）" % e["id"])
            msg = "去 %s（%s）" % (n, r["post"])
        else:
            _fail("roster 子命令：list|init|add|replace|remove")
        if made and op != "init": msg = "名册入档；" + msg
        w["roster_hist"].append({"t": w["turn"], "op": op, "names": names, "by": by, "moved": moved})
        if any(x.get("open") for x in (w.get("auto") or {}).get("renshi", [])):  # 人事待定：一方去职/改任后重叠不在 → 自结
            closed = sim.auto_mod().renshi_close(w, overlap_pairs(R))
            if closed: msg += "；人事事项自结 " + "、".join(closed)
    st.save(w)
    st.append_log("- R%d %s｜人事：%s%s（据：%s）" % (w["turn"], w["date"], msg, ("；在办交接 " + "、".join(moved)) if moved else "", by))
    print(json.dumps({"回合": w["turn"], "人事": msg, "交接": moved, "名册人数": len(R)}, ensure_ascii=False, indent=1))

BOT_KEYS = ("姓名", "职务", "派系", "所属", "分管", "bot_id")
def load_bots(st):
    p = os.path.join(st.dir, "bots.json")
    if not os.path.exists(p): _fail("找不到 %s（Pi 管理员维护的 bot 登记表）" % p)
    try: L = json.load(open(p, encoding="utf-8"))
    except ValueError as e: _fail("bots.json 不是合法 JSON：%s" % e)
    if isinstance(L, dict): L = L.get("bots", [])
    names = set()
    for b in L:
        miss = [k for k in BOT_KEYS if k not in b]
        if miss: _fail("bots.json 条目缺 %s：%s" % ("、".join(miss), json.dumps(b, ensure_ascii=False)[:80]))
        if b["所属"] not in ("朝廷", "总会", "后宫"): _fail("所属须为 朝廷/总会/后宫：%s" % b["姓名"])
        if b["姓名"] in names: _fail("bots.json 重名：%s" % b["姓名"])
        names.add(b["姓名"])
    return L
def overlap_pairs(R):
    dup = set()
    for x in R:
        for y in R:
            if x is not y and x.get("org") == y.get("org") and (x["post"] == y["post"] or (x.get("duty") and x.get("duty") == y.get("duty"))):
                dup.add(frozenset((x["name"], y["name"])))
    return dup
def roster_sync(sim, st, w, by):
    """bots.json → 名册：新人 add（忠/好取默认）；职务变了改任；有 bot_id 记入名册（自动可叫醒），无则只记录；
    名册里有而 bots.json 无者不删，只列出待圣裁；职掌重叠（同所属且同职务或同「职掌」）→ 交所属首长定夺的待定人事事项。"""
    L = load_bots(st)
    ev = sim.ev_mod(); ev.begin(st, w); c_id = ev.cmd_step(w, who="皇上", note="roster sync")
    with ev.step(w, "edict", who="皇上", cause=[c_id], note="人事 sync"):
        made = materialize(sim, w); R = w["roster"]; idx = {r["name"]: r for r in R}
        added, moved, botset = [], [], []
        for b in L:
            n = b["姓名"]; fac = sim.fac_key(b["派系"]); bot = (b.get("bot_id") or None)
            if n not in idx:
                row = {"name": n, "post": b["职务"], "fac": fac, "org": b["所属"], "fen": b["分管"] or b["职务"], "since": w["turn"], "by": by, "bot": bot}
                if b.get("职掌"): row["duty"] = b["职掌"]
                if b.get("上级"): row["boss"] = b["上级"]
                R.append(row); idx[n] = row; added.append(n)
                if n not in w["loy"]: w["loy"][n] = list(sim.DEFAULT_LOY)
                if n in w.get("roster_gone", []): w["roster_gone"].remove(n)
            else:
                row = idx[n]
                if row["post"] != b["职务"]:
                    moved.append("%s %s→%s" % (n, row["post"], b["职务"])); row.update(post=b["职务"], fac=fac, since=w["turn"], by=by, **{"from": row["post"]})
                row["org"] = b["所属"]; row["fen"] = b["分管"] or row["fen"]; row["bot"] = bot
                if b.get("职掌"): row["duty"] = b["职掌"]
                if b.get("上级"): row["boss"] = b["上级"]
            if bot: botset.append(n)
        listed = {b["姓名"] for b in L}
        extra = [r["name"] for r in R if r["name"] not in listed]
        # 职掌重叠：新进有 bot 者 vs 名册其余人，同所属且（同职务或同职掌）
        dup = set(); pairs = []
        for x in R:
            for y in R:
                if x is y or x.get("org") != y.get("org"): continue
                same = (x["post"] == y["post"]) or (x.get("duty") and x.get("duty") == y.get("duty"))
                if same: dup.add(frozenset((x["name"], y["name"])))
                if same and x["name"] in added and x.get("bot") and (y["name"] not in added or not y.get("bot")):
                    pairs.append((x["name"], y["name"], x.get("duty") or x["post"]))
        recs, notes = [], []
        if w.get("auto"):
            am = sim.auto_mod()
            closed = am.renshi_close(w, dup)
            if closed: notes.append("人事事项自结：" + "、".join(closed))
            for a_, b_, d_ in pairs:
                rec, how = am.renshi_overlap(sim, st, w, a_, b_, d_, by)
                if rec: recs.append(rec); notes.append("职掌重叠 %s/%s（%s）→ %s（%s）" % (a_, b_, d_, how, rec["id"]))
        else:
            notes += ["职掌重叠 %s/%s（%s）→ 自动推进未开，未生成事项，请首长定夺" % p for p in pairs]
        msg = "名册同步 bots.json（%d 条）：%s%s有 bot %d 人%s%s" % (
            len(L), ("名册入档；" if made else ""), ("添 %s；" % "、".join(added)) if added else "",
            len(botset), ("；改任 " + "、".join(moved)) if moved else "", ("；名册有而 bots.json 无（不删，待圣裁）：" + "、".join(extra)) if extra else "")
        if notes: msg += "；" + "；".join(notes)
        w["roster_hist"].append({"t": w["turn"], "op": "sync", "names": added, "by": by, "moved": moved, "extra": extra, "overlap": [list(p) for p in pairs]})
    st.save(w)
    if recs: sim.auto_mod().write_inbox(st, recs)
    st.append_log("- R%d %s｜人事：%s（据：%s）" % (w["turn"], w["date"], msg, by))
    print(json.dumps({"回合": w["turn"], "人事": msg, "新进": added, "改任": moved, "有bot": botset, "无bot": [r["name"] for r in R if not r.get("bot")],
                      "待圣裁（不在 bots.json）": extra, "人事待定": [{"id": r["id"], "交": r["to"], "抄送": r["cc"], "文": r["text"]} for r in recs],
                      "名册人数": len(R)}, ensure_ascii=False, indent=1))

# ---------------- Z1 总会账本 ----------------
def _led(w, k, amt, memo):
    z = w["zh"]; amt = r1(amt)
    if not amt: return
    z["ledger"].append({"t": w["turn"], "k": k, "amt": amt, "memo": memo})
    for b in ("q", "y", "all"): z["acc"][b][k] = r1(z["acc"][b].get(k, 0) + amt)
    if len(z["ledger"]) > 36: del z["ledger"][:-36]
_PREF = {"k": "cash"}
def pay(w, amt, notes=None):
    """总会出钱（act/开放 spend 的 --src 总会）：先银库后储备（赈灾先动常平储备）；不碰太仓、内帑；不计入朝廷月账支出。"""
    z = w["zh"]; amt = max(0.0, amt); k1, k2 = ("reserve", "cash") if _PREF["k"] == "reserve" else ("cash", "reserve")
    a1 = r1(min(amt, max(0.0, z[k1]))); a2 = r1(min(amt - a1, max(0.0, z[k2])))
    z[k1] = r1(z[k1] - a1); z[k2] = r1(z[k2] - a2); paid = r1(a1 + a2)
    sign = cosigner(None, w) if paid >= z["rule"]["big"] else None
    _led(w, "spend", -paid, "总会出银%s" % ("（%s加签）" % sign if sign else ""))
    if notes is not None and paid: notes.append("总会出银%.1f万两%s" % (paid, "，%s加签" % sign if sign else ""))
    return paid, "总会"
def gate(w, a):
    """act --src 总会：大额须总裁加签（名册里须有总裁）；不合即拒、不写档。"""
    z = w["zh"]; _PREF["k"] = "reserve" if a.type == "赈灾" else "cash"
    try: amt = float(str(a.amount or 0).replace("万两", "").replace("万", "") or 0)
    except ValueError: return  # 数额不合法由原流程报错
    if amt >= z["rule"]["big"] and not cosigner(None, w): _fail("总会大额支出（≥%g万两）须总裁加签，名册无总裁" % z["rule"]["big"])
    if amt > z["cash"] + z["reserve"] + 1e-9 and amt > 0: pass  # 不足照旧按实付（与太仓/内帑一致）

def audit_gate(w, a):
    """查案对总会：户部不共管总会账，只有合投账可以互查（圣裁 10/22 10:11）。"""
    if "总会" not in str(a.target or "") and "皇产" not in str(a.target or ""): return
    post = (w.get("roster") and next((r["post"] for r in w["roster"] if r["name"] == str(a.actor).split("/")[0]), "")) or ""
    joint = [h for h in w["zh"]["holders"] if h["who"] != "内帑"]
    if post == "户部" and not (joint and w["zh"]["rule"]["joint_audit"] and "合投" in str(a.target)):
        _fail("户部不共管总会账；只有合投账可以互查（%s）" % ("尚无合投" if not joint else "请写明查「总会合投账」"))

HUBU_AUDIT_RE = re.compile(r"(户部|%s).{0,8}(查|清查|稽|审|盘|核).{0,8}(总会|皇产)|(总会|皇产).{0,6}账.{0,6}(交|归|由).{0,2}户部")
def audit_block(sim, w, edict):
    """旨意文字里的「户部查总会账」：无合投或未指明合投账 → 返回拒因（圣裁：户部不共管总会账，只合投账可互查）。"""
    hb = next((r["name"] for r in w.get("roster", []) if r["post"] == "户部"), "顾惜珠")
    rx = re.compile(HUBU_AUDIT_RE.pattern.replace("%s", re.escape(hb)))
    if not rx.search(edict or ""): return None
    joint = [h for h in w["zh"]["holders"] if h["who"] != "内帑"]
    if joint and w["zh"]["rule"]["joint_audit"] and "合投" in edict: return None
    return "户部不共管总会账；只有合投账可以互查（%s）" % ("尚无合投" if not joint else "请写明查「总会合投账」")

def _jq(w, prov):
    p = w["prov"].get(prov) or w["prov"]["其余诸省"]
    return 0.7 + p["min"] / 200.0
def rent_of(w, s):
    z = w["zh"]; R = z["rule"]; lease = next((l for l in z["leases"] if l["asset"] == s["id"]), None); jq = _jq(w, s.get("prov", "北直隶"))
    if s.get("src") == "10/25清单":  # 清单资产：只按亩租（mu_rent，未定=0）收；不按估值×收益率，免得一纸清单凭空生银
        base = 0.0 if (s.get("abm") and w.get("abm") and R["zh_frac"] > 0) else s.get("mu", 0) * R["mu_rent"]  # ABM 庄田切租：接口留空，待清单
    else: base = s.get("val", 0) * R["yield"]  # 竞拍置产（已实付估值）：按收益率
    if lease: return (lease["base"] + lease["share"] * base * jq) / 36.0
    return base * jq / 36.0

def _tick_cos_annual(sim, w, notes):
    cos = w.get("cos")
    if not cos: return
    z = w.get("zh")
    if not z: return
    y_sh = cos.get("y_shock", {})
    co_div_total = 0.0
    for c in cos.get("list", []):
        if c.get("status") != "在营": continue
        sec = c["sector"]
        s_def = CO_SECTORS.get(sec)
        if not s_def: continue
        seed_str = "%s|%s|co|%s" % (w.get("seed", 0), w["turn"], c["id"])
        rng = random.Random(seed_str)
        tot_shock = 0.0
        for sh_name, sh_info in CO_SHOCKS.items():
            cnt = y_sh.get(sh_name, 0)
            if cnt > 0 and sec in sh_info:
                tot_shock += sh_info[sec] * (cnt / 36.0)
        prof = rng.gauss(s_def["mu"], s_def["sigma"]) + tot_shock
        crisis = rng.random() < CO_CRISIS_P.get(sec, 0.0)
        if crisis: prof += CO_CRISIS_HIT
        init_val = float(CO_SIZES.get(c.get("size", "中"), 50.0))
        val = float(c["val"])
        loss_run = int(c.get("loss_run", 0))
        if prof >= 0:
            d_total = val * prof * s_def["payout"]
            val *= (1.0 + prof * (1.0 - s_def["payout"]))
            loss_run = 0
            for stk in z.get("stakes", []):
                if stk["co"] == c["id"] and stk["pct"] > 0:
                    chamber_div = r1(d_total * (stk["pct"] / 100.0))
                    if chamber_div > 0:
                        z["cash"] = r1(z["cash"] + chamber_div)
                        stk["div_acc"] = r1(stk.get("div_acc", 0.0) + chamber_div)
                        _led(w, "co_div", chamber_div, "商号分红 %s %s（持股%g%%）" % (c["id"], c["name"], stk["pct"]))
                        co_div_total = r1(co_div_total + chamber_div)
        else:
            val *= (1.0 + prof * CO_LOSS_AMP)
            loss_run = (loss_run + 1) if prof < CO_BANKRUPT_LOSS_THR else 0
        dead = (crisis and rng.random() < CO_CRISIS_DEAD) or \
               (loss_run > CO_BANKRUPT_LOSS_RUN) or \
               (val < init_val * CO_BANKRUPT_VAL and rng.random() < CO_BANKRUPT_P)
        if dead:
            c["status"] = "倒闭"
            c["loss_run"] = loss_run
            recover_ratio = rng.uniform(*CO_RECOVER)
            total_recover = r1(val * recover_ratio)
            c["val"] = 0.0
            chamber_rec_total = 0.0
            rem_stakes = []
            for stk in z.get("stakes", []):
                if stk["co"] == c["id"]:
                    ch_rec = r1(total_recover * (stk["pct"] / 100.0))
                    if ch_rec > 0:
                        z["cash"] = r1(z["cash"] + ch_rec)
                        _led(w, "co_divest", ch_rec, "商号倒闭清算回款 %s %s（持股%g%%）" % (c["id"], c["name"], stk["pct"]))
                        chamber_rec_total = r1(chamber_rec_total + ch_rec)
                    loss = r1(ch_rec - stk["cost"])
                    for b in ("q", "y", "all"):
                        z["acc"][b]["co_loss"] = r1(z["acc"][b].get("co_loss", 0) + loss)
                else:
                    rem_stakes.append(stk)
            z["stakes"] = rem_stakes
            hist_msg = "第%d旬：倒闭清算（残值%.1f万两）" % (w["turn"], total_recover)
            c.setdefault("hist", []).append(hist_msg)
            if len(c["hist"]) > 12: del c["hist"][:-12]
            notes.append("商号倒闭清算：%s %s（%s·%s，残值%.1f万两%s）" % (
                c["id"], c["name"], c["prov"], c["sector"], total_recover,
                ("，总会回款%.1f万两" % chamber_rec_total) if chamber_rec_total > 0 else ""))
        else:
            c["val"] = r1(max(0.1, val))
            c["loss_run"] = loss_run
            if prof >= 0:
                hist_msg = "第%d旬：年结利润率%+0.1f%%，估值%.1f万两" % (w["turn"], prof * 100, c["val"])
            else:
                hist_msg = "第%d旬：年结亏损%+0.1f%%，估值%.1f万两" % (w["turn"], prof * 100, c["val"])
            c.setdefault("hist", []).append(hist_msg)
            if len(c["hist"]) > 12: del c["hist"][:-12]
    cos["y_shock"] = {}
    if co_div_total > 0:
        notes.append("总会商号分红：得银%.1f万两" % co_div_total)

def tick(sim, w, dice, notes):
    """每旬：租入 → 管理费 → 在办推进 → 租约到期 → 季结 → 年结三分。不新掷主骰；暗标出事用本旬骰。"""
    z = w["zh"]; R = z["rule"]
    if "cos" in w:
        cos = w["cos"]
        y_sh = cos.setdefault("y_shock", {})
        if bool(w.get("flags", {}).get("zai")):
            y_sh["灾荒"] = y_sh.get("灾荒", 0) + 1
        if w.get("wokou", 0) >= SHOCK_WOKOU_THR:
            y_sh["倭患"] = y_sh.get("倭患", 0) + 1
        if w.get("beilu", 0) >= SHOCK_BEILU_THR:
            y_sh["北虏"] = y_sh.get("北虏", 0) + 1
        if w.get("minxin", 60) <= SHOCK_MINXIN_THR:
            y_sh["民心"] = y_sh.get("民心", 0) + 1
    fr = z.setdefault("frac", {"rent": 0.0, "fee": 0.0})  # 不足一钱（0.1 万两）的零头结转下旬，不丢不凭空
    fr["rent"] += sum(rent_of(w, s) for s in z["assets"]); rent = int(fr["rent"] * 10 + 1e-9) / 10.0; fr["rent"] = round(fr["rent"] - rent, 6)
    if rent: z["cash"] = r1(z["cash"] + rent); _led(w, "rent", rent, "租入")
    fr["fee"] += sum(s.get("val", 0) for s in z["assets"] if s.get("src") != "10/25清单") * R["fee"] / 36.0; fee = int(fr["fee"] * 10 + 1e-9) / 10.0
    if fee:
        f = r1(min(fee, max(0.0, z["cash"]))); fr["fee"] = round(fr["fee"] - f, 6); z["cash"] = r1(z["cash"] - f); _led(w, "cost", -f, "管理费")
    for q in list(z["pipe"]):
        q["p"] = min(100, round(q["p"] + 100.0 / q["turns"] * (1 if q.get("open") else R["dark_speed"]), 1))
        if not q.get("open") and dice.r.random() < R["dark_risk"]:
            e = sim.new_ev(w, t="总会暗标弊案·" + q["name"], who=holder(w, post="都察院") or "温若兰", k="case", due=6, p=0, r=0, lv=14,
                           hits="neiwan", loot=0, src="zh")
            notes.append("总会暗标「%s」生弊，立案 %s" % (q["name"], e["id"]))
        if q["p"] >= 100:
            z["pipe"].remove(q); aid = "Z%02d" % z["nid"]; z["nid"] += 1
            z["assets"].append({"id": aid, "k": q["kind"], "name": q["name"], "prov": q["prov"], "mu": 0, "jian": 0, "val": q["need"],
                                "mode": "自营", "src": "竞拍", "abm": 0})
            notes.append("总会竞拍告成：%s %s（估值%.1f万两）" % (aid, q["name"], q["need"]))
    for l in list(z["leases"]):
        l["left"] -= 1
        if l["left"] <= 0: z["leases"].remove(l); notes.append("总会租约 %s 期满" % l["id"])
    t = w["turn"] + 1
    if t % 9 == 0:
        qr = z["acc"]["q"].get("rent", 0)
        if z["assets"] and qr > 0:
            notes.append("总会季账张榜：季租入%.1f万两" % qr)
            if R["q_min"] and w["prov"]["北直隶"]["min"] < 70: sim.eff(w, "min:北直隶", R["q_min"])
            sim.eff(w, "fac:neiwan", 1)
        z["acc"]["q"] = {}
    if t % 36 == 0:
        if "cos" in w:
            _tick_cos_annual(sim, w, notes)
        y = z["acc"]["y"]; s = r1(y.get("rent", 0) + y.get("cost", 0) + y.get("spend", 0) + y.get("co_div", 0) + y.get("co_divest_gain", 0) + y.get("co_loss", 0))
        sp = R["split"] or [None] * 3
        if s > 0 and None not in sp:
            pool = r1(min(s * sp[0], max(0.0, z["cash"]))); rs = r1(min(s * sp[2], max(0.0, z["cash"] - pool)))
            pn = next((h["pct"] for h in z["holders"] if h["who"] == "内帑"), 0) / 100.0
            div = r1(pool * pn); ext = r1(pool - div)  # 分红按股：内帑那份入内帑，外股那份付给合投股东（出账）
            z["cash"] = r1(z["cash"] - div - ext); w["nt"] = r1(w["nt"] + div); _led(w, "div", -div, "年结分红入内帑")
            if ext: _led(w, "div_ext", -ext, "年结分红付外股（%s）" % "、".join(h["who"] for h in z["holders"] if h["who"] != "内帑"))
            z["cash"] = r1(z["cash"] - rs); z["reserve"] = r1(z["reserve"] + rs)  # 内部转储备，不入流水合计
            z.setdefault("to_res", 0.0); z["to_res"] = r1(z["to_res"] + rs)
            if div and R["div_neiwan"]: sim.eff(w, "fac:neiwan", R["div_neiwan"])
            notes.append("总会年结：盈余%.1f万两，分红内帑%.1f%s、转储备%.1f、再投资留%.1f" % (s, div, "、外股%.1f" % ext if ext else "", rs, r1(s - pool - rs)))
            if ext and R["joint_audit"]: notes.append("总会合投账：年底请户部派员同看（只此合投账可互查）")
        elif s <= 0 and (y.get("rent") or y.get("cost") or y.get("co_div") or y.get("co_divest_gain") or y.get("co_loss")):
            notes.append("总会年结：无盈余（%.1f万两），不分红" % s)
        z["acc"]["y"] = {}

def status_lines(w):
    X = []
    if "roster" in w:
        n1 = sum(1 for r in w["roster"] if r.get("org") != "总会"); n2 = len(w["roster"]) - n1
        X.append("名册：朝廷%d人·总会%d人（人事决议%d次）" % (n1, n2, len(w.get("roster_hist", []))))
    z = w.get("zh")
    if z:
        rent = sum(rent_of(w, s) for s in z["assets"]); sp = z["rule"]["split"]
        nxt = (w["turn"] // 36 + 1) * 36
        X.append("总会 银%.1f 储%.1f 粮%.0f · 资产%d处 · 旬租入%.1f · 在办%d · 下次分红：第%d旬（%s）" % (
            z["cash"], z["reserve"], z["grain"], len(z["assets"]), rent, len(z["pipe"]), nxt,
            "三分 %s" % "/".join("%g" % (x * 10) for x in sp) if sp and None not in sp else "三分待定"))
    if "cos" in w:
        cos = w["cos"]
        n_co = len(cos.get("list", [])); n_alive = sum(1 for c in cos.get("list", []) if c.get("status") == "在营")
        n_stk = len(w.get("zh", {}).get("stakes", [])) if w.get("zh") else 0
        X.append("商号：在营%d家·倒闭%d家 · 总会参股%d家" % (n_alive, n_co - n_alive, n_stk))
    return X
def month_view(w):
    z = w["zh"]; q = z["acc"]["q"]
    return {"银库": z["cash"], "储备": z["reserve"], "本季": q, "资产": len(z["assets"]), "在办": len(z["pipe"])}

# ---------------- Z1/Z3 总会命令（只登记、不推进回合；有备份，可 undo） ----------------
def _num(v, what, lo=0.0, hi=1e6):
    try: x = float(str(v).replace("万两", "").replace("万", ""))
    except (TypeError, ValueError): _fail("%s须为数" % what)
    if x != x or not lo <= x <= hi: _fail("%s须在 %g–%g" % (what, lo, hi))
    return x
def cmd_zh(sim, st, a):
    w = st.load(); op = a.op or "show"; args = a.args or []
    if op == "show":
        print(json.dumps(w.get("zh") or {"总会": "功能关（sim.py zh on --by … 开启）"}, ensure_ascii=False, indent=1)); return
    if op == "co" and args and args[0] == "show":
        if not w.get("zh"): _fail("总会功能关（先 sim.py zh on --by …）")
        if "cos" not in w:
            print(json.dumps({"商号": "未开启商号名册（sim.py zh co on --by … 开启）"}, ensure_ascii=False, indent=1)); return
        cos = w["cos"]; z = w["zh"]
        out = {
            "商号数": len(cos.get("list", [])),
            "名册": cos.get("list", []),
            "持股": z.get("stakes", []),
            "在营": sum(1 for c in cos.get("list", []) if c.get("status") == "在营"),
            "倒闭": sum(1 for c in cos.get("list", []) if c.get("status") == "倒闭"),
        }
        print(json.dumps(out, ensure_ascii=False, indent=1)); return
    if op == "rule" and (not args or args[0] == "list"):
        z = w.get("zh") or new_zh()
        print(json.dumps({k: {"值": z["rule"].get(k), "说明": v[3]} for k, v in RULE_SPEC.items()}, ensure_ascii=False, indent=1)); return
    by = _need_by(a)
    ev = sim.ev_mod(); ev.begin(st, w); c_id = ev.cmd_step(w, who="皇上", note="zh " + op + ((" " + args[0]) if args else ""))
    with ev.step(w, "edict", who="皇上", cause=[c_id], note="总会 " + op):
        if op == "on":
            if w.get("zh"): _fail("总会已开")
            w["zh"] = w.pop("zh_saved", None) or new_zh(); made = materialize(sim, w); added = []
            for s in NEW_STAFF:
                if s["name"] not in {r["name"] for r in w["roster"]}:
                    w["roster"].append(dict(s, since=w["turn"], by="圣裁 2026-10-22 10:13 第5条")); w["loy"][s["name"]] = list(sim.DEFAULT_LOY); added.append(s["name"])
            if added: w["roster_hist"].append({"t": w["turn"], "op": "add", "names": added, "by": "圣裁 2026-10-22 10:13 第5条", "moved": []})
            msg = "总会入引擎（开）" + ("；名册入档" if made else "") + ("；%s 进名册" % "、".join(added) if added else "")
        elif op == "off":
            if not w.get("zh"): _fail("总会本未开")
            w["zh_saved"] = w.pop("zh"); msg = "总会出引擎（关；账本存于 zh_saved，zh on 复原）"
        else:
            if not w.get("zh"): _fail("总会功能关（先 sim.py zh on --by …）")
            z = w["zh"]; R = z["rule"]
            if op == "inject":
                if len(args) != 1: _fail("用法：zh inject 数额 --by …")
                amt = r1(_num(args[0], "注资数额", 0.1, 1e5))
                if amt > w["nt"] + 1e-9: _fail("内帑只余%.1f万两，不足注资%.1f" % (w["nt"], amt))
                w["nt"] = r1(w["nt"] - amt); z["cash"] = r1(z["cash"] + amt); _led(w, "xfer_in", amt, "内帑注资（%s）" % by)
                z["holders"] = z["holders"] or [{"who": "内帑", "pct": 100}]
                msg = "内帑注资总会%.1f万两（不算动内帑，内廷不扣）" % amt
            elif op == "bid":
                if len(args) != 1 or a.need is None: _fail("用法：zh bid 名称 --need 数额 [--prov 省] [--kind 货栈|铺面|码头地|仓房] [--open] --by …")
                cio = holder(w, fen="CIO")
                if not cio: _fail("名册无总会 CIO（看地、估价、竞拍），不能竞拍置产")
                need = r1(_num(a.need, "竞拍数额", 0.5, 1e4))
                if need > z["cash"] + 1e-9: _fail("总会银库只余%.1f万两，不足竞拍%.1f" % (z["cash"], need))
                sign = cosigner(sim, w) if need >= R["big"] else None
                if need >= R["big"] and not sign: _fail("大额（≥%g万两）须总裁加签，名册无总裁" % R["big"])
                prov = a.prov or "北直隶"
                if prov not in sim.PROVS: _fail("省名只有：" + "、".join(sim.PROVS))
                z["cash"] = r1(z["cash"] - need); _led(w, "capex", -need, "竞拍置产 %s%s" % (args[0], "（%s加签）" % sign if sign else ""))
                qid = "Q%02d" % z["nid"]; z["nid"] += 1
                z["pipe"].append({"id": qid, "k": "竞拍", "by": cio, "name": args[0][:12], "kind": a.kind or "货栈", "prov": prov, "need": need,
                                  "p": 0, "turns": int(a.turns or R["bid_turns"]), "open": 1 if a.open else 0})
                msg = "%s 竞拍置产 %s %s（%.1f万两%s，%s）" % (cio, qid, args[0], need, "，%s加签" % sign if sign else "", "张榜" if a.open else "暗标")
            elif op == "sell":
                if len(args) != 1 or a.need is None: _fail("用法：zh sell 股数(%%) --need 价银 --who 认购人 --by …")
                coo = holder(w, fen="COO")
                if not coo: _fail("名册无总会 COO（招租、卖股），不能卖股")
                pct = _num(args[0], "股数（%）", 1, 49); nt_pct = next((h["pct"] for h in z["holders"] if h["who"] == "内帑"), 0)
                if nt_pct - pct < 51: _fail("内帑须保留过半股份（产权与股份保留，10/18 旨）；现 %g%%" % nt_pct)
                book = z["cash"] + z["reserve"] + sum(s.get("val", 0) for s in z["assets"] if s.get("src") != "10/25清单")
                lo, hi = book * pct / 100 * 0.5, book * pct / 100 * 1.5
                price = r1(_num(a.need, "卖股价银", 0.1, 1e5))
                if not lo <= price <= hi: _fail("卖股价须在账面×股数的 0.5–1.5 倍（%.1f–%.1f 万两），免得凭空作价" % (lo, hi))
                who = a.who or "外廷合投"
                for h in z["holders"]:
                    if h["who"] == "内帑": h["pct"] = round(h["pct"] - pct, 3)
                h = next((x for x in z["holders"] if x["who"] == who), None)
                if h: h["pct"] = round(h["pct"] + pct, 3)
                else: z["holders"].append({"who": who, "pct": pct})
                z["cash"] = r1(z["cash"] + price); _led(w, "sale", price, "卖股%g%%与%s（张榜）" % (pct, who))
                if "外廷" in who or "合投" in who: sim.eff(w, "fac:neige", 1); sim.eff(w, "fac:neiwan", -1)
                msg = "%s 主持卖股 %g%% 与 %s，得银%.1f万两（内帑余股 %g%%）" % (coo, pct, who, price, nt_pct - pct)
            elif op == "post":
                q = next((x for x in z["pipe"] if args and x["id"] == args[0]), None)
                if not q: _fail("无此在办：%s" % (args[0] if args else ""))
                q["open"] = 1; msg = "%s %s 张榜" % (q["id"], q["name"])
            elif op == "lease":
                s = next((x for x in z["assets"] if args and x["id"] == args[0]), None)
                if not s: _fail("无此资产：%s" % (args[0] if args else ""))
                if any(l["asset"] == s["id"] for l in z["leases"]): _fail("%s 已有租约" % s["id"])
                base = r1(_num(a.base or 0, "底租（年）", 0, max(0.0, s.get("val", 0)) * R["lease_cap"]))
                share = _num(a.share or 0, "分成", 0, R["share_cap"])
                lid = "L%02d" % z["nid"]; z["nid"] += 1
                z["leases"].append({"id": lid, "asset": s["id"], "who": a.who or "商行", "base": base, "share": share, "left": int(a.turns or 36), "good": 1})
                s["mode"] = "租"; msg = "%s %s 招租与%s：底租%.1f万两/年+分成%g（%d旬）" % (lid, s["name"], a.who or "商行", base, share, int(a.turns or 36))
            elif op == "rule":
                if len(args) != 3 or args[0] != "set": _fail("用法：zh rule set 键 值 --by \"董事会决议出处\"；zh rule list")
                k, v = args[1], args[2]
                if k not in RULE_SPEC: _fail("无此参数：%s（可用：%s）" % (k, "、".join(RULE_SPEC)))
                d, lo, hi, _ = RULE_SPEC[k]
                if k == "split":
                    try: x = [float(t) for t in v.replace("/", ",").split(",")]
                    except ValueError: _fail("split 须为三个数，如 0.4,0.4,0.2")
                    if len(x) != 3 or any(t < 0 for t in x) or abs(sum(x) - 1) > 1e-6: _fail("split 须为三个非负数且和为 1")
                elif v in ("null", "none", "未定"): x = None
                else:
                    x = _num(v, k, lo, hi)
                    if isinstance(d, int) or k == "audit_month": x = int(x)
                old = R.get(k); R[k] = x; z["rule_log"].append({"t": w["turn"], "k": k, "old": old, "new": x, "by": by})
                msg = "总会规矩 %s：%s → %s" % (k, json.dumps(old), json.dumps(x))
            elif op == "load":
                if len(args) != 1: _fail("用法：zh load 清单.json --by …")
                try: L = json.load(open(args[0], encoding="utf-8"))
                except (OSError, ValueError) as e: _fail("清单读不出：%s" % e)
                L = L.get("assets", L) if isinstance(L, dict) else L
                if not isinstance(L, list): _fail("清单须为资产列表")
                keep = [s for s in z["assets"] if s.get("src") != "10/25清单"]; new = []
                for i, s in enumerate(L):
                    if not isinstance(s, dict) or not s.get("name"): _fail("第%d项缺名称" % (i + 1))
                    prov = s.get("prov") or "其余诸省"
                    if prov not in sim.PROVS: prov = "其余诸省"
                    vals = {f: _num(s.get(f, 0) or 0, "%s.%s" % (s["name"], f), 0, 1e5) for f in ("mu", "jian", "val")}
                    new.append({"id": "Z%02d" % (z["nid"] + i), "k": s.get("k") or "皇庄", "name": str(s["name"])[:16], "prov": prov, "mu": vals["mu"],
                                "jian": vals["jian"], "val": vals["val"], "mode": s.get("mode") or "佃", "src": "10/25清单", "abm": 1 if s.get("abm") else 0})
                z["nid"] += len(new); z["assets"] = keep + new
                msg = "清单入账：%d 处（替换旧清单项）" % len(new)
            elif op == "co":
                if not args: _fail("用法：zh co on|show|invest|divest")
                sub = args[0]
                if sub == "on":
                    if "cos" in w: _fail("商号名册已开")
                    w["cos"] = {
                        "v": 1,
                        "list": make_seed_cos(w["turn"]),
                        "nid": 11,
                        "y_shock": {}
                    }
                    z.setdefault("stakes", [])
                    msg = "商号名册入档（预设 10 家）"
                elif sub == "invest":
                    if "cos" not in w: _fail("商号名册未开（先 sim.py zh co on --by …）")
                    if len(args) != 3: _fail("用法：zh co invest <商号id> <股数%> --by …")
                    cid = args[1]
                    c = next((x for x in w["cos"]["list"] if x["id"] == cid or x["name"] == cid), None)
                    if not c: _fail("无此商号：%s" % cid)
                    if c.get("status") == "倒闭": _fail("该商号已倒闭，不得投资")
                    pct = _num(args[2], "股数（%）", 1, 49)
                    held = sum(s["pct"] for s in z.get("stakes", []) if s["co"] == c["id"])
                    if held + pct > 49 + 1e-9:
                        _fail("总持股上限 49%%（不控股）；现持 %g%%，加购 %g%% 超限" % (held, pct))
                    price = r1(c["val"] * pct / 100.0 * CO_BUY)
                    if price > z["cash"] + 1e-9:
                        _fail("总会银库只余%.1f万两，不足投资%.1f" % (z["cash"], price))
                    cio = holder(w, fen="CIO")
                    if not cio: _fail("名册无总会 CIO（看地、估价、竞拍），不能投资商号")
                    sign = cosigner(sim, w) if price >= R["big"] else None
                    if price >= R["big"] and not sign:
                        _fail("大额（≥%g万两）须总裁加签，名册无总裁" % R["big"])
                    z["cash"] = r1(z["cash"] - price)
                    _led(w, "co_invest", -price, "投资商号 %s %s %g%%（%.1f万两%s）" % (c["id"], c["name"], pct, price, "，%s加签" % sign if sign else ""))
                    stk = next((s for s in z.setdefault("stakes", []) if s["co"] == c["id"]), None)
                    if stk:
                        stk["pct"] = round(stk["pct"] + pct, 3)
                        stk["cost"] = r1(stk["cost"] + price)
                    else:
                        z["stakes"].append({"co": c["id"], "pct": pct, "cost": price, "since": w["turn"], "div_acc": 0.0})
                    msg = "%s 投资商号 %s %s %g%%（%.1f万两%s）" % (cio, c["id"], c["name"], pct, price, "，%s加签" % sign if sign else "")
                elif sub == "divest":
                    if "cos" not in w: _fail("商号名册未开（先 sim.py zh co on --by …）")
                    if len(args) != 3: _fail("用法：zh co divest <商号id> <股数%> --by …")
                    cid = args[1]
                    c = next((x for x in w["cos"]["list"] if x["id"] == cid or x["name"] == cid), None)
                    if not c: _fail("无此商号：%s" % cid)
                    stk = next((s for s in z.get("stakes", []) if s["co"] == c["id"]), None)
                    if not stk or stk["pct"] <= 0: _fail("总会未持有 %s 股份" % c["name"])
                    pct = _num(args[2], "股数（%）", 0.1, 100)
                    if pct > stk["pct"] + 1e-9:
                        _fail("总会持股仅 %g%%，不足撤资 %g%%" % (stk["pct"], pct))
                    cio = holder(w, fen="CIO")
                    if not cio: _fail("名册无总会 CIO，不能撤资商号")
                    proceed = r1(c["val"] * pct / 100.0 * CO_SELL)
                    z["cash"] = r1(z["cash"] + proceed)
                    _led(w, "co_divest", proceed, "撤资商号 %s %s %g%%（得银%.1f万两）" % (c["id"], c["name"], pct, proceed))
                    cost_drop = r1(stk["cost"] * (pct / stk["pct"]))
                    gain = r1(proceed - cost_drop)
                    for b in ("q", "y", "all"):
                        z["acc"][b]["co_divest_gain"] = r1(z["acc"][b].get("co_divest_gain", 0) + gain)
                    stk["pct"] = round(stk["pct"] - pct, 3)
                    stk["cost"] = r1(max(0.0, stk["cost"] - cost_drop))
                    if stk["pct"] <= 1e-6:
                        z["stakes"].remove(stk)
                    msg = "%s 撤资商号 %s %s %g%%，得银%.1f万两（余股 %g%%）" % (
                        cio, c["id"], c["name"], pct, proceed, stk["pct"] if stk in z["stakes"] else 0)
                else:
                    _fail("zh co 子命令：on|show|invest|divest")
            else:
                _fail("zh 子命令：show|on|off|inject|bid|post|lease|sell|rule|load|co")
    st.save(w)
    st.append_log("- R%d %s｜总会：%s（据：%s）" % (w["turn"], w["date"], msg, by))
    out = {"回合": w["turn"], "总会": msg}
    if w.get("zh"): out.update({"银库": w["zh"]["cash"], "储备": w["zh"]["reserve"], "内帑": w["nt"]})
    print(json.dumps(out, ensure_ascii=False, indent=1))

def add_parsers(sp):
    p = sp.add_parser("roster", help="名册（人事动态化）：list|init|add|replace|remove；改动须 --by 决议出处")
    p.add_argument("op", choices=["list", "init", "add", "replace", "remove", "sync"]); p.add_argument("names", nargs="*")
    p.add_argument("--post"); p.add_argument("--fac"); p.add_argument("--org", choices=["朝廷", "总会"]); p.add_argument("--fen"); p.add_argument("--by")
    p = sp.add_parser("zh", help="内帑皇产总会：show|on|off|inject|bid|post|lease|rule|load|co；改动须 --by 决议出处")
    p.add_argument("op", nargs="?", choices=["show", "on", "off", "inject", "bid", "post", "lease", "sell", "rule", "load", "co"]); p.add_argument("args", nargs="*")
    p.add_argument("--by"); p.add_argument("--need"); p.add_argument("--prov"); p.add_argument("--kind"); p.add_argument("--turns", type=int)
    p.add_argument("--open", action="store_true"); p.add_argument("--who"); p.add_argument("--base"); p.add_argument("--share")
