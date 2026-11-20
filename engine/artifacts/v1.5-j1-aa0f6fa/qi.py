"""期约账（游戏时日的承诺）：qi add / list / done / extend / set。
存档 world.json 的 "qi" 键；无此键则本模块一概不导入、旧命令逐字节不变（只有 qi 命令或存档有 qi 时才用）。
期限一律以游戏旬计（"N旬" / "N月" / "N年" 或 "嘉靖元年二月上旬"），限期=该旬旬末；不引真实日期。
每旬结算（settle）时：将到期（余旬 ≤ 预告 qi_notice 个 tick）→ 注「期C01 … 将到期」；过限未交 → 注「… 逾期」；
逾期满 qi_grace 个 tick 仍未交 → 立待圣裁事项（k=decide, who=皇上, src=qi），注「… 呈御前」。注由自动推进路由入收件箱（主人 wake，抄送司礼监，照常上限/去重）。"""
import json, re, sys

CFG0 = {"qi_grace": (1, 0, 36, "逾期后再过几个 tick 仍未交，即呈御前（待圣裁）"),
        "qi_notice": (1, 0, 36, "到期前几个 tick 预告主人（将到期）"),
        "qi_present_due": (6, 1, 36, "呈御前后的圣裁期限（旬；deadline_mode=ticks 时按 tick）")}

def _fail(msg, code=3):
    print(json.dumps({"错误": msg}, ensure_ascii=False)); sys.exit(code)
def _cfg(w, k): return (w.get("qi") or {}).get("cfg", {}).get(k, CFG0[k][0])
def _tickx(w):
    """1 个 tick 合几旬：自动推进开时取 xun_per_tick，否则 1。"""
    return int(((w.get("auto") or {}).get("cfg") or {}).get("xun_per_tick", 1))
def new_qi():
    return {"v": 1, "n": 1, "cfg": {k: v[0] for k, v in CFG0.items()}, "items": [], "log": []}

def parse_due(sim, w, s):
    """--due → 限期回合 D（D 旬旬末为限）。N旬/N月/N年 从本旬（含）起算；或游戏日期（如 嘉靖元年二月上旬）。"""
    s = (s or "").strip()
    m = re.match(r"^(\d+)\s*(旬|月|个月|年)$", s)
    if m:
        n = int(m.group(1)) * {"旬": 1, "月": 3, "个月": 3, "年": 36}[m.group(2)]
        if n < 1: _fail("期限至少 1 旬")
        return w["turn"] + n - 1
    if re.search(r"\d{1,4}[/-]\d{1,2}|号|日$|星期|周[一二三四五六日]", s): _fail("期限须用游戏时日（N旬/N月/N年 或 嘉靖X年X月X旬），不收真实日期：%s" % s)
    for t in range(max(0, w["turn"] - 36), w["turn"] + 36 * 20):
        if sim.date_of(t)[0] == s:
            if t < w["turn"]: _fail("限期 %s 已过（今 %s）" % (s, w["date"]))
            return t
    _fail("期限不识：%s（例：2旬、3月、1年、嘉靖元年二月上旬）" % s)

def _left(w, it): return it["due"] - w["turn"]
def _stage(w, it):
    if it["st"] == "交": return "已交"
    if it.get("ev"): return "逾期·呈御前 %s" % it["ev"]
    if it.get("od") is not None: return "逾期"
    return "余%d旬" % (_left(w, it) + 1)
def line(sim, w, it):
    return "%s %s｜%s｜限 %s 旬末｜%s%s" % (it["id"], it["who"], it["what"], sim.date_of(it["due"])[0], _stage(w, it),
                                       ("｜涉 " + "、".join(it["refs"])) if it.get("refs") else "")

def tick(sim, w, notes):
    """每旬结算时调用（sim.settle 内；w["turn"] 为正在结算之旬）。"""
    Q = w["qi"]; t = w["turn"]; x = _tickx(w)
    for it in Q["items"]:
        if it["st"] != "办": continue
        tag = "期%s %s（%s）" % (it["id"], it["what"][:16].replace("（", "(").replace("）", ")"), it["who"])
        if not it.get("nt") and it["due"] - t <= max(1, int(_cfg(w, "qi_notice")) * x) and t <= it["due"]:
            it["nt"] = t; notes.append("%s 将到期：限 %s 旬末" % (tag, sim.date_of(it["due"])[0]))
        if it.get("od") is None and t >= it["due"]:
            it["od"] = t; notes.append("%s 逾期（限 %s）" % (tag, sim.date_of(it["due"])[0]))
        if it.get("od") is not None and not it.get("ev") and t >= it["od"] + int(_cfg(w, "qi_grace")) * x:
            e = sim.new_ev(w, t=("期·" + it["what"])[:14], who="皇上", k="decide", src="qi", qi=it["id"], by=it["who"], due=int(_cfg(w, "qi_present_due")), p=0, r=0)
            it["ev"] = e["id"]; notes.append("%s 逾期未交，呈御前（%s）" % (tag, e["id"]))

def _drop_ev(w, it):
    if it.get("ev"):
        w["active"] = [e for e in w["active"] if not (e.get("src") == "qi" and e.get("qi") == it["id"])]
        it["ev"] = None

def cmd_qi(sim, st, a):
    w = st.load(); op = a.op
    if op == "list":
        Q = w.get("qi")
        if not Q: print("期约账：无（未立过期约）"); return
        its = [it for it in Q["items"] if (a.all or it["st"] == "办") and (not a.who or it["who"] == a.who)]
        print("期约账（今 %s，第%d回合）：%d 件%s" % (w["date"], w["turn"], len(its), "" if a.all else "在办"))
        for it in its: print("  " + line(sim, w, it))
        return
    am = sim.auto_mod() if w.get("auto") else None
    def lock():
        nonlocal w
        if am: am.lock(st, w)
        w = st.load()
    def done(msg, logline):
        st.save(w); st.append_log("- R%d %s｜期约 %s" % (w["turn"], w["date"], logline))
        if am: am.unlock()
        print(msg)
    ev = sim.ev_mod()
    if op == "add":
        if not (a.by or "").strip(): _fail("须带 --by \"出处\"（圣裁/旨意/董事会决议/本人承诺原话）")
        if not a.what or not a.due or not a.who: _fail("用法：qi add --who 人 --what 事 --due 2旬|嘉靖元年二月上旬 [--refs a,b] --by 出处")
        lock()
        R = sim.roster_map(w); who = a.who.split("/")[0]
        if who not in R: _fail("%s 不在名册" % who)
        D = parse_due(sim, w, a.due)
        ev.begin(st, w); c_id = ev.cmd_step(w, who="皇上", note="qi add")
        with ev.step(w, "edict", who=who, cause=[c_id], note="立期约"):
            Q = w.setdefault("qi", new_qi())
            it = {"id": "C%02d" % Q["n"], "who": who, "what": a.what.strip()[:60], "due": D, "st": "办", "made": w["turn"], "by": a.by.strip(),
                  "refs": [x for x in (a.refs or "").replace("，", ",").split(",") if x], "od": None, "ev": None, "nt": None, "ext": 0}
            Q["n"] += 1; Q["items"].append(it); Q["log"].append({"t": w["turn"], "op": "add", "id": it["id"], "due": D, "by": it["by"]})
        done("立期约 " + line(sim, w, it), "立 %s：%s（%s）限 %s 旬末｜据 %s" % (it["id"], it["what"], who, sim.date_of(D)[0], it["by"]))
        return
    if op == "set":
        if not (a.by or "").strip(): _fail("须带 --by \"出处\"")
        if len(a.args) != 2 or a.args[0] not in CFG0: _fail("用法：qi set %s 值 --by 出处" % "|".join(CFG0))
        k, v = a.args; lo, hi = CFG0[k][1], CFG0[k][2]
        try: x = int(v)
        except ValueError: _fail("%s 须为整数" % k)
        if not lo <= x <= hi: _fail("%s 须在 %s–%s" % (k, lo, hi))
        lock()
        ev.begin(st, w); c_id = ev.cmd_step(w, who="皇上", note="qi set " + k)
        with ev.step(w, "edict", who="皇上", cause=[c_id], note="期约参数 " + k):
            Q = w.setdefault("qi", new_qi()); old = Q["cfg"].get(k, CFG0[k][0]); Q["cfg"][k] = x
            Q["log"].append({"t": w["turn"], "op": "set", "k": k, "old": old, "new": x, "by": a.by.strip()})
        done("期约参数 %s：%s → %s" % (k, old, x), "参数 %s：%s → %s｜据 %s" % (k, old, x, a.by.strip())); return
    if not a.args: _fail("用法：qi %s C01 …" % op)
    Q = w.get("qi") or _fail("期约账为空")
    it = next((i for i in Q["items"] if i["id"] == a.args[0]), None) or _fail("无此期约：%s" % a.args[0])
    if it["st"] != "办": _fail("%s 已交，不再改" % it["id"])
    if op == "done":
        if not a.who or not a.text: _fail("用法：qi done C01 --who 主人 --text 交付说明")
        if a.who.split("/")[0] != it["who"]: _fail("%s 的主人是 %s，须本人交（或先 qi extend 改期由皇上定夺）" % (it["id"], it["who"]))
        lock()
        ev.begin(st, w); c_id = ev.cmd_step(w, who="皇上", note="qi done " + it["id"])
        with ev.step(w, "edict", who=it["who"], cause=[c_id], note="交期约 " + it["id"]):
            it = next(i for i in w["qi"]["items"] if i["id"] == a.args[0])
            it["st"] = "交"; it["done"] = {"t": w["turn"], "text": a.text[:200], "late": it.get("od") is not None}; _drop_ev(w, it)
            w["qi"]["log"].append({"t": w["turn"], "op": "done", "id": it["id"], "who": it["who"]})
        done("期约 %s 已交%s：%s" % (it["id"], "（逾期交）" if it["done"]["late"] else "", a.text[:80]), "交 %s：%s（%s）%s" % (it["id"], it["what"], it["who"], "逾期交" if it["done"]["late"] else "如期"))
        return
    if op == "extend":
        if not (a.by or "").strip(): _fail("展期须带 --by \"出处\"（圣裁/董事会决议）")
        if not a.due: _fail("用法：qi extend C01 --due 3旬|嘉靖元年三月上旬 --by 出处")
        lock()
        it = next(i for i in w["qi"]["items"] if i["id"] == a.args[0])
        D = parse_due(sim, w, a.due); old = it["due"]
        if D <= old and it.get("od") is None: _fail("展期须晚于原限（%s）" % sim.date_of(old)[0])
        ev.begin(st, w); c_id = ev.cmd_step(w, who="皇上", note="qi extend " + it["id"])
        with ev.step(w, "edict", who="皇上", cause=[c_id], note="展期 " + it["id"]):
            it = next(i for i in w["qi"]["items"] if i["id"] == a.args[0])
            it["due"] = D; it["od"] = None; it["nt"] = None; it["ext"] += 1; _drop_ev(w, it)
            w["qi"]["log"].append({"t": w["turn"], "op": "extend", "id": it["id"], "old": old, "new": D, "by": a.by.strip()})
        done("期约 %s 展期：%s → %s 旬末（第%d次）" % (it["id"], sim.date_of(old)[0], sim.date_of(D)[0], it["ext"]),
             "展 %s：%s（%s）%s → %s｜据 %s" % (it["id"], it["what"], it["who"], sim.date_of(old)[0], sim.date_of(D)[0], a.by.strip()))
        return
    _fail("未知操作：%s" % op)

def add_parsers(sp):
    p = sp.add_parser("qi", help="期约账（游戏时日的承诺）：add/list/done/extend/set")
    p.add_argument("op", choices=["add", "list", "done", "extend", "set"]); p.add_argument("args", nargs="*")
    p.add_argument("--who"); p.add_argument("--what"); p.add_argument("--due"); p.add_argument("--refs"); p.add_argument("--by"); p.add_argument("--text")
    p.add_argument("--all", action="store_true")
