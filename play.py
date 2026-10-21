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
        acts.append("%s%s%s" % (name, ("（仅 " + "/".join(sorted(used)) + "）") if used and len(used) < 5 else "", ("：" + kw["help"]) if kw.get("help") else ""))
    ev = "；".join("%s %s（%s%s）" % (e["id"], e["t"], {"case": "案件", "decide": "待圣裁", "project": "工程", "policy": "新政", "rebel": "叛乱"}.get(e.get("k"), e.get("k")),
                                     "，所需%s万两" % e["cost"] if e.get("cost") else "") for e in w["active"])
    roster = "、".join("%s(%s)" % (n, v[0]) for n, v in sim.ROSTER.items())
    types = "；".join("%s：%s" % (e["name"], e["doc"]) for e in sim.EDICTS if e["cat"] == "旨意")
    abm = bool(w.get("abm"))
    reject_words = "走 policy" if abm else "加赋、减税"
    text = ("皇上原话：「%s」\n\n" % edict +
            "可用命令 cmd：act（下旨，推进一旬）、status（问国势）、undo（收回成命）、reject（无法映射或含糊）。\n"
            "act 的 type 只能是：%s。\n" % types +
            "act 的参数（键名照写，值一律用字符串）：%s。\n" % "，".join(acts) +
            "在办事项：%s。\n省名只有：%s。\n主办人选（按职掌）：%s。\n" % (ev or "无", "、".join(sim.PROVS), roster) +
            "规则：target 优先用在办事项 id；拨款/查案对新事项写名称；出兵 target 只能是 北虏、倭寇 或叛乱事项 id；赈灾 target 是省名。"
            "旨意没说钱数就不填 amount（不替皇上加钱）；皇上说「酌拨」才按事项所需拨。数额单位万两/万石/万人，写阿拉伯数字（三十万两→\"30\"）。"
            "actor 必填，按职掌选一位（户部 顾惜珠、兵部 秦惊鸿、工部 陆璇玑、都察院 温若兰、锦衣卫 萧寒烟、内帑 苏婉诗、吏部 林婉清）。"
            "一旨含多事只取最主要一件。以下一律 cmd=reject（宁可 reject，不得硬套到五类）：开海、通商、选秀、%s、科举、立法、改制、赏赐财物、营建以外的杂事；" % reject_words +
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

# 原话须含与所定类别相符的字眼（防模型把无关旨意硬套成某类）
TYPE_WORDS = {"拨款": "拨银两款修建造筑办工饷帑", "任免": "任免罢擢升命兼授革黜调留宥赏", "赈灾": "赈济灾荒饥粮",
              "出兵": "兵征讨剿击平伐战出", "查案": "查案审究劾办治鞫察"}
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
    if not a.get("actor") or not isinstance(a.get("actor"), str): raise PlayError("未能定出主办大臣")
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

# ---------------- 数字校验 ----------------
CN = {"零": 0, "〇": 0, "一": 1, "二": 2, "两": 2, "三": 3, "四": 4, "五": 5, "六": 6, "七": 7, "八": 8, "九": 9}
def cn2num(s):
    total, cur, sec = 0, 0, 0
    for ch in s:
        if ch in CN: cur = CN[ch]
        elif ch == "十": sec += (cur or 1) * 10; cur = 0
        elif ch == "百": sec += (cur or 1) * 100; cur = 0
        elif ch == "千": sec += (cur or 1) * 1000; cur = 0
        elif ch == "万": total += (sec + cur) * 10000; sec = cur = 0
    return total + sec + cur

def numbers_in(text):
    vals = set()
    for m in re.findall(r"\d+(?:\.\d+)?", text):
        vals.add(round(float(m), 1))
    return vals

def bad_numbers(report, source):
    """返回旬报里不见于结算输出的数字（阿拉伯数字，及带量词/十百千的汉字数字）。日期按结算里的日期串先剔除。"""
    src_vals = numbers_in(source)
    for m in re.findall(r"[零〇一二三四五六七八九十百千万]+", source): src_vals.add(float(cn2num(m)))
    txt = report
    for d in set(re.findall(r"嘉靖[元一二三四五六七八九十]+年[正一二三四五六七八九十]+月[上中下]旬", source)): txt = txt.replace(d, "")
    txt = re.sub(r"E\d+", "", txt)  # 事项编号
    bad = [m for m in re.findall(r"\d+(?:\.\d+)?", txt) if round(float(m), 1) not in src_vals]
    for m in re.finditer(r"[零〇一二三四五六七八九十百千]+(?=[万两石成人名旬件分%％])|[一二三四五六七八九]?[十百千][零〇一二三四五六七八九十百千]*", txt):
        s = m.group(0)
        if len(s) == 1 and s in "一": continue
        v = cn2num(s)
        if float(v) not in src_vals and round(v / 10000.0, 1) not in src_vals: bad.append(s)
    return bad

# ---------------- 旬报 ----------------
REPORT_SYS = "你是X朝起居注·判官，中立裁判，用浅古风写旬报。只输出旬报正文，不加解释。"

def report_prompt(res, edict):
    return ("皇上原旨：「%s」\n结算输出（唯一事实来源）：\n%s\n\n" % (edict, json.dumps(res, ensure_ascii=False)) +
            "按下列格式写旬报，≤8 行，浅古风：\n【<旬>·旬报】\n旨：…（主办）\n骰：d20=…，修正…，合…，未及/已过 DC…——事成/事败/大成/大败。\n果：…\n账：太仓 a→b（税入…，军费…）；民心…；…\n事：随机事件…\n待圣裁：…\n"
            "铁律：所有数字必须原样取自结算输出（可写阿拉伯数字），不得自行计算、换算、四舍五入或编造；进度写百分数也须是结算里原有的数。"
            "日期照结算里的写法。修正写合计的修正值时只能用结算里出现的数，否则写「修正若干」。不美化、不改骰，失败照实写，代价写出来。若有月账，可另起一行「月账：…」（仍≤8 行）。")

def fallback_text(res):
    return "【旬报未成，以下为结算原文，请钦天监据此撰写】\n" + json.dumps(res, ensure_ascii=False, indent=1)

# ---------------- 主流程 ----------------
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
    if not edict:
        out["错误"] = "未给旨意原文"; finish("未奉旨意原文，无从施行。", [], 3)
    # 1. 解析
    if UNDO_RE.search(edict) and len(edict) <= 12: cmd, argv, how = "undo", [], "本地"
    elif STATUS_RE.match(edict): cmd, argv, how = "status", [], "本地"
    else:
        try:
            j = extract_json(call_model(sim, PARSE_SYS, parse_prompt(sim, st.load(), edict), "parse", usage))
            out["模型解析"] = j
            cmd, argv = validate(sim, j, edict, st.load()); how = "模型"
            if cmd == "reject":
                out["错误"] = j.get("why") or "旨意含糊"
                finish("此旨未能施行：%s（本旬未推进、未写档）" % out["错误"].rstrip("。"), [], 3)
        except PlayError as e:
            out["错误"] = str(e); finish("此旨未能施行：%s（本旬未推进、未写档）" % e, [], 3)
    out["命令"] = {"cmd": cmd, "argv": argv, "解析": how}
    # 2. 本地结算（照常代码路径；捕获其输出）
    buf = io.StringIO(); code = 0
    with contextlib.redirect_stdout(buf):
        try:
            if cmd == "act":
                ns = sim.build_parser().parse_args(["--world", st.path] + argv)
                sim.cmd_act(st, ns)
            elif cmd == "policy":
                ns = sim.build_parser(["policy"]).parse_args(["--world", st.path] + argv)
                sim.cmd_policy(st, ns)
            elif cmd == "status": sim.cmd_status(st, a)
            else: sim.cmd_undo(st, a)
        except SystemExit as e:
            code = e.code if isinstance(e.code, int) else 1
            if not isinstance(e.code, int) and e.code: buf.write(str(e.code))
    raw = buf.getvalue().strip()
    if code:
        out["错误"] = raw
        try: msg = json.loads(raw).get("错误", raw)
        except ValueError: msg = raw
        finish("此旨未能施行：%s（本旬未推进、未写档）" % msg.splitlines()[0] if msg else "此旨未能施行（本旬未推进、未写档）", [], 3)
    if cmd == "policy":
        res = json.loads(raw); out["ok"] = True; out["结算"] = res
        finish("政令已登记：%s（不推进回合，下一道旨意结算起生效）" % res.get("政令", raw), [], 0)
    if cmd != "act":
        out["ok"] = True; out["结算"] = raw; finish(raw, [], 0)
    res = json.loads(raw); out["结算"] = res; out["ok"] = True
    wake = list(dict.fromkeys(res.get("唤醒", [])))
    # 3. 旬报（数字须见于结算；不合格重写一次，否则回退）
    text, src = None, None
    src_text = json.dumps(res, ensure_ascii=False)
    for attempt in range(2):
        try:
            r = call_model(sim, REPORT_SYS, report_prompt(res, edict) + ("" if not attempt else "\n上一稿出现了结算里没有的数字 %s，删去或改用结算原数。" % out.get("数字不符")), "report", usage)
        except PlayError as e:
            out["旬报错误"] = str(e); break
        r = "\n".join(l for l in r.strip().strip("`").splitlines() if l.strip())
        lines = r.splitlines()
        bad = bad_numbers(r, src_text)
        if len(lines) <= 8 and not bad: text, src = r, "模型"; break
        out["数字不符"] = bad if bad else "超过8行(%d)" % len(lines)
    if text is None: text, src = fallback_text(res), "回退"
    out["旬报"] = text; out["旬报来源"] = src
    finish(text, wake, 0)
