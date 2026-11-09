# -*- coding: utf-8 -*-
"""sim.py play「皇上原话」：模型把旨意解析成合法命令 → 本地照常结算 → 模型写古风旬报（数字只许来自结算）。
只在 `sim.py play` 时由 sim.py 惰性导入；旧命令永不触及本模块与模型。
模型经 Pi CLI 调用（无工具、无上下文文件、thinking off），每次调用用量追加到 sim.py 同目录的 pi_usage.jsonl（stage=play）。"""
import contextlib, datetime, io, json, os, re, subprocess, sys, tempfile, time

PI = os.environ.get("XCHAO_PI", os.path.expanduser("~/.local/bin/pi"))
PROVIDER, MODEL = "deepseek", "deepseek-flash"
TIMEOUT_S, RETRIES = int(os.environ.get("XCHAO_PLAY_TIMEOUT", "40")), 1
STATUS_RE = re.compile(r"^(国势|国势如何|国势何如|如今国势|看看国势|状态|朕欲观国势|.*国势如何.*)$")
UNDO_RE = re.compile(r"(撤回|收回成命|收回前旨|朕收回|撤销前旨|作罢前旨)")

class PlayError(Exception):
    pass

# ---------------- 模型调用 ----------------
def call_model(sim, system, prompt, label, usage_log):
    """调一次 Pi（超时 TIMEOUT_S，失败重试 RETRIES 次）。返回文本；全失败抛 PlayError。每次尝试都记用量。"""
    last = None
    for attempt in range(RETRIES + 1):
        t0 = time.time(); rc = None; out = b""
        with tempfile.TemporaryDirectory(prefix="xchao-play-") as cwd:  # 空目录：不加载任何 AGENTS.md 等上下文
            try:
                p = subprocess.run([PI, "--provider", PROVIDER, "--model", MODEL, "--no-session", "--no-tools",
                                    "--no-context-files", "--no-skills", "--no-extensions", "--no-mcp", "--no-prompt-templates",
                                    "--thinking", "off", "--system-prompt", system, "--mode", "json", "-p", prompt],
                                   cwd=cwd, stdin=subprocess.DEVNULL, capture_output=True, timeout=TIMEOUT_S)
                rc, out = p.returncode, p.stdout
            except subprocess.TimeoutExpired as e:
                rc, out = "timeout", e.stdout or b""
            except OSError as e:
                rc = "oserror:%s" % e
        text, u = "", {"input": 0, "output": 0, "cacheRead": 0, "cacheWrite": 0, "totalTokens": 0, "cost_total_usd": 0.0}
        for line in out.decode("utf-8", "replace").splitlines():
            try: o = json.loads(line)
            except ValueError: continue
            if o.get("type") == "message_end" and o["message"].get("role") == "assistant":
                mu = o["message"].get("usage") or {}
                for k in ("input", "output", "cacheRead", "cacheWrite", "totalTokens"): u[k] += mu.get(k, 0) or 0
                u["cost_total_usd"] += (mu.get("cost") or {}).get("total", 0) or 0
                t = "".join(c.get("text", "") for c in o["message"].get("content", []) if c.get("type") == "text")
                if t.strip(): text = t
                if o["message"].get("stopReason") == "error": rc = rc if rc not in (0, None) else "model_error"
        rec = {"ts": datetime.datetime.now().isoformat(timespec="seconds"), "stage": "play", "label": label + ("#%d" % attempt if attempt else ""),
               "provider": PROVIDER, "model": MODEL, "rc": rc, "secs": round(time.time() - t0, 1), "prompt_chars": len(prompt), "usage": u}
        usage_log.append(rec)
        try:
            with open(os.path.join(sim.HERE, "pi_usage.jsonl"), "a", encoding="utf-8") as f: f.write(json.dumps(rec, ensure_ascii=False) + "\n")
        except OSError:
            pass
        if rc == 0 and text.strip(): return text.strip()
        last = rc
    raise PlayError("模型调用失败（%s）" % last)

def extract_json(text):
    m = re.search(r"\{.*\}", text, re.S)
    if not m: raise PlayError("模型未给出 JSON")
    try: return json.loads(m.group(0))
    except ValueError: raise PlayError("模型给出的 JSON 不合法")

# ---------------- 解析旨意 ----------------
PARSE_SYS = "你是X朝起居注的旨意书记，只把皇上原话翻成一条命令，严格只输出一个JSON对象，不输出任何别的字。"

def parse_prompt(sim, w, edict):
    acts = []
    for flags, kw, used in sim.ACT_ARGS:
        name = flags[0][2:]
        if name in ("type", "seed", "text"): continue
        if name == "from" and not w.get("xiang"): continue  # 未募乡兵的存档：提示词不提 from
        acts.append("%s%s%s" % (name, ("（仅 " + "/".join(sorted(used)) + "）") if used and len(used) < len(sim.TYPES) else "", ("：" + kw["help"]) if kw.get("help") else ""))
    ev = "；".join("%s %s（%s%s）" % (e["id"], e["t"], {"case": "案件", "decide": "待圣裁", "project": "工程", "policy": "新政", "rebel": "叛乱"}.get(e.get("k"), e.get("k")),
                                     "，所需%s万两" % e["cost"] if e.get("cost") else "") for e in w["active"])
    roster = "、".join("%s(%s)" % (n, v[0]) for n, v in sim.roster_map(w).items())
    types = "；".join("%s：%s" % (e["name"], e["doc"]) for e in sim.EDICTS if e["cat"] == "旨意")
    abm = bool(w.get("abm"))
    reject_words = "走 policy" if abm else "加赋、减税"
    text = ("皇上原话：「%s」\n\n" % edict +
            "可用命令 cmd：act（下旨，推进一旬）、status（问国势）、undo（收回成命）、reject（无法映射或含糊）。\n"
            "act 的 type 只能是：%s。\n" % types +
            "act 的参数（键名照写，值一律用字符串）：%s。\n" % "，".join(acts) +
            "在办事项：%s。\n省名只有：%s。\n主办人选（按职掌）：%s。\n" % (ev or "无", "、".join(sim.PROVS), roster) +
            "规则：target 优先用在办事项 id；拨款/查案对新事项写名称；出兵 target 只能是 北虏、倭寇 或叛乱事项 id；赈灾 target 是省名。"
            "赏赐（赏银）：target 写名册中人的原名，或某地将士（宣大将士、京营将士、浙兵…）；amount 万两，可小数（五十两→\"0.005\"，一千两→\"0.1\"）；"
            "src 只填 内帑 或 太仓，皇上没说就不填（缺省内帑）；actor 可不填（缺省由管该库者经办）；赏官职/升迁是任免，不是赏赐。"
            "募乡兵：target 写省名（浙闽→浙江；福建/广东→其余诸省），troops 写万人（三万→\"3\"），钱数由脚本按例算、不填 amount；src 只填 内帑 或 太仓，没说不填（缺省太仓）；actor 可不填（缺省兵部）。"
            "用乡兵出兵（如「以浙江乡兵剿倭」）：type=出兵，from 写 \"乡兵:省名\"；没说乡兵就不填 from（照旧用京营/宣大兵）。"
            "旨意没说钱数就不填 amount（不替皇上加钱）；皇上说「酌拨」才按事项所需拨。数额单位万两/万石/万人，写阿拉伯数字（三十万两→\"30\"）。"
            "actor 必填，按职掌选一位（%s）。" % sim.duty_text(w, PLAY_DUTY) +
            "一旨含多事只取最主要一件。以下一律 cmd=reject（宁可 reject，不得硬套到以上各类）：开海、通商、选秀、%s、科举、立法、改制、营建以外的杂事；" % reject_words +
            "没有明确对象或含糊到无法定对象（如「那件事」）。reject 时在 why 里用一句话说明。\n"
            "note 填皇上原话。\n输出格式：{\"cmd\":\"act|status|undo|reject\",\"args\":{\"type\":\"…\",\"target\":\"…\",…},\"why\":\"一句话\"}")
    if abm:
        pols = []
        for e in sim.EDICTS:
            if e["cat"] != "政令": continue
            t = "%d旬" % e["turns"] if e["turns"] > 0 else "直到取消"
            pols.append("%s（省：%s；取值：%g–%g；%s；%s）" % (e["name"], "、".join(e["provs"]), e["rng"][0], e["rng"][1], t, e["doc"]))
        text += ("\n可用 cmd 多一个 policy（登记政令，不推进回合）。已登记政令：%s。\n" % "；".join(pols) +
                 "policy 的 args 只用 set/clear/turns：登记用 set（\"政令名:省=成数\"，可带 turns），取消用 clear（\"政令名:省\"）。没说成数/期限就不填（脚本用默认）。\n"
                 "输出格式：{\"cmd\":\"policy\",\"args\":{\"set\":\"加派:北直隶=0.1\",\"turns\":\"9\"}} 或 {\"cmd\":\"policy\",\"args\":{\"clear\":\"加派:北直隶\"}}")
    return text

PLAY_DUTY = [("户部", "户部"), ("兵部", "兵部"), ("工部", "工部"), ("都察院", "都察院"), ("锦衣卫", "锦衣卫"), ("内帑", "贵妃·总会"), ("吏部", "吏部")]

# 原话须含与所定类别相符的字眼（防模型把无关旨意硬套成某类）
TYPE_WORDS = {"拨款": "拨银两款修建造筑办工饷帑", "任免": "任免罢擢升命兼授革黜调留宥赏", "赈灾": "赈济灾荒饥粮",
              "出兵": "兵征讨剿击平伐战出", "查案": "查案审究劾办治鞫察", "赏赐": "赏赐犒劳恩赉", "募乡兵": "募招召乡兵勇"}
POLICY_WORDS = {"加派": "加派征赋饷", "蠲免": "蠲免减", "清丈": "清丈量田", "开中": "开中盐引纳粮",
                "清勾": "清勾逃军伍", "一条鞭": "一条鞭役银"}

def validate(sim, j, edict="", w=None):
    if not isinstance(j, dict) or j.get("cmd") not in ("act", "status", "undo", "reject", "policy"):
        raise PlayError("模型给出的命令不合法")
    if j["cmd"] == "policy":
        if not (w and w.get("abm")): raise PlayError("政令须先开启社会模拟层")
        a = j.get("args") or {}
        if not isinstance(a, dict): raise PlayError("参数不合法")
        names = {e["name"] for e in sim.EDICTS if e["cat"] == "政令"}
        argv = ["policy"]
        for k, v in a.items():
            if k not in ("set", "clear", "turns"): raise PlayError("参数 %s 不在登记之列" % k)
            if v is None or v == "": continue
            if isinstance(v, bool) or not isinstance(v, (str, int, float)): raise PlayError("参数 %s 的值不合法" % k)
            if k in ("set", "clear"):
                name = str(v).partition("=")[0].partition(":")[0]
                if name not in names: raise PlayError("政令「%s」不在登记之列" % name)
                if edict and not any(ch in edict for ch in POLICY_WORDS.get(name, "")):
                    raise PlayError("原旨未见%s之意，模型所拟政令恐非圣意，请皇上明示" % name)
            argv += ["--" + k, str(v)]
        return "policy", argv
    if j["cmd"] != "act": return j["cmd"], []
    a = j.get("args") or {}
    if not isinstance(a, dict): raise PlayError("参数不合法")
    allowed = {f[0][2:].replace("-", "_"): f[0] for f, kw, u in sim.ACT_ARGS if f[0] not in ("--seed", "--text")}
    typ = a.get("type")
    if typ not in sim.TYPES: raise PlayError("旨意类别「%s」不在 %s 之内" % (typ, "/".join(sim.TYPES)))
    if typ in ("赏赐", "募乡兵") and not a.get("actor"): pass  # 赏赐：主办缺省由管该库者经办；募乡兵：兵部（sim 内补）
    elif not a.get("actor") or not isinstance(a.get("actor"), str): raise PlayError("未能定出主办大臣")
    if edict and not any(ch in edict for ch in TYPE_WORDS.get(typ, "")):
        raise PlayError("原旨未见%s之意，模型所拟「%s」恐非圣意，请皇上明示" % (typ, typ))
    argv = ["act"]
    for k, v in a.items():
        k2 = k.replace("-", "_")
        if k2 not in allowed: raise PlayError("参数 %s 不在登记之列" % k)
        if v is None or v == "": continue
        if isinstance(v, bool) or not isinstance(v, (str, int, float)): raise PlayError("参数 %s 的值不合法" % k)
        used = next(u for f, kw, u in sim.ACT_ARGS if f[0] == allowed[k2])
        if used and typ not in used: continue  # 该类不用的参数：丢弃，不让它改变结算
        argv += [allowed[k2], str(v)]
    return "act", argv

# ---------------- 汉字数字 / 成数 ----------------
CN = {"零": 0, "〇": 0, "一": 1, "二": 2, "两": 2, "三": 3, "四": 4, "五": 5, "六": 6, "七": 7, "八": 8, "九": 9}
DIG = "零一二三四五六七八九"
def cn2num(s):
    total, cur, sec = 0, 0, 0
    for ch in s:
        if ch in CN: cur = CN[ch]
        elif ch == "十": sec += (cur or 1) * 10; cur = 0
        elif ch == "百": sec += (cur or 1) * 100; cur = 0
        elif ch == "千": sec += (cur or 1) * 1000; cur = 0
        elif ch == "万": total += (sec + cur) * 10000; sec = cur = 0
    return total + sec + cur

def cheng(v):
    """进度/百分数 → 成数：20→二成，85→八成五，5→半成，0→零，100→十成。"""
    try: v = int(round(float(v)))
    except (TypeError, ValueError): return str(v)
    v = max(0, min(100, v))
    if v == 0: return "零"
    if v == 100: return "十成"
    if v == 5: return "半成"
    a, b = divmod(v, 10)
    return ("零成" if a == 0 else DIG[a] + "成") + (DIG[b] if b else "")

CHENG_RE = re.compile(r"十成|半成|零成[一二三四五六七八九]|[一二三四五六七八九]成[一二三四五六七八九半]?")
CNUM_RE = re.compile(r"[零〇一二三四五六七八九十百千两]+(?=[万千百]?[万两石旬名人件斤匹分])")
def cheng2num(s):
    if s == "十成": return 100
    if s == "半成": return 5
    if s.startswith("零成"): return CN[s[2]]
    a = CN[s[0]] * 10
    if len(s) > 2: a += 5 if s[2] == "半" else CN[s[2]]
    return a

def normalize(text):
    """把旬报里的成数与带量词的汉字数字换成阿拉伯数字（校验用；不改原文）。"""
    t = CHENG_RE.sub(lambda m: str(cheng2num(m.group(0))), text)
    def _n(m):
        s = m.group(0)
        if s in ("一", "两") and not re.match(r"[万千百]", t[m.end():m.end() + 1]): return s  # 单字「一」「两」后不跟万千百，多为虚指/量词，不当数
        return str(cn2num(s))
    t = re.sub(r"(进度|势)\s*零(?![成〇一二三四五六七八九十])", r"\g<1>0", t)
    return CNUM_RE.sub(_n, t)

# ---------------- 要点（只挑主要变化，供写旬报；与 GM说明 第4节一致） ----------------
RES_WORD = {"成": "事成", "败": "事败", "大成": "大成", "大败": "大败"}
def _ab(v):
    m = re.match(r"\s*(-?[\d.]+)→(-?[\d.]+)", str(v))
    return (float(m.group(1)), float(m.group(2))) if m else None
def _fmt(x): return ("%.1f" % x).rstrip("0").rstrip(".") if x != int(x) else str(int(x))
def _show(k, v):
    """变化值的写法：进度→成数，其余原样 a→b。"""
    ab = _ab(v)
    if ab and k.endswith("进度"): return "%s→%s" % (cheng(ab[0]), cheng(ab[1]))
    if str(v).startswith("新:") and k.endswith("进度"): return "新立，已%s" % cheng(str(v)[2:])
    return str(v).split("(")[0]

def digest(res):
    ch = dict(res.get("变化") or {}); ttl = res.get("旨", ""); tgt = ttl.split("·", 1)[1] if "·" in ttl else ttl
    typ = ttl.split("·", 1)[0]
    ids = set(re.findall(r"E\d+", tgt)) | set(res.get("主项") or [])
    def is_main(k):
        m = re.match(r"(E\d+)(.+?)(进度|势)$", k)
        if m: return m.group(1) in ids or m.group(2) in tgt
        if k.startswith("势·"): return typ in ("查案", "任免", "拨款", "赈灾", "出兵")
        if typ == "赈灾" and (k == "太仓粮" or (k.endswith("民心") and len(k) > 2 and k[:-2] in tgt)): return True
        if typ == "赏赐" and k.endswith("忠") and k[:-1] in tgt: return True
        if typ == "募乡兵" and k.endswith("乡兵") and k[:-2] in tgt: return True
        if typ == "出兵" and k.endswith("乡兵") and "乡兵" in tgt:
            ab = _ab(ch[k]); return bool(ab and ab[1] < ab[0])
        if typ == "出兵" and k in ("京营", "宣大兵", "蓟镇兵", "新军"):
            ab = _ab(ch[k]); return bool(ab and ab[1] < ab[0])  # 只记折损；告成增兵等算旁项
        return False
    guo = []
    for k, v in ch.items():
        if not is_main(k) or str(v) in ("销", "新:0"): continue  # 新颁政令/廷议无进度可言
        guo.append("%s %s" % (re.sub(r"^E\d+", "", k).replace("势·", ""), _show(k, v)))
    big_notes = [n for n in res.get("注", []) if re.search(r"告成|平定|自散|散去|攻陷|了结|不了了之|经费|败|溃|折：|立项|颁行|廷议|未得颁行|未及动工|礼仪|非议|实付|停罢|期满|世外|^赏|厚赏|频赏|靡费|^募|练成|逃散|慑", n)]
    guo_notes = [n for n in big_notes if (set(re.findall(r"E\d+", n)) & ids) or re.search(r"经费|折：|未得颁行|未及动工|礼仪|非议|实付|世外|^赏|^募", n)]
    zhang = []
    a = res.get("账", {}); tc = ch.get("太仓")
    zhang.append("太仓 %s（税入%s，军费%s）" % (str(tc).split("(")[0] if tc else "未动", a.get("税入"), a.get("军费")))
    if "民心" in ch: zhang.append("民心 %s" % str(ch["民心"]).split("(")[0])
    for k, v in ch.items():
        if k in ("太仓", "民心") or is_main(k) or str(v) == "销": continue
        ab = _ab(v)
        if not ab: continue
        d = abs(ab[1] - ab[0])
        if k in ("北虏", "倭寇", "党争") and (d >= 3 or (ab[0] < 70 <= ab[1]) or (ab[0] < 80 <= ab[1])): zhang.append("%s %s" % (k, _show(k, v)))
        elif k in ("内帑", "太仓粮") and d > 0: zhang.append("%s %s" % (k, _show(k, v)))
        elif k.endswith("民心") and k != "其余诸省民心" and d >= 5: zhang.append("%s %s" % (k, _show(k, v)))
        elif k.endswith("存粮") and d >= 2: zhang.append("%s %s" % (k, _show(k, v)))
    ev = res.get("随机事件") or {}
    shi = ["%s%s%s" % (ev.get("事件", "无事"), ("（%s）" % ev["省"]) if ev.get("省") else "", ("：" + ev["后果"]) if ev.get("后果") else "")]
    shi += list(res.get("必发") or []) + [n for n in big_notes if n not in guo_notes]
    j = res.get("判定") or {}; mod = sum((j.get("修正") or {}).values())
    gu = "d20=%s，修正%+d，合%s，DC%s——%s" % (j.get("d20"), mod, j.get("合计"), j.get("DC"), RES_WORD.get(j.get("结果"), j.get("结果")))
    if j.get("结果") == "待票拟": gu = "世外之事，不掷骰——待内阁票拟、司礼监批红，呈皇上裁定"
    if j.get("DC构成") == "赏赐·不掷骰": gu = "赏赐不掷骰——照数颁赏"
    if j.get("DC构成") == "募兵·不掷骰": gu = "募兵不掷骰——照数募成"
    wz = res.get("魏芷凝") or {}
    if wz.get("触发"): gu = "魏芷凝d6=%s%s（DC%+d）；" % (wz.get("d6"), wz.get("效果", ""), wz.get("DC", 0)) + gu
    dg = {"旬": res.get("旬"), "旨": re.sub(r"^开放·", "", ttl), "主办": res.get("主办"), "骰": gu, "果": guo + guo_notes, "账": zhang, "事": shi,
          "待圣裁": res.get("待圣裁") or []}
    if res.get("政令在行"): dg["政令在行"] = res["政令在行"]
    if res.get("月账"):
        m = res["月账"]; dg["月账"] = "%s：税入%s，军费%s，支出%s，净%s，太仓%s，民心%s" % (m.get("月"), m.get("税入"), m.get("军费"), m.get("支出"), m.get("净"), m.get("太仓"), m.get("民心"))
    return dg

def template_report(dg, edict):
    """不调模型的旬报（模型失败时用；数字全取自要点）。"""
    L = ["【%s·旬报】" % dg["旬"], "旨：%s（%s主办）%s" % (edict or dg["旨"], dg["主办"], ("；政令在行：" + dg["政令在行"]) if dg.get("政令在行") else ""),
         "骰：" + dg["骰"] + "。", "果：" + ("；".join(dg["果"]) or "无大进退") + "。", "账：" + "；".join(dg["账"]) + "。",
         "事：" + "；".join(dg["事"]) + "。", "待圣裁：" + ("；".join(dg["待圣裁"]) or "无") + "。"]
    if dg.get("月账"): L.append("月账：" + dg["月账"] + "。")
    return "\n".join(L[:8])

# ---------------- 数字校验 ----------------
def numbers_in(text):
    return set(round(float(m), 1) for m in re.findall(r"\d+(?:\.\d+)?", text))

def _strip(text, source):
    for d in set(re.findall(r"嘉靖[元一二三四五六七八九十]+年[正一二三四五六七八九十]+月[上中下]旬|嘉靖[元一二三四五六七八九十]+年[正一二三四五六七八九十]+月", source)):
        text = text.replace(d, "")
    return re.sub(r"E\d+", "", re.sub(r"d(20|100|6)", "d", text))

def bad_numbers(report, source):
    """旬报里不见于结算/要点的数字（汉字数字与成数先换成阿拉伯数字再查）。"""
    src_vals = numbers_in(source) | numbers_in(normalize(source))  # 结算/原旨里的汉字数字也算数
    src_vals |= set(-v for v in list(src_vals))
    txt = normalize(_strip(report, source))
    bad = []
    for m in re.findall(r"\d+(?:\.\d+)?", txt):
        v = round(float(m), 1)
        if v not in src_vals and not (v >= 1000 and round(v / 10000.0, 1) in src_vals): bad.append(m)
    return bad

def label_values(res, dg):
    """标签 → 该标签名下允许出现的数（a、b、增减）。别名：去事项号、省名单独、势·派名。"""
    lv = {}
    def add(lbl, vals):
        if lbl: lv.setdefault(lbl, set()).update(round(x, 1) for x in vals)
    for k, v in (res.get("变化") or {}).items():
        ab = _ab(v)
        if not ab: continue
        vals = [ab[0], ab[1], abs(ab[1] - ab[0])]
        name = re.sub(r"^E\d+", "", k).replace("势·", "")
        for al in {k, name, re.sub(r"(进度|势)$", "", name)}: add(al, vals)
        pm = re.match(r"(北直隶|浙江|宣大|山西|陕西|河南|山东|南直隶|湖广|江西|福建|广东|广西|四川|云南|贵州)", name)
        if pm: add(pm.group(1), vals)
    a = res.get("账") or {}
    for k in ("税入", "军费"):
        if k in a: add(k, [float(a[k])])
    return lv

def misplaced(report, res, dg):
    """数字挂错对象：果/账行里，数字归最近的前一个标签；不在该标签的值里、却是别的标签的值 → 报错配。"""
    lv = label_values(res, dg); labels = sorted(lv, key=len, reverse=True); out = []
    allv = {}
    for l, vs in lv.items():
        for x in vs: allv.setdefault(x, set()).add(l)
    for line in report.splitlines():
        if not re.match(r"\s*(果|账)[：:]", line): continue
        body = normalize(_strip(line.split("：", 1)[-1] if "：" in line else line, json.dumps(res, ensure_ascii=False)))
        for cl in re.split(r"[；;，,。（）()、]", body):
            marks = []
            i = 0
            while i < len(cl):
                hit = next((l for l in labels if cl.startswith(l, i)), None)
                if hit: marks.append((i, hit)); i += len(hit)
                else: i += 1
            for m in re.finditer(r"\d+(?:\.\d+)?", cl):
                pre = [h for p, h in marks if p < m.start()]
                if not pre: continue
                lbl = pre[-1]; v = round(float(m.group(0)), 1)
                if v in lv[lbl]: continue
                others = allv.get(v, set()) - {lbl}
                out.append("%s=%s（%s）" % (lbl, m.group(0), ("应属" + "/".join(sorted(others))[:20]) if others else "该项无此数"))
    return out

# ---------------- 旬报 ----------------
REPORT_SYS = "你是X朝起居注·判官，中立裁判，用浅古风写旬报。只输出旬报正文，不加解释。"

def report_prompt(dg, edict):
    return ("皇上原旨：「%s」\n本旬要点（已按规矩挑好主要变化；唯一事实来源）：\n%s\n\n" % (edict, json.dumps(dg, ensure_ascii=False, indent=1)) +
            "按下列格式写旬报，最多 8 行，浅古风：\n【<旬>·旬报】\n旨：<旨意大意>（<主办>主办）%s\n骰：…——事成/事败/大成/大败。\n"
            "果：先用四到八字古风概括成败与代价（不带数字），再列要点「果」里的项\n账：只写要点「账」里的项\n事：…\n待圣裁：…\n%s"
            % ("，句末加「政令在行：%s」" % dg["政令在行"] if dg.get("政令在行") else "", "月账：…（照要点月账）\n" if dg.get("月账") else "") +
            "铁律：①所有数字原样取自要点，不得计算、换算、四舍五入或编造；②进度一律照要点写成数（如「二成→八成五」），不得改写成阿拉伯数字或百分数；"
            "③每个数紧跟它所属的对象（省、事项、太仓、民心），不得张冠李戴；④不另列要点之外的进度或各省小增减；⑤不美化、不改骰，失败照实写，代价写出来。")

def fallback_text(res):
    return "【旬报未成，以下为结算原文，请钦天监据此撰写】\n" + json.dumps(res, ensure_ascii=False, indent=1)

# ---------------- 主流程 ----------------
CONFIRM_RE = re.compile(r"(准行|准奏|照准|依议|允行|准其|着即施行|准)")
VETO_RE = re.compile(r"(不准|不允|勿|罢|驳|否|不必|作罢|寝其议)")

def _tingyi_hit(tingyi, edict):
    """旨意指向哪件廷议：题名里任两字连写出现在旨意中；或旨意极短（如「准奏」「依议」）则指最近一件。"""
    for e in reversed(tingyi):
        name = e["t"].replace("廷议·", "").replace("票拟·", "")
        if any(name[i:i + 2] in edict for i in range(max(1, len(name) - 1))): return e
    return tingyi[-1] if len(edict) <= 6 else None

def _zou_hit(w, edict):
    zs = [e for e in w["active"] if e.get("src") == "zou" and e.get("stage") == "待圣裁"]
    if not zs: return None
    m = re.search(r"E\d+", edict)
    if m: return next((e for e in zs if e["id"] == m.group(0)), None)
    for e in reversed(zs):
        name = e["t"].replace("奏·", "")
        if any(name[i:i + 2] in edict for i in range(max(1, len(name) - 1))): return e
    bare = re.match(r"^(准|准奏|照准|依议|允行|准行|驳|驳回|不准|不允|罢|作罢)[。！!]?$", edict.strip())
    return zs[-1] if bare and len(zs) == 1 and not any(e.get("src") == "open" and e.get("k") == "decide" for e in w["active"]) else None  # 只说「准奏」且只此一件、又无廷议时才指它

def _settle(sim, st, a, cmd, argv):
    """本地结算（照常代码路径；捕获其输出）。返回 (退出码, 原文)。"""
    buf = io.StringIO(); code = 0
    with contextlib.redirect_stdout(buf):
        try:
            if cmd == "act":
                ns = sim.build_parser().parse_args(["--world", st.path] + argv)
                sim.cmd_act(st, ns)
            elif cmd == "policy":
                ns = sim.build_parser(["policy"]).parse_args(["--world", st.path] + argv)
                sim.cmd_policy(st, ns)
            elif cmd == "open":
                ns = sim.build_parser(["open"]).parse_args(["--world", st.path] + argv)
                sim.cmd_open(st, ns)
            elif cmd == "zou":
                ns = sim.build_parser(["zou"]).parse_args(["--world", st.path] + argv)
                sim.auto_mod().cmd_zou(sim, st, ns)
            elif cmd in ("roster", "zh"):
                ns = sim.build_parser([cmd]).parse_args(["--world", st.path] + argv)
                (sim.zh_mod().cmd_roster if cmd == "roster" else sim.zh_mod().cmd_zh)(sim, st, ns)
            elif cmd == "status": sim.cmd_status(st, a)
            else: sim.cmd_undo(st, a)
        except SystemExit as e:
            code = e.code if isinstance(e.code, int) else 1
            if not isinstance(e.code, int) and e.code: buf.write(str(e.code))
    return code, buf.getvalue().strip()

def _errmsg(raw):
    try: msg = json.loads(raw).get("错误", raw)
    except ValueError: msg = raw
    return msg.splitlines()[0] if msg else ""

def open_parse(sim, st, w, edict, usage, out):
    """开放路径：模型拆原语（只给档位）→ 本地预校验（不写档）；不合格重拆一次。返回 plan；拒办抛 PlayError；模型不可用抛 ModelDown。"""
    om = sim.open_mod(); hint = ""
    for attempt in range(2):
        try: txt = call_model(sim, om.OPEN_SYS, om.open_prompt(sim, w, edict, hint), "open", usage)
        except PlayError as e: raise ModelDown(str(e))
        try: plan = extract_json(txt)
        except PlayError as e: hint = str(e); continue
        out.setdefault("开放拆解", []).append(plan)
        ops = plan.get("ops") if isinstance(plan, dict) else None
        sw = any(x in edict for x in om.WORLDLY)
        if sw and (not isinstance(ops, list) or any(isinstance(o, dict) and o.get("op") == "reject" for o in ops)):
            # 世外之事：模型若拒，程序不替皇上判——按小档礼仪事项+剧情记，挂待票拟
            actor = next((n for n, v in sim.roster_map(w).items() if v[0] == "礼部"), None) or next(iter(sim.roster_map(w)))
            plan = {"title": re.sub(r"[，。！!、\s]", "", edict)[:8], "actor": actor, "ops": [{"op": "project", "name": re.sub(r"[，。！!、\s]", "", edict)[:8], "kind": "礼仪", "tier": "小"}, {"op": "story"}]}
            out.setdefault("开放拆解", []).append({"世外兜底": plan}); ops = plan["ops"]
        if isinstance(ops, list) and any(isinstance(o, dict) and o.get("op") == "reject" for o in ops):
            raise PlayError(next(o.get("why") or "此旨不可施行" for o in ops if o.get("op") == "reject"))
        try:
            P = om.validate(sim, w, plan, edict); om.cards(w, P); om.price(sim, w, P)
            return plan
        except om.OpenError as e:
            hint = str(e)
            if any(x in str(e) for x in ("白得之利", "至多", "已在办", "总会账本铁律")): raise PlayError(str(e))  # 规矩性拒办：不再重拆
    raise PlayError("开放旨意拆解不合规：%s" % hint)

class ModelDown(PlayError):
    pass

# Z0 人事旨意（存档有 roster 才走；否则照旧交模型）：「着林知夏接任户部」「户部由林知夏接任」「罢顾惜珠，着林知夏接任」
RENSHI_RE = [re.compile(r"着(?P<new>[\u4e00-\u9fff]{2,4}?)(?:接任|接替|接掌|署理)(?P<post>[\u4e00-\u9fff·]{2,8}?)(?:之职|一职|事|职)?[。！!]?$"),
             re.compile(r"(?P<post>[\u4e00-\u9fff·]{2,8}?)(?:之职|一职)?[，,]?(?:着|命|由)(?P<new>[\u4e00-\u9fff]{2,4}?)(?:接任|接替|接掌|署理)[。！!]?$")]
def renshi_argv(sim, w, edict):
    """人事旨意 → roster replace/add 参数；对不上名册职务就返回 None（交回原流程）。"""
    e = re.sub(r"^(罢|免|革)[\u4e00-\u9fff]{2,4}?[，,]", "", edict.strip())
    for rx in RENSHI_RE:
        m = rx.search(e)
        if not m: continue
        new, post = m.group("new"), m.group("post")
        R = sim.roster_map(w)
        old = post if post in R else next((n for n, v in R.items() if v[0] == post), None) or next((n for n, v in R.items() if post in v[0] or v[0] in post), None)
        if old and old.strip() == new: return None
        if old: return ["roster", "replace", old, new, "--by", "圣旨：" + edict]
        return None
    return None
# 赏赐（本地解析，不调模型）：「赏秦惊鸿五十两」「从内帑赏顾惜珠银三十两」「赏赐宣大将士一万两，出太仓」
SHANG_RE = re.compile(r"^(?:着|命|令)?(?:(?:以|从|自|动|由)?(?P<s1>内帑|太仓)(?:银)?)?[，,]?赏(?:赐|赉|给)?(?P<tgt>[\u4e00-\u9fff]{2,8}?)(?:白银|纹银|银)?"
                      r"(?P<num>\d+(?:\.\d+)?|[零〇一二三四五六七八九十百千万两]+?)(?P<unit>万两|两)(?:银|白银)?"
                      r"(?:[，,]?(?:以|从|自|由|出|动)?(?P<s2>内帑|太仓)(?:出|支|拨|银)?)?[。！!]?$")
def shang_argv(sim, w, edict):
    """赏赐旨意 → act 参数；对象不在名册/不识将士、或句式不合，返回 None（交回原流程）。"""
    m = SHANG_RE.match(re.sub(r"\s", "", edict))
    if not m: return None
    n = m.group("num"); x = float(n) if re.match(r"[\d.]+$", n) else float(cn2num(n))
    if m.group("unit") == "两": x = x / 10000.0
    if x <= 0: return None
    try: sim.shang_mod().resolve(sim, w, m.group("tgt"))
    except SystemExit: return None
    argv = ["act", "--type", "赏赐", "--target", m.group("tgt"), "--amount", ("%.6f" % x).rstrip("0").rstrip("."), "--note", edict]
    if m.group("s1") or m.group("s2"): argv += ["--src", m.group("s1") or m.group("s2")]
    return argv
# 募乡兵（本地解析，不调模型）：「募浙江乡兵三万」「招募浙闽乡兵三万人，出内帑」「募浙兵30000人」「于浙江募乡兵3万」
_XN = r"(?P<num>\d+(?:\.\d+)?万?|[零〇一二三四五六七八九十百千万两]+)(?:人|名)?"
XB_RE = re.compile(r"^(?:着|命|令)?(?:(?:以|从|自|动|由)?(?P<s1>内帑|太仓)(?:银)?[，,]?)?(?:于|在|往)?(?P<pv1>[\u4e00-\u9fff]{1,4}?)?(?:招募|召募|募集|募)"
                   r"(?P<pv2>[\u4e00-\u9fff]{1,4}?)?(?:乡兵|乡勇|兵)" + _XN +
                   r"(?:[，,]?(?:以|从|自|由|出|动)?(?P<s2>内帑|太仓)(?:出|支|拨|银)?)?[。！!]?$")
XB_CHU_RE = re.compile(r"^(?:着|命|令)?(?P<who>[\u4e00-\u9fff]{2,3}?)?(?:以|用|调|发|率|统)(?P<pv>[\u4e00-\u9fff]{1,4}?)?乡兵(?:" + _XN + r")?[，,]?"
                       r"(?:往|赴|去)?(?:剿|征|击|讨|平|御|战)(?:倭寇|倭)"
                       r"(?:[，,]?(?:拨|给|发|支)?(?:行粮|饷银|饷|银)?(?P<amt>\d+(?:\.\d+)?|[零〇一二三四五六七八九十百千两]+)万两)?[。！!]?$")
def _wan(n):
    """人数写法 → 万：三万/3万/30000/三万五千。"""
    if re.match(r"[\d.]+万?$", n): return float(n.rstrip("万")) * (1 if n.endswith("万") else 1e-4)
    return cn2num(n) / 10000.0
def xb_argv(sim, w, edict):
    """募乡兵旨意 → act 参数；省名不识或句式不合，返回 None（交回原流程）。"""
    m = XB_RE.match(re.sub(r"\s", "", edict))
    if not m: return None
    pv = (m.group("pv2") or "").rstrip("乡") or m.group("pv1") or ""
    if not pv: return None
    try: pv, _ = sim.xiang_mod().resolve_prov(w, pv)
    except SystemExit: return None
    x = _wan(m.group("num"))
    if x <= 0: return None
    argv = ["act", "--type", "募乡兵", "--target", pv, "--troops", ("%.4f" % x).rstrip("0").rstrip("."), "--note", edict]
    if m.group("s1") or m.group("s2"): argv += ["--src", m.group("s1") or m.group("s2")]
    return argv
def xb_chu_argv(sim, w, edict):
    """「以浙江乡兵三万剿倭」→ 出兵 --from 乡兵:浙江（不动京营）。省缺：取唯一有练成乡兵之省。"""
    m = XB_CHU_RE.match(re.sub(r"\s", "", edict))
    if not m or not w.get("xiang"): return None
    X = sim.xiang_mod(); pv = m.group("pv")
    if pv:
        try: pv, _ = X.resolve_prov(w, pv)
        except SystemExit: return None
    else:
        have = [p for p in w["xiang"].get("units", {}) if X.ready(w, p) > 0]
        if len(have) != 1: return None
        pv = have[0]
    n = _wan(m.group("num")) if m.group("num") else X.ready(w, pv)
    R = sim.roster_map(w); who = m.group("who") if m.group("who") in R else X.default_actor(sim, w)
    argv = ["act", "--type", "出兵", "--target", "倭寇", "--troops", ("%.4f" % n).rstrip("0").rstrip("."), "--from", "乡兵:" + pv, "--actor", who, "--note", edict]
    if m.group("amt"): argv += ["--amount", m.group("amt") if re.match(r"[\d.]+$", m.group("amt")) else str(cn2num(m.group("amt")))]
    return argv
def xb_guard(sim, w, edict, argv):
    """模型所拟 出兵 而原旨明言乡兵：补 --from（不以京营代记）；无乡兵可用则拒。"""
    if "乡兵" not in edict or argv[:3] != ["act", "--type", "出兵"] or "--from" in argv: return argv
    U = (w.get("xiang") or {}).get("units", {})
    pv = next((p for p in U if p in edict), None) or (next(iter(U)) if len(U) == 1 else None)
    if not pv: raise PlayError("原旨用乡兵，但存档尚无乡兵（或未指明哪省乡兵）；不以京营代记，请先募乡兵")
    return argv + ["--from", "乡兵:" + pv]
ZH_PAY_RE = re.compile(r"(由|着|命|从|自|以|令)总会.{0,3}(出银|出|拨|支|垫|筹)|总会.{0,2}(出银|出资|拨银|支银|拨款)")
ZHUZI_RE = re.compile(r"内帑.{0,6}(注资|拨|出|入).{0,4}总会.{0,4}?(?P<amt>[\d.]+|[一二三四五六七八九十百千两零]+)万两|(?:以|从|自)内帑.{0,4}?(?P<amt2>[\d.]+|[一二三四五六七八九十百千两零]+)万两.{0,4}(注资|注入|拨入|入)总会")

def run(sim, st, a):
    edict = (a.edict or "").strip()
    usage, t0 = [], time.time()
    out = {"ok": False, "旨": edict}
    def finish(text, wake, code):
        out["latency_ms"] = int((time.time() - t0) * 1000); out["usage"] = usage
        out["usage_total"] = {"tokens": sum(r["usage"]["totalTokens"] for r in usage), "usd": round(sum(r["usage"]["cost_total_usd"] for r in usage), 6),
                              "calls": len(usage)}
        out["唤醒谁"] = wake
        if a.json: print(json.dumps(out, ensure_ascii=False, indent=1))
        else: print(text.rstrip() + "\n唤醒谁: " + ("、".join(wake) if wake else "无"))
        sys.exit(code)
    def refuse(msg): finish("此旨未能施行：%s（本旬未推进、未写档）" % str(msg).rstrip("。"), [], 3)
    def down(msg): finish("模型不可用：%s（本旬未推进、未写档；请改走 act 旧流程）" % msg, [], 4)
    if not edict:
        out["错误"] = "未给旨意原文"; finish("未奉旨意原文，无从施行。", [], 3)
    w = st.load(); open_on = not w.get("open_off")
    tingyi = [e for e in w["active"] if e.get("src") == "open" and e.get("k") == "decide"]
    cmd = None
    # 1. 解析：撤回/国势 本地；准行廷议 本地；开放缓存命中 本地；否则模型
    if UNDO_RE.search(edict) and len(edict) <= 12: cmd, argv, how = "undo", [], "本地"
    elif STATUS_RE.match(edict): cmd, argv, how = "status", [], "本地"
    elif "roster" in w and renshi_argv(sim, w, edict):
        cmd, argv, how = "roster", renshi_argv(sim, w, edict), "本地·人事"
    elif w.get("zh") and ZHUZI_RE.search(edict):
        m = ZHUZI_RE.search(edict); amt = m.group("amt") or m.group("amt2")
        amt = amt if re.match(r"[\d.]+$", amt) else str(cn2num(amt))
        cmd, argv, how = "zh", ["zh", "inject", amt, "--by", "圣旨：" + edict], "本地·注资"
    elif "赏" in edict and shang_argv(sim, w, edict):
        cmd, argv, how = "act", shang_argv(sim, w, edict), "本地·赏赐"
    elif "募" in edict and "兵" in edict and xb_argv(sim, w, edict):
        cmd, argv, how = "act", xb_argv(sim, w, edict), "本地·募乡兵"
    elif "乡兵" in edict and xb_chu_argv(sim, w, edict):
        cmd, argv, how = "act", xb_chu_argv(sim, w, edict), "本地·乡兵出兵"
    elif w.get("auto") and len(edict) <= 24 and (CONFIRM_RE.search(edict) or VETO_RE.search(edict)) and _zou_hit(w, edict):
        e = _zou_hit(w, edict)  # 自动推进：皇上准驳上奏（本地办，不调模型）；准则原奏人主办、照常掷骰推进
        if VETO_RE.search(edict): cmd, argv, how = "zou", ["zou", "--veto", e["id"]], "本地·驳奏"
        else: cmd, argv, how = "zou", ["zou", "--confirm", e["id"]], "本地·准奏"
    elif open_on and tingyi and len(edict) <= 24 and (CONFIRM_RE.search(edict) or VETO_RE.search(edict)) and _tingyi_hit(tingyi, edict):
        e = _tingyi_hit(tingyi, edict)
        if VETO_RE.search(edict):
            cmd, argv, how = "open", ["open", "--veto", e["id"], "--note", edict], "本地·罢议"
        else:
            cmd, argv, how = "open", ["open", "--confirm", e["id"], "--note", edict], "本地·准行票拟" if e.get("sw") else "本地·准行廷议"
    elif open_on and sim.open_mod().cache_get(st.dir, edict):
        plan = sim.open_mod().cache_get(st.dir, edict)["plan"]
        cmd, argv, how = "open", ["open", "--plan", json.dumps(plan, ensure_ascii=False), "--note", edict], "缓存"
    if cmd is None and w.get("zh"):  # 总会开时：账本铁律先查（不是内容判断），不调模型
        zf = sim.open_mod().ZH_FORBID_RE.search(edict)
        ab = sim.zh_mod().audit_block(sim, w, edict)
        if ab: out["错误"] = ab; refuse(ab)
        if zf: out["错误"] = "总会账本铁律"; refuse("总会账本铁律：总会不得凭空生银、太仓不入总会、分红只在年结按三分（%s）" % zf.group(0))
    if cmd is None:
        fast_err = None
        try:
            txt = call_model(sim, PARSE_SYS, parse_prompt(sim, w, edict), "parse", usage)
        except PlayError as e:  # 模型不可用（超时/出错）：退出码 4，钦天监改走旧 act 流程
            out["错误"] = str(e); down(e)
        try:
            j = extract_json(txt)
            out["模型解析"] = j
            cmd, argv = validate(sim, j, edict, w); how = "模型"
            if cmd == "act": argv = xb_guard(sim, w, edict, argv)  # 原旨言乡兵：补 --from 或拒（不以京营代记）
            if cmd == "reject": fast_err = j.get("why") or "旨意含糊"; cmd = None
        except PlayError as e:
            fast_err = str(e); cmd = None
        if cmd == "act" and w.get("zh") and ZH_PAY_RE.search(edict) and argv[argv.index("--type") + 1] in ("拨款", "赈灾", "出兵", "查案"):
            if "--src" in argv: argv[argv.index("--src") + 1] = "总会"
            else: argv += ["--src", "总会"]  # 原旨明言总会出银：钱从总会出（模型五类提示不识总会，本地补）
        if cmd == "act":  # 快速路径先试结算；脚本报错（如缺数额）再看开放路径
            code, raw = _settle(sim, st, a, cmd, argv)
            if code:
                fast_err = _errmsg(raw) or "命令不合规"; cmd = None
            else:
                out["命令"] = {"cmd": cmd, "argv": argv, "解析": how}
                return _report(sim, st, a, out, finish, edict, raw, usage)
        if cmd is None:
            if not open_on: out["错误"] = fast_err; refuse(fast_err)
            try:
                plan = open_parse(sim, st, w, edict, usage, out)
            except ModelDown as e:
                out["错误"] = str(e); down(e)
            except PlayError as e:
                out["错误"] = str(e); out["快速路径"] = fast_err; refuse(e)
            sim.open_mod().cache_put(st.dir, edict, plan)
            cmd, argv, how = "open", ["open", "--plan", json.dumps(plan, ensure_ascii=False), "--note", edict], "模型·开放"
    out["命令"] = {"cmd": cmd, "argv": argv, "解析": how}
    code, raw = _settle(sim, st, a, cmd, argv)
    if code:
        out["错误"] = raw; refuse(_errmsg(raw) or "命令不合规")
    if cmd == "policy":
        res = json.loads(raw); out["ok"] = True; out["结算"] = res
        finish("政令已登记：%s（不推进回合，下一道旨意结算起生效）" % res.get("政令", raw), [], 0)
    if cmd in ("roster", "zh"):
        res = json.loads(raw); out["ok"] = True; out["结算"] = res
        finish("%s已办：%s（不推进回合）" % ("人事" if cmd == "roster" else "总会", res.get("人事") or res.get("总会")), [], 0)
    if cmd == "open" and "--veto" in argv:
        out["ok"] = True; out["结算"] = raw; finish(raw, [], 0)
    if cmd == "zou":
        if not raw.lstrip().startswith("{"): out["ok"] = True; out["结算"] = raw; finish(raw, [], 0)  # 驳/无拟办之准：不推进
        cmd = "act"  # 准奏有拟办：已照常结算一旬，照 act 写旬报
    if cmd not in ("act", "open"):
        out["ok"] = True; out["结算"] = raw; finish(raw, [], 0)
    return _report(sim, st, a, out, finish, edict, raw, usage)

def _report(sim, st, a, out, finish, edict, raw, usage):
    res = json.loads(raw); out["结算"] = res; out["ok"] = True
    wake = list(dict.fromkeys(res.get("唤醒", [])))
    if res.get("只记账"):  # 赏赐只记账：不推进旬，不写旬报（不调模型）
        dg = digest(res); out["要点"] = dg
        ch = res.get("变化") or {}
        zh = ["%s %s" % (k, ch[k]) for k in ("内帑", "太仓", "党争", "民心") if k in ch]
        yi = [n for n in res.get("注", []) if re.search(r"厚赏|频赏|靡费|内廷", n)]
        text = "【%s·赏赐（只记账，不推进旬）】\n旨：%s（%s经办）\n果：%s。\n账：%s。" % (res.get("旬"), edict or dg["旨"], dg["主办"], "；".join(dg["果"]) or "无", "；".join(zh) or "—")
        if yi: text += "\n议：" + "；".join(yi) + "。"
        out["旬报"] = text; out["旬报来源"] = "本地·只记账"; finish(text, wake, 0)
    # 3. 旬报：先按规矩挑要点（果/账只留主要变化、进度写成数）；数字须见于要点/结算且不得挂错对象；不合格重写一次，再不行用模板旬报
    text, src = None, None
    dg = digest(res); out["要点"] = dg
    src_text = json.dumps(res, ensure_ascii=False) + json.dumps(dg, ensure_ascii=False) + edict  # 旨行可照录原旨里的数
    for attempt in range(2):
        hint = "" if not attempt else "\n上一稿不合格：%s。照要点原样改正。" % out.get("旬报不合格")
        try:
            r = call_model(sim, REPORT_SYS, report_prompt(dg, edict) + hint, "report", usage)
        except PlayError as e:
            out["旬报错误"] = str(e); break
        r = "\n".join(l for l in r.strip().strip("`").splitlines() if l.strip())
        lines = r.splitlines(); bad = bad_numbers(r, src_text); mis = misplaced(r, res, dg)
        pn = res.get("状态") == "待票拟" and not all("待内阁票拟、司礼监批红，呈皇上裁定" in "".join(l for l in lines if l.startswith(h)) for h in ("骰", "待圣裁"))
        if len(lines) <= 8 and not bad and not mis and not pn: text, src = r, "模型"; break
        out["旬报不合格"] = "；".join(x for x in ["结算里没有的数字 %s" % bad if bad else "", "数字挂错对象 %s" % mis if mis else "",
                                               "超过8行(%d)" % len(lines) if len(lines) > 8 else "",
                                               "骰行与待圣裁行须照录「待内阁票拟、司礼监批红，呈皇上裁定」" if pn else ""] if x)
    if text is None: text, src = template_report(dg, edict), "模板"
    out["旬报"] = text; out["旬报来源"] = src
    if res.get("状态") == "待票拟": out["状态"] = "待票拟"; finish(text, wake, 5)  # 世外：已推进一旬、已写档；待内阁票拟、司礼监批红、皇上裁定
    finish(text, wake, 0)
