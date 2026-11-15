#!/usr/bin/env python3
"""金标：导出（用根目录 Python）与对拍（用网页引擎）。

    # 导出（会覆盖同名金标）
    python3 tools/golden/gen.py --gen --seeds 1-20 --turns 120

    # 对拍：用网页引擎跑同串，与金标逐字节比。CI 跑这个。
    python3 tools/golden/gen.py --check --seeds 1-20 --turns 120

    # 两者一把跑（生成后立刻对拍，确认金标可复现——金标自身不稳定的 bug 就抓在这里）
    python3 tools/golden/gen.py --gen --check --seeds 1-20

    # 上线后复核线上函数（要 ENGINE_BASE_URL + ENGINE_TOKEN）
    ENGINE_BASE_URL=https://… ENGINE_TOKEN=… python3 tools/golden/gen.py --check --transport http

金标放在 `_golden/<模式>-s<种子>.json.gz`，已 gitignore——它不是源码，是「这批引擎文件
在某个种子下的输出快照」。换了引擎就必须重做（`--gen`），所以头部记了十个引擎文件的
sha256；对拍时若指纹不符会明确报「金标过期」，而不是悄悄比出一堆差异。

**只写 `_golden/_sandbox/` 与 `_golden/*.json.gz`**：两者都在 `_golden/` 下、都已 gitignore，
用完即清。仓库其他文件一概不碰，线上不碰（`--transport http` 那条腿除外，且须显式指定）。
"""

from __future__ import annotations

import argparse
import glob
import os
import shutil
import sys
import time
from concurrent.futures import ProcessPoolExecutor, as_completed

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))

import harness  # noqa: E402

GOLDEN_VERSION = 1


def _make_runner(transport: str, workdir: str | None = None, allow_stale: bool = False, engine_dir: str | None = None):
    if transport == "direct" and workdir:
        return harness.DirectRunner(workdir, engine_dir=engine_dir)
    if transport == "function":
        return harness.FunctionRunner(allow_stale=allow_stale, engine_dir=engine_dir)
    if transport == "http":
        base = os.environ.get("ENGINE_BASE_URL", "")
        token = os.environ.get("ENGINE_TOKEN", "")
        if not base or not token:
            raise SystemExit("--transport http 需要 ENGINE_BASE_URL 与 ENGINE_TOKEN")
        return harness.HttpRunner(base, token)
    raise ValueError("未知传输：%r" % transport)


def _legacy_init(argv: list[str], mode: str) -> list[str]:
    """legacy 模式下 `init` 要加 --legacy（旧规则新局），与 tools/regress.py 口径一致。"""
    if mode == "legacy" and argv[:1] == ["init"]:
        return argv + ["--legacy"]
    return argv


def _sandbox(tag: str) -> str:
    """在 `_golden/_sandbox/` 下开一个空目录（仓库内、已 gitignore、只可能在这里）。"""
    path = os.path.join(harness.SANDBOX_DIR, "%s-%d" % (tag, os.getpid()))
    shutil.rmtree(path, ignore_errors=True)
    os.makedirs(path, exist_ok=True)
    return path


def _drop(path: str, keep: bool) -> None:
    if keep:
        print("  沙盒保留：%s" % path)
        return
    harness.clean_sandbox(path)


def run_case(mode: str, seed: int, turns: int, keep: bool = False, engine_dir: str | None = None) -> dict:
    """用根目录 Python（或指定 --engine-dir）跑一串命令，逐步记账成金标。"""
    workdir = _sandbox("gen-" + harness.case_id(mode, seed))
    try:
        harness.prepare_case(mode, workdir, engine_dir=engine_dir)
        runner = harness.DirectRunner(workdir, engine_dir=engine_dir)
        steps = []
        cmds = harness.commands(turns, seed)
        for i, argv in enumerate(cmds):
            out = runner.run(_legacy_init(argv, mode))
            facts = harness.normalise(os.path.join(workdir, "w"))
            steps.append(harness.step_record(i, argv, out, facts))
        return {
            "version": GOLDEN_VERSION,
            "mode": mode,
            "seed": seed,
            "turns": turns,
            "steps": steps,
            "engine": harness.engine_fingerprint(engine_dir=engine_dir),
        }
    finally:
        _drop(workdir, keep)


def check_case(golden: dict, transport: str, max_report: int = 3, keep: bool = False, ignore_events: bool = False, allow_stale: bool = False, engine_dir: str | None = None) -> tuple[bool, list[str]]:
    """用指定传输跑同串，与金标逐字节比。"""
    mode, seed = golden["mode"], golden["seed"]
    workdir = _sandbox("chk-" + harness.case_id(mode, seed))
    if ignore_events:
        os.environ["XCHAO_EVLOG_STRICT"] = "1"
    try:
        harness.prepare_case(mode, workdir, engine_dir=engine_dir)
        runner = _make_runner(transport, workdir, allow_stale=allow_stale, engine_dir=engine_dir)
        runner.adopt(os.path.join(workdir, "w"))  # function/http 要先把起跑目录交过去

        failures: list[str] = []
        for step in golden["steps"]:
            argv = _legacy_init(step["argv"], mode)
            out = runner.run(argv)
            runner.flush(os.path.join(workdir, "w"))  # 把函数那边的目录落回沙盒，才好记账
            facts = harness.normalise(os.path.join(workdir, "w"), ignore_events=ignore_events)
            actual = harness.step_record(step["i"], step["argv"], out, facts)
            diffs = harness.compare_steps(step, actual, ignore_events=ignore_events)
            if diffs:
                detail = harness.diff_detail(step, actual)
                failures.append("  第 %d 步 `%s`：%s%s" % (
                    step["i"], " ".join(step["argv"]) or "(空)", "；".join(diffs),
                    ("\n" + detail) if detail else ""))
                if len(failures) >= max_report:
                    break
        if ignore_events:
            err_files = glob.glob(os.path.join(workdir, "w", "events", "**", "errors.jsonl"), recursive=True)
            if err_files:
                failures.append("  events/errors.jsonl 存在（含封存局，严格对拍不允许报错）")
        return (not failures), failures
    finally:
        _drop(workdir, keep)


def _check_case_file(path: str, transport: str, max_report: int, keep: bool, ignore_events: bool, allow_stale: bool, engine_dir: str | None = None) -> tuple[bool, list[str], int]:
    golden = harness.load_golden(path)
    ok, failures = check_case(
        golden, transport, max_report, keep,
        ignore_events=ignore_events, allow_stale=allow_stale, engine_dir=engine_dir,
    )
    return ok, failures, len(golden["steps"])


def main() -> int:
    ap = argparse.ArgumentParser(description="金标导出与对拍")
    ap.add_argument("--gen", action="store_true", help="导出金标（用根目录 Python）")
    ap.add_argument("--check", action="store_true", help="对拍（默认用网页引擎的 run()）")
    ap.add_argument("--ignore-events", action="store_true", help="对拍时排除 events/")
    ap.add_argument("--seeds", default="1-20", help="种子表：1-20 / 1,3,7 / 5")
    ap.add_argument("--turns", type=int, default=120, help="每个种子的随机命令条数（与 regress.py 同口径）")
    ap.add_argument("--modes", default="legacy,bal", help="模式表，默认两种都跑")
    ap.add_argument("--transport", default="function", choices=["function", "http", "direct"],
                    help="对拍用的传输：function=api/engine/index.py 的 run()（默认）；http=线上函数；direct=本地直接跑")
    ap.add_argument("--dir", default=harness.GOLDEN_DIR, help="金标目录，默认 _golden/")
    ap.add_argument("--engine-dir", default=None, help="目标规则制品目录，默认仓库根目录")
    ap.add_argument("--jobs", type=int, default=min(4, os.cpu_count() or 1), help="并行进程数")
    ap.add_argument("--max-report", type=int, default=3, help="每个失败用例最多列几条差异")
    ap.add_argument("--keep", action="store_true", help="保留沙盒供复盘（默认跑完即清）")
    ap.add_argument("--allow-stale", action="store_true", help="允许在引擎指纹不符时仍对拍（默认拒绝）")
    args = ap.parse_args()

    if not args.gen and not args.check:
        ap.error("至少要有一个：--gen / --check")

    seeds = harness.parse_seeds(args.seeds)
    modes = [m.strip() for m in args.modes.split(",") if m.strip()]
    for m in modes:
        if m not in harness.MODES:
            ap.error("未知模式：%s" % m)
    os.makedirs(args.dir, exist_ok=True)
    os.makedirs(harness.SANDBOX_DIR, exist_ok=True)

    cases = [(m, s) for m in modes for s in seeds]
    started = time.time()
    failed = 0

    if args.gen:
        print("导出金标：%d 个用例（%s × 种子 %s，%d 条命令/例）"
              % (len(cases), "+".join(modes), args.seeds, args.turns), flush=True)
        with ProcessPoolExecutor(max_workers=args.jobs) as pool:
            futures = {pool.submit(run_case, m, s, args.turns, args.keep, args.engine_dir): (m, s) for m, s in cases}
            done = 0
            for fut in as_completed(futures):
                mode, seed = futures[fut]
                payload = fut.result()
                path = harness.golden_path(args.dir, mode, seed)
                harness.save_golden(path, payload)
                done += 1
                size = os.path.getsize(path) / 1024
                print("  [%d/%d] %-16s %6.0fKB  %d 步"
                      % (done, len(cases), harness.case_id(mode, seed), size, len(payload["steps"])), flush=True)

    if args.check:
        if args.ignore_events:
            os.environ["XCHAO_EVLOG_STRICT"] = "1"
        check_jobs = 1 if args.transport == "http" else max(1, args.jobs)
        print("\n对拍：传输=%s，%d 个用例（并行=%d）" % (args.transport, len(cases), check_jobs), flush=True)
        current = harness.engine_fingerprint(engine_dir=args.engine_dir)
        missing, stale, ready = [], [], []
        for mode, seed in cases:
            path = harness.golden_path(args.dir, mode, seed)
            if not os.path.exists(path):
                missing.append(harness.case_id(mode, seed))
                continue
            golden = harness.load_golden(path)
            if golden.get("engine") != current and not args.allow_stale:
                stale.append(harness.case_id(mode, seed))
                continue
            ready.append((mode, seed, path))

        if check_jobs > 1 and len(ready) > 1:
            with ProcessPoolExecutor(max_workers=check_jobs) as pool:
                futures = {
                    pool.submit(
                        _check_case_file, path, args.transport,
                        args.max_report, args.keep, args.ignore_events, args.allow_stale, args.engine_dir,
                    ): (mode, seed)
                    for mode, seed, path in ready
                }
                done = 0
                for fut in as_completed(futures):
                    mode, seed = futures[fut]
                    ok, failures, nsteps = fut.result()
                    done += 1
                    if ok:
                        print("  [%d/%d] IDENTICAL  %-16s %d 步"
                              % (done, len(ready), harness.case_id(mode, seed), nsteps), flush=True)
                    else:
                        failed += 1
                        print("  [%d/%d] FAIL       %-16s"
                              % (done, len(ready), harness.case_id(mode, seed)), flush=True)
                        for line in failures:
                            print(line, flush=True)
        else:
            for idx, (mode, seed, path) in enumerate(ready, 1):
                ok, failures, nsteps = _check_case_file(
                    path, args.transport, args.max_report, args.keep, args.ignore_events, args.allow_stale, args.engine_dir,
                )
                if ok:
                    print("  [%d/%d] IDENTICAL  %-16s %d 步"
                          % (idx, len(ready), harness.case_id(mode, seed), nsteps), flush=True)
                else:
                    failed += 1
                    print("  [%d/%d] FAIL       %-16s"
                          % (idx, len(ready), harness.case_id(mode, seed)), flush=True)
                    for line in failures:
                        print(line, flush=True)

        if missing:
            print("\n缺金标（先跑 --gen）：%s" % "、".join(missing), flush=True)
        if stale:
            print("\n金标过期（引擎文件已变，须 --gen 重做；确要强比加 --allow-stale）：%s" % "、".join(stale), flush=True)
        failed += len(missing) + len(stale)

    elapsed = time.time() - started
    total = len(cases)
    print("\n%s：%d/%d 个用例逐字节相同，耗时 %.1fs"
          % ("全部 IDENTICAL" if failed == 0 else "有差异（%d 个用例）" % failed,
             total - failed, total, elapsed), flush=True)
    return 0 if failed == 0 else 1


if __name__ == "__main__":
    sys.exit(main())
