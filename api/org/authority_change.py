"""职权变更判定（P1b-2）。**新增模块，不改十个冻结引擎文件。**

## 为什么需要这个模块

SPEC §2.21.3 已经把「哪些职权变更算实质、怎么判」定死了：

- 实质性变更（`piao_posts` / `unit_heads` / `nobot_posts` / `route.lead` /
  `duty_allow` / `duty_*` 各级额度）→ **DC14 判定**，党争 ≥60 时 +1；
- 四档效果：成=即时生效；大成=同成且党争 −3；败=**封驳未行**（党争 +5、
  主办好感 −3、对方派系 +2、职权不变）；大败=败的效果另民心 −2、主办忠 −5；
- 微调（`route.co/lvl/up`、`roster[].fen`、流程参数）→ 不掷骰、不推进。

但**引擎里没有实现**——`auto set` 只是把参数存进 `w["auto"]["cfg"]`，
不掷骰、不判封驳。我在 `sim.py`/`auto.py`/`zonghui.py` 里 `grep` 过
「DC 14 / 职权变更 / 封驳」，只命中 `do_renmian` 的「廷臣封驳」。

## 怎么复用而不重写

**不重写骰子、不重写数值生效**——这两样最容易与引擎分叉。全部 import 现有实现：

| 复用 | 来源 |
|---|---|
| `roll(w, dice, dc, mods, wei, extra)` | `sim.py:326` |
| `actor_mods(w, actor)` | `sim.py:306` |
| `wei_check(w, dice, hurts_silijian)` | `sim.py:314` |
| `eff(w, key, d, notes)` | `sim.py:176` |
| `Dice`、`dumps_world` 等 | `sim.py` |

本模块只做三件事：**按 §2.21.3 分类 → 调 `roll` → 按四档应用 `eff`**。

## 为什么放在 `api/org/` 而不是改 `sim.py`

工单 §3：「十个冻结 Python 文件继续不改。优先通过 `api/` 下新增 Python 模块及
引擎包装层复用现有规则函数/注册扩展点」。所以这里是新增文件。

它必须被打进 Vercel 函数包——见 `vercel.json` 的 `includeFiles`
与 `tests/engine-packaging.test.ts` 的断言。
"""

from __future__ import annotations

import base64
import contextlib
import gzip
import hmac
import io
import json
import os
import shutil
import subprocess
import sys
import tempfile
import types
from http.server import BaseHTTPRequestHandler

# 让本模块能 import 根目录的引擎文件（函数运行时 APP_DIR 是部署根）
_HERE = os.path.dirname(os.path.abspath(__file__))
_APP = os.path.dirname(os.path.dirname(_HERE))
if _APP not in sys.path:
    sys.path.insert(0, _APP)

import sim as engine  # noqa: E402  只用它的规则函数，不改它
import auto as auto_engine  # noqa: E402  只取 new_auto 初值，不改它

# ---------------- 分类（与 TS 侧 classify.ts 同表，双份实现必须对拍） ----------------

SUBSTANTIVE_FIELDS = frozenset({
    "piao_posts", "unit_heads", "nobot_posts", "route.lead",
    "duty_allow", "duty_item", "duty_xun_org", "duty_month",
    "duty_tc_floor", "duty_per_xun",
})

TWEAK_FIELDS = frozenset({
    "route.co", "route.lvl", "route.up", "roster.fen",
    "liuzhong_turns", "zou_stall_turns", "zou_due", "zou_per_xun",
    "zou_merge", "hui_max", "hui_turns", "dedup_turns", "skip_if_edict",
})


class AuthorityChangeError(Exception):
    """校验拒绝（对应接口错误码 3），**不留下半次执行**。"""


def classify_field(field: str) -> str:
    """字段 → 分类。未知字段明确报错，不给默认（工单 §4「未知操作拒绝」）。"""
    if field in SUBSTANTIVE_FIELDS:
        return "authority-substantive"
    if field in TWEAK_FIELDS:
        return "authority-tweak"
    raise AuthorityChangeError("未知的职权字段：%s" % field)


# ---------------- 判定 ----------------

def judge_substantive(w: dict, actor: str, seed: str | None = None,
                      level: str | None = None) -> dict:
    """实质职权变更判定。返回 `{判定, 魏芷凝, 结果, 效果}`，**不改 w**。

    这是纯判定：调用方拿到结果后自行决定是否应用（见 `apply_verdict`）。
    这样「判定」与「生效」分开，便于核对阶段只判不写。

    - DC14（`level_dc(None, 14)`，与 `do_renmian` 同口径）
    - 党争 ≥60 时 +1「大礼议」（`do_renmian` 同一条 `extra`）
    - 掣肘：`wei_check` 第三参是「是否伤及司礼监」；职权变更通常不直接伤司礼监，
      故传 False。若调用方有明确根据可传 True。
    """
    dc = engine.level_dc(level, 14)
    dice = engine.Dice(seed) if seed else engine.Dice(_seed_from(w, actor))
    wei = engine.wei_check(w, dice, False)
    extra = {"大礼议": 1} if w.get("dang", 0) >= 60 else None
    j = engine.roll(w, dice, dc, engine.actor_mods(w, actor), wei, extra)
    return {"判定": j, "魏芷凝": wei, "结果": j["结果"]}


def _seed_from(w: dict, actor: str) -> str:
    """没有显式种子时，用「回合+存档种子+主办」生成——可复现，不用真随机。"""
    return "%s|职权|%d|%s" % (w.get("seed"), w.get("turn", 0), actor)


def apply_verdict(w: dict, verdict: dict, actor: str, notes: list) -> dict:
    """按四档效果应用到 `w`（就地修改）。返回给人看的效果清单。

    四档口径逐字照 `do_renmian`（`sim.py:415-430`）：

    | 结果 | 效果 |
    |---|---|
    | 成 | 新职权即时生效 |
    | 大成 | 同成，另党争 −3 |
    | 败 | **封驳未行**：党争 +5、主办好感 −3、对方派系 +2、职权不变 |
    | 大败 | 败的效果，另全国民心 −2、主办忠 −5 |
    """
    out = verdict["结果"]
    who = str(actor).split("/")[0]
    applied: list[str] = []

    if out in ("成", "大成"):
        # 职权本身由调用方写进 cfg（本模块不管字段写入，只管判定的数值后果）
        if out == "大成":
            engine.eff(w, "dang", -3)
            applied.append("大成：党争 −3")
        applied.append("职权即时生效")
        notes.append("职权变更成行（%s）" % out)
    else:
        # 封驳：任职/权限保持原样，但这次判定的后果要落（工单 §5：
        # 「封驳也是已完成的一次判定」）
        engine.eff(w, "dang", 5)
        engine.eff(w, "fav:" + who, -3)
        applied.append("封驳：党争 +5、主办好感 −3")
        notes.append("廷臣封驳，职权未行")
        if out == "大败":
            engine.eff(w, "minxin", -2)
            engine.eff(w, "loy:" + who, -5)
            applied.append("大败：民心 −2、主办忠 −5")

    return {"结果": out, "生效": out in ("成", "大成"), "效果": applied}


# ---------------- 字段写入（实质变更只在这里发生） ----------------

def _ensure_auto(w: dict) -> dict:
    """取得完整 auto 结构。

    职权参数住在 `w.auto.cfg`。旧档/测试档可能没有 auto，或旧实现只写了半个
    `{"cfg":...}`；这里补成 `auto.new_auto()` 的完整形状，避免后续 `post_advance`
    读 `liuzhong_turns` 等键时 KeyError。已有的 cfg/route 值优先保留。
    """
    cur = w.get("auto")
    required = ("cfg", "route", "queue", "defer", "last_adv", "last_kind")
    if isinstance(cur, dict) and all(k in cur for k in required):
        cur.setdefault("cfg", {})
        cur.setdefault("route", {})
        return cur
    base = auto_engine.new_auto()
    if isinstance(cur, dict):
        base["cfg"].update(cur.get("cfg") or {})
        if isinstance(cur.get("route"), dict):
            base["route"].update(cur["route"])
        for k in ("queue", "defer", "seen", "spent", "woke", "hui", "hn"):
            if k in cur:
                base[k] = cur[k]
    w["auto"] = base
    return base


def write_substantive_field(w: dict, field: str, value) -> None:
    """把实质字段写进 `w["auto"]["cfg"]` / `w["auto"]["route"]`。

    只允许 `SUBSTANTIVE_FIELDS` 与 `TWEAK_FIELDS` 里的字段；
    `route.*` 写进路由表，其余写进 cfg。未知字段抛错。

    注意：**本函数不做判定**——判定在 `judge_substantive`，
    调用方必须在判定为「成/大成」时才调它。

    `roster.fen` 是有 `org_ext` 时的特例：**权威在任职**（`org_ext.appointments[].fen`），
    写 `w["roster"]` 只会被兼容投影覆盖（复验 B1）。所以已启用扩展的存档在这里
    明确拒绝，由 TS 侧写任职；只有旧档（无扩展）保留写旧名册字段的兼容行为。
    """
    if field == "roster.fen":
        if not isinstance(value, dict) or not isinstance(value.get("name"), str) or not isinstance(value.get("value"), str):
            raise AuthorityChangeError("roster.fen 的改动须给 {name, value}")
        if w.get("org_ext") is not None:
            raise AuthorityChangeError(
                "该存档已启用组织扩展：分管须写任职（org_ext.appointments[].fen），不能改投影出来的旧名册字段")
        row = next((r for r in (w.get("roster") or []) if r.get("name") == value["name"]), None)
        if row is None:
            raise AuthorityChangeError("名册里没有「%s」" % value["name"])
        row["fen"] = value["value"]
        return
    auto_obj = _ensure_auto(w)
    cfg = auto_obj.setdefault("cfg", {})
    if field.startswith("route."):
        key = field.split(".", 1)[1]
        if key not in ("lead", "co", "lvl", "up"):
            raise AuthorityChangeError("未知的路由字段：%s" % field)
        # 路由按「类」改，调用方传 {"kind": ..., "value": ...}
        if not isinstance(value, dict) or "kind" not in value:
            raise AuthorityChangeError("route 改动须给 {kind, value}")
        route = auto_obj.setdefault("route", {})
        rt = route.get(value["kind"])
        if rt is None:
            # 新类目只能由显式 route.lead 建立；不得暗造「司礼监」主办。
            if key != "lead":
                raise AuthorityChangeError("路由类目「%s」不存在，须先显式设置 lead" % value["kind"])
            rt = {}
            route[value["kind"]] = rt
        rt[key] = value["value"]
        return
    if field not in SUBSTANTIVE_FIELDS and field not in TWEAK_FIELDS:
        raise AuthorityChangeError("未知的职权字段：%s" % field)
    cfg[field] = value


def snapshot_cfg(w: dict) -> dict:
    """记一份可撤销的 cfg/route 快照（微调与实质变更都用）。"""
    return {
        "cfg": json.loads(json.dumps((w.get("auto") or {}).get("cfg") or {})),
        "route": json.loads(json.dumps((w.get("auto") or {}).get("route") or {})),
    }


def restore_cfg(w: dict, snap: dict) -> None:
    """撤销：把 cfg/route 恢复成快照。"""
    auto = w.setdefault("auto", {})
    auto["cfg"] = json.loads(json.dumps(snap.get("cfg") or {}))
    auto["route"] = json.loads(json.dumps(snap.get("route") or {}))


# ---------------- 任免（去职 / 新任） ----------------

def op_judge_renmian(payload: dict) -> dict:
    """任免判定 + 后果，返回新 world。

    直接调用引擎的 `do_renmian`（`sim.py:408`），**不重写**它的四档效果：
    任：对象忠 +8、好 +5、其派 +3、党争 +2；免：对象忠 −20、其派 −5、党争 +4；
    封驳：党争 +5、主办好 −3、对象派 +2；大败另民心 −2、主办忠 −5。

    与 `do_renmian` 的唯一差别：它会把结果写进 `w["posts"]`（旧单岗位账），
    而启用扩展后组织权威在 `org_ext`。所以调用后把这个键**删掉**，
    避免出现第二个写源（工单 §6「启用后 org_ext 为组织权威」）。
    """
    import types

    w = payload.get("world")
    if not isinstance(w, dict):
        return {"code": 2, "stderr": "world 必须是对象"}
    target = payload.get("target")
    if not isinstance(target, str) or not target:
        return {"code": 2, "stderr": "须给 target（人物引擎名）"}
    mode = payload.get("mode")
    if mode not in ("任", "免"):
        return {"code": 2, "stderr": "mode 只能是 任/免"}
    actor = payload.get("actor")
    if not isinstance(actor, str) or not actor:
        return {"code": 2, "stderr": "须给 actor（主办）"}

    w2 = json.loads(json.dumps(w))
    seed = payload.get("seed") or _seed_from(w2, actor) + "|任免|" + target + "|" + mode
    dice = engine.Dice(seed)
    a = types.SimpleNamespace(
        target=target, mode=mode, post=payload.get("post"),
        faction=payload.get("faction"), level=payload.get("level"),
        actor=actor, note=payload.get("note"),
    )
    notes: list = []
    try:
        j, wei, _ev = engine.do_renmian(w2, a, dice, notes)
    except SystemExit as exc:  # 引擎用 SystemExit 报参数错
        return {"code": 3, "stderr": str(exc)}

    # 不留第二写源：org_ext 才是组织权威
    (w2.get("posts") or {}).pop(target, None)

    out = j["结果"]
    effects = []
    if out in ("成", "大成"):
        effects.append(("任：忠+8 好+5 其派+3 党争+2" if mode == "任" else "免：忠−20 其派−5 党争+4"))
    else:
        effects.append("封驳：党争+5、主办好感−3、对方派系+2")
        if out == "大败":
            effects.append("大败：民心−2、主办忠−5")
    return {
        "code": 0,
        "stderr": "",
        "verdict": {"判定": j, "魏芷凝": wei, "结果": out, "任免": mode},
        "world": w2,
        "outcome": {"结果": out, "生效": out in ("成", "大成"), "效果": effects, "notes": notes},
    }


# ---------------- 目录级结算（F03：正式动作推进一旬 / 微调不推进） ----------------

_ORG_EDICTS_READY = False


def _ensure_org_edicts() -> None:
    """在**本函数进程内**登记两类组织旨意，复用 cmd_act 的完整结算。

    这是引擎预留的扩展点（`sim.register_edict`），不修改 `sim.py`。
    登记只在当前进程生效，不会写存档、也不会影响别的函数实例。
    """
    global _ORG_EDICTS_READY
    if _ORG_EDICTS_READY:
        return
    engine.register_edict("组织任免", _org_renmian_edict,
                          doc="受控组织变更：任免（经 do_renmian 判定并推进一旬）")
    engine.register_edict("组织职权", _org_authority_edict,
                          doc="受控组织变更：实质职权（DC14 判定并推进一旬）")
    _ORG_EDICTS_READY = True


def _org_renmian_edict(w, a, dice, notes):
    """cmd_act 的 handler：复用 do_renmian，成功后清掉旧单岗位写源。"""
    j, wei, e = engine.do_renmian(w, a, dice, notes)
    if j["结果"] in ("成", "大成"):
        (w.get("posts") or {}).pop(a.target, None)
    return j, wei, e


def _org_authority_edict(w, a, dice, notes):
    """cmd_act 的 handler：复用 roll/actor_mods/wei_check/apply_verdict。"""
    dc = engine.level_dc(getattr(a, "level", None), 14)
    wei = engine.wei_check(w, dice, False)
    extra = {"大礼议": 1} if w.get("dang", 0) >= 60 else None
    j = engine.roll(w, dice, dc, engine.actor_mods(w, a.actor), wei, extra)
    # 字段写入放到 cmd_act 完成之后（见 op_settle）：若在 handler 里创建半个
    # `w["auto"]`，cmd_act 后面的 post_advance 会因为缺 CFG 键而 KeyError。
    apply_verdict(w, {"结果": j["结果"]}, a.actor, notes)
    return j, wei, {"id": "-", "t": "职权 %s" % a.field}


def _safe_rel(path: str) -> str:
    p = str(path).replace("\\", "/").lstrip("/")
    parts = [seg for seg in p.split("/") if seg not in ("", ".")]
    if not parts or any(seg == ".." for seg in parts):
        raise ValueError("非法路径：%r" % (path,))
    return "/".join(parts)


def _unpack(files: dict, root: str) -> None:
    if not isinstance(files, dict):
        raise ValueError("files 必须是对象")
    if len(files) > 4096:
        raise ValueError("文件过多")
    for raw_path, b64 in files.items():
        rel = _safe_rel(raw_path)
        data = base64.b64decode(str(b64), validate=True)
        if len(data) > 32 * 1024 * 1024:
            raise ValueError("单文件过大：%s" % rel)
        dst = os.path.join(root, *rel.split("/"))
        os.makedirs(os.path.dirname(dst) or root, exist_ok=True)
        with open(dst, "wb") as f:
            f.write(data)


def _pack(root: str) -> dict:
    out = {}
    for dirpath, dirnames, filenames in os.walk(root):
        dirnames.sort()
        for name in sorted(filenames):
            full = os.path.join(dirpath, name)
            if os.path.islink(full) or not os.path.isfile(full):
                continue
            rel = os.path.relpath(full, root).replace(os.sep, "/")
            with open(full, "rb") as f:
                out[rel] = base64.b64encode(f.read()).decode("ascii")
    return out


def _last_log_line(st) -> str | None:
    try:
        with open(st.log, encoding="utf-8") as f:
            lines = [x for x in f.read().split("\n") if x.strip()]
    except OSError:
        return None
    return lines[-1] if lines else None


def op_settle(payload: dict) -> dict:
    """正式动作：在临时目录里跑一次真实 `cmd_act`（推进一旬、备份、起居注）。

    返回整目录（含新 `backups/` 与 `log.md`）和本次结算 JSON。
    """
    kind = payload.get("kind")
    if kind not in ("renmian", "authority"):
        return {"code": 2, "stderr": "kind 只能是 renmian/authority"}
    actor = payload.get("actor")
    if not isinstance(actor, str) or not actor:
        return {"code": 2, "stderr": "须给 actor（主办）"}
    seed = payload.get("seed")
    if not isinstance(seed, str) or not seed:
        return {"code": 2, "stderr": "须给服务端派生的 seed"}
    files = payload.get("files")
    if not isinstance(files, dict):
        return {"code": 2, "stderr": "files 必须是对象"}
    _ensure_org_edicts()

    tmp = tempfile.mkdtemp(prefix="xchao-org-settle-")
    try:
        _unpack(files, tmp)
        world_path = os.path.join(tmp, "world.json")
        if not os.path.exists(world_path):
            return {"code": 2, "stderr": "缺少 world.json"}
        st = engine.Store(world_path)
        if kind == "renmian":
            target = payload.get("target")
            mode = payload.get("mode")
            if not isinstance(target, str) or not target:
                return {"code": 2, "stderr": "须给 target"}
            if mode not in ("任", "免"):
                return {"code": 2, "stderr": "mode 只能是 任/免"}
            edict = "组织任免"
            ns = types.SimpleNamespace(
                type=edict, target=target, amount=None, actor=actor, seed=seed,
                src="太仓", note=payload.get("note"), text=False,
                mode=mode, post=payload.get("post"), faction=payload.get("faction"),
                level=payload.get("level"),
            )
        else:
            field = payload.get("field")
            if not isinstance(field, str) or not field:
                return {"code": 2, "stderr": "须给 field"}
            edict = "组织职权"
            ns = types.SimpleNamespace(
                type=edict, target=field, amount=None, actor=actor, seed=seed,
                src="太仓", note=payload.get("note"), text=False,
                field=field, value=payload.get("value"), level=payload.get("level"),
            )

        out = io.StringIO()
        try:
            with contextlib.redirect_stdout(out):
                engine.cmd_act(st, ns)
        except SystemExit as exc:
            code = exc.code if isinstance(exc.code, int) else 1
            return {"code": code, "stderr": str(exc) or "引擎拒办", "files": None}
        except Exception as exc:  # noqa: BLE001
            return {"code": 1, "stderr": "结算异常：%r" % (exc,), "files": None}

        text = out.getvalue().strip()
        try:
            res = json.loads(text) if text.startswith("{") else None
        except ValueError:
            res = None
        # 成行后才写职权字段（实质那一项 + 同批的微调项）。
        #
        # **为什么要一起写**（审阅 R3）：一批方案允许「一个判定项 + 若干微调」，
        # 而结算只把判定项交给引擎。若微调只在「没有判定项」的分支里写，
        # 同批的微调就被静默丢掉——接口返回 applied=true，参数却没变。
        # 封驳时整批都不写（不能半应用）。
        passed = bool(res) and res.get("判定", {}).get("结果") in ("成", "大成")
        if passed:
            pending = []
            if kind == "authority":
                pending.append((ns.field, ns.value))
            for tw in payload.get("tweaks") or []:
                if not isinstance(tw, dict):
                    return {"code": 2, "stderr": "tweaks 每项必须是 {field, value}", "files": None}
                pending.append((tw.get("field"), tw.get("value")))
            if pending:
                w2 = st.load()
                for field, value in pending:
                    try:
                        write_substantive_field(w2, field, value)
                    except AuthorityChangeError as exc:
                        return {"code": 3, "stderr": str(exc), "files": None}
                st.save(w2, backup=False)
        return {
            "code": 0,
            "stderr": "",
            "world": st.load(),
            "res": res,
            "files": _pack(tmp),
            "logLine": _last_log_line(st),
        }
    except (ValueError, OSError) as exc:
        return {"code": 2, "stderr": str(exc), "files": None}
    finally:
        shutil.rmtree(tmp, ignore_errors=True)


def op_commit_no_advance(payload: dict) -> dict:
    """微调/技术启用：备份 + 写新 world + 起居注，但**不推进回合**。

    快照必须在写入前取（`Store.backup()` 复制的是当前 world.json），
    之后 `save(..., backup=False)`，与引擎 `cmd_act` 的备份语义一致。
    """
    world = payload.get("world")
    log_line = payload.get("logLine")
    files = payload.get("files")
    if not isinstance(world, dict):
        return {"code": 2, "stderr": "world 必须是对象"}
    if not isinstance(log_line, str) or not log_line.strip():
        return {"code": 2, "stderr": "须给非空 logLine"}
    if not isinstance(files, dict):
        return {"code": 2, "stderr": "files 必须是对象"}

    tmp = tempfile.mkdtemp(prefix="xchao-org-commit-")
    try:
        _unpack(files, tmp)
        world_path = os.path.join(tmp, "world.json")
        if not os.path.exists(world_path):
            return {"code": 2, "stderr": "缺少 world.json"}
        st = engine.Store(world_path)
        before = st.load()
        if int(world.get("turn", -1)) != int(before.get("turn", -2)):
            return {"code": 3, "stderr": "微调/启用不得推进回合", "files": None}
        # TS 侧写职权时可能只建了半个 auto；落库前补全，避免下一次结算 KeyError。
        if isinstance(world.get("auto"), dict):
            _ensure_auto(world)
        st.backup()
        st.save(world, backup=False)
        st.append_log(log_line)
        return {
            "code": 0,
            "stderr": "",
            "world": st.load(),
            "res": None,
            "files": _pack(tmp),
            "logLine": _last_log_line(st),
        }
    except (ValueError, OSError) as exc:
        return {"code": 2, "stderr": str(exc), "files": None}
    finally:
        shutil.rmtree(tmp, ignore_errors=True)


# ---------------- 供 TS 调用的纯计算入口（不起子进程） ----------------

def op_judge_and_apply(payload: dict) -> dict:
    """判定 + 应用后果（党争/好感/民心），返回**新的 world**。

    为什么要一次做完：`eff()` 是引擎的数值入口，它处理 clamp、遍历 prov、
    取整等细节。在 TS 重写一遍必然分叉——本项目在缓存键、指纹、额度上都栽过。

    所以「判定 → 应用后果 → 给出新 world」全在 Python 完成，
    TS 只负责把新 world 落库（同一事务）。
    """
    w = payload.get("world")
    if not isinstance(w, dict):
        return {"code": 2, "stderr": "world 必须是对象"}
    field = payload.get("field")
    if not isinstance(field, str):
        return {"code": 2, "stderr": "field 必须是字符串"}
    try:
        cls = classify_field(field)
    except AuthorityChangeError as exc:
        return {"code": 3, "stderr": str(exc)}
    if cls != "authority-substantive":
        return {"code": 2, "stderr": "字段 %s 属 %s，不需掷骰" % (field, cls)}
    actor = payload.get("actor")
    if not isinstance(actor, str) or not actor:
        return {"code": 2, "stderr": "须给 actor（主办）"}

    # 深拷贝：不修改调用方传进来的 world（调用方要能对比前后）
    w2 = json.loads(json.dumps(w))
    verdict = judge_substantive(w2, actor, payload.get("seed"), payload.get("level"))
    notes = []
    applied = apply_verdict(w2, verdict, actor, notes)
    return {
        "code": 0,
        "stderr": "",
        "verdict": verdict,
        "world": w2,
        "outcome": {"结果": applied["结果"], "生效": applied["生效"], "效果": applied["效果"], "notes": notes},
    }


def op(payload: dict) -> dict:
    """`{"org_op": "judge", ...}` 之类的纯计算入口。

    只做判定，**不写档、不落库**——写入由 Node 层在事务里完成。
    这样「核对阶段只判不写」与「apply 阶段判完再写」走同一份规则。
    """
    kind = payload.get("org_op")
    if kind == "judge_and_apply":
        return op_judge_and_apply(payload)
    if kind == "judge_renmian":
        return op_judge_renmian(payload)
    if kind == "settle":
        return op_settle(payload)
    if kind == "commit_no_advance":
        return op_commit_no_advance(payload)
    if kind == "judge":
        w = payload.get("world")
        if not isinstance(w, dict):
            return {"code": 2, "stderr": "world 必须是对象"}
        field = payload.get("field")
        if not isinstance(field, str):
            return {"code": 2, "stderr": "field 必须是字符串"}
        try:
            cls = classify_field(field)
        except AuthorityChangeError as exc:
            return {"code": 3, "stderr": str(exc)}
        if cls != "authority-substantive":
            return {"code": 2, "stderr": "字段 %s 属 %s，不需掷骰" % (field, cls)}
        actor = payload.get("actor")
        if not isinstance(actor, str) or not actor:
            return {"code": 2, "stderr": "须给 actor（主办）"}
        v = judge_substantive(w, actor, payload.get("seed"), payload.get("level"))
        return {"code": 0, "stderr": "", "verdict": v}
    return {"code": 2, "stderr": "未知的 org_op：%r" % (kind,)}

# ---------------- Vercel Python 函数入口 ----------------
# 为什么必须有：`judge.ts` 在 http 模式 POST /api/org/authority_change。
# 只导出 `op()` 的文件在 Vercel 上不是函数，线上会 404——本地 import 走得通
# 不能证明生产可调用。门禁/JSON/gzip/错误码口径与 `api/engine/index.py` 一致。

class handler(BaseHTTPRequestHandler):  # noqa: N801   Vercel 认这个类名
    protocol_version = "HTTP/1.1"

    def _authorized(self) -> bool:
        expected = os.environ.get("ENGINE_TOKEN", "")
        if not expected:
            # 没配 token：线上 fail closed，本地（非 Vercel）放行
            return not os.environ.get("VERCEL")
        got = self.headers.get("authorization", "")
        return hmac.compare_digest(got.encode("utf-8"), ("Bearer " + expected).encode("utf-8"))

    def _send(self, status: int, payload: dict) -> None:
        body = json.dumps(payload, ensure_ascii=False).encode("utf-8")
        headers = [("Content-Type", "application/json; charset=utf-8")]
        if len(body) > 1024 and "gzip" in (self.headers.get("accept-encoding") or ""):
            body = gzip.compress(body, 6)
            headers.append(("Content-Encoding", "gzip"))
        self.send_response(status)
        for k, v in headers:
            self.send_header(k, v)
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def do_GET(self) -> None:  # noqa: N802  标准库要求的方法名
        if not self._authorized():
            self._send(401, {"error": "unauthorized"})
            return
        self._send(200, {"ok": True, "module": "authority_change"})

    def do_POST(self) -> None:  # noqa: N802
        if not self._authorized():
            self._send(401, {"error": "unauthorized"})
            return
        raw = self.rfile.read(int(self.headers.get("content-length") or 0))
        if (self.headers.get("content-encoding") or "").lower() == "gzip":
            raw = gzip.decompress(raw)
        try:
            payload = json.loads(raw.decode("utf-8"))
        except Exception as exc:  # noqa: BLE001
            self._send(400, {"error": "请求不是合法 JSON：%r" % (exc,)})
            return

        artifact_id = payload.get("artifactId")
        if artifact_id:
            try:
                import manifest as engine_manifest  # noqa: PLC0415
                art, artifact_dir = engine_manifest.resolve_artifact_dir(artifact_id, _APP)
                if artifact_dir != _APP:
                    target_script = os.path.join(artifact_dir, "api", "org", "authority_change.py")
                    proc = subprocess.run(
                        [sys.executable, target_script],
                        input=json.dumps(payload, ensure_ascii=False).encode("utf-8"),
                        capture_output=True,
                        env=engine_manifest.build_engine_env(artifact_dir),
                        cwd=artifact_dir,
                        timeout=60,
                    )
                    res = json.loads(proc.stdout.decode("utf-8", "replace"))
                    self._send(200, {"ok": True, **res})
                    return
            except Exception as exc:  # noqa: BLE001
                self._send(500, {"error": "跨制品子进程分派失败：%r" % (exc,)})
                return

        self._send(200, {"ok": True, **op(payload)})


if __name__ == "__main__":
    # 支持 stdin 直接管道调用与 HTTP 服务双模式
    import select

    if not sys.stdin.isatty() and select.select([sys.stdin], [], [], 0)[0]:
        print(json.dumps(op(json.loads(sys.stdin.read())), ensure_ascii=False))
    else:
        from http.server import ThreadingHTTPServer

        port = int(os.environ.get("ORG_HTTP_PORT", "8788"))
        print("authority_change listening on http://127.0.0.1:%d" % port, flush=True)
        ThreadingHTTPServer(("127.0.0.1", port), handler).serve_forever()
