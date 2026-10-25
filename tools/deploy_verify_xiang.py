#!/usr/bin/env python3
"""X1 募乡兵上线前核对：线上存档+线上现码 vs 线上存档+dev 新码（多 xiangbing.py），同串旧命令逐字节比；唯一容许之差＝非法类别报错多列「募乡兵」。下为赏赐版原说明——S1/S2 赏赐上线前核对：线上存档+线上现码 vs 线上存档+dev 新码（多 shangci.py），同串旧命令逐字节比；唯一容许之差＝非法类别报错多列「赏赐」（S1 有意差异，归一后比）。下为 T 版原说明——T（三推+期约）上线前核对：线上存档+线上现码(A9) vs 线上存档+hourly 新码，同串旧命令（含 tick/dispatch）逐字节比；新侧多 qi.py。原 S 说明：A 补丁上线前核对（线上存档已开 auto：比对时去掉 auto 内的时刻戳 at，其余逐字节）。原 A 段说明：（假定 Z 已上线：旧侧代码=线上现码；线上尚无 zonghui.py 时用第三参数 ref/z）（只在临时拷贝上跑；名册/总会皆不开）：线上存档 + 旧代码 (A) vs 线上存档 + 新代码 (B)，同串旧命令逐字节比对。
三组：abm on（现状）｜abm off｜abm off + open off（两侧同开关）；新侧多 zonghui.py，名册/总会都不开，须全同。
用法：deploy_verify.py LIVE_DIR DEV_DIR → 全同退出 0，否则 1。"""
import sys, os, json, shutil, subprocess, tempfile, hashlib, glob
LIVE, DEV = sys.argv[1], sys.argv[2]; BASE = sys.argv[3] if len(sys.argv) > 3 else None
NEW = ("sim.py", "play.py", "openedict.py", "opennorm.py", "socsim.py", "zonghui.py", "auto.py", "qi.py", "shangci.py", "xiangbing.py")
SEQ = [["status"], ["month"], ["--help"], ["act", "--help"],
       ["act", "--type", "拨款", "--target", "E04", "--amount", "30", "--actor", "秦惊鸿", "--note", "拨银三十万两修宣府烽堠"],
       ["status"], ["act", "--type", "查案", "--target", "E01", "--actor", "温若兰", "--text"],
       ["act", "--type", "赈灾", "--target", "北直隶", "--amount", "10", "--grain", "10", "--actor", "顾惜珠", "--text"],
       ["act", "--type", "拨款", "--target", "匠人学堂", "--amount", "20", "--src", "内帑", "--need", "20", "--actor", "苏婉诗"],
       ["undo"], ["status"], ["act", "--type", "任免", "--target", "林婉清", "--mode", "任", "--post", "东阁大学士", "--actor", "沈清漪"],
       ["act", "--type", "出兵", "--target", "北虏", "--troops", "3", "--amount", "6", "--actor", "秦惊鸿"],
       ["act", "--type", "营建", "--target", "x", "--actor", "顾惜珠"], ["act", "--type", "出兵", "--target", "倭寇", "--troops", "1", "--amount", "2", "--actor", "秦惊鸿"], ["act", "--type", "赏赐", "--target", "浙江将士", "--amount", "0.5", "--note", "赏浙江将士"], ["shang", "show"], ["status"], ["undo"], ["undo"], ["month"], ["status"], ["undo"], ["undo"], ["status"], ["act", "--type", "拨款", "--target", "小渠", "--amount", "2", "--src", "总会", "--need", "2", "--actor", "顾惜珠"], ["status"], ["undo"],
       ["open", "--plan", "{\"title\":\"求仙\",\"actor\":\"柳如烟\",\"ops\":[{\"op\":\"story\",\"text\":\"祭天\"}]}", "--note", "祭天求雨"], ["status"], ["undo"],
       ["dispatch", "--slot", "早"], ["tick", "--slot", "2026-10-25"], ["status"], ["month"], ["tick", "--slot", "2026-10-25"], ["inbox", "--who", "魏芷凝"]]
def mk(code_from):
    d = tempfile.mkdtemp(prefix="dv-"); shutil.rmtree(d); shutil.copytree(LIVE, d, ignore=shutil.ignore_patterns("__pycache__"))
    for f in (NEW[:-2] if BASE and not code_from else ()): shutil.copy2(os.path.join(BASE, f), d)
    if code_from:
        for f in NEW: shutil.copy2(os.path.join(code_from, f), d)
    return d
def run(d, a):
    p = subprocess.run([sys.executable, "sim.py"] + a, cwd=d, capture_output=True, text=True, timeout=120)
    return p.returncode, p.stdout.replace("/赏赐/募乡兵\"}", "/赏赐\"}"), p.stderr  # X1 有意差异：非法类别报错多列募乡兵
def noat(x):
    if isinstance(x, dict): return {k: noat(v) for k, v in x.items() if k != "at"}
    if isinstance(x, list): return [noat(v) for v in x]
    return x
def snap(d):
    w = json.load(open(os.path.join(d, "world.json"), encoding="utf-8")); w.pop("open_off", None)
    if "auto" in w: w["auto"] = noat(w["auto"])
    bk = []
    for f in glob.glob(os.path.join(d, "backups", "*")):
        if os.path.basename(f) in SKIP.get(d, ()): continue
        b = open(f, "rb").read()
        try:
            j = json.loads(b); j.pop("open_off", None)
            if "auto" in j: j["auto"] = noat(j["auto"])
            b = json.dumps(j, sort_keys=True).encode()
        except ValueError: pass
        bk.append(hashlib.sha256(b).hexdigest())
    bk.sort()
    npz = hashlib.sha256(open(os.path.join(d, "abm_state.npz"), "rb").read()).hexdigest() if os.path.exists(os.path.join(d, "abm_state.npz")) else None
    files = sorted(f for f in os.listdir(d) if f not in ("__pycache__", "openedict.py", "opennorm.py", "zonghui.py", "auto.py", "qi.py", "shangci.py", "xiangbing.py", "pi_usage.jsonl", "open_cache.json"))
    return json.dumps(w, sort_keys=True, ensure_ascii=False), bk, npz, files
SKIP = {}  # 新侧 open off 自身留下的备份（旧侧无此命令），不计
import re
def strip(s): return re.sub(r"余备份\d+份", "余备份#份", "".join(l for l in s.splitlines(True) if "开放旨意：关" not in l and "开放旨意已关" not in l))  # open off 自身多一份备份，余备份数差 1 属预期
bad = 0
for name, pre_a, pre_b in (("abm on（现状）", [], []), ("abm off", [["abm", "off"]], [["abm", "off"]]),
                          ("abm off + open off", [["abm", "off"], ["open", "off"]], [["abm", "off"], ["open", "off"]])):
    A, B = mk(None), mk(DEV)
    for c in pre_a: run(A, c)
    b0 = set(os.listdir(os.path.join(B, "backups"))) if os.path.isdir(os.path.join(B, "backups")) else set()
    for c in pre_b:
        run(B, c); b0 = set(os.listdir(os.path.join(B, "backups")))
    la = open(os.path.join(A, "log.md"), encoding="utf-8").read(); lb = open(os.path.join(B, "log.md"), encoding="utf-8").read()
    n = 0
    for c in SEQ:
        ra, rb = run(A, c), run(B, c); n += 1
        same = ra == rb
        same &= snap(A) == snap(B)
        if not same: bad += 1; print("  ✗ %s %s\n    A=%r\n    B=%r" % (name, " ".join(c), ra[:2], rb[:2])); break
    # 日志：新侧只容开关一行之差
    LA = open(os.path.join(A, "log.md"), encoding="utf-8").read().splitlines(); LB = open(os.path.join(B, "log.md"), encoding="utf-8").read().splitlines()
    LB2 = LB
    if LA != LB2: bad += 1; print("  ✗ %s log.md 不同（%d vs %d 行）" % (name, len(LA), len(LB)))
    print(("✓ " if not bad else "✗ ") + "%s：%d 条旧命令 stdout/stderr/退出码/world/backups/npz/目录 逐字节同" % (name, n))
    shutil.rmtree(A); shutil.rmtree(B)
print("募乡兵 部署核对：（非法类别多列募乡兵 已归一）" + ("全部相同" if not bad else "有差异 %d" % bad)); sys.exit(1 if bad else 0)
