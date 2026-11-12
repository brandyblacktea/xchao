#!/usr/bin/env python3
"""第二轮返修的负例：每次只在独立临时副本删关键逻辑，核对真实失败状态。"""
from pathlib import Path
import os
import shutil
import subprocess
import sys
import tempfile

ROOT = Path(__file__).resolve().parents[1]


def run_case(name, file, before, after, body, marker, expected=1):
    """副本运行真实检查；失败必须包含对应断言，语法错误不能算变红。"""
    with tempfile.TemporaryDirectory(prefix="j2_返修变异_") as tmp:
        dst = Path(tmp)
        files = subprocess.check_output(["git", "ls-files", "-z"], cwd=ROOT).decode().split("\0")
        for rel in files:
            if rel and (ROOT / rel).is_file():
                (dst / rel).parent.mkdir(parents=True, exist_ok=True)
                shutil.copy2(ROOT / rel, dst / rel)
        path = dst / file
        source = path.read_text()
        assert source.count(before) == 1, (name, "变异目标必须唯一")
        path.write_text(source.replace(before, after))
        code = "import tools.j2_checks as c\n" + body + "\nraise SystemExit(0 if c.ok_all else 1)\n"
        out = subprocess.run([sys.executable, "-B", "-u", "-c", code], cwd=dst,
                             env=dict(os.environ, XCHAO_EVLOG_STRICT="1", PYTHONDONTWRITEBYTECODE="1"),
                             capture_output=True, text=True)
        print("\n[%s] rc=%d\n%s%s" % (name, out.returncode, out.stdout, out.stderr), flush=True)
        passed = out.returncode == expected and marker in out.stdout
        print("【%s】%s" % ("符合预期" if passed else "失败", name), flush=True)
        return passed


def main():
    results = []
    results.append(run_case(
        "删除 STRICT 子进程传递", "tools/golden/harness.py",
        '                env["XCHAO_EVLOG_STRICT"] = "1"', '                pass',
        "c.check_function_strict_env()", "✗ function 真实引擎子进程收到 STRICT=1：[None]"))
    results.append(run_case(
        "恢复取最大 prev", "evlog.py", '            source = init_entry.get("prev_events")',
        '            source = "prev-%d" % _prev_seqs(ev_dir)[-1]',
        "c.check_repeated_init_undo()", "✗ 撤销第一次重开：锚表完整恢复"))
    results.append(run_case(
        "删除 init 恢复来源传递", "sim.py", 'is_init=True, prev_events=prev_events', 'is_init=True',
        "c.check_repeated_init_undo()", "✗ 撤销第二次重开：锚表完整恢复"))
    results.append(run_case(
        "删除最初两旬 settle 的注入与政令前因", "evlog.py",
        '                    c = list(_TX["anchors"].values())',
        '                    c = [v for k, v in _TX["anchors"].items() if not (self.w.get("turn") <= 1 and k.startswith(("abm.inj.", "abm.pol.")))]',
        "c.check_5_broken_chain()", "✗ 分支【赈粮】完整通过条件"))

    first_only = '''original = c.evlog.read_steps
def cut_first(*args, **kwargs):
    steps = original(*args, **kwargs)
    first = next((s for s in steps if s["k"] in ("settle", "abm") and "prov.浙江.min" in s.get("d", {})), None)
    if first:
        first["cause"] = [steps[0]["id"]]
        # 构造后续仍有独立合法前因的负例，避免后续也断链掩盖“并集”闸的缺陷。
        own = next(s for s in steps if s.get("note") in (
            "act --type 拨款 --target 宣府烽堠 --amount 5 --actor 顾惜珠",
            "act --type 赈灾 --target 浙江 --grain 20 --actor 顾惜珠",
            "policy --set 蠲免:浙江=0.5"))
        later = [s for s in steps if s["k"] in ("settle", "abm") and "prov.浙江.min" in s.get("d", {})][-1]
        later["cause"] = list(later.get("cause", [])) + [own["id"]] + [
            s["id"] for s in steps if s["tx"] == own["tx"] and s["k"] == "edict"]
    return steps
c.evlog.read_steps = cut_first
c.check_5_broken_chain()'''
    selection = '            all_ancestors = get_ancestors(zj_min_steps[0]["id"]) if zj_min_steps else set()'
    results.append(run_case(
        "首条民心断链而后续有独立前因的负例", "tools/j2_checks.py", selection, selection + '  # 首条负例对照',
        first_only, "✗ 分支【赈粮】完整通过条件"))
    results.append(run_case(
        "删除首条限制恢复六旬并集会漏过断链", "tools/j2_checks.py", selection,
        '            all_ancestors = set().union(*(get_ancestors(s["id"]) for s in zj_min_steps))',
        first_only, "[检查 5 第 6 旬浙江民心]", expected=0))

    # 仅给不赈支放一条无关政令记录：前因仍正确，只有完整否定条件应拒绝。
    negative = '''original = c.evlog.read_steps
def extra_policy(*args, **kwargs):
    steps = original(*args, **kwargs)
    if any(s.get("note") == "act --type 拨款 --target 宣府烽堠 --amount 5 --actor 顾惜珠" for s in steps):
        steps.append({"id":"T999999.1", "tx":"T999999", "k":"edict", "d":{"abm.pol.蠲免:浙江":[None, {}]}})
    return steps
c.evlog.read_steps = extra_policy
c.check_5_broken_chain()'''
    # 正向对照不改语义，确认负例本来会进入失败状态。
    results.append(run_case(
        "完整分支否定条件负例", "tools/j2_checks.py", '            chk(branch_pass[b_name], "分支【%s】完整通过条件（含否定条件）" % b_name)',
        '            chk(branch_pass[b_name], "分支【%s】完整通过条件（含否定条件）" % b_name)  # 负例对照',
        negative, "✗ 分支【不赈】完整通过条件"))
    results.append(run_case(
        "删除完整分支失败闸后负例被漏过", "tools/j2_checks.py", '            chk(branch_pass[b_name], "分支【%s】完整通过条件（含否定条件）" % b_name)',
        '            pass', negative, "[检查 5 第 6 旬浙江民心]", expected=0))
    print("\n返修负例与变异：%d/%d 符合预期" % (sum(results), len(results)))
    return 0 if all(results) else 1


if __name__ == "__main__":
    sys.exit(main())
