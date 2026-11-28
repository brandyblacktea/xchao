#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""X朝 开放世界模拟 · MVP 引擎（仅用 Python 3 标准库）

用法（均在 /workspace/xchao-sim 下）：
  python3 sim.py status                 # 简明国势（≤15 行）
  python3 sim.py act --type 拨款 --target E04 --amount 30 --actor 顾惜珠
  python3 sim.py event                  # 手动加掷一次随机事件（不推进回合）
  python3 sim.py month                  # 本月/上月月账
  python3 sim.py undo                   # 回退到上一份备份
  python3 sim.py init --force           # 重置为初始状态并清空日志（慎用）
  python3 sim.py play "旨意原文" [--json]  # 模型解析旨意→本地结算→模型写旬报（试验；需 pi；见 play.py）
  python3 sim.py abm on|off             # 社会模拟层（ABM，试验中，默认关闭；需 numpy；见 socsim_spec.md）
全局参数：--world <路径>  使用另一份 world.json（试玩/测试用，log 与 backups 跟随其目录）
"""
import argparse, copy, glob, json, os, random, shutil, sys, time

HERE = os.path.dirname(os.path.abspath(__file__))
DIFF = {"宽仁": {"dc": -2, "zai": 0.5, "ev": 1.0},
        "常例": {"dc": 0, "zai": 1.0, "ev": 1.0},
        "乱世": {"dc": 0, "zai": 1.0, "ev": 1.5}}
LEVEL_DC = {"常": 10, "难": 14, "大": 18}
FAC_CN = {"neige": "内阁", "silijian": "司礼监", "duchayuan": "都察院",
          "jinyiwei": "锦衣卫", "neiwan": "内廷"}
FAC_ALIAS = {"内阁": "neige", "外廷": "neige", "司礼监": "silijian", "内监": "silijian",
             "御马监": "silijian", "都察院": "duchayuan", "言官": "duchayuan",
             "锦衣卫": "jinyiwei", "内廷": "neiwan", "后宫": "neiwan", "总会": "neiwan"}
for _k in FAC_CN: FAC_ALIAS[_k] = _k
# 成员 → (衙门, 派系)。派系决定「本派势力修正」。
ROSTER = {
    "沈清漪": ("首辅·内阁", "neige"), "顾惜珠": ("户部", "neige"), "林婉清": ("吏部", "neige"),
    "秦惊鸿": ("兵部", "neige"), "陆璇玑": ("工部", "neige"), "柳如烟": ("礼部", "neige"),
    "严霜华": ("刑部", "duchayuan"), "温若兰": ("都察院", "duchayuan"), "谢昭宁": ("言官", "duchayuan"),
    "魏芷凝": ("司礼监", "silijian"), "刘飞燕": ("御马监", "silijian"),
    "萧寒烟": ("锦衣卫", "jinyiwei"),
    "苏婉诗": ("贵妃·总会", "neiwan"), "陆清晏": ("淑妃", "neiwan"), "沈知微": ("内廷", "neiwan"),
}
DEFAULT_LOY = [65, 50]
ROSTER_META = {"苏婉诗": ("总会", "总裁"), "陆清晏": ("总会", "CFO"), "沈知微": ("总会", "COO")}  # 名册物化时的所属/分管
ROSTER_FIX = {"谢昭宁": ("次辅·内阁", "neige"), "沈知微": ("德妃·总会 COO", "neiwan")}  # 新名册默认值更正（皇上 10:50）；ROSTER 常量不动，旧档回退照旧

def roster_map(w=None):
    """名册：存档有 roster 用存档（Z0 人事动态化），否则用 ROSTER 常量（旧存档逐字节不变）。{姓名: (职务, 派系)}"""
    if w is None or "roster" not in w: return ROSTER
    return {r["name"]: (r["post"], r["fac"]) for r in w["roster"]}

def duty_text(w, duty):
    """「按职掌」主办名单（play/开放提示词用）：[(职掌名, 职务)] → 「户部 顾惜珠、…」；出缺者略去。"""
    R = roster_map(w); out = []
    for lbl, post in duty:
        n = next((k for k, v in R.items() if v[0] == post), None)
        if n: out.append("%s %s" % (lbl, n))
    return "、".join(out)

def wei_name(w):
    """司礼监掣肘之人：无名册 → 魏芷凝；有名册 → 现任司礼监（出缺则无人掣肘）。"""
    if "roster" not in w: return "魏芷凝"
    return next((r["name"] for r in w["roster"] if r["post"] == "司礼监"), None)
PROVS = ["北直隶", "浙江", "宣大", "其余诸省"]
EV_BASE = [("灾", "水旱蝗灾", 8), ("虏", "北虏扰边", 6), ("倭", "倭寇犯浙闽", 4),
           ("党", "党争弹章", 8), ("贪", "贪墨案发", 4), ("逆", "宗藩边将谋逆苗头", 2),
           ("丰", "丰年商税畅旺", 8)]
SEASON_MOD = {"春": {"倭": 2}, "夏": {"灾": 4}, "秋": {"虏": 4, "丰": 2},
              "冬": {"灾": 2, "虏": 2, "丰": -4}}
CN_NUM = "零一二三四五六七八九"
MONTHS = ["正", "二", "三", "四", "五", "六", "七", "八", "九", "十", "十一", "十二"]
XUN = ["上", "中", "下"]


def INIT():
    return {
        "turn": 0, "date": "嘉靖元年正月上旬", "seed": 20261021, "diff": "常例",
        "_note": "数值均为暂定初始值，待10/25皇庄清单、10/28户部方案后重校",
        "_unit": "银万两/粮万石/兵万人/民心势力0-100",
        "tc": 400.0, "nt": 150.0, "grain": 800.0,
        "prov": {"北直隶": {"tax": 40, "grain": 60, "min": 60, "pop": 450},
                 "浙江": {"tax": 55, "grain": 70, "min": 65, "pop": 520},
                 "宣大": {"tax": 5, "grain": 10, "min": 50, "pop": 120},
                 "其余诸省": {"tax": 250, "grain": 600, "min": 60, "pop": 4910}},
        "army": {"jingying": 8, "xuanda": 12, "jizhen": 10, "newarmy": 0.5, "kongE": 0.3},
        "beilu": 60, "wokou": 40, "dang": 65, "minxin": 60,
        "fac": {"neige": 65, "silijian": 55, "duchayuan": 60, "jinyiwei": 50, "neiwan": 55},
        "loy": {"沈清漪": [55, 50], "谢昭宁": [60, 50], "魏芷凝": [50, 60],
                "温若兰": [80, 45], "萧寒烟": [85, 50], "刘飞燕": [65, 55]},
        "posts": {}, "flags": {},
        "huangchan": "待10/25刘飞燕皇庄/皇店清单",
        "active": [
            {"id": "E01", "t": "马价银案", "who": "温若兰", "k": "case", "due": 3, "p": 0, "r": 0,
             "lv": 14, "hits": "silijian", "loot": 20, "src": "温若兰.md"},
            {"id": "E02", "t": "京畿皇庄侵占民田", "who": "温若兰", "k": "case", "due": 3, "p": 0, "r": 5,
             "lv": 14, "hits": "silijian", "done": {"min:北直隶": 5}, "src": "温若兰.md"},
            {"id": "E03", "t": "首辅案待圣裁", "who": "皇上", "k": "decide", "due": 1, "p": 0, "r": 0,
             "lv": 18, "hits": "neige", "done": {"fac:neige": -8, "loy:沈清漪": -10, "dang": -5},
             "src": "总览.md,魏芷凝.md"},
            {"id": "E04", "t": "宣府烽堠", "who": "秦惊鸿/陆璇玑", "k": "project", "due": 3, "p": 20, "r": 5,
             "cost": 30, "done": {"beilu": -8}, "src": "秦惊鸿.md,陆璇玑.md"},
            {"id": "E05", "t": "新军马匹", "who": "刘飞燕", "k": "project", "due": 2, "p": 0, "r": 25,
             "cost": 15, "done": {"army:newarmy": 0.5}, "src": "刘飞燕.md"},
            {"id": "E06", "t": "浙江民议新法试行", "who": "谢昭宁", "k": "policy", "due": 36, "p": 5, "r": 3,
             "done": {"min:浙江": 5, "tax:浙江": 5}, "src": "谢昭宁.md"},
        ],
        "acc": {"inc": 0, "mil": 0, "out": 0, "loss": 0, "rec": 0}, "lastm": None, "nid": 7,
        "bal": 1,  # P4：新局默认平衡规则（init --legacy 或 balance off 回到旧规则）
    }

# ---------------- 工具 ----------------
def cn_int(n):
    if n < 10: return CN_NUM[n]
    if n < 20: return "十" + (CN_NUM[n % 10] if n % 10 else "")
    return CN_NUM[n // 10] + "十" + (CN_NUM[n % 10] if n % 10 else "")

def date_of(turn):
    m_total = turn // 3
    y, m = 1 + m_total // 12, m_total % 12
    return ("嘉靖%s年%s月%s旬" % ("元" if y == 1 else cn_int(y), MONTHS[m], XUN[turn % 3])), m + 1

def season(month):
    return "春夏秋冬"[(month - 1) // 3]

def clamp(v, lo=0, hi=100):
    return max(lo, min(hi, v))

def r1(x):
    return round(x + 0.0, 1)

def faction_of(name, override=None, w=None):
    if override: return fac_key(override)
    R = roster_map(w)
    for n in str(name).split("/"):
        if n in R: return R[n][1]
    return "neige"

def recompute_minxin(w):
    tot = sum(p["pop"] for p in w["prov"].values())
    w["minxin"] = round(sum(p["min"] * p["pop"] for p in w["prov"].values()) / tot)

def find_ev(w, key, kinds=None):
    """按 id / 全名 / 名称片段（≥2字）找在办事项；kinds 限定事项类别（k）。"""
    for e in w["active"]:
        if kinds and e.get("k") not in kinds: continue
        t = e.get("t") or ""
        if key and (e["id"] == key or t == key or (len(key) >= 2 and key in t)):
            return e
    return None

def ev_by_id(w, key):
    return next((e for e in w["active"] if key and (e["id"] == key or e.get("t") == key)), None)

def is_eid(key):
    return bool(key) and len(key) >= 2 and key[0] == "E" and key[1:].isdigit()

def num(v, what, lo=0.0):
    """解析数量参数：须为数字且 ≥lo，否则报错退出（不写档）。"""
    if v is None or v == "": return 0.0
    v = str(v).strip()
    for u in ("万两", "万石", "万"):  # 容许「30万」「10万两」这类写法
        if v.endswith(u): v = v[:-len(u)].strip(); break
    try: x = float(v)
    except (TypeError, ValueError): raise SystemExit("%s 须为数字：%s" % (what, v))
    if x != x or x < lo: raise SystemExit("%s 不得小于 %g：%s" % (what, lo, v))
    return x

def fac_key(name):
    """派系名/别名 → 内部键；不认识则报错退出。"""
    k = FAC_ALIAS.get(name, name)
    if k not in FAC_CN: raise SystemExit("--faction 须为：内阁/司礼监/都察院/锦衣卫/内廷（收到：%s）" % name)
    return k

def new_ev(w, **kw):
    e = {"id": "E%02d" % w["nid"]}
    e.update(kw)
    w["nid"] += 1
    w["active"].append(e)
    return e

def eff(w, key, d, notes=None):
    """统一的数值改动入口。key 见 rules.md。"""
    if key in ("tc", "nt", "grain"):
        w[key] = r1(w[key] + d)
    elif key in ("beilu", "wokou", "dang"):
        w[key] = clamp(round(w[key] + d))
    elif key == "minxin":
        for p in w["prov"].values(): p["min"] = clamp(round(p["min"] + d))
    elif key.startswith("min:"):
        p = w["prov"][key[4:]]; p["min"] = clamp(round(p["min"] + d))
    elif key.startswith("tax:"):
        p = w["prov"][key[4:]]; p["tax"] = r1(max(0, p["tax"] * (1 + d / 100.0)))
    elif key.startswith("pgrain:"):
        p = w["prov"][key[7:]]; p["grain"] = r1(max(0, p["grain"] + d))
    elif key.startswith("pop:"):
        p = w["prov"][key[4:]]; p["pop"] = r1(max(1, p["pop"] + d))
    elif key.startswith("fac:"):
        f = key[4:]; w["fac"][f] = clamp(round(w["fac"][f] + d))
    elif key.startswith("loy:") or key.startswith("fav:"):
        n = key[4:]
        if n in w.get("roster_gone", ()) and n not in w["loy"]: return  # 已去职者：不再记忠好（Z0）
        L = w["loy"].setdefault(n, list(DEFAULT_LOY)); i = 0 if key[0] == "l" else 1
        L[i] = clamp(round(L[i] + d))
    elif key.startswith("army:"):
        a = key[5:]; w["army"][a] = r1(max(0, w["army"][a] + d))
    else:
        raise KeyError(key)
    if key in ("minxin",) or key.startswith("min:"): recompute_minxin(w)

def apply_done(w, e, notes):
    for k, v in (e.get("done") or {}).items():
        eff(w, k, v)
    notes.append("%s %s 告成" % (e["id"], e["t"]))
    if w.get("abm") and e["id"] == "E02": w["abm"]["e02"] = 1  # ABM：皇庄侵田案告成，下一旬退田给庄户

def flatten(w):
    o = {"太仓": w["tc"], "内帑": w["nt"], "太仓粮": w["grain"], "民心": w["minxin"],
         "北虏": w["beilu"], "倭寇": w["wokou"], "党争": w["dang"]}
    for n, p in w["prov"].items():
        o[n + "民心"] = p["min"]; o[n + "存粮"] = p["grain"]; o[n + "税额"] = p["tax"]; o[n + "人口"] = p["pop"]
    for a, cn in (("jingying", "京营"), ("xuanda", "宣大兵"), ("jizhen", "蓟镇兵"),
                  ("newarmy", "新军"), ("kongE", "空额")):
        o[cn] = w["army"][a]
    for f, v in w["fac"].items(): o["势·" + FAC_CN[f]] = v
    for n, (a, b) in w["loy"].items(): o[n + "忠"] = a; o[n + "好"] = b
    for e in w["active"]:
        o["%s%s进度" % (e["id"], e["t"])] = e.get("p", 0)
        if e.get("k") == "rebel": o["%s%s势" % (e["id"], e["t"])] = e.get("s", 0)
    if w.get("xiang"): xiang_mod().flat(w, o)
    return o

def diff(a, b):
    d = {}
    keys = list(b) + [k for k in a if k not in b]  # 次序确定：先按新状态顺序，再列已销项（原用 set，销项次序随哈希漂移）
    for k in keys:
        va, vb = a.get(k), b.get(k)
        if va == vb: continue
        if va is None: d[k] = "新:%s" % vb
        elif vb is None: d[k] = "销"
        else:
            dv = r1(vb - va)
            d[k] = "%s→%s(%+g)" % (va, vb, dv)
    return d

class Dice:
    def __init__(self, seed):
        self.r = random.Random(seed); self.log = []
    def d(self, n, why):
        v = self.r.randint(1, n); self.log.append("%s:d%d=%d" % (why, n, v)); return v
    def pick(self, seq):
        return self.r.choice(list(seq))

# ---------------- 存取 ----------------
class Store:
    def __init__(self, path):
        self.path = os.path.abspath(path)
        self.dir = os.path.dirname(self.path)
        self.log = os.path.join(self.dir, "log.md")
        self.bk = os.path.join(self.dir, "backups")
        self.npz = os.path.join(self.dir, "abm_state.npz")  # ABM 户级状态；只在 world 有 abm 键时存在、随 world 一起备份/回退
    def load(self):
        with open(self.path, encoding="utf-8") as f: return json.load(f)
    def backup(self):
        if not os.path.exists(self.path): return
        os.makedirs(self.bk, exist_ok=True)
        w = self.load()
        # 文件名以时间开头（微秒补零）→ 按名排序即按时间先后；回合号仅供人读
        t = time.time()
        name = "world-%s%06d-t%04d.json" % (time.strftime("%Y%m%d%H%M%S", time.localtime(t)), int(t * 1e6) % 1000000, w["turn"])
        shutil.copy2(self.path, os.path.join(self.bk, name))
        if w.get("abm") and os.path.exists(self.npz): shutil.copy2(self.npz, os.path.join(self.bk, name[:-5] + ".npz"))
        files = self.backups()
        for f in files[:-10]:
            os.remove(f)
            if os.path.exists(f[:-5] + ".npz"): os.remove(f[:-5] + ".npz")
    def backups(self):
        """按写入先后排序的备份（旧→新）。兼容旧命名 world-回合-时间-微秒.json。"""
        def key(f):
            b = os.path.basename(f)[6:-5]; parts = b.split("-")
            if len(parts) == 3 and len(parts[0]) == 4:  # 旧命名
                return (parts[1] + "%06d" % int(parts[2] or 0), b)
            return (parts[0], b)
        return sorted(glob.glob(os.path.join(self.bk, "world-*.json")), key=key)
    def save(self, w, backup=True, abm_state=None):
        old_bytes = open(self.path, "rb").read() if os.path.exists(self.path) else None
        if backup: self.backup()
        if abm_state is not None: abm_mod().save(abm_state, self.npz)  # 先写 npz、后写 world，二者同属一份快照
        tmp = self.path + ".tmp"
        with open(tmp, "w", encoding="utf-8") as f:
            f.write(dumps_world(w))
        os.replace(tmp, self.path)
        ev_mod().commit_save(self, old_bytes, w, backup=backup)
    def append_log(self, line):
        new = not os.path.exists(self.log)
        with open(self.log, "a", encoding="utf-8") as f:
            if new: f.write(LOG_HEADER)
            f.write(line.rstrip() + "\n")

LOG_HEADER = "# X朝 模拟 · 起居注（每回合一行，只追加）\n\n"

def dumps_world(w):
    # 紧凑但按顶层键分行，便于人读，体积小
    lines = []
    for k, v in w.items():
        if k == "active":
            inner = ",\n  ".join(json.dumps(e, ensure_ascii=False, separators=(",", ":")) for e in v)
            lines.append('"active":[\n  %s\n]' % inner)
        else:
            lines.append("%s:%s" % (json.dumps(k, ensure_ascii=False), json.dumps(v, ensure_ascii=False, separators=(",", ":"))))
    return "{\n" + ",\n".join(lines) + "\n}\n"

# ---------------- 判定 ----------------
def actor_mods(w, actor, fac_override=None, funded=None):
    L = w["loy"].get(actor.split("/")[0], DEFAULT_LOY)
    f = faction_of(actor, fac_override, w)
    m = {"忠诚": round((L[0] - 50) / 10.0), "本派势力": clamp(round((w["fac"][f] - 50) / 10.0), -2, 2)}
    if funded is True: m["拨银足额"] = 2
    elif funded is False: m["拨银不足"] = -3
    return m

def wei_check(w, dice, hurts_silijian):
    wn = wei_name(w)
    if wn is None: return {"触发": False, "DC": 0}  # 司礼监出缺
    fav = w["loy"][wn][1] if wn in w["loy"] else DEFAULT_LOY[1]
    trig = fav < 40 or w["fac"]["silijian"] < 50 or hurts_silijian
    if not trig: return {"触发": False, "DC": 0}
    why = "好感<40" if fav < 40 else ("司礼监势衰" if w["fac"]["silijian"] < 50 else "旨意伤及司礼监")
    v = dice.d(6, wn + "掣肘")
    if v <= 2: return {"触发": True, "因": why, "d6": v, "效果": "暗中掣肘", "DC": 3, "唤醒": True}
    if v == 6: return {"触发": True, "因": why, "d6": v, "效果": "全力推动", "DC": -3, "唤醒": True}
    return {"触发": True, "因": why, "d6": v, "效果": "观望不语", "DC": 0, "唤醒": False}

def roll(w, dice, dc, mods, wei, extra=None):
    extra = dict(extra or {})
    if w["dang"] >= 80: extra["党争炽烈"] = 1
    nat = dice.d(20, "主判")
    tot = nat + sum(mods.values())
    ex = sum(extra.values())
    dce = dc + DIFF[w["diff"]]["dc"] + wei["DC"] + ex
    if nat == 1: out = "大败"
    elif nat == 20: out = "大成"
    else: out = "成" if tot >= dce else "败"
    return {"d20": nat, "修正": mods, "合计": tot, "DC": dce, "DC构成": "基%d%+d难度%+d魏" % (dc, DIFF[w["diff"]]["dc"], wei["DC"]) + "".join("%+d%s" % (v, k) for k, v in extra.items()), "结果": out}

def pay(w, src, amt, notes=None):
    if src == "总会" and w.get("zh"): return zh_mod().pay(w, amt, notes)  # 总会功能开：从总会银库出；关时照旧扣太仓
    key = "nt" if src in ("内帑", "nt") else "tc"
    avail = max(0.0, w[key]); paid = r1(max(0.0, min(amt, avail)))
    eff(w, key, -paid); w["acc"]["out"] = r1(w["acc"]["out"] + paid)
    if key == "nt" and paid > 0:
        eff(w, "fac:neiwan", -2)
        if notes is not None: notes.append("动内帑，内廷不悦")
    return paid, ("内帑" if key == "nt" else "太仓")

def level_dc(lv, default):
    return LEVEL_DC.get(lv, default) if lv else default

# --- 五类旨意 ---
def do_bokuan(w, a, dice, notes):
    amt = num(a.amount, "--amount")
    if amt <= 0: raise SystemExit("拨款须给 --amount（万两）")
    if not a.target: raise SystemExit("拨款须给 --target 事项 id 或新工程名")
    e = find_ev(w, a.target, ("project", "policy"))
    if not e and is_eid(a.target) and not ev_by_id(w, a.target):
        raise SystemExit("无此在办事项：%s（新工程请写名称，勿用 E 编号）" % a.target)
    if not e and ev_by_id(w, a.target):
        raise SystemExit("拨款 --target 须为工程/新政事项；%s 是案件/圣裁/叛乱，请用 查案 或 出兵" % a.target)
    need = num(a.need, "--need") if a.need else 0.0
    if e and e.get("cost"): need = max(need, float(e["cost"]))  # 在办工程所需不得被 --need 压低
    if need <= 0: need = float(e.get("cost", amt)) if e else amt
    done = parse_done(a.on_done, need) if (a.on_done and not e) else None
    paid, src = pay(w, a.src, amt, notes)
    if paid < amt: notes.append("%s只余%.1f万两，实拨%.1f" % (src, paid + 0, paid))
    if not e:
        e = new_ev(w, t=a.target, who=a.actor, k="project", due=6, p=0, r=0, cost=need, src="旨意")
        if done: e["done"] = done
        notes.append("立项 %s %s" % (e["id"], e["t"]))
    dc = level_dc(a.level, 10 if need <= 30 else 14 if need <= 100 else 18)
    funded = paid >= need
    wei = wei_check(w, dice, e.get("hits") == "silijian")
    j = roll(w, dice, dc, actor_mods(w, a.actor, a.faction, funded), wei)
    o, ratio = j["结果"], min(1.0, paid / need) if need else 1
    loss = 0
    if o == "大成": e["p"] += 90; eff(w, "loy:" + a.actor.split("/")[0], 3)
    elif o == "成": e["p"] += round(60 * ratio)
    elif o == "败": e["p"] += round(15 * ratio); loss = r1(paid * 0.2)  # 按到位比例，免「办砸反比办成进度多」
    else:
        loss = r1(paid * 0.5)
        c = new_ev(w, t=e["t"] + "贪墨案", who="都察院", k="case", due=3, p=0, r=0, lv=14, loot=loss, src="大败")
        notes.append("工款被侵 %.1f 万两，另立 %s" % (loss, c["id"]))
    e["fund"] = r1(e.get("fund", 0) + paid - loss)
    w["acc"]["loss"] = r1(w["acc"]["loss"] + loss)
    if loss: notes.append("流失 %.1f 万两" % loss)
    return j, wei, e

def parse_done(s, need):
    """解析 --on-done；省名、数值不合法即报错（以免告成时才崩溃卡死存档）。"""
    cap = min(10, max(1, need / 10.0)); d = {}
    ok = ("beilu", "wokou", "dang", "minxin")
    for part in s.replace("，", ",").split(","):
        if "=" not in part: continue
        k, v = part.split("=", 1); k = k.strip()
        try: v = float(v)
        except ValueError: raise SystemExit("--on-done 数值不合法：%s" % part)
        if k in ok:
            d[k] = max(-cap, min(cap, v))
        elif k.split(":")[0] in ("min", "tax"):
            if k.split(":", 1)[1] not in PROVS:
                raise SystemExit("--on-done 省名须为：" + "、".join(PROVS) + "（收到：%s）" % k)
            d[k] = max(-cap, min(cap, v))
        else:
            raise SystemExit("--on-done 只许 beilu/wokou/dang/minxin/min:省/tax:省（收到：%s）" % k)
    return d

def do_renmian(w, a, dice, notes):
    tgt = a.target
    if not tgt: raise SystemExit("任免须给 --target 人名")
    mode = a.mode or ("免" if a.note and "免" in a.note else "任")
    tf = faction_of(tgt, a.faction, w)
    dc = level_dc(a.level, 14)
    wei = wei_check(w, dice, tf == "silijian" and mode == "免")
    j = roll(w, dice, dc, actor_mods(w, a.actor), wei, {"大礼议": 1} if w["dang"] >= 60 else None)
    o = j["结果"]
    if o in ("成", "大成"):
        if mode == "任":
            eff(w, "loy:" + tgt, 8); eff(w, "fav:" + tgt, 5); eff(w, "fac:" + tf, 3)
            w["posts"][tgt] = a.post or "新职"
        else:
            eff(w, "loy:" + tgt, -20); eff(w, "fac:" + tf, -5)
            w["posts"][tgt] = "免"
        eff(w, "dang", -3 if o == "大成" else (2 if mode == "任" else 4))
        if tf == "silijian" and mode == "免" and wei_name(w): eff(w, "fav:" + wei_name(w), -5)
    else:
        eff(w, "dang", 5); eff(w, "fav:" + a.actor.split("/")[0], -3); eff(w, "fac:" + tf, 2)
        notes.append("廷臣封驳，%s未行" % mode)
        if o == "大败":
            eff(w, "minxin", -2); eff(w, "loy:" + a.actor.split("/")[0], -5); notes.append("弹章交攻主办")
    return j, wei, {"id": "-", "t": "%s%s%s" % (mode, tgt, a.post or "")}

def do_zhenzai(w, a, dice, notes):
    pv = a.target
    if pv not in w["prov"]: raise SystemExit("赈灾 --target 须为：" + "、".join(w["prov"]))
    silver, grain = num(a.amount, "--amount"), num(a.grain, "--grain")
    if silver <= 0 and grain <= 0: raise SystemExit("赈灾须给 --amount（万两）或 --grain（万石）")
    paid, src = pay(w, a.src, silver, notes) if silver else (0.0, "太仓")
    g = r1(min(grain, max(0, w["grain"]))); eff(w, "grain", -g)
    val = paid + g
    zai = w["flags"].get("zai", {}).get(pv)
    need = r1(w["prov"][pv]["pop"] / (30.0 if zai else 60.0))
    dc = level_dc(a.level, 14 if pv == "其余诸省" else 10)
    wei = wei_check(w, dice, False)
    j = roll(w, dice, dc, actor_mods(w, a.actor, a.faction, val >= need), wei)
    o = j["结果"]
    mult = {"大成": 1.5, "成": 1.0, "败": 0.5, "大败": 0.2}[o]
    gain = min(15, round(val / 10.0 * 2 * mult))
    eff(w, "min:" + pv, gain)
    if w.get("abm") and pv in w["abm"]["provs"]:  # ABM：赈粮按实到数进该省县市场，赈银发给饥户（只在开启时）
        inj = w["abm"].setdefault("inj", {}).setdefault(pv, {"g": 0.0, "s": 0.0})
        inj["g"] = round(inj["g"] + g * min(mult, 1.0) * 1e4); inj["s"] = round(inj["s"] + paid * min(mult, 1.0) * 1e4)
    loss = r1(val * (1 - mult)) if mult < 1 else 0
    sloss = r1(paid * (1 - mult)) if mult < 1 else 0  # 其中银两部分；粮不折银
    if loss: w["acc"]["loss"] = r1(w["acc"]["loss"] + sloss); notes.append("赈银粮被侵 %.1f" % loss)
    if o == "大败":
        c = new_ev(w, t=pv + "赈灾贪墨案", who="都察院", k="case", due=3, p=0, r=0, lv=14, loot=sloss, src="大败")
        notes.append("另立 " + c["id"])
    # 解灾：成/大成须实赈达所需一半；或实赈×效果足额（防 0.1 万两即解灾）
    if zai and ((o in ("成", "大成") and val >= need * 0.5) or val * mult >= need):
        del w["flags"]["zai"][pv]; notes.append(pv + "灾情已赈")
    return j, wei, {"id": "-", "t": "赈%s 银%.1f粮%.1f(需%.1f)" % (pv, paid, g, need)}

def do_chubing(w, a, dice, notes):
    t = a.target or "北虏"
    rebel = None if t in ("北虏", "倭寇") else find_ev(w, t, ("rebel",))
    if t not in ("北虏", "倭寇") and not rebel:
        raise SystemExit("出兵 --target 须为 北虏、倭寇 或叛乱事件 id")
    troops = num(a.troops, "--troops") if a.troops else {"北虏": 3, "倭寇": 1}.get(t, 2)
    if troops <= 0: raise SystemExit("出兵 --troops 须大于 0")
    arm = "xuanda" if t == "北虏" else "jingying"
    xpv = xiang_mod().from_prov(w, a.frm) if getattr(a, "frm", None) else None  # 出兵 --from 乡兵:省：改用该省已练成乡兵
    if xpv: xiang_mod().check(w, xpv, troops)
    elif troops > w["army"][arm]:
        raise SystemExit("出兵 %g 万超出%s现有 %g 万" % (troops, "宣大兵" if arm == "xuanda" else "京营", w["army"][arm]))
    need = troops * 2
    amt = num(a.amount, "--amount")
    paid, src = pay(w, a.src, amt, notes) if amt else (0.0, "太仓")
    s = rebel["s"] if rebel else w["beilu" if t == "北虏" else "wokou"]
    dc = level_dc(a.level, 18 if s >= 70 else 14 if s >= 40 else 10)
    if xpv: need = troops * xiang_mod().cfg(w, "chu_per_wan")  # 乡兵已按旬发饷：出征只需行粮
    mods = actor_mods(w, a.actor, a.faction, paid >= need)
    if not xpv: mods["空额"] = -round(w["army"]["kongE"] * 10)  # 空额是经制兵/卫所之弊；新募乡兵按实有造册
    if troops >= 5: mods["兵多"] = 1
    if xpv and t == "倭寇" and xiang_mod().cfg(w, "wo_mod"): mods["乡兵"] = xiang_mod().cfg(w, "wo_mod")
    wei = wei_check(w, dice, False)
    j = roll(w, dice, dc, mods, wei)
    o = j["结果"]
    lossr = {"大成": 0.02, "成": 0.03, "败": 0.10, "大败": 0.25}[o]
    if xpv: xiang_mod().lose(w, xpv, r1(troops * lossr))
    else: eff(w, "army:" + arm, -r1(troops * lossr))
    key = None if rebel else ("beilu" if t == "北虏" else "wokou")
    if t == "北虏": w["flags"].pop("raid", None)  # 已应援，无论胜负不再追罚
    pv = "宣大" if t == "北虏" else "浙江"
    if o in ("成", "大成"):
        if rebel:
            w["active"].remove(rebel); notes.append(rebel["id"] + "叛乱平定"); eff(w, "minxin", 2)
        else:
            eff(w, key, -25 if o == "大成" else -15); eff(w, "min:" + pv, 3)
            if t == "倭寇": w["flags"].pop("wo", None)
        if o == "大成": eff(w, "minxin", 3); eff(w, "loy:" + a.actor.split("/")[0], 3)
    else:
        if rebel: rebel["s"] = clamp(rebel["s"] + (10 if o == "大败" else 5))
        else: eff(w, key, 10 if o == "大败" else 5)
        if o == "大败":
            eff(w, "minxin", -3); eff(w, "loy:" + a.actor.split("/")[0], -5); notes.append("丧师")
    return j, wei, {"id": rebel["id"] if rebel else "-", "t": "征%s 兵%g万%s 饷%.1f(需%.1f)" % (t, troops, ("(%s乡兵)" % xpv) if xpv else "", paid, need)}

def do_chaan(w, a, dice, notes):
    if not a.target: raise SystemExit("查案须给 --target 案件 id 或新案名")
    e = find_ev(w, a.target, ("case", "decide"))
    if not e and is_eid(a.target) and not ev_by_id(w, a.target):
        raise SystemExit("无此在办事项：%s（新案请写案名，勿用 E 编号）" % a.target)
    if not e and ev_by_id(w, a.target):
        raise SystemExit("查案 --target 须为案件/待圣裁事项；%s 是工程/新政/叛乱，请用 拨款 或 出兵" % a.target)
    hf = fac_key(a.faction) if a.faction else None
    if not e:
        e = new_ev(w, t=a.target, who=a.actor, k="case", due=3, p=0, r=0, lv=level_dc(a.level, 14),
                   hits=hf, src="旨意")
        if e["hits"] is None: del e["hits"]
        notes.append("立案 %s" % e["id"])
    dc = level_dc(a.level, e.get("lv", 14))
    funded = None
    amt = num(a.amount, "--amount")
    if amt > 0:
        paid, _ = pay(w, a.src, amt, notes); funded = paid >= 3
    elif w.get("bal"):  # P4：查案不再白查——无拨银也耗办案经费 2 万两
        pd, _ = pay(w, a.src, 2, notes); notes.append("办案经费 %.1f 万两" % pd)
    if w.get("bal"): eff(w, "dang", 1)  # P4：每查一案，朝议纷纷
    hits = e.get("hits")
    wei = wei_check(w, dice, hits == "silijian")
    j = roll(w, dice, dc, actor_mods(w, a.actor, None, funded), wei)
    o = j["结果"]
    if o in ("成", "大成"):
        e["p"] += 100 if o == "大成" else 50
        eff(w, "fac:duchayuan", 2)
    elif o == "败":
        e["p"] += 10
        if hits: eff(w, "fac:" + hits, 3)
        eff(w, "dang", 2); notes.append("走漏风声")
    else:
        eff(w, "minxin", -3); eff(w, "fac:duchayuan", -5); eff(w, "fav:" + a.actor.split("/")[0], -5)
        notes.append("株连冤滥，舆情哗然")
    return j, wei, e

# ---------------- 旨意类型注册表 ----------------
# ACT_ARGS：act 子命令的全部参数，(flags元组, kwargs字典, 用到它的旨意名集合或 None=通用)
#   次序须与 argparse 输出/原有次序一致；第三个元素仅作登记说明。
ACT_ARGS = [
    (("--type",), {"required": True}, None),
    (("--target",), {}, None),
    (("--amount",), {}, {"拨款", "赈灾", "出兵", "查案", "赏赐"}),
    (("--actor",), {}, None),
    (("--note",), {}, None),  # 原旨，各类通用；任免另据此推断 任/免
    (("--src",), {"help": "太仓|内帑"}, {"拨款", "赈灾", "出兵", "查案", "赏赐", "募乡兵"}),  # 缺省：赏赐→内帑，余→太仓（cmd_act 内补）
    (("--need",), {"help": "拨款：工程所需（万两），缺省取事项 cost 或拨数"}, {"拨款"}),
    (("--level",), {"choices": list(LEVEL_DC), "help": "手动指定 常/难/大"},
     {"拨款", "任免", "赈灾", "出兵", "查案"}),
    (("--mode",), {"choices": ["任", "免"]}, {"任免"}),
    (("--post",), {}, {"任免"}),
    (("--faction",), {"help": "任免对象或新案所涉派系：内阁/司礼监/都察院/锦衣卫/内廷"},
     {"拨款", "任免", "赈灾", "出兵", "查案"}),
    (("--grain",), {"help": "赈灾：拨粮（万石）"}, {"赈灾"}),
    (("--troops",), {"help": "出兵：兵数（万）"}, {"出兵", "募乡兵"}),
    (("--on-done",), {"dest": "on_done", "help": "新工程告成效果，如 beilu=-5,min:宣大=3（有上限）"},
     {"拨款"}),
    (("--seed",), {"type": int}, None),
    (("--text",), {"action": "store_true", "help": "简明文本输出"}, None),
    (("--from",), {"dest": "frm", "help": "出兵：改用某省已练成之乡兵（不动京营），写 乡兵:省名，如 乡兵:浙江"}, {"出兵"}),
]
ACT_HIDDEN = ("--from",)  # 不印入 act --help（旧 --help 输出逐字节不变）；用法见 rules.md
# EDICTS：cat「旨意」= 掷骰并推进一旬；「政令」= P3 预留（只登记政策参数、不推进回合，
#   如 加派/蠲免/清丈/开中/清勾），现在一项也不加。
EDICTS = [
    {"name": "拨款", "cat": "旨意", "fn": do_bokuan, "doc": "拨银办工程或新政，掷骰推进进度"},
    {"name": "任免", "cat": "旨意", "fn": do_renmian, "doc": "任免官员，牵动忠诚、派系与党争"},
    {"name": "赈灾", "cat": "旨意", "fn": do_zhenzai, "doc": "拨银粮赈济灾区，可解灾情"},
    {"name": "出兵", "cat": "旨意", "fn": do_chubing, "doc": "调兵征讨北虏、倭寇或叛乱"},
    {"name": "查案", "cat": "旨意", "fn": do_chaan, "doc": "立案查办案件，追赃并牵连派系"},
]

def _rebuild():
    global TYPES, HANDLERS
    TYPES = [e["name"] for e in EDICTS if e["cat"] == "旨意"]
    HANDLERS = {e["name"]: e["fn"] for e in EDICTS if e["cat"] == "旨意"}

def do_shangci(w, a, dice, notes):
    return shang_mod().settle(sys.modules[__name__], w, a, notes)  # 赏赐：不掷骰，见 shangci.py

def register_edict(name, fn, cat="旨意", doc="", args=(), **extra):
    """登记一类旨意/政令，并重建 TYPES/HANDLERS（供 socsim/政令登记用）。
    args 为该类新增的 act 参数（同 ACT_ARGS 项格式），追加到 ACT_ARGS 末尾；extra 为政令的键/省/取值范围等。"""
    EDICTS.append(dict({"name": name, "cat": cat, "fn": fn, "doc": doc}, **extra))
    ACT_ARGS.extend(args)
    _rebuild()

def add_act_args(p):
    for flags, kw, _used in ACT_ARGS:
        p.add_argument(*flags, **(dict(kw, help=argparse.SUPPRESS) if flags[0] in ACT_HIDDEN else kw))

_rebuild()
register_edict("赏赐", do_shangci, doc="赏银给名册中人（忠稍升）或某地将士（该省民心稍升），不掷骰；钱缺省出内帑")

def do_muxiang(w, a, dice, notes):
    return xiang_mod().recruit(sys.modules[__name__], w, a, notes)  # 募乡兵：不掷骰，见 xiangbing.py

register_edict("募乡兵", do_muxiang, doc="在某省招募乡兵（按省成军、不入京营），先付募兵银、练数旬方可出兵，每旬另发饷；不掷骰")

# 「政令」：只登记参数（存 world["abm"]["pol"]）、不推进回合、不掷骰；下一次 act 结算时由社会模拟层生效。须先 abm on。
ABM_PROVS = ("北直隶", "浙江", "宣大")
for _n, _k, _pv, _rg, _t, _d in (
        ("加派", "levy", ABM_PROVS, (0.05, 0.5), 36, "本省田赋加征 v 成，逋欠、卖田、逃户随之增多"),
        ("蠲免", "juanmian", ABM_PROVS, (0.1, 1.0), 12, "免本省田赋 v 成，首旬兼免旧欠 v 成，民怨稍解"),
        ("清丈", "qingzhang", ABM_PROVS, (0.2, 1.0), 18, "丈量隐田入册（诡寄退还），税基回升，士绅地主怨"),
        ("开中", "kaizhong", ("宣大",), (1, 1), -1, "复行边方纳粮开中：商粮入宣大、边价降，运司盐银每旬少收"),
        ("清勾", "qinggou", ABM_PROVS, (0.1, 1.0), 9, "勾回本省流民中的逃军，军额回升，被勾户及其里甲怨"),
        ("一条鞭", "tiaobian", ABM_PROVS, (1, 1), -1, "役银并入田亩摊征，士绅优免减半，士绅反弹")):
    register_edict(_n, None, cat="政令", doc=_d, key=_k, provs=_pv, rng=_rg, turns=_t)

# ---------------- 每旬结算 ----------------
def close_events(w, notes):
    for e in list(w["active"]):
        if e.get("k") != "rebel" and e.get("p", 0) >= 100:
            e["p"] = 100
            if e.get("k") == "case":
                if e.get("loot"): eff(w, "tc", e["loot"]); w["acc"]["rec"] = r1(w["acc"]["rec"] + e["loot"]); notes.append("%s 追赃 %.1f 万两入太仓" % (e["id"], e["loot"]))
                if e.get("hits"): eff(w, "fac:" + e["hits"], -5)
                if e.get("hits") == "silijian" and wei_name(w): eff(w, "fav:" + wei_name(w), -3)
            apply_done(w, e, notes)
            w["active"].remove(e)

J7_PROVS = ("浙江",)
J7_EVAL_WINDOW = 12
J7_GAP_TRIGGER_BPS = 1000
J7_ANGER_TRIGGER_X10 = 600
J7_GAP_RESOLVE_BPS = 500
J7_CONSEC_TURNS = 2
J7_COOLDOWN_TURNS = 3
J7_MAX_HISTORY = 8
J7_MAX_BYTES = 8192


def _j7_cfg_or_none(w):
    """校验 world.j7 五态：缺域/未启用返回 None，未知版本或结构损坏抛 ValueError。"""
    if not isinstance(w, dict) or "j7" not in w:
        return None
    raw = w["j7"]
    if not isinstance(raw, dict):
        raise ValueError("world.j7 结构损坏：须为对象")
    ver = raw.get("schemaVersion")
    if isinstance(ver, bool) or ver != 1:
        raise ValueError("world.j7 版本未知或损坏：%r" % (ver,))
    en = raw.get("enabled")
    if not isinstance(en, bool):
        raise ValueError("world.j7 结构损坏：enabled 须为布尔值")
    if not en:
        return None
    for k, tp in (("provs", list), ("active", dict), ("cooldownUntilTurn", dict), ("history", list)):
        if k in raw and not isinstance(raw[k], tp):
            raise ValueError("world.j7 结构损坏：%s 类型错误" % k)
    return raw


def _j7_ensure_defaults(cfg):
    """在 J2 步作用域内补齐 world.j7 最小启用配置的缺省域，确保落盘变更可追溯、零残差。"""
    if cfg is None:
        return None
    cfg.setdefault("provs", list(J7_PROVS))
    cfg.setdefault("active", {})
    cfg.setdefault("cooldownUntilTurn", {})
    cfg.setdefault("history", [])
    return cfg


def _j7_enforce_budget(cfg):
    """裁剪历史至最多 8 条并强制 world.j7 序列化不超过 8192 UTF-8 字节。"""
    hist = cfg.get("history") or []
    if len(hist) > J7_MAX_HISTORY:
        cfg["history"] = hist[-J7_MAX_HISTORY:]
    raw_bytes = len(json.dumps(cfg, ensure_ascii=False, separators=(",", ":")).encode("utf-8"))
    if raw_bytes > J7_MAX_BYTES:
        raise ValueError("world.j7 序列化超过 %d UTF-8 字节上限（实际 %d）" % (J7_MAX_BYTES, raw_bytes))


def _j7_archive_episode(cfg, ep, ended_turn, final_state):
    """将终结 episode 压入有界 history（最多 8 条）并从 active 移除。"""
    ep["state"] = final_state
    ep["endedTurn"] = ended_turn
    summary = {
        "episodeKey": ep.get("episodeKey"),
        "prov": ep.get("prov", "浙江"),
        "birthTurn": ep.get("birthTurn"),
        "endedTurn": ended_turn,
        "state": final_state,
        "triggeredAtTurn": ep.get("triggeredAtTurn"),
        "alertStepId": ep.get("alertStepId"),
        "resolvedAtTurn": ep.get("resolvedAtTurn"),
        "resolvedStepId": ep.get("resolvedStepId"),
        "cumArrival": dict(ep.get("cumArrival") or {}),
    }
    hist = cfg.setdefault("history", [])
    hist.append(summary)
    if len(hist) > J7_MAX_HISTORY:
        cfg["history"] = hist[-J7_MAX_HISTORY:]
    cfg.get("active", {}).pop(ep.get("prov", "浙江"), None)


def _j7_verify_birth_ref(ev, ep):
    """核验 episode 的出生前因：episodeKey 格式、random/disaster/浙江 角色及未作废状态。"""
    b_turn = ep.get("birthTurn")
    b_step = ep.get("birthStepId")
    expected_key = "j7:disaster:浙江:%s:%s" % (b_turn, b_step)
    if ep.get("episodeKey") != expected_key:
        return False, "episode_key_mismatch"
    return ev.j7_verify_tx_alive(
        ep.get("birthTx"),
        b_step,
        ep.get("rootAnchor"),
        expected_k="random",
        expected_rk="exo",
        expected_prov="浙江",
        expected_turn=b_turn,
        expected_episode_key=expected_key,
    )


def _j7_settle_phase1(w, j7, ab):
    """在 settle 步内部处理来源撤销、度量累计与非因果终态；返回待发射因果动作元组或 None。"""
    ep = j7.get("active", {}).get("浙江")
    if ep is None:
        return None
    if not isinstance(ep, dict):
        raise ValueError("world.j7 结构损坏：active.浙江 须为对象")
    cur_turn = int(w["turn"])
    ev = ev_mod()
    ok, why = _j7_verify_birth_ref(ev, ep)
    if not ok:
        _j7_archive_episode(j7, ep, cur_turn, "voided")
        _j7_enforce_budget(j7)
        return None
    if cur_turn < int(ep.get("windowStartTurn", cur_turn + 1)):
        return None

    jm = ab.get("j7") if (ab is not None and isinstance(ab, dict)) else None
    valid_meas = isinstance(jm, dict) and bool(jm.get("valid"))
    if not valid_meas:
        ep["consecHit"] = 0
        ep["consecOk"] = 0
        ep["lastSettleTurn"] = cur_turn
        ep["lastMetrics"] = {
            "turn": cur_turn,
            "valid": False,
            "status": "abm_off" if ab is None else "no_demand",
        }
        if cur_turn >= int(ep.get("windowEndTurn", cur_turn)):
            final_st = "closed_window" if ep.get("state") == "triggered" else "expired"
            _j7_archive_episode(j7, ep, cur_turn, final_st)
        _j7_enforce_budget(j7)
        return None

    m_snap = dict(jm)
    m_snap["min_prov"] = int(w["prov"]["浙江"]["min"])
    cum = ep.setdefault("cumArrival", {"grainDirectShi": 0, "grainMarketShi": 0, "silverHhLiang": 0, "taxReliefSavedLiang": 0.0})
    cum["grainDirectShi"] = int(cum.get("grainDirectShi", 0)) + int(m_snap.get("grain_direct_shi", 0))
    cum["grainMarketShi"] = int(cum.get("grainMarketShi", 0)) + int(m_snap.get("grain_market_shi", 0))
    cum["silverHhLiang"] = int(cum.get("silverHhLiang", 0)) + int(m_snap.get("silver_hh_liang", 0))
    cum["taxReliefSavedLiang"] = round(float(cum.get("taxReliefSavedLiang", 0.0)) + float(m_snap.get("tax_relief_saved_liang", 0.0)), 4)
    ep["lastSettleTurn"] = cur_turn
    ep["lastMetrics"] = m_snap

    gap_bps = int(m_snap.get("gap_bps", 0))
    anger_x10 = int(m_snap.get("anger_x10", 0))
    if gap_bps >= J7_GAP_TRIGGER_BPS and anger_x10 >= J7_ANGER_TRIGGER_X10:
        ep["consecHit"] = int(ep.get("consecHit", 0)) + 1
    else:
        ep["consecHit"] = 0
    if gap_bps <= J7_GAP_RESOLVE_BPS:
        ep["consecOk"] = int(ep.get("consecOk", 0)) + 1
    else:
        ep["consecOk"] = 0

    # 1) 有效缓解优先于窗口关闭
    if ep["consecOk"] >= J7_CONSEC_TURNS:
        if ep.get("state") == "triggered":
            _j7_enforce_budget(j7)
            return ("j7_gap_resolved", m_snap)
        _j7_archive_episode(j7, ep, cur_turn, "satisfied")
        _j7_enforce_budget(j7)
        return None

    # 2) 未缓解且尚未告警：检查连续达标与省冷却
    if ep.get("state") == "active" and ep["consecHit"] >= J7_CONSEC_TURNS:
        cd_until = int((j7.get("cooldownUntilTurn") or {}).get("浙江", -1))
        if cur_turn >= cd_until:
            _j7_enforce_budget(j7)
            return ("j7_gap", m_snap)

    # 3) 窗口关闭
    if cur_turn >= int(ep.get("windowEndTurn", cur_turn)):
        final_st = "closed_window" if ep.get("state") == "triggered" else "expired"
        _j7_archive_episode(j7, ep, cur_turn, final_st)
    _j7_enforce_budget(j7)
    return None


def _j7_emit_causal_step(w, j7, action, settle_step_id):
    """在 settle 步外发射唯一 j7_gap 或 j7_gap_resolved 因果步，核验 J2 归属并零残差落账。"""
    kind, m_snap = action
    ep = j7.get("active", {}).get("浙江")
    if ep is None:
        return
    ev = ev_mod()
    cur_turn = int(w["turn"])
    tx_info = ev.j7_current_tx_info()
    ok_settle, _ = ev.j7_verify_tx_alive(
        tx_info["tx_id"] if tx_info else None,
        settle_step_id,
        expected_k="settle",
        expected_turn=cur_turn,
    )
    if not ok_settle:
        if cur_turn >= int(ep.get("windowEndTurn", cur_turn)):
            final_st = "closed_window" if ep.get("state") == "triggered" else "expired"
            _j7_archive_episode(j7, ep, cur_turn, final_st)
            _j7_enforce_budget(j7)
        return
    if kind == "j7_gap":
        ok_birth, _ = _j7_verify_birth_ref(ev, ep)
        if not ok_birth:
            _j7_archive_episode(j7, ep, cur_turn, "voided")
            _j7_enforce_budget(j7)
            return
        cause = [ep["birthStepId"], settle_step_id]
        meta = {
            "kind": "j7_gap",
            "prov": "浙江",
            "episodeKey": ep["episodeKey"],
            "observedAtTurn": cur_turn,
            "earliestDeliverTurn": cur_turn + 1,
            "gap_bps": m_snap["gap_bps"],
            "anger_x10": m_snap["anger_x10"],
            "need_shi": m_snap["need_shi"],
            "unmet_shi": m_snap["unmet_shi"],
            "arrival": {
                "grainDirectShi": m_snap["grain_direct_shi"],
                "grainMarketShi": m_snap["grain_market_shi"],
                "silverHhLiang": m_snap["silver_hh_liang"],
                "taxReliefJuanBps": m_snap["tax_relief_juan_bps"],
                "taxReliefSavedLiang": m_snap["tax_relief_saved_liang"],
            },
        }
        with ev.step(w, "j7_gap", who="系统", cause=cause, note="浙江救济缺口告警", always_emit=True, j7_meta=meta) as j7_ev:
            def _on_alert(tx_id, stp_id, _seq, _ra):
                ep["state"] = "triggered"
                ep["triggeredAtTurn"] = cur_turn
                ep["alertTx"] = tx_id
                ep["alertStepId"] = stp_id
                j7.setdefault("cooldownUntilTurn", {})["浙江"] = cur_turn + J7_COOLDOWN_TURNS + 1
                if cur_turn >= int(ep.get("windowEndTurn", cur_turn)):
                    _j7_archive_episode(j7, ep, cur_turn, "closed_window")
                _j7_enforce_budget(j7)
            j7_ev._j7_on_emit = _on_alert
        if j7.get("active", {}).get("浙江") is ep and cur_turn >= int(ep.get("windowEndTurn", cur_turn)):
            final_st = "closed_window" if ep.get("state") == "triggered" else "expired"
            _j7_archive_episode(j7, ep, cur_turn, final_st)
            _j7_enforce_budget(j7)
    elif kind == "j7_gap_resolved":
        ok_alert, _ = ev.j7_verify_tx_alive(
            ep.get("alertTx"),
            ep.get("alertStepId"),
            ep.get("rootAnchor"),
            expected_k="j7_gap",
            expected_prov="浙江",
            expected_episode_key=ep.get("episodeKey"),
        )
        if not ok_alert:
            _j7_archive_episode(j7, ep, cur_turn, "voided")
            _j7_enforce_budget(j7)
            return
        cause = [ep["alertStepId"], settle_step_id]
        meta = {
            "kind": "j7_gap_resolved",
            "prov": "浙江",
            "episodeKey": ep["episodeKey"],
            "observedAtTurn": cur_turn,
            "earliestDeliverTurn": cur_turn + 1,
            "gap_bps": m_snap["gap_bps"],
            "anger_x10": m_snap["anger_x10"],
            "need_shi": m_snap["need_shi"],
            "unmet_shi": m_snap["unmet_shi"],
        }
        with ev.step(w, "j7_gap_resolved", who="系统", cause=cause, note="浙江救济缺口缓解", always_emit=True, j7_meta=meta) as j7_ev:
            def _on_resolve(_tx_id, stp_id, _seq, _ra):
                ep["resolvedAtTurn"] = cur_turn
                ep["resolvedStepId"] = stp_id
                _j7_archive_episode(j7, ep, cur_turn, "resolved_after_trigger")
                _j7_enforce_budget(j7)
            j7_ev._j7_on_emit = _on_resolve
        if j7.get("active", {}).get("浙江") is ep and cur_turn >= int(ep.get("windowEndTurn", cur_turn)):
            final_st = "closed_window" if ep.get("state") == "triggered" else "expired"
            _j7_archive_episode(j7, ep, cur_turn, final_st)
            _j7_enforce_budget(j7)


def settle(w, dice, notes):
    j7 = _j7_cfg_or_none(w)
    j7_action = None
    j7_need_step = j7 is not None and (
        bool((j7.get("active") or {}).get("浙江"))
        or any(k not in j7 for k in ("provs", "active", "cooldownUntilTurn", "history"))
    )
    with ev_mod().step(w, "settle", who="系统", dice=dice, always_emit=j7_need_step) as st_ev:
        if j7 is not None:
            _j7_ensure_defaults(j7)
        _, month = date_of(w["turn"])
        ab = abm_step(w, notes) if w.get("abm") else None  # ABM 开启时：先跑一旬社会模拟，得各省完纳系数与民心增量
        if w.get("bal"):  # P4 平衡规则（opt-in）：民心对税入更敏感（55→1.0，30→0.75，0→0.45），危机有痛感
            cf = lambda n: ab["coef"][n] if ab is not None and n in ab["coef"] else (0.45 + w["prov"][n]["min"] / 100.0)
            inc = sum(p["tax"] * cf(n) for n, p in w["prov"].items() if not (n == "浙江" and w["flags"].get("wo"))) / 36.0
            if w["flags"].get("wo"): inc += w["prov"]["浙江"]["tax"] * 0.9 * cf("浙江") / 36.0
        elif ab is None:
            inc = sum(p["tax"] * (0.7 + p["min"] / 200.0) for n, p in w["prov"].items()
                      if not (n == "浙江" and w["flags"].get("wo"))) / 36.0
            if w["flags"].get("wo"): inc += w["prov"]["浙江"]["tax"] * 0.9 * (0.7 + w["prov"]["浙江"]["min"] / 200.0) / 36.0
        else:
            cf = lambda n: ab["coef"][n] if n in ab["coef"] else (0.7 + w["prov"][n]["min"] / 200.0)
            inc = sum(p["tax"] * cf(n) for n, p in w["prov"].items() if not (n == "浙江" and w["flags"].get("wo"))) / 36.0
            if w["flags"].get("wo"): inc += w["prov"]["浙江"]["tax"] * 0.9 * cf("浙江") / 36.0
        ar = w["army"]; troops = ar["jingying"] + ar["xuanda"] + ar["jizhen"] + ar["newarmy"]
        mil = troops * 10 / 36.0
        eff(w, "tc", r1(inc - mil))
        w["acc"]["inc"] = r1(w["acc"]["inc"] + inc); w["acc"]["mil"] = r1(w["acc"]["mil"] + mil)
        if w.get("xiang"):
            with ev_mod().step(w, "xiang", who="系统"):
                mil += xiang_mod().tick(sys.modules[__name__], w, notes)  # 乡兵饷/逃散/练兵/慑倭（存档有乡兵才走）
        for n, p in w["prov"].items():
            if ab is not None and n in ab["dmin"]:  # ABM 省：民心由 ABM 给增量（已封顶），停用向 55 回归
                p["min"] = clamp(p["min"] + ab["dmin"][n]); continue
            if p["min"] > 55: p["min"] -= 1
            elif p["min"] < 55: p["min"] += 1
        if w["dang"] > 50: eff(w, "dang", -1)
        # 时代漂移：嘉靖初北虏渐强，倭寇渐起
        if w["turn"] % 2 == 1 and not (w.get("bal") and w["beilu"] >= 70): eff(w, "beilu", 1)  # 平衡规则：北虏 ≥70 不再自行漂移
        if w["turn"] % 3 == 2: eff(w, "wokou", 1)
        # 旗标
        fl = w["flags"]
        for pv in list(fl.get("zai", {})):
            fl["zai"][pv] -= 1
            if fl["zai"][pv] <= 0:
                if ab is not None and pv in ab["dmin"]: del fl["zai"][pv]; continue  # ABM 省：灾荒只在 ABM 里减产，不再扣 8
                eff(w, "min:" + pv, -8); del fl["zai"][pv]; notes.append(pv + "灾荒未赈，民心再挫")
        if fl.get("raid"):
            fl["raid"] -= 1
            if fl["raid"] <= 0:
                eff(w, "min:宣大", -5); fl.pop("raid"); notes.append("北虏扰边未应，宣大民心 −5")
        if fl.get("wo"):
            fl["wo"] -= 1
            if fl["wo"] <= 0: fl.pop("wo")
        # 在办事项
        nreb = 0
        for e in list(w["active"]):
            if e.get("k") == "rebel" and w.get("bal"):
                nreb += 1; rebel_tick(w, e, ab, notes, nreb); continue
            if e.get("k") == "rebel":
                nreb += 1
                if nreb <= 2 and ab is not None and e.get("src") == "ABM":  # ABM 起事：本三省的民心已在 ABM 里算，只扣其余诸省
                    for n in w["prov"]:
                        if n not in ab["dmin"]: eff(w, "min:" + n, -2)
                elif nreb <= 2: eff(w, "minxin", -2)
                e["s"] = clamp(e["s"] + 5); continue
            e["p"] = e.get("p", 0) + e.get("r", 0)
            e["due"] = e.get("due", 0) - 1
            if e["due"] < 0 and e["p"] < 100:
                if e["due"] <= -6 and e["k"] == "decide" and w.get("bal"):  # P4：待圣裁久悬两月，自行了结（党争、被涉派系坐大）
                    w["active"].remove(e); eff(w, "dang", 3)
                    if e.get("hits"): eff(w, "fac:" + e["hits"], 3)
                    notes.append("%s %s 圣意久悬，不了了之（党争+3）" % (e["id"], e["t"])); continue
                if e["k"] in ("case", "decide") and e["due"] % 3 == 0: eff(w, "dang", 1)
                if e["due"] == -1: notes.append("%s %s 逾期" % (e["id"], e["t"]))
                if e["due"] <= -6 and e["k"] in ("case", "project"):
                    w["active"].remove(e)
                    if e["k"] == "case":
                        eff(w, "dang", 3)
                        if e.get("hits"): eff(w, "fac:" + e["hits"], 3)
                        notes.append("%s %s 久悬不决，不了了之" % (e["id"], e["t"]))
                    else:
                        if e.get("fund"): w["acc"]["loss"] = r1(w["acc"]["loss"] + e["fund"])
                        notes.append("%s %s 逾期两月，工程搁置，已拨%.1f万两付诸东流" % (e["id"], e["t"], e.get("fund", 0)))
        if w.get("zh"):
            with ev_mod().step(w, "zh", who="系统", dice=dice):
                zh_mod().tick(sys.modules[__name__], w, dice, notes)  # 总会每旬结算（无 zh 键则不导入）
        if w.get("qi"):
            with ev_mod().step(w, "qi", who="系统"):
                qi_mod().tick(sys.modules[__name__], w, notes)  # 期约账：将到期/逾期/呈御前（无 qi 键则不导入）
        if any(e.get("src") == "open" for e in w["active"]):
            with ev_mod().step(w, "open", who="系统"):
                open_mod().tick(sys.modules[__name__], w, notes)  # 开放事项/政令（无则不导入）
        if j7 is not None:
            j7_action = _j7_settle_phase1(w, j7, ab)
    if j7 is not None and j7_action is not None and st_ev.id:
        _j7_emit_causal_step(w, j7, j7_action, st_ev.id)
    if ab is not None:
        with ev_mod().step(w, "abm", who="系统", dice=dice, cause=st_ev.cause,
                           note=("ABM 主因：" + "；".join(ab["why"])) if ab.get("why") else None):
            abm_writeback(w, ab, notes)  # ABM：人口外流、民变立案/加势
    with ev_mod().step(w, "close", who="系统", dice=dice):
        close_events(w, notes)
    ev_mod().fold_last(w, lambda: recompute_minxin(w))
    return {"税入": r1(inc), "军费": r1(mil)}

def rebel_tick(w, e, ab, notes, rank):
    """P4 平衡规则下的叛乱一旬（rank=本旬第几件叛乱，只有前两件扣民心/耗军费，同旧例）：
    省内民变扣本省民心 1；本省民心 <40 则坐大（势+5），≥40 则渐衰（势−5）；宗藩/边将之乱扣全国民心 1，全国民心 <40 坐大（+3）否则渐衰（−3）。
    势到 0 散去；势满 100 则攻陷州县：剿抚费太仓 −2/旬，非 ABM 省每 3 旬税额 −1%、人口 −0.3%/旬。"""
    pv = next((n for n in w["prov"] if e["t"].startswith(n)), None)
    abm_pv = ab is not None and pv in ab["dmin"]
    if pv:
        if rank <= 2 and not (abm_pv and e.get("src") == "ABM"): eff(w, "min:" + pv, -1)
        grow = 5 if w["prov"][pv]["min"] < 40 else -5
    else:
        if rank <= 2: eff(w, "minxin", -1)
        grow = 3 if w["minxin"] < 40 else -3
    e["s"] = clamp(e["s"] + grow)
    if e["s"] <= 0:
        w["active"].remove(e); notes.append("%s %s 民心稍定，从乱者渐散" % (e["id"], e["t"])); return
    if e["s"] >= 100:
        e["ko"] = e.get("ko", 0) + 1
        if rank <= 2: eff(w, "tc", -2); w["acc"]["mil"] = r1(w["acc"]["mil"] + 2)
        if pv and not abm_pv and e["ko"] <= 36:   # 州县损失以一年为限（之后僵持，只耗剿抚费）
            if e["ko"] % 3 == 1: eff(w, "tax:" + pv, -1)
            eff(w, "pop:" + pv, -r1(w["prov"][pv]["pop"] * 0.003))
        if e["ko"] % 3 == 1:
            notes.append("%s %s 势极，攻陷州县（剿抚费太仓−2/旬%s）" % (e["id"], e["t"], ("，%s税额、人口日减" % pv) if pv and not abm_pv else ""))

def ev_table(w, month):
    m = SEASON_MOD[season(month)]; mult = DIFF[w["diff"]]["ev"]
    rows, lo = [], 1
    for code, name, wt in EV_BASE:
        wt = wt + m.get(code, 0)
        if code == "党" and w["dang"] >= 60: wt += 2
        if code == "灾": wt = wt * DIFF[w["diff"]]["zai"]
        wt = max(0, round(wt * mult))
        rows.append((code, name, lo, lo + wt - 1)); lo += wt
    rows.append(("无", "无事", lo, 100))
    return rows

def random_event(w, dice, notes):
    j7 = _j7_cfg_or_none(w)
    _, month = date_of(w["turn"])
    rows = ev_table(w, month)
    v = dice.d(100, "随机事件")
    code, name = next((c, n) for c, n, lo, hi in rows if lo <= v <= hi)
    out = {"d100": v, "事件": name, "季": season(month)}
    if code == "灾":
        pv = dice.pick(PROVS); p = w["prov"][pv]
        eff(w, "pgrain:" + pv, -r1(p["grain"] * 0.3)); eff(w, "min:" + pv, -8)
        w["flags"].setdefault("zai", {})[pv] = 3
        out["省"] = pv; out["后果"] = "%s粮−30%%、民心−8；三旬内不赈再−8" % pv
        if pv == "浙江":
            ev_mod()._StepScope.record_random_fact("disaster", pv)
            if j7 is not None:
                cur_t = int(w["turn"])
                def _on_birth(tx_id, stp_id, _seq, root_anchor):
                    _j7_ensure_defaults(j7)
                    old_ep = j7.get("active", {}).get("浙江")
                    if isinstance(old_ep, dict):
                        _j7_archive_episode(j7, old_ep, cur_t, "superseded")
                    j7.setdefault("active", {})["浙江"] = {
                        "episodeKey": "j7:disaster:浙江:%d:%s" % (cur_t, stp_id),
                        "prov": "浙江",
                        "birthTurn": cur_t,
                        "windowStartTurn": cur_t + 1,
                        "windowEndTurn": cur_t + J7_EVAL_WINDOW,
                        "birthTx": tx_id,
                        "birthStepId": stp_id,
                        "rootAnchor": root_anchor,
                        "state": "active",
                        "consecHit": 0,
                        "consecOk": 0,
                        "triggeredAtTurn": None,
                        "alertTx": None,
                        "alertStepId": None,
                        "resolvedAtTurn": None,
                        "resolvedStepId": None,
                        "lastSettleTurn": None,
                        "cumArrival": {
                            "grainDirectShi": 0,
                            "grainMarketShi": 0,
                            "silverHhLiang": 0,
                            "taxReliefSavedLiang": 0.0,
                        },
                        "lastMetrics": None,
                    }
                    _j7_enforce_budget(j7)
                ev_mod()._StepScope.bind_j7_birth(_on_birth)
    elif code == "虏":
        eff(w, "beilu", 10); w["flags"]["raid"] = 2
        out["后果"] = "北虏+10；两旬内不出兵则宣大民心−5"
    elif code == "倭":
        eff(w, "wokou", 5); w["flags"]["wo"] = 3
        e6 = find_ev(w, "E06")
        if e6: e6["p"] = max(0, e6["p"] - 5)
        out["后果"] = "倭寇+5；浙江税入−10%三旬；新法进度−5"
    elif code == "党":
        f1, f2 = dice.r.sample(sorted(w["fac"]), 2)
        eff(w, "fac:" + f1, 5); eff(w, "fac:" + f2, -5); eff(w, "dang", 3)
        who = dice.pick(sorted((set(w["loy"]) - set(w.get("roster_gone", ()))) | set(roster_map(w))))
        eff(w, "loy:" + who, -3)
        out["后果"] = "%s+5、%s−5；%s遭弹劾(忠−3)；党争+3" % (FAC_CN[f1], FAC_CN[f2], who)
        out["被劾"] = who
    elif code == "贪":
        funded = [e for e in w["active"] if e.get("fund", 0) > 0]
        if funded:
            e = dice.pick(funded); l = r1(e["fund"] * 0.2); e["fund"] = r1(e["fund"] - l); e["p"] = max(0, e["p"] - 10)
            out["后果"] = "%s工款流失%.1f万两，进度−10" % (e["id"], l)
        else:
            l = 3.0; eff(w, "tc", -l); out["后果"] = "库吏侵盗，太仓−3"
        w["acc"]["loss"] = r1(w["acc"]["loss"] + l)
    elif code == "逆":
        jm = clamp(round((w["fac"]["jinyiwei"] - 50) / 10.0), -2, 2)
        r = dice.d(20, "锦衣卫侦缉")
        if r + jm >= 14:
            eff(w, "fac:jinyiwei", 3); out["后果"] = "锦衣卫侦破(d20=%d%+d≥14)，消弭" % (r, jm)
        else:
            src = dice.pick(["宗藩", "边将"])
            e = new_ev(w, t=src + "叛乱", who="兵部", k="rebel", s=40, due=0, p=0)
            eff(w, "minxin", -5)
            out["后果"] = "侦缉失手(d20=%d%+d<14)，%s起事 %s，民心−5，每旬再−2" % (r, jm, src, e["id"])
    elif code == "丰":
        add = r1(max(0, w["tc"]) * 0.05) if not w.get("bal") else r1(sum(p["tax"] for p in w["prov"].values()) / 18.0)  # P4：按两旬税额，不再按太仓 5% 复利
        eff(w, "tc", add); eff(w, "minxin", 3)
        w["acc"]["inc"] = r1(w["acc"]["inc"] + add)
        out["后果"] = "太仓+%.1f，民心+3" % add
    return out

def forced_events(w, dice, notes):
    out = []
    if w["beilu"] >= 80:
        eff(w, "min:宣大", -10); eff(w, "pop:宣大", -2); eff(w, "army:xuanda", -0.5); eff(w, "minxin", -1)
        eff(w, "beilu", -10)
        out.append("北虏入寇：宣大民心−10、人口−2、宣大兵−0.5、全国民心−1（虏饱掠而去，北虏−10）")
    if w["tc"] < 0:
        eff(w, "min:宣大", -5); eff(w, "beilu", 5)
        r = dice.d(20, "哗变")
        msg = "太仓亏空拖欠军饷：宣大民心−5、北虏+5"
        if r <= 6: eff(w, "army:xuanda", -1); eff(w, "beilu", 5); msg += "；边军哗变(d20=%d)，宣大兵−1、北虏再+5" % r
        out.append(msg)
    if w["minxin"] < 30:
        r = dice.d(20, "民变")
        if r <= 10:
            pv = min(w["prov"], key=lambda n: w["prov"][n]["min"])
            old = find_ev(w, pv + "民变", ("rebel",))
            if old: old["s"] = clamp(old["s"] + 10); out.append("%s民变蔓延 %s 势+10(d20=%d)" % (pv, old["id"], r))
            else:
                e = new_ev(w, t=pv + "民变", who="兵部", k="rebel", s=30, due=0, p=0)
                out.append("民心崩坏，%s民变 %s(d20=%d)" % (pv, e["id"], r))
    return out

def month_report(w, label):
    a = w["acc"]
    rep = {"月": label, "税入": a["inc"], "军费": a["mil"], "支出": a["out"], "流失": a["loss"], "追赃": a["rec"],
           "净": r1(a["inc"] + a["rec"] - a["mil"] - a["out"]), "太仓": w["tc"], "内帑": w["nt"], "民心": w["minxin"]}
    w["lastm"] = rep
    w["acc"] = {"inc": 0, "mil": 0, "out": 0, "loss": 0, "rec": 0}
    return rep

def pending(w):
    out = ["%s %s 势%d" % (e["id"], e["t"], e["s"]) for e in w["active"] if e.get("k") == "rebel"]
    out += [pv + "灾荒待赈" for pv in w["flags"].get("zai", {})]
    if w["flags"].get("raid"): out.append("北虏扰边待应")
    for e in w["active"]:
        if e.get("k") != "rebel" and (e.get("who") == "皇上" or e.get("due", 1) < 0):
            out.append("%s %s%s" % (e["id"], e["t"], "（逾期）" if e.get("due", 1) < 0 else ""))
    return out[:2]

# ---------------- 社会模拟层（ABM）钩子：关闭时一概不走 ----------------
_ABM = {}  # 本进程内：{"mod": socsim 模块, "S": 户级状态}

def ev_mod():
    if HERE not in sys.path: sys.path.insert(0, HERE)
    import evlog  # 因果事件日志（J2）
    return evlog

def open_mod():
    if HERE not in sys.path: sys.path.insert(0, HERE)
    import openedict  # 惰性导入：只有开放旨意/开放事项才用
    return openedict

def zh_mod():
    if HERE not in sys.path: sys.path.insert(0, HERE)
    import zonghui  # 惰性导入：只有名册/总会命令或存档有 zh 时才用
    return zonghui

def shang_mod():
    if HERE not in sys.path: sys.path.insert(0, HERE)
    import shangci  # 惰性导入：只有 act --type 赏赐 或 shang 命令时才用
    return shangci

def xiang_mod():
    if HERE not in sys.path: sys.path.insert(0, HERE)
    import xiangbing  # 惰性导入：只有 募乡兵/出兵 --from/xiang 命令或存档有 xiang 时才用
    return xiangbing

def qi_mod():
    if HERE not in sys.path: sys.path.insert(0, HERE)
    import qi  # 惰性导入：只有 qi 命令或存档有 qi 时才用
    return qi

AUTO_WORDS = ("auto", "tick", "inbox", "reply", "hui", "zou", "piao", "pihong", "duty", "dispatch")
def auto_mod():
    if HERE not in sys.path: sys.path.insert(0, HERE)
    import auto  # 惰性导入：只有自动推进命令或存档有 auto 时才用
    return auto

def abm_mod():
    if "mod" not in _ABM:
        sys.path.insert(0, HERE)
        import socsim  # 惰性导入（内含 numpy）；ABM 关闭时 sim.py 只用标准库
        _ABM["mod"] = socsim
    return _ABM["mod"]

def abm_step(w, notes):
    """跑一旬 ABM（状态须已由 cmd_act 读入 _ABM["S"]），回写 soc 键，返回 {"coef":{省:系数}, "dmin":{省:民心增量}}。"""
    return abm_mod().step(_ABM["S"], w, notes)

def abm_writeback(w, ab, notes):
    """ABM 回写账本：三省人口按 ABM 增减，其中出三省者记入其余诸省；某省起事 → 已有「某省民变」则势+5，否则立案（k=rebel，出兵平叛照旧）。"""
    if ab.get("dtc"): eff(w, "tc", ab["dtc"]); w["acc"]["inc"] = r1(w["acc"]["inc"] + ab["dtc"])   # 开中：运司盐银少收
    for pv, d in ab.get("darmy", {}).items():  # 清勾：勾回逃军，补军额
        key = {"宣大": "xuanda", "北直隶": "jingying"}.get(pv)
        if key: eff(w, "army:" + key, d); notes.append("清勾%s逃军 %.2f 万丁归伍" % (pv, d))
    for pv, d in ab.get("dpop", {}).items(): eff(w, "pop:" + pv, d)   # 三省人口：生死与外流
    if ab.get("dout"): eff(w, "pop:其余诸省", ab["dout"])               # 只有出三省者记入其余诸省
    w["abm"]["lpop"] = [w["prov"][p]["pop"] for p in ab["dmin"]]       # 记下回写后的三省账本人口，下旬 ABM 吸收其间的账本人口冲击
    for pv in ab.get("calm", []):  # ABM 起事者已散尽：社会模拟立的那件民变随之了结
        e = find_ev(w, pv + "民变", ("rebel",))
        if e and e.get("src") == "ABM":
            w["active"].remove(e); notes.append("%s %s 从乱者散尽，民变平息" % (e["id"], e["t"]))
    for rb in ab.get("rebel", []):
        pv = rb["prov"]; old = find_ev(w, pv + "民变", ("rebel",))
        if old: old["s"] = clamp(old["s"] + 5); notes.append("%s民变蔓延 %s 势+5（社会模拟：约%.1f万口从乱）" % (pv, old["id"], rb["kou"]))
        else:
            e = new_ev(w, t=pv + "民变", who="兵部", k="rebel", s=clamp(20 + min(30, round(rb["kou"] * 10))), due=0, p=0, src="ABM")
            notes.append("%s饥民聚众起事 %s（社会模拟：约%.1f万口），势%d" % (pv, e["id"], rb["kou"], e["s"]))

def cmd_abm(st, a):
    w = st.load()
    if a.state == "on":
        if w.get("abm"): print("ABM 已开启（%d 户）" % w["abm"]["n"]); return
        ev_mod().begin(st, w); c_id = ev_mod().cmd_step(w, who="皇上", note="abm on")
        with ev_mod().step(w, "edict", who="系统", cause=[c_id], note="ABM 开启"):
            m = abm_mod(); S = m.init(w, n=a.n)
        st.save(w, abm_state=S)
        st.append_log("- R%d %s｜社会模拟（ABM）开启：%s %d 户" % (w["turn"], w["date"], "、".join(w["abm"]["provs"]), w["abm"]["n"]))
        print("ABM 已开启：%s，%d 代表户（abm_state.npz %d 字节）" % ("、".join(w["abm"]["provs"]), w["abm"]["n"], os.path.getsize(st.npz)))
    else:
        if not w.get("abm"): print("ABM 未开启"); return
        ev_mod().begin(st, w); c_id = ev_mod().cmd_step(w, who="皇上", note="abm off")
        with ev_mod().step(w, "edict", who="系统", cause=[c_id], note="ABM 关闭"):
            w.pop("abm"); w.pop("soc", None)
        st.save(w)  # 备份里已带 npz，undo 可复原
        if os.path.exists(st.npz): os.remove(st.npz)
        st.append_log("- R%d %s｜社会模拟（ABM）关闭" % (w["turn"], w["date"]))
        print("ABM 已关闭（undo 可复原）")

# ---------------- 子命令 ----------------
def cmd_status(st, a):
    w = st.load(); A = w["army"]
    L = []
    L.append("【%s】第%d回合 · 难度%s · %s" % (w["date"], w["turn"], w["diff"], "暂定初值" if w["turn"] == 0 else "进行中"))
    L.append("太仓 %.1f万两 · 内帑 %.1f万两 · 太仓粮 %.0f万石" % (w["tc"], w["nt"], w["grain"]))
    L.append("民心 %d · 北虏 %d · 倭寇 %d · 党争 %d" % (w["minxin"], w["beilu"], w["wokou"], w["dang"]))
    L.append("诸省民心：" + "，".join("%s%d" % (n, p["min"]) for n, p in w["prov"].items()))
    L.append("兵：京营%g 宣大%g 蓟镇%g 新军%g 万（空额%d%%）" % (A["jingying"], A["xuanda"], A["jizhen"], A["newarmy"], A["kongE"] * 100))
    L.append("势力：" + " ".join("%s%d" % (FAC_CN[k], v) for k, v in w["fac"].items()))
    items = list(w["loy"].items())
    L.append("忠/好：" + " ".join("%s%d/%d" % (n, x, y) for n, (x, y) in items[:8]) + (" 等%d人" % len(items) if len(items) > 8 else ""))
    for e in w["active"][:6]:
        if e.get("k") == "rebel": L.append("· %s %s 势%d（%s）" % (e["id"], e["t"], e["s"], "叛乱"))
        else: L.append("· %s %s %d%% 余%d旬（%s）" % (e["id"], e["t"], e["p"], e["due"], e["who"]))
    if len(w["active"]) > 6: L.append("· 另有 %d 件在办" % (len(w["active"]) - 6))
    fl = []
    if w["flags"].get("zai"): fl.append("灾:" + "、".join(w["flags"]["zai"]))
    if w["flags"].get("raid"): fl.append("北虏扰边")
    if w["flags"].get("wo"): fl.append("倭扰浙")
    if fl: L.append("警：" + "；".join(fl))
    print("\n".join(L[:15]))
    X = []  # 试验层（ABM/政令/平衡规则）只在开启时多印，关闭时输出不变
    if w.get("xiang"): X.append(xiang_mod().status_line(w))
    if w.get("abm"):
        so = w.get("soc") or {}
        if so: X.append("社会（北直/浙/宣大）：饥%s%% 价%s 流%s%% 乱%s万口 欠%s万两" % (so.get("饥"), so.get("价"), so.get("流"), so.get("乱"), so.get("欠")))
        if so.get("因"): X.append("主因：" + "；".join(so["因"]))
        pol = w["abm"].get("pol") or {}
        if pol: X.append("政令：" + "，".join("%s%g（%s）" % (k, v["v"], "余%d旬" % v["t"] if v["t"] > 0 else "常行") for k, v in pol.items()))
    if w.get("bal"): X.append("平衡规则：开")
    op = [e for e in w["active"] if e.get("src") == "open"]
    if op: X.append("开放：" + "；".join("%s %s（%s）" % (e["id"], e["t"], {"project": "事项%d%%·已付%.0f/%d" % (e["p"], e.get("fund", 0), e.get("cost", 0)),
                                                         "decree": "政令余%d旬·维持%.1f/旬" % (e["due"], e.get("upkeep", 0)), "decide": "世外·待票拟批红" if e.get("sw") else "廷议待圣裁"}.get(e["k"], e["k"])) for e in op))
    if w.get("open_off"): X.append("开放旨意：关")
    if "roster" in w or w.get("zh"): X += zh_mod().status_lines(w)
    if X: print("\n".join(X))

def cmd_act(st, a):
    if a.type not in TYPES:
        print(json.dumps({"错误": "MVP 仅支持 " + "/".join(TYPES)}, ensure_ascii=False)); sys.exit(2)
    if getattr(a, "src", "") is None: a.src = "内帑" if a.type == "赏赐" else "太仓"  # 缺省出处（旧类照旧太仓）
    if not a.actor and a.type not in ("赏赐", "募乡兵"): raise SystemExit("须给 --actor 主办大臣")
    w = st.load(); before = flatten(w)
    if a.type == "赏赐" and not shang_mod().cfg(w, "advance"): return shang_mod().book(sys.modules[__name__], st, a)  # 只记账：不推进旬
    if not a.actor: a.actor = shang_mod().default_actor(sys.modules[__name__], w, a.src) if a.type == "赏赐" else xiang_mod().default_actor(sys.modules[__name__], w)  # 赏赐：缺省由管该库者经办；募乡兵：兵部
    if w.get("auto"): auto_mod().lock(st, w); w = st.load()
    ev_mod().begin(st, w); c_id = ev_mod().cmd_step(w, who="皇上", note=ev_mod().fmt_act(a))
    if w.get("auto"):
        with ev_mod().step(w, "edict", who="系统", cause=[c_id], note="便宜行事"):
            auto_mod().pre_advance(sys.modules[__name__], w)
        before = flatten(w)  # 自动推进：读档→存档持锁
    if w.get("abm"): _ABM["S"] = abm_mod().load(st.npz, w)
    if w.get("zh") and getattr(a, "src", None) == "总会": zh_mod().gate(w, a)
    if w.get("zh") and a.type == "查案": zh_mod().audit_gate(w, a)  # 户部不共管总会账，只合投账可互查
    seed = "%s|%d|%s|%s|%s|%s" % (a.seed if a.seed is not None else w["seed"], w["turn"], a.type, a.target, a.amount, a.actor)
    dice = Dice(seed); notes = []
    start_date = w["date"]
    if w.get("auto"):
        with ev_mod().step(w, "edict", who="系统", cause=[c_id], note="便宜行事"):
            auto_mod().run_duties(sys.modules[__name__], w, notes, a.seed if a.seed is not None else w["seed"])  # 便宜行事排队者先结算（各用己骰）
    with ev_mod().step(w, "edict", who=a.actor.split("/")[0], seed=seed, dice=dice, cause=[c_id], note="%s·%s" % (a.type, a.target or "")):
        j, wei, e = HANDLERS[a.type](w, a, dice, notes)
    with ev_mod().step(w, "close", who="系统", seed=seed, dice=dice):
        close_events(w, notes)
    led = settle(w, dice, notes)
    with ev_mod().step(w, "random", who="系统", seed=seed, dice=dice) as rnd_ev:
        ev = random_event(w, dice, notes)
        rnd_ev.set_rk(ev.get("事件"))
    with ev_mod().step(w, "forced", who="系统", seed=seed, dice=dice):
        forced = forced_events(w, dice, notes)
    w["turn"] += 1
    w["date"], _ = date_of(w["turn"])
    with ev_mod().step(w, "settle", who="系统", seed=seed, note="月账"):
        month = month_report(w, date_of(w["turn"] - 1)[0][:-2]) if w["turn"] % 3 == 0 else None
    ev_mod().fold_last(w, lambda: recompute_minxin(w))
    after = flatten(w)
    wake = [a.actor.split("/")[0]]
    if wei.get("唤醒"): wake.append(wei_name(w))
    res = {"回合": w["turn"], "旬": start_date, "下旬": w["date"], "旨": "%s·%s" % (a.type, e.get("t", a.target)),
           "主办": a.actor, "判定": j, "魏芷凝": wei, "账": led, "变化": diff(before, after),
           "随机事件": ev, "必发": forced, "注": notes, "唤醒": wake, "待圣裁": pending(w),
           "骰": dice.log}
    if a.note: res["原旨"] = a.note
    if month: res["月账"] = month
    if w.get("auto"):
        with ev_mod().step(w, "edict", who="系统", cause=[c_id], note="自动推进"):
            recs = auto_mod().post_advance(sys.modules[__name__], st, w, res, "act")
    else:
        recs = None
    st.save(w, abm_state=_ABM.get("S") if w.get("abm") else None)
    chg = "；".join("%s %s" % (k, v) for k, v in list(res["变化"].items())[:6])
    st.append_log("- R%d %s｜%s %s %s（%s）｜%s%s｜%s｜事件：%s%s" % (
        w["turn"], start_date, a.type, a.target or "", ("%s万两" % a.amount) if a.amount else "", a.actor,
        ("%s %s" % (j["DC构成"], j["结果"])) if j.get("DC构成", "").endswith("不掷骰") else "d20=%d 合%d vs DC%d %s" % (j["d20"], j["合计"], j["DC"], j["结果"]), ("｜魏d6=%d%s" % (wei["d6"], wei["效果"])) if wei.get("触发") else "",
        chg, ev["事件"], ("；" + "；".join(forced)) if forced else ""))
    if w.get("auto"): auto_mod().after_save(st, w, res, recs)
    if a.text: print_text(res)
    else: print(json.dumps(res, ensure_ascii=False, indent=1))

def print_text(r):
    j = r["判定"]
    print("R%d %s→%s %s 主办%s" % (r["回合"], r["旬"], r["下旬"], r["旨"], r["主办"]))
    if j.get("DC构成", "").endswith("不掷骰"): print("判定 %s → %s" % (j["DC构成"], j["结果"]))
    else: print("判定 d20=%d 修正%s 合%d vs DC%d(%s) → %s" % (j["d20"], j["修正"], j["合计"], j["DC"], j["DC构成"], j["结果"]))
    if r["魏芷凝"].get("触发"): print("魏芷凝 d6=%d %s（%s）" % (r["魏芷凝"]["d6"], r["魏芷凝"]["效果"], r["魏芷凝"]["因"]))
    print("账 税入%.1f 军费%.1f" % (r["账"]["税入"], r["账"]["军费"]))
    print("变化 " + "；".join("%s %s" % kv for kv in r["变化"].items()))
    print("事件 d100=%d %s %s" % (r["随机事件"]["d100"], r["随机事件"]["事件"], r["随机事件"].get("后果", "")))
    for x in r["必发"] + r["注"]: print("· " + x)
    print("唤醒 " + "、".join(r["唤醒"]) + "｜待圣裁 " + ("、".join(r["待圣裁"]) or "无"))
    if r.get("月账"): print("月账 " + json.dumps(r["月账"], ensure_ascii=False))

def cmd_event(st, a):
    w = st.load(); before = flatten(w)
    ev_mod().begin(st, w); ev_mod().cmd_step(w, who="皇上", note="event")
    seed = "%s|%d|event|%d" % (a.seed if a.seed is not None else w["seed"], w["turn"], w.get("evn", 0) + 1)
    with ev_mod().step(w, "random", who="系统", seed=seed) as rnd_ev:
        n = w.setdefault("evn", 0) + 1; w["evn"] = n
        dice = Dice("%s|%d|event|%d" % (a.seed if a.seed is not None else w["seed"], w["turn"], n))
        rnd_ev.dice_obj = dice
        ev = random_event(w, dice, []); recompute_minxin(w)
        rnd_ev.set_rk(ev.get("事件"))
    res = {"回合": w["turn"], "旬": w["date"], "随机事件": ev, "变化": diff(before, flatten(w)), "骰": dice.log}
    st.save(w)
    st.append_log("- R%d %s｜加掷事件 d100=%d %s｜%s" % (w["turn"], w["date"], ev["d100"], ev["事件"], ev.get("后果", "")))
    print(json.dumps(res, ensure_ascii=False, indent=1))

def cmd_month(st, a):
    w = st.load(); m = {"本月累计(未结)": w["acc"], "上月月账": w["lastm"], "太仓": w["tc"], "内帑": w["nt"]}
    if w.get("zh"): m["总会"] = zh_mod().month_view(w)
    print(json.dumps(m, ensure_ascii=False, indent=1))

def cmd_undo(st, a):
    files = st.backups()
    if not files: print("无备份可回退"); sys.exit(1)
    cur = st.load(); f = files[-1]
    if cur.get("auto"):  # 自动推进：空旬不可收回（--force 才撤）；被撤之旬的收件作废
        auto_mod().lock(st, cur)
        if cur["auto"].get("last_kind") == "tick" and not getattr(a, "force", False):
            print("天时已过，空旬不可收回（只撤旨意，不撤空旬；确需撤回：sim.py undo --force）"); sys.exit(3)
    shutil.copy2(f, st.path); os.remove(f)
    if os.path.exists(f[:-5] + ".npz"): shutil.copy2(f[:-5] + ".npz", st.npz); os.remove(f[:-5] + ".npz")
    w = st.load()
    if not w.get("abm") and os.path.exists(st.npz): os.remove(st.npz)  # 退回到 ABM 开启之前：不留孤儿 npz（关闭时此文件本不存在）
    ev_mod().record_undo(st)
    st.append_log("- ↩ 撤销：第%d回合 → 回到第%d回合（%s）" % (cur["turn"], w["turn"], w["date"]))
    if cur.get("auto"): auto_mod().void_after(st, w["turn"]); auto_mod().unlock()
    print("已回退到第%d回合（%s），余备份%d份" % (w["turn"], w["date"], len(files) - 1))

def cmd_init(st, a):
    if not a.force and os.path.exists(st.path):
        print("world.json 已存在；确需重置请加 --force"); sys.exit(1)
    if os.path.exists(st.path): st.backup()
    prev_events = ev_mod().archive_prev_events_on_force_init(st)
    w = INIT()
    if getattr(a, "legacy", False): w.pop("bal")  # 旧规则新局（与 P4 前逐字节一致）
    elif not getattr(a, "p4", False):  # J1 新局默认主线化：总会、名册、商号（不默认开 abm 与 auto）
        zh = zh_mod()
        w["zh"] = zh.new_zh()
        zh.materialize(sys.modules[__name__], w)
        for s in zh.NEW_STAFF:
            if s["name"] not in {r["name"] for r in w["roster"]}:
                w["roster"].append(dict(s, since=0, by="J1新局默认"))
                w["loy"][s["name"]] = list(DEFAULT_LOY)
        w["cos"] = {
            "v": 1,
            "list": zh.make_seed_cos(0),
            "nid": 11,
            "y_shock": {},
        }
        w["zh"]["stakes"] = []
    ev_mod().begin(st, w, is_init=True, prev_events=prev_events)
    st.save(w, backup=False)
    if os.path.exists(st.npz): os.remove(st.npz)  # 重置后 ABM 关闭；旧 npz 已随备份保存，undo 可复原
    with open(st.log, "w", encoding="utf-8") as f: f.write(LOG_HEADER)
    print("已初始化：%s，第0回合（%d 字节）" % (w["date"], os.path.getsize(st.path)))

def cmd_policy(st, a):
    """政令：登记/取消/列出。不推进回合；有备份，可 undo。"""
    w = st.load()
    if not w.get("abm"): raise SystemExit("政令须先开启社会模拟层（sim.py abm on）")
    pol = w["abm"].setdefault("pol", {})
    defs = {e["name"]: e for e in EDICTS if e["cat"] == "政令"}
    defs.update({e["key"]: e for e in list(defs.values())})
    def parse_key(spec):
        name, _, pv = spec.partition(":")
        d = defs.get(name)
        if not d: raise SystemExit("政令须为：" + "/".join(e["name"] for e in EDICTS if e["cat"] == "政令"))
        pv = pv or (d["provs"][0] if len(d["provs"]) == 1 else "")
        if pv not in d["provs"]: raise SystemExit("%s 只可施于：%s" % (d["name"], "、".join(d["provs"])))
        return d, pv, "%s:%s" % (d["name"], pv)
    if a.set:
        spec, _, v = a.set.partition("=")
        d, pv, key = parse_key(spec)
        lo, hi = d["rng"]
        v = num(v, "政令取值") if v else hi
        if not lo <= v <= hi: raise SystemExit("%s 取值须在 %g–%g" % (d["name"], lo, hi))
        t = a.turns if a.turns is not None else d["turns"]
        if t == 0 or t < -1: raise SystemExit("--turns 须为正数或 -1（直到取消）")
        ev_mod().begin(st, w); c_id = ev_mod().cmd_step(w, who="皇上", note="policy --set " + str(a.set))
        with ev_mod().step(w, "edict", who="皇上", cause=[c_id], note="政令：" + key):
            pol[key] = {"k": d["key"], "p": pv, "v": v, "t": t, "n": pol.get(key, {}).get("n", 0)}  # 改数值不重复一次性效果（如优免再减半）
            if not pol: w["abm"].pop("pol")
        msg = "颁行%s：%s v=%g，%s（下一次结算起效）" % (d["name"], pv, v, "%d旬" % t if t > 0 else "直到取消")
    elif a.clear:
        _, _, key = parse_key(a.clear)
        if key not in pol: raise SystemExit("未行此政令：" + key)
        ev_mod().begin(st, w); c_id = ev_mod().cmd_step(w, who="皇上", note="policy --clear " + str(a.clear))
        with ev_mod().step(w, "edict", who="皇上", cause=[c_id], note="罢" + key):
            pol.pop(key); msg = "罢%s" % key
            if not pol: w["abm"].pop("pol")
    else:
        print(json.dumps({"政令": pol, "可用": {e["name"]: {"省": e["provs"], "取值": e["rng"], "默认旬": e["turns"], "说明": e["doc"]}
                                                for e in EDICTS if e["cat"] == "政令"}}, ensure_ascii=False, indent=1)); return
    st.save(w)  # 不动 npz；备份里带 npz，undo 一并复原
    st.append_log("- R%d %s｜政令：%s" % (w["turn"], w["date"], msg))
    print(json.dumps({"回合": w["turn"], "政令": msg, "在行": w["abm"].get("pol", {})}, ensure_ascii=False, indent=1))

def cmd_open(st, a):
    """开放旨意：--plan 原语JSON（模型只给档位）/ --confirm 廷议id；open on|off 开关（默认开）。"""
    if a.state:
        w = st.load()
        if a.state == "off":
            if w.get("open_off"): print("开放旨意已关"); return
            ev_mod().begin(st, w); c_id = ev_mod().cmd_step(w, who="皇上", note="open off")
            with ev_mod().step(w, "edict", who="皇上", cause=[c_id], note="开放旨意关闭"):
                w["open_off"] = 1
            st.save(w); st.append_log("- R%d %s｜开放旨意关闭" % (w["turn"], w["date"])); print("开放旨意已关闭（undo 可复原）")
        elif w.get("open_off"):
            ev_mod().begin(st, w); c_id = ev_mod().cmd_step(w, who="皇上", note="open on")
            with ev_mod().step(w, "edict", who="皇上", cause=[c_id], note="开放旨意开启"):
                w.pop("open_off")
            st.save(w); st.append_log("- R%d %s｜开放旨意开启" % (w["turn"], w["date"])); print("开放旨意已开启（undo 可复原）")
        else:
            st.append_log("- R%d %s｜开放旨意开启（默认开，存档未改）" % (w["turn"], w["date"])); print("开放旨意已开（默认）")
        return
    w = st.load(); om = open_mod(); S = sys.modules[__name__]
    if w.get("auto"): auto_mod().lock(st, w); w = st.load()
    ev_mod().begin(st, w); c_id = ev_mod().cmd_step(w, who="皇上", note="open --veto " + str(a.veto) if a.veto else "open")
    if w.get("auto"):
        with ev_mod().step(w, "edict", who="系统", cause=[c_id], note="便宜行事"):
            auto_mod().pre_advance(S, w)
    if a.veto:  # 罢议：销去廷议，不推进回合（undo 可复原）
        e = ev_by_id(w, a.veto)
        if not e or e.get("src") != "open" or e.get("k") != "decide": print(json.dumps({"错误": "无此待圣裁廷议：%s" % a.veto}, ensure_ascii=False)); sys.exit(3)
        with ev_mod().step(w, "edict", who="皇上", cause=[c_id], note="罢议 " + e["id"]):
            w["active"].remove(e)
            if not e.get("sw"): eff(w, "dang", 1)  # 世外票拟被驳：程序不加减（不判准驳）
        st.save(w)
        st.append_log("- R%d %s｜罢议 %s %s" % (w["turn"], w["date"], e["id"], e["t"]))
        print("已罢议：%s %s（%s不推进回合，undo 可复原）" % (e["id"], e["t"], "" if e.get("sw") else "党争+1；")); return
    if w.get("open_off"): print(json.dumps({"错误": "开放旨意已关（sim.py open on 开启）"}, ensure_ascii=False)); sys.exit(3)
    edict = a.note or ""; extra = None
    try:
        if a.confirm:
            e = ev_by_id(w, a.confirm)
            if not e or e.get("src") != "open" or e.get("k") != "decide": raise om.OpenError("无此待圣裁廷议：%s" % a.confirm)
            P = e["plan"]; edict = edict or e.get("edict", "")
            om.cards(w, P); pr = om.price(S, w, P); mode = "confirm"
            extra = None if e.get("sw") else {"廷议": max(8, min(20, pr["dc"] + e["tdc"])) - pr["dc"]}  # 廷议增减后仍夹在 8–20；世外票拟准行不加减
        else:
            if not a.plan: raise om.OpenError("须给 --plan 或 --confirm")
            P = om.validate(S, w, json.loads(a.plan), edict); om.cards(w, P); pr = om.price(S, w, P)
            mode = "piaoni" if P.get("shiwai") else ("tingyi" if P["tier"] >= 3 else "do")
    except om.OpenError as ex:
        print(json.dumps({"错误": str(ex)}, ensure_ascii=False)); sys.exit(3)
    except ValueError:
        print(json.dumps({"错误": "--plan 不是合法 JSON"}, ensure_ascii=False)); sys.exit(3)
    before = flatten(w)
    if w.get("abm"): _ABM["S"] = abm_mod().load(st.npz, w)
    if mode == "confirm":
        with ev_mod().step(w, "edict", who=P["actor"], cause=[c_id], note="开放·confirm"):
            w["active"].remove(e)
    seed = "%s|%d|开放|%s|%s|%s" % (a.seed if a.seed is not None else w["seed"], w["turn"], mode, om.cache_key(edict or a.plan or a.confirm), P["actor"])
    dice = Dice(seed); notes = []; start_date = w["date"]
    if w.get("auto"):
        with ev_mod().step(w, "edict", who="系统", cause=[c_id], note="便宜行事"):
            auto_mod().run_duties(S, w, notes, a.seed if a.seed is not None else w["seed"])
    with ev_mod().step(w, "edict", who=P["actor"], seed=seed, dice=dice, cause=[c_id], note="开放·" + mode):
        if mode == "tingyi": j, wei, e2, ids, summ = om.open_tingyi(S, w, a, dice, notes, P, pr, edict)
        elif mode == "piaoni": j, wei, e2, ids, summ = om.open_piaoni(S, w, a, dice, notes, P, pr, edict)
        else: j, wei, e2, ids, summ = om.settle_open(S, w, a, dice, notes, P, pr, extra)
    with ev_mod().step(w, "close", who="系统", seed=seed, dice=dice):
        close_events(w, notes)
    led = settle(w, dice, notes)
    with ev_mod().step(w, "random", who="系统", seed=seed, dice=dice) as rnd_ev:
        ev = random_event(w, dice, notes)
        rnd_ev.set_rk(ev.get("事件"))
    with ev_mod().step(w, "forced", who="系统", seed=seed, dice=dice):
        forced = forced_events(w, dice, notes)
    w["turn"] += 1
    w["date"], _ = date_of(w["turn"])
    with ev_mod().step(w, "settle", who="系统", seed=seed, note="月账"):
        month = month_report(w, date_of(w["turn"] - 1)[0][:-2]) if w["turn"] % 3 == 0 else None
    ev_mod().fold_last(w, lambda: recompute_minxin(w))
    after = flatten(w)
    wake = [P["actor"]] + ([wei_name(w)] if wei.get("唤醒") else [])
    res = {"回合": w["turn"], "旬": start_date, "下旬": w["date"], "旨": "开放·%s" % e2["t"], "主办": P["actor"], "判定": j, "魏芷凝": wei,
           "账": led, "变化": diff(before, after), "随机事件": ev, "必发": forced, "注": notes, "唤醒": wake, "待圣裁": pending(w),
           "骰": dice.log, "主项": ids, "开放": dict(summ, 方式={"do": "施行", "tingyi": "廷议", "confirm": "准行", "piaoni": "票拟"}[mode])}
    if mode in ("tingyi", "piaoni"):  # 本旬新开的廷议/票拟列在「待圣裁」之首
        tag = "（世外·%s）" % om.PIAONI if mode == "piaoni" else "（廷议待圣裁）"
        res["待圣裁"] = ["%s %s%s" % (e2["id"], e2["t"], tag)] + [x for x in res["待圣裁"] if not x.startswith(e2["id"] + " ")]
    if mode == "piaoni":  # 唤醒票拟（内阁首辅）、批红（司礼监）二人；准驳由皇上定
        res["状态"] = "待票拟"; res["唤醒"] = [n for n in (next((k for k, v in roster_map(w).items() if v[0] == "首辅·内阁"), None), wei_name(w)) if n]
    if edict: res["原旨"] = edict
    if month: res["月账"] = month
    if w.get("auto"):
        with ev_mod().step(w, "edict", who="系统", cause=[c_id], note="自动推进"):
            recs = auto_mod().post_advance(S, st, w, res, "open")
    else:
        recs = None
    st.save(w, abm_state=_ABM.get("S") if w.get("abm") else None)
    chg = "；".join("%s %s" % (k, v) for k, v in list(res["变化"].items())[:6])
    if mode == "piaoni":
        st.append_log("- R%d %s｜开放票拟 %s（%s）｜世外·%s｜%s｜事件：%s%s" % (
            w["turn"], start_date, e2["t"], P["actor"], om.PIAONI, chg, ev["事件"], ("；" + "；".join(forced)) if forced else ""))
    else:
        st.append_log("- R%d %s｜开放%s %s（%s）｜d20=%d 合%d vs DC%d %s%s｜%s｜事件：%s%s" % (
            w["turn"], start_date, res["开放"]["方式"], e2["t"], P["actor"], j["d20"], j["合计"], j["DC"], j["结果"],
            ("｜魏d6=%d%s" % (wei["d6"], wei["效果"])) if wei.get("触发") else "", chg, ev["事件"], ("；" + "；".join(forced)) if forced else ""))
    if w.get("auto"): auto_mod().after_save(st, w, res, recs)
    if a.text: print_text(res)
    else: print(json.dumps(res, ensure_ascii=False, indent=1))

def cmd_balance(st, a):
    """P4 平衡规则开关（新局默认开；off 回到旧规则，逐字节同 P4 前）：民心敏感税入、叛乱生灭与势极后果、查案经费、待圣裁久悬了结、丰年不复利、北虏≥70 不漂移。"""
    w = st.load()
    if (a.state == "on") == bool(w.get("bal")): print("平衡规则已%s" % ("开" if w.get("bal") else "关")); return
    ev_mod().begin(st, w); c_id = ev_mod().cmd_step(w, who="皇上", note="balance " + a.state)
    with ev_mod().step(w, "edict", who="皇上", cause=[c_id], note="平衡规则" + ("开启" if a.state == "on" else "关闭")):
        if a.state == "on": w["bal"] = 1
        else: w.pop("bal")
    st.save(w)
    st.append_log("- R%d %s｜平衡规则%s" % (w["turn"], w["date"], "开启" if a.state == "on" else "关闭"))
    print("平衡规则已%s（undo 可复原）" % ("开启" if a.state == "on" else "关闭"))

def cmd_play(st, a):
    sys.path.insert(0, HERE)
    import play  # 惰性导入；只有 play 子命令才会调用模型
    play.run(sys.modules[__name__], st, a)

def build_parser(argv=None):
    ap = argparse.ArgumentParser(description="X朝 模拟引擎 MVP")
    ap.add_argument("--world", default=os.path.join(HERE, "world.json"))
    sp = ap.add_subparsers(dest="cmd", required=True)
    sp.add_parser("status")
    p = sp.add_parser("act"); add_act_args(p)
    p = sp.add_parser("event"); p.add_argument("--seed", type=int)
    sp.add_parser("month"); pu = sp.add_parser("undo")
    if "undo" in (sys.argv[1:] if argv is None else argv) and "--force" in (sys.argv[1:] if argv is None else argv):  # 只在用到时登记
        pu.add_argument("--force", action="store_true", help="连空旬一并撤回（自动推进）")
    p = sp.add_parser("init"); p.add_argument("--force", action="store_true")
    if "--legacy" in (sys.argv[1:] if argv is None else argv):  # 只在用到时登记
        p.add_argument("--legacy", action="store_true", help="新局用旧规则（不开平衡规则）")
    if "--p4" in (sys.argv[1:] if argv is None else argv):  # 只在用到时登记，使旧帮助输出逐字节不变
        p.add_argument("--p4", action="store_true", help="新局用 P4 平衡基线（不开总会/名册/商号）")
    if "abm" in (sys.argv[1:] if argv is None else argv):  # 只在用到时登记，使旧命令的 --help/报错输出逐字节不变
        p = sp.add_parser("abm", help="社会模拟层开关（试验）"); p.add_argument("state", choices=["on", "off"])
        p.add_argument("--n", type=int, default=30000, help="代表户数（开启时）")
    if "policy" in (sys.argv[1:] if argv is None else argv):  # 同上，只在用到时登记
        p = sp.add_parser("policy", help="政令（须 ABM 开启；只登记、不推进回合）")
        p.add_argument("--set", help="如 加派:北直隶=0.1、开中、清丈:浙江=0.5")
        p.add_argument("--clear", help="如 加派:北直隶"); p.add_argument("--turns", type=int, help="持续旬数，-1=直到取消")
    if "balance" in (sys.argv[1:] if argv is None else argv):  # 同上，只在用到时登记
        p = sp.add_parser("balance", help="P4 平衡规则开关（试验）"); p.add_argument("state", choices=["on", "off"])
    if "open" in (sys.argv[1:] if argv is None else argv):  # 同上，只在用到时登记
        p = sp.add_parser("open", help="开放旨意（原语+档位，程序定数结算）；open on|off 开关")
        p.add_argument("state", nargs="?", choices=["on", "off"]); p.add_argument("--plan", help="原语 JSON（只给档位）")
        p.add_argument("--confirm", help="准行廷议：待圣裁 id"); p.add_argument("--veto", help="罢议：待圣裁 id"); p.add_argument("--note", help="原旨")
        p.add_argument("--seed", type=int); p.add_argument("--text", action="store_true")
    if "play" in (sys.argv[1:] if argv is None else argv):  # 同上，只在用到时登记
        p = sp.add_parser("play", help="以皇上原话下旨（模型解析+本地结算+模型写旬报）"); p.add_argument("edict")
        p.add_argument("--json", action="store_true", help="结构化输出")
    if "roster" in (sys.argv[1:] if argv is None else argv) or "zh" in (sys.argv[1:] if argv is None else argv):  # Z0/Z1：同上，只在用到时登记
        zh_mod().add_parsers(sp)
    if "qi" in (sys.argv[1:] if argv is None else argv):  # 期约账：同上，只在用到时登记
        qi_mod().add_parsers(sp)
    if "shang" in (sys.argv[1:] if argv is None else argv):  # 赏赐参数：同上，只在用到时登记
        shang_mod().add_parsers(sp)
    if "xiang" in (sys.argv[1:] if argv is None else argv):  # 乡兵参数/遣散：同上，只在用到时登记
        xiang_mod().add_parsers(sp)
    if any(x in AUTO_WORDS for x in (sys.argv[1:] if argv is None else argv)):  # A：同上，只在用到时登记
        auto_mod().add_parsers(sp, sys.argv[1:] if argv is None else argv)
    return ap

def main():
    ap = build_parser()
    a = ap.parse_args()
    st = Store(a.world)
    {"status": cmd_status, "act": cmd_act, "event": cmd_event, "month": cmd_month,
     "undo": cmd_undo, "init": cmd_init, "abm": cmd_abm, "play": cmd_play, "policy": cmd_policy, "balance": cmd_balance, "open": cmd_open,
     "roster": lambda st, a: zh_mod().cmd_roster(sys.modules[__name__], st, a), "zh": lambda st, a: zh_mod().cmd_zh(sys.modules[__name__], st, a),
     "qi": lambda st, a: qi_mod().cmd_qi(sys.modules[__name__], st, a), "shang": lambda st, a: shang_mod().cmd_shang(sys.modules[__name__], st, a),
     "xiang": lambda st, a: xiang_mod().cmd_xiang(sys.modules[__name__], st, a),
     **{k: (lambda k: lambda st, a: auto_mod().CMDS[k](sys.modules[__name__], st, a))(k) for k in AUTO_WORDS}}[a.cmd](st, a)

if __name__ == "__main__":
    main()
