"""A1–A4 自动推进（存档有 auto 键才生效；无则一概不导入本模块）。
节奏、时间、叫醒上限、便宜行事额度、留中时限、事件分级阈值、事件路由表 —— 全部是存档参数（w["auto"]["cfg"] / ["route"]），
用 `auto set 键 值 --by` / `auto route set 类 … --by` 改，记 log 与 cfg_log；不写死在程序里。
收件箱 inbox/、会商 huishang/、ticks.jsonl 在存档目录、不进 world.json（undo 撤不掉；undo 时给被撤旬的记录追加 void）。"""
import json, os, re, sys, time, datetime, shlex, shutil, subprocess, tempfile, copy

# ---------------- 参数（初值即皇上 10:50 所定六条） ----------------
# 键: (初值, 下限, 上限, 说明)；None 上下限=不限；列表/文本类另有校验
CFG_SPEC = {
    "cadence": ("day", None, None, "推进节律：day=每天一槽（槽名 YYYY-MM-DD）；slots=每天按 tick_slots 数槽（槽名 YYYY-MM-DD@早 / YYYY-MM-DD@12:00）"),
    "tick_slots": (["早", "12:00", "19:00"], None, None, "cadence=slots 时每天的推进槽：早=魏芷凝现有早间 routine；其余 HH:MM（cadence=day 时不用）"),
    "xun_per_tick": (1, 1, 3, "每次 tick 推几旬（1=每天一旬 R1；3=每次一月）"),
    "every_days": (1, 1, 7, "几天推一次（1=每天；2=隔天 R3）"),
    "time": ("19:00", None, None, "推进时刻（魏芷凝晚间 routine 跑 tick 的时刻；tick 本身不看钟）"),
    "dispatch_slots": (["早", "12:00"], None, None, "只派单不推进（dispatch）的时刻：早=魏芷凝现有早间 routine；其余 HH:MM"),
    "dispatch_per_run": (2, 0, 10, "每次 dispatch 最多叫醒几人（与 tick 共用每天上限 wake_per_day）"),
    "skip_if_edict": (1, 0, 1, "当天已下过旨（回合已被旨意推进）就不空推"),
    "edict_by_prefixes": (["圣谕", "圣裁", "旨"], None, None, "skip_if_edict 也算：上次推进后起居注里「（据：…）」出处以此开头的条目（如 zh/人事/qi 的 --by 圣谕）；董事会决议等不算；自动推进参数改动、期约账（qi add/done/extend/set）不算；空表=只算 act/open"),
    "wake_per_xun": (2, 0, 10, "每旬最多叫醒几人（不算魏芷凝）"),
    "wake_per_tick": (0, 0, 10, "每次 tick 最多叫醒几人（0=按 wake_per_xun×旬数，旧法）"),
    "wake_per_day": (3, 0, 48, "每个真实日最多叫醒几人（不算魏芷凝）"),
    "wake_person_per_day": (1, 1, 24, "同一人每个真实日至多叫醒几次（1=同人同日并成一次，旧法；每次 tick 内总是并成一次）"),
    "piao_wake_per_day": (1, 0, 24, "首辅票拟每天最多叫醒几次"),
    "dedup_turns": (3, 0, 36, "同一事项同一级别几旬内只通知一次"),
    "duty_item": (10.0, 0, 100, "便宜行事：每条上限（万两）"),
    "duty_xun_org": (10.0, 0, 100, "便宜行事：每旬每衙门上限（万两）"),
    "duty_month": (50.0, 0, 500, "便宜行事：全朝每月上限（万两）"),
    "duty_tc_floor": (100.0, 0, 1000, "便宜行事：太仓低于此数即停（万两）"),
    "duty_grain_item": (10.0, 0, 100, "便宜行事赈灾：每条粮上限（万石）"),
    "duty_per_xun": (2, 0, 10, "便宜行事：每旬最多结算几条"),
    "liuzhong_turns": (2, 1, 36, "司礼监留中几旬后自动呈御前"),
    "zou_stall_turns": (3, 1, 36, "上奏几旬未票拟/批红即自动呈御前"),
    "zou_due": (6, 1, 36, "呈到御前后的圣裁期限（旬）"),
    "zou_per_xun": (2, 1, 20, "每旬最多新进几件上奏（超出顺延到下一旬，按先后）"),
    "deadline_mode": ("xun", None, None, "期限按什么数：xun=按旬（旧法）；ticks=按 tick 次数（每次 tick 推几旬，期限只走一格：留中/上奏停滞/会商/去重 ×xun_per_tick 旬，案·待圣裁·灾·扰边的余旬每次 tick 只减一）"),
    "zou_merge": (1, 0, 1, "同类上奏合并成一件（1=合并：同类且尚在待票拟或顺延中者并入；0=不合并）"),
    "hui_max": (3, 2, 6, "会商最多几人（含主办）"),
    "hui_turns": (3, 1, 36, "会商最长几旬，到期未结即作「会商未决」上奏"),
    "inbox_lines": (8, 1, 50, "inbox 每次最多显示几条"),
    "lock_wait": (60, 1, 600, "等锁最多几秒"),
    "zai_up_min": (40, 0, 100, "灾：该省民心低于此数升会商（2 级）"),
    "dang_up": (80, 0, 100, "党争弹章：党争 ≥ 此数升会商"),
    "rebel_up": (70, 0, 100, "民变/叛乱：势 ≥ 此数升上奏（3 级）"),
    "abm_price": (1.5, 1.0, 5.0, "ABM：粮价达本价几倍即通知户部"),
    "abm_hu": (100, 1, 100000, "ABM：卖田/投献/逃亡/饿死 ≥ 几户即上报"),
    "abm_grain": (1.0, 0, 100, "ABM：宣大军粮缺 > 几万石即通知兵部"),
    "abm_once_turns": (3, 0, 36, "ABM 同省同类几旬内只发一次"),
    "tingyi_warn": (1, 0, 3, "廷议余几旬时上奏提醒"),
    "piao_posts": (["首辅·内阁", "次辅·内阁"], None, None, "可票拟的职务"),
    "bots_extra": ([], None, None, "名册新人中已有 bot 者（其余新人只记录、抄送司礼监）"),
    "nobot_posts": ([], None, None, "这些职掌的事只记录、抄送司礼监、不叫醒（职掌空缺或暂不叫醒者；如 言官）"),
    "unit_heads": ({"总会": "总裁", "朝廷": "首辅", "后宫": "贵妃"}, None, None, "各所属的首长（按名册 分管/职务 含此字样找人）；人事重叠等交首长定夺"),
    "duty_allow": ({"户部": ["赈灾"], "兵部": ["出兵"], "工部": ["拨款"], "@主办": ["拨款"]}, None, None, "便宜行事：衙门→可办的类（@主办=在办工程的主办可续拨）"),
}
# 事件路由表：类 → 主办衙门 lead、协办 co、级 lvl、升级后 up（级）与 up_co；
# lead/co 写衙门或职掌，不写人名；@who=该事项主办，@被劾=被劾者，@E06=E06 的主办
ROUTE0 = {
    "灾": {"lead": "户部", "co": [], "lvl": 1, "up": 2, "up_co": ["内阁"], "up_by": "zai_up_min"},
    "灾未赈": {"lead": "户部", "co": ["都察院"], "lvl": 1},
    "虏": {"lead": "兵部", "co": ["户部"], "lvl": 1},
    "扰边未应": {"lead": "兵部", "co": [], "lvl": 0},
    "倭": {"lead": "兵部", "co": ["@E06"], "lvl": 1},
    "党": {"lead": "@被劾", "co": ["都察院"], "lvl": 0, "up": 2, "up_lead": "内阁", "up_co": ["都察院"], "up_by": "dang_up"},
    "贪工": {"lead": "都察院", "co": ["@who"], "lvl": 1},
    "贪库": {"lead": "户部", "co": [], "lvl": 0},
    "逆破": {"lead": "锦衣卫", "co": [], "lvl": 0},
    "逆起": {"lead": "兵部", "co": ["锦衣卫", "内阁"], "lvl": 2, "up": 3, "up_by": "rebel_up"},
    "丰": {"lead": "户部", "co": [], "lvl": 0},
    "入寇": {"lead": "兵部", "co": ["户部"], "lvl": 2},
    "欠饷": {"lead": "户部", "co": ["兵部", "内阁"], "lvl": 3},
    "民变": {"lead": "兵部", "co": ["户部"], "lvl": 2, "up": 3, "up_by": "rebel_up"},
    "民变散": {"lead": "兵部", "co": [], "lvl": 0},
    "逾期": {"lead": "@who", "co": [], "lvl": 1},
    "搁置": {"lead": "@who", "co": ["户部"], "lvl": 0},
    "久悬了结": {"lead": "司礼监", "co": [], "lvl": 0},
    "告成": {"lead": "@who", "co": [], "lvl": 0},
    "开放停罢": {"lead": "@who", "co": ["户部"], "lvl": 0},
    "廷议将废": {"lead": "司礼监", "co": ["内阁"], "lvl": 3},
    "粮价": {"lead": "户部", "co": [], "lvl": 1},
    "饿死": {"lead": "户部", "co": [], "lvl": 1},
    "卖田": {"lead": "户部", "co": ["吏部"], "lvl": 0},
    "军粮": {"lead": "兵部", "co": ["户部"], "lvl": 1},
    "月账": {"lead": "户部", "co": ["淑妃"], "lvl": 0},
    "总会": {"lead": "总会", "co": ["都察院"], "lvl": 1},
    "留中逾期": {"lead": "司礼监", "co": [], "lvl": 0},
    "期到": {"lead": "@qi", "co": [], "lvl": 1},
    "期逾": {"lead": "@qi", "co": [], "lvl": 1},
    "期呈": {"lead": "@qi", "co": [], "lvl": 1},
}
LVL_CN = {0: "只记录", 1: "通知主办", 2: "会商", 3: "上奏等圣裁"}

class AutoError(Exception):
    pass
def _fail(msg, code=3):
    print(json.dumps({"错误": msg}, ensure_ascii=False)); sys.exit(code)
PRESETS = {
    "tri": {"cadence": "slots", "tick_slots": ["早", "12:00", "19:00"], "xun_per_tick": 3, "wake_per_tick": 2, "wake_per_day": 6, "wake_person_per_day": 2,
            "piao_wake_per_day": 3, "deadline_mode": "ticks", "dispatch_slots": []},
    "daily": {"cadence": "day", "tick_slots": ["早", "12:00", "19:00"], "xun_per_tick": 1, "wake_per_tick": 0, "wake_per_day": 3, "wake_person_per_day": 1,
              "piao_wake_per_day": 1, "deadline_mode": "xun", "dispatch_slots": ["早", "12:00"]},
}
DL_KINDS = ("case", "decide")  # deadline_mode=ticks：每次 tick 只减一格余旬的事项类（另有 灾/扰边 旗标）；工程、政令、民变照旬走
MAX_CATCH_UP_XUN = 90  # J9：单次/窗口离线补算最大旬数上限（约一月 30 日或三个月 90 旬）
def _need_by(a):
    if not (getattr(a, "by", None) or "").strip(): _fail("须带 --by \"出处\"（圣裁/旨意/董事会决议）")
    return a.by.strip()
def _now():
    x = os.environ.get("XCHAO_NOW")  # 只供测试模拟时钟（YYYY-MM-DDTHH:MM:SS）；正式运行不设
    return datetime.datetime.fromisoformat(x) if x else datetime.datetime.now()
def today(): return _now().date().isoformat()
def now(): return _now().isoformat(timespec="seconds")
def _dlx(w):
    """deadline_mode=ticks 时 旬计时阈值的倍数（=xun_per_tick）；xun 模式为 1。"""
    C = w["auto"]["cfg"]
    return int(C.get("xun_per_tick", 1)) if C.get("deadline_mode", "xun") == "ticks" else 1
def _slots(L):
    """tick_slots → 一天内的先后次序（早 最先，其余按 HH:MM）。"""
    return sorted(dict.fromkeys(L), key=lambda x: "" if x == "早" else x)

def new_auto():
    return {"cfg": {k: copy.deepcopy(v[0]) for k, v in CFG_SPEC.items()}, "route": copy.deepcopy(ROUTE0), "cfg_log": [],
            "queue": [], "spent": {}, "seen": {}, "woke": {}, "defer": [], "hui": {}, "hn": 1, "last_adv": None, "last_kind": None}

# ---------------- 锁 ----------------
_LOCK = {}
def lock(st, w=None):
    if "fd" in _LOCK: return
    import fcntl
    wait = (w or {}).get("auto", {}).get("cfg", {}).get("lock_wait", 60)
    fd = os.open(os.path.join(st.dir, ".auto.lock"), os.O_CREAT | os.O_RDWR, 0o644); t0 = time.time()
    while True:
        try: fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB); break
        except OSError:
            if time.time() - t0 > wait: os.close(fd); _fail("自动推进锁被占用超过 %d 秒，请稍后再试" % wait, 4)
            time.sleep(0.2)
    _LOCK["fd"] = fd
def unlock():
    fd = _LOCK.pop("fd", None)
    if fd is not None:
        import fcntl
        fcntl.flock(fd, fcntl.LOCK_UN); os.close(fd)

# ---------------- 找人 ----------------
def _holder(sim, w, post):
    R = sim.roster_map(w)
    if post == "总会":
        if "roster" in w:
            n = next((r["name"] for r in w["roster"] if r.get("org") == "总会" and r.get("fen") == "总裁"), None)
            if n: return n
        return next((k for k, v in R.items() if "总会" in v[0]), None)
    if post == "内阁": post = "首辅"
    if post == "淑妃":
        return next((k for k, v in R.items() if "淑妃" in v[0]), None) or (next((r["name"] for r in w.get("roster", []) if r.get("fen") == "CFO"), None))
    ex = next((k for k, v in R.items() if v[0] == post), None)
    return ex or next((k for k, v in R.items() if post in v[0]), None)
def resolve(sim, w, who):
    """人名/衙门 → 现任人名；去职者 → 同职接任者；找不到 → None。"""
    if not who or who == "皇上": return None
    R = sim.roster_map(w); who = str(who).split("/")[0]
    if who in R: return who
    if who in sim.ROSTER:  # 去职的旧人：按其原职找接任者
        return _holder(sim, w, sim.ROSTER[who][0])
    return _holder(sim, w, who)
def has_bot(sim, w, name):
    np = w["auto"]["cfg"].get("nobot_posts") or []
    if np and sim.roster_map(w).get(name, ("",))[0] in np: return False
    row = next((r for r in w.get("roster") or [] if r["name"] == name), None)
    if row is not None and "bot" in row:  # roster sync 写入：有 bot_id 者可叫醒，无则只记录
        return bool(row["bot"]) or name in w["auto"]["cfg"].get("bots_extra", [])
    return name in sim.ROSTER or name in w["auto"]["cfg"].get("bots_extra", [])

# ---------------- 事件抽取（只读结算结果，不改结算） ----------------
EV_NAME = {"水旱蝗灾": "灾", "北虏扰边": "虏", "倭寇犯浙闽": "倭", "党争弹章": "党", "贪墨案发": "贪", "宗藩边将谋逆苗头": "逆", "丰年商税畅旺": "丰"}
NOTE_RX = [("灾未赈", re.compile(r"^(\S+?)灾荒未赈")), ("扰边未应", re.compile(r"^北虏扰边未应")),
           ("久悬了结", re.compile(r"^(E\d+) .*圣意久悬")), ("搁置", re.compile(r"^(E\d+) .*(久悬不决，不了了之|工程搁置)")),
           ("逾期", re.compile(r"^(E\d+) .* 逾期$")), ("告成", re.compile(r"^(E\d+) .* 告成$")), ("告成", re.compile(r"^(E\d+) 追赃")),
           ("民变散", re.compile(r"^(E\d+) .*(从乱者渐散|民变平息)")), ("民变", re.compile(r"^(E\d+) .*势极，攻陷州县")),
           ("民变", re.compile(r"民变蔓延 (E\d+)|起事 (E\d+)")), ("开放停罢", re.compile(r"^(E\d+) .*(停罢|期满)$")),
           ("总会", re.compile(r"^总会(暗标|年结|合投账)"))]
def extract(sim, w, res):
    """本旬结果 → 事件列表 [{kind, key, ref, text, prov, who}]。"""
    out = []; ev = res.get("随机事件") or {}; k = EV_NAME.get(ev.get("事件"))
    gx = ev.get("后果", "")
    if k == "灾": out.append({"kind": "灾", "key": "灾·" + ev.get("省", ""), "prov": ev.get("省"), "text": "%s水旱蝗灾：%s" % (ev.get("省", ""), gx)})
    elif k == "虏": out.append({"kind": "虏", "key": "虏", "text": "北虏扰边：" + gx})
    elif k == "倭": out.append({"kind": "倭", "key": "倭", "text": "倭寇犯浙闽：" + gx})
    elif k == "党": out.append({"kind": "党", "key": "党·" + ev.get("被劾", ""), "who": ev.get("被劾"), "text": "党争弹章：" + gx})
    elif k == "贪":
        m = re.match(r"(E\d+)", gx)
        out.append({"kind": "贪工", "key": "贪·" + m.group(1), "ref": m.group(1), "text": "贪墨：" + gx} if m else {"kind": "贪库", "key": "贪库", "text": "贪墨：" + gx})
    elif k == "逆":
        m = re.search(r"(E\d+)", gx)
        out.append({"kind": "逆起", "key": "逆·" + m.group(1), "ref": m.group(1), "text": "谋逆：" + gx} if m else {"kind": "逆破", "key": "逆破", "text": "谋逆苗头：" + gx})
    elif k == "丰": out.append({"kind": "丰", "key": "丰", "text": "丰年：" + gx})
    for f in res.get("必发") or []:
        if f.startswith("北虏入寇"): out.append({"kind": "入寇", "key": "入寇", "text": f})
        elif f.startswith("太仓亏空"): out.append({"kind": "欠饷", "key": "欠饷", "text": f})
        else:
            m = re.search(r"(E\d+)", f); out.append({"kind": "民变", "key": "民变·" + (m.group(1) if m else ""), "ref": m.group(1) if m else None, "text": f})
    for n in res.get("注") or []:
        for kind, rx in NOTE_RX:
            m = rx.search(n)
            if not m: continue
            ref = next((g for g in m.groups() if g and re.match(r"E\d+$", g)), None) if m.groups() else None
            key = "%s·%s" % (kind, ref or (m.group(1) if kind == "灾未赈" else n[:8]))
            out.append({"kind": kind, "key": key, "ref": ref, "text": n, "prov": m.group(1) if kind == "灾未赈" else None}); break
    so = w.get("soc") or {}; C = w["auto"]["cfg"]
    for r in (so.get("因") or []) if w.get("abm") else []:
        m = re.match(r"(\S+?)第\d+县粮价([\d.]+)倍", r)
        if m and float(m.group(2)) >= C["abm_price"]: out.append({"kind": "粮价", "key": "粮价·" + m.group(1), "abm": 1, "text": r}); continue
        m = re.match(r"(\S+?)(卖田|投献|逃亡|饿死减口)(\d+)户", r)
        if m and int(m.group(3)) >= C["abm_hu"]:
            kd = "饿死" if m.group(2) == "饿死减口" else "卖田"; out.append({"kind": kd, "key": "%s·%s" % (kd, m.group(1)), "abm": 1, "text": r}); continue
        m = re.match(r"宣大军粮缺([\d.]+)万石", r)
        if m and float(m.group(1)) > C["abm_grain"]: out.append({"kind": "军粮", "key": "军粮", "abm": 1, "text": r})
    for e in w["active"]:
        if e.get("src") == "open" and e.get("k") == "decide" and not e.get("sw") and e.get("due") == C["tingyi_warn"]:
            out.append({"kind": "廷议将废", "key": "廷议·" + e["id"], "ref": e["id"], "text": "%s %s 廷议余%d旬，不决渐废" % (e["id"], e["t"], e["due"])})
    for n in res.get("注") or []:  # 期约账（存档有 qi 才有此类注）
        m = re.match(r"^期(C\d+) .*?（([^（）]+)）(?: (将到期)|.*(呈御前)|.*(逾期))", n)
        if m:
            kd = "期到" if m.group(3) else ("期呈" if m.group(4) else "期逾")
            out.append({"kind": kd, "key": "期·%s·%s" % (m.group(1), kd), "who": m.group(2), "ref": None, "text": n})
    if res.get("月账"): out.append({"kind": "月账", "key": "月账·%s" % res["月账"].get("月"), "text": "月账：" + json.dumps(res["月账"], ensure_ascii=False)[:120]})
    return out

def _lvl_of(sim, w, ev, rt):
    C = w["auto"]["cfg"]; lvl = rt["lvl"]; up = False; ub = rt.get("up_by")
    if ub == "zai_up_min" and ev.get("prov") in w["prov"] and w["prov"][ev["prov"]]["min"] < C[ub]: up = True
    if ub == "dang_up" and w["dang"] >= C[ub]: up = True
    if ub == "rebel_up":
        e = sim.ev_by_id(w, ev["ref"]) if ev.get("ref") else None
        if (e and e.get("s", 0) >= C[ub]) or "攻陷" in ev.get("text", ""): up = True
    return (rt.get("up", lvl), True) if up else (lvl, False)

def route(sim, w, evs, t):
    """事件 → 收件箱记录（含 wake 候选）。去重：同 key 同级 dedup_turns 内只通知一次（升级则再通知）。"""
    A = w["auto"]; C = A["cfg"]; wei = sim.wei_name(w); recs = []
    for ev in evs:
        rt = A["route"].get(ev["kind"]) or (ROUTE0.get(ev["kind"]) if ev["kind"].startswith("期") else None)  # 期约类：旧档路由表无此类，取初值
        if not rt: continue
        lvl, up = _lvl_of(sim, w, ev, rt)
        lead_s = rt.get("up_lead", rt["lead"]) if up else rt["lead"]; co_s = rt.get("up_co", rt["co"]) if up else rt["co"]
        def who_of(s):
            if s == "@who":
                e = sim.ev_by_id(w, ev["ref"]) if ev.get("ref") else None
                wh = (e or {}).get("who") or ev.get("who")
                return wei if wh == "皇上" else resolve(sim, w, wh)  # 待圣裁之事：归司礼监（呈御前）
            if s in ("@被劾", "@qi"): return resolve(sim, w, ev.get("who"))
            if s.startswith("@E"):
                e = sim.ev_by_id(w, s[1:]); return resolve(sim, w, (e or {}).get("who"))
            return resolve(sim, w, s)
        lead = who_of(lead_s); orphan = lead is None
        if orphan: lead = wei
        co = [x for x in (who_of(s) for s in co_s) if x and x != lead]
        if ev.get("abm"):
            last = A["seen"].get(ev["key"])
            if last and t - last[0] < C["abm_once_turns"] * _dlx(w): continue
        last = A["seen"].get(ev["key"]); wake = lvl >= 1
        if last and t - last[0] < C["dedup_turns"] * _dlx(w) and lvl <= last[1]: wake = False
        A["seen"][ev["key"]] = [t, max(lvl, last[1]) if (last and not wake) else lvl]
        nobot = lead is not None and not has_bot(sim, w, lead)
        if nobot: wake = False
        role = sim.roster_map(w).get(lead, ("司礼监",))[0] if lead else "司礼监"
        rec = {"id": "R%d·%s" % (t, ev["key"]), "t": t, "date": w["date"], "lvl": lvl, "kind": ev["kind"], "to": lead, "role": role, "co": co,
               "cc": [wei] if (wei and lvl >= 1 and lead != wei) else [], "text": ev["text"][:160], "refs": [ev["ref"]] if ev.get("ref") else [],
               "wake": wake and lead != wei}
        if orphan: rec["无主"] = 1
        if nobot: rec["无bot"] = 1; rec["cc"] = [wei] if wei and lead != wei else []
        recs.append(rec)
    A["seen"] = {k: v for k, v in A["seen"].items() if t - v[0] < 36 * _dlx(w)}
    return recs

def unit_head(sim, w, org):
    """所属 → 首长（auto 参数 unit_heads：按名册 分管/职务 含该字样找人）；找不到返回 None。"""
    key = ((w.get("auto") or {}).get("cfg") or {}).get("unit_heads", CFG_SPEC["unit_heads"][0]).get(org)
    if not key: return None
    for r in w.get("roster") or []:
        if key in (r.get("fen") or "") or key in r["post"]: return r["name"]
    return None
def pick_wakes(sim, w, cands, day, nxun, per_run=None):
    """候选 [(name, lvl, id, kind)] → 本次叫醒名单（每旬/每天上限，同人同日合并，超出顺延到 defer）。"""
    A = w["auto"]; C = A["cfg"]; wei = sim.wei_name(w)
    woke = A["woke"].setdefault(day, {"n": [], "piao": 0})
    A["woke"] = {d: v for d, v in A["woke"].items() if d >= (datetime.date.fromisoformat(day) - datetime.timedelta(days=7)).isoformat()} if re.match(r"\d{4}-\d\d-\d\d$", day) else A["woke"]
    cands = sorted(cands, key=lambda c: -c[1]); out = []; defer = []; per_xun = C["wake_per_xun"] * max(1, nxun) if per_run is None else per_run
    if per_run is None and int(C.get("wake_per_tick", 0)) > 0: per_xun = int(C["wake_per_tick"])
    for name, lvl, rid, kind in cands:
        if not name or name == wei: continue
        if name in out or woke["n"].count(name) >= int(C.get("wake_person_per_day", 1)): continue  # 同人同次并一；同人同日至多 wake_person_per_day 次
        if kind == "piao" and woke["piao"] >= C["piao_wake_per_day"]: defer.append({"to": name, "lvl": lvl, "id": rid, "kind": kind}); continue
        if len(out) >= per_xun or len(woke["n"]) + len(out) >= C["wake_per_day"]:
            defer.append({"to": name, "lvl": lvl, "id": rid, "kind": kind}); continue
        out.append(name)
        if kind == "piao": woke["piao"] += 1
    woke["n"] += out
    return out, defer

def renshi_overlap(sim, st, w, a_name, b_name, duty, by):
    """名册同步发现职掌重叠：生成待定人事事项，交所属首长（unit_heads），抄送司礼监，入顺延待叫。返回 (rec 或 None, 说明)。"""
    A = w["auto"]; rs = A.setdefault("renshi", [])
    if any(x["open"] and {x["a"], x["b"]} == {a_name, b_name} for x in rs): return None, "已有未结"
    R = {r["name"]: r for r in w["roster"]}; ra, rb = R[a_name], R[b_name]; org = ra.get("org")
    head = unit_head(sim, w, org); wei = sim.wei_name(w); to = head or wei
    title = (A["cfg"].get("unit_heads", CFG_SPEC["unit_heads"][0]).get(org, "首长") if head else "司礼监（%s无首长，代为转呈）" % org)
    def desc(r): return "%s，%s" % (r["post"], (r.get("fen") or r["post"]).split("：")[0])
    text = ("人事待定：%s（%s）与 %s（%s）职掌重叠（%s）。请%s %s定夺：可自行以董事会决议处置——留任／改任／调任／去职，"
            "用现有 sim.py roster replace|remove|add 命令执行并带 --by \"董事会决议 …\"；或上奏皇上议处（sim.py zou --who %s --kind 人事 --text …）。"
            "未定之前 %s 留在名册、职务不变。") % (a_name, desc(ra), b_name, desc(rb), duty, title, to, to, b_name)
    rid = "R%d·人事重叠·%s·%s" % (w["turn"], a_name, b_name)
    rec = {"id": rid, "t": w["turn"], "date": w["date"], "lvl": 2, "kind": "人事重叠", "to": to, "role": R.get(to, {}).get("post", "司礼监"), "co": [],
           "cc": [wei] if wei and wei != to else [], "text": text, "refs": [a_name, b_name], "wake": bool(to and to != wei and has_bot(sim, w, to))}
    if not head: rec["无主"] = 1
    rs.append({"id": rid, "a": a_name, "b": b_name, "duty": duty, "head": to, "t": w["turn"], "open": 1, "by": by})
    if rec["wake"]: A["defer"].append({"to": to, "lvl": 2, "id": rid, "kind": "人事重叠"})
    return rec, "交 %s" % to
def renshi_close(w, dup):
    """重叠已不在（一方去职/改任）→ 事项自结。dup = 现存重叠对集合。"""
    out = []
    for x in (w.get("auto") or {}).get("renshi", []):
        if x["open"] and frozenset((x["a"], x["b"])) not in dup: x["open"] = 0; x["closed_t"] = w["turn"]; out.append(x["id"])
    return out

# ---------------- 收件箱文件 ----------------
def _ibdir(st): return os.path.join(st.dir, "inbox")
def write_inbox(st, recs):
    d = _ibdir(st); os.makedirs(d, exist_ok=True)
    for r in recs:
        names = [r["to"]] + list(r.get("co") or []) + list(r.get("cc") or [])
        for n in dict.fromkeys(x for x in names if x):
            p = os.path.join(d, "%s.jsonl" % n)
            seen = set()
            if os.path.exists(p):
                for l in open(p, encoding="utf-8"):
                    try: seen.add(json.loads(l).get("id"))
                    except ValueError: pass
            if r["id"] in seen: continue
            with open(p, "a", encoding="utf-8") as f: f.write(json.dumps(dict(r, 身份="主办" if n == r["to"] else ("协办" if n in (r.get("co") or []) else "抄送")), ensure_ascii=False) + "\n")
def void_after(st, turn):
    d = _ibdir(st)
    if not os.path.isdir(d): return 0
    n = 0
    for fn in os.listdir(d):
        if not fn.endswith(".jsonl"): continue
        p = os.path.join(d, fn); ids = []; voided = set()
        for l in open(p, encoding="utf-8"):
            try: o = json.loads(l)
            except ValueError: continue
            if o.get("void"): voided.add(o["void"])
            elif o.get("t", -1) > turn and o.get("id"): ids.append(o["id"])
        new = [i for i in dict.fromkeys(ids) if i not in voided]
        if new:
            with open(p, "a", encoding="utf-8") as f:
                for i in new: f.write(json.dumps({"void": i, "at": now()}, ensure_ascii=False) + "\n")
            n += len(new)
    return n
def write_digest(st, w, lines):
    d = _ibdir(st); os.makedirs(d, exist_ok=True)
    with open(os.path.join(d, "_旬摘.md"), "w", encoding="utf-8") as f: f.write("\n".join(lines[:8]) + "\n")

# ---------------- 便宜行事（先办后奏） ----------------
def _month(t): return t // 3
def _spent(A, t):
    s = A["spent"]
    if s.get("m") != _month(t): s.clear(); s.update({"m": _month(t), "all": 0.0, "xun": {}})
    return s
def run_duties(sim, w, notes, seedbase):
    """推进开头：按序结算排队的便宜行事（每旬至多 duty_per_xun 条；各用自己的骰子）。"""
    A = w["auto"]; C = A["cfg"]; done = []
    ev = sim.ev_mod()
    for i, q in enumerate(list(A["queue"])[:int(C["duty_per_xun"])]):
        seed = "%s|%d|duty|%d" % (seedbase, w["turn"], i)
        with ev.step(w, "duty", who=q["who"], seed=seed, note="便宜行事：" + q["type"]) as d_ev:
            A["queue"].remove(q)
            if w["tc"] < C["duty_tc_floor"]:
                notes.append("便宜行事停办：太仓%.1f万两低于%g万两（%s %s）" % (w["tc"], C["duty_tc_floor"], q["who"], q["type"])); continue
            argv = ["act", "--type", q["type"], "--actor", q["who"], "--src", "太仓"] + sum(([f, str(q[k])] for f, k in (("--target", "target"), ("--amount", "amount"), ("--grain", "grain"), ("--need", "need")) if q.get(k) is not None), [])
            ns = sim.build_parser().parse_args(argv)
            dice = sim.Dice(seed); dn = []
            d_ev.dice_obj = dice
            try:
                j, wei, e = sim.HANDLERS[q["type"]](w, ns, dice, dn)
            except SystemExit as ex:
                notes.append("便宜行事未行：%s %s（%s）" % (q["who"], q["type"], ex.code)); continue
            notes.append("便宜行事（先办后奏）：%s %s %s %s万两 d20=%d 合%d vs DC%d %s%s" % (q["who"], q["type"], q.get("target") or "", q.get("amount") or 0,
                         j["d20"], j["合计"], j["DC"], j["结果"], ("；" + "；".join(dn)) if dn else ""))
            done.append(q)
    return done

def cmd_duty(sim, st, a):
    w = st.load()
    if not w.get("auto"): _fail("自动推进未开（sim.py auto on --by …）")
    lock(st, w); w = st.load(); A = w["auto"]; C = A["cfg"]; R = sim.roster_map(w)
    who = a.who
    if who not in R: _fail("名册无 %s" % who)
    post = R[who][0]; typ = a.type
    allow = C["duty_allow"]; ok = typ in allow.get(post, []) or any(typ in v for k, v in allow.items() if k != "@主办" and k in post)
    tgt = a.target; e = sim.ev_by_id(w, tgt) if tgt and sim.is_eid(tgt) else None
    if typ == "拨款":
        if not e or e.get("k") != "project": _fail("便宜行事只许续拨已立项工程（--target E编号）；新立工程请上奏")
        if not ok and "拨款" in allow.get("@主办", []) and str(e.get("who", "")).split("/")[0] == who: ok = True
    if not ok: _fail("%s（%s）不得便宜行事「%s」；可办：%s；其余请上奏 zou" % (who, post, typ, json.dumps(allow, ensure_ascii=False)))
    if typ == "出兵":
        if tgt not in ("北虏", "倭寇"): _fail("便宜行事出兵只许应援北虏、倭寇（平叛请上奏）")
        if a.troops is not None: _fail("便宜行事出兵只用默认兵数（北虏3万、倭寇1万）；加兵请上奏")
    if typ == "赈灾" and tgt not in w["prov"]: _fail("赈灾 --target 须为省名")
    amt = float(a.amount or 0); gr = float(a.grain or 0)
    if amt < 0 or gr < 0: _fail("数额不得为负")
    if amt > C["duty_item"]: _fail("便宜行事每条不超过%g万两（本条%g）；超出请上奏" % (C["duty_item"], amt))
    if gr > C["duty_grain_item"]: _fail("便宜行事每条粮不超过%g万石" % C["duty_grain_item"])
    if w["tc"] < C["duty_tc_floor"]: _fail("太仓%.1f万两低于%g万两，便宜行事停办；请上奏" % (w["tc"], C["duty_tc_floor"]))
    ev = sim.ev_mod(); ev.begin(st, w); c_id = ev.cmd_step(w, who=who, note="duty " + typ, k="duty")
    with ev.step(w, "edict", who=who, cause=[c_id], note="便宜行事排队：" + typ):
        s = _spent(A, w["turn"]); xk = "%d·%s" % (w["turn"], post)
        if s["xun"].get(xk, 0) + amt > C["duty_xun_org"]: _fail("%s本旬便宜行事已%g万两，再加%g超每旬每衙门%g万两" % (post, s["xun"].get(xk, 0), amt, C["duty_xun_org"]))
        if s["all"] + amt > C["duty_month"]: _fail("全朝本月便宜行事已%g万两，再加%g超%g万两" % (s["all"], amt, C["duty_month"]))
        if len(A["queue"]) >= C["duty_per_xun"]: _fail("本旬便宜行事已排%d条（上限%d）" % (len(A["queue"]), C["duty_per_xun"]))
        q = {"who": who, "post": post, "type": typ, "target": tgt, "amount": amt or None, "grain": gr or None, "t": w["turn"], "text": a.text or ""}
        if typ == "拨款": q["need"] = None
        A["queue"].append(q); s["xun"][xk] = s["xun"].get(xk, 0) + amt; s["all"] = s["all"] + amt
    st.save(w); st.append_log("- R%d %s｜便宜行事排队：%s（%s）%s %s %s万两%s（下一次推进时结算，先办后奏）" % (w["turn"], w["date"], who, post, typ, tgt or "", amt, ("，粮%g万石" % gr) if gr else ""))
    unlock()
    print(json.dumps({"回合": w["turn"], "便宜行事": q, "本月已用": s["all"], "排队": len(A["queue"])}, ensure_ascii=False, indent=1))

# ---------------- 上奏 / 票拟 / 批红 ----------------
def _trial(sim, st, plan):
    """拟办命令先在存档副本上试算：不合规当场报错。"""
    try: argv = shlex.split(plan)
    except ValueError: _fail("--plan 写法不合法")
    if not argv or argv[0] not in ("act", "open"): _fail("--plan 只能是 act … 或 open --plan … 命令")
    if any(x == "--world" or x.startswith("--world=") or x == "--seed" for x in argv): _fail("--plan 不得指定 --world/--seed")
    if argv[0] == "open" and ("--confirm" in argv or "--veto" in argv or (len(argv) > 1 and argv[1] in ("on", "off"))): _fail("--plan 不得是开关或准驳")
    d = tempfile.mkdtemp(prefix="zou-")
    try:
        for f in ("world.json", "abm_state.npz"):
            if os.path.exists(os.path.join(st.dir, f)): shutil.copy2(os.path.join(st.dir, f), d)
        wd = json.load(open(os.path.join(d, "world.json"), encoding="utf-8")); wd.pop("auto", None)
        json.dump(wd, open(os.path.join(d, "world.json"), "w", encoding="utf-8"), ensure_ascii=False)
        p = subprocess.run([sys.executable, os.path.join(sim.HERE, "sim.py"), "--world", os.path.join(d, "world.json")] + argv, capture_output=True, text=True, timeout=300)
    finally: shutil.rmtree(d, ignore_errors=True)
    if p.returncode != 0:
        msg = (p.stdout + p.stderr).strip().splitlines()[-1:] or ["不合规"]
        _fail("拟办命令试算不合规：%s" % msg[0][:160])
    return argv

def zou_present(sim, w, e, tag):
    e["who"] = "皇上"; e["stage"] = "待圣裁"; e["due"] = int(w["auto"]["cfg"]["zou_due"]); e["tag"] = tag
def zou_timers(sim, w, notes):
    C = dict(w["auto"]["cfg"]); t = w["turn"]; m = _dlx(w)
    for k in ("liuzhong_turns", "zou_stall_turns", "hui_turns"): C[k] = C[k] * m
    zou_release(sim, w, notes)
    for e in w["active"]:
        if e.get("src") != "zou" or e.get("stage") == "待圣裁": continue
        if e.get("stage") == "留中" and t - e.get("lz", t) >= C["liuzhong_turns"]:
            zou_present(sim, w, e, "留中逾期"); notes.append("%s %s 留中%d旬逾期，自动呈御前" % (e["id"], e["t"], C["liuzhong_turns"]))
        elif e.get("stage") in ("待票拟", "待批红") and t - e.get("t0", t) >= C["zou_stall_turns"]:
            zou_present(sim, w, e, e["stage"] + "逾期"); notes.append("%s %s %s逾%d旬，自动呈御前" % (e["id"], e["t"], e["stage"], C["zou_stall_turns"]))
    for hid, h in list(w["auto"]["hui"].items()):
        if h.get("open") and t - h["t0"] >= C["hui_turns"]:
            h["open"] = 0; how, e = zou_gate(sim, w, h["lead"], "会商未决：" + h.get("ref", hid), None, hui=hid)
            notes.append("会商 %s 满%d旬未结，作「会商未决」上奏（%s %s）" % (hid, C["hui_turns"], how, e.get("id", "下一旬")))
_RID = re.compile(r"R\d+·([^\s·：:，,；;）)]+)")
def zou_kind(kind, text, hui=None):
    """上奏的「类」：--kind 明写者为准；否则取奏文里所引收件箱事项（R12·民变·浙江 → 民变）；会商未决自成一类；都没有则不归类、不合并。"""
    if kind: return kind.strip()
    if hui: return "会商未决"
    m = _RID.search(text or "")
    return m.group(1) if m else None
def _zcfg(w, k): return w["auto"]["cfg"].get(k, CFG_SPEC[k][0])
def zou_gate(sim, w, who, text, plan, kind=None, hui=None):
    """所有上奏的总闸：同类合并 → 每旬上限 → 新立。返回 (状态, 事项或排队记录)。状态：新立/并入/顺延。"""
    A = w["auto"]; t = w["turn"]; zq = A.setdefault("zq", []); zn = A.setdefault("zn", {})
    kd = zou_kind(kind, text, hui)
    item = {"who": who, "text": text[:300], "plan": plan, "kind": kd, "hui": hui, "t": t}
    if kd and int(_zcfg(w, "zou_merge")):
        e = next((e for e in w["active"] if e.get("src") == "zou" and e.get("kind") == kd and e.get("stage") == "待票拟"
                  and not (plan and e.get("plan"))), None)
        if e:
            e.setdefault("merged", []).append({k: item[k] for k in ("who", "text", "plan", "t")})
            e["text"] = (e["text"] + "；又%s奏：%s" % (who, text))[:600]
            if plan and not e.get("plan"): e["plan"] = plan; e["by"] = who
            e["t"] = ("奏·%s（并%d）" % (kd, 1 + len(e["merged"])))[:14]
            return "并入", e
        q = next((q for q in zq if q.get("kind") == kd and not (plan and q.get("plan"))), None)
        if q:
            q.setdefault("merged", []).append({k: item[k] for k in ("who", "text", "plan", "t")})
            if plan and not q.get("plan"): q["plan"] = plan; q["who"] = who
            return "并入顺延", q
    if zn.get(str(t), 0) >= int(_zcfg(w, "zou_per_xun")):
        zq.append(item); return "顺延", item
    zn[str(t)] = zn.get(str(t), 0) + 1
    for k in [k for k in zn if int(k) < t - 36]: zn.pop(k)
    e = _new_zou(sim, w, who, text, plan, hui=hui)
    if kd: e["kind"] = kd
    return "新立", e
def zou_release(sim, w, notes):
    """新一旬开头：顺延的上奏按先后放行，至多 zou_per_xun 件。"""
    zq = w["auto"].get("zq") or []
    while zq and w["auto"].setdefault("zn", {}).get(str(w["turn"]), 0) < int(_zcfg(w, "zou_per_xun")):
        q = zq.pop(0); w["auto"]["zn"][str(w["turn"])] = w["auto"]["zn"].get(str(w["turn"]), 0) + 1
        text = q["text"] + "".join("；又%s奏：%s" % (m["who"], m["text"]) for m in q.get("merged", []))
        e = _new_zou(sim, w, q["who"], text, q.get("plan"), hui=q.get("hui"))
        if q.get("kind"): e["kind"] = q["kind"]
        if q.get("merged"): e["merged"] = q["merged"]; e["t"] = ("奏·%s（并%d）" % (q["kind"], 1 + len(q["merged"])))[:14]
        notes.append("E上奏顺延放行 %s %s（第%d回合所奏）" % (e["id"], e["t"], q["t"]))
    if zq: notes.append("E上奏仍顺延 %d 件（每旬上限 %d）" % (len(zq), int(_zcfg(w, "zou_per_xun"))))
def _new_zou(sim, w, who, text, plan, hui=None):
    e = sim.new_ev(w, t=("奏·" + text)[:14], who="内阁", k="decide", src="zou", by=who, text=text[:300], plan=plan, stage="待票拟",
                   t0=w["turn"], due=int(w["auto"]["cfg"]["zou_due"]) + int(w["auto"]["cfg"]["zou_stall_turns"]), p=0, r=0)
    if hui: e["hui"] = hui
    fs = next((x for x in (_holder(sim, w, p) for p in w["auto"]["cfg"]["piao_posts"]) if x), None)
    if fs: w["auto"]["defer"].append({"to": fs, "lvl": 3, "id": e["id"], "kind": "piao"})
    return e

def _ev_zou(sim, w, eid):
    e = sim.ev_by_id(w, eid)
    if not e or e.get("src") != "zou": _fail("无此上奏：%s" % eid)
    return e

def cmd_zou(sim, st, a):
    w = st.load()
    if not w.get("auto"): _fail("自动推进未开（sim.py auto on --by …）")
    lock(st, w); w = st.load(); R = sim.roster_map(w)
    ev = sim.ev_mod()
    if a.confirm or a.veto:  # 皇上准驳（play「准 E12」「驳 E12」本地走这里）
        e = _ev_zou(sim, w, a.confirm or a.veto)
        if a.veto:
            ev.begin(st, w); c_id = ev.cmd_step(w, who="皇上", note="zou --veto " + e["id"], k="cmd")
            with ev.step(w, "edict", who="皇上", cause=[c_id], note="驳奏 " + e["id"]):
                w["active"].remove(e); w["auto"]["last_kind"] = "zou_veto"
            st.save(w)
            st.append_log("- R%d %s｜驳奏 %s %s（%s 所奏；不推进）" % (w["turn"], w["date"], e["id"], e["t"], e["by"])); unlock()
            print("已驳：%s %s（不推进回合，undo 可复原）" % (e["id"], e["t"])); return
        if not e.get("plan"):
            ev.begin(st, w); c_id = ev.cmd_step(w, who="皇上", note="zou --confirm " + e["id"], k="cmd")
            with ev.step(w, "edict", who="皇上", cause=[c_id], note="准奏 " + e["id"]):
                w["active"].remove(e); w["auto"]["last_kind"] = "zou_ok"
            st.save(w)
            st.append_log("- R%d %s｜准奏 %s %s（无拟办命令，记准；不推进）" % (w["turn"], w["date"], e["id"], e["t"])); unlock()
            print("已准：%s %s（奏中无拟办命令，只记准；不推进回合）" % (e["id"], e["t"])); return
        argv = shlex.split(e["plan"]); unlock()
        if argv[0] == "act":
            if "--actor" in argv: argv[argv.index("--actor") + 1] = e["by"]
            else: argv += ["--actor", e["by"]]  # 准奏：原奏人主办
        _PENDING["remove"] = e["id"]; _PENDING["note"] = "准奏 %s" % e["id"]
        ns = sim.build_parser([argv[0]]).parse_args(["--world", st.path] + argv)
        (sim.cmd_act if argv[0] == "act" else sim.cmd_open)(st, ns); return
    who = a.who
    if who not in R: _fail("名册无 %s" % (who or ""))
    if not (a.text or "").strip(): _fail("须写奏文 --text")
    plan = None
    if a.plan:
        _trial(sim, st, a.plan); plan = a.plan
        w = st.load()
    ev.begin(st, w); c_id = ev.cmd_step(w, who=who, note="zou", k="zou")
    with ev.step(w, "edict", who=who, cause=[c_id], note="上奏"):
        how, e = zou_gate(sim, w, who, a.text.strip(), plan, kind=a.kind)
    eid = e.get("id"); st.save(w)
    if how == "新立": st.append_log("- R%d %s｜上奏 %s %s（%s%s）→ 待内阁票拟" % (w["turn"], w["date"], eid, e["t"], who, "；附拟办命令" if plan else ""))
    elif how == "并入": st.append_log("- R%d %s｜上奏并入 %s %s（%s 同类合并）" % (w["turn"], w["date"], eid, e["t"], who))
    else: st.append_log("- R%d %s｜上奏%s（%s；本旬已满 %d 件，下一旬放行）" % (w["turn"], w["date"], how, who, int(_zcfg(w, "zou_per_xun"))))
    unlock()
    print(json.dumps({"回合": w["turn"], "上奏": eid, "题": e.get("t") or ("奏·" + (e.get("kind") or e["text"]))[:14], "状态": {"新立": "待票拟", "并入": "并入同类 %s" % eid}.get(how, how + "到下一旬"),
                      "类": e.get("kind"), "拟办": plan}, ensure_ascii=False, indent=1))
_PENDING = {}
def pre_advance(sim, w):
    """act/open 读档之后：准奏的那件先销去（与本次结算同一份存档、同一次备份）。"""
    eid = _PENDING.pop("remove", None)
    if eid:
        e = sim.ev_by_id(w, eid)
        if e: w["active"].remove(e)

def cmd_piao(sim, st, a):
    w = st.load()
    if not w.get("auto"): _fail("自动推进未开")
    lock(st, w); w = st.load(); e = _ev_zou(sim, w, a.eid); R = sim.roster_map(w)
    if a.who not in R or R[a.who][0] not in w["auto"]["cfg"]["piao_posts"]: _fail("票拟须由 %s 为之" % "/".join(w["auto"]["cfg"]["piao_posts"]))
    if e.get("stage") != "待票拟": _fail("%s 现为「%s」，不在待票拟" % (e["id"], e.get("stage")))
    ev = sim.ev_mod(); ev.begin(st, w); c_id = ev.cmd_step(w, who=a.who, note="piao " + e["id"], k="cmd")
    with ev.step(w, "edict", who=a.who, cause=[c_id], note="票拟 " + e["id"]):
        e["piao"] = {"who": a.who, "text": a.text[:200], "t": w["turn"]}; e["stage"] = "待批红"; e["t0"] = w["turn"]
    st.save(w); st.append_log("- R%d %s｜票拟 %s：%s（%s）" % (w["turn"], w["date"], e["id"], a.text[:60], a.who)); unlock()
    print("已票拟：%s（待司礼监批红）" % e["id"])
def cmd_pihong(sim, st, a):
    w = st.load()
    if not w.get("auto"): _fail("自动推进未开")
    lock(st, w); w = st.load(); e = _ev_zou(sim, w, a.eid)
    if a.who != sim.wei_name(w): _fail("批红须由司礼监掌印（%s）为之" % sim.wei_name(w))
    if e.get("stage") != "待批红": _fail("%s 现为「%s」，须先票拟" % (e["id"], e.get("stage")))
    ev = sim.ev_mod(); ev.begin(st, w); c_id = ev.cmd_step(w, who=a.who, note="pihong " + e["id"], k="cmd")
    with ev.step(w, "edict", who=a.who, cause=[c_id], note="批红 " + e["id"]):
        e["pihong"] = {"who": a.who, "text": a.text[:200], "t": w["turn"]}
        if a.text.strip().startswith("留中"):
            e["stage"] = "留中"; e["lz"] = w["turn"]; msg = "留中（%d旬后自动呈御前）" % w["auto"]["cfg"]["liuzhong_turns"]
        else: zou_present(sim, w, e, "批红"); msg = "呈御前，待皇上准驳"
    st.save(w); st.append_log("- R%d %s｜批红 %s：%s（%s）→ %s" % (w["turn"], w["date"], e["id"], a.text[:60], a.who, msg)); unlock()
    print("已批红：%s，%s" % (e["id"], msg))

# ---------------- 回报 / 会商 / 收件箱 ----------------
def cmd_reply(sim, st, a):
    w = st.load()
    if not w.get("auto"): _fail("自动推进未开")
    if a.who not in sim.roster_map(w): _fail("名册无 %s" % a.who)
    if a.do == "转办" and (not a.to or a.to not in sim.roster_map(w)): _fail("转办须给 --to 名册中人")
    rec = {"reply": a.id, "who": a.who, "do": a.do, "text": (a.text or "")[:200], "t": w["turn"], "at": now()}
    write_raw(st, a.who, rec)
    if a.do == "转办":
        rid = "转·%s·%s" % (a.id, a.who)
        write_raw(st, a.to, {"id": rid, "t": w["turn"], "date": w["date"], "lvl": 1, "kind": "转办", "to": a.to, "co": [], "cc": [],
                             "text": "%s 转办 %s：%s" % (a.who, a.id, rec["text"]), "refs": [a.id], "wake": True})
        if has_bot(sim, w, a.to):  # 转办：叫接办者（入顺延，下一次 dispatch/tick 按上限叫）
            lock(st, w); w = st.load()
            ev = sim.ev_mod(); ev.begin(st, w); c_id = ev.cmd_step(w, who=a.who, note="reply 转办 " + a.id, k="cmd")
            with ev.step(w, "edict", who=a.who, cause=[c_id], note="转办 " + a.id):
                w["auto"]["defer"].append({"to": a.to, "lvl": 1, "id": rid, "kind": "转办"})
            st.save(w, backup=False); unlock()
    print("已回报：%s %s %s" % (a.id, a.do, a.who))
def write_raw(st, name, rec):
    d = _ibdir(st); os.makedirs(d, exist_ok=True)
    with open(os.path.join(d, "%s.jsonl" % name), "a", encoding="utf-8") as f: f.write(json.dumps(rec, ensure_ascii=False) + "\n")
def cmd_inbox(sim, st, a):
    w = st.load()
    if not w.get("auto"): _fail("自动推进未开")
    p = os.path.join(_ibdir(st), "%s.jsonl" % a.who); rp = os.path.join(_ibdir(st), ".read.json")
    rows = []
    if os.path.exists(p):
        void = set()
        L = [json.loads(l) for l in open(p, encoding="utf-8") if l.strip()]
        for o in L:
            if o.get("void"): void.add(o["void"])
        rows = [o for o in L if o.get("id") and o["id"] not in void]
    read = json.load(open(rp, encoding="utf-8")) if os.path.exists(rp) else {}
    mine = set(read.get(a.who, []))
    N = int(w["auto"]["cfg"]["inbox_lines"])
    if a.new: rows = [o for o in rows if o["id"] not in mine][:N]  # 未读：从最早的起，每次 N 条（可翻页）
    else: rows = rows[-N:]  # 默认：最近 N 条
    for o in rows:
        print("%s %s［%d级·%s·%s］%s%s" % ("·" if o["id"] in mine else "●", o["id"], o.get("lvl", 0), LVL_CN.get(o.get("lvl", 0), ""), o.get("身份", "主办"), o.get("text", ""),
                                         ("（协办：%s）" % "、".join(o["co"])) if o.get("co") else ""))
    if not rows: print("（无%s记录）" % ("新" if a.new else ""))
    read[a.who] = sorted(mine | {o["id"] for o in rows})
    os.makedirs(_ibdir(st), exist_ok=True); json.dump(read, open(rp, "w", encoding="utf-8"), ensure_ascii=False)
def cmd_hui(sim, st, a):
    w = st.load()
    if not w.get("auto"): _fail("自动推进未开")
    R = sim.roster_map(w); C = w["auto"]["cfg"]; d = os.path.join(st.dir, "huishang"); os.makedirs(d, exist_ok=True)
    ev = sim.ev_mod()
    if a.op == "open":
        if a.who not in R: _fail("名册无 %s" % a.who)
        co = [x for x in (a.co or "").replace("，", ",").split(",") if x]
        if any(x not in R for x in co): _fail("协办须为名册中人")
        if 1 + len(co) > C["hui_max"]: _fail("会商最多%d人（含主办）" % C["hui_max"])
        lock(st, w); w = st.load()
        ev.begin(st, w); c_id = ev.cmd_step(w, who=a.who, note="hui open", k="cmd")
        with ev.step(w, "edict", who=a.who, cause=[c_id], note="会商开"):
            A = w["auto"]; hid = "H%02d" % A["hn"]; A["hn"] += 1
            A["hui"][hid] = {"lead": a.who, "co": co, "t0": w["turn"], "ref": a.ref or "", "open": 1}
            lvl = max([o.get("lvl", 0) for o in _recs_by_id(st, a.who, a.ref)] or [0])
            for i, c in enumerate(co):
                write_raw(st, c, {"id": "会·%s·%s" % (hid, c), "t": w["turn"], "date": w["date"], "lvl": 2 if lvl >= 2 else 0, "kind": "会商", "to": c, "co": [], "cc": [],
                                  "text": "%s 开会商 %s（%s）：请 hui say %s 写意见" % (a.who, hid, a.ref or "", hid), "refs": [a.ref] if a.ref else [], "wake": False})
                if lvl >= 2 and i == 0: A["defer"].append({"to": c, "lvl": 2, "id": hid, "kind": "hui"})  # 有急：只叫第一位协办
        st.save(w); st.append_log("- R%d %s｜会商 %s 开：%s 主办，%s 协办（%s）" % (w["turn"], w["date"], hid, a.who, "、".join(co) or "无", a.ref or "")); unlock()
    else:
        h = w["auto"]["hui"].get(a.ref or "")
        if not h: _fail("无此会商：%s" % a.ref)
        if not h["open"]: _fail("会商 %s 已结" % a.ref)
        if a.who not in [h["lead"]] + h["co"]: _fail("%s 不在会商 %s 之列" % (a.who, a.ref))
        if a.op == "close":
            if a.who != h["lead"]: _fail("会商须由主办结")
            lock(st, w); w = st.load()
            ev.begin(st, w); c_id = ev.cmd_step(w, who=a.who, note="hui close " + str(a.ref), k="cmd")
            with ev.step(w, "edict", who=a.who, cause=[c_id], note="会商结 " + str(a.ref)):
                w["auto"]["hui"][a.ref]["open"] = 0
            st.save(w)
            st.append_log("- R%d %s｜会商 %s 结：%s" % (w["turn"], w["date"], a.ref, (a.text or "")[:80])); unlock()
    hid = a.ref if a.op != "open" else hid
    with open(os.path.join(d, "%s.jsonl" % hid), "a", encoding="utf-8") as f:
        f.write(json.dumps({"op": a.op, "who": a.who, "text": (a.text or "")[:300], "t": w["turn"], "at": now()}, ensure_ascii=False) + "\n")
    print("会商 %s：%s %s" % (hid, a.op, a.who))
def _recs_by_id(st, who, rid):
    p = os.path.join(_ibdir(st), "%s.jsonl" % who)
    if not rid or not os.path.exists(p): return []
    return [o for o in (json.loads(l) for l in open(p, encoding="utf-8") if l.strip()) if o.get("id") == rid]

# ---------------- 推进后：路由、计时、旬摘 ----------------
def post_advance(sim, st, w, res, kind):
    """act/open/tick 存档之前调用：记推进时刻、计时、路由事件入收件箱（叫醒顺延到 tick）。返回 (recs, cands)。"""
    A = w["auto"]; A["last_adv"] = {"date": today(), "turn": w["turn"], "at": now(), "kind": kind}; A["last_kind"] = kind
    tn = []; zou_timers(sim, w, tn)
    if tn: res.setdefault("注", []).extend(tn)
    recs = route(sim, w, extract(sim, w, dict(res, 注=res.get("注", []))), w["turn"])
    for r in recs:
        if r["wake"]: A["defer"].append({"to": r["to"], "lvl": r["lvl"], "id": r["id"], "kind": r["kind"]})
    return recs
def after_save(st, w, res, recs, wake=None):
    write_inbox(st, recs)
    zs = [e for e in w["active"] if e.get("src") == "zou"]
    L = ["【%s 旬摘】第%d回合（%s）" % (res.get("旬", w["date"]), w["turn"], {"tick": "空旬", "act": "旨意", "open": "开放旨意"}.get(w["auto"]["last_kind"], "")),
         "事：" + ("；".join("%s［%d级→%s%s］" % (r["kind"], r["lvl"], r["to"] or "无主", "·无bot" if r.get("无bot") else "") for r in recs) or "无")]
    if res.get("注"): L.append("注：" + "；".join(sorted((x for x in res["注"] if x.startswith(("便宜行事", "会商", "E", "期C")) or "留中" in x), key=lambda x: not x.startswith("期C")))[:200] or "—")
    L.append("待圣裁：" + ("、".join(res.get("待圣裁") or []) or "无"))
    if zs: L.append("奏：" + "；".join("%s %s〔%s%s〕" % (e["id"], e["t"], e.get("stage"), "·" + e["tag"] if e.get("tag") else "") for e in zs)[:200])
    L.append("唤醒：" + ("、".join(wake) if wake else (("（顺延至下一槽 tick）" if w["auto"]["cfg"].get("cadence", "day") == "slots" else "（顺延至 %s tick）" % w["auto"]["cfg"]["time"]) if w["auto"]["defer"] else "无")))
    if w["auto"]["defer"] and wake is not None: L.append("顺延：" + "、".join(dict.fromkeys(d["to"] for d in w["auto"]["defer"])))
    write_digest(st, w, L)
    unlock()

# ---------------- tick ----------------
def _ticks(st): return os.path.join(st.dir, "ticks.jsonl")
def _tick_done(st, slot):
    p = _ticks(st)
    if not os.path.exists(p): return None
    hit = None
    for l in open(p, encoding="utf-8"):
        try: o = json.loads(l)
        except ValueError: continue
        if o.get("slot") == slot and o.get("r") in ("推进", "已由旨意推进", "非推进日", "补"): hit = o
    return hit
def _tick_log(st, rec):
    with open(_ticks(st), "a", encoding="utf-8") as f: f.write(json.dumps(rec, ensure_ascii=False) + "\n")

def cmd_tick(sim, st, a):
    w = st.load()
    if not w.get("auto"): _fail("自动推进未开（sim.py auto on --by …），不推进、未写档")
    lock(st, w); w = st.load(); A = w["auto"]; C = A["cfg"]
    if C.get("cadence", "day") == "slots": return _tick_slots(sim, st, w, a)
    slot = a.slot or today()
    if not re.match(r"\d{4}-\d\d-\d\d$", slot): _fail("--slot 须为日期 YYYY-MM-DD")
    prev = _tick_done(st, slot)
    if prev:
        unlock(); print(prev.get("out", "本槽已办：%s" % prev.get("r")).rstrip() + "\n（槽 %s 已办过，未重推、未写档）" % slot); return
    last = None
    if os.path.exists(_ticks(st)):
        for l in open(_ticks(st), encoding="utf-8"):
            try: o = json.loads(l)
            except ValueError: continue
            if o.get("r") in ("推进", "已由旨意推进", "非推进日", "补") and re.match(r"\d{4}-\d\d-\d\d$", o.get("slot", "")) and o["slot"] < slot: last = max(last or o["slot"], o["slot"])
    if last:  # 漏掉的槽：只记「缺」，不连补
        dd = (datetime.date.fromisoformat(slot) - datetime.date.fromisoformat(last)).days
        for k in range(int(C["every_days"]), dd, int(C["every_days"])):
            _tick_log(st, {"slot": (datetime.date.fromisoformat(last) + datetime.timedelta(days=k)).isoformat(), "r": "缺", "at": now()})
    day = datetime.date.fromisoformat(slot).toordinal()
    if C["every_days"] > 1 and day % int(C["every_days"]):
        out = "非推进日（每%d天一推；槽 %s）\n唤醒谁: 无" % (C["every_days"], slot)
        _tick_log(st, {"slot": slot, "r": "非推进日", "at": now(), "out": out}); unlock(); print(out); return
    la = A.get("last_adv") or {}
    bye, logn = _by_edict(st, w, C) if C["skip_if_edict"] else (None, 0)
    if C["skip_if_edict"] and (la.get("date") == slot and la.get("kind") in ("act", "open") or bye):
        ev = sim.ev_mod(); ev.begin(st, w); c_id = ev.cmd_step(w, who="系统", note="tick " + str(slot), k="tick")
        with ev.step(w, "edict", who="系统", cause=[c_id], note="本日已由旨意推进"):
            wake, defer = pick_wakes(sim, w, [(d["to"], d["lvl"], d["id"], d["kind"]) for d in A["defer"]], slot, 1); A["defer"] = defer
        st.save(w, backup=False)
        res = {"旬": w["date"], "待圣裁": sim.pending(w), "注": []}
        A["last_kind_view"] = "tick"
        out = "本日已奉旨推进（第%d回合%s），不再空推。\n唤醒谁: %s" % (w["turn"], "；上次推进后有旨：" + bye if bye else "", "、".join(wake) if wake else "无")
        _tick_log(st, dict({"slot": slot, "r": "已由旨意推进", "turn": w["turn"], "wake": wake, "at": now(), "out": out}, **({"log_n": logn, "by": bye} if bye else {})))
        after_save(st, w, res, [], wake); print(out); return
    _advance(sim, st, w, a, slot, slot)

def _by_edict(st, w, C):
    """上次推进（或上次因旨不推）之后，起居注里出处为圣谕/圣裁/旨（edict_by_prefixes）的 --by 条目；返回 (首条摘要, 起居注行数)。
    起居注无时刻：以本回合（R{turn}）首行=推进行为界；本回合已因旨不推过的，从那次记下的行数起算，免得一道旨把后面各槽都顶掉。"""
    P = C.get("edict_by_prefixes", CFG_SPEC["edict_by_prefixes"][0])
    if not P or not os.path.exists(st.log): return None, 0
    L = open(st.log, encoding="utf-8").read().splitlines(); tag = "- R%d " % w["turn"]
    i0 = next((i for i, l in enumerate(L) if l.startswith(tag)), len(L))
    for l in open(_ticks(st), encoding="utf-8") if os.path.exists(_ticks(st)) else []:
        try: o = json.loads(l)
        except ValueError: continue
        if o.get("log_n") is not None and o.get("turn") == w["turn"]: i0 = max(i0, o["log_n"])
    rx = re.compile("（据：(?:%s)" % "|".join(re.escape(x) for x in P))
    for l in L[i0:]:
        if l.startswith(tag) and "｜自动推进" not in l and "｜期约 " not in l and rx.search(l): return l.split("｜", 1)[-1][:60], len(L)
    return None, len(L)

def _tick_slots(sim, st, w, a):
    """cadence=slots：每天按 tick_slots 推（槽名 YYYY-MM-DD@早 / @12:00）；同槽不重推；漏掉的槽只记「缺」不补；
    上一次 tick（推进或已由旨意推进）之后皇上下过旨，本槽就不空推（只叫顺延的人）。"""
    A = w["auto"]; C = A["cfg"]; S = _slots(C.get("tick_slots") or CFG_SPEC["tick_slots"][0])
    x = a.slot
    if not x:  # 不带 --slot：取今天时刻已到的最后一槽（早 视为 00:00）
        hm = _now().strftime("%H:%M"); x = [t for t in S if t == "早" or t <= hm][-1] if S[0] == "早" or S[0] <= hm else None
        if x is None: unlock(); _fail("cadence=slots：今天的首槽 %s 未到；请带 --slot" % S[0])
    m = re.match(r"(?:(\d{4}-\d\d-\d\d)@)?(早|[01]\d:[0-5]\d|2[0-3]:[0-5]\d)$", x)
    if not m or m.group(2) not in S: unlock(); _fail("cadence=slots：--slot 须为 %s 之一（可加日期前缀 YYYY-MM-DD@）" % "/".join(S))
    day = m.group(1) or today(); slot = "%s@%s" % (day, m.group(2))
    prev = _tick_done(st, slot)
    if prev:
        unlock(); print(prev.get("out", "本槽已办：%s" % prev.get("r")).rstrip() + "\n（槽 %s 已办过，未重推、未写档）" % slot); return
    order = lambda sl: (sl[:10], _slots(S + [sl[11:]]).index(sl[11:]))
    last = None; last_at = ""
    for l in open(_ticks(st), encoding="utf-8") if os.path.exists(_ticks(st)) else []:
        try: o = json.loads(l)
        except ValueError: continue
        if o.get("r") in ("推进", "已由旨意推进") and re.match(r"\d{4}-\d\d-\d\d@", o.get("slot", "")):
            if o["slot"][11:] in S and order(o["slot"]) < order(slot) and (last is None or order(o["slot"]) > order(last)): last = o["slot"]
            last_at = max(last_at, o.get("at", ""))
    if last:  # 漏掉的槽：只记「缺」，不连补（至多 30 条）
        d0, i0 = datetime.date.fromisoformat(last[:10]), S.index(last[11:]); nmiss = 0
        while nmiss < 30:
            i0 += 1
            if i0 >= len(S): i0 = 0; d0 += datetime.timedelta(days=1)
            sl = "%s@%s" % (d0.isoformat(), S[i0])
            if order(sl) >= order(slot): break
            _tick_log(st, {"slot": sl, "r": "缺", "at": now()}); nmiss += 1
    la = A.get("last_adv") or {}
    bye, logn = _by_edict(st, w, C) if C["skip_if_edict"] else (None, 0)
    if C["skip_if_edict"] and (la.get("kind") in ("act", "open") and last_at and (la.get("at") or "") > last_at or bye):
        ev = sim.ev_mod(); ev.begin(st, w); c_id = ev.cmd_step(w, who="系统", note="tick " + str(slot), k="tick")
        with ev.step(w, "edict", who="系统", cause=[c_id], note="本槽已由旨意推进"):
            wake, defer = pick_wakes(sim, w, [(d["to"], d["lvl"], d["id"], d["kind"]) for d in A["defer"]], day, 1); A["defer"] = defer
        st.save(w, backup=False)
        out = "本槽已奉旨推进（上次 tick 后有旨，第%d回合%s），不再空推。\n唤醒谁: %s" % (w["turn"], "：" + bye if bye else "", "、".join(wake) if wake else "无")
        _tick_log(st, dict({"slot": slot, "r": "已由旨意推进", "turn": w["turn"], "wake": wake, "at": now(), "out": out}, **({"log_n": logn, "by": bye} if bye else {})))
        after_save(st, w, {"旬": w["date"], "待圣裁": sim.pending(w), "注": []}, [], wake); print(out); return
    _advance(sim, st, w, a, slot, day)

_FAR = 10 ** 6
def _dl_hold(w):
    """deadline_mode=ticks：本 tick 第 2、3 旬结算时，期限类（案、待圣裁/上奏/廷议、灾待赈、扰边待应）的余旬暂搁不走（结算后原样放回），
    即期限与逾期罚则都按 tick 计，一次 tick 只走一格、罚则不重复；进度、钱粮、工程、政令、民变照旬走。"""
    keep = {"e": {}, "zai": {}, "raid": None}
    for e in w["active"]:
        if e.get("k") in DL_KINDS and "due" in e: keep["e"][e["id"]] = e["due"]; e["due"] = _FAR
    fl = w["flags"]
    for pv in fl.get("zai", {}): keep["zai"][pv] = fl["zai"][pv]; fl["zai"][pv] = _FAR
    if fl.get("raid"): keep["raid"] = fl["raid"]; fl["raid"] = _FAR
    return keep
def _dl_put(w, keep):
    for e in w["active"]:
        if e["id"] in keep["e"] and e.get("due", 0) >= _FAR // 2: e["due"] = keep["e"][e["id"]]
    fl = w["flags"]
    for pv, v in keep["zai"].items():
        if pv in fl.get("zai", {}): fl["zai"][pv] = v
    if keep["raid"] is not None and fl.get("raid"): fl["raid"] = keep["raid"]
    for e in w["active"]:  # 保险：不论结算如何，不留暂搁值
        if e.get("due", 0) >= _FAR // 2: e["due"] = keep["e"].get(e["id"], 0)

def _advance(sim, st, w, a, slot, day):
    A = w["auto"]; C = A["cfg"]
    n = int(C["xun_per_tick"]); allrecs = []; reports = []
    before0 = sim.flatten(w); hold = C.get("deadline_mode", "xun") == "ticks"
    if w.get("abm"): sim._ABM["S"] = sim.abm_mod().load(st.npz, w)
    ev = sim.ev_mod(); ev.begin(st, w); tick_id = None
    for k in range(n):
        seedbase = w["seed"]
        seed = "%s|%d|tick|%s|%d" % (w["seed"], w["turn"], slot, k)
        dice = sim.Dice(seed); notes = []; start = w["date"]; before = sim.flatten(w)
        tick_id = ev.cmd_step(w, who="系统", note="tick " + str(slot), k="tick")
        run_duties(sim, w, notes, seedbase)
        with ev.step(w, "close", who="系统", seed=seed, dice=dice):
            sim.close_events(w, notes)
        if hold and k:
            with ev.step(w, "edict", who="系统", cause=[tick_id], note="tick 期限暂搁"):
                keep = _dl_hold(w)
        else:
            keep = None
        led = sim.settle(w, dice, notes)
        if keep:
            with ev.step(w, "edict", who="系统", cause=[tick_id], note="tick 期限恢复"):
                _dl_put(w, keep)
        with ev.step(w, "random", who="系统", seed=seed, dice=dice) as rnd_ev:
            ev_r = sim.random_event(w, dice, notes)
            rnd_ev.set_rk(ev_r.get("事件"))
        with ev.step(w, "forced", who="系统", seed=seed, dice=dice):
            forced = sim.forced_events(w, dice, notes)
        w["turn"] += 1; w["date"], _ = sim.date_of(w["turn"])
        with ev.step(w, "settle", who="系统", seed=seed, note="月账"):
            month = sim.month_report(w, sim.date_of(w["turn"] - 1)[0][:-2]) if w["turn"] % 3 == 0 else None
        ev.fold_last(w, lambda: sim.recompute_minxin(w))
        res = {"回合": w["turn"], "旬": start, "下旬": w["date"], "旨": "空旬", "账": led, "变化": sim.diff(before, sim.flatten(w)),
               "随机事件": ev_r, "必发": forced, "注": notes, "待圣裁": sim.pending(w), "骰": dice.log}
        if month: res["月账"] = month
        with ev.step(w, "edict", who="系统", cause=[tick_id], note="自动推进"):
            allrecs += post_advance(sim, st, w, res, "tick")
        reports.append(res)
    with ev.step(w, "edict", who="系统", cause=[tick_id] if tick_id else None, note="叫醒统计"):
        wake, defer = pick_wakes(sim, w, [(d["to"], d["lvl"], d["id"], d["kind"]) for d in A["defer"]], day, n); A["defer"] = defer
    st.save(w, abm_state=sim._ABM.get("S") if w.get("abm") else None)
    for res in reports:
        chg = "；".join("%s %s" % (k, v) for k, v in list(res["变化"].items())[:6])
        st.append_log("- R%d %s｜空旬（槽 %s）｜%s｜事件：%s%s" % (res["回合"], res["旬"], slot, chg, res["随机事件"]["事件"], ("；" + "；".join(res["必发"])) if res["必发"] else ""))
    text = (report(sim, w, reports[0], allrecs) if n == 1 else report_n(sim, w, reports, allrecs, before0)) + "\n唤醒谁: " + ("、".join(wake) if wake else "无")
    _tick_log(st, {"slot": slot, "r": "推进", "turn": w["turn"], "wake": wake, "recs": [r["id"] for r in allrecs], "at": now(), "out": text})
    after_save(st, w, reports[-1], allrecs, wake)
    if a.json: print(json.dumps({"旬": reports, "收件": allrecs, "唤醒": wake, "顺延": defer}, ensure_ascii=False, indent=1))
    else: print(text)

def cmd_catchup(sim, st, a):
    """离线补算：在单笔 J2 事务内逐槽推进漏槽至 --until（含），事件照常进收件箱与 defer，全程绝不叫醒（wake=[]）。"""
    w = st.load()
    if not w.get("auto"):
        _fail("自动推进未开（sim.py auto on --by …），不推进、未写档")
    A = w["auto"]
    C = A["cfg"]
    if C.get("cadence", "day") == "slots":
        _fail("cadence=slots 暂不支持 catchup", 2)
    until = getattr(a, "until", None) or ""
    if not re.match(r"^\d{4}-\d\d-\d\d$", until):
        _fail("--until 须为日期 YYYY-MM-DD")
    try:
        until_d = datetime.date.fromisoformat(until)
    except ValueError:
        _fail("--until 须为日期 YYYY-MM-DD")
    max_xun = getattr(a, "max_xun", MAX_CATCH_UP_XUN)
    if max_xun is None:
        max_xun = MAX_CATCH_UP_XUN
    if max_xun < 1 or max_xun > MAX_CATCH_UP_XUN:
        _fail("--max-xun 须在 1–90")

    lock(st, w)
    try:
        w = st.load()
        A = w["auto"]
        C = A["cfg"]
        if C.get("cadence", "day") == "slots":
            _fail("cadence=slots 暂不支持 catchup", 2)

        # 基准日期：ticks.jsonl 中已办/缺槽最大 YYYY-MM-DD 与 last_adv.date[:10] 的较大者
        ticks_last = None
        if os.path.exists(_ticks(st)):
            with open(_ticks(st), encoding="utf-8") as f:
                for l in f:
                    try:
                        o = json.loads(l)
                    except ValueError:
                        continue
                    sl = o.get("slot", "")
                    if o.get("r") in ("推进", "已由旨意推进", "非推进日", "补", "缺") and re.match(r"^\d{4}-\d\d-\d\d$", sl):
                        if ticks_last is None or sl > ticks_last:
                            ticks_last = sl
        la = A.get("last_adv") or {}
        la_date = (la.get("date") or "")[:10]
        if not re.match(r"^\d{4}-\d\d-\d\d$", la_date):
            la_date = None
        cands_last = [x for x in (ticks_last, la_date) if x]
        last_date = max(cands_last) if cands_last else None

        if last_date is not None:
            if last_date >= until:
                out_obj = {
                    "done": True,
                    "advanced_slots": 0,
                    "advanced_xun": 0,
                    "remaining_slots": 0,
                    "remaining_xun": 0,
                    "abandoned_slots": 0,
                    "turn": w["turn"],
                    "date": w["date"],
                    "wake": [],
                }
                if getattr(a, "json", False):
                    print(json.dumps(out_obj, ensure_ascii=False, indent=1))
                else:
                    print("无需补算（当前已推至 %s，第%d回合 %s）\n唤醒谁: 无" % (last_date, w["turn"], w["date"]))
                return
            cur_d = datetime.date.fromisoformat(last_date) + datetime.timedelta(days=1)
            candidates = []
            while cur_d <= until_d:
                candidates.append(cur_d.isoformat())
                cur_d += datetime.timedelta(days=1)
        else:
            candidates = [until]

        xun_per_tick = max(1, int(C.get("xun_per_tick", 1)))
        every_days = max(1, int(C.get("every_days", 1)))
        cap_slots = MAX_CATCH_UP_XUN // xun_per_tick

        def is_non_push(sl):
            return every_days > 1 and (datetime.date.fromisoformat(sl).toordinal() % every_days) != 0

        # 超出 90 旬窗口的更早漏槽记为「缺」，仅对最近 cap_slots 个推进日及所夹非推进日补算
        push_indices = [i for i, sl in enumerate(candidates) if not is_non_push(sl)]
        if len(push_indices) > cap_slots:
            cutoff_idx = push_indices[len(push_indices) - cap_slots]
            abandoned = candidates[:cutoff_idx]
            window = candidates[cutoff_idx:]
        else:
            abandoned = []
            window = candidates

        abandoned_slots = len(abandoned)
        pending_ticks = [{"slot": sl, "r": "缺", "at": now()} for sl in abandoned]

        chunk_slots = max(1, int(max_xun) // xun_per_tick)
        to_run = []
        push_seen = 0
        for sl in window:
            non_push = is_non_push(sl)
            if not non_push and push_seen >= chunk_slots:
                break
            to_run.append((sl, non_push))
            if not non_push:
                push_seen += 1

        total_push_in_window = sum(1 for sl in window if not is_non_push(sl))
        handled_push_slots = sum(1 for _, non_push in to_run if not non_push)
        remaining_slots = total_push_in_window - handled_push_slots
        remaining_xun = remaining_slots * xun_per_tick
        done = remaining_slots == 0

        allrecs = []
        log_items = []
        last_res = None
        did_advance = False
        did_cmd_step = False
        advanced_slots = 0
        hold = C.get("deadline_mode", "xun") == "ticks"

        if handled_push_slots > 0:
            if w.get("abm"):
                sim._ABM["S"] = sim.abm_mod().load(st.npz, w)
            ev = sim.ev_mod()
            ev.begin(st, w)
            first_push_handled = False
            for sl, non_push in to_run:
                if non_push:
                    out = "非推进日（每%d天一推；槽 %s）\n唤醒谁: 无" % (every_days, sl)
                    pending_ticks.append({"slot": sl, "r": "非推进日", "at": now(), "out": out})
                    continue

                is_first_push = not first_push_handled
                first_push_handled = True

                # 仅窗口内第一推进槽检查 skip_if_edict；若已由旨意推进则不重复空推，亦不调 pick_wakes
                if is_first_push and C.get("skip_if_edict"):
                    la_cur = A.get("last_adv") or {}
                    bye, logn = _by_edict(st, w, C)
                    if (la_cur.get("date") == sl and la_cur.get("kind") in ("act", "open")) or bye:
                        ev.cmd_step(w, who="系统", note="catchup " + str(sl), k="tick")
                        did_cmd_step = True
                        last_res = {"旬": w["date"], "待圣裁": sim.pending(w), "注": []}
                        out = "本日已奉旨推进（第%d回合%s），不再空推。\n唤醒谁: 无" % (w["turn"], "；上次推进后有旨：" + bye if bye else "")
                        pending_ticks.append(dict({"slot": sl, "r": "已由旨意推进", "turn": w["turn"], "wake": [], "at": now(), "out": out}, **({"log_n": logn, "by": bye} if bye else {})))
                        continue

                slot_before = sim.flatten(w)
                slot_recs = []
                slot_reports = []
                for k in range(xun_per_tick):
                    seedbase = w["seed"]
                    seed = "%s|%d|tick|%s|%d" % (w["seed"], w["turn"], sl, k)
                    dice = sim.Dice(seed)
                    notes = []
                    start = w["date"]
                    before = sim.flatten(w)
                    tick_id = ev.cmd_step(w, who="系统", note="catchup " + str(sl), k="tick")
                    did_cmd_step = True
                    run_duties(sim, w, notes, seedbase)
                    with ev.step(w, "close", who="系统", seed=seed, dice=dice):
                        sim.close_events(w, notes)
                    if hold and k:
                        with ev.step(w, "edict", who="系统", cause=[tick_id], note="tick 期限暂搁"):
                            keep = _dl_hold(w)
                    else:
                        keep = None
                    led = sim.settle(w, dice, notes)
                    if keep:
                        with ev.step(w, "edict", who="系统", cause=[tick_id], note="tick 期限恢复"):
                            _dl_put(w, keep)
                    with ev.step(w, "random", who="系统", seed=seed, dice=dice) as rnd_ev:
                        ev_r = sim.random_event(w, dice, notes)
                        rnd_ev.set_rk(ev_r.get("事件"))
                    with ev.step(w, "forced", who="系统", seed=seed, dice=dice):
                        forced = sim.forced_events(w, dice, notes)
                    w["turn"] += 1
                    w["date"], _ = sim.date_of(w["turn"])
                    with ev.step(w, "settle", who="系统", seed=seed, note="月账"):
                        month = sim.month_report(w, sim.date_of(w["turn"] - 1)[0][:-2]) if w["turn"] % 3 == 0 else None
                    ev.fold_last(w, lambda: sim.recompute_minxin(w))
                    res = {
                        "回合": w["turn"], "旬": start, "下旬": w["date"], "旨": "空旬", "账": led,
                        "变化": sim.diff(before, sim.flatten(w)), "随机事件": ev_r, "必发": forced,
                        "注": notes, "待圣裁": sim.pending(w), "骰": dice.log,
                    }
                    if month:
                        res["月账"] = month
                    with ev.step(w, "edict", who="系统", cause=[tick_id], note="自动推进"):
                        recs = post_advance(sim, st, w, res, "tick")
                        # 补算槽的推进日期按槽日记录，避免多块补算时被系统今日日期遮蔽
                        A["last_adv"]["date"] = sl
                    slot_recs += recs
                    allrecs += recs
                    slot_reports.append(res)
                    log_items.append((sl, res))
                    last_res = res

                did_advance = True
                advanced_slots += 1
                slot_text = (report(sim, w, slot_reports[0], slot_recs) if xun_per_tick == 1 else report_n(sim, w, slot_reports, slot_recs, slot_before)) + "\n唤醒谁: 无"
                pending_ticks.append({"slot": sl, "r": "补", "turn": w["turn"], "wake": [], "recs": [r["id"] for r in slot_recs], "at": now(), "out": slot_text})

            if did_advance:
                st.save(w, abm_state=sim._ABM.get("S") if w.get("abm") else None, backup=True)
                for sl_item, res in log_items:
                    chg = "；".join("%s %s" % (k, v) for k, v in list(res["变化"].items())[:6])
                    st.append_log("- R%d %s｜空旬（槽 %s）｜%s｜事件：%s%s" % (
                        res["回合"], res["旬"], sl_item, chg, res["随机事件"]["事件"],
                        ("；" + "；".join(res["必发"])) if res["必发"] else "",
                    ))
            elif did_cmd_step:
                A["last_kind_view"] = "tick"
                st.save(w, backup=False)
        else:
            for sl, non_push in to_run:
                if non_push:
                    out = "非推进日（每%d天一推；槽 %s）\n唤醒谁: 无" % (every_days, sl)
                    pending_ticks.append({"slot": sl, "r": "非推进日", "at": now(), "out": out})

        for trec in pending_ticks:
            _tick_log(st, trec)

        if did_advance or did_cmd_step:
            after_save(st, w, last_res, allrecs, [])
    finally:
        unlock()

    advanced_xun = advanced_slots * xun_per_tick
    out_obj = {
        "done": done,
        "advanced_slots": advanced_slots,
        "advanced_xun": advanced_xun,
        "remaining_slots": remaining_slots,
        "remaining_xun": remaining_xun,
        "abandoned_slots": abandoned_slots,
        "turn": w["turn"],
        "date": w["date"],
        "wake": [],
    }
    if getattr(a, "json", False):
        print(json.dumps(out_obj, ensure_ascii=False, indent=1))
    else:
        print("离线补算完成：共补 %d 槽（%d 旬），丢弃旧槽 %d 槽，剩余 %d 槽（%d 旬），当前第%d回合 %s\n唤醒谁: 无" % (
            advanced_slots, advanced_xun, abandoned_slots, remaining_slots, remaining_xun, w["turn"], w["date"],
        ))

def cmd_dispatch(sim, st, a):
    """只派单、不推进：把顺延待叫的（人事重叠、上奏待票拟、转办、超额顺延者）按上限叫醒；不动回合、钱粮、日志，不留备份。"""
    w = st.load()
    if not w.get("auto"): _fail("自动推进未开（sim.py auto on --by …），未派单")
    lock(st, w); w = st.load(); A = w["auto"]; C = A["cfg"]; day = today()
    n0 = len(A["defer"])
    ev = sim.ev_mod(); ev.begin(st, w); c_id = ev.cmd_step(w, who="系统", note="dispatch " + str(a.slot or ""), k="cmd")
    with ev.step(w, "edict", who="系统", cause=[c_id], note="派单叫醒"):
        wake, defer = pick_wakes(sim, w, [(d["to"], d["lvl"], d["id"], d["kind"]) for d in A["defer"]], day, 1, per_run=int(C.get("dispatch_per_run", 2)))
        A["defer"] = defer
    if wake: st.save(w, backup=False)
    else: ev.abort()
    out = "派单（不推进；第%d回合 %s）：待叫 %d 件，本次叫 %d 人，顺延 %d 件；今日已叫 %d/%d 人\n唤醒谁: %s" % (
        w["turn"], w["date"], n0, len(wake), len(defer), len(A["woke"].get(day, {}).get("n", [])), C["wake_per_day"], "、".join(wake) if wake else "无")
    _tick_log(st, {"slot": "%s %s" % (day, a.slot or ""), "r": "派单", "turn": w["turn"], "wake": wake, "at": now()}); unlock(); print(out)

def report(sim, w, r, recs):
    """空旬旬报（模板，不调模型，≤8 行，数字全取自结算）。"""
    ch = r["变化"]; tc = ch.get("太仓"); ev = r["随机事件"]
    L = ["【%s·旬报（空旬）】" % r["旬"], "旨：本旬无旨，天时自行。",
         "事：" + ("%s（d100=%d）%s" % (ev["事件"], ev["d100"], ("——" + ev["后果"]) if ev.get("后果") else "")) + ("；" + "；".join(r["必发"]) if r["必发"] else "") + "。"]
    acct = "账：太仓 %s（税入%.1f，军费%.1f）" % (tc if tc else "%.1f" % w["tc"], r["账"]["税入"], r["账"]["军费"])
    if "民心" in ch: acct += "；民心 " + str(ch["民心"])
    L.append(acct + "。")
    notes = [n for n in r["注"] if n][:3]
    if notes: L.append("注：" + "；".join(notes) + "。")
    mine = [x for x in recs if x["t"] == r["回合"] and x["lvl"] >= 1]
    if mine: L.append("报：" + "；".join("%s→%s（%s）" % (x["kind"], x["to"] or "无主", LVL_CN[x["lvl"]]) for x in mine[:4]) + "。")
    L.append("待圣裁：" + ("、".join(r["待圣裁"]) or "无") + "。")
    if r.get("月账"): L.append("月账：净%.1f万两，太仓%.1f。" % (r["月账"]["净"], r["月账"]["太仓"]))
    return "\n".join(L[:8])

def report_n(sim, w, rs, recs, before0):
    """一次推多旬：合一份月报（≤8 行；各旬依次结算，数字全取自结算）。"""
    ch = sim.diff(before0, sim.flatten(w)); r0, r1 = rs[0], rs[-1]
    yr = re.match(r".*?年", r0["旬"]); yr = yr.group(0) if yr else ""
    mon = r0["旬"][:-2] if r0["旬"][:-2] == r1["旬"][:-2] else "%s—%s" % (r0["旬"], r1["旬"][len(yr):] if yr and r1["旬"].startswith(yr) else r1["旬"])
    L = ["【%s·%s（空推%d旬，R%d→R%d）】" % (mon, "月报" if len(rs) == 3 and r0["旬"].endswith("上旬") else "旬报", len(rs), r0["回合"] - 1, r1["回合"]) + "旨：无旨，天时自行。"]
    L.append("事：" + "；".join("%s %s%s" % (r["旬"][-2:], r["随机事件"]["事件"], ("（" + "、".join(r["必发"]) + "）") if r["必发"] else "") for r in rs) + "。")
    acct = "账：太仓 %s（税入%.1f，军费%.1f）" % (ch.get("太仓") or "%.1f" % w["tc"], sum(r["账"]["税入"] for r in rs), sum(r["账"]["军费"] for r in rs))
    if "民心" in ch: acct += "；民心 " + str(ch["民心"])
    L.append(acct + "。")
    notes = list(dict.fromkeys(n for r in rs for n in r["注"] if n))
    if notes: L.append("注：" + "；".join(notes[:3]) + ("（另%d条）" % (len(notes) - 3) if len(notes) > 3 else "") + "。")
    mine = [x for x in recs if x["lvl"] >= 1]
    if mine: L.append("报：" + "；".join("%s→%s（%s）" % (x["kind"], x["to"] or "无主", LVL_CN[x["lvl"]]) for x in mine[:4]) + ("（另%d件）" % (len(mine) - 4) if len(mine) > 4 else "") + "。")
    L.append("待圣裁：" + ("、".join(r1["待圣裁"]) or "无") + "。")
    ms = [r["月账"] for r in rs if r.get("月账")]
    if ms: L.append("月账：净%.1f万两，太仓%.1f。" % (ms[-1]["净"], ms[-1]["太仓"]))
    return "\n".join(L[:8])

# ---------------- auto 开关与参数 ----------------
def _parse_val(k, v):
    d, lo, hi, _ = CFG_SPEC[k]
    if isinstance(d, list):
        L = [x.strip() for x in v.replace("，", ",").split(",") if x.strip()]
        if k == "tick_slots" and not L: _fail("tick_slots 不能为空")
        if k == "edict_by_prefixes" and any(x.startswith("董事会") for x in L): _fail("董事会决议不算旨意，不入 edict_by_prefixes")
        if k in ("dispatch_slots", "tick_slots") and any(x != "早" and not re.match(r"([01]\d|2[0-3]):[0-5]\d$", x) for x in L): _fail("%s 须为 早 或 HH:MM，逗号分隔" % k)
        return L
    if isinstance(d, dict) and k == "unit_heads":
        try: x = json.loads(v)
        except ValueError: _fail("unit_heads 须为 JSON 对象，如 {\"总会\": \"总裁\"}")
        if not isinstance(x, dict) or not all(isinstance(t, str) and t for t in x.values()): _fail("unit_heads 须为 {所属: 首长职名}")
        return x
    if isinstance(d, dict):
        try: x = json.loads(v)
        except ValueError: _fail("%s 须为 JSON 对象" % k)
        if not isinstance(x, dict) or not all(isinstance(t, list) for t in x.values()): _fail("%s 须为 {衙门: [类,…]}" % k)
        bad = [t for L in x.values() for t in L if t not in ("赈灾", "出兵", "拨款")]
        if bad: _fail("便宜行事只限 赈灾/出兵/拨款（%s 须上奏）" % "、".join(bad))
        return x
    if isinstance(d, str):
        if k == "time" and not re.match(r"([01]\d|2[0-3]):[0-5]\d$", v): _fail("time 须为 HH:MM")
        if k == "cadence" and v not in ("day", "slots"): _fail("cadence 须为 day 或 slots")
        if k == "deadline_mode" and v not in ("xun", "ticks"): _fail("deadline_mode 须为 xun 或 ticks")
        return v
    try: x = float(v)
    except ValueError: _fail("%s 须为数" % k)
    if x != x or (lo is not None and x < lo) or (hi is not None and x > hi): _fail("%s 须在 %s–%s" % (k, lo, hi))
    return int(x) if isinstance(d, int) else x

def cmd_auto(sim, st, a):
    w = st.load(); op = a.op or "show"
    if op == "show":
        if not w.get("auto"): print(json.dumps({"自动推进": "关", "存有旧设": bool(w.get("auto_saved"))}, ensure_ascii=False)); return
        A = w["auto"]
        print(json.dumps({"自动推进": "开", "参数": {k: dict({"值": A["cfg"].get(k, CFG_SPEC[k][0]), "说明": CFG_SPEC[k][3]}, **({} if k in A["cfg"] else {"注": "存档未设，取初值"})) for k in CFG_SPEC}, "路由": A["route"],
                          "排队": A["queue"], "顺延": A["defer"], "上奏顺延": A.get("zq", []), "上次推进": A["last_adv"], "改动": A["cfg_log"][-10:]}, ensure_ascii=False, indent=1)); return
    if op == "catchup": return cmd_catchup(sim, st, a)
    by = _need_by(a)
    ev = sim.ev_mod()
    if op == "on":
        if w.get("auto"): _fail("自动推进已开")
        lock(st, w); w = st.load()
        ev.begin(st, w); c_id = ev.cmd_step(w, who="皇上", note="auto on", k="cmd")
        with ev.step(w, "edict", who="皇上", cause=[c_id], note="开启自动推进"):
            w["auto"] = w.pop("auto_saved", None) or new_auto()
            for k, v in CFG_SPEC.items(): w["auto"]["cfg"].setdefault(k, copy.deepcopy(v[0]))
        msg = "自动推进开（每%s天推%d旬，%s；叫醒每旬≤%d、每天≤%d）" % (w["auto"]["cfg"]["every_days"], w["auto"]["cfg"]["xun_per_tick"], w["auto"]["cfg"]["time"],
                                                       w["auto"]["cfg"]["wake_per_xun"], w["auto"]["cfg"]["wake_per_day"])
    elif op == "off":
        if not w.get("auto"): _fail("自动推进本未开")
        lock(st, w); w = st.load()
        ev.begin(st, w); c_id = ev.cmd_step(w, who="皇上", note="auto off", k="cmd")
        with ev.step(w, "edict", who="皇上", cause=[c_id], note="关闭自动推进"):
            w["auto_saved"] = w.pop("auto"); msg = "自动推进关（设定存于 auto_saved，auto on 复原）"
    elif op == "set":
        if not w.get("auto"): _fail("自动推进未开")
        if len(a.args) != 2: _fail("用法：auto set 键 值 --by \"出处\"")
        k, v = a.args
        if k not in CFG_SPEC: _fail("无此参数：%s（可用：%s）" % (k, "、".join(CFG_SPEC)))
        x = _parse_val(k, v)
        if k == "wake_per_xun" and x > w["auto"]["cfg"]["wake_per_day"]: pass
        lock(st, w); w = st.load()
        ev.begin(st, w); c_id = ev.cmd_step(w, who="皇上", note="auto set " + k, k="cmd")
        with ev.step(w, "edict", who="皇上", cause=[c_id], note="自动推进参数 " + k):
            A = w["auto"]; old = A["cfg"].get(k, CFG_SPEC[k][0]); A["cfg"][k] = x
            A["cfg_log"].append({"t": w["turn"], "k": k, "old": old, "new": x, "by": by, "at": now()})
        msg = "自动推进参数 %s：%s → %s" % (k, json.dumps(old, ensure_ascii=False), json.dumps(x, ensure_ascii=False))
    elif op == "preset":
        if not w.get("auto"): _fail("自动推进未开")
        if not a.args or a.args[0] not in PRESETS or len(a.args) > 2: _fail("用法：auto preset tri [早,12:00,19:00] --by … ｜ auto preset daily --by …")
        P = copy.deepcopy(PRESETS[a.args[0]])
        if len(a.args) == 2:
            if a.args[0] != "tri": _fail("只有 tri 可另带推进槽")
            P["tick_slots"] = _parse_val("tick_slots", a.args[1])
        lock(st, w); w = st.load()
        ev.begin(st, w); c_id = ev.cmd_step(w, who="皇上", note="auto preset " + a.args[0], k="cmd")
        with ev.step(w, "edict", who="皇上", cause=[c_id], note="自动推进预设 " + a.args[0]):
            A = w["auto"]; ch = []
            for k, x in P.items():
                old = A["cfg"].get(k, CFG_SPEC[k][0])
                if old == x and k in A["cfg"]: continue
                A["cfg"][k] = x; ch.append("%s %s→%s" % (k, json.dumps(old, ensure_ascii=False), json.dumps(x, ensure_ascii=False)))
                A["cfg_log"].append({"t": w["turn"], "k": k, "old": old, "new": x, "by": by, "at": now(), "preset": a.args[0]})
        msg = "自动推进预设 %s：%s" % (a.args[0], "；".join(ch) or "无改动（已是此预设）")
    elif op == "route":
        if not w.get("auto"): _fail("自动推进未开")
        if len(a.args) != 2 or a.args[0] != "set": _fail("用法：auto route set 类 [--lead 衙门] [--co 甲,乙] [--lvl 0-3] [--up 0-3] --by …")
        kd = a.args[1]; lock(st, w); w = st.load()
        ev.begin(st, w); c_id = ev.cmd_step(w, who="皇上", note="auto route set " + kd, k="cmd")
        with ev.step(w, "edict", who="皇上", cause=[c_id], note="事件路由 " + kd):
            A = w["auto"]; old = copy.deepcopy(A["route"].get(kd))
            rt = A["route"].setdefault(kd, {"lead": "司礼监", "co": [], "lvl": 0})
            if a.lead: rt["lead"] = a.lead
            if a.co is not None: rt["co"] = [x for x in a.co.replace("，", ",").split(",") if x]
            for f in ("lvl", "up"):
                v = getattr(a, f)
                if v is not None:
                    if v not in (0, 1, 2, 3): _fail("级须为 0–3")
                    rt[f] = v
            for s in [rt["lead"]] + rt["co"]:
                if not s.startswith("@") and resolve(sim, w, s) is None and s not in ("内阁", "总会", "淑妃"): _fail("找不到职掌「%s」对应之人（写衙门/职掌，不写人名之外的字）" % s)
            A["cfg_log"].append({"t": w["turn"], "k": "route:" + kd, "old": old, "new": copy.deepcopy(rt), "by": by, "at": now()})
        msg = "事件路由 %s：%s → %s" % (kd, json.dumps(old, ensure_ascii=False), json.dumps(rt, ensure_ascii=False))
    else: _fail("auto 子命令：show|on|off|set|preset|route")
    st.save(w); st.append_log("- R%d %s｜%s（据：%s）" % (w["turn"], w["date"], msg, by)); unlock()
    print(json.dumps({"回合": w["turn"], "自动推进": msg}, ensure_ascii=False, indent=1))

def add_parsers(sp, argv):
    if "auto" in argv:
        ops = ["show", "on", "off", "set", "preset", "route"] + (["catchup"] if "catchup" in argv else [])
        p = sp.add_parser("auto", help="自动推进开关与参数"); p.add_argument("op", nargs="?", choices=ops); p.add_argument("args", nargs="*")
        p.add_argument("--by"); p.add_argument("--lead"); p.add_argument("--co"); p.add_argument("--lvl", type=int); p.add_argument("--up", type=int)
        if "catchup" in argv:
            p.add_argument("--until"); p.add_argument("--max-xun", type=int, default=MAX_CATCH_UP_XUN); p.add_argument("--json", action="store_true")
    if "tick" in argv:
        p = sp.add_parser("tick", help="空过一旬（自动推进）"); p.add_argument("--slot"); p.add_argument("--json", action="store_true"); p.add_argument("--text", action="store_true")
    if "inbox" in argv:
        p = sp.add_parser("inbox"); p.add_argument("--who", required=True); p.add_argument("--new", action="store_true")
    if "reply" in argv:
        p = sp.add_parser("reply"); p.add_argument("id"); p.add_argument("--who", required=True); p.add_argument("--do", required=True, choices=["领办", "知悉", "转办"])
        p.add_argument("--to"); p.add_argument("--text")
    if "hui" in argv:
        p = sp.add_parser("hui"); p.add_argument("op", choices=["open", "say", "close"]); p.add_argument("ref", nargs="?"); p.add_argument("--who", required=True)
        p.add_argument("--co"); p.add_argument("--text")
    if "zou" in argv:
        p = sp.add_parser("zou"); p.add_argument("--who"); p.add_argument("--text"); p.add_argument("--plan"); p.add_argument("--confirm"); p.add_argument("--veto")
        p.add_argument("--note"); p.add_argument("--kind")
    if "piao" in argv or "pihong" in argv:
        for nm in ("piao", "pihong"):
            if nm in argv:
                p = sp.add_parser(nm); p.add_argument("eid"); p.add_argument("--who", required=True); p.add_argument("--text", required=True)
    if "dispatch" in argv:
        p = sp.add_parser("dispatch", help="只派单不推进（叫醒顺延待叫者，按上限）"); p.add_argument("--slot")
    if "duty" in argv:
        p = sp.add_parser("duty"); p.add_argument("--who", required=True); p.add_argument("--type", required=True, choices=["赈灾", "出兵", "拨款"])
        p.add_argument("--target"); p.add_argument("--amount"); p.add_argument("--grain"); p.add_argument("--troops"); p.add_argument("--text")
CMDS = {"auto": cmd_auto, "tick": cmd_tick, "dispatch": cmd_dispatch, "inbox": cmd_inbox, "reply": cmd_reply, "hui": cmd_hui, "zou": cmd_zou, "piao": cmd_piao, "pihong": cmd_pihong, "duty": cmd_duty}
WORDS = tuple(CMDS)
