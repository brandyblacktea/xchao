#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""J2 自动推进 A/B 对拍工具（tools/j2_auto_ab.py）。

用法：
  python3 tools/j2_auto_ab.py [--ref-dir <master引擎副本路径>] [--new-dir <当前分支引擎路径>]

说明：
- 参照引擎路径由参数 --ref-dir 传入（不写死 /workspace）；若未传，则自动从 git origin/master 提取临时参照副本。
- 同一串命令在 master 引擎副本与本分支各跑，逐条比对：
  stdout / stderr / rc / world.json / log.md / ticks.jsonl / 收件箱 inbox/ / 会商 huishang/ / backups/ / 文件清单（本分支排除 events/）。
- 本分支全程开启 XCHAO_EVLOG_STRICT=1，且每步结束断言 events/errors.jsonl 不存在。
- 覆盖：auto on、tick、duty/zou（含假 bot 按收件箱应对与手工奏本）、准奏 act、准奏同名 open --plan、open --confirm、undo。
"""
import argparse
import datetime
import glob
import json
import os
import shutil
import subprocess
import sys
import tempfile

DEV = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
ENGINE_PY_FILES = (
    "sim.py", "socsim.py", "play.py", "openedict.py", "opennorm.py",
    "zonghui.py", "auto.py", "qi.py", "shangci.py", "xiangbing.py", "evlog.py",
)


def extract_git_master_to(dst_dir, repo_dir=DEV):
    """当未显式传入 --ref-dir 时，从 git master / origin/master 提取参照引擎文件。"""
    ref = "master"
    p = subprocess.run(["git", "rev-parse", "--verify", ref], cwd=repo_dir, capture_output=True, text=True)
    if p.returncode != 0:
        ref = "origin/master"
    for fn in ENGINE_PY_FILES:
        if fn == "evlog.py":
            continue
        p = subprocess.run(["git", "show", "%s:%s" % (ref, fn)], cwd=repo_dir, capture_output=True)
        if p.returncode == 0:
            with open(os.path.join(dst_dir, fn), "wb") as f:
                f.write(p.stdout)


def setup_side(side_dir, src_dir, include_evlog=True):
    os.makedirs(os.path.join(side_dir, "w"), exist_ok=True)
    for fn in ENGINE_PY_FILES:
        if fn == "evlog.py" and not include_evlog:
            continue
        src_path = os.path.join(src_dir, fn)
        if os.path.exists(src_path):
            shutil.copy2(src_path, os.path.join(side_dir, fn))


def snapshot(side_dir, ignore_events=False):
    wd = os.path.join(side_dir, "w")
    all_files = sorted(
        os.path.relpath(p, wd).replace(os.sep, "/")
        for p in glob.glob(os.path.join(wd, "**"), recursive=True)
        if os.path.isfile(p)
    )
    if ignore_events:
        files = [f for f in all_files if not (f == "events" or f.startswith("events/"))]
    else:
        files = list(all_files)

    files_norm = [f if not f.startswith("backups/") else "backups/*" + f[-11:] for f in files]

    def rd(rel):
        p = os.path.join(wd, rel)
        return open(p, "rb").read() if os.path.exists(p) else None

    bks = []
    for f in sorted(glob.glob(os.path.join(wd, "backups", "*"))):
        if os.path.isfile(f):
            bks.append((os.path.basename(f)[-11:], open(f, "rb").read()))

    inbox_map = {}
    for f in files:
        if f.startswith("inbox/"):
            inbox_map[f] = rd(f)

    huishang_map = {}
    for f in files:
        if f.startswith("huishang/"):
            huishang_map[f] = rd(f)

    err_jsonl = os.path.join(wd, "events", "errors.jsonl")
    has_evlog_err = os.path.exists(err_jsonl)

    return {
        "files": files_norm,
        "world": rd("world.json"),
        "log": rd("log.md"),
        "ticks": rd("ticks.jsonl"),
        "inbox": inbox_map,
        "huishang": huishang_map,
        "backups": bks,
        "has_evlog_err": has_evlog_err,
    }


def run_step(old_dir, new_dir, argv, step_idx, sim_now, diffs_out):
    outs = {}
    for side, d, is_new in (("old", old_dir, False), ("new", new_dir, True)):
        w_path = os.path.join(d, "w", "world.json")
        cmd = [sys.executable, "sim.py", "--world", w_path] + list(argv)
        env = dict(os.environ, PYTHONHASHSEED="0", XCHAO_PI="/bin/false", XCHAO_NOW=sim_now)
        if is_new:
            env["XCHAO_EVLOG_STRICT"] = "1"
        p = subprocess.run(cmd, cwd=d, capture_output=True, env=env, timeout=120)
        outs[side] = (p.returncode, p.stdout, p.stderr, snapshot(d, ignore_events=is_new))

    o, n = outs["old"], outs["new"]
    bad = []
    for k, x, y in (
        ("rc", o[0], n[0]),
        ("stdout", o[1], n[1]),
        ("stderr", o[2], n[2]),
        ("files", o[3]["files"], n[3]["files"]),
        ("world", o[3]["world"], n[3]["world"]),
        ("log", o[3]["log"], n[3]["log"]),
        ("ticks", o[3]["ticks"], n[3]["ticks"]),
        ("inbox", o[3]["inbox"], n[3]["inbox"]),
        ("huishang", o[3]["huishang"], n[3]["huishang"]),
        ("backups", o[3]["backups"], n[3]["backups"]),
    ):
        if x != y:
            bad.append(k)
    if n[3]["has_evlog_err"]:
        bad.append("events/errors.jsonl_exists")

    if bad:
        msg = "DIFF #%d %s : %s" % (step_idx, " ".join(argv), bad)
        print(msg)
        if "rc" in bad or "stdout" in bad or "stderr" in bad:
            print("  old (rc=%d):" % o[0], (o[1] + o[2])[-300:].decode("utf-8", errors="replace").strip())
            print("  new (rc=%d):" % n[0], (n[1] + n[2])[-300:].decode("utf-8", errors="replace").strip())
        diffs_out.append((step_idx, argv, bad))
    return o[0], o[1].decode("utf-8", errors="replace"), o[2].decode("utf-8", errors="replace")


def load_world(side_dir):
    return json.load(open(os.path.join(side_dir, "w", "world.json"), encoding="utf-8"))


def run_ab(ref_dir, new_dir, keep=False):
    box = tempfile.mkdtemp(prefix="j2_auto_ab_")
    auto_ref_tmp = None
    try:
        if not ref_dir:
            auto_ref_tmp = tempfile.mkdtemp(prefix="j2_master_ref_")
            extract_git_master_to(auto_ref_tmp, repo_dir=DEV)
            ref_dir = auto_ref_tmp

        old_dir = os.path.join(box, "old")
        cur_dir = os.path.join(box, "new")
        setup_side(old_dir, ref_dir, include_evlog=False)
        setup_side(cur_dir, new_dir, include_evlog=True)

        diffs = []
        step_counter = [0]
        cur_day = ["2026-10-31"]

        def step(*argv):
            step_counter[0] += 1
            sim_now = "%sT12:%02d:%02d" % (cur_day[0], (step_counter[0] // 60) % 60, step_counter[0] % 60)
            return run_step(old_dir, cur_dir, list(argv), step_counter[0], sim_now, diffs)

        # 1. 初始化并开启自动推进
        step("init", "--legacy")
        step("auto", "on", "--by", "J2自动推进对拍")

        # 2. 便宜行事排队 + tick 推进 + 假 bot 应对（复刻 a5_dryrun 逻辑）
        step("duty", "--who", "顾惜珠", "--type", "赈灾", "--target", "北直隶", "--amount", "6", "--grain", "5")
        step("duty", "--who", "陆璇玑", "--type", "拨款", "--target", "E04", "--amount", "8")

        d0 = datetime.date(2026, 11, 1)
        for k in range(6):
            slot = (d0 + datetime.timedelta(days=k)).isoformat()
            cur_day[0] = slot
            rc, out, _ = step("tick", "--slot", slot)
            if rc != 0:
                continue
            wake_line = out.strip().splitlines()[-1] if out.strip() else ""
            wake = [
                x for x in wake_line.replace("唤醒谁:", "").strip().split("、")
                if x and x != "无"
            ]
            for p in wake:
                _, ib, _ = step("inbox", "--who", p, "--new")
                for line in ib.splitlines():
                    if not line.startswith("●"):
                        continue
                    rid = line.split("［")[0][2:].strip()
                    txt = line
                    if "灾" in rid and "未赈" not in rid:
                        pv = next((x for x in ("北直隶", "浙江", "宣大", "其余诸省") if x in txt), "北直隶")
                        step("duty", "--who", p, "--type", "赈灾", "--target", pv, "--amount", "5")
                    elif len(rid.split("·")) > 1 and rid.split("·")[1] in ("虏", "入寇", "倭"):
                        step("duty", "--who", p, "--type", "出兵", "--target", "倭寇" if "倭" in rid else "北虏", "--amount", "2" if "倭" in rid else "6")
                    elif "3级" in txt:
                        step("zou", "--who", p, "--text", "臣%s谨奏：%s" % (p, rid))
                    else:
                        step("reply", rid, "--who", p, "--do", "领办", "--text", "臣领办")
                if p in ("沈清漪", "谢昭宁"):
                    for e in [e for e in load_world(old_dir)["active"] if e.get("src") == "zou" and e.get("stage") == "待票拟"]:
                        step("piao", e["id"], "--who", p, "--text", "拟准")
            for e in [e for e in load_world(old_dir)["active"] if e.get("src") == "zou" and e.get("stage") == "待批红"]:
                step("pihong", e["id"], "--who", "魏芷凝", "--text", "照拟")

        cur_day[0] = "2026-11-10"
        # 3. 手工上奏 + 票拟 + 批红 + 准奏 act
        _, out_z1, _ = step(
            "zou", "--who", "顾惜珠",
            "--text", "请拨银二十万两修北直隶河堤",
            "--plan", "act --type 拨款 --target 北直隶河堤 --amount 20 --need 20 --actor 顾惜珠",
        )
        z1_id = json.loads(out_z1).get("上奏")
        step("piao", z1_id, "--who", "沈清漪", "--text", "拟准，着户部办")
        step("pihong", z1_id, "--who", "魏芷凝", "--text", "照拟")
        step("zou", "--confirm", z1_id)

        # 4. 开放旨意极档立廷议（tingyi）+ 排队 duty + open --confirm 廷议
        tingyi_plan = json.dumps({
            "title": "清查天下盐引",
            "actor": "顾惜珠",
            "ops": [
                {"op": "adj", "key": "党争", "dir": "-", "tier": "极"},
                {"op": "spend", "src": "太仓", "amt": "20"},
            ],
        }, ensure_ascii=False)
        step("open", "--plan", tingyi_plan, "--note", "着户部拨20万两清查天下盐引")
        ty_ev = next(
            (e for e in load_world(old_dir)["active"] if e.get("src") == "open" and e.get("k") == "decide"),
            None,
        )
        if ty_ev:
            step("duty", "--who", "顾惜珠", "--type", "赈灾", "--target", "北直隶", "--amount", "5")
            step("open", "--confirm", ty_ev["id"])

        # 5. 手工上奏（拟办为与奏本同名的 open --plan）+ 票拟 + 批红 + 准奏同名 open --plan
        #    验证 pre_advance 必须在 validate/cards/price 之前（若在后，cards 因奏本尚未移除而报同名重颁）
        same_name_plan = json.dumps({
            "title": "奏·整顿驿递",
            "actor": "陆璇玑",
            "ops": [{
                "op": "project",
                "name": "奏·整顿驿递",
                "tier": "小",
                "done": [{"key": "民心:北直隶", "dir": "+", "tier": "小"}],
            }],
        }, ensure_ascii=False)
        _, out_z2, _ = step(
            "zou", "--who", "陆璇玑",
            "--text", "整顿驿递",
            "--plan", "open --plan %s" % json.dumps(same_name_plan, ensure_ascii=False),
        )
        z2_id = json.loads(out_z2).get("上奏")
        step("piao", z2_id, "--who", "沈清漪", "--text", "拟准施行")
        step("pihong", z2_id, "--who", "魏芷凝", "--text", "照拟")
        step("zou", "--confirm", z2_id)

        # 6. 连续 undo 回退校验（撤 open --confirm、撤 open --plan、撤准奏同名的 open --plan）
        step("undo")
        step("undo")
        step("undo")

        # 7. 再推进一旬验证回退后继续演进一致
        step("act", "--type", "查案", "--target", "E01", "--actor", "温若兰")

        err_file = os.path.join(cur_dir, "w", "events", "errors.jsonl")
        if os.path.exists(err_file):
            print("DIFF events/errors.jsonl exists!")
            diffs.append((-1, ["errors.jsonl"], ["errors.jsonl"]))

        if not diffs:
            print("IDENTICAL (%d steps, XCHAO_EVLOG_STRICT=1, errors.jsonl=absent)" % step_counter[0])
            return 0
        else:
            print("FAILED: %d steps had differences" % len(diffs))
            return 1
    finally:
        if not keep:
            shutil.rmtree(box, ignore_errors=True)
        if auto_ref_tmp:
            shutil.rmtree(auto_ref_tmp, ignore_errors=True)


def main():
    ap = argparse.ArgumentParser(description="J2 自动推进 A/B 对拍")
    ap.add_argument("pos_ref", nargs="?", default=None, help="可选位置参数：参照引擎目录")
    ap.add_argument("--ref-dir", "--ref", "--old", dest="ref_dir", default=None, help="参照引擎目录（默认自动从 git master 提取）")
    ap.add_argument("--new-dir", "--new", dest="new_dir", default=DEV, help="待测新引擎目录（默认当前仓库根目录）")
    ap.add_argument("--keep", action="store_true", help="保留临时沙盒目录")
    args = ap.parse_args()
    ref = args.ref_dir or args.pos_ref
    sys.exit(run_ab(ref, args.new_dir, keep=args.keep))


if __name__ == "__main__":
    main()
