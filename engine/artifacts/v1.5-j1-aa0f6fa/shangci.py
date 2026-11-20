"""赏赐（act --type 赏赐）：赏名册中人（忠稍升）或赏某地将士/军镇（该省民心稍升）；钱从内帑（缺省）或太仓出。
只有 act --type 赏赐 或 shang 命令时由 sim.py 惰性导入；存档无 "shang" 键时旧命令逐字节不变。
不掷骰：照数结算。所有阈值/系数是存档参数 w["shang"]["cfg"]（缺键取 CFG0 初值），`sim.py shang set 键 值 --by 出处` 改、记起居注与 shang.log；不写死。
钱数守恒：国库账只记到 0.1 万两，不足一钱（0.1 万两）的零头记入 shang.frac["银:内帑|太仓"]（已赏未扣之数），累满 0.1 再扣；
  任一时刻 累计赏出 = 累计实扣 + 零头，不丢不凭空。国库（含零头）不足即拒（退出码 3，不推进、不写档）。"""
import json, math, sys

# 键: (初值, 下限, 上限, 说明)；None 上下限=不限（groups 为字典）
CFG0 = {
    "loy_base": (1.0, 0, 10, "赏人：每次基数（忠，衰减前；赏是恩典，少也有心意）"),
    "loy_per_wan": (0.5, 0, 10, "赏人：每万两另加忠"),
    "loy_cap": (3.0, 0, 20, "赏人：单次忠增上限（衰减前）"),
    "loy_ceil": (85, 0, 100, "赏人：忠到此数即不再因赏而升（只封顶，不倒扣）"),
    "grp_per_wan": (1.0, 0, 10, "赏将士/军镇：每万两该省民心 +"),
    "grp_cap": (2.0, 0, 20, "赏将士/军镇：单次民心增上限（衰减前）"),
    "grp_ceil": (75, 0, 100, "赏将士/军镇：该省民心到此数即不再因赏而升"),
    "decay": (0.5, 0, 1, "递减：同一对象在 win_turns 旬内每已受赏一次，本次效果 ×decay"),
    "win_turns": (6, 1, 72, "频赏/递减的计数窗口（旬，含本旬）"),
    "freq_max": (3, 0, 50, "窗口内赏赐（各对象合计）超过此次数即算频赏"),
    "freq_dang": (1, 0, 10, "频赏：党争 +"),
    "big_person": (1.0, 0, 1000, "单次赏一人超过此数（万两）算厚赏"),
    "big_group": (20.0, 0, 1000, "单次赏将士/军镇超过此数（万两）算厚赏"),
    "big_dang": (1, 0, 10, "厚赏：党争 +（言官议滥赏）"),
    "win_amt": (30.0, 0, 100000, "窗口内赏银合计超过此数（万两）即算靡费"),
    "win_min": (1, 0, 10, "靡费：全国民心 −（每道超额之赏）"),
    "nt_neiwan": (0, 0, 10, "赏出内帑：内廷势 −（四类旨意动内帑是 −2；赏赐初值 0 不扣）"),
    "advance": (1, 0, 1, "1=每道赏赐照常推进一旬（结算、随机事件、自动推进旬摘）；0=只记账：扣银、加忠/民心、滥赏副作用、写起居注，不推进旬、无随机事件"),
    "book_skip": (1, 0, 1, "只记账之赏（advance=0）是否仍算一道旨：1=算（当日/本槽 tick 不再空推，同其他圣裁）；0=不算（tick 照推）"),
    "groups": ({"宣大": "宣大", "宣府": "宣大", "大同": "宣大", "京营": "北直隶", "蓟镇": "北直隶", "京师": "北直隶",
                "京畿": "北直隶", "北直隶": "北直隶", "新军": "北直隶", "浙江": "浙江", "浙兵": "浙江", "浙闽": "浙江",
                "其余诸省": "其余诸省"}, None, None, "将士/军镇名 → 所属省（赏将士时加该省民心）；改用 shang set groups '<JSON>'"),
}
SUFFIX = ("将士", "乡兵", "官兵", "军士", "士卒", "边军", "守军", "诸将", "将校", "军民", "兵", "军", "镇", "")
SRCS = ("内帑", "太仓")
BOOL = ("advance", "book_skip")  # 只许 0/1

def _fail(msg, code=3):
    print(json.dumps({"错误": msg}, ensure_ascii=False)); sys.exit(code)
def cfg(w, k):
    return ((w.get("shang") or {}).get("cfg") or {}).get(k, CFG0[k][0])
def new_shang():
    return {"v": 1, "cfg": {}, "frac": {}, "hist": [], "log": []}  # cfg 只存改过的键，其余取初值（旧档缺新参数照取初值）

def resolve(sim, w, target):
    """--target → ("人", 姓名) / ("军", 省, 规范名)；不识则报错（不写档）。"""
    t = (target or "").strip()
    if not t: raise SystemExit("赏赐须给 --target 名册中人或将士/军镇（如 宣大将士）")
    R = sim.roster_map(w)
    if t in R:
        if t in w.get("roster_gone", ()): raise SystemExit("%s 已去职，不在名册" % t)
        return ("人", t)
    G = cfg(w, "groups")
    for k in sorted(G, key=len, reverse=True):
        if t.startswith(k) and t[len(k):] in SUFFIX:
            pv = G[k]
            if pv not in w["prov"]: raise SystemExit("赏赐参数 groups：%s → %s 不是省名" % (k, pv))
            return ("军", pv, k + (t[len(k):] or "将士"))
    raise SystemExit("赏赐 --target 须为名册中人（%s…）或将士/军镇（%s + 将士/官兵/边军…）：%s" % (
        "、".join(list(R)[:4]), "/".join(list(G)[:6]), t))

def default_actor(sim, w, src):
    """未给 --actor：内帑 → 管内帑者（贵妃·总会，出缺则司礼监）；太仓 → 户部。"""
    R = sim.roster_map(w)
    posts = ("贵妃·总会", "司礼监") if src == "内帑" else ("户部",)
    for p in posts:
        n = next((k for k, v in R.items() if v[0] == p), None)
        if n: return n
    return next(iter(R))

def _floor1(x):
    return math.floor(x * 10 + 1e-9) / 10.0

def _gain(raw, frac_key, F, cur, ceil):
    """整数增量（存档里忠/民心是整数）：raw+零头 取整，余数结转；到 ceil 封顶、余数作废。返回 (整数增量, 说明)。"""
    tot = raw + F.get(frac_key, 0.0)
    n = int(math.floor(tot + 1e-9))
    room = max(0, int(ceil) - int(cur))
    if n >= room:
        F.pop(frac_key, None)
        return room, ("已至%s封顶" % ceil if room < n or room == 0 else "")
    F[frac_key] = round(tot - n, 6)
    if F[frac_key] <= 1e-9: F.pop(frac_key)
    return n, ""

def settle(sim, w, a, notes):
    src = a.src
    if src not in SRCS: _fail("赏赐 --src 只许 内帑 或 太仓（收到：%s）" % src)
    amt = sim.num(a.amount, "--amount")
    if amt <= 0: raise SystemExit("赏赐须给 --amount（万两，可小数，如 0.005 = 五十两）")
    tg = resolve(sim, w, a.target)
    key = "nt" if src == "内帑" else "tc"
    S = w.get("shang") or new_shang(); F = S["frac"]; fk = "银:" + src
    owed = F.get(fk, 0.0) + amt
    if owed > max(0.0, w[key]) + 1e-9:
        _fail("%s只余%.1f万两（另有未扣零头%g），不足赏%g万两；未赏、未推进" % (src, w[key], F.get(fk, 0.0), amt))
    w["shang"] = S
    # 1. 扣银（零头结转）
    cut = _floor1(owed); F[fk] = round(owed - cut, 6)
    if F[fk] <= 1e-9: F.pop(fk)
    if cut > 0:
        sim.eff(w, key, -cut); w["acc"]["out"] = sim.r1(w["acc"]["out"] + cut)
    if key == "nt" and cfg(w, "nt_neiwan"):
        sim.eff(w, "fac:neiwan", -cfg(w, "nt_neiwan")); notes.append("赏出内帑，内廷不悦（内廷−%g）" % cfg(w, "nt_neiwan"))
    notes.append("赏银 %g 万两出%s：实扣 %.1f%s" % (amt, src, cut, "，未扣零头 %g（满0.1万两并扣）" % F[fk] if F.get(fk) else ""))
    # 2. 窗口（含本旬）内旧赏
    t = w["turn"]; win = int(cfg(w, "win_turns"))
    S["hist"] = [h for h in S["hist"] if h["t"] > t - win]
    tkey = tg[1] if tg[0] == "人" else "军:" + tg[1]
    same = sum(1 for h in S["hist"] if h["to"] == tkey)
    dec = float(cfg(w, "decay")) ** same
    # 3. 效果
    if tg[0] == "人":
        n = tg[1]; L = w["loy"].get(n, sim.DEFAULT_LOY)
        raw = min(float(cfg(w, "loy_cap")), float(cfg(w, "loy_base")) + float(cfg(w, "loy_per_wan")) * amt) * dec
        g, why = _gain(raw, "忠:" + n, F, L[0], cfg(w, "loy_ceil"))
        if g: sim.eff(w, "loy:" + n, g)
        elif n not in w["loy"]: w["loy"][n] = list(sim.DEFAULT_LOY)  # 物化默认忠/好，便于对账
        notes.append("赏%s：忠 +%.2f%s → 实 +%d%s%s" % (n, raw, "（第%d次，×%g）" % (same + 1, dec) if same else "", g,
                                                  "，零头 %g" % F["忠:" + n] if F.get("忠:" + n) else "", "，" + why if why else ""))
        title = "赏%s 银%g万两(%s)" % (n, amt, src)
    else:
        pv = tg[1]; cur = w["prov"][pv]["min"]
        raw = min(float(cfg(w, "grp_cap")), float(cfg(w, "grp_per_wan")) * amt) * dec
        g, why = _gain(raw, "民:" + pv, F, cur, cfg(w, "grp_ceil"))
        if g: sim.eff(w, "min:" + pv, g)
        notes.append("赏%s：%s民心 +%.2f%s → 实 +%d%s%s" % (tg[2], pv, raw, "（第%d次，×%g）" % (same + 1, dec) if same else "", g,
                                                       "，零头 %g" % F["民:" + pv] if F.get("民:" + pv) else "", "，" + why if why else ""))
        title = "赏%s 银%g万两(%s)" % (tg[2], amt, src)
    # 4. 滥赏副作用（温和）
    S["hist"].append({"t": t, "to": tkey, "amt": amt, "src": src})
    big = cfg(w, "big_person") if tg[0] == "人" else cfg(w, "big_group")
    if amt > big and cfg(w, "big_dang"):
        sim.eff(w, "dang", cfg(w, "big_dang")); notes.append("厚赏逾%g万两，言官议滥赏（党争+%g）" % (big, cfg(w, "big_dang")))
    nwin = len(S["hist"])
    if nwin > int(cfg(w, "freq_max")) and cfg(w, "freq_dang"):
        sim.eff(w, "dang", cfg(w, "freq_dang")); notes.append("%d旬内赏赐%d次，频赏惹议（党争+%g）" % (win, nwin, cfg(w, "freq_dang")))
    tot = round(sum(h["amt"] for h in S["hist"]), 6)
    if tot > float(cfg(w, "win_amt")) and cfg(w, "win_min"):
        sim.eff(w, "minxin", -cfg(w, "win_min")); notes.append("%d旬内赏银共%g万两，逾%g，民议靡费（全国民心−%g）" % (win, tot, cfg(w, "win_amt"), cfg(w, "win_min")))
    j = {"d20": 0, "修正": {}, "合计": 0, "DC": 0, "DC构成": "赏赐·不掷骰", "结果": "颁赏"}
    return j, {"触发": False, "DC": 0}, {"id": "-", "t": title}

# ---------------- 只记账（advance=0）：不推进旬 ----------------
def book(sim, st, a):
    """赏赐只记账：扣银、加忠/民心、滥赏副作用（与推进时同一 settle）；不走 close_events/settle/随机事件/必发/便宜行事，回合与日期不动。
    写备份（undo 可收回；自动推进开时 last_kind=shang，不受「空旬不可收回」所限）。book_skip=1 时记 last_adv（kind=act），当日/本槽 tick 不再空推。"""
    w = st.load(); am = sim.auto_mod() if w.get("auto") else None
    if am: am.lock(st, w); w = st.load()
    if not a.actor: a.actor = default_actor(sim, w, a.src)
    ev = sim.ev_mod(); ev.begin(st, w); c_id = ev.cmd_step(w, who="皇上", note=ev.fmt_act(a))
    before = sim.flatten(w); notes = []
    with ev.step(w, "edict", who=a.actor.split("/")[0], cause=[c_id], note="赏赐·只记账"):
        j, wei, e = settle(sim, w, a, notes)
    ev.fold_last(w, lambda: sim.recompute_minxin(w))
    res = {"回合": w["turn"], "旬": w["date"], "下旬": w["date"], "推进": False, "只记账": True, "旨": "赏赐·" + e["t"], "主办": a.actor,
           "判定": dict(j, DC构成="赏赐·只记账"), "魏芷凝": wei, "变化": sim.diff(before, sim.flatten(w)), "注": notes, "唤醒": [], "待圣裁": sim.pending(w)}
    if a.note: res["原旨"] = a.note
    if am:
        with ev.step(w, "edict", who="系统", cause=[c_id], note="赏赐·只记账"):
            A = w["auto"]; A["last_kind"] = "shang"
            if cfg(w, "book_skip"): A["last_adv"] = {"date": am.today(), "turn": w["turn"], "at": am.now(), "kind": "act", "book": "赏赐"}
    st.save(w)
    chg = "；".join("%s %s" % (k, v) for k, v in list(res["变化"].items())[:6])
    st.append_log("- R%d %s｜赏赐 %s %s万两（%s，%s）｜只记账·不推进｜%s%s" % (
        w["turn"], w["date"], a.target, a.amount, a.src, a.actor, chg, ("｜旨：" + a.note) if a.note else ""))
    if am: am.unlock()
    if a.text:
        print("R%d %s（不推进）%s 经办%s" % (w["turn"], w["date"], res["旨"], a.actor))
        print("判定 赏赐·只记账 → 颁赏（不掷骰、不推进旬、无随机事件）")
        print("变化 " + "；".join("%s %s" % kv for kv in res["变化"].items()))
        for x in notes: print("· " + x)
    else: print(json.dumps(res, ensure_ascii=False, indent=1))

# ---------------- shang 命令：show / set ----------------
def cmd_shang(sim, st, a):
    w = st.load()
    if a.op == "show":
        S = w.get("shang") or {}
        print("赏赐参数（改：sim.py shang set 键 值 --by 出处；* = 已改，非初值）")
        for k, v in CFG0.items():
            x = cfg(w, k); val = json.dumps(x, ensure_ascii=False) if k == "groups" else "%g" % x
            print("  %s%s = %s%s｜%s" % ("*" if k in S.get("cfg", {}) else " ", k, val, "" if k == "groups" else "（初值 %g，%g–%g）" % (v[0], v[1], v[2]), v[3]))
        print("零头 " + (json.dumps(S.get("frac"), ensure_ascii=False) if S.get("frac") else "无"))
        print("窗口内赏赐 " + ("；".join("R%d %s %g万两(%s)" % (h["t"], h["to"], h["amt"], h["src"]) for h in S.get("hist", [])) or "无"))
        return
    if not (a.by or "").strip(): _fail("须带 --by \"出处\"（圣裁/旨意）")
    if len(a.args) != 2 or a.args[0] not in CFG0: _fail("用法：shang set %s 值 --by 出处" % "|".join(CFG0))
    k, v = a.args; spec = CFG0[k]
    if k == "groups":
        try: x = json.loads(v)
        except ValueError: _fail("groups 须为 JSON 对象，如 {\"宣大\":\"宣大\"}")
        if not isinstance(x, dict) or not x or any(p not in w["prov"] for p in x.values()):
            _fail("groups 的值须为省名：%s" % "、".join(w["prov"]))
    else:
        try: x = float(v)
        except ValueError: _fail("%s 须为数字" % k)
        if not spec[1] <= x <= spec[2]: _fail("%s 须在 %s–%s" % (k, spec[1], spec[2]))
        if k in BOOL and x not in (0, 1): _fail("%s 只许 0 或 1" % k)
        if isinstance(spec[0], int) and x == int(x): x = int(x)
    am = sim.auto_mod() if w.get("auto") else None
    if am: am.lock(st, w)
    w = st.load()
    ev = sim.ev_mod(); ev.begin(st, w); c_id = ev.cmd_step(w, who="皇上", note="shang set " + k)
    with ev.step(w, "edict", who="皇上", cause=[c_id], note="赏赐参数 " + k):
        S = w.setdefault("shang", new_shang()); old = cfg(w, k); S["cfg"][k] = x
        S["log"].append({"t": w["turn"], "k": k, "old": old, "new": x, "by": a.by.strip()})
        if am: w["auto"]["last_kind"] = "shang_set"  # 不推进；undo 可收回（不当作空旬）
    st.save(w)
    st.append_log("- R%d %s｜赏赐参数 %s：%s → %s｜据 %s" % (w["turn"], w["date"], k, json.dumps(old, ensure_ascii=False), json.dumps(x, ensure_ascii=False), a.by.strip()))
    if am: am.unlock()
    print("赏赐参数 %s：%s → %s（不推进回合；undo 可收回，或 shang set %s 旧值 --by 出处）" % (k, json.dumps(old, ensure_ascii=False), json.dumps(x, ensure_ascii=False), k))

def add_parsers(sp):
    p = sp.add_parser("shang", help="赏赐参数：show｜set 键 值 --by 出处（不推进回合）")
    p.add_argument("op", choices=["show", "set"]); p.add_argument("args", nargs="*"); p.add_argument("--by")
