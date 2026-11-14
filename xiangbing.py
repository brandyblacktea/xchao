"""乡兵（act --type 募乡兵）：在某省招募乡兵，先练后战；与京营/宣大等经制之兵分开记账，按省成军。
只有 act --type 募乡兵、出兵 --from 乡兵:省、xiang 命令，或存档已有 "xiang" 键时由 sim.py 惰性导入；
存档无 "xiang" 键时旧命令（含旧 出兵）逐字节不变。
所有数值是存档参数 w["xiang"]["cfg"]（缺键取 CFG0 初值），`sim.py xiang set 键 值 --by 出处` 改、记起居注与 xiang.log；不写死。
募兵：照数结算、不掷骰；募兵银当时付清（太仓缺省，或 内帑），国库不足即拒（退出码 3，不推进、不写档）。
  该省民心稍减（抽丁误农）；乡兵入「练」，train_xun 旬（含募兵当旬）后练成。
每旬（act 推进与自动推进 tick 都走 sim.settle）：乡兵饷（练中、练成都发）从太仓扣；太仓不足 → 欠饷部分按比例逃散并闹饷（该省民心−）。
  练成之乡兵驻沿海省（coastal）→ 倭寇稍慑（每旬 −deter_per_wan×万，封顶 deter_cap，零头结转）。
出兵 --from 乡兵:省：只用该省已练成之乡兵（不动京营）；剿倭另加 wo_mod；折损从乡兵扣。"""
import json, math, re, sys

# 键: (初值, 下限, 上限, 说明)；list 型无上下限
CFG0 = {
    "cost_per_wan": (2.0, 0, 100, "募兵银（安家、器械、号衣）：每万人一次付清（万两）；对照 出兵 每万兵需饷 2 万两"),
    "upkeep_per_wan": (0.35, 0, 10, "乡兵饷：每万人每旬（万两），练中、练成同发；对照 经制兵 10/36≈0.28"),
    "train_xun": (6, 0, 72, "练兵旬数（含募兵当旬）；0=募即可用"),
    "labor_min": (0.5, 0, 10, "募兵：每万人 该省民心 −（抽丁误农；四舍五入取整）"),
    "labor_cap": (2, 0, 20, "募兵：单次该省民心降幅上限"),
    "desert_rate": (0.3, 0, 1, "欠饷：逃散比例 = 欠饷占应发之比 × 此数 × 现有兵数"),
    "short_min": (1, 0, 10, "欠饷之旬：该省民心 −（闹饷）"),
    "deter_per_wan": (0.1, 0, 5, "练成乡兵驻沿海省：每万人每旬 倭寇 −（零头结转）"),
    "deter_cap": (0.5, 0, 10, "倭寇慑服：每旬合计上限"),
    "chu_per_wan": (1.0, 0, 10, "出兵 --from 乡兵：每万兵需行粮（万两；拨足 +2、不足 −3，同 出兵）；经制兵出兵是 2"),
    "wo_mod": (1, 0, 5, "出兵 --from 乡兵 剿倭：修正 +（熟悉水土）"),
    "max_per_prov": (10.0, 0, 1000, "每省乡兵（练中+练成）合计上限（万）"),
    "min_n": (0.1, 0, 100, "单次最少募（万）"),
    "coastal": (["浙江", "其余诸省"], None, None, "沿海省（乡兵可慑倭）"),
    "usual": (["浙江", "其余诸省"], None, None, "惯常募乡兵之省；他省也可募，但注明「非常例」"),
}
LISTS = ("coastal", "usual")
ALIAS = {"浙闽": "浙江", "浙": "浙江", "两浙": "浙江", "福建": "其余诸省", "闽": "其余诸省", "广东": "其余诸省", "粤": "其余诸省",
         "南直隶": "其余诸省", "山东": "其余诸省", "京畿": "北直隶", "京师": "北直隶", "宣府": "宣大", "大同": "宣大"}
SRCS = ("太仓", "内帑")

def _fail(msg, code=3):
    print(json.dumps({"错误": msg}, ensure_ascii=False)); sys.exit(code)
def cfg(w, k):
    return ((w.get("xiang") or {}).get("cfg") or {}).get(k, CFG0[k][0])
def new_xiang():
    return {"v": 1, "cfg": {}, "units": {}, "frac": {}, "log": []}  # units: 省 → [{"n":万,"left":余练旬,"t0":募旬}]
def r2(x):
    return round(x + 1e-9, 2)
def _floor1(x):
    return math.floor(x * 10 + 1e-9) / 10.0

def resolve_prov(w, t):
    """--target 省名（或别名）→ (省, 说明)。不识则报错。"""
    t = (t or "").strip()
    for suf in ("乡兵", "兵", ""):
        if suf and t.endswith(suf): t = t[:-len(suf)]; break
    if not t: raise SystemExit("募乡兵须给 --target 省名（%s）" % "/".join(w["prov"]))
    if t in w["prov"]: return t, ""
    if t in ALIAS and ALIAS[t] in w["prov"]:
        return ALIAS[t], ("%s 不单列，并入%s" % (t, ALIAS[t]) if ALIAS[t] == "其余诸省" else "")
    raise SystemExit("募乡兵 --target 须为省名（%s；或 浙闽/福建/广东 等别名）：%s" % ("/".join(w["prov"]), t))

def default_actor(sim, w):
    """未给 --actor：兵部主办。"""
    R = sim.roster_map(w)
    return next((k for k, v in R.items() if v[0] == "兵部"), None) or next(iter(R))

def total(w, pv): return r2(sum(b["n"] for b in (w.get("xiang") or {}).get("units", {}).get(pv, [])))
def ready(w, pv): return r2(sum(b["n"] for b in (w.get("xiang") or {}).get("units", {}).get(pv, []) if b["left"] <= 0))
def training(w, pv): return r2(sum(b["n"] for b in (w.get("xiang") or {}).get("units", {}).get(pv, []) if b["left"] > 0))

def flat(w, o):
    """供 sim.flatten：只在存档有 xiang 时追加（旧档 flatten 不变）。"""
    for pv in w["xiang"].get("units", {}):
        o[pv + "乡兵"] = total(w, pv); o[pv + "乡兵练成"] = ready(w, pv)

def status_line(w):
    U = w["xiang"].get("units", {})
    if not U: return "乡兵：无"
    parts = []
    for pv, B in U.items():
        tr = [b for b in B if b["left"] > 0]
        parts.append("%s %g万（练成%g%s）" % (pv, total(w, pv), ready(w, pv),
                     "，练中" + "、".join("%g万余%d旬" % (b["n"], b["left"]) for b in tr) if tr else ""))
    return "乡兵：" + "；".join(parts) + "｜饷每旬约 %.2f 万两" % (sum(total(w, p) for p in U) * float(cfg(w, "upkeep_per_wan")))

def _cut(w, pv, amt, ready_only):
    """从该省乡兵减 amt 万（ready_only：只减练成者；否则先减练中、后减练成）。返回实减。"""
    B = w["xiang"]["units"].get(pv, []); left = r2(amt)
    order = [b for b in B if b["left"] <= 0] if ready_only else sorted(B, key=lambda b: -b["left"])
    for b in order:
        if left <= 0: break
        d = min(b["n"], left); b["n"] = r2(b["n"] - d); left = r2(left - d)
    w["xiang"]["units"][pv] = [b for b in B if b["n"] > 0]
    if not w["xiang"]["units"][pv]: del w["xiang"]["units"][pv]
    return r2(amt - left)

# ---------------- 募乡兵（旨意；不掷骰，照常推进一旬） ----------------
def recruit(sim, w, a, notes):
    src = a.src
    if src not in SRCS: _fail("募乡兵 --src 只许 太仓 或 内帑（收到：%s）" % src)
    pv, al = resolve_prov(w, a.target)
    n = sim.num(a.troops, "--troops")
    if n <= 0: raise SystemExit("募乡兵须给 --troops 兵数（万，如 3 = 三万人）")
    if n < float(cfg(w, "min_n")) - 1e-9: raise SystemExit("募乡兵至少 %g 万" % cfg(w, "min_n"))
    n = r2(n); have = total(w, pv); cap = float(cfg(w, "max_per_prov"))
    if have + n > cap + 1e-9: _fail("%s乡兵已有 %g 万，再募 %g 万逾上限 %g 万（xiang set max_per_prov 可改）；未募、未推进" % (pv, have, n, cap))
    cost = sim.r1(n * float(cfg(w, "cost_per_wan")))
    key = "nt" if src == "内帑" else "tc"
    if cost > max(0.0, w[key]) + 1e-9: _fail("%s只余%.1f万两，不足募兵银 %.1f 万两（%g万×%g）；未募、未推进" % (src, w[key], cost, n, cfg(w, "cost_per_wan")))
    X = w.setdefault("xiang", new_xiang())
    if al: notes.append(al)
    if pv not in cfg(w, "usual"): notes.append("%s募乡兵非常例（惯常：%s），照募" % (pv, "、".join(cfg(w, "usual"))))
    paid, _ = sim.pay(w, src, cost, notes) if cost > 0 else (0.0, src)
    a.amount = "%g" % paid  # 起居注显示实付
    g = min(int(cfg(w, "labor_cap")), int(math.floor(n * float(cfg(w, "labor_min")) + 0.5)))
    if g: sim.eff(w, "min:" + pv, -g)
    tx = int(cfg(w, "train_xun"))
    X["units"].setdefault(pv, []).append({"n": n, "left": tx, "t0": w["turn"]})
    notes.append("募%s乡兵 %g 万：募兵银 %.1f 万两出%s；%s民心 −%d（抽丁误农）；练 %d 旬（含本旬）后可用；饷每旬 %.2f 万两出太仓" % (
        pv, n, paid, src, pv, g, tx, n * float(cfg(w, "upkeep_per_wan"))))
    j = {"d20": 0, "修正": {}, "合计": 0, "DC": 0, "DC构成": "募兵·不掷骰", "结果": "募成"}
    return j, {"触发": False, "DC": 0}, {"id": "-", "t": "募%s乡兵 %g万 银%.1f(%s)" % (pv, n, paid, src)}

# ---------------- 每旬：饷、逃散、练兵、慑倭（sim.settle 内调用） ----------------
def tick(sim, w, notes):
    """返回本旬实发乡兵饷（计入军费）。"""
    X = w["xiang"]; U = X.get("units", {}); F = X.setdefault("frac", {})
    if not U: return 0.0
    tot = r2(sum(total(w, p) for p in U))
    owed = F.get("饷", 0.0) + tot * float(cfg(w, "upkeep_per_wan"))
    cut = _floor1(owed); avail = max(0.0, w["tc"])
    if cut <= avail + 1e-9:
        F["饷"] = round(owed - cut, 6); paid = cut
    else:
        paid = _floor1(avail); F.pop("饷", None)
        short = (cut - paid) / cut if cut > 0 else 0.0
        for pv in list(U):
            loss = r2(total(w, pv) * short * float(cfg(w, "desert_rate")))
            if loss > 0: _cut(w, pv, loss, False)
            if cfg(w, "short_min"): sim.eff(w, "min:" + pv, -cfg(w, "short_min"))
            notes.append("太仓不足，%s乡兵欠饷 %.0f%%：逃散 %g 万，闹饷（%s民心−%g）" % (pv, short * 100, loss, pv, cfg(w, "short_min")))
    if F.get("饷", 1) <= 1e-9: F.pop("饷", None)
    if paid > 0: sim.eff(w, "tc", -paid); w["acc"]["mil"] = sim.r1(w["acc"]["mil"] + paid)
    for pv, B in U.items():
        for b in B:
            if b["left"] > 0:
                b["left"] -= 1
                if b["left"] == 0: notes.append("%s乡兵 %g 万练成，可出兵（出兵 --from 乡兵:%s）" % (pv, b["n"], pv))
    rd = sum(ready(w, pv) for pv in U if pv in cfg(w, "coastal"))
    if rd > 0 and cfg(w, "deter_per_wan"):
        raw = min(float(cfg(w, "deter_cap")), rd * float(cfg(w, "deter_per_wan"))) + F.get("慑", 0.0)
        g = int(math.floor(raw + 1e-9)); F["慑"] = round(raw - g, 6)
        if F["慑"] <= 1e-9: F.pop("慑")
        if g: sim.eff(w, "wokou", -g); notes.append("沿海乡兵 %g 万驻防，倭寇稍慑（−%d）" % (rd, g))
    return paid

# ---------------- 出兵 --from 乡兵:省 ----------------
def from_prov(w, frm):
    m = re.match(r"^\s*乡兵\s*[:：]\s*(\S+)\s*$", frm or "")
    if not m: raise SystemExit("出兵 --from 须为 乡兵:省名（如 乡兵:浙江）")
    pv, _ = resolve_prov(w, m.group(1))
    return pv

def check(w, pv, troops):
    have = ready(w, pv)
    if troops > have + 1e-9:
        tr = training(w, pv)
        raise SystemExit("出兵 %g 万超出%s乡兵已练成 %g 万%s" % (troops, pv, have, "（另有练中 %g 万）" % tr if tr else ""))

def lose(w, pv, amt):
    return _cut(w, pv, amt, True)

# ---------------- xiang 命令：show / set / disband ----------------
def cmd_xiang(sim, st, a):
    w = st.load()
    if a.op == "show":
        X = w.get("xiang") or {}
        print("乡兵参数（改：sim.py xiang set 键 值 --by 出处；* = 已改，非初值）")
        for k, v in CFG0.items():
            x = cfg(w, k); val = json.dumps(x, ensure_ascii=False) if k in LISTS else "%g" % x
            print("  %s%s = %s%s｜%s" % ("*" if k in X.get("cfg", {}) else " ", k, val, "" if k in LISTS else "（初值 %g，%g–%g）" % (v[0], v[1], v[2]), v[3]))
        print(status_line(w) if X else "乡兵：无（存档尚未募乡兵）")
        print("零头 " + (json.dumps(X.get("frac"), ensure_ascii=False) if X.get("frac") else "无"))
        return
    if not (a.by or "").strip(): _fail("须带 --by \"出处\"（圣裁/旨意）")
    am = sim.auto_mod() if w.get("auto") else None
    if a.op == "disband":
        if len(a.args) not in (1, 2): _fail("用法：xiang disband 省 [万] --by 出处（缺万数=全数遣散；先遣练中者）")
        pv, _ = resolve_prov(w, a.args[0]); have = total(w, pv)
        if have <= 0: _fail("%s无乡兵可遣" % pv)
        n = have if len(a.args) == 1 else r2(sim.num(a.args[1], "万数"))
        if n <= 0 or n > have + 1e-9: _fail("遣散数须在 0–%g 万" % have)
        if am: am.lock(st, w)
        w = st.load()
        ev = sim.ev_mod(); ev.begin(st, w); c_id = ev.cmd_step(w, who="皇上", note="xiang disband " + pv)
        with ev.step(w, "edict", who="皇上", cause=[c_id], note="乡兵遣散 " + pv):
            got = _cut(w, pv, n, False)
            w["xiang"]["log"].append({"t": w["turn"], "k": "遣散", "pv": pv, "n": got, "by": a.by.strip()})
            if am: w["auto"]["last_kind"] = "xiang"  # 不推进；undo 可收回
        st.save(w)
        st.append_log("- R%d %s｜乡兵遣散 %s %g 万（余 %g 万）｜不推进｜据 %s" % (w["turn"], w["date"], pv, got, total(w, pv), a.by.strip()))
        if am: am.unlock()
        print("遣散%s乡兵 %g 万，余 %g 万；饷随减（不推进回合；undo 可收回）" % (pv, got, total(w, pv))); return
    if len(a.args) != 2 or a.args[0] not in CFG0: _fail("用法：xiang set %s 值 --by 出处" % "|".join(CFG0))
    k, v = a.args; spec = CFG0[k]
    if k in LISTS:
        try: x = json.loads(v)
        except ValueError: _fail("%s 须为 JSON 数组，如 [\"浙江\"]" % k)
        if not isinstance(x, list) or any(p not in w["prov"] for p in x): _fail("%s 的值须为省名数组：%s" % (k, "、".join(w["prov"])))
    else:
        try: x = float(v)
        except ValueError: _fail("%s 须为数字" % k)
        if not spec[1] <= x <= spec[2]: _fail("%s 须在 %s–%s" % (k, spec[1], spec[2]))
        if isinstance(spec[0], int) and x != int(x): _fail("%s 须为整数" % k)
        if isinstance(spec[0], int): x = int(x)
    if am: am.lock(st, w)
    w = st.load()
    ev = sim.ev_mod(); ev.begin(st, w); c_id = ev.cmd_step(w, who="皇上", note="xiang set " + k)
    with ev.step(w, "edict", who="皇上", cause=[c_id], note="乡兵参数 " + k):
        X = w.setdefault("xiang", new_xiang()); old = cfg(w, k); X["cfg"][k] = x
        X["log"].append({"t": w["turn"], "k": k, "old": old, "new": x, "by": a.by.strip()})
        if am: w["auto"]["last_kind"] = "xiang_set"  # 不推进；undo 可收回（不当作空旬）
    st.save(w)
    st.append_log("- R%d %s｜乡兵参数 %s：%s → %s｜据 %s" % (w["turn"], w["date"], k, json.dumps(old, ensure_ascii=False), json.dumps(x, ensure_ascii=False), a.by.strip()))
    if am: am.unlock()
    print("乡兵参数 %s：%s → %s（不推进回合；undo 可收回，或 xiang set %s 旧值 --by 出处）" % (k, json.dumps(old, ensure_ascii=False), json.dumps(x, ensure_ascii=False), k))

def add_parsers(sp):
    p = sp.add_parser("xiang", help="乡兵：show｜set 键 值 --by 出处｜disband 省 [万] --by 出处（均不推进回合）")
    p.add_argument("op", choices=["show", "set", "disband"]); p.add_argument("args", nargs="*"); p.add_argument("--by")
