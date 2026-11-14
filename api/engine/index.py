"""Vercel Python 函数入口：引擎服务化（W1）。

契约：**结构化 argv 进，结算 stdout/退出码/目录出。**

    POST /api/engine
      Authorization: Bearer $ENGINE_TOKEN
      { "argv": ["act","--type","拨款","--target","E04","--amount","30","--actor","秦惊鸿"],
        "files": {"world.json": "<base64>", "log.md": "<base64>", ...},   # 整目录
        "timeout": 60 }

    200 { "code": 0, "stdout": "...", "stderr": "", "files": {...}, "manifest": [...], "ms": 161 }

几条不能破的规矩（工单 §2 / SPEC §5.3.3）：

1. **以子进程原样传 argv。** `sim.py:1203–1232` 按 `sys.argv` 里出现的字面词注册子命令
   （`zh`/`qi`/`shang`/`xiang`/`auto`/`abm`/`policy`/`open`/`play`），为的是旧命令的
   `--help` 与报错输出逐字节不变。所以这里既不 import sim.py，也不合成参数，更不"修正"
   任何文案——`subprocess` 原样转发，输出原样返回。
2. **`--world` 是全局参数，必须在子命令之前**，所以由本文件拼在最前面，调用方给的 argv
   里不该再带 `--world`。
3. **退出码就是 API 状态码**：0 成功／2 类型不支持／3 拒办／4 模型不可用／5 世外待票拟。
   本文件不改写退出码，只如实回传；超时另记 124。
4. **不推进、不写档由引擎自己保证**：报错路径下引擎不会写 world/log。函数这侧只负责
   把跑完的目录原样交回，落不落库由 Node 层在事务里决定。
"""

from __future__ import annotations

import gzip
import hmac
import json
import os
import re
import shutil
import subprocess
import sys
import tempfile
import time
from http.server import BaseHTTPRequestHandler

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))

import store  # noqa: E402  同目录模块
import manifest as engine_manifest  # noqa: E402  制品清单模块

# /var/task/api/engine/index.py → /var/task（引擎源码所在，部署根）
APP_DIR = os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
ENGINE = os.path.join(APP_DIR, "sim.py")
DEFAULT_TIMEOUT = 60.0
MAX_TIMEOUT = 300.0

def _engine_env(artifact_dir: str | None = None) -> dict:
    """引擎的运行环境：白名单按名放行，并确保目标制品目录置于 PYTHONPATH 首位。"""
    return engine_manifest.build_engine_env(artifact_dir)



def text_op(payload: dict) -> dict:
    """不调模型的纯文本 op：`normalize` 与 `numbers_in`（W3）。

    为什么留在这里、不在 TS 里另写一份（工单 §1.1）：`openedict.py:205,221` 的
    `_amt()` / `_amt_in_edict()` 直接 `import play` 用 `play.normalize` 与
    `play.numbers_in` 来判「模型给的数额见不见于原旨」。若 TS 另写一份，两边对同一句
    原旨的规范化结果可能不同，**开放旨意的缓存键就对不上了**——同一句话在
    「TS 算出的键」与「Python 算出的键」下落进两个缓存槽，重下会重复扣钱。

    所以 TS 侧一律调这个 op。它只读文本、不读档、不起子进程、不碰模型。

        {"text_op": "normalize", "args": ["朕欲开海禁，许浙闽通商。"]}
        → {"code": 0, "result": ["开海许浙闽通商"], "ms": 3}

        {"text_op": "numbers_in", "args": ["拨银三十万两"]}
        → {"code": 0, "result": [[30.0]], "ms": 1}

    `play.py` 是**惰性导入**的（模块头注明「旧命令永不触及本模块与模型」），
    这里显式导入它只用到两个纯函数，不触发任何模型调用。
    """
    started = time.time()
    name = payload.get("text_op")
    args = payload.get("args") or []
    if name not in ("normalize", "numbers_in"):
        return {"code": 2, "stderr": "未知的 text_op：%r（只认 normalize / numbers_in）" % (name,),
                "result": None, "ms": 0}
    if not isinstance(args, list) or not all(isinstance(x, str) for x in args):
        return {"code": 2, "stderr": "args 必须是字符串数组", "result": None, "ms": 0}

    sys.path.insert(0, APP_DIR)
    try:
        import play  # noqa: PLC0415  只用纯文本函数，不调模型
    except Exception as exc:  # noqa: BLE001
        return {"code": 1, "stderr": "导入 play.py 失败：%r" % (exc,), "result": None,
                "ms": int((time.time() - started) * 1000)}

    try:
        if name == "normalize":
            result = [play.normalize(x) for x in args]
        else:
            # set 不是 JSON 类型，排好序交出去，便于逐字节对拍
            result = [sorted(play.numbers_in(x)) for x in args]
    except Exception as exc:  # noqa: BLE001
        return {"code": 1, "stderr": "text_op 失败：%r" % (exc,), "result": None,
                "ms": int((time.time() - started) * 1000)}
    return {"code": 0, "stderr": "", "result": result, "ms": int((time.time() - started) * 1000)}


def meta_op(payload: dict) -> dict:
    """规则元数据（W3 提示词与校验要用）。

    为什么要由引擎吐、而不在 TS 里抄一份：`ACT_ARGS` / `EDICTS` / `PROVS` / 名册
    都是**规则数据**，会随引擎迭代。抄进 TS 就等于给同一份规则留了两个源，
    迟早对不上（W3 的提示词里连「哪些类别可用哪些参数」都是从这里推出来的）。

        {"meta_op": true}
        → {"code": 0, "meta": {actArgs, edicts, types, provs, roster, duty, policies}, "ms": 2}

    这是纯读操作：不读档、不写档、不起子进程、不调模型。
    """
    started = time.time()
    sys.path.insert(0, APP_DIR)
    try:
        import sim  # noqa: PLC0415
        import auto as auto_engine  # noqa: PLC0415  只读规则表
    except Exception as exc:  # noqa: BLE001
        return {"code": 1, "stderr": "导入 sim.py/auto.py 失败：%r" % (exc,), "meta": None, "ms": 0}

    act_args = []
    for flags, kw, used in sim.ACT_ARGS:
        flag = flags[0][2:]                       # 提示词里用旗标名（如 on-done）
        name = flag.replace("-", "_")             # 校验时按 dest 名匹配（如 on_done）
        item = {"name": name, "flag": flag, "used": sorted(used) if used else []}
        if kw.get("help"):
            item["help"] = kw["help"]
        act_args.append(item)

    edicts = [{"name": e["name"], "doc": e.get("doc", "")} for e in sim.EDICTS if e["cat"] == "旨意"]
    policies = [
        {"name": e["name"], "provs": list(e.get("provs") or []), "rng": list(e.get("rng") or [0, 0]),
         "turns": e.get("turns", 0), "doc": e.get("doc", "")}
        for e in sim.EDICTS if e["cat"] == "政令"
    ]
    # 旧提示词契约保持不变；组织页单独读取引擎预设的归属/分管，浏览不物化存档。
    roster_pairs = sim.roster_map(None)
    roster = {n: v[0] for n, v in roster_pairs.items()}
    roster_facs = {n: v[1] for n, v in roster_pairs.items()}
    # 缺名册的旧档启用组织扩展时用什么？
    #
    # **必须用「当前世界实际生效的那份」**，也就是 `sim.roster_map(w)` 在缺字段时
    # 返回的 `sim.ROSTER`。不能套 `ROSTER_FIX`：那是 `zonghui.materialize` 在
    # 「首次物化名册」这个显式动作里做的更正（谢昭宁 言官→次辅·内阁、
    # 沈知微 内廷→德妃·总会 COO）。技术启用只该保全旧语义，**不顺带做另一次更正**——
    # 否则启用这一步就静默改了两个人的官职，人数没变也照样是语义变了。
    #
    # `org` / `fen`（所属与分管）仍从 `ROSTER_META` 补：那是「归属」不是「官职」，
    # 旧档本来就没有这两个字段，不补则无法建组织。
    roster_defaults = [
        {"name": n, "post": p, "fac": f,
         "org": sim.ROSTER_META.get(n, ("朝廷", p))[0],
         "fen": sim.ROSTER_META.get(n, (None, p))[1],
         "since": 0,
         "by": "ROSTER 常量"}
        for n, (p, f) in sim.ROSTER.items()
    ]
    # 若要用「更正后的新局剧本」（`roster init` 物化的那份），单独给出来。
    # 技术启用**不用**它；要采用必须先列出业务差异与依据（审阅 R1 的要求）。
    roster_corrected = [
        {"name": n, "post": p, "fac": f,
         "org": sim.ROSTER_META.get(n, ("朝廷", p))[0],
         "fen": sim.ROSTER_META.get(n, (None, p))[1],
         "since": 0,
         "by": "ROSTER 常量（更正 10:50）"}
        for n, (p, f) in ((n, sim.ROSTER_FIX.get(n, pf)) for n, pf in sim.ROSTER.items())
    ]
    # 流程参数的默认值/上下限也由引擎吐，TS 不抄一份——F04 的越界校验要用。
    def _cfg_type(value):
        # JSON 会把 10.0 与 10 都写成数字；显式带类型，TS 才知道该不该要求整数。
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
        {"name": k, "default": v[0], "min": v[1], "max": v[2], "doc": v[3],
         "type": _cfg_type(v[0])}
        for k, v in auto_engine.CFG_SPEC.items()
    ]
    return {
        "code": 0,
        "stderr": "",
        "meta": {
            "actArgs": act_args,
            "edicts": edicts,
            "types": list(sim.TYPES),
            "provs": list(sim.PROVS),
            "roster": roster,
            # 新增：派系。旧档没有存档名册时，网页端靠它兜底组织视图的派系显示。
            "rosterFacs": roster_facs,
            "rosterDefaults": roster_defaults,
            # 「更正后的新局剧本」：技术启用不采用，只作对照。要采用须单列业务差异。
            "rosterCorrected": roster_corrected,
            # 事件路由初值：TS 校验新类目是否已存在时用（不在 TS 抄 ROUTE0）。
            "route0": auto_engine.ROUTE0,
            # 流程参数表：键、默认值、上下限、说明（F04 越界校验的唯一来源）。
            "cfgSpec": cfg_spec,
            "policies": policies,
        },
        "ms": int((time.time() - started) * 1000),
    }


def open_op(payload: dict) -> dict:
    """开放旨意的纯计算：提示词、校验/定价、缓存键（W3）。

    为什么这些不搬去 TS：`openedict.py` 的 `validate` / `cards` / `price` 是**价目表与
    规矩**本身（档位→数值、守恒折减、6 旬递减、事项上限），搬一份就等于给同一套平衡
    留了两个源。TS 只负责「调模型、按 hint 重试、把缓存放进存档目录」。

    三条子操作：

        {"open_op": "prompt",    "edict": "…", "hint": "", "world": {...}}
          → {"sys": OPEN_SYS, "prompt": "…"}

        {"open_op": "check",     "edict": "…", "plan": {...}, "world": {...}}
          → {"ok": true,  "estimate": {cost, benefit, factor, verdict, dc, dc_parts, pays, …}}
          → {"ok": false, "error": "此旨只有好处而无任何代价…", "fatal": bool}

        {"open_op": "cache_key", "edict": "…"}
          → {"key": "a1b2…", "norm": "开海许浙闽通商"}

    **缓存键必须在这里算。** 它用的是 `opennorm.normalize_edict`（不是 `play.normalize`）；
    TS 若自己规范化，同一句话会算出两个键、落进两个缓存槽，重下就重复扣钱。

    `world` 由调用方直接传（只读）。这些子操作不写档、不起子进程、不调模型。
    """
    started = time.time()
    op = payload.get("open_op")
    if op not in ("prompt", "check", "cache_key"):
        return {"code": 2, "stderr": "未知的 open_op：%r（只认 prompt / check / cache_key）" % (op,),
                "ms": 0}

    sys.path.insert(0, APP_DIR)
    try:
        import openedict as om  # noqa: PLC0415
        import sim  # noqa: PLC0415
    except Exception as exc:  # noqa: BLE001
        return {"code": 1, "stderr": "导入 openedict/sim 失败：%r" % (exc,), "ms": 0}

    edict = payload.get("edict") or ""

    if op == "cache_key":
        try:
            return {"code": 0, "stderr": "", "key": om.cache_key(edict), "norm": om.norm(edict),
                    "ms": int((time.time() - started) * 1000)}
        except Exception as exc:  # noqa: BLE001
            return {"code": 1, "stderr": "算缓存键失败：%r" % (exc,), "ms": 0}

    w = payload.get("world") or {}
    if not isinstance(w, dict) or "active" not in w:
        return {"code": 2, "stderr": "world 不合法（至少要含 active）", "ms": 0}

    if op == "prompt":
        try:
            return {
                "code": 0, "stderr": "",
                "sys": om.OPEN_SYS,
                "prompt": om.open_prompt(sim, w, edict, payload.get("hint") or ""),
                "ms": int((time.time() - started) * 1000),
            }
        except Exception as exc:  # noqa: BLE001
            return {"code": 1, "stderr": "生成开放提示词失败：%r" % (exc,), "ms": 0}

    # check：validate → cards → price，与 play.open_parse 同序
    plan = payload.get("plan")
    if not isinstance(plan, dict):
        return {"code": 2, "stderr": "plan 必须是对象", "ms": 0}
    try:
        P = om.validate(sim, w, plan, edict)
        om.cards(w, P)
        pr = om.price(sim, w, P)
    except om.OpenError as exc:
        msg = str(exc)
        # 与 play.open_parse 同一条判别：规矩性拒办不再重拆
        fatal = any(x in msg for x in ("白得之利", "至多", "已在办", "总会账本铁律"))
        return {"code": 3, "stderr": "", "ok": False, "error": msg, "fatal": fatal,
                "ms": int((time.time() - started) * 1000)}
    except Exception as exc:  # noqa: BLE001
        return {"code": 1, "stderr": "校验异常：%r" % (exc,), "ms": 0}

    return {
        "code": 0, "stderr": "", "ok": True,
        "estimate": {
            "cost": pr["cost"], "benefit": pr["benefit"], "factor": pr["factor"],
            "verdict": pr["verdict"], "dc": pr["dc"], "dc_parts": pr["dc_parts"],
            "pays": pr["pays"], "hurt": pr["hurt"], "repeat": pr.get("repeat", 0),
        },
        "projectCount": len(P["projects"]), "decreeCount": len(P["decrees"]),
        "ms": int((time.time() - started) * 1000),
    }


def _run_subprocess_op(artifact_dir: str, payload: dict) -> dict:
    started = time.time()
    runner_script = os.path.join(APP_DIR, "api", "engine", "runner.py")
    cmd = [sys.executable, runner_script]
    env = _engine_env(artifact_dir)
    try:
        proc = subprocess.run(
            cmd,
            input=json.dumps(payload, ensure_ascii=False).encode("utf-8"),
            capture_output=True,
            env=env,
            cwd=artifact_dir,
            timeout=DEFAULT_TIMEOUT,
        )
        try:
            res = json.loads(proc.stdout.decode("utf-8", "replace"))
            return res
        except Exception as exc:  # noqa: BLE001
            return {
                "code": 1,
                "stderr": "子进程 runner 输出解析失败：%r，stderr：%s" % (exc, proc.stderr.decode("utf-8", "replace")),
                "ms": int((time.time() - started) * 1000),
            }
    except subprocess.TimeoutExpired:
        return {"code": 124, "stderr": "op 超时", "ms": int((time.time() - started) * 1000)}


def run(payload: dict) -> dict:
    """跑一次引擎：目录进 → CLI → 目录出。纯函数，不碰网络与数据库。"""
    artifact_id = payload.get("artifactId")
    try:
        art, artifact_dir = engine_manifest.resolve_artifact_dir(artifact_id, APP_DIR)
    except Exception as exc:  # noqa: BLE001
        return {"code": 1, "stdout": "", "stderr": "解析规则制品失败：%s" % (exc,), "files": None, "ms": 0}

    manifest_tree_digest = art.get("pythonTreeDigest", "")
    expected_digest = payload.get("pythonTreeDigest")
    if expected_digest and expected_digest != manifest_tree_digest:
        return {
            "code": 1,
            "stdout": "",
            "stderr": "pythonTreeDigest 不匹配：期望 %s，制品清单为 %s" % (expected_digest, manifest_tree_digest),
            "files": None,
            "ms": 0,
        }

    # 执行前真实核对实际文件摘要（设计 §3.2 第 3 步，按进程缓存）：实算 <artifactDir> 树摘要 == 清单摘要
    art_py_files = sorted((art.get("pythonFiles") or {}).keys()) or None
    ok, err_msg = engine_manifest.verify_artifact_tree_digest(artifact_dir, manifest_tree_digest, art_py_files)
    if not ok:
        return {
            "code": 1,
            "stdout": "",
            "stderr": "规则制品完整性校验失败（Fail-Closed）：%s" % (err_msg,),
            "files": None,
            "ms": 0,
        }

    started = time.time()
    manifest = engine_manifest.get_manifest()
    # 仅当目标制品就是当前部署宿主目录时（APP_DIR），才在进程内执行（保 0ms 延迟，R4）；
    # 其他任何独立/快照/合成制品一律起独立子进程隔离分派
    is_current_artifact = (os.path.abspath(artifact_dir) == os.path.abspath(APP_DIR))

    # 纯计算 op：当前制品留在此进程内执行；非当前制品起独立子进程隔离分派
    if payload.get("text_op"):
        return text_op(payload) if is_current_artifact else _run_subprocess_op(artifact_dir, payload)
    if payload.get("meta_op"):
        return meta_op(payload) if is_current_artifact else _run_subprocess_op(artifact_dir, payload)
    if payload.get("open_op"):
        return open_op(payload) if is_current_artifact else _run_subprocess_op(artifact_dir, payload)
    if payload.get("org_op"):
        if is_current_artifact:
            org_dir = os.path.join(APP_DIR, "api", "org")
            if org_dir not in sys.path:
                sys.path.insert(0, org_dir)
            kind = payload.get("org_op")
            try:
                if kind in ("extract", "route_of"):
                    import dispatch as disp_mod  # noqa: PLC0415
                    return disp_mod.op(payload)
                else:
                    import authority_change as auth_mod  # noqa: PLC0415
                    return auth_mod.op(payload)
            except Exception as exc:  # noqa: BLE001
                return {"code": 1, "stderr": "执行 org_op 失败：%r" % (exc,), "ms": int((time.time() - started) * 1000)}
        return _run_subprocess_op(artifact_dir, payload)

    argv = payload.get("argv") or []
    if not isinstance(argv, list) or not all(isinstance(x, str) for x in argv):
        return {"code": 2, "stdout": "", "stderr": "argv 必须是字符串数组", "files": None, "ms": 0}
    if any(x == "--world" or x.startswith("--world=") for x in argv):
        return {"code": 2, "stdout": "", "stderr": "--world 由函数指定，调用方不要传", "files": None, "ms": 0}

    timeout = payload.get("timeout")
    timeout = DEFAULT_TIMEOUT if timeout is None else min(float(timeout), MAX_TIMEOUT)

    tmp = tempfile.mkdtemp(prefix="xchao-")
    try:
        store.unpack(payload.get("files") or {}, tmp)
        engine_script = os.path.join(artifact_dir, "sim.py")
        cmd = [sys.executable, engine_script, "--world", os.path.join(tmp, "world.json")] + argv
        try:
            proc = subprocess.run(
                cmd,
                cwd=tmp,
                capture_output=True,
                env=_engine_env(artifact_dir),
                timeout=timeout,
            )
            code = proc.returncode
            out = proc.stdout.decode("utf-8", "replace")
            err = proc.stderr.decode("utf-8", "replace")
            timed_out = False
        except subprocess.TimeoutExpired as exc:
            code = 124
            out = (exc.stdout or b"").decode("utf-8", "replace")
            err = "引擎超时（%ss）" % timeout
            timed_out = True

        # 超时时目录可能是半截状态，不交给上层落库
        files = None if timed_out else store.pack(tmp)
        manifest = None if timed_out else store.manifest(tmp)
        return {
            "code": code,
            "stdout": out,
            "stderr": err,
            "files": files,
            "manifest": manifest,
            "ms": int((time.time() - started) * 1000),
            "timedOut": timed_out,
        }
    except ValueError as exc:
        return {"code": 2, "stdout": "", "stderr": str(exc), "files": None, "ms": int((time.time() - started) * 1000)}
    finally:
        shutil.rmtree(tmp, ignore_errors=True)


def _dir_size(path: str) -> int:
    total = 0
    for dirpath, dirnames, filenames in os.walk(path):
        # 排除开发环境中的巨大目录，避免自检遍历失控
        dirnames[:] = [d for d in dirnames if d not in (".git", "node_modules", ".next", "_regress", "_golden")]
        for name in filenames:
            full = os.path.join(dirpath, name)
            try:
                if not os.path.islink(full):
                    total += os.path.getsize(full)
            except OSError:
                pass
    return total


def diag() -> dict:
    """自检：函数体积（Vercel 上限 250MB 解压后）、numpy 是否可用、引擎文件是否齐、规则清单是否健全。"""
    try:
        import numpy as np

        numpy_version = np.__version__
        numpy_dir = os.path.dirname(np.__file__)
        numpy_bytes = _dir_size(numpy_dir)
    except Exception as exc:  # noqa: BLE001
        numpy_version, numpy_dir, numpy_bytes = "ERR:%r" % (exc,), None, 0

    engines = ["sim.py", "socsim.py", "auto.py", "shangci.py", "xiangbing.py",
               "qi.py", "zonghui.py", "openedict.py", "opennorm.py", "play.py", "evlog.py"]
    # play.py 必须在这个清单里、也必须进 vercel.json 的 includeFiles（W3 补）：
    # `text_op` 直接 import 它，`openedict._amt` 也会 import 它取 normalize。
    # 少了它，开放旨意一拆到带数额的 spend 就整条报 ModuleNotFoundError，
    # 而健康检查曾只列前九个、照样报绿——所以这里要显式列上。

    manifest_ok = False
    current_artifact_id = None
    artifacts_checked = {}
    try:
        m = engine_manifest.get_manifest()
        current_artifact_id = m.get("currentArtifactId")
        for aid, art_def in m.get("artifacts", {}).items():
            exec_path = art_def.get("executionPath", ".")
            adir = APP_DIR if exec_path == "." else (exec_path if os.path.isabs(exec_path) else os.path.join(APP_DIR, exec_path))
            art_py_files = sorted((art_def.get("pythonFiles") or {}).keys()) or None
            tree_ok, _ = engine_manifest.verify_artifact_tree_digest(adir, art_def.get("pythonTreeDigest", ""), art_py_files)
            artifacts_checked[aid] = {
                "valid": tree_ok,
                "pythonTreeDigest": art_def.get("pythonTreeDigest"),
            }
        manifest_ok = bool(
            current_artifact_id
            and current_artifact_id in artifacts_checked
            and bool(artifacts_checked)
            and all(isinstance(item, dict) and item.get("valid") is True for item in artifacts_checked.values())
        )
    except Exception as exc:  # noqa: BLE001
        artifacts_checked["error"] = str(exc)

    return {
        "python": sys.version.split()[0],
        "numpy": numpy_version,
        "numpyDir": numpy_dir,
        "numpyBytes": numpy_bytes,
        "functionBytes": _dir_size(APP_DIR),
        "engineFiles": {name: os.path.exists(os.path.join(APP_DIR, name)) for name in engines},
        "manifestOk": manifest_ok,
        "currentArtifactId": current_artifact_id,
        "artifactsChecked": artifacts_checked,
        "limitBytes": 250 * 1024 * 1024,
    }


class handler(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"

    # —— 门：函数是公网可写的计算端点，必须带 token ——
    def _authorized(self) -> bool:
        expected = os.environ.get("ENGINE_TOKEN", "")
        if not expected:
            # 没配 token：线上直接拒绝服务，本地（非 Vercel）放行
            return not os.environ.get("VERCEL")
        got = self.headers.get("authorization", "")
        # 恒定时间比较：与 src/auth/session.ts、password.ts 的口径一致。
        # 用 `==` 比 token 会按首个不同字节短路，理论上可被计时探测，而且与本项目
        # 别处的做法不一致。compare_digest 两边都要是 ASCII 字节串。
        return hmac.compare_digest(got.encode("utf-8"), ("Bearer " + expected).encode("utf-8"))

    def _send(self, status: int, payload: dict) -> None:
        body = json.dumps(payload, ensure_ascii=False).encode("utf-8")
        headers = [("Content-Type", "application/json; charset=utf-8"), ("Connection", "close")]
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
        self._send(200, {"ok": True, **diag()})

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
        result = run(payload)
        self._send(200, {"ok": True, **result})


if __name__ == "__main__":
    # 本地起一个同款服务（只在开发时用；线上走 Vercel 的 handler）
    from http.server import ThreadingHTTPServer

    class Server(ThreadingHTTPServer):
        request_queue_size = 128
        daemon_threads = True

    port = int(os.environ.get("ENGINE_PORT", "8787"))
    srv = Server(("127.0.0.1", port), handler)
    actual_port = srv.server_address[1]
    print("engine listening on http://127.0.0.1:%d" % actual_port, flush=True)
    srv.serve_forever()
