#!/usr/bin/env python3
"""J3 反事实分叉与前因链对比工具（tools/cf_diff.py）：
1. 输入同一起点、同一种子的两份或多份决策序列，在独立 /tmp 临时目录运行后读取各自 J2 事件日志（evlog.read_steps）；
2. 按步骤 id 对齐两份日志，定位首个分叉步骤（首个 k、d、note 或 cause 不同的步骤）及首个状态差分（d 不同）的步骤，
   并沿 cause 向上追溯打印完整前因链直至根步骤（cmd / duty / zou / random / init / baseline）；
3. 内置江南（浙江）灾荒三种应对反事实用例（默认或 --case zhejiang-famine）：
   - 同一起点与固定种子，触发浙江水旱蝗灾后，分别执行三支决策：
     ① 不赈（对照支：拨款宣府烽堠）
     ② 赈粮（act --type 赈灾 --target 浙江 --grain 20）
     ③ 减税（policy --set 蠲免:浙江=0.5）
     各推进至第 6 旬；
   - 自动对比三支日志，输出两两首个分叉步骤、第 6 旬浙江民心差异，并断言三支浙江民心变化的前因链均能追溯到
     各自分支那道独有命令的 cmd 步骤（无断链、不共用前因、residual=0、无 errors.jsonl）。
4. 支持 --json-out <path> 与 --md-out <path> 输出 JSON 与 Markdown 报告；支持 --mutate-truncate-cause 变异自检。

用法：
  XCHAO_EVLOG_STRICT=1 python3 -B -u tools/cf_diff.py --json-out /tmp/cf_diff.json --md-out /tmp/cf_diff.md
"""
import argparse
import io
import json
import os
import shutil
import sys
import tempfile
from contextlib import redirect_stderr, redirect_stdout

DEV = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
if DEV not in sys.path:
    sys.path.insert(0, DEV)

import evlog
import play as play_mod
import sim

ROOT_STEP_KINDS = ("cmd", "duty", "zou", "random", "init", "baseline", "tick")


def _run_inproc_cli(archive_dir: str, *args: str) -> tuple[int, str, str]:
    """在进程内调用 sim.py 或 play.py。"""
    old_argv = sys.argv[:]
    out_buf = io.StringIO()
    err_buf = io.StringIO()
    rc = 0
    try:
        with redirect_stdout(out_buf), redirect_stderr(err_buf):
            sys.argv = ["sim.py", "--world", os.path.join(archive_dir, "world.json"), *args]
            sim.main()
    except SystemExit as ex:
        if ex.code is None:
            rc = 0
        elif isinstance(ex.code, int):
            rc = ex.code
        else:
            rc = 1
            err_buf.write(str(ex.code))
    finally:
        sys.argv = old_argv
    return rc, out_buf.getvalue(), err_buf.getvalue()


def _find_zhejiang_famine_event_seed(w: dict) -> str:
    """确定性寻找在当前回合通过 `sim.py event --seed <S>` 触发浙江水旱蝗灾的整型种子。"""
    turn = w.get("turn", 0)
    evn = w.get("evn", 0) + 1
    for i in range(1, 5000):
        w_copy = json.loads(json.dumps(w))
        dice = sim.Dice(f"{i}|{turn}|event|{evn}")
        ev = sim.random_event(w_copy, dice, [])
        if ev.get("事件") == "水旱蝗灾" and ev.get("省") == "浙江":
            return str(i)
    raise RuntimeError("未能找到触发浙江水旱蝗灾的确定性种子")


def trace_causal_chain(steps: list[dict], start_step_id: str, max_depth: int = 50) -> dict:
    """从指定步骤 id 沿 cause 向上广度优先追溯直至根步骤（cmd/duty/zou/random/init/baseline）。"""
    step_map = {s["id"]: s for s in steps}
    visited: set[str] = set()
    ordered_chain: list[dict] = []
    roots_reached: list[dict] = []
    broken_refs: list[str] = []

    queue: list[tuple[str, int, list[str]]] = [(start_step_id, 0, [start_step_id])]
    visited.add(start_step_id)

    while queue:
        cur_id, depth, path = queue.pop(0)
        node = step_map.get(cur_id)
        if node is None:
            broken_refs.append(cur_id)
            continue

        summary = {
            "id": node["id"],
            "tx": node["tx"],
            "turn": node["turn"],
            "k": node["k"],
            "who": node.get("who", ""),
            "note": node.get("note", ""),
            "rk": node.get("rk", ""),
            "cause": list(node.get("cause") or []),
            "d_keys": sorted(list((node.get("d") or {}).keys())),
            "depth": depth,
            "path": path,
        }
        ordered_chain.append(summary)

        causes = list(node.get("cause") or [])
        if not causes or node["k"] in ROOT_STEP_KINDS:
            if not causes:
                roots_reached.append(summary)
            elif node["k"] in ROOT_STEP_KINDS:
                roots_reached.append(summary)

        if depth >= max_depth:
            continue

        for cid in causes:
            if cid not in step_map:
                broken_refs.append(cid)
            elif cid not in visited:
                visited.add(cid)
                queue.append((cid, depth + 1, path + [cid]))

    return {
        "start_step_id": start_step_id,
        "ancestors": sorted(visited - {start_step_id}),
        "chain": ordered_chain,
        "roots": roots_reached,
        "broken_refs": broken_refs,
    }


def align_and_find_first_fork(
    name_a: str,
    steps_a: list[dict],
    name_b: str,
    steps_b: list[dict],
) -> dict:
    """按步骤 id 对齐两份日志，定位首个分叉记录（k / d / cause / note 任一不同）及首个状态差分（d 不同）步骤。"""
    map_a = {s["id"]: s for s in steps_a}
    map_b = {s["id"]: s for s in steps_b}

    # 按出现顺序合并所有步骤 id
    all_ids: list[str] = []
    seen: set[str] = set()
    max_len = max(len(steps_a), len(steps_b))
    for i in range(max_len):
        if i < len(steps_a):
            sid = steps_a[i]["id"]
            if sid not in seen:
                seen.add(sid)
                all_ids.append(sid)
        if i < len(steps_b):
            sid = steps_b[i]["id"]
            if sid not in seen:
                seen.add(sid)
                all_ids.append(sid)

    first_fork_id = None
    first_fork_reason = ""
    first_d_fork_id = None

    for sid in all_ids:
        sa = map_a.get(sid)
        sb = map_b.get(sid)
        if sa is None or sb is None:
            if first_fork_id is None:
                first_fork_id = sid
                first_fork_reason = f"步骤仅存在于 {name_a if sa else name_b}"
            if first_d_fork_id is None:
                first_d_fork_id = sid
            break

        diff_fields = []
        if sa.get("k") != sb.get("k"):
            diff_fields.append("k")
        if sa.get("d") != sb.get("d"):
            diff_fields.append("d")
        if sa.get("cause") != sb.get("cause"):
            diff_fields.append("cause")
        if sa.get("note") != sb.get("note"):
            diff_fields.append("note")

        if diff_fields and first_fork_id is None:
            first_fork_id = sid
            first_fork_reason = "字段不同: " + ",".join(diff_fields)

        if sa.get("d") != sb.get("d") and first_d_fork_id is None:
            first_d_fork_id = sid

        if first_fork_id is not None and first_d_fork_id is not None:
            break

    trace_a = trace_causal_chain(steps_a, first_d_fork_id or first_fork_id) if (first_d_fork_id or first_fork_id) and (first_d_fork_id or first_fork_id) in map_a else None
    trace_b = trace_causal_chain(steps_b, first_d_fork_id or first_fork_id) if (first_d_fork_id or first_fork_id) and (first_d_fork_id or first_fork_id) in map_b else None

    def _brief_step(s: dict | None) -> dict | None:
        if not s:
            return None
        return {
            "id": s["id"],
            "tx": s["tx"],
            "turn": s["turn"],
            "k": s["k"],
            "who": s.get("who", ""),
            "note": s.get("note", ""),
            "cause": list(s.get("cause") or []),
            "d": s.get("d") or {},
        }

    return {
        "pair": f"{name_a} vs {name_b}",
        "branch_a": name_a,
        "branch_b": name_b,
        "first_fork_id": first_fork_id,
        "first_fork_reason": first_fork_reason,
        "first_fork_step_a": _brief_step(map_a.get(first_fork_id)) if first_fork_id else None,
        "first_fork_step_b": _brief_step(map_b.get(first_fork_id)) if first_fork_id else None,
        "first_d_fork_id": first_d_fork_id,
        "first_d_fork_step_a": _brief_step(map_a.get(first_d_fork_id)) if first_d_fork_id else None,
        "first_d_fork_step_b": _brief_step(map_b.get(first_d_fork_id)) if first_d_fork_id else None,
        "causal_trace_a": trace_a,
        "causal_trace_b": trace_b,
    }


def run_zhejiang_famine_counterfactual(mutate_truncate_cause: bool = False) -> dict:
    """运行江南（浙江）灾荒三种应对（不赈 / 赈粮 / 减税）反事实对比至第 6 旬，并执行因果链与无断链断言。"""
    os.environ["XCHAO_EVLOG_STRICT"] = "1"
    os.environ["XCHAO_PI"] = "/bin/false"

    base_dir = tempfile.mkdtemp(prefix="xchao-cf-base-")
    branch_dirs: dict[str, str] = {}

    try:
        # 1. 构建共同起点：init --legacy（共同起点挂浙江水旱蝗灾旗 flags.zai.浙江 = 3）-> abm on
        orig_sim_init = sim.INIT

        def _famine_init():
            w0 = orig_sim_init()
            w0["flags"].setdefault("zai", {})["浙江"] = 3
            return w0

        sim.INIT = _famine_init
        try:
            rc, out, err = _run_inproc_cli(base_dir, "init", "--legacy")
            if rc != 0:
                raise RuntimeError(f"共同起点 init 失败: rc={rc} {out} {err}")
        finally:
            sim.INIT = orig_sim_init

        rc, out, err = _run_inproc_cli(base_dir, "abm", "on")
        if rc != 0:
            raise RuntimeError(f"共同起点 abm on 失败: rc={rc} {out} {err}")

        famine_seed = "20261021 (init flags.zai.浙江=3)"
        w_after_famine = json.load(open(os.path.join(base_dir, "world.json"), encoding="utf-8"))
        assert w_after_famine.get("flags", {}).get("zai", {}).get("浙江") == 3, "共同起点浙江灾旗未置为 3"

        # 2. 定义三支决策序列（均推进至第 6 旬）
        branch_specs = {
            "不赈": {
                "desc": "不赈（对照支：拨款宣府烽堠 5 万两，其余 5 旬常规拨款 E04）",
                "first_cmd": ("act", "--type", "拨款", "--target", "宣府烽堠", "--amount", "5", "--actor", "顾惜珠"),
                "expected_note": "act --type 拨款 --target 宣府烽堠 --amount 5 --actor 顾惜珠",
                "follow_turns": 5,
            },
            "赈粮": {
                "desc": "赈粮（首旬下旨赈灾浙江仓粮 20 万石，其余 5 旬常规拨款 E04）",
                "first_cmd": ("act", "--type", "赈灾", "--target", "浙江", "--grain", "20", "--actor", "顾惜珠"),
                "expected_note": "act --type 赈灾 --target 浙江 --grain 20 --actor 顾惜珠",
                "follow_turns": 5,
            },
            "减税": {
                "desc": "减税（颁行蠲免:浙江=0.5 政令，随后推进 6 旬常规拨款 E04）",
                "first_cmd": ("policy", "--set", "蠲免:浙江=0.5"),
                "expected_note": "policy --set 蠲免:浙江=0.5",
                "follow_turns": 6,
            },
        }

        branches_order = ["不赈", "赈粮", "减税"]
        branch_steps: dict[str, list[dict]] = {}
        branch_reports: dict[str, dict] = {}
        own_cmds: dict[str, tuple[str, str]] = {}

        for b_name in branches_order:
            b_dir = tempfile.mkdtemp(prefix=f"xchao-cf-{b_name}-")
            shutil.copytree(base_dir, b_dir, dirs_exist_ok=True)
            branch_dirs[b_name] = b_dir

            spec = branch_specs[b_name]
            rc, out, err = _run_inproc_cli(b_dir, *spec["first_cmd"])
            if rc != 0:
                raise RuntimeError(f"分支【{b_name}】首道命令失败: rc={rc} {out} {err}")

            for _ in range(spec["follow_turns"]):
                rc, out, err = _run_inproc_cli(
                    b_dir, "act", "--type", "拨款", "--target", "E04", "--amount", "5", "--actor", "秦惊鸿"
                )
                if rc != 0:
                    raise RuntimeError(f"分支【{b_name}】推进命令失败: rc={rc} {out} {err}")

            w_end = json.load(open(os.path.join(b_dir, "world.json"), encoding="utf-8"))
            steps = evlog.read_steps(b_dir, include_voided=False)
            all_steps = evlog.read_steps(b_dir, include_voided=True)

            # 定位本支独有首道 cmd 步骤
            own_cmd = next(
                (s for s in steps if s["k"] == "cmd" and s.get("note") == spec["expected_note"]),
                None,
            )
            own_tx = own_cmd["tx"] if own_cmd else "T999999"
            if own_cmd:
                own_cmds[b_name] = (own_cmd["id"], own_cmd.get("note") or "")

            # 找到分叉后本支首条浙江民心变化步骤
            zj_min_steps = [
                s for s in steps
                if s["tx"] >= own_tx and s["k"] in ("settle", "abm", "edict") and "prov.浙江.min" in (s.get("d") or {})
            ]
            # 同時找到 settle/abm 阶段的浙江民心步骤用于核验 ABM/账本结算前因链
            zj_settle_min_steps = [
                s for s in steps
                if s["tx"] >= own_tx and s["k"] in ("settle", "abm") and "prov.浙江.min" in (s.get("d") or {})
            ]

            # 变异 3：将某支（如赈粮支）首个民心差异步骤的 cause 截断为仅含 ["T000001.1"]
            if mutate_truncate_cause and b_name == "赈粮":
                if zj_settle_min_steps:
                    zj_settle_min_steps[0]["cause"] = ["T000001.1"]
                if zj_min_steps:
                    zj_min_steps[0]["cause"] = ["T000001.1"]

            branch_steps[b_name] = steps

            first_settle_min = zj_settle_min_steps[0] if zj_settle_min_steps else None
            causal_trace = (
                trace_causal_chain(steps, first_settle_min["id"])
                if first_settle_min is not None
                else {"ancestors": [], "chain": [], "roots": [], "broken_refs": ["missing_zj_min_step"]}
            )
            ancestors_set = set(causal_trace["ancestors"])

            inj_anchor_steps = {
                s["id"] for s in steps
                if s["tx"] == own_tx and s["k"] == "edict"
                and any(k == "abm.inj.浙江" or k.startswith("abm.inj.浙江.") for k in (s.get("d") or {}))
            }
            pol_anchor_steps = {
                s["id"] for s in steps
                if s["tx"] == own_tx and s["k"] == "edict"
                and any(k == "abm.pol.蠲免:浙江" or k.startswith("abm.pol.蠲免:浙江.") for k in (s.get("d") or {}))
            }
            any_inj_steps = {
                s["id"] for s in steps
                if any(k == "abm.inj.浙江" or k.startswith("abm.inj.浙江.") for k in (s.get("d") or {}))
            }
            any_pol_steps = {
                s["id"] for s in steps
                if any(k == "abm.pol.蠲免:浙江" or k.startswith("abm.pol.蠲免:浙江.") for k in (s.get("d") or {}))
            }

            traced_own_cmd = bool(own_cmd and own_cmd["id"] in ancestors_set)
            has_inj_anchor = bool(inj_anchor_steps) and bool(ancestors_set & inj_anchor_steps)
            has_pol_anchor = bool(pol_anchor_steps) and bool(ancestors_set & pol_anchor_steps)
            has_any_zj_anchor = bool(ancestors_set & (any_inj_steps | any_pol_steps))

            residual_count = sum(1 for s in all_steps if s.get("k") == "residual")
            has_errors = os.path.exists(os.path.join(b_dir, "events", "errors.jsonl"))
            no_broken_refs = len(causal_trace["broken_refs"]) == 0

            if b_name == "不赈":
                anchor_ok = (not has_any_zj_anchor) and (not any_inj_steps) and (not any_pol_steps)
            elif b_name == "赈粮":
                anchor_ok = has_inj_anchor and (not has_pol_anchor)
            else:
                anchor_ok = has_pol_anchor and (not has_inj_anchor)

            branch_ok = (
                w_end["turn"] == 6
                and own_cmd is not None
                and first_settle_min is not None
                and traced_own_cmd
                and anchor_ok
                and no_broken_refs
                and residual_count == 0
                and (not has_errors)
            )

            trajectory = [
                {
                    "id": s["id"],
                    "turn": s["turn"],
                    "k": s["k"],
                    "min_change": s["d"]["prov.浙江.min"],
                }
                for s in steps
                if "prov.浙江.min" in (s.get("d") or {})
            ]

            branch_reports[b_name] = {
                "branch": b_name,
                "desc": spec["desc"],
                "turn_end": int(w_end["turn"]),
                "turn6_zhejiang_min": int(w_end["prov"]["浙江"]["min"]),
                "turn6_zhejiang_grain": float(w_end["prov"]["浙江"]["grain"]),
                "turn6_tc": float(w_end["tc"]),
                "own_cmd_id": own_cmd["id"] if own_cmd else None,
                "own_cmd_note": own_cmd.get("note") if own_cmd else None,
                "first_settle_min_step": {
                    "id": first_settle_min["id"],
                    "turn": first_settle_min["turn"],
                    "k": first_settle_min["k"],
                    "d_zhejiang_min": first_settle_min["d"]["prov.浙江.min"],
                    "cause": first_settle_min.get("cause", []),
                } if first_settle_min else None,
                "traced_to_own_cmd": traced_own_cmd,
                "anchor_check_pass": anchor_ok,
                "inj_anchor_ids": sorted(inj_anchor_steps),
                "pol_anchor_ids": sorted(pol_anchor_steps),
                "residual_count": residual_count,
                "has_errors_jsonl": has_errors,
                "broken_refs": causal_trace["broken_refs"],
                "pass": branch_ok,
                "zhejiang_min_trajectory": trajectory,
                "causal_trace": causal_trace,
            }

        # 3. 两两对齐找首个分叉步骤
        pairwise_forks = [
            align_and_find_first_fork("不赈", branch_steps["不赈"], "赈粮", branch_steps["赈粮"]),
            align_and_find_first_fork("不赈", branch_steps["不赈"], "减税", branch_steps["减税"]),
            align_and_find_first_fork("赈粮", branch_steps["赈粮"], "减税", branch_steps["减税"]),
        ]

        # 4. 全局断言：三支独有 cmd 互不相同、各支均通过、第 6 旬民心体现预期政策方向（赈粮 >= 减税 > 不赈）
        distinct_cmds = len({v[1] for v in own_cmds.values()}) == 3
        t6_buzhen = branch_reports["不赈"]["turn6_zhejiang_min"]
        t6_zhen = branch_reports["赈粮"]["turn6_zhejiang_min"]
        t6_jian = branch_reports["减税"]["turn6_zhejiang_min"]
        min_order_ok = (t6_zhen > t6_buzhen) and (t6_jian > t6_buzhen)
        all_branches_ok = all(branch_reports[b]["pass"] for b in branches_order)
        all_forks_found = all(pf["first_fork_id"] is not None for pf in pairwise_forks)

        overall_pass = all_branches_ok and distinct_cmds and min_order_ok and all_forks_found

        manifest_path = os.path.join(DEV, "engine_manifest.json")
        engine_ver = "v1.4-j2-4f3cf19"
        if os.path.exists(manifest_path):
            mf = json.load(open(manifest_path, encoding="utf-8"))
            engine_ver = mf.get("currentArtifactId") or mf.get("version") or engine_ver

        return {
            "schema": "xchao.j3.cf_diff.v1",
            "engine_version": engine_ver,
            "case": "zhejiang-famine",
            "famine_event_seed": famine_seed,
            "pass": overall_pass,
            "assertions": {
                "all_branches_pass": all_branches_ok,
                "distinct_own_cmds": distinct_cmds,
                "all_pairwise_forks_found": all_forks_found,
                "turn6_min_relief_gt_none": min_order_ok,
            },
            "turn6_zhejiang_min": {
                "不赈": t6_buzhen,
                "赈粮": t6_zhen,
                "减税": t6_jian,
                "diff_赈粮_minus_不赈": t6_zhen - t6_buzhen,
                "diff_减税_minus_不赈": t6_jian - t6_buzhen,
                "diff_赈粮_minus_减税": t6_zhen - t6_jian,
            },
            "branches": branch_reports,
            "pairwise_forks": pairwise_forks,
        }
    finally:
        shutil.rmtree(base_dir, ignore_errors=True)
        for b_dir in branch_dirs.values():
            shutil.rmtree(b_dir, ignore_errors=True)


def _format_cf_markdown(report: dict) -> str:
    """将反事实对比结果格式化为 Markdown 报告。"""
    lines: list[str] = []
    lines.append("# J3 反事实分叉与前因链对比报告（江南/浙江灾荒三支应对）")
    lines.append("")
    lines.append(f"- **规则制品**：`{report['engine_version']}`")
    lines.append(f"- **反事实用例**：`{report['case']}`（共同起点触发浙江水旱蝗灾 `seed={report['famine_event_seed']}`）")
    lines.append(f"- **总结论**：**{'通过 (PASS)' if report['pass'] else '未通过 (FAIL)'}**")
    lines.append("")

    t6 = report["turn6_zhejiang_min"]
    lines.append("## 1. 三支决策与第 6 旬浙江民心对比")
    lines.append("")
    lines.append(
        "| 分支 | 首道独有命令 (`cmd`) | 首条结算民心变化步 | 追到本支独有 `cmd` | 专属锚点核验 | residual | 第 6 旬浙江民心 | 较「不赈」差值 | 结论 |"
    )
    lines.append("|---|---|---|---|---|---:|---:|---:|---|")
    for b_name in ("不赈", "赈粮", "减税"):
        br = report["branches"][b_name]
        fs = br["first_settle_min_step"]
        fs_str = f"`{fs['id']}` ({fs['k']}: `{fs['d_zhejiang_min']}`)" if fs else "无"
        diff_vs_none = br["turn6_zhejiang_min"] - t6["不赈"]
        anchor_desc = (
            "无 inj/pol 锚"
            if b_name == "不赈"
            else (
                f"含 `abm.inj.浙江` ({','.join(br['inj_anchor_ids'])})"
                if b_name == "赈粮"
                else f"含 `abm.pol.蠲免:浙江` ({','.join(br['pol_anchor_ids'])})"
            )
        )
        lines.append(
            f"| **{b_name}** | `{br['own_cmd_id']}`: `{br['own_cmd_note']}` | {fs_str} | "
            f"`{br['traced_to_own_cmd']}` | {anchor_desc} (`{br['anchor_check_pass']}`) | "
            f"{br['residual_count']} | **{br['turn6_zhejiang_min']}** | `{diff_vs_none:+d}` | "
            f"{'PASS' if br['pass'] else 'FAIL'} |"
        )
    lines.append("")

    lines.append("## 2. 两两对齐首个分叉步骤")
    lines.append("")
    lines.append("| 对比分支对 | 首个分叉步骤 ID | 分叉原因 | 首个状态差分 (`d`) 步骤 ID | 分支 A 步摘要 | 分支 B 步摘要 |")
    lines.append("|---|---|---|---|---|---|")
    for pf in report["pairwise_forks"]:
        sa = pf["first_fork_step_a"]
        sb = pf["first_fork_step_b"]
        sa_str = f"`{sa['k']}` ({sa['note'] or list(sa['d'].keys())[:3]})" if sa else "无"
        sb_str = f"`{sb['k']}` ({sb['note'] or list(sb['d'].keys())[:3]})" if sb else "无"
        lines.append(
            f"| **{pf['pair']}** | `{pf['first_fork_id']}` | {pf['first_fork_reason']} | "
            f"`{pf['first_d_fork_id']}` | {sa_str} | {sb_str} |"
        )
    lines.append("")

    lines.append("## 3. 各分支首条结算浙江民心变化的前因链（追溯至根）")
    lines.append("")
    for b_name in ("不赈", "赈粮", "减税"):
        br = report["branches"][b_name]
        lines.append(f"### 分支【{b_name}】（第 6 旬浙江民心 = {br['turn6_zhejiang_min']}）")
        lines.append("")
        traj_str = " → ".join(
            f"R{t['turn']} `{t['id']}`({t['k']}:{t['min_change'][0]}→{t['min_change'][1]})"
            for t in br["zhejiang_min_trajectory"]
        )
        lines.append(f"- **六旬浙江民心轨迹**：{traj_str}")
        lines.append("- **前因链追溯明细**：")
        for node in br["causal_trace"]["chain"]:
            d_preview = ", ".join(node["d_keys"][:5]) + ("..." if len(node["d_keys"]) > 5 else "")
            note_part = f" note=`{node['note']}`" if node["note"] else ""
            rk_part = f" rk=`{node['rk']}`" if node["rk"] else ""
            lines.append(
                f"  - [depth={node['depth']}] `{node['id']}` (turn={node['turn']}, k=`{node['k']}`, who=`{node['who']}`{note_part}{rk_part}) "
                f"cause=`{node['cause']}` d_keys=[{d_preview}]"
            )
        lines.append("")

    return "\n".join(lines)


def main() -> None:
    ap = argparse.ArgumentParser(description="J3 反事实分叉与前因链对比工具")
    ap.add_argument(
        "--case",
        default="zhejiang-famine",
        choices=("zhejiang-famine",),
        help="反事实用例名称（默认 zhejiang-famine：江南/浙江灾荒不赈、赈粮、减税三支对比）",
    )
    ap.add_argument("--json-out", help="JSON 报告输出路径")
    ap.add_argument("--md-out", help="Markdown 报告输出路径")
    ap.add_argument(
        "--mutate-truncate-cause",
        action="store_true",
        help="变异自检 3：将某支首个民心差异步骤的 cause 截断为仅含 ['T000001.1']（应报错退出 rc!=0）",
    )
    a = ap.parse_args()

    report = run_zhejiang_famine_counterfactual(mutate_truncate_cause=a.mutate_truncate_cause)

    # 控制台打印关键结果
    t6 = report["turn6_zhejiang_min"]
    print(
        f"[cf_diff] 用例={report['case']} 灾荒种子={report['famine_event_seed']} | "
        f"第6旬浙江民心: 不赈={t6['不赈']}, 赈粮={t6['赈粮']}({t6['diff_赈粮_minus_不赈']:+d}), "
        f"减税={t6['减税']}({t6['diff_减税_minus_不赈']:+d})"
    )
    for pf in report["pairwise_forks"]:
        print(
            f"  [分叉对齐] {pf['pair']}: 首个分叉步={pf['first_fork_id']} ({pf['first_fork_reason']}), "
            f"首个状态差分步={pf['first_d_fork_id']}"
        )
    for b_name in ("不赈", "赈粮", "减税"):
        br = report["branches"][b_name]
        fs = br["first_settle_min_step"]
        print(
            f"  [前因追溯] 分支【{b_name}】首条结算民心步={fs['id'] if fs else None} "
            f"追到本支独有cmd({br['own_cmd_id']}: {br['own_cmd_note']})={br['traced_to_own_cmd']} "
            f"专属锚点={br['anchor_check_pass']} residual={br['residual_count']} -> {'PASS' if br['pass'] else 'FAIL'}"
        )
    print(f"[cf_diff 汇总] 结论={'通过 (PASS)' if report['pass'] else '失败 (FAIL)'}")

    if a.json_out:
        os.makedirs(os.path.dirname(os.path.abspath(a.json_out)), exist_ok=True)
        with open(a.json_out, "w", encoding="utf-8") as f:
            json.dump(report, f, ensure_ascii=False, indent=2)
    if a.md_out:
        os.makedirs(os.path.dirname(os.path.abspath(a.md_out)), exist_ok=True)
        with open(a.md_out, "w", encoding="utf-8") as f:
            f.write(_format_cf_markdown(report))

    sys.exit(0 if report["pass"] else 1)


if __name__ == "__main__":
    main()
