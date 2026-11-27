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
import io
import json
import os
import re
import shutil
import subprocess
import sys
import tempfile
import time
import zlib
from http.server import BaseHTTPRequestHandler

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))

import store  # noqa: E402  同目录模块
import manifest as engine_manifest  # noqa: E402  制品清单模块
import ops as engine_ops  # noqa: E402  共享纯计算操作核心

# /var/task/api/engine/index.py → /var/task（引擎源码所在，部署根）
APP_DIR = os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
ENGINE = os.path.join(APP_DIR, "sim.py")
DEFAULT_TIMEOUT = 60.0
MAX_TIMEOUT = 300.0
# HTTP 入参上限：防恶意大请求与 gzip 压缩炸弹耗尽内存（1800 旬大档解压后远低于 64MB）
MAX_REQUEST_BODY_BYTES = 16 * 1024 * 1024
MAX_DECOMPRESSED_BODY_BYTES = 64 * 1024 * 1024


class _PayloadTooLargeError(ValueError):
    """请求体或 gzip 解压后体积超过上限（对应 HTTP 413）。"""


def _decompress_gzip_bounded(raw: bytes, max_bytes: int = MAX_DECOMPRESSED_BODY_BYTES) -> bytes:
    """流式分块解压 gzip，超过 max_bytes 立即中止并抛 _PayloadTooLargeError。"""
    chunks: list[bytes] = []
    total = 0
    with gzip.GzipFile(fileobj=io.BytesIO(raw), mode="rb") as gz:
        while True:
            chunk = gz.read(65536)
            if not chunk:
                break
            total += len(chunk)
            if total > max_bytes:
                raise _PayloadTooLargeError("gzip 解压后超过上限（%d 字节）" % (max_bytes,))
            chunks.append(chunk)
    return b"".join(chunks)

def _engine_env(artifact_dir: str | None = None) -> dict:
    """引擎的运行环境：白名单按名放行，并确保目标制品目录置于 PYTHONPATH 首位。"""
    return engine_manifest.build_engine_env(artifact_dir)


def text_op(payload: dict) -> dict:
    """不调模型的纯文本 op：`normalize` 与 `numbers_in`（W3），委托给共享 `ops.py`。"""
    return engine_ops.run_text_op(payload, sys_path_dir=APP_DIR)


def meta_op(payload: dict) -> dict:
    """规则元数据（W3 提示词与校验要用），委托给共享 `ops.py`。"""
    return engine_ops.run_meta_op(payload, sys_path_dir=APP_DIR)


def open_op(payload: dict) -> dict:
    """开放旨意的纯计算：提示词、校验/定价、缓存键（W3），委托给共享 `ops.py`。"""
    return engine_ops.run_open_op(payload, sys_path_dir=APP_DIR)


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
        return engine_ops.run_org_op(payload, sys_path_dir=APP_DIR) if is_current_artifact else _run_subprocess_op(artifact_dir, payload)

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

        # 超时时目录可能是半截状态，不交给上层落库；正常路径单趟打包并生成清单
        if timed_out:
            files, manifest = None, None
        else:
            files, manifest = store.pack_with_manifest(tmp)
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


def _is_production_env(env: dict[str, str] | None = None) -> bool:
    """判定当前是否处于线上/生产部署态（Fail-Closed，与 src/auth/env.ts 同口径）。"""
    target = os.environ if env is None else env
    if target.get("NODE_ENV") == "production":
        return True
    if target.get("XCHAO_ENV") == "production":
        return True
    if target.get("VERCEL") or target.get("VERCEL_ENV"):
        return True
    return False


class handler(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"

    # —— 门：函数是公网可写的计算端点，必须带 token ——
    def _authorized(self) -> bool:
        expected = os.environ.get("ENGINE_TOKEN", "")
        if not expected:
            # 没配 token：任意生产态（Vercel、NODE_ENV=production、XCHAO_ENV=production）一律 Fail-Closed
            return not _is_production_env()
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
        raw_len_header = self.headers.get("content-length")
        try:
            content_length = int(raw_len_header or 0)
        except ValueError:
            self._send(400, {"error": "Content-Length 不合法"})
            return
        if content_length < 0:
            self._send(400, {"error": "Content-Length 不能为负数"})
            return
        if content_length > MAX_REQUEST_BODY_BYTES:
            self._send(413, {"error": "请求体超过上限（%d 字节）" % (MAX_REQUEST_BODY_BYTES,)})
            return

        raw = self.rfile.read(content_length)
        if (self.headers.get("content-encoding") or "").lower() == "gzip":
            try:
                raw = _decompress_gzip_bounded(raw, MAX_DECOMPRESSED_BODY_BYTES)
            except _PayloadTooLargeError as exc:
                self._send(413, {"error": str(exc)})
                return
            except (EOFError, OSError, zlib.error) as exc:
                self._send(400, {"error": "gzip 解压失败：%r" % (exc,)})
                return
        try:
            payload = json.loads(raw.decode("utf-8"))
        except Exception as exc:  # noqa: BLE001
            self._send(400, {"error": "请求不是合法 JSON：%r" % (exc,)})
            return
        if not isinstance(payload, dict):
            self._send(400, {"error": "请求体必须是 JSON 对象"})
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
