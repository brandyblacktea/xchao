#!/usr/bin/env python3
"""回归对拍：旧 sim.py（ref/sim_ref.py，冻结自线上）vs 新 sim.py（开发版），ABM 关闭。
在两份完全相同的沙盒里跑同一串命令，逐条比对 stdout / stderr / 退出码，
每步后比对 world.json、log.md、backups/ 内容（按先后次序，文件名含时间戳故只比内容和回合后缀）
以及目录清单（ABM 关闭时不得多出任何文件，如 abm_state.npz）。
用法：python3 tools/regress.py [--turns 120] [--seed 1] [--keep] [--mode legacy|bal]
  legacy（默认）：旧 sim_ref.py vs 新 sim.py，旧存档起跑，新侧 init 一律加 --legacy（旧规则新局），须逐字节同；
  bal：P4 冻结基线（含北虏上限、新局默认平衡，20261021 重生成） ref/sim_p4c.py(+socsim) vs 新 sim.py，新局默认平衡规则，须逐字节同（防平衡规则回归）。
只在 /workspace/xchao-sim-dev/_regress/ 下写文件。

目录名检查：默认仍要求仓库根目录名含 `xchao-sim-dev`（或 `xchao-sim-dev-a`），这是
防止有人在正式目录里误跑、把 `_regress/` 写进线上树的老保险。CI 用「检出到
xchao-sim-dev」满足它，故常态下不必改。确需在别的路径跑（如金标生成器要在
`_golden/` 沙盒里复用本模块的 gen_cmds）时，设 `XCHAO_ALLOW_ANY_DIR=1` 放行。
"""
import argparse, glob, hashlib, os, random, shutil, subprocess, sys
DEV = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
BOX = os.path.join(DEV, "_regress")
if not os.environ.get("XCHAO_ALLOW_ANY_DIR"):
    assert "/xchao-sim-dev/" in BOX + "/" or "/xchao-sim-dev-a/" in BOX + "/"

ACTORS = ["顾惜珠", "秦惊鸿", "温若兰", "沈清漪", "魏芷凝", "苏婉诗", "林婉清", "萧寒烟", "秦惊鸿/陆璇玑", "无名氏"]
PROVS = ["北直隶", "浙江", "宣大", "其余诸省"]

def gen_cmds(n, seed):
    R = random.Random(seed)
    C = [["--help"], ["act", "--help"], ["status"], ["month"], ["undo"],  # undo 无备份 → 非零退出
         ["init"],  # 已存在 → 拒绝
         ["act", "--type", "营建", "--target", "x", "--actor", "顾惜珠"],  # 非五类
         ["act", "--type", "拨款", "--target", "E04", "--amount", "30"],  # 缺 actor
         ["act", "--type", "拨款", "--target", "E99", "--amount", "5", "--actor", "顾惜珠"],
         ["act", "--type", "拨款", "--target", "E01", "--amount", "5", "--actor", "顾惜珠"],
         ["act", "--type", "查案", "--target", "E04", "--actor", "温若兰"],
         ["act", "--type", "出兵", "--target", "北虏", "--troops", "99", "--actor", "秦惊鸿"],
         ["act", "--type", "赈灾", "--target", "江南", "--amount", "5", "--actor", "顾惜珠"],
         ["act", "--type", "拨款", "--target", "新渠", "--amount", "abc", "--actor", "顾惜珠"],
         ["act", "--type", "拨款", "--target", "新渠", "--amount", "5", "--on-done", "foo=1", "--actor", "顾惜珠"],
         ["act", "--type", "查案", "--target", "某案", "--faction", "东厂", "--actor", "温若兰"],
         ["act", "--type", "任免", "--target", "x", "--mode", "罢", "--actor", "沈清漪"],
         ["act", "--type", "拨款", "--target", "E04", "--amount", "30万", "--actor", "秦惊鸿", "--text"],
         ["act", "--type", "查案", "--target", "E01", "--actor", "温若兰", "--note", "速查"],
         ["status"], ["event"], ["event", "--seed", "7"], ["month"], ["undo"], ["status"]]
    for i in range(n):
        t = R.choice(["拨款", "拨款", "任免", "赈灾", "出兵", "查案", "查案", "event", "undo", "status", "month", "bad"])
        a = R.choice(ACTORS); txt = ["--text"] if R.random() < 0.3 else []
        sd = ["--seed", str(R.randint(1, 99))] if R.random() < 0.1 else []
        if t == "拨款":
            tg = R.choice(["E04", "E05", "E06", "E%02d" % R.randint(7, 20), "匠人学堂", "宣府烽堠", "新渠%d" % R.randint(1, 3)])
            c = ["act", "--type", t, "--target", tg, "--amount", str(R.choice([0.5, 5, 15, 30, 120, "20万两"])), "--actor", a]
            if R.random() < 0.3: c += ["--src", "内帑"]
            if R.random() < 0.3: c += ["--need", str(R.choice([10, 40, 200]))]
            if R.random() < 0.3: c += ["--on-done", R.choice(["beilu=-5,min:宣大=3", "minxin=50", "tax:浙江=4，dang=-2"])]
            if R.random() < 0.2: c += ["--level", R.choice(["常", "难", "大"])]
        elif t == "任免":
            c = ["act", "--type", t, "--target", R.choice(["林婉清", "刘飞燕", "沈清漪", "魏芷凝", "张三"]), "--mode", R.choice(["任", "免"]),
                 "--post", R.choice(["东阁大学士", "掌印", "首辅"]), "--actor", a]
            if R.random() < 0.3: c += ["--faction", R.choice(["内阁", "司礼监", "言官", "后宫"])]
            if R.random() < 0.2: c = [x for x in c if x not in ("--mode",)][:6] + ["--note", "免其职", "--actor", a]
        elif t == "赈灾":
            c = ["act", "--type", t, "--target", R.choice(PROVS), "--actor", a]
            if R.random() < 0.8: c += ["--amount", str(R.choice([2, 10, 30, 80]))]
            if R.random() < 0.5: c += ["--grain", str(R.choice([5, 20, 100]))]
        elif t == "出兵":
            c = ["act", "--type", t, "--target", R.choice(["北虏", "倭寇", "北虏", "E%02d" % R.randint(7, 25), "宗藩叛乱"]), "--actor", a]
            if R.random() < 0.6: c += ["--troops", str(R.choice([1, 2, 3, 5, 6]))]
            if R.random() < 0.6: c += ["--amount", str(R.choice([2, 6, 12]))]
        elif t == "查案":
            c = ["act", "--type", t, "--target", R.choice(["E01", "E02", "E03", "E%02d" % R.randint(7, 20), "宣府冒饷案", "马价"]), "--actor", a]
            if R.random() < 0.3: c += ["--faction", R.choice(["内阁", "司礼监", "锦衣卫"])]
            if R.random() < 0.3: c += ["--amount", str(R.choice([1, 3, 10]))]
            if R.random() < 0.3: c += ["--level", R.choice(["常", "难", "大"])]
        elif t == "event": c = ["event"] + sd; sd = []
        elif t in ("undo", "status", "month"): c = [t]; sd = []; txt = []
        else:
            c = R.choice([["act", "--type", "开海", "--actor", a], ["act", "--type", "赈灾", "--actor", a],
                          ["act", "--type", "出兵", "--target", "北虏", "--troops", "0", "--actor", a], ["act"], ["bogus"]]); sd = []; txt = []
        C.append(c + (txt if c[0] == "act" else []) + (sd if c[0] == "act" else []))
        if i == n // 2: C += [["init", "--force"], ["status"], ["undo"], ["status"], ["undo"]]
    return C

SHANG_NEW, SHANG_OLD = "/查案/赏赐/募乡兵\"}".encode(), "/查案\"}".encode(); NINT = [0]  # S1/X1：只此一处有意差异（非法类别报错多列 赏赐/募乡兵），单列不计
def snapshot(d, ignore_events=False):
    wd = os.path.join(d, "w")
    files = sorted(os.path.relpath(p, wd) for p in glob.glob(os.path.join(wd, "**"), recursive=True) if os.path.isfile(p))
    if ignore_events:
        files = [f for f in files if not (f == "events" or f.startswith("events/"))]
    files_norm = [f if not f.startswith("backups/") else "backups/*" + f[-11:] for f in files]
    rd = lambda p: open(os.path.join(wd, p), "rb").read() if os.path.exists(os.path.join(wd, p)) else None
    bks = []
    if os.path.isdir(os.path.join(wd, "backups")):
        sys.path.insert(0, d)
        names = sorted(os.listdir(os.path.join(wd, "backups")))
        bks = [(n[-11:], hashlib.sha256(rd("backups/" + n)).hexdigest()) for n in names]
    return {"files": files_norm, "world": rd("world.json"), "log": rd("log.md"), "backups": bks}

def main():
    ap = argparse.ArgumentParser(); ap.add_argument("--turns", type=int, default=120); ap.add_argument("--seed", type=int, default=1)
    ap.add_argument("--keep", action="store_true"); ap.add_argument("--mode", choices=["legacy", "bal", "default"], default="legacy")
    ap.add_argument("--ignore-events", action="store_true", help="比对目录清单与文件内容排除 events/")
    a = ap.parse_args()
    shutil.rmtree(BOX, ignore_errors=True)
    ref = os.path.join(DEV, "ref", "sim_p4c.py" if a.mode == "bal" else "sim_ref.py")   # default：旧版 vs 新版默认（记录有意的行为差异）
    for side, src in (("old", ref), ("new", os.path.join(DEV, "sim.py"))):
        d = os.path.join(BOX, side); os.makedirs(os.path.join(d, "w"))
        shutil.copy2(src, os.path.join(d, "sim.py"))
        so = os.path.join(DEV, "socsim.py") if side == "new" else os.path.join(DEV, "ref", "socsim_p4c.py")
        if os.path.exists(so) and (side == "new" or a.mode == "bal"): shutil.copy2(so, os.path.join(d, "socsim.py"))
        ev_src = os.path.join(DEV, "evlog.py")
        if os.path.exists(ev_src) and side == "new": shutil.copy2(ev_src, os.path.join(d, "evlog.py"))
        if a.mode == "default": os.makedirs(os.path.join(d, "w"), exist_ok=True)
        if a.mode == "legacy":
            for f in ("world.json", "log.md"): shutil.copy2(os.path.join(DEV, "ref", "live_" + f), os.path.join(d, "w", f))
        else:
            init_env = dict(os.environ, PYTHONHASHSEED="0")
            if side == "new" and a.ignore_events:
                init_env["XCHAO_EVLOG_STRICT"] = "1"
            init_args = ["init", "--p4"] if (a.mode == "bal" and side == "new") else ["init"]
            subprocess.run([sys.executable, "sim.py", "--world", os.path.join(d, "w", "world.json")] + init_args, cwd=d, capture_output=True, check=True, env=init_env)
    cmds = gen_cmds(a.turns, a.seed)
    nfail = 0; nact = 0; nerr = 0
    import collections; tally = collections.Counter(); first = None
    for i, c in enumerate(cmds):
        outs = {}
        for side in ("old", "new"):
            d = os.path.join(BOX, side)
            if a.mode == "legacy" and side == "new" and c[:1] == ["init"]:
                cc = c + ["--legacy"]
            elif a.mode == "bal" and side == "new" and c[:1] == ["init"]:
                cc = c + ["--p4"]
            else:
                cc = c
            argv = [sys.executable, "sim.py", "--world", os.path.join(d, "w", "world.json")] + cc
            env = dict(os.environ, PYTHONHASHSEED="0")
            if side == "new" and a.ignore_events:
                env["XCHAO_EVLOG_STRICT"] = "1"
            p = subprocess.run(argv, cwd=d, capture_output=True, env=env)
            outs[side] = (p.returncode, p.stdout, p.stderr, snapshot(d, ignore_events=a.ignore_events))
        o, n = outs["old"], outs["new"]
        if n[0] == 2 and SHANG_NEW in n[1] and n[1].replace(SHANG_NEW, SHANG_OLD) == o[1]:  # 有意差异（S1 赏赐）：非法类别报错列出的类别多一个「赏赐」
            n = (n[0], n[1].replace(SHANG_NEW, SHANG_OLD)) + n[2:]; NINT[0] += 1
        if c and c[0] == "act": nact += 1
        if o[0] != 0: nerr += 1
        bad = [k for k, x, y in (("rc", o[0], n[0]), ("stdout", o[1], n[1]), ("stderr", o[2], n[2]),
                                 ("files", o[3]["files"], n[3]["files"]), ("world", o[3]["world"], n[3]["world"]),
                                 ("log", o[3]["log"], n[3]["log"]), ("backups", o[3]["backups"], n[3]["backups"])) if x != y]
        if bad:
            nfail += 1
            print("DIFF #%d %s : %s" % (i, " ".join(c), bad))
            if "stdout" in bad or "stderr" in bad:
                print(" old:", (o[1] + o[2])[-400:].decode(errors="replace")); print(" new:", (n[1] + n[2])[-400:].decode(errors="replace"))
            if nfail > 5 and a.mode != "default": break
            if a.mode == "default": tally.update(bad); first = first if first is not None else i
    if a.ignore_events:
        err_jsonl = glob.glob(os.path.join(BOX, "new", "w", "events", "**", "errors.jsonl"), recursive=True)
        if err_jsonl:
            nfail += 1
            print("DIFF: new/w/events/errors.jsonl 存在！")
    w = outs["old"][3]["world"] or b""
    import json; turn = json.loads(w)["turn"] if w else None
    print("commands=%d act=%d nonzero_exit=%d final_turn=%s backups=%d log_lines=%d -> %s" % (
        len(cmds), nact, nerr, turn, len(outs["old"][3]["backups"]), (outs["old"][3]["log"] or b"").count(b"\n"),
        "IDENTICAL" if nfail == 0 else "FAIL(%d)" % nfail) + ("（有意差异 S1·非法类别报错多列赏赐 %d 条）" % NINT[0] if NINT[0] else ""))
    if a.mode == "default": print("default 模式（有意差异）：首个差异在第 %s 条；各项差异条数 %s" % (first, dict(tally)))
    if not a.keep: shutil.rmtree(BOX, ignore_errors=True)
    sys.exit(1 if nfail else 0)

if __name__ == "__main__": main()
