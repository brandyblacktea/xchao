#!/usr/bin/env python3
"""H1 检查（不调模型）：每日三槽 cadence=slots（早/12:00/19:00）/ 一次推一月 / 叫醒上限 / 期限按 tick / 预设 tri·daily；
另：默认（daily）下旧命令与 A9（7f80087）逐字节同（比 rc/stdout/stderr/world/log/ticks/inbox，只去时刻戳）。
底本：XCHAO_TEST_BASE（缺省 2026-10-23 线上 R1 冻结拷贝）。用法：h1_checks.py"""
import os, sys, json, re, shutil, subprocess, tempfile, glob
os.environ.setdefault("XCHAO_TEST_BASE", "/workspace/xchao-sim-testbase/20261023-live-R1")
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from z_common import *
NOPI = {"XCHAO_PI": "/bin/false"}
_mk = mk
def mk(prefix="z-", abm=True):
    """底本 R1 有 18:27 圣谕（zh on）条目，按 edict_by_prefixes 会顶掉首槽（见 e1_checks）；本检查测的是三槽/逐字节，故把底本该条出处改作董事会决议，两边同改。"""
    d = _mk(prefix, abm); f = os.path.join(d, "log.md")
    open(f, "w", encoding="utf-8").write(open(f, encoding="utf-8").read().replace("（据：圣谕", "（据：董事会决议"))
    return d
OLD = "/tmp/h_old"  # git show 7f80087:<file>
if not os.path.exists(os.path.join(OLD, "auto.py")):
    os.makedirs(OLD, exist_ok=True)
    for f in CODE: open(os.path.join(OLD, f), "w").write(subprocess.run(["git", "-C", DEV, "show", "7f80087:" + f], capture_output=True, text=True).stdout)
def T(d, *a, now=None):
    return cli(d, *a, env=dict(NOPI, **({"XCHAO_NOW": now} if now else {})))
def setw(d, f):
    w = W(d); f(w); json.dump(w, open(os.path.join(d, "world.json"), "w", encoding="utf-8"), ensure_ascii=False)
TS = re.compile(r"\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d")
def norm(s): return TS.sub("T", s)
NEWK = {"cadence": "day", "tick_slots": ["早", "12:00", "19:00"], "edict_by_prefixes": ["圣谕", "圣裁", "旨"], "wake_per_tick": 0, "wake_person_per_day": 1, "deadline_mode": "xun"}
def dropnew(txt):
    """有意差异只一类：auto on 时把新增参数（取初值）补进 cfg。去掉取初值的新增键再比，其余逐字节。"""
    w = json.loads(txt)
    for a in (w.get("auto"), w.get("auto_saved")):
        if a:
            for k, v in NEWK.items():
                if a["cfg"].get(k, v) == v: a["cfg"].pop(k, None)
    return json.dumps(w, ensure_ascii=False, sort_keys=True)
def tree(d):
    out = {}
    for p in sorted(glob.glob(os.path.join(d, "**"), recursive=True)):
        r = os.path.relpath(p, d)
        if os.path.isdir(p) or r.endswith(".py") or "__pycache__" in r or r.startswith("backups/") or r.endswith(".lock") or r.endswith(".npz"): continue
        out[r] = norm(open(p, encoding="utf-8", errors="replace").read())
        if r == "world.json": out[r] = dropnew(out[r])
    out["_backups"] = sorted(x.rsplit("-", 1)[-1] for x in os.listdir(os.path.join(d, "backups"))) if os.path.isdir(os.path.join(d, "backups")) else []
    return out

# ---------- 一、默认 daily：与 A9 逐字节同 ----------
SEQ = [["auto", "on", "--by", "测"], ["tick", "--slot", "2026-11-01"], ["inbox", "--who", "顾惜珠", "--new"], ["dispatch", "--slot", "早"],
       ["tick", "--slot", "2026-11-01"], ["tick", "--slot", "2026-11-03"],
       ["act", "--type", "查案", "--target", "E01", "--actor", "温若兰"], ["tick", "--slot", "2026-11-04"],
       ["zou", "--who", "沈清漪", "--text", "臣沈清漪谨奏：宣府烽堠请续拨", "--kind", "烽堠"], ["zou", "--who", "秦惊鸿", "--text", "臣秦惊鸿谨奏：烽堠事", "--kind", "烽堠"],
       ["tick", "--slot", "2026-11-05"], ["dispatch", "--slot", "12:00"], ["inbox", "--who", "沈清漪", "--new"],
       ["hui", "open", "E01", "--who", "温若兰", "--co", "沈清漪"], ["duty", "--who", "顾惜珠", "--type", "赈灾", "--target", "北直隶", "--amount", "5"],
       ["auto", "set", "wake_per_day", "5", "--by", "测"], ["tick", "--slot", "2026-11-06"], ["tick", "--slot", "2026-11-07"], ["tick", "--slot", "2026-11-08"],
       ["tick", "--slot", "2026-11-09"], ["auto", "set", "every_days", "2", "--by", "测"], ["tick", "--slot", "2026-11-10"], ["tick", "--slot", "2026-11-11"],
       ["tick", "--slot", "bad"], ["auto", "set", "time", "20:00", "--by", "测"], ["auto", "off", "--by", "测"], ["auto", "on", "--by", "测"], ["tick", "--slot", "2026-11-12"],
       ["status"], ["undo"], ["status"]]
def ident():
    res = []
    for setup in ("live",):
        dA = mk("h1o-"); dB = mk("h1n-")
        for f in CODE:
            if os.path.exists(os.path.join(OLD, f)): shutil.copy2(os.path.join(OLD, f), dA)  # qi.py 旧版本无
        if setup == "live":  # 线上底本已开 auto：先关再开即旧设复原（auto on 不重置）
            pass
        bad = []
        for i, c in enumerate(SEQ):
            if setup == "live" and c[:2] == ["auto", "on"] and i == 0: continue
            ra, rb = T(dA, *c), T(dB, *c)
            if (ra[0], norm(ra[1]), norm(ra[2])) != (rb[0], norm(rb[1]), norm(rb[2])): bad.append("步%d %s 输出不同：%r ≠ %r" % (i, c, (ra[0], ra[1][-200:], ra[2][-200:]), (rb[0], rb[1][-200:], rb[2][-200:])))
            ta, tb = tree(dA), tree(dB)
            if ta != tb: bad.append("步%d %s 存档不同：%s" % (i, c, [k for k in set(ta) | set(tb) if ta.get(k) != tb.get(k)]))
            if bad: break
        res.append((setup, bad))
    return res
for setup, bad in ident():
    chk(not bad, "默认 daily（线上 R1 已开 auto 底本）：%d 条旧命令与 A9 逐字节同（只去时刻戳；auto on 补入取初值的新参数键不计）%s" % (len(SEQ) - 1, bad[:2]))

# ---------- 二、预设 ----------
d = mk("h1p-"); c0 = W(d)["auto"]["cfg"]
rc, o, e = T(d, "auto", "preset", "tri", "--by", "圣裁 测")
w = W(d); C = w["auto"]["cfg"]
chk(rc == 0 and C["cadence"] == "slots" and C["tick_slots"] == ["早", "12:00", "19:00"] and C["xun_per_tick"] == 3 and C["wake_per_tick"] == 2 and C["wake_per_day"] == 6
    and C["wake_person_per_day"] == 2 and C["deadline_mode"] == "ticks" and C["dispatch_slots"] == [], "auto preset tri：参数到位 %s" % o[-200:])
chk(sum(1 for x in w["auto"]["cfg_log"] if x.get("preset") == "tri" and x["by"] == "圣裁 测") >= 7 and "自动推进预设 tri" in open(os.path.join(d, "log.md"), encoding="utf-8").read(), "preset 逐项记入 cfg_log（带 --by）并记日志")
chk(T(d, "auto", "preset", "tri")[0] != 0 and T(d, "auto", "preset", "hourly", "--by", "x")[0] != 0 and T(d, "auto", "preset", "tri", "早,9点", "--by", "x")[0] != 0
    and T(d, "auto", "preset", "daily", "早", "--by", "x")[0] != 0, "preset 无 --by / 无此预设 / 槽名不合 / daily 带槽 → 拒")
rc, o, e = T(d, "auto", "preset", "tri", "早,12:00,19:00,22:00", "--by", "测"); chk(rc == 0 and W(d)["auto"]["cfg"]["tick_slots"] == ["早", "12:00", "19:00", "22:00"], "preset tri 可另带槽表")
for k, bad_v in (("cadence", "hour"), ("deadline_mode", "days"), ("tick_slots", "noon"), ("tick_slots", "")): chk(T(d, "auto", "set", k, bad_v, "--by", "x")[0] != 0, "auto set %s %r → 拒" % (k, bad_v))
rc, o, e = T(d, "auto", "preset", "daily", "--by", "测"); C = W(d)["auto"]["cfg"]
chk(rc == 0 and all(C[k] == c0.get(k, CFG0) for k, CFG0 in [("cadence", "day"), ("xun_per_tick", 1), ("wake_per_day", 3), ("dispatch_slots", ["早", "12:00"])])
    and C["wake_per_tick"] == 0 and C["deadline_mode"] == "xun" and C["wake_person_per_day"] == 1 and C["tick_slots"] == ["早", "12:00", "19:00"], "auto preset daily：复原日推（与 A9 初值同）")
rc, o, e = T(d, "auto", "preset", "daily", "--by", "测"); chk(rc == 0 and "无改动" in o, "再 preset daily：无改动")

# ---------- 三、三槽 ----------
d = mk("h1h-"); T(d, "auto", "preset", "tri", "--by", "测"); t0 = W(d)["turn"]; h0 = H(d)
chk(T(d, "tick", "--slot", "2026-11-01")[0] != 0 and T(d, "tick", "--slot", "08:00")[0] != 0 and H(d) == h0, "cadence=slots：日期槽 / 表外时刻 → 拒、不写档")
rc, o, e = T(d, "tick", now="2026-11-01T07:30:00"); w = W(d)
chk(rc == 0 and w["turn"] == t0 + 3 and o.strip().splitlines()[-1].startswith("唤醒谁:"), "早间（无 --slot，07:30 取「早」）：推 3 旬=一月，R%d→R%d" % (t0, w["turn"]))
L = o.strip().splitlines(); chk(len(L) <= 9 and sum(1 for x in L if x.startswith("唤醒谁")) == 1, "合一份月报 ≤8 行 + 一行唤醒谁（%d 行）" % len(L))
lg = open(os.path.join(d, "log.md"), encoding="utf-8").read(); chk(lg.count("（槽 2026-11-01@早）") == 3, "日志逐旬三条（各旬依次结算）")
h1 = H(d); rc, o, e = T(d, "tick", "--slot", "早", now="2026-11-01T07:45:00"); chk(rc == 0 and "已办过" in o and H(d) == h1, "同槽重跑：不重推")
rc, o, e = T(d, "tick", "--slot", "19:00", now="2026-11-01T19:00:00"); w = W(d)
tl = [json.loads(l) for l in open(os.path.join(d, "ticks.jsonl"), encoding="utf-8")]
chk(w["turn"] == t0 + 6 and [x["slot"] for x in tl if x["r"] == "缺"] == ["2026-11-01@12:00"], "漏 12:00：只记「缺」，19:00 只推一次")
rc, o, e = T(d, "tick", now="2026-11-02T12:01:00"); w = W(d); tl = [json.loads(l) for l in open(os.path.join(d, "ticks.jsonl"), encoding="utf-8")]
chk(w["turn"] == t0 + 9 and [x["slot"] for x in tl if x["r"] == "缺"][-1] == "2026-11-02@早", "隔夜漏「早」：记缺；12:01（无 --slot）取 12:00 槽推一次")
rc, o, e = T(d, "act", "--type", "查案", "--target", "E02", "--actor", "温若兰", now="2026-11-02T15:30:00"); tA = W(d)["turn"]
rc, o, e = T(d, "tick", "--slot", "19:00", now="2026-11-02T19:00:00"); chk(rc == 0 and "本槽已奉旨推进" in o and W(d)["turn"] == tA, "上槽（12:00）后有旨 → 19:00 不空推")
rc, o, e = T(d, "tick", "--slot", "2026-11-03@早", now="2026-11-03T07:30:00"); chk(W(d)["turn"] == tA + 3, "次槽（无新旨）照推")
rc, o, e = T(d, "act", "--type", "查案", "--target", "E02", "--actor", "温若兰", now="2026-11-03T07:20:00")
rc, o, e = T(d, "tick", "--slot", "2026-11-03@12:00", now="2026-11-03T12:00:00"); chk("本槽已奉旨推进" not in o, "旨在上次 tick 之前 → 不算本槽窗口，照推")
rc, o, e = T(d, "auto", "preset", "daily", "--by", "测"); tB = W(d)["turn"]; rc, o, e = T(d, "tick", "--slot", "2026-11-04")
chk(rc == 0 and W(d)["turn"] == tB + 1, "回 daily：日期槽照常（三槽记录不扰「缺」计算）")
chk(not os.path.exists(os.path.join(d, "pi_usage.jsonl")), "全程未调模型")

# ---------- 四、叫醒上限 ----------
d = mk("h1w-"); T(d, "auto", "preset", "tri", "--by", "测")
names = [r["name"] for r in W(d)["roster"] if r["name"] != "魏芷凝"][:12]
def add_defer(w):
    w["auto"]["defer"] += [{"to": n, "lvl": 1, "id": "X%d" % i, "kind": "测"} for i, n in enumerate(names)]
mx = 0; per = {}
for day in ("2026-11-01", "2026-11-02"):
    for sl in ("早", "12:00", "19:00"):
        setw(d, add_defer)
        rc, o, e = T(d, "tick", "--slot", "%s@%s" % (day, sl), now="%sT%s:00" % (day, "07:30" if sl == "早" else sl))
        wk = [x for x in o.strip().splitlines()[-1].replace("唤醒谁:", "").strip().split("、") if x and x != "无"]
        mx = max(mx, len(wk))
        for x in wk: per[(day, x)] = per.get((day, x), 0) + 1
    tot = sum(v for (dd, _), v in per.items() if dd == day)
    chk(mx <= 2 and tot == 6 and max(v for (dd, _), v in per.items() if dd == day) <= 2, "%s 三槽：每 tick ≤2（最多 %d）、每日 6 人次（共 %d）、同人 ≤2" % (day, mx, tot))

# ---------- 五、期限按 tick ----------
def deadline_case(mode):
    d = mk("h1d-"); T(d, "auto", "preset", "tri", "--by", "测")
    if mode == "xun": T(d, "auto", "set", "deadline_mode", "xun", "--by", "测")
    def f(w):
        w["active"] = [e for e in w["active"] if e["k"] not in ("case", "decide")]
        w["active"].append({"id": "E91", "t": "测案", "who": "温若兰", "k": "case", "due": 2, "p": 0, "r": 0})
        w["active"].append({"id": "E92", "t": "测工", "who": "秦惊鸿", "k": "project", "due": 9, "p": 0, "r": 5})
        w["flags"]["zai"] = {"浙江": 3}; w["flags"]["raid"] = 2
    setw(d, f); o = T(d, "tick", "--slot", "2026-11-01@早")[1]; w = W(d); ev = {e["id"]: e for e in w["active"]}
    return d, ev, w["flags"], o
d, ev, fl, o = deadline_case("ticks"); reraid = "扰边" in o.split("事：")[1].split("\n")[0]  # 本 tick 新起扰边则旗标重置为 2
chk(ev["E91"]["due"] == 1 and fl.get("zai", {}).get("浙江") == 2 and fl.get("raid") == (2 if reraid else 1) and ev["E92"]["due"] == 6 and ev["E92"]["p"] == 15,
    "deadline_mode=ticks：一 tick 三旬后 案余2→1、灾待赈3→2、扰边2→1；工程照旬（9→6，进度+15）")
T(d, "tick", "--slot", "2026-11-01@12:00"); T(d, "tick", "--slot", "2026-11-01@19:00"); w = W(d); ev = {e["id"]: e for e in w["active"]}
chk(ev["E91"]["due"] == -1 and w["flags"].get("zai", {}).get("浙江") is None, "再两 tick：案逾期一格（-1）、灾未赈（按 tick 到期）")
d, ev, fl, o = deadline_case("xun")
chk(ev["E91"]["due"] == -1 and not fl.get("zai", {}).get("浙江"), "deadline_mode=xun：一 tick 三旬即走三格（案逾期、灾到期）")
d = mk("h1z-"); T(d, "auto", "preset", "tri", "--by", "测")
T(d, "zou", "--who", "沈清漪", "--text", "臣谨奏：测留中"); w = W(d); z = [e for e in w["active"] if e.get("src") == "zou"][-1]
T(d, "piao", z["id"], "--who", "沈清漪", "--text", "拟准"); T(d, "pihong", z["id"], "--who", "魏芷凝", "--text", "留中")
T(d, "tick", "--slot", "2026-11-01@早"); st1 = next(e for e in W(d)["active"] if e["id"] == z["id"])["stage"]
T(d, "tick", "--slot", "2026-11-01@12:00"); st2 = next(e for e in W(d)["active"] if e["id"] == z["id"])
chk(st1 == "留中" and st2["stage"] == "待圣裁" and st2["due"] == 6, "留中按 tick：1 tick 后仍留中、2 tick 后呈御前（余 6 tick）：%s→%s" % (st1, st2["stage"]))
d = mk("h1x-"); T(d, "auto", "preset", "tri", "--by", "测"); rc, o, e = T(d, "dispatch", "--slot", "早"); chk(rc == 0 and o.strip().splitlines()[-1].startswith("唤醒谁"), "dispatch 命令照旧可用")
print("H1：" + ("通过" if OK[0] else "失败"))
