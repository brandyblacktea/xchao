# -*- coding: utf-8 -*-
"""开放旨意（O1–O5）：模型把任意旨意拆成「原语 + 档位」，本模块定数值、限幅、价值守恒、DC 并结算。
只在 `sim.py open …`、play 开放路径、或存档里已有开放事项（src=open）时由 sim.py 惰性导入；纯标准库。
模型只给档位（小/中/大/极），一切数值出自下面的价目表。"""
import json, os, re, hashlib

VER = "o1"           # 价目表版本；改表须升版本，缓存随之失效
TIERS = ["小", "中", "大", "极"]
MAX_OPS = 4          # 卡数：单旨原语上限
MAX_PROJ = 3         # 卡数：同时在办的开放事项（廷议不计）
MAX_DECREE = 2       # 卡数：同时在行的开放政令
REPEAT_WIN = 6       # 递减窗口（旬）
# 一次性增减（每档）：民心/势/忠好/北虏倭寇党争 为点；税为 %
MAG = {"min": (2, 4, 6, 8), "minxin": (2, 4, 6, 8), "tax": (3, 6, 10, 15), "pop": (1, 3, 6, 10),
       "pgrain": (2, 4, 8, 12), "fac": (2, 4, 6, 8), "loy": (2, 4, 6, 8), "fav": (2, 4, 6, 8),
       "beilu": (2, 4, 6, 8), "wokou": (2, 4, 6, 8), "dang": (2, 4, 6, 8)}
KEY_CAP = 8          # 单旨同一 key 一次性净变动上限（= 极档）
PROJ_COST = (15, 30, 150, 500)   # 开放事项所需（万两）
PROJ_TURNS = (6, 6, 24, 72)
FIRST_PAY = (1.0, 1.0, 0.3, 0.1) # 首付比例（大、极分期；余款用「拨款」追加）
DECREE_UPKEEP = (0.5, 1.0, 2.0, 5.0)   # 开放政令维持费（万两/旬）
DECREE_TURNS = (36, 36, 36, 72)
LIFE_MULT = 2        # 政令/在建每旬效果：一生总量 = 档位幅度 × 2，均摊到各旬
# 银当量（价值守恒用，万两/单位）
VAL = {"minxin": 3.0, "min": 1.0, "min:其余诸省": 2.0, "beilu": 2.0, "wokou": 2.0, "dang": 2.0, "fac": 1.0, "loy": 1.0, "fav": 1.0,
       "pop": 2.0, "pgrain": 1.0}
CONSERVE = 1.2       # 收益 ≤ 1.2 × 代价
# 模型可用的 key（中文）→ eff 键前缀
KEYMAP = {"民心": "min", "税": "tax", "人口": "pop", "存粮": "pgrain", "势": "fac", "忠": "loy", "好": "fav",
          "北虏": "beilu", "倭寇": "wokou", "党争": "dang"}
FORBID = ("太仓", "内帑", "太仓粮", "银", "粮", "兵", "tc", "nt", "grain", "army")
WORLDLY = ("点石成金", "长生", "不死", "成仙", "呼风唤雨", "撒豆成兵", "死而复生", "起死回生", "移山", "炼丹求仙", "天降",
           "飞升", "升仙", "登仙", "修仙", "求仙", "仙丹", "仙药", "金丹", "炼丹", "不老", "永生", "通神", "召神", "刀枪不入", "仙术", "法术", "填海")
# 世外之事：程序只标注「世外」、挂待票拟（内阁票拟、司礼监批红、皇上裁定），不替皇上判准驳（皇上 10/22 10:30）
PIAONI = "待内阁票拟、司礼监批红，呈皇上裁定"
# 总会账本铁律（不是内容判断）：总会不得凭空生银/印钞，太仓不入总会，分红只在年结按三分（Z4）
ZH_FORBID_RE = re.compile(r"(总会|皇产).{0,8}(印钞|印宝钞|发钞|铸钱|凭空|生银|变出)|(印钞|宝钞|铸钱).{0,8}(总会|皇产)|太仓.{0,10}(入|拨|挪|注|归).{0,4}总会|"
                          r"总会.{0,8}(分红|派息).{0,10}(即|立|当即|马上|先|预)|(即|立|先|预).{0,4}(分红|派息)")
OTHER_PROVS = ("福建", "广东", "广西", "南直隶", "南京", "江南", "山西", "陕西", "湖广", "江西", "四川", "云南", "贵州", "河南", "山东", "辽东", "闽", "粤", "全国各省")
NOFREE_RE = re.compile(r"不费|无需|无须|不遣|不行一政|空言|不劳|免费|零两|分文|一钱不|一文不|凭空|自行充|自足|一夕|无中生有|不出钱|不花|不动帑|不费国帑")
OPS = ("spend", "adj", "project", "decree", "favor", "reject", "story")

class OpenError(Exception):
    pass

def tidx(t):
    if t not in TIERS: raise OpenError("档位须为 小/中/大/极（收到：%s）" % t)
    return TIERS.index(t)

# ---------------- 规范化与缓存 ----------------
def norm(s):
    try:
        from opennorm import normalize_edict  # Pi 写的规范化（O1）
    except Exception:
        normalize_edict = None
    if normalize_edict is None:
        return re.sub(r"[\s，。、；：！？「」『』“”‘’（）()《》…—·,.;:!?\"']", "", s)
    return normalize_edict(s)

def cache_key(edict):
    return hashlib.sha256(("%s|%s" % (VER, norm(edict))).encode("utf-8")).hexdigest()[:16]

def cache_path(dirn): return os.path.join(dirn, "open_cache.json")

def cache_get(dirn, edict):
    p = cache_path(dirn)
    if not os.path.exists(p): return None
    try: return json.load(open(p, encoding="utf-8")).get(cache_key(edict))
    except ValueError: return None

def cache_put(dirn, edict, plan):
    p = cache_path(dirn); c = {}
    if os.path.exists(p):
        try: c = json.load(open(p, encoding="utf-8"))
        except ValueError: c = {}
    c[cache_key(edict)] = {"norm": norm(edict), "plan": plan, "ver": VER}
    tmp = p + ".tmp"
    with open(tmp, "w", encoding="utf-8") as f: json.dump(c, f, ensure_ascii=False, indent=1)
    os.replace(tmp, p)

# ---------------- 校验 ----------------
def _key(sim, w, k):
    """中文 key → eff 键。例：民心:浙江 → min:浙江；民心:全国 → minxin；势:内阁 → fac:neige；好:沈清漪 → fav:沈清漪。"""
    if not isinstance(k, str): raise OpenError("key 不合法")
    k = k.strip().replace("：", ":")
    if any(k.startswith(f) for f in FORBID): raise OpenError("「%s」不可直接增减（钱粮兵须实付，不得凭空）" % k)
    head, _, arg = k.partition(":")
    pre = KEYMAP.get(head)
    if pre is None: raise OpenError("key「%s」不在白名单（%s）" % (k, "、".join(KEYMAP)))
    if pre in ("beilu", "wokou", "dang"): return pre
    if pre == "min" and arg in ("", "全国"): return "minxin"
    if pre in ("min", "tax", "pop", "pgrain"):
        if arg not in sim.PROVS: arg = next((p for p in sim.PROVS if p[:2] in arg), arg)  # 浙闽→浙江、北直→北直隶
        if arg not in sim.PROVS and arg in OTHER_PROVS: arg = "其余诸省"
        if arg not in sim.PROVS: raise OpenError("省名须为：" + "、".join(sim.PROVS))
        return "%s:%s" % (pre, arg)
    if pre == "fac":
        fk = sim.FAC_ALIAS.get(arg, arg)
        if fk not in sim.FAC_CN: raise OpenError("派系须为：内阁/司礼监/都察院/锦衣卫/内廷（收到：%s）" % arg)
        return "fac:" + fk
    if arg not in sim.roster_map(w) and arg not in w["loy"]: raise OpenError("无此人：%s" % arg)
    return "%s:%s" % (pre, arg)

def _sign(d):
    if d not in ("+", "-", "−"): raise OpenError("dir 须为 + 或 -")
    return 1 if d == "+" else -1

def _effs(sim, w, lst, dropped):
    out = []
    for d in lst or []:
        try: out.append(_eff(sim, w, d))
        except OpenError as ex: dropped.append(str(ex))
    return out

def _eff(sim, w, e, scope_default=None):
    """{key, dir, tier} → (eff键, 数值)。"""
    if not isinstance(e, dict): raise OpenError("效果须为对象")
    k = _key(sim, w, e.get("key"))
    s = _sign(e.get("dir")); t = tidx(e.get("tier", "小"))
    base = k.split(":")[0]
    if base in ("pop", "pgrain") and s > 0: raise OpenError("人口、存粮不可凭空增加")
    return k, s * MAG[base][t]

def is_benefit(k, v):
    b = k.split(":")[0]
    if b in ("beilu", "wokou", "dang"): return v < 0
    return v > 0

def val(w, k, v):
    """一项增减的银当量（万两，绝对值）。1% 省税 ≈ 该省两旬税额；其余按 VAL。"""
    b = k.split(":")[0]
    if b == "tax": return abs(v) * w["prov"][k.split(":", 1)[1]]["tax"] / 18.0
    return abs(v) * VAL.get(k, VAL.get(b, 1.0))

def validate(sim, w, plan, edict=""):
    """模型原语 → 程序方案（含全部数值）。不合规抛 OpenError（拒办）。"""
    if not isinstance(plan, dict): raise OpenError("方案须为 JSON 对象")
    if edict and w.get("zh") and sim.zh_mod().audit_block(sim, w, edict): raise OpenError("总会账本铁律：" + sim.zh_mod().audit_block(sim, w, edict))
    if edict and w.get("zh") and ZH_FORBID_RE.search(edict): raise OpenError("总会账本铁律：总会不得凭空生银、太仓不入总会、分红只在年结按三分（%s）" % ZH_FORBID_RE.search(edict).group(0))
    ops = plan.get("ops")
    if not isinstance(ops, list) or not ops: raise OpenError("方案无原语")
    if any(isinstance(o, dict) and o.get("op") == "reject" for o in ops):
        raise OpenError(next(o.get("why") or "此旨不可施行" for o in ops if o.get("op") == "reject"))
    if len(ops) > MAX_OPS: raise OpenError("一道旨意至多 %d 项原语（收到 %d），请皇上分旨下达" % (MAX_OPS, len(ops)))
    actor = plan.get("actor"); RO = sim.roster_map(w)
    if isinstance(actor, str) and actor not in RO:  # 「礼部 柳如烟」→ 柳如烟
        actor = next((n for n in RO if n in actor), actor)
    if actor not in RO: raise OpenError("主办须为在朝大臣（收到：%s）" % actor)
    title = str(plan.get("title") or edict or "开放旨意")[:16]
    out = {"title": title, "actor": actor, "story": bool(plan.get("story")), "spend": [], "adj": {}, "projects": [], "decrees": [],
           "favor": {}, "dropped": [], "tier": 0}
    for o in ops:
        if not isinstance(o, dict) or o.get("op") not in OPS: raise OpenError("原语 op 须为：" + "/".join(OPS))
        op = o["op"]
        try:
            if op == "spend":
                src = o.get("src") or "太仓"
                if src not in (("太仓", "内帑", "太仓粮", "总会") if w.get("zh") else ("太仓", "内帑", "太仓粮")):  # 总会功能关：照旧拒（逐字节同线上）
                    raise OpenError("spend 来源须为 太仓/内帑/太仓粮" + ("/总会" if w.get("zh") else ""))
                amt = _amt(sim, o.get("amt"), edict)
                if amt is not None and not 0 < amt <= 1000: raise OpenError("spend 数额须在 0–1000 万")
                out["spend"].append({"src": src, "amt": amt})
            elif op in ("adj", "favor"):
                if op == "favor":
                    who = o.get("who") or ""
                    o = dict(o, key=("势:" + who) if who in sim.FAC_ALIAS or who in sim.FAC_CN.values() else ("好:" + who))
                try: k, v = _eff(sim, w, o)
                except OpenError as ex:
                    if "档位" in str(ex): raise
                    out["dropped"].append(str(ex)); continue
                out["tier"] = max(out["tier"], tidx(o.get("tier", "小")))
                out["adj"][k] = out["adj"].get(k, 0) + v
            elif op == "project":
                t = tidx(o.get("tier", "小")); out["tier"] = max(out["tier"], t)
                done = _effs(sim, w, o.get("done"), out["dropped"])[:3]
                per = _effs(sim, w, o.get("per"), out["dropped"])[:2]
                if any(is_benefit(k, v) for k, v in per):  # 在建期只许代价；收益项删去（不挪进告成，免模型借此加码）
                    out["dropped"].append("在建期收益不计"); per = [(k, v) for k, v in per if not is_benefit(k, v)]
                out["projects"].append({"name": str(o.get("name") or title)[:12], "kind": o.get("kind") or "工程", "t": t,
                                        "need": PROJ_COST[t], "turns": PROJ_TURNS[t], "done": done, "per": per})
            elif op == "decree":
                t = tidx(o.get("tier", "小")); out["tier"] = max(out["tier"], t)
                per = _effs(sim, w, o.get("per"), out["dropped"])[:3]
                if not per: raise OpenError("政令须有每旬效果")
                out["decrees"].append({"name": str(o.get("name") or title)[:12], "t": t, "upkeep": DECREE_UPKEEP[t],
                                       "turns": DECREE_TURNS[t], "per": per})
            elif op == "story":
                out["story"] = True
        except (TypeError, ValueError):
            raise OpenError("原语字段不合法：%s" % json.dumps(o, ensure_ascii=False)[:60])
    out["nocost"] = bool(edict and NOFREE_RE.search(edict))  # 圣意明言不出代价
    sw = next((x for x in WORLDLY if x in (edict or "")), None)
    if sw: out["shiwai"] = sw  # 只标注，不驳
    for k in list(out["adj"]):
        out["adj"][k] = max(-KEY_CAP, min(KEY_CAP, out["adj"][k]))
    if out["story"] and not out["projects"] and not out["spend"]:  # 纯礼仪也须实花：按小档礼仪事项记代价
        out["projects"].append({"name": title[:8], "kind": "礼仪", "t": 0, "need": PROJ_COST[0], "turns": PROJ_TURNS[0], "done": [], "per": []})
    if not (out["adj"] or out["projects"] or out["decrees"] or out["spend"]):
        raise OpenError("此旨无可施行之项" + ("：" + "；".join(out["dropped"][:2]) if out["dropped"] else ""))
    return out

def _amt(sim, a, edict):
    """spend 数额 → 万两。只认原旨里明说的数：「1」「10000」（两）「二两」「1万两」都对照原旨；对不上即拒（模型不得自定钱数）。"""
    if a in (None, ""): return None
    import play
    s = play.normalize(str(a)) if isinstance(a, str) else str(a)
    m = re.search(r"(\d+(?:\.\d+)?)\s*(万)?\s*(两|文|石)?", s)
    if not m: raise OpenError("spend 数额不合法：%s" % a)
    v = float(m.group(1)); unit = m.group(2), m.group(3)
    if not unit[0] and not unit[1] and edict:  # 裸数：看原旨里这个数后面跟的是「万」还是「两」
        ne = play.normalize(edict); num = m.group(1).rstrip("0").rstrip(".") if "." in m.group(1) else m.group(1)
        if re.search(r"(?<![\d.])%s两" % re.escape(num), ne) and not re.search(r"(?<![\d.])%s万" % re.escape(num), ne): unit = (None, "两")
    cands = [v] if unit[0] else ([v / 10000.0] if unit[1] == "两" else [v / 1e7] if unit[1] == "文" else [v, v / 10000.0])
    for c in cands:
        if c > 0 and (not edict or _amt_in_edict(sim, c, edict) or (c < 1 and _amt_in_edict(sim, c * 10000, edict))):
            return round(c, 4)
    raise OpenError("数额 %s 不见于原旨（模型不得自定钱数）" % a)

def _amt_in_edict(sim, amt, edict):
    try:
        import play
        vals = play.numbers_in(edict) | play.numbers_in(play.normalize(edict))
    except Exception:
        vals = set(float(x) for x in re.findall(r"\d+(?:\.\d+)?", edict))
    return round(amt, 1) in vals

# ---------------- 定价：代价、收益、折扣、DC ----------------
def price(sim, w, P):
    """返回 {cost, benefit, factor, dc, dc_parts, pay:[(src,amt)], cards…}；数值全出自价目表。"""
    cost = 0.0; benefit = 0.0; pays = []
    proj_need = sum(p["need"] for p in P["projects"])
    first = sum(p["need"] * FIRST_PAY[p["t"]] for p in P["projects"])
    # 钱：旨意给了数额就照付；否则按开放事项首付；没有事项、没给数额 → 不出钱
    given = [s for s in P["spend"] if s["amt"] is not None]
    if given:
        for s in given: pays.append((s["src"], s["amt"]))
    elif first > 0:
        src = P["spend"][0]["src"] if P["spend"] else "太仓"
        pays.append((src, round(first, 1)))
    if w.get("zh"):  # 总会出钱：大额须总裁加签
        big = w["zh"]["rule"]["big"]
        if any(src == "总会" and amt >= big for src, amt in pays) and not sim.zh_mod().cosigner(sim, w):
            raise OpenError("总会大额支出（≥%g万两）须总裁加签，名册无总裁" % big)
    cost += proj_need                                   # 事项所需全额计入代价（承诺），首付不重复计
    if not P["projects"]: cost += sum(a for _, a in pays)
    for d in P["decrees"]:
        cost += d["upkeep"] * d["turns"]
    ben_items = []
    for k, v in P["adj"].items():
        x = val(w, k, v)
        if is_benefit(k, v): benefit += x; ben_items.append(k)
        else: cost += x
    for p in P["projects"]:
        for k, v in p["done"]:
            x = val(w, k, v)
            if is_benefit(k, v): benefit += x
            else: cost += x
        for k, v in p["per"]:
            cost += val(w, k, v) * LIFE_MULT
    for d in P["decrees"]:
        for k, v in d["per"]:
            x = val(w, k, v) * LIFE_MULT
            if is_benefit(k, v): benefit += x
            else: cost += x
    factor = 1.0; verdict = "足"
    if benefit > 0 and cost <= 0: raise OpenError("此旨只有好处而无任何代价，天下无白得之利，不予施行")
    if P.get("nocost") and (benefit > 0 or P["projects"] or P["decrees"]): raise OpenError("圣意明言不出代价，而天下无白得之利，不予施行")
    if benefit > CONSERVE * cost: factor = round(CONSERVE * cost / benefit, 2); verdict = "折"
    # 递减：同类开放旨意 6 旬内重复
    sig = signature(P); k = sum(1 for h in w.get("openh", []) if h["sig"] == sig and w["turn"] - h["turn"] < REPEAT_WIN)
    if k: factor = round(factor * 0.5 ** k, 2)
    hurt = sorted({kk for kk, v in P["adj"].items() if kk.startswith("fac:") and v < 0})
    dc_parts = {"开放旨意": 12, "档位": 2 * P["tier"], "伤派系": 2 * min(2, len(hurt)), "重复": 2 * k}
    dc = sum(dc_parts.values())
    return {"cost": round(cost, 1), "benefit": round(benefit, 1), "factor": factor, "verdict": verdict, "repeat": k,
            "pays": pays, "dc": max(8, min(20, dc)), "dc_parts": dc_parts, "hurt": hurt, "sig": sig}

def signature(P):
    ks = sorted(set([k for k, v in P["adj"].items() if is_benefit(k, v)] + [d["name"] for d in P["decrees"]] + [p["name"] for p in P["projects"]]))
    return "|".join(ks)

def cards(w, P):
    np_ = sum(1 for e in w["active"] if e.get("src") == "open" and e.get("k") == "project")
    nd = sum(1 for e in w["active"] if e.get("src") == "open" and e.get("k") == "decree")
    if np_ + len(P["projects"]) > MAX_PROJ: raise OpenError("开放事项同时至多 %d 件（在办 %d），须先告成或罢去一件" % (MAX_PROJ, np_))
    if nd + len(P["decrees"]) > MAX_DECREE: raise OpenError("开放政令同时至多 %d 项（在行 %d），须先罢去一项" % (MAX_DECREE, nd))
    names = {e["t"] for e in w["active"]}
    for x in P["projects"] + P["decrees"]:
        if x["name"] in names: raise OpenError("「%s」已在办，不必重颁" % x["name"])

# ---------------- 结算 ----------------
OUT_MULT = {"大成": 1.25, "成": 1.0, "败": 0.5, "大败": 0.0}

def _apply(sim, w, k, v):
    if k.split(":")[0] in ("tax",): sim.eff(w, k, round(v, 1))
    else: sim.eff(w, k, int(round(v)))

def settle_open(sim, w, a, dice, notes, P, pr, extra_dc=None):
    """一道开放旨意：付钱 → 掷骰 → 一次性增减 → 立事项/颁政令。返回 (判定, 魏, 事项摘要, 主项ids, 开放摘要)。"""
    paid_total = 0.0; asked = 0.0
    for src, amt in pr["pays"]:
        asked += amt
        if src == "太仓粮":
            g = sim.r1(min(amt, max(0, w["grain"]))); sim.eff(w, "grain", -g); paid_total += g
        else:
            pd, s = sim.pay(w, src, amt, notes); paid_total += pd
            if pd < amt: notes.append("%s只余%.1f万两，实付%.1f" % (s, pd, pd))
    funded = (paid_total >= asked - 1e-9) if asked else None
    wei = sim.wei_check(w, dice, "fac:silijian" in pr["hurt"])
    mods = sim.actor_mods(w, P["actor"], None, funded)
    ex = dict(extra_dc or {})
    j = sim.roll(w, dice, pr["dc"], mods, wei, ex)
    o = j["结果"]; m = OUT_MULT[o]; f = pr["factor"]
    applied = {}
    for k, v in P["adj"].items():
        vv = v * f * m if is_benefit(k, v) else v
        if abs(vv) >= 0.5 or k.startswith("tax:"):
            _apply(sim, w, k, vv); applied[k] = round(vv, 1)
    ids = []
    pay_left = paid_total
    for p in P["projects"]:
        if o == "大败":
            notes.append("%s 未及动工，%s" % (p["name"], "首付银两散失" if pay_left else "徒费廷议")); continue
        share = min(pay_left, p["need"]); pay_left -= share
        done = {}
        for k, v in p["done"]:
            done[k] = done.get(k, 0) + (round(v * f, 1) if is_benefit(k, v) else v)
        done = {k: (round(v, 1) if k.startswith("tax:") else int(round(v))) for k, v in done.items() if abs(v) >= 0.5 or k.startswith("tax:")}
        due = int(-(-p["turns"] // m)) if m > 0 else p["turns"]  # 办得不顺（败，进度减半）则期限相应放宽；钱不到位仍会搁置
        e = sim.new_ev(w, t=p["name"], who=P["actor"], k="project", due=due, p=0, r=0, cost=p["need"], fund=sim.r1(share),
                       src="open", om=m, turns=p["turns"], pf=0.0, done=done,
                       per=[[k, round(v * LIFE_MULT / p["turns"], 3), 0.0] for k, v in p["per"]])
        ids.append(e["id"]); notes.append("立项 %s %s（所需%d万两，%d旬；已付%.1f）" % (e["id"], p["name"], p["need"], p["turns"], share))
    for d in P["decrees"]:
        if o in ("败", "大败"):
            notes.append("廷臣阻挠，%s 未得颁行" % d["name"]); continue
        per = [[k, round((v * f * m if is_benefit(k, v) else v) * LIFE_MULT / d["turns"], 3), 0.0] for k, v in d["per"]]
        e = sim.new_ev(w, t=d["name"], who=P["actor"], k="decree", due=d["turns"], p=0, r=0, src="open", upkeep=d["upkeep"], per=per)
        ids.append(e["id"]); notes.append("颁行 %s %s（%d旬，维持%.1f万两/旬）" % (e["id"], d["name"], d["turns"], d["upkeep"]))
    if o == "大败":
        sim.eff(w, "minxin", -2); sim.eff(w, "loy:" + P["actor"], -5); notes.append("举措失当，朝野非议")
    if f < 1:
        notes.append("折：收益折为%s（代价%.1f、收益%.1f%s）" % (_cheng(f), pr["cost"], pr["benefit"], "，同类六旬内重复" if pr["repeat"] else ""))
    if P.get("dropped"): notes.append("不行之项：" + "；".join(P["dropped"][:2]))
    if P["story"] and not any(is_benefit(k, v) for k, v in P["adj"].items()): notes.append("此旨重在礼仪，只记代价，不添国力")
    h = [x for x in w.get("openh", []) if w["turn"] - x["turn"] < REPEAT_WIN]
    h.append({"sig": pr["sig"], "turn": w["turn"]}); w["openh"] = h
    summ = {"代价": pr["cost"], "收益": pr["benefit"], "折": f, "DC构成": pr["dc_parts"], "实付": sim.r1(paid_total), "一次性": applied}
    return j, wei, {"id": ids[0] if ids else "-", "t": P["title"]}, ids, summ

def _cheng(f):
    n = int(round(f * 100))
    if n >= 100: return "十成"
    a, b = divmod(n, 10)
    return ("%s成%s" % ("零一二三四五六七八九"[a], "零一二三四五六七八九"[b] if b else "")) if a else "%d%%" % n

def open_tingyi(sim, w, a, dice, notes, P, pr, edict):
    """极档：先开廷议（掷一次廷议骰，定之后动工 DC 的增减），待圣裁确认。不花钱。"""
    wei = sim.wei_check(w, dice, False)
    j = sim.roll(w, dice, 12 + 2 * min(2, len(pr["hurt"])), sim.actor_mods(w, P["actor"]), wei)
    o = j["结果"]; tdc = {"大成": -4, "成": -2, "败": 2, "大败": 4}[o]
    sim.eff(w, "dang", 2 if o != "大败" else 4)
    e = sim.new_ev(w, t="廷议·" + P["title"], who="皇上", k="decide", due=3, p=0, r=0, src="open", plan=P, tdc=tdc, edict=edict,
                   lv=pr["dc"])
    notes.append("此为国本大计，先付廷议：%s（%s）；须皇上圣裁准行方动工（准行时 DC%+d），三旬内不决渐废" % (
        e["id"], "廷议多从" if tdc < 0 else "廷议多阻", tdc))
    return j, wei, {"id": e["id"], "t": e["t"]}, [e["id"]], {"廷议": e["id"], "动工DC预计": max(8, min(20, pr["dc"] + tdc)),
                                                          "代价": pr["cost"], "收益": pr["benefit"], "折": pr["factor"]}

def open_piaoni(sim, w, a, dice, notes, P, pr, edict):
    """世外之事：不掷骰、不立项、不扣钱；挂待票拟（内阁票拟、司礼监批红、皇上裁定）。准 → open --confirm 照价真付、照常掷骰；驳 → open --veto。"""
    e = sim.new_ev(w, t="票拟·" + P["title"], who="皇上", k="decide", due=3, p=0, r=0, src="open", plan=P, tdc=0, edict=edict,
                   lv=pr["dc"], sw=P["shiwai"])
    notes.append("此旨涉世外（%s），程序不判准驳：%s %s，%s；准则按价目表真付代价（约%.0f万两）、照常掷骰，驳则罢议" % (
        P["shiwai"], e["id"], e["t"], PIAONI, pr["cost"]))
    j = {"d20": 0, "修正": {}, "合计": 0, "DC": 0, "DC构成": "世外·不掷骰", "结果": "待票拟"}
    return j, {"触发": False, "DC": 0}, {"id": e["id"], "t": e["t"]}, [e["id"]], {"票拟": e["id"], "世外": P["shiwai"], "准行DC预计": pr["dc"],
                                                                         "代价": pr["cost"], "收益": pr["benefit"], "折": pr["factor"]}

def tick(sim, w, notes):
    """每旬：开放事项按到位银两推进、在建代价；开放政令收维持费、施每旬效果、期满自销。"""
    for e in list(w["active"]):
        if e.get("src") != "open": continue
        if e.get("k") == "project" and e.get("p", 0) < 100:
            ratio = min(1.0, e.get("fund", 0) / float(e["cost"])) if e.get("cost") else 1.0
            e["pf"] = round(e.get("pf", 0.0) + 100.0 / e["turns"] * ratio * e.get("om", 1.0), 3)
            e["p"] = max(e["p"], min(100, int(e["pf"])))
            _per(sim, w, e)
        elif e.get("k") == "decree":
            pd, _ = sim.pay(w, "太仓", e["upkeep"])
            if pd < e["upkeep"] - 1e-9:
                w["active"].remove(e); notes.append("%s %s 太仓不支维持费，停罢" % (e["id"], e["t"])); continue
            _per(sim, w, e)
            if e.get("due", 0) <= 0:
                w["active"].remove(e); notes.append("%s %s 期满" % (e["id"], e["t"]))

def _per(sim, w, e):
    for it in e.get("per", []):
        k, step, acc = it
        new = acc + step
        if k.startswith("tax:"): d = round(new, 1) - round(acc, 1)
        else: d = int(round(new)) - int(round(acc))
        it[2] = round(new, 3)
        if d: sim.eff(w, k, round(d, 1) if k.startswith("tax:") else d)

# ---------------- 模型提示词（play 用） ----------------
OPEN_SYS = "你是X朝起居注的开放旨意书记，把皇上的旨意拆成原语，严格只输出一个JSON对象，不输出任何别的字。"

OPEN_DUTY = [("户部", "户部"), ("兵部", "兵部"), ("工部", "工部"), ("礼部", "礼部"), ("吏部", "吏部"), ("都察院", "都察院"),
             ("锦衣卫", "锦衣卫"), ("内帑", "贵妃·总会"), ("司礼监", "司礼监"), ("内阁", "首辅·内阁")]

def open_prompt(sim, w, edict, hint=""):
    ev = "；".join("%s %s" % (e["id"], e["t"]) for e in w["active"])
    return ("皇上原话：「%s」\n在办：%s。省：%s。派系：内阁、司礼监、都察院、锦衣卫、内廷。\n" % (edict, ev or "无", "、".join(sim.PROVS)) +
            "主办人选（按职掌）：%s。\n" % sim.duty_text(w, OPEN_DUTY) +
            "把旨意拆成 1–4 条原语（op），**只给档位，不给数值**（档位：小/中/大/极；极=动摇国本，如迁都、废藩、免天下赋）。原语：\n"
            "- spend：{\"op\":\"spend\",\"src\":\"太仓|内帑|太仓粮%s\",\"amt\":数额或null}（amt 只能照抄原旨里明说的数，没说就 null）\n"
            "- adj：一次性增减 {\"op\":\"adj\",\"key\":\"…\",\"dir\":\"+|-\",\"tier\":\"…\"}\n"
            "- project：多旬事项（工程/礼仪/新政/外交）{\"op\":\"project\",\"name\":\"≤8字\",\"kind\":\"…\",\"tier\":\"…\",\"done\":[告成效果adj…],\"per\":[在建期每旬代价adj…]}\n"
            "- decree：长期政令 {\"op\":\"decree\",\"name\":\"≤8字\",\"tier\":\"…\",\"per\":[每旬效果adj…]}\n"
            "- favor：人事好恶 {\"op\":\"favor\",\"who\":\"派系名或大臣名\",\"dir\":\"+|-\",\"tier\":\"…\"}\n"
            "- story：纯礼仪/剧情，无国力收益 {\"op\":\"story\"}\n"
            "- reject：{\"op\":\"reject\",\"why\":\"一句话\"}（只用于含糊到无从办、违背钱粮铁律；世外之事如求仙、飞升**不要 reject**，照样拆成礼仪工程/story 等原语，由皇上裁定）\n"
            "adj 的 key 只许：民心:省 或 民心:全国、税:省（税额，按百分比）、人口:省（只许减）、存粮:省（只许减）、势:派系、忠:大臣、好:大臣、北虏、倭寇、党争。"
            "**不得**直接加太仓、内帑、粮、兵（钱粮只能花，不能变出来）。\n"
            "照实写代价：伤及谁就写谁 -；有好处必有代价（花钱、民怨、派系不满、边患）。纯剧情旨意写 story，只记代价。\n"
            "key 要写具体对象，例：\"民心:浙江\"、\"民心:全国\"、\"税:浙江\"、\"势:内阁\"、\"好:沈清漪\"；done/per 里每项同 adj 格式。actor 只写人名（如 \"顾惜珠\"）。\n"
            "输出：{\"title\":\"≤8字\",\"actor\":\"人名\",\"ops\":[…]}%s" % ("|总会" if w.get("zh") else "", ("\n上一稿不合格：" + hint + "，请改正。") if hint else ""))
