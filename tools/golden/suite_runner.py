#!/usr/bin/env python3
"""模块套件接线：有底本就跑，没底本就**明确跳过并报告**（不是静默通过）。

这些套件（`tools/a1_checks.py` 等 23 个）原本是线上 Python 的检查脚本，硬依赖仓库外的
只读底本副本（`XCHAO_TEST_BASE`，缺省 `/workspace/xchao-sim-archive/20261022-120810`；
`e1_checks` 另读 `/workspace/xchao-sim-testbase/20261023-live-R1`）。底本由产品方提供，
**不许自己造存档去凑**（工单 §2 坑 5：套件对存档内容的假设很具体，凑不出来）。

所以这里只做接线，不碰套件本身：

    有底本  → 跑，绿了报 PASS，红了报 FAIL 并以非零退出
    无底本  → 报 SKIP，并写清「缺哪个目录、要哪个环境变量」，退出码 0（不阻塞 CI）
    套件缺跑不起来的依赖（如 z4 要真模型）→ 报 SKIP 并说明原因

**关键口径**：无底本时必须出现在报告里，而且不能让它看起来像跑过了。CI 的 Job Summary
会整段贴出本脚本输出，所以「SKIP」字样就是给人看的那条证据。
"""

from __future__ import annotations

import argparse
import os
import subprocess
import sys
import time

ROOT = os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__))))

# 缺省底本目录，与 tools/z_common.py、tools/h1_checks.py 的缺省值保持一致
ARCHIVE_DEFAULT = "/workspace/xchao-sim-archive/20261022-120810"
TESTBASE_R1_DEFAULT = "/workspace/xchao-sim-testbase/20261023-live-R1"


class Suite:
    def __init__(self, name: str, *, base: str = "archive", needs: tuple[str, ...] = (),
                 note: str = "", slow: bool = False) -> None:
        self.name = name
        self.base = base        # archive / r1
        self.needs = needs      # 额外的环境要求：model（真模型）
        self.note = note
        self.slow = slow        # 长跑类，CI 默认不跑


# SPEC §8.2 与工单 §2 坑 5 列的那批套件，共 23 个文件。字面清单是「a1–a7、s1–s2、x1、q1、
# z0–z4、e1、o2–o4」＝20 个名目，落到具体文件是：
#   · 20 个名目                          → 20 个文件（a5 实名 a5_dryrun；o4 有 balance/redteam 两个变体）
#   · o4 的另一个变体 o4_redteam           → +1
#   · H 系列 h1_checks、h2_sim3d（同经 z_common、同认 XCHAO_TEST_BASE）
#                                         → +2
# 合计 23。清单以本文件为准，每个都对应 tools/ 里一个实名文件（下方 assert 兜住）。
SUITES: list[Suite] = [
    Suite("a1_checks", note="auto on/off、tick、锁、槽号幂等"),
    Suite("a2_checks", note="事件路由、分级、去重、叫醒上限"),
    Suite("a3_checks", note="便宜行事、上奏→票拟→批红"),
    Suite("a4_checks", note="play 准驳上奏本地办"),
    Suite("a5_dryrun", note="30 天试跑（假 bot，不调模型）", slow=True),
    Suite("a6_checks", note="每旬上奏上限、同类合并"),
    Suite("a7_checks", note="dispatch 只派单、roster sync"),
    Suite("s1_checks", note="赏赐（不调模型）"),
    Suite("s2_checks", note="赏赐参数（不调模型）"),
    Suite("x1_checks", note="募乡兵（不调模型）"),
    Suite("q1_checks", note="期约账（不调模型）"),
    Suite("z0_checks", note="人事动态化"),
    Suite("z1_checks", note="总会账本开关/undo/规矩参数"),
    Suite("z2_longrun", note="十年长跑 360 旬", slow=True),
    Suite("z3_checks", note="手写命令三十条 + 拒者不写档"),
    Suite("z4_redteam", note="红队 16 条，走真模型", needs=("model",)),
    Suite("h1_checks", base="r1", note="每日三槽 cadence=slots（不调模型）"),
    Suite("h2_sim3d", base="r1", note="三槽连跑 7 日 × 种子 1–3", slow=True),
    Suite("e1_checks", base="r1", note="skip_if_edict 也算 --by 出处"),
    Suite("o2_checks", note="开放旨意结算、每旬推进、undo、确定性"),
    Suite("o3_test", note="开放旨意四例实测，走真模型", needs=("model",), slow=True),
    Suite("o4_balance", note="四例颁行后十年账本长跑", slow=True),
    Suite("o4_redteam", note="红队 40 条开放拆解，走真模型", needs=("model",), slow=True),
]
assert len(SUITES) == 23, len(SUITES)


def base_dir(suite: Suite) -> str:
    if suite.base == "r1":
        return os.environ.get("XCHAO_TEST_BASE_R1", TESTBASE_R1_DEFAULT)
    return os.environ.get("XCHAO_TEST_BASE", ARCHIVE_DEFAULT)


def has_base(path: str) -> bool:
    return all(os.path.exists(os.path.join(path, f)) for f in ("world.json", "log.md"))


def has_model() -> bool:
    """真模型套件要 XCHAO_PI（线上那套 Pi 包装）或显式的模型 key；两样都没有就别硬跑。"""
    if os.environ.get("XCHAO_PI"):
        return True
    return bool(os.environ.get("DEEPSEEK_API_KEY") or os.environ.get("OPENAI_API_KEY"))


def run_suite(suite: Suite, timeout: int) -> tuple[str, str, float]:
    """返回 (状态, 说明, 耗时)。状态是 PASS / FAIL / SKIP。"""
    path = os.path.join(ROOT, "tools", suite.name + ".py")
    if not os.path.exists(path):
        return "SKIP", "套件文件不存在（%s）" % os.path.relpath(path, ROOT), 0.0

    target = base_dir(suite)
    if not has_base(target):
        env_name = "XCHAO_TEST_BASE_R1" if suite.base == "r1" else "XCHAO_TEST_BASE"
        return "SKIP", "缺底本 %s（设 %s 指向只读副本；产品方尚未提供，工单 §7 已确认不阻塞）" % (
            target, env_name), 0.0

    if "model" in suite.needs and not has_model():
        return "SKIP", "要真模型（设 XCHAO_PI 或 DEEPSEEK_API_KEY），CI 不跑", 0.0

    env = dict(os.environ)
    env["XCHAO_TEST_BASE"] = target
    env.setdefault("PYTHONHASHSEED", "0")

    started = time.time()
    try:
        proc = subprocess.run(
            [sys.executable, path], cwd=ROOT, capture_output=True, text=True, env=env, timeout=timeout,
        )
    except subprocess.TimeoutExpired:
        return "FAIL", "超时（%ds）" % timeout, time.time() - started
    elapsed = time.time() - started

    if proc.returncode == 0:
        return "PASS", "", elapsed
    tail = (proc.stdout or "").strip().splitlines()[-3:]
    return "FAIL", "退出码 %d；末几行：%s" % (proc.returncode, " | ".join(tail) or "(无输出)"), elapsed


def main() -> int:
    ap = argparse.ArgumentParser(description="模块套件接线：有底本就跑，没底本明确跳过")
    ap.add_argument("--only", default="", help="只跑这几个（逗号分隔），默认全部")
    ap.add_argument("--include-slow", action="store_true", help="连长跑类一起跑（默认跳过，太慢）")
    ap.add_argument("--timeout", type=int, default=900, help="单个套件超时秒数")
    ap.add_argument("--fail-on-skip", action="store_true", help="把 SKIP 当失败（底本到位后做严格门禁时用）")
    args = ap.parse_args()

    wanted = {s.strip() for s in args.only.split(",") if s.strip()}
    suites = [s for s in SUITES if not wanted or s.name in wanted]
    if wanted:
        unknown = wanted - {s.name for s in SUITES}
        if unknown:
            ap.error("不认识的套件：%s" % "、".join(sorted(unknown)))

    archive = os.environ.get("XCHAO_TEST_BASE", ARCHIVE_DEFAULT)
    r1 = os.environ.get("XCHAO_TEST_BASE_R1", TESTBASE_R1_DEFAULT)
    print("模块套件：%d 个" % len(suites))
    print("  底本（archive）%s  → %s" % ("有" if has_base(archive) else "缺", archive))
    print("  底本（R1）      %s  → %s" % ("有" if has_base(r1) else "缺", r1))
    print("")

    rows: list[tuple[str, str, str, float]] = []
    for suite in suites:
        # 先报最要紧的阻塞原因：缺底本 → 连起跑都做不到，别用「长跑类」把它糊过去
        if not has_base(base_dir(suite)):
            env_name = "XCHAO_TEST_BASE_R1" if suite.base == "r1" else "XCHAO_TEST_BASE"
            detail = "缺底本 %s（设 %s 指向只读副本；产品方尚未提供，工单 §7 已确认不阻塞）" % (
                base_dir(suite), env_name)
            rows.append((suite.name, "SKIP", detail, 0.0))
            print("  %-6s %-14s %s" % ("SKIP", suite.name, detail))
            continue
        if suite.slow and not args.include_slow:
            detail = "长跑类，默认不跑（加 --include-slow）"
            rows.append((suite.name, "SKIP", detail, 0.0))
            print("  %-6s %-14s %s" % ("SKIP", suite.name, detail))
            continue
        status, detail, elapsed = run_suite(suite, args.timeout)
        rows.append((suite.name, status, detail, elapsed))
        print("  %-6s %-14s %s%s" % (status, suite.name, detail, ("  %.1fs" % elapsed) if elapsed else ""))

    counts = {k: sum(1 for r in rows if r[1] == k) for k in ("PASS", "FAIL", "SKIP")}
    print("")
    print("小结：PASS %d / FAIL %d / SKIP %d（共 %d）" % (counts["PASS"], counts["FAIL"], counts["SKIP"], len(rows)))

    skipped = [r for r in rows if r[1] == "SKIP"]
    if skipped:
        print("")
        print("跳过明细（这些**没有**跑过，不得计入通过）：")
        for name, _, detail, _ in skipped:
            print("  · %-14s %s" % (name, detail))

    failed = [r for r in rows if r[1] == "FAIL"]
    if failed:
        print("")
        print("失败明细：")
        for name, _, detail, _ in failed:
            print("  · %-14s %s" % (name, detail))

    if failed:
        return 1
    if args.fail_on_skip and skipped:
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())
