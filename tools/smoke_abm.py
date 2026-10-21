#!/usr/bin/env python3
"""ABM 开启冒烟测试（只写 /workspace/xchao-sim-dev/_smoke/）：
abm on → 连跑 N 回合 act（计时、子进程峰值内存、socsim.step 耗时）→ undo 一致性（world 与 npz 同步回退、
同旨重下结果相同）→ abm off / undo 复原。用法：python3 tools/smoke_abm.py [--turns 40]"""
import argparse, hashlib, json, os, re, shutil, statistics, subprocess, sys, time
DEV = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
BOX = os.path.join(DEV, "_smoke"); W = os.path.join(BOX, "w", "world.json"); NPZ = os.path.join(BOX, "w", "abm_state.npz")
EDICTS = [["--type", "拨款", "--target", "宣府烽堠", "--amount", "10", "--actor", "秦惊鸿"],
          ["--type", "查案", "--target", "马价银案", "--actor", "温若兰"],
          ["--type", "赈灾", "--target", "北直隶", "--amount", "5", "--actor", "顾惜珠"],
          ["--type", "任免", "--target", "林婉清", "--mode", "任", "--post", "东阁大学士", "--actor", "沈清漪"],
          ["--type", "出兵", "--target", "北虏", "--troops", "3", "--amount", "6", "--actor", "秦惊鸿"],
          ["--type", "查案", "--target", "宣府冒饷案", "--actor", "萧寒烟"]]

def run(args, prof=True):
    env = dict(os.environ, SOCSIM_PROFILE="1" if prof else "")
    t = time.perf_counter()
    p = subprocess.Popen([sys.executable, os.path.join(DEV, "sim.py"), "--world", W] + args, stdout=subprocess.PIPE, stderr=subprocess.PIPE, env=env)
    out, err = p.communicate(); _, status, ru = os.wait4(p.pid, 0) if False else (None, p.returncode, None)
    return p.returncode, out.decode(), err.decode(), (time.perf_counter() - t) * 1e3

def run_rss(args):
    """同 run，另取子进程峰值 RSS（MB）。"""
    t = time.perf_counter()
    p = subprocess.Popen([sys.executable, os.path.join(DEV, "sim.py"), "--world", W] + args, stdout=subprocess.PIPE, stderr=subprocess.PIPE,
                         env=dict(os.environ, SOCSIM_PROFILE="1"))
    out = p.stdout.read(); err = p.stderr.read()
    _, st, ru = os.wait4(p.pid, 0)
    return os.waitstatus_to_exitcode(st), out.decode(), err.decode(), (time.perf_counter() - t) * 1e3, ru.ru_maxrss / 1024.0

def snap():
    wb = open(W, "rb").read(); h = hashlib.sha256()
    if os.path.exists(NPZ):
        import numpy as np
        with np.load(NPZ) as z:
            for k in sorted(z.files): h.update(k.encode()); h.update(z[k].tobytes())
        return wb, h.hexdigest(), int(np.load(NPZ)["g_turn"])
    return wb, None, None

def main():
    ap = argparse.ArgumentParser(); ap.add_argument("--turns", type=int, default=40); a = ap.parse_args()
    shutil.rmtree(BOX, ignore_errors=True); os.makedirs(os.path.join(BOX, "w"))
    for f in ("world.json", "log.md"): shutil.copy2(os.path.join(DEV, "ref", "live_" + f), os.path.join(BOX, "w", f))
    ok = True
    def check(cond, msg):
        nonlocal ok
        print(("  ✓ " if cond else "  ✗ ") + msg); ok = ok and cond
    rc, out, err, ms, rss = run_rss(["abm", "on"]); print("abm on: rc=%d %.0f ms, 峰值RSS %.1f MB | %s" % (rc, ms, rss, out.strip())); check(rc == 0, "abm on")
    w = json.load(open(W)); check(set(w) >= {"abm", "soc"} and os.path.exists(NPZ), "world 有 abm/soc 键，npz 存在 (%d 字节)" % os.path.getsize(NPZ))
    print("  soc 键 %d 字节：%s" % (len(json.dumps(w["soc"], ensure_ascii=False, separators=(",", ":")).encode()), json.dumps(w["soc"], ensure_ascii=False)))
    walls, steps, rsss, rows = [], [], [], []
    for i in range(a.turns):
        rc, out, err, ms, rss = run_rss(["act"] + EDICTS[i % len(EDICTS)])
        if rc != 0: print("act 失败 turn %d: %s %s" % (i, out[-300:], err[-500:])); ok = False; break
        walls.append(ms); rsss.append(rss)
        m = re.findall(r"socsim.step turn=\d+ ([\d.]+) ms", err); steps += [float(x) for x in m]
        w = json.load(open(W)); s = w["soc"]
        rows.append((w["turn"], w["date"], s["征"], s["饥"], s["怨"], s["欠"], [w["prov"][p]["min"] for p in ("北直隶", "浙江", "宣大")], w["tc"]))
    print("\n回合 日期 实征率[北直,浙,宣大] 饥民% 平均不满 欠赋万两 账本民心 太仓")
    for r in rows:
        if r[0] % 3 == 0 or r[0] == rows[-1][0]: print(" ", *r)
    q = lambda L, p: sorted(L)[min(len(L) - 1, int(len(L) * p))]
    print("\n计时（%d 回合）：act 墙钟 中位 %.0f ms / p95 %.0f / 最大 %.0f；socsim.step 中位 %.1f ms / 最大 %.1f；子进程峰值 RSS 中位 %.1f MB / 最大 %.1f MB；npz %d 字节" % (
        len(walls), statistics.median(walls), q(walls, .95), max(walls), statistics.median(steps), max(steps), statistics.median(rsss), max(rsss), os.path.getsize(NPZ)))
    check(len(walls) >= 36, "连跑 ≥36 回合")
    # 无 ABM 对照：同一 sim.py 开关关闭时的 act 墙钟
    print("\nundo 一致性：")
    s0 = snap(); check(s0[2] == json.loads(s0[0])["turn"], "npz 回合 = world 回合 (%s)" % s0[2])
    run(["act"] + EDICTS[0]); s1 = snap()
    run(["undo"]); s2 = snap(); check(s2[0] == s0[0] and s2[1] == s0[1], "act→undo：world 字节、npz 数组皆复原")
    run(["act"] + EDICTS[0]); s3 = snap(); check(s3[1] == s1[1] and json.loads(s3[0])["soc"] == json.loads(s1[0])["soc"], "同旨重下：npz 与 soc 与上次相同")
    rc, *_ = run(["undo"]); rc, *_ = run(["undo"]); s4 = snap(); check(s4[2] == json.loads(s4[0])["turn"], "连退两步后 npz 回合 = world 回合 (%s)" % s4[2])
    rc, out, err, ms = run(["event"]); s5 = snap(); check(rc == 0 and s5[1] == s4[1], "event（不推进）不改 npz")
    run(["undo"]); s6 = snap(); check(s6[0] == s4[0] and s6[1] == s4[1], "event→undo 复原")
    rc, out, err, ms = run(["abm", "off"]); w = json.load(open(W)); check(rc == 0 and "abm" not in w and "soc" not in w and not os.path.exists(NPZ), "abm off：删键、删 npz")
    rc, out, err, ms = run(["act"] + EDICTS[1]); check(rc == 0 and "socsim" not in err, "关闭后 act 照常、不跑 ABM")
    run(["undo"]); run(["undo"]); s7 = snap(); check(s7[0] == s4[0] and s7[1] == s4[1], "undo×2 回到开启状态（world 与 npz 皆复原）")
    rc, out, err, ms = run(["act"] + EDICTS[2]); check(rc == 0, "复原后继续 act")
    import glob
    for i in range(12): run(["act"] + EDICTS[i % len(EDICTS)])
    bj = sorted(glob.glob(os.path.join(BOX, "w", "backups", "*.json"))); bn = sorted(glob.glob(os.path.join(BOX, "w", "backups", "*.npz")))
    check(len(bj) == 10 and [x[:-5] for x in bj] == [x[:-4] for x in bn], "备份修剪：留 10 份，json 与 npz 一一对应 (%d/%d)" % (len(bj), len(bn)))
    s8 = snap(); rc, *_ = run(["init", "--force"]); w = json.load(open(W))
    check(rc == 0 and "abm" not in w and not os.path.exists(NPZ), "init --force：ABM 关闭、npz 移除")
    run(["undo"]); s9 = snap(); check(s9[0] == s8[0] and s9[1] == s8[1], "init --force → undo：world 与 npz 皆复原")
    shutil.copy2(NPZ, NPZ + ".bak"); w = json.load(open(W)); w["turn"] += 1; open(W, "w").write(json.dumps(w, ensure_ascii=False))
    rc, out, err, ms = run(["act"] + EDICTS[0]); check(rc != 0 and "回合不符" in (out + err), "world/npz 回合不符时拒绝推进")
    print("\n冒烟测试：" + ("通过" if ok else "失败")); sys.exit(0 if ok else 1)

if __name__ == "__main__": main()
