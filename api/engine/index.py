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
import shutil
import subprocess
import sys
import tempfile
import time
from http.server import BaseHTTPRequestHandler

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))

import store  # noqa: E402  同目录模块

# /var/task/api/engine/index.py → /var/task（引擎源码所在，部署根）
APP_DIR = os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
ENGINE = os.path.join(APP_DIR, "sim.py")
DEFAULT_TIMEOUT = 60.0
MAX_TIMEOUT = 300.0


def _python_path() -> str:
    """把当前解释器的 sys.path 传给子进程。

    Vercel 的 Python 运行时把依赖装在 `/var/task/_vendor` 并只在**函数进程**里
    往 `sys.path` 塞这一条（不是 PYTHONPATH），所以 `subprocess` 起的子进程看不到
    numpy——`abm on` 会直接 ModuleNotFoundError。这里显式继承一遍。
    """
    parts = [p for p in sys.path if p and p != "." and os.path.isdir(p)]
    inherited = os.environ.get("PYTHONPATH", "")
    if inherited:
        parts.extend(x for x in inherited.split(os.pathsep) if x)
    return os.pathsep.join(dict.fromkeys(parts))


def _engine_env() -> dict:
    """引擎的运行环境：与本地直接跑 Python 时保持一致，才能逐字节对拍。"""
    env = dict(os.environ)
    env["PYTHONHASHSEED"] = "0"  # 哈希随机化会让 set 遍历次序漂移，对拍会假失败
    env["TZ"] = "Asia/Shanghai"  # 备份文件名、叫醒计数都看本地时间；与线上一致
    env["PYTHONIOENCODING"] = "utf-8"
    env["PYTHONDONTWRITEBYTECODE"] = "1"  # 函数目录只读，别试图写 __pycache__
    env["PYTHONPATH"] = _python_path()
    for key in ("DATABASE_URL", "DATABASE_URL_UNPOOLED", "APP_SECRET", "APP_PASSWORD",
                "ENGINE_TOKEN", "CRON_SECRET"):
        env.pop(key, None)  # 引擎不需要、也不该看见任何凭据（含本函数自己的 token）
    return env


def run(payload: dict) -> dict:
    """跑一次引擎：目录进 → CLI → 目录出。纯函数，不碰网络与数据库。"""
    argv = payload.get("argv") or []
    if not isinstance(argv, list) or not all(isinstance(x, str) for x in argv):
        return {"code": 2, "stdout": "", "stderr": "argv 必须是字符串数组", "files": None, "ms": 0}
    if any(x == "--world" or x.startswith("--world=") for x in argv):
        return {"code": 2, "stdout": "", "stderr": "--world 由函数指定，调用方不要传", "files": None, "ms": 0}

    timeout = payload.get("timeout")
    timeout = DEFAULT_TIMEOUT if timeout is None else min(float(timeout), MAX_TIMEOUT)

    tmp = tempfile.mkdtemp(prefix="xchao-")
    started = time.time()
    try:
        store.unpack(payload.get("files") or {}, tmp)
        cmd = [sys.executable, ENGINE, "--world", os.path.join(tmp, "world.json")] + argv
        try:
            proc = subprocess.run(
                cmd,
                cwd=tmp,
                capture_output=True,
                env=_engine_env(),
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
    for dirpath, _dirnames, filenames in os.walk(path):
        for name in filenames:
            full = os.path.join(dirpath, name)
            try:
                if not os.path.islink(full):
                    total += os.path.getsize(full)
            except OSError:
                pass
    return total


def diag() -> dict:
    """自检：函数体积（Vercel 上限 250MB 解压后）、numpy 是否可用、引擎文件是否齐。"""
    try:
        import numpy as np

        numpy_version = np.__version__
        numpy_dir = os.path.dirname(np.__file__)
        numpy_bytes = _dir_size(numpy_dir)
    except Exception as exc:  # noqa: BLE001
        numpy_version, numpy_dir, numpy_bytes = "ERR:%r" % (exc,), None, 0

    engines = ["sim.py", "socsim.py", "auto.py", "shangci.py", "xiangbing.py",
               "qi.py", "zonghui.py", "openedict.py", "opennorm.py"]
    return {
        "python": sys.version.split()[0],
        "numpy": numpy_version,
        "numpyDir": numpy_dir,
        "numpyBytes": numpy_bytes,
        "functionBytes": _dir_size(APP_DIR),
        "engineFiles": {name: os.path.exists(os.path.join(APP_DIR, name)) for name in engines},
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

    port = int(os.environ.get("ENGINE_PORT", "8787"))
    print("engine listening on http://127.0.0.1:%d" % port, flush=True)
    ThreadingHTTPServer(("127.0.0.1", port), handler).serve_forever()
