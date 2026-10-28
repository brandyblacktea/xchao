#!/usr/bin/env python3
"""文本层差分：Python `play.py` ⇄ TS `src/text/`，同一批固定输入比结果。

工单 §1.1 把这条列为**本期验收的硬条件**：文本层移植到 TS 之后，`validate` /
`digest` / `bad_numbers` / `misplaced` / 各 `*_argv` 在固定输入上必须与 Python 一致。
不调模型，故 CI 里能跑。

口径照 W2 建好的那套（工单 §1.1 补注）：
- 沙盒走 `harness.tempdir()` / `harness.clean_sandbox()`（后者有 realpath 包含性检查）。
- 子进程走 `harness._direct_env()` 的口径（`PYTHONHASHSEED=0`、`TZ=Asia/Shanghai`、剔除凭据）。
- 差异逐字段列，不只是一个 true/false。
- 跑不了的（没有 npx、缺 node_modules）**显式 SKIP 并说明原因**，不得静默通过。

    python3 tools/golden/text_diff.py            # 全套
    python3 tools/golden/text_diff.py --keep     # 保留沙盒复盘
"""

from __future__ import annotations

import argparse
import json
import os
import shutil
import subprocess
import sys

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))

import harness  # noqa: E402

ROOT = harness.ROOT


# ── 素材 ────────────────────────────────────────────────────────

def scenario_edicts() -> list[str]:
    """`tools/play_test.py` 的 8 道旨意，加 `s1_checks` / `q1_checks` 里的句式与快路径样本。"""
    return [
        # play_test.py 的 E 列表
        "拨银三十万两修宣府烽堠",
        "北直隶春荒，着户部发银十万两、粮十万石赈济",
        "着温若兰速查马价银案，务得实情",
        "宗藩作乱，命兵部发京营两万平之，给饷四万两",
        "国势如何",
        "收回成命",
        "朕欲开海通商，再选秀女充实后宫",
        "那件事速速办了",
        # 赏赐 / 募乡兵 / 乡兵出兵 / 人事 / 注资
        "赏秦惊鸿五十两",
        "从内帑赏顾惜珠银三十两",
        "赏赐宣大将士一万两，出太仓",
        "募浙江乡兵三万",
        "招募浙闽乡兵三万人，出内帑",
        "募浙兵30000人",
        "于浙江募乡兵3万",
        "以浙江乡兵三万剿倭",
        "着以宣大乡兵两万剿倭，拨饷银四万两",
        "着林知夏接任户部",
        "户部由林知夏接任",
        "罢顾惜珠，着林知夏接任",
        "内帑注资总会十万两",
        "从内帑拨五万两注入总会",
    ]


def settlement_payloads() -> list[dict]:
    """真跑出来的结算 JSON：`ref/live_world.json` 上依次下几种旨意，取 stdout。

    用真结算而不是手搓 JSON——手搓的字段组合覆盖不到 `digest` 的那些分支
    （`主项` / `必发` / `政令在行` / `月账` / `赏赐只记账` 等）。
    """
    workdir = harness.tempdir("textdiff-")
    try:
        harness.prepare_case("legacy", workdir)
        runner = harness.DirectRunner(workdir)
        cmds = [
            ["act", "--type", "拨款", "--target", "E04", "--amount", "30", "--actor", "秦惊鸿"],
            ["act", "--type", "查案", "--target", "E01", "--actor", "温若兰", "--note", "速查"],
            ["act", "--type", "赈灾", "--target", "北直隶", "--amount", "10", "--grain", "10", "--actor", "顾惜珠"],
            ["act", "--type", "出兵", "--target", "北虏", "--troops", "2", "--amount", "4", "--actor", "秦惊鸿"],
            ["act", "--type", "任免", "--target", "林婉清", "--mode", "任", "--post", "掌印", "--actor", "沈清漪"],
            ["event", "--seed", "7"],
            ["month"],
        ]
        out = []
        for argv in cmds:
            res = runner.run(argv)
            text = (res["stdout"] or "").strip()
            if text.startswith("{"):
                try:
                    out.append(json.loads(text))
                except ValueError:
                    pass
        return out
    finally:
        harness.clean_sandbox(workdir)


def _cn2num_vectors() -> list[str]:
    return ["三", "十", "十二", "二十", "两", "三十万", "一万二千三百", "五", "零", "百", "千"]


def _cheng_vectors() -> list[int]:
    return list(range(0, 101)) + [-5, 105, 5]


# ── 用例组装 ─────────────────────────────────────────────────────

def build_cases(res_payloads: list[dict]) -> list[dict]:
    cases: list[dict] = []
    seq = [0]

    def add(kind: str, inp: dict) -> None:
        seq[0] += 1
        cases.append({"id": "%s-%03d" % (kind, seq[0]), "kind": kind, "input": inp})

    for t in _cn2num_vectors():
        add("cn2num", {"text": t})
    for v in _cheng_vectors():
        add("cheng", {"value": v})
    for t in ["二成", "八成五", "半成", "十成", "零成七", "五成", "三成"]:
        add("cheng2num", {"text": t})

    for edict in scenario_edicts():
        add("normalize", {"text": edict})
        add("numbers_in", {"text": edict})
        for which in ("STATUS", "UNDO", "CONFIRM", "VETO"):
            add("regex", {"which": which, "text": edict})

    for res in res_payloads:
        raw_json = json.dumps(res, ensure_ascii=False)  # 原样交给 TS 侧：它要保住 40.0 与 40 的区别
        source = raw_json
        tmpl = _py_template(res)

        def add_res(kind: str, extra: dict | None = None) -> None:
            add(kind, {"res": res, "rawJson": raw_json, **(extra or {})})

        add_res("digest")
        add_res("label_values")
        add_res("template_report", {"edict": ""})
        add_res("bad_numbers", {"report": tmpl, "source": source})
        add_res("misplaced", {"report": tmpl})
        add_res("report_problems", {"report": tmpl, "source": source})
        add("strip", {"text": tmpl, "source": source})
        # 好模板之外再喂错数字、错对象，确认两边都能挑出来
        if "太仓" in tmpl:
            bad = tmpl.replace("太仓", "太仓 999.9", 1)
            add_res("bad_numbers", {"report": bad, "source": source})
            add_res("misplaced", {"report": bad})
        for head in ("果", "账"):
            line = next((ln for ln in tmpl.splitlines() if ln.startswith(head)), None)
            if line:
                add("misplaced", {"report": line + "（浙江 88.8）", "res": res})

    view = _view_from_live()
    for edict in scenario_edicts():
        add("fastpath", {"view": view, "text": edict})
    for t in ["三万", "3万", "30000", "三万五千", "12", "0.5万"]:
        add("wan", {"text": t})

    # validate：结构 + 字眼两道关。用例把「模型爱犯的错」都摆上
    meta = _engine_meta()
    for j, edict in VALIDATE_CASES:
        add("validate", {"j": j, "edict": edict, "abm": False, "meta": meta})
        add("validate", {"j": j, "edict": edict, "abm": True, "meta": meta})

    # 提示词：整段文本逐字比（含参数表、在办事项、名册、主办名单）
    for edict in ["拨银三十万两修宣府烽堠", "赏秦惊鸿五十两", "以浙江乡兵三万剿倭"]:
        add("parse_prompt", {"meta": meta, "active": meta["_active"], "edict": edict})
        add("parse_prompt", {"meta": dict(meta, abm=True), "active": meta["_active"], "edict": edict})
    return cases


VALIDATE_CASES: list[tuple[dict, str]] = [
    # 正常
    ({"cmd": "act", "args": {"type": "拨款", "target": "E04", "amount": "30", "actor": "秦惊鸿"}}, "拨银三十万两修宣府烽堠"),
    ({"cmd": "act", "args": {"type": "赈灾", "target": "北直隶", "amount": "10", "grain": "10", "actor": "顾惜珠"}},
     "北直隶春荒，着户部发银十万两、粮十万石赈济"),
    ({"cmd": "status", "args": {}}, "国势如何"),
    ({"cmd": "undo"}, "收回成命"),
    ({"cmd": "reject", "args": {}, "why": "含糊"}, "那件事"),
    # 类别不在册 / 缺主办 / 字眼不符 / 参数不在册 / 值类型错 / 该类不用的参数要丢弃
    ({"cmd": "act", "args": {"type": "营建", "target": "x", "actor": "顾惜珠"}}, "修个园子"),
    ({"cmd": "act", "args": {"type": "拨款", "target": "E04"}}, "拨银三十万两修宣府烽堠"),
    ({"cmd": "act", "args": {"type": "任免", "target": "林婉清", "actor": "沈清漪"}}, "朕欲开海通商"),
    ({"cmd": "act", "args": {"type": "查案", "target": "E01", "actor": "温若兰", "bogus": "1"}}, "着温若兰速查马价银案"),
    ({"cmd": "act", "args": {"type": "查案", "target": "E01", "actor": "温若兰", "amount": True}},
     "着温若兰速查马价银案"),
    ({"cmd": "act", "args": {"type": "任免", "target": "林婉清", "actor": "沈清漪", "mode": "任",
                             "post": "掌印", "troops": "3"}}, "着林婉清任掌印"),
    ({"cmd": "act", "args": {"type": "赏赐", "target": "秦惊鸿", "amount": "0.005"}}, "赏秦惊鸿五十两"),
    ({"cmd": "act", "args": {"type": "募乡兵", "target": "浙江", "troops": "3"}}, "募浙江乡兵三万"),
    # 政令（abm 关时应拒）
    ({"cmd": "policy", "args": {"set": "加派:北直隶=0.1"}}, "加派北直隶三成"),
    ({"cmd": "policy", "args": {"set": "无此政令:北直隶=0.1"}}, "加派北直隶三成"),
    ({"cmd": "policy", "args": {"set": "加派:北直隶=0.1"}}, "把御花园修一修"),
    # 非法形状
    ({"cmd": "bogus"}, "随便"),
    ("not-an-object", "随便"),
]


def _engine_meta() -> dict:
    """引擎吐出的元数据 + 一份在办事项，供提示词用例使用。"""
    sys.path.insert(0, os.path.join(ROOT, "api", "engine"))
    import importlib.util  # noqa: PLC0415

    spec = importlib.util.spec_from_file_location(
        "xchao_engine_meta", os.path.join(ROOT, "api", "engine", "index.py"))
    mod = importlib.util.module_from_spec(spec)
    sys.modules["xchao_engine_meta"] = mod
    spec.loader.exec_module(mod)
    meta = mod.run({"meta_op": True})["meta"]

    w = json.load(open(os.path.join(ROOT, "ref", "live_world.json"), encoding="utf-8"))
    meta["_active"] = [{"id": e["id"], "t": e["t"], "k": e.get("k"), "cost": e.get("cost")}
                       for e in (w.get("active") or [])]
    meta["hasXiang"] = bool(w.get("xiang"))
    meta["abm"] = bool(w.get("abm"))
    return meta
    for t in ["浙闽", "福建", "宣府", "浙江", "京畿", "无此省"]:
        add("prov", {"view": view, "text": t})
    return cases


def _view_from_live() -> dict:
    """从 `ref/live_world.json` 备一份存档摘要，供快路径的 TS 侧使用。

    与 Python `play.py` 的取法一致：无名册键用 `ROSTER` 常量，有名册键用存档。
    """
    w = json.load(open(os.path.join(ROOT, "ref", "live_world.json"), encoding="utf-8"))
    sys.path.insert(0, ROOT)
    import shangci  # noqa: PLC0415
    import sim  # noqa: PLC0415
    import xiangbing  # noqa: PLC0415

    R = sim.roster_map(w)
    groups = shangci.cfg(w, "groups")
    ready = {}
    for pv in (w.get("xiang") or {}).get("units", {}) or {}:
        ready[pv] = xiangbing.ready(w, pv)
    return {
        "hasRoster": "roster" in w,
        "hasZh": bool(w.get("zh")),
        "hasXiang": bool(w.get("xiang")),
        "posts": {n: v[0] for n, v in R.items()},
        "provs": list(w.get("prov") or sim.PROVS),
        "provAlias": dict(xiangbing.ALIAS),
        "groups": dict(groups),
        "rosterGone": list(w.get("roster_gone") or []),
        "xiangReady": ready,
        "xiangDefaultActor": next((k for k, v in R.items() if v[0] == "兵部"), None)
        or (next(iter(R)) if R else None),
    }


def _py_template(res: dict) -> str:
    sys.path.insert(0, ROOT)
    import play  # noqa: PLC0415

    return play.template_report(play.digest(res), "")


# ── Python 侧算值 ────────────────────────────────────────────────

def run_python_side(cases: list[dict], view: dict) -> dict[str, object]:
    sys.path.insert(0, ROOT)
    import play  # noqa: PLC0415

    out: dict[str, object] = {}
    for c in cases:
        i, kind = c["input"], c["kind"]
        try:
            if kind == "cn2num":
                out[c["id"]] = play.cn2num(i["text"])
            elif kind == "cheng":
                out[c["id"]] = play.cheng(i["value"])
            elif kind == "cheng2num":
                out[c["id"]] = play.cheng2num(i["text"])
            elif kind == "normalize":
                out[c["id"]] = play.normalize(i["text"])
            elif kind == "numbers_in":
                out[c["id"]] = sorted(play.numbers_in(i["text"]))
            elif kind == "strip":
                # 排序方式与 TS 一致（长者优先）：play._strip 用 set 遍历，
                # 其次序取决于字符串哈希，不能作为契约来对拍。见 src/text/numbers.ts 的注释。
                out[c["id"]] = py_strip(play, i["text"], i["source"])
            elif kind == "bad_numbers":
                out[c["id"]] = play.bad_numbers(i["report"], i["source"])
            elif kind == "label_values":
                lv = play.label_values(i["res"], play.digest(i["res"]))
                out[c["id"]] = {k: sorted(v) for k, v in sorted(lv.items())}
            elif kind == "misplaced":
                out[c["id"]] = play.misplaced(i["report"], i["res"], play.digest(i["res"]))
            elif kind == "report_problems":
                out[c["id"]] = py_report_problems(play, i["report"], i["res"], i["source"])
            elif kind == "digest":
                out[c["id"]] = play.digest(i["res"])
            elif kind == "template_report":
                out[c["id"]] = play.template_report(play.digest(i["res"]), i["edict"])
            elif kind == "regex":
                rx = {"STATUS": play.STATUS_RE, "UNDO": play.UNDO_RE,
                      "CONFIRM": play.CONFIRM_RE, "VETO": play.VETO_RE}[i["which"]]
                # STATUS_RE 原实现用 match（整句匹配），其余用 search
                out[c["id"]] = bool(rx.match(i["text"])) if i["which"] == "STATUS" else bool(rx.search(i["text"]))
            elif kind == "fastpath":
                out[c["id"]] = py_fastpath(play, view, i["text"])
            elif kind == "wan":
                out[c["id"]] = play._wan(i["text"])
            elif kind == "prov":
                out[c["id"]] = py_prov(view, i["text"])
            elif kind == "validate":
                out[c["id"]] = py_validate(play, i["j"], i["edict"], i["abm"])
            elif kind == "parse_prompt":
                out[c["id"]] = py_parse_prompt(play, i["meta"], i["active"], i["edict"])
            else:
                raise ValueError("未知用例类别：" + kind)
        except Exception as exc:  # noqa: BLE001
            out[c["id"]] = {"__error__": "%s: %s" % (type(exc).__name__, exc)}
    return out


def py_strip(play, text: str, source: str) -> str:
    """与 `play._strip` 等价，但把日期串的替换次序定死（长者优先）。

    `play._strip` 走 `set`，次序随字符串哈希而变；两种次序对数字校验结论相同，
    但不是可移植的契约。TS 侧固定为长者优先，这里照同一口径算，比的才是契约本身。
    """
    import re as _re  # noqa: PLC0415

    dates = sorted(
        set(_re.findall(r"嘉靖[元一二三四五六七八九十]+年[正一二三四五六七八九十]+月[上中下]旬|嘉靖[元一二三四五六七八九十]+年[正一二三四五六七八九十]+月", source)),
        key=lambda d: (-len(d), d),
    )
    t = text
    for d in dates:
        t = t.replace(d, "")
    return _re.sub(r"E\d+", "", _re.sub(r"d(20|100|6)", "d", t))


def py_report_problems(play, report: str, res: dict, source: str) -> dict:
    lines = report.splitlines()
    pn = res.get("状态") == "待票拟" and not all(
        "待内阁票拟、司礼监批红，呈皇上裁定" in "".join(l for l in lines if l.startswith(h))
        for h in ("骰", "待圣裁"))
    return {
        "bad": play.bad_numbers(report, source),
        "mis": play.misplaced(report, res, play.digest(res)),
        "tooLong": len(lines) > 8,
        "pendingMismatch": pn,
    }


def py_fastpath(play, view: dict, text: str) -> dict:
    """复刻 `play.run` 里本地快路径那几步的分派（不含要读真档的总会与准驳）。"""
    sim, w = _FakeSim(view), _FakeWorld(view)
    return {
        "renshi": play.renshi_argv(sim, w, text),
        "shang": play.shang_argv(sim, w, text),
        "xb": play.xb_argv(sim, w, text),
        "xb_chu": play.xb_chu_argv(sim, w, text),
    }


def py_validate(play, j, edict: str, abm: bool) -> dict:
    """与 `play.validate` 等价的结果/报错，包成可比较的形状。"""
    w = {"abm": abm} if abm else {}
    # play.validate 的政令分支要求 w.get("abm")，且要 sim.EDICTS 里真有这些政令
    import sim as real_sim  # noqa: PLC0415

    try:
        cmd, argv = play.validate(real_sim, j, edict, w)
        return {"ok": True, "cmd": cmd, "argv": argv}
    except play.PlayError as exc:
        return {"ok": False, "error": str(exc)}


def py_parse_prompt(play, meta: dict, active: list, edict: str) -> str:
    """与 `play.parse_prompt` 等价的提示词文本。"""
    import sim as real_sim  # noqa: PLC0415

    w = {"active": active, "prov": meta["provs"], "roster": [
        {"name": n, "post": p, "fac": "x"} for n, p in meta["roster"].items()]}
    if meta.get("hasXiang"):
        w["xiang"] = {"units": {}}
    if meta.get("abm"):
        w["abm"] = {"pol": {}}
    # parse_prompt 直接用模块级的 ACT_ARGS / EDICTS / PROVS / roster_map，不读 meta。
    # 这里把引擎的真实常量与我们的 meta 逐项核对，确保两边描述的是同一份规则。
    assert sorted(a["name"] for a in meta["actArgs"]) == sorted(
        f[0][2:].replace("-", "_") for f, _kw, _u in real_sim.ACT_ARGS), "actArgs 与引擎不一致"
    assert [e["name"] for e in meta["edicts"]] == [
        e["name"] for e in real_sim.EDICTS if e["cat"] == "旨意"], "edicts 与引擎不一致"
    assert list(meta["provs"]) == list(real_sim.PROVS), "provs 与引擎不一致"
    real_roster = real_sim.roster_map(None)
    assert meta["roster"] == {n: v[0] for n, v in real_roster.items()}, "roster 与引擎不一致"
    return play.parse_prompt(real_sim, w, edict)


def py_prov(view: dict, text: str) -> str | None:
    import sim  # noqa: PLC0415

    try:
        pv, _ = sim.xiang_mod().resolve_prov(_FakeWorld(view), text)
        return pv
    except SystemExit:
        return None


class _FakeWorld:
    """把「存档摘要」还原成 `play.*_argv` 期望的那个 `w`。

    关键是**如实还原**：存档里没有 `roster` / `xiang` / `zh` 键时就不要造出来——
    `play.py` 正是靠这些键的有无来决定走不走名册分支、乡兵分支的
    （`w.get("xiang")`、"roster" in w）。造假会让差分测出假差异，
    也会让 TS 侧按错误的假设实现。
    """

    def __init__(self, view: dict) -> None:
        self.w = {
            "prov": view["provs"],
            "roster_gone": view["rosterGone"],
            "shang": {"groups": view["groups"]},
        }
        if view["hasRoster"]:
            self.w["roster"] = [
                {"name": n, "post": p, "fac": "x"} for n, p in view["posts"].items()
            ]
        if view["hasXiang"]:
            self.w["xiang"] = {
                "units": {p: [{"n": n, "left": 0}] for p, n in view["xiangReady"].items()}
            }
        if view["hasZh"]:
            self.w["zh"] = {}

    def __getitem__(self, k):
        return self.w[k]

    def __contains__(self, k):
        return k in self.w

    def get(self, k, d=None):
        return self.w.get(k, d)


class _FakeSim:
    """把 `play` 用到的 `sim` / `shangci` / `xiangbing` 那几处转给假档。"""

    def __init__(self, view: dict) -> None:
        import shangci as real_shang  # noqa: PLC0415
        import sim as real_sim  # noqa: PLC0415
        import xiangbing as real_xiang  # noqa: PLC0415

        self._shang = real_shang
        self._sim = real_sim
        self._xiang = real_xiang
        self._view = view

    def roster_map(self, w=None):  # noqa: ANN001
        # 与 sim.roster_map 同口径：存档无 roster 键就用 ROSTER 常量
        if w is None or "roster" not in w:
            return self._sim.ROSTER
        return {r["name"]: (r["post"], r["fac"]) for r in w["roster"]}

    def shang_mod(self):
        outer = self

        class M:
            def resolve(self, _sim, _w, target):  # noqa: ANN001
                t = (target or "").strip()
                R = outer.roster_map()
                if t in R:
                    if t in outer._view["rosterGone"]:
                        raise SystemExit("已去职")
                    return ("人", t)
                G = outer._view["groups"]
                for k in sorted(G, key=len, reverse=True):
                    if t.startswith(k) and t[len(k):] in outer._shang.SUFFIX:
                        return ("军", G[k], k + (t[len(k):] or "将士"))
                raise SystemExit("不识")

        return M()

    def xiang_mod(self):
        outer = self

        class M:
            def resolve_prov(self, w, t):  # noqa: ANN001
                return outer._xiang.resolve_prov(w, t)

            def ready(self, _w, pv):  # noqa: ANN001
                return outer._view["xiangReady"].get(pv, 0)

            def default_actor(self, _sim, _w):  # noqa: ANN001
                return outer._view["xiangDefaultActor"]

        return M()


# ── 比对 ────────────────────────────────────────────────────────

def compare(py_side: dict[str, object], ts_side: dict[str, object], errors: dict[str, str],
            cases: list[dict], max_report: int) -> tuple[int, list[str]]:
    by_id = {c["id"]: c for c in cases}
    fails: list[str] = []
    n_bad = 0
    for cid, want in py_side.items():
        if isinstance(want, dict) and "__error__" in want:
            fails.append("  %-22s Python 侧抛错：%s" % (cid, want["__error__"]))
            n_bad += 1
            continue
        if cid in errors:
            fails.append("  %-22s TS 侧抛错：%s" % (cid, errors[cid]))
            n_bad += 1
            continue
        got = ts_side.get(cid)
        if _norm(want) == _norm(got):
            continue
        n_bad += 1
        c = by_id[cid]
        fails.append(
            "  %-22s %s\n    输入   %s\n    Python %s\n    TS     %s"
            % (cid, c["kind"], json.dumps(c["input"], ensure_ascii=False)[:160],
               json.dumps(_norm(want), ensure_ascii=False)[:300],
               json.dumps(_norm(got), ensure_ascii=False)[:300]))
        if n_bad >= max_report:
            fails.append("  ……差异已达上限 %d 条，其余未列" % max_report)
            break
    return n_bad, fails


def _norm(v: object) -> object:
    """把 3 与 3.0、元组与数组这类表示差异抹平再比。"""
    if isinstance(v, float) and v.is_integer():
        return int(v)
    if isinstance(v, (list, tuple)):
        return [_norm(x) for x in v]
    if isinstance(v, dict):
        return {k: _norm(x) for k, x in sorted(v.items())}
    return v


def main() -> int:
    ap = argparse.ArgumentParser(description="文本层差分：Python play.py ⇄ TS src/text/")
    ap.add_argument("--keep", action="store_true", help="保留沙盒")
    ap.add_argument("--max-report", type=int, default=12, help="最多列几条差异")
    args = ap.parse_args()

    # TS 侧跑不起来要显式 SKIP，不能静默通过
    if not shutil.which("npx"):
        print("SKIP  文本层差分：找不到 npx")
        print("跳过明细（这些**没有**跑过，不得计入通过）：")
        print("  · 需要 Node 与 node_modules 里的 tsx")
        return 0
    if not os.path.isdir(os.path.join(ROOT, "node_modules")):
        print("SKIP  文本层差分：没有 node_modules（先 npm ci）")
        print("跳过明细（这些**没有**跑过，不得计入通过）：")
        print("  · 文本层差分需要 TS 侧依赖")
        return 0

    print("文本层差分：Python play.py ⇄ TS src/text/")
    payloads = settlement_payloads()
    print("  真实结算 JSON：%d 份（ref/live_world.json 上真跑取得）" % len(payloads))

    cases = build_cases(payloads)
    view = _view_from_live()
    print("  用例：%d 条" % len(cases))

    sandbox = harness.tempdir("textdiff-case-")
    cases_path = os.path.join(sandbox, "cases.json")
    out_path = os.path.join(sandbox, "ts.json")
    try:
        with open(cases_path, "w", encoding="utf-8") as f:
            json.dump({"cases": cases}, f, ensure_ascii=False)

        print("  Python 侧：跑 play.py …", flush=True)
        py_side = run_python_side(cases, view)

        print("  TS 侧：跑 npx tsx …", flush=True)
        proc = subprocess.run(
            ["npx", "tsx", os.path.join(ROOT, "tools", "golden", "text_diff.ts"), cases_path, out_path],
            cwd=ROOT, capture_output=True, env=harness._direct_env(), timeout=600,
        )
        if proc.returncode != 0 or not os.path.exists(out_path):
            print("FAIL  TS 侧没跑起来（tsx 退出码 %d）" % proc.returncode)
            print((proc.stdout or b"").decode("utf-8", "replace")[-1500:])
            print((proc.stderr or b"").decode("utf-8", "replace")[-3000:])
            return 1
        print("  " + (proc.stdout or b"").decode("utf-8", "replace").strip())

        payload = json.load(open(out_path, encoding="utf-8"))
        n_bad, fails = compare(py_side, payload["results"], payload.get("errors") or {},
                               cases, args.max_report)
        if n_bad:
            print("\n差异（%d 例不一致）：" % n_bad)
            for line in fails:
                print(line)
            print("\n有差异（%d/%d 例不一致）" % (n_bad, len(cases)))
            return 1

        print("\n全部一致：%d/%d 例逐字段相同" % (len(cases), len(cases)))
        return 0
    finally:
        if args.keep:
            print("  沙盒保留：" + sandbox)
        else:
            harness.clean_sandbox(sandbox)


if __name__ == "__main__":
    sys.exit(main())
