#!/usr/bin/env python3
"""对拍：线上当前版（ref/o5/，冻结自 /workspace/xchao-sim，开放旨意 O5）vs 开发版（Z0–Z5），存档无 roster/zh。
命令：regress.gen_cmds 的五类/事件/undo/month/status/init + abm on/off、policy、balance on/off、open（含廷议/准行/罢议/开关/--src 总会）、play（确定性假 pi）。
逐条比 rc/stdout/stderr/world/log/backups/目录。已知有意差异（皇上 10/22 定）只两类，单列不计：
  (a) 开廷议那条命令 stdout 的「待圣裁」把新廷议列在首位；(b′) 原旨含世外字眼的开放旨意改为挂票拟（本对拍不下这类旨，另由 z_checks 测）。
用法：regress_o5.py --mode legacy|bal --seed N [--turns 120]"""
import argparse, json, os, shutil, subprocess, sys, random
DEV = os.path.dirname(os.path.dirname(os.path.abspath(__file__))); sys.path.insert(0, os.path.join(DEV, "tools"))
import regress as RG
BOX = os.path.join(DEV, "_regress_o5"); assert "/xchao-sim-dev/" in BOX
CODE = ("sim.py", "socsim.py", "play.py", "openedict.py", "opennorm.py")
import o1_checks_data as X
import hashlib, zipfile, glob
def _h(path):
    """npz 是 zip，内含写入时刻（逐秒），两侧写入时刻不同即字节不同：比各数组内容（zip 内文件逐个），其余文件比字节。"""
    if path.endswith(".npz"):
        with zipfile.ZipFile(path) as z: return hashlib.sha256(b"".join(n.encode() + z.read(n) for n in sorted(z.namelist()))).hexdigest()
    return hashlib.sha256(open(path, "rb").read()).hexdigest()
def snapshot(d):
    wd = os.path.join(d, "w")
    files = sorted(os.path.relpath(p, wd) for p in glob.glob(os.path.join(wd, "**"), recursive=True) if os.path.isfile(p))
    files_norm = [f if not f.startswith("backups/") else "backups/*" + f.rsplit("-", 1)[-1] for f in files]
    rd = lambda p: open(os.path.join(wd, p), "rb").read() if os.path.exists(os.path.join(wd, p)) else None
    bk = [(n.rsplit("-", 1)[-1], _h(os.path.join(wd, "backups", n))) for n in sorted(os.listdir(os.path.join(wd, "backups")))] if os.path.isdir(os.path.join(wd, "backups")) else []
    npz = _h(os.path.join(wd, "abm_state.npz")) if os.path.exists(os.path.join(wd, "abm_state.npz")) else None
    return {"files": files_norm, "world": rd("world.json"), "log": rd("log.md"), "backups": bk, "npz": npz}
def extra_cmds(seed):
    R = random.Random(seed * 7 + 1); P = lambda n: json.dumps(X.EX[n], ensure_ascii=False)
    C = [["abm", "on", "--n", "1500"], ["status"], ["policy", "--set", "加派:北直隶=0.1"], ["policy"], ["month"],
         ["act", "--type", "拨款", "--target", "E04", "--amount", "10", "--src", "总会", "--actor", "顾惜珠"],
         ["act", "--type", "赈灾", "--target", "北直隶", "--amount", "10", "--src", "总会", "--actor", "顾惜珠", "--text"],
         ["open", "--plan", P("开海"), "--note", "开海禁，许浙闽通商"], ["status"],
         ["open", "--plan", P("选秀"), "--note", "选淑女"], ["undo"],
         ["open", "--plan", json.dumps(dict(X.EX["选秀"], ops=[{"op": "spend", "src": "总会", "amt": None}] + X.EX["选秀"]["ops"][:1]), ensure_ascii=False), "--note", "从总会出钱选淑女"],
         ["open", "--plan", P("迁都"), "--note", "迁都南京"], ["status"], ["open", "--confirm", "E99"],
         ["play", "国势如何"], ["play", "拨银三十万两修宣府烽堠"], ["play", "开海禁，许浙闽通商"], ["play", "迁都南京"], ["play", "准迁都南京"],
         ["play", "北直隶每两加派一钱"], ["play", "着林知夏接任户部"], ["play", "从总会出银二十万两办匠人学堂"], ["play", "内帑注资总会五十万两"], ["play", "收回成命"],
         ["open", "off"], ["open", "--plan", P("修宫殿"), "--note", "重修三大殿"], ["status"], ["open", "on"], ["open", "on"],
         ["balance", "off"], ["status"], ["balance", "on"], ["abm", "off"], ["status"], ["month"], ["undo"], ["undo"], ["status"]]
    for _ in range(12): C.insert(R.randint(0, len(C)), R.choice([["status"], ["month"], ["undo"], ["act", "--type", "查案", "--target", "E01", "--actor", "温若兰"]]))
    return C
def main():
    ap = argparse.ArgumentParser(); ap.add_argument("--mode", choices=["legacy", "bal"], default="legacy"); ap.add_argument("--seed", type=int, default=1)
    ap.add_argument("--turns", type=int, default=120); ap.add_argument("--keep", action="store_true"); a = ap.parse_args()
    shutil.rmtree(BOX, ignore_errors=True)
    for side, src in (("old", os.path.join(DEV, "ref", "o5")), ("new", DEV)):
        d = os.path.join(BOX, side); os.makedirs(os.path.join(d, "w"))
        for f in CODE: shutil.copy2(os.path.join(src, f), d)
        if side == "new": shutil.copy2(os.path.join(DEV, "zonghui.py"), d)
        if a.mode == "legacy":
            for f in ("world.json", "log.md"): shutil.copy2(os.path.join(DEV, "ref", "live_" + f), os.path.join(d, "w", f))
        else: subprocess.run([sys.executable, "sim.py", "--world", os.path.join(d, "w", "world.json"), "init"], cwd=d, capture_output=True, check=True)
    base = RG.gen_cmds(a.turns, a.seed); ex = extra_cmds(a.seed); cut = len(base) // 3
    cmds = base[:cut] + ex + base[cut:]
    env = dict(os.environ, PYTHONHASHSEED="0", XCHAO_PI=os.path.join(DEV, "tools", "fake_pi_canned.py"))
    nfail = nint = 0; files_ign = ("pi_usage.jsonl",)
    for i, c in enumerate(cmds):
        outs = {}
        for side in ("old", "new"):
            d = os.path.join(BOX, side); cc = c + ["--legacy"] if (a.mode == "legacy" and c[:1] == ["init"]) else c
            p = subprocess.run([sys.executable, "sim.py", "--world", os.path.join(d, "w", "world.json")] + cc, cwd=d, capture_output=True, env=env, timeout=300)
            for f in files_ign:
                if os.path.exists(os.path.join(d, "w", f)): os.remove(os.path.join(d, "w", f))
            for f in files_ign:
                if os.path.exists(os.path.join(d, f)): os.remove(os.path.join(d, f))
            outs[side] = (p.returncode, p.stdout, p.stderr, snapshot(d))
        o, n = outs["old"], outs["new"]
        bad = [k for k, x, y in (("rc", o[0], n[0]), ("stdout", o[1], n[1]), ("stderr", o[2], n[2]), ("files", o[3]["files"], n[3]["files"]),
                                 ("world", o[3]["world"], n[3]["world"]), ("log", o[3]["log"], n[3]["log"]), ("backups", o[3]["backups"], n[3]["backups"]), ("npz", o[3]["npz"], n[3]["npz"])) if x != y]
        if bad == ["stdout"] and c[:1] == ["open"] and "--plan" in c:
            try:
                jo, jn = json.loads(o[1]), json.loads(n[1])
                if jo.get("开放", {}).get("方式") == "廷议" and {k: v for k, v in jo.items() if k != "待圣裁"} == {k: v for k, v in jn.items() if k != "待圣裁"}:
                    nint += 1; print("有意差异(a) #%d 廷议列入待圣裁之首：%s → %s" % (i, jo["待圣裁"], jn["待圣裁"])); continue
            except ValueError: pass
        if bad:
            nfail += 1; print("DIFF #%d %s : %s" % (i, " ".join(c)[:120], bad))
            print(" old:", (o[1] + o[2])[-300:].decode(errors="replace")); print(" new:", (n[1] + n[2])[-300:].decode(errors="replace"))
            if nfail > 5: break
    w = outs["old"][3]["world"] or b""
    print("mode=%s seed=%d commands=%d final_turn=%s intended=%d -> %s" % (a.mode, a.seed, len(cmds), json.loads(w)["turn"] if w else None, nint,
                                                                         "IDENTICAL" if nfail == 0 else "FAIL(%d)" % nfail))
    if not a.keep: shutil.rmtree(BOX, ignore_errors=True)
    sys.exit(1 if nfail else 0)
if __name__ == "__main__": main()
