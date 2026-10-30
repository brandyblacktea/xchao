"""独立子进程分派执行器（T03 切片二 · 契约 §3.2）。

在独立子进程边界中执行纯计算操作（text_op、meta_op、open_op 等），
确保每次调用拥有独立的 sys.modules 命名空间，从根源消除跨制品模块缓存污染。
从 stdin 读取 JSON 载荷，在 stdout 吐出 JSON 结果并干净退出。
"""

from __future__ import annotations

import json
import sys
import time


def handle_text_op(payload: dict) -> dict:
    started = time.time()
    name = payload.get("text_op")
    args = payload.get("args") or []
    if name not in ("normalize", "numbers_in"):
        return {
            "code": 2,
            "stderr": "未知的 text_op：%r（只认 normalize / numbers_in）" % (name,),
            "result": None,
            "ms": 0,
        }
    if not isinstance(args, list) or not all(isinstance(x, str) for x in args):
        return {"code": 2, "stderr": "args 必须是字符串数组", "result": None, "ms": 0}

    try:
        import play  # noqa: PLC0415
    except Exception as exc:  # noqa: BLE001
        return {
            "code": 1,
            "stderr": "导入 play.py 失败：%r" % (exc,),
            "result": None,
            "ms": int((time.time() - started) * 1000),
        }

    try:
        if name == "normalize":
            result = [play.normalize(x) for x in args]
        else:
            result = [sorted(play.numbers_in(x)) for x in args]
    except Exception as exc:  # noqa: BLE001
        return {
            "code": 1,
            "stderr": "text_op 失败：%r" % (exc,),
            "result": None,
            "ms": int((time.time() - started) * 1000),
        }

    return {"code": 0, "stderr": "", "result": result, "ms": int((time.time() - started) * 1000)}


def handle_meta_op(payload: dict) -> dict:
    started = time.time()
    try:
        import auto as auto_engine  # noqa: PLC0415
        import sim  # noqa: PLC0415
    except Exception as exc:  # noqa: BLE001
        return {"code": 1, "stderr": "导入 sim.py/auto.py 失败：%r" % (exc,), "meta": None, "ms": 0}

    act_args = []
    for flags, kw, used in sim.ACT_ARGS:
        flag = flags[0][2:]
        name = flag.replace("-", "_")
        item = {"name": name, "flag": flag, "used": sorted(used) if used else []}
        if kw.get("help"):
            item["help"] = kw["help"]
        act_args.append(item)

    edicts = [{"name": e["name"], "doc": e.get("doc", "")} for e in sim.EDICTS if e["cat"] == "旨意"]
    policies = [
        {
            "name": e["name"],
            "provs": list(e.get("provs") or []),
            "rng": list(e.get("rng") or [0, 0]),
            "turns": e.get("turns", 0),
            "doc": e.get("doc", ""),
        }
        for e in sim.EDICTS
        if e["cat"] == "政令"
    ]

    roster_pairs = sim.roster_map(None)
    roster = {n: v[0] for n, v in roster_pairs.items()}
    roster_facs = {n: v[1] for n, v in roster_pairs.items()}

    roster_defaults = [
        {
            "name": n,
            "post": p,
            "fac": f,
            "org": sim.ROSTER_META.get(n, ("朝廷", p))[0],
            "fen": sim.ROSTER_META.get(n, (None, p))[1],
            "since": 0,
            "by": "ROSTER 常量",
        }
        for n, (p, f) in sim.ROSTER.items()
    ]

    roster_corrected = [
        {
            "name": n,
            "post": p,
            "fac": f,
            "org": sim.ROSTER_META.get(n, ("朝廷", p))[0],
            "fen": sim.ROSTER_META.get(n, (None, p))[1],
            "since": 0,
            "by": "ROSTER 常量（更正 10:50）",
        }
        for n, (p, f) in ((n, sim.ROSTER_FIX.get(n, pf)) for n, pf in sim.ROSTER.items())
    ]

    def _cfg_type(value):
        if isinstance(value, bool):
            return "bool"
        if isinstance(value, int):
            return "int"
        if isinstance(value, float):
            return "float"
        if isinstance(value, list):
            return "list"
        if isinstance(value, dict):
            return "dict"
        return "str"

    cfg_spec = [
        {
            "name": k,
            "default": v[0],
            "min": v[1],
            "max": v[2],
            "doc": v[3],
            "type": _cfg_type(v[0]),
        }
        for k, v in auto_engine.CFG_SPEC.items()
    ]

    meta_dict = {
        "actArgs": act_args,
        "edicts": edicts,
        "types": list(sim.TYPES),
        "provs": list(sim.PROVS),
        "roster": roster,
        "rosterFacs": roster_facs,
        "rosterDefaults": roster_defaults,
        "rosterCorrected": roster_corrected,
        "route0": auto_engine.ROUTE0,
        "cfgSpec": cfg_spec,
        "policies": policies,
    }

    # 若当前制品定义了专属标识常量（如用于隔离验收测试的 ARTIFACT_SIGNATURE），原样附加
    if hasattr(sim, "ARTIFACT_SIGNATURE"):
        meta_dict["artifactSignature"] = getattr(sim, "ARTIFACT_SIGNATURE")

    return {
        "code": 0,
        "stderr": "",
        "meta": meta_dict,
        "ms": int((time.time() - started) * 1000),
    }


def handle_open_op(payload: dict) -> dict:
    started = time.time()
    op = payload.get("open_op")
    if op not in ("prompt", "check", "cache_key"):
        return {
            "code": 2,
            "stderr": "未知的 open_op：%r（只认 prompt / check / cache_key）" % (op,),
            "ms": 0,
        }

    try:
        import openedict as om  # noqa: PLC0415
        import sim  # noqa: PLC0415
    except Exception as exc:  # noqa: BLE001
        return {"code": 1, "stderr": "导入 openedict/sim 失败：%r" % (exc,), "ms": 0}

    edict = payload.get("edict") or ""

    if op == "cache_key":
        try:
            return {
                "code": 0,
                "stderr": "",
                "key": om.cache_key(edict),
                "norm": om.norm(edict),
                "ms": int((time.time() - started) * 1000),
            }
        except Exception as exc:  # noqa: BLE001
            return {"code": 1, "stderr": "算缓存键失败：%r" % (exc,), "ms": 0}

    w = payload.get("world") or {}
    if not isinstance(w, dict) or "active" not in w:
        return {"code": 2, "stderr": "world 不合法（至少要含 active）", "ms": 0}

    if op == "prompt":
        try:
            return {
                "code": 0,
                "stderr": "",
                "sys": om.OPEN_SYS,
                "prompt": om.open_prompt(sim, w, edict, payload.get("hint") or ""),
                "ms": int((time.time() - started) * 1000),
            }
        except Exception as exc:  # noqa: BLE001
            return {"code": 1, "stderr": "生成开放提示词失败：%r" % (exc,), "ms": 0}

    plan = payload.get("plan")
    if not isinstance(plan, dict):
        return {"code": 2, "stderr": "plan 必须是对象", "ms": 0}

    try:
        p = om.validate(sim, w, plan, edict)
        om.cards(w, p)
        pr = om.price(sim, w, p)
    except om.OpenError as exc:
        msg = str(exc)
        fatal = any(x in msg for x in ("白得之利", "至多", "已在办", "总会账本铁律"))
        return {
            "code": 3,
            "stderr": "",
            "ok": False,
            "error": msg,
            "fatal": fatal,
            "ms": int((time.time() - started) * 1000),
        }
    except Exception as exc:  # noqa: BLE001
        return {"code": 1, "stderr": "校验异常：%r" % (exc,), "ms": 0}

    return {
        "code": 0,
        "stderr": "",
        "ok": True,
        "estimate": {
            "cost": pr["cost"],
            "benefit": pr["benefit"],
            "factor": pr["factor"],
            "verdict": pr["verdict"],
            "dc": pr["dc"],
            "dc_parts": pr["dc_parts"],
            "pays": pr["pays"],
            "hurt": pr["hurt"],
            "repeat": pr.get("repeat", 0),
        },
        "projectCount": len(p["projects"]),
        "decreeCount": len(p["decrees"]),
        "ms": int((time.time() - started) * 1000),
    }


def handle_org_op(payload: dict) -> dict:
    started = time.time()
    kind = payload.get("org_op")
    if kind in ("extract", "route_of", "test_dispatch"):
        try:
            import dispatch as mod  # noqa: PLC0415
        except Exception as exc:  # noqa: BLE001
            return {"code": 1, "stderr": "导入 dispatch 失败：%r" % (exc,), "ms": 0}
    else:
        try:
            import authority_change as mod  # noqa: PLC0415
        except Exception as exc:  # noqa: BLE001
            return {"code": 1, "stderr": "导入 authority_change 失败：%r" % (exc,), "ms": 0}

    try:
        res = mod.op(payload)
        if isinstance(res, dict) and "ms" not in res:
            res["ms"] = int((time.time() - started) * 1000)
        return res
    except Exception as exc:  # noqa: BLE001
        return {"code": 1, "stderr": "执行 org_op 失败：%r" % (exc,), "ms": int((time.time() - started) * 1000)}


def main():
    try:
        raw = sys.stdin.read()
        if not raw:
            res = {"code": 2, "stderr": "缺少 stdin 输入 JSON"}
        else:
            payload = json.loads(raw)
            if payload.get("text_op"):
                res = handle_text_op(payload)
            elif payload.get("meta_op"):
                res = handle_meta_op(payload)
            elif payload.get("open_op"):
                res = handle_open_op(payload)
            elif payload.get("org_op"):
                res = handle_org_op(payload)
            else:
                res = {"code": 2, "stderr": "runner 未识别的载荷类型"}
    except Exception as exc:  # noqa: BLE001
        res = {"code": 1, "stderr": "runner 内部异常：%r" % (exc,)}

    sys.stdout.write(json.dumps(res, ensure_ascii=False))
    sys.stdout.flush()
    sys.exit(0 if res.get("code") in (0, 2, 3) else 1)


if __name__ == "__main__":
    main()
