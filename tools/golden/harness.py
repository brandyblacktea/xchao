"""金标对拍的共用件：用例定义、沙盒准备、逐步记录、逐字节比较。

两条腿跑同一串命令：

- **根目录 Python**（`python3 sim.py …`，直接子进程）——导出金标。
- **网页引擎**（`api/engine/index.py` 的 `run()`，即线上那个 Python 函数的同一份代码；
  或 `--transport http` 时直接打线上函数）——跑同串后逐字节比。

为什么拿 `api/engine/index.py:run()` 当「网页引擎」：它就是部署上去的那份函数，
不经过 Vercel 的只是 HTTP 外壳。这样 CI 里没有 `ENGINE_TOKEN` 也能做真对拍，
而 `--transport http` 留给上线后复核（见工单 §6：验证靠 CI 和本地）。

**只写沙盒目录**（`_golden/`、`_regress/`），不碰仓库其他文件，不碰线上。

几条与引擎口径有关的约束，照 `tools/regress.py` 与 W1 的做法：

- `PYTHONHASHSEED=0`：不设的话 set 遍历次序会漂，对拍会假失败。
- `TZ=Asia/Shanghai`：备份文件名、叫醒计数看本地时间。
- `legacy` 模式以 `ref/live_world.json` 起跑，`init` 一律加 `--legacy`；`bal` 模式从 `init` 起跑。
- 备份文件名含时间戳，逐字节比之前必须归一（只留回合后缀），否则两次运行必然不同。
"""

from __future__ import annotations

import base64
import hashlib
import json
import os
import shutil
import subprocess
import sys

ROOT = os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
GOLDEN_DIR = os.path.join(ROOT, "_golden")
SANDBOX_DIR = os.path.join(GOLDEN_DIR, "_sandbox")  # 一切中间产物都落在 gitignore 的 _golden/ 下

# 引擎文件——工单 §0 规定这些一行都不许改，金标就是它们的照妖镜
ENGINE_FILES = (
    "sim.py", "auto.py", "shangci.py", "xiangbing.py", "qi.py",
    "zonghui.py", "openedict.py", "opennorm.py", "socsim.py", "play.py",
)

MODES = ("legacy", "bal")


def _gen_cmds():
    """复用 `tools/regress.py` 的 gen_cmds，口径与既有对拍完全一致。

    regress.py 第 13 行的目录断言默认仍要求根目录名含 `xchao-sim-dev`；金标要在
    `_golden/` 沙盒里跑，故用同一个环境变量开关放行（该开关本身就是 W2 加的可配口子）。
    """
    sys.path.insert(0, os.path.join(ROOT, "tools"))
    os.environ.setdefault("XCHAO_ALLOW_ANY_DIR", "1")
    import regress  # noqa: PLC0415

    return regress.gen_cmds


def commands(turns: int, seed: int) -> list[list[str]]:
    return _gen_cmds()(turns, seed)


def resolve_engine_dir(engine_dir: str | None = None) -> str:
    """解析目标引擎目录：显式参数 > XCHAO_FORCE_ARTIFACT_DIR > 仓库根目录。"""
    raw = engine_dir or os.environ.get("XCHAO_FORCE_ARTIFACT_DIR")
    return os.path.abspath(raw) if raw else ROOT


def engine_fingerprint(engine_dir: str | None = None) -> dict[str, str]:
    """引擎十个文件的 sha256，记进金标头：换了引擎，金标就该重做。"""
    base_dir = resolve_engine_dir(engine_dir)
    out = {}
    for name in ENGINE_FILES:
        path = os.path.join(base_dir, name)
        if os.path.exists(path):
            with open(path, "rb") as f:
                out[name] = hashlib.sha256(f.read()).hexdigest()
    return out


def sha256_bytes(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


# ── 沙盒 ──────────────────────────────────────────────────────────

def prepare_case(mode: str, workdir: str, engine_dir: str | None = None) -> str:
    """按模式准备起跑目录，返回 world.json 的路径。只写 workdir 里面。"""
    if mode not in MODES:
        raise ValueError("未知模式：%r（只认 %s）" % (mode, "/".join(MODES)))
    base_dir = resolve_engine_dir(engine_dir)
    wdir = os.path.join(workdir, "w")
    os.makedirs(wdir, exist_ok=True)
    world = os.path.join(wdir, "world.json")

    if mode == "legacy":
        for name in ("world.json", "log.md"):
            src = os.path.join(ROOT, "ref", "live_" + name)
            if not os.path.exists(src):
                raise FileNotFoundError("legacy 起跑需要 %s" % src)
            shutil.copy2(src, os.path.join(wdir, name))
    else:
        proc = subprocess.run(
            [sys.executable, os.path.join(base_dir, "sim.py"), "--world", world, "init"],
            cwd=base_dir, capture_output=True, env=_direct_env(base_dir),
        )
        if proc.returncode != 0:
            raise RuntimeError("bal 起跑 fail：%s" % proc.stderr.decode("utf-8", "replace")[-300:])
    return world


def _direct_env(engine_dir: str | None = None) -> dict[str, str]:
    base_dir = resolve_engine_dir(engine_dir)
    env = dict(os.environ)
    env["PYTHONHASHSEED"] = "0"
    env["TZ"] = "Asia/Shanghai"
    env["PYTHONIOENCODING"] = "utf-8"
    env["PYTHONDONTWRITEBYTECODE"] = "1"
    if os.path.abspath(base_dir) != os.path.abspath(ROOT):
        # 隔离冻结制品子目录的模块导入路径，禁止回落读取仓库根目录模块
        env["PYTHONPATH"] = os.pathsep.join([base_dir, os.path.join(base_dir, "api", "org")])
    for key in ("DATABASE_URL", "DATABASE_URL_UNPOOLED", "APP_SECRET", "APP_PASSWORD",
                "ENGINE_TOKEN", "CRON_SECRET"):
        env.pop(key, None)
    return env


# ── 两条腿 ────────────────────────────────────────────────────────

class DirectRunner:
    """根目录直接跑 Python（或指定 --engine-dir 制品目录）。"""

    name = "direct"

    def __init__(self, workdir: str, engine_dir: str | None = None) -> None:
        self.workdir = workdir
        self.engine_dir = resolve_engine_dir(engine_dir)

    def adopt(self, wdir: str) -> None:
        """直接跑时沙盒就是真身，无需交接。"""

    def flush(self, wdir: str) -> None:
        """同上。"""

    def run(self, argv: list[str]) -> dict:
        world = os.path.join(self.workdir, "w", "world.json")
        proc = subprocess.run(
            [sys.executable, os.path.join(self.engine_dir, "sim.py"), "--world", world] + argv,
            cwd=self.engine_dir, capture_output=True, env=_direct_env(self.engine_dir),
        )
        return {
            "rc": proc.returncode,
            "stdout": proc.stdout.decode("utf-8", "replace"),
            "stderr": proc.stderr.decode("utf-8", "replace"),
        }


class _RemoteRunner:
    """整目录进、整目录出的那种腿（函数 / 线上）。子类只管怎么发请求。"""

    name = "remote"

    def __init__(self) -> None:
        self._files: dict[str, str] = {}

    def adopt(self, wdir: str) -> None:
        self._files = read_dir(wdir)

    def flush(self, wdir: str) -> None:
        """把对端交回的目录落回沙盒，好按同一口径记账、也便于复盘。"""
        shutil.rmtree(wdir, ignore_errors=True)
        for rel, b64 in self._files.items():
            dst = os.path.join(wdir, *rel.split("/"))
            os.makedirs(os.path.dirname(dst) or wdir, exist_ok=True)
            with open(dst, "wb") as f:
                f.write(base64.b64decode(b64))

    def _accept(self, payload: dict) -> dict:
        if payload.get("files") is None:
            raise RuntimeError("对端没有回传目录（rc=%s）：%s"
                               % (payload.get("code"), (payload.get("stderr") or "")[:200]))
        self._files = payload["files"]
        return {"rc": payload["code"], "stdout": payload.get("stdout") or "",
                "stderr": payload.get("stderr") or ""}


class FunctionRunner(_RemoteRunner):
    """网页引擎：`api/engine/index.py` 的 run()，整目录进、整目录出。

    只跳过 Vercel 的 HTTP 外壳，跑的是部署上去的那份代码——所以 CI 里没有
    `ENGINE_TOKEN` 也能做真对拍。
    """

    name = "function"

    def __init__(self, allow_stale: bool = False, engine_dir: str | None = None) -> None:
        super().__init__()
        import importlib.util  # noqa: PLC0415

        self.engine_dir = resolve_engine_dir(engine_dir)
        self.allow_stale = allow_stale
        api_engine_dir = os.path.join(ROOT, "api", "engine")
        sys.path.insert(0, api_engine_dir)
        spec = importlib.util.spec_from_file_location("xchao_engine_index", os.path.join(api_engine_dir, "index.py"))
        module = importlib.util.module_from_spec(spec)
        sys.modules["xchao_engine_index"] = module
        spec.loader.exec_module(module)
        import manifest as em  # noqa: PLC0415
        if allow_stale:
            # 允许对拍在引擎源码修改中（新制品发布前）仍验证网页引擎函数 run()
            em.verify_artifact_tree_digest = lambda ad, ed, *_args: (True, "")
        self._manifest_mod = em
        self._run = module.run
        self._module = module

    def run(self, argv: list[str]) -> dict:
        # 只在本地测试函数入口补传 STRICT 与测试指定的制品目录；生产白名单与故障注入变量均不放宽。
        from unittest.mock import patch
        original_env = self._module._engine_env
        original_resolve = self._manifest_mod.resolve_artifact_dir
        target_dir = self.engine_dir

        def strict_env(artifact_dir=None):
            env = original_env(artifact_dir)
            if os.environ.get("XCHAO_EVLOG_STRICT") == "1":
                env["XCHAO_EVLOG_STRICT"] = "1"
            return env

        def scoped_resolve(artifact_id=None, app_dir=None):
            if os.path.abspath(target_dir) != os.path.abspath(ROOT):
                m = self._manifest_mod.get_manifest()
                for art_def in m.get("artifacts", {}).values():
                    ep = art_def.get("executionPath", ".")
                    cand = os.path.abspath(ROOT if ep == "." else (ep if os.path.isabs(ep) else os.path.join(ROOT, ep)))
                    if cand == os.path.abspath(target_dir):
                        return art_def, target_dir
                if self.allow_stale:
                    return {"pythonTreeDigest": "", "pythonFiles": {}}, target_dir
                raise FileNotFoundError("未找到匹配制品目录：%s" % (target_dir,))
            return original_resolve(artifact_id, app_dir)

        with patch.object(self._module, "_engine_env", strict_env), \
             patch.object(self._manifest_mod, "resolve_artifact_dir", scoped_resolve):
            return self._accept(self._run({"argv": argv, "files": self._files}))


class HttpRunner(_RemoteRunner):
    """线上函数：真 HTTP 往返。要 ENGINE_BASE_URL + ENGINE_TOKEN，CI 里没有，故默认不用。"""

    name = "http"

    def __init__(self, base_url: str, token: str) -> None:
        super().__init__()
        self.base = base_url.rstrip("/")
        self.token = token

    def run(self, argv: list[str]) -> dict:
        import gzip  # noqa: PLC0415
        import urllib.request  # noqa: PLC0415

        body = gzip.compress(json.dumps({"argv": argv, "files": self._files}, ensure_ascii=False).encode("utf-8"))
        req = urllib.request.Request(
            self.base + "/api/engine",
            data=body,
            headers={
                "content-type": "application/json",
                "content-encoding": "gzip",
                "authorization": "Bearer " + self.token,
            },
        )
        with urllib.request.urlopen(req, timeout=120) as resp:
            raw = resp.read()
        if raw[:2] == b"\x1f\x8b":
            raw = gzip.decompress(raw)
        return self._accept(json.loads(raw.decode("utf-8")))


def read_dir(root: str) -> dict[str, str]:
    """整目录 → base64 表（与 store.pack 同口径）。"""
    out: dict[str, str] = {}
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


# ── 记账 ──────────────────────────────────────────────────────────

def backup_suffix(path: str) -> str:
    """`backups/world-20261028080655-014310-t0000.json` → `t0000`。

    文件名里的时间戳每次都不同，逐字节比之前必须把它摘掉；只留回合号做次序证据。
    """
    stem = os.path.basename(path)
    if stem.endswith(".json"):
        return stem[-9:-5]
    if stem.endswith(".npz"):
        return stem[-9:-4]
    return stem


def normalise(wdir: str, ignore_events: bool = False) -> dict:
    """一步跑完后，这个目录的「可对拍事实」。"""
    world = os.path.join(wdir, "world.json")
    log = os.path.join(wdir, "log.md")
    world_bytes = open(world, "rb").read() if os.path.exists(world) else b""
    log_bytes = open(log, "rb").read() if os.path.exists(log) else b""

    files = []
    for dirpath, dirnames, filenames in os.walk(wdir):
        dirnames.sort()
        for name in sorted(filenames):
            rel = os.path.relpath(os.path.join(dirpath, name), wdir).replace(os.sep, "/")
            if rel.startswith("backups/"):
                continue
            if ignore_events and (rel == "events" or rel.startswith("events/")):
                continue
            files.append(rel)

    backups = []
    bdir = os.path.join(wdir, "backups")
    if os.path.isdir(bdir):
        for name in sorted(os.listdir(bdir)):
            full = os.path.join(bdir, name)
            if not os.path.isfile(full):
                continue
            backups.append([backup_suffix(full), sha256_bytes(open(full, "rb").read())])

    lines = log_bytes.decode("utf-8", "replace").splitlines()
    body = [ln for ln in lines if ln.strip() and not ln.startswith("#")]
    return {
        "world_text": world_bytes.decode("utf-8", "replace"),
        "log_line": body[-1] if body else "",
        "log_sha256": sha256_bytes(log_bytes) if log_bytes else "",
        "files": files,
        "backups": backups,
    }


def step_record(index: int, argv: list[str], out: dict, facts: dict) -> dict:
    return {
        "i": index,
        "argv": argv,
        "rc": out["rc"],
        "stdout": out["stdout"],
        "stderr": out["stderr"],
        "world_text": facts["world_text"],
        "log_line": facts["log_line"],
        "log_sha256": facts["log_sha256"],
        "files": facts["files"],
        "backups": facts["backups"],
    }


def compare_steps(golden: dict, actual: dict, ignore_events: bool = False) -> list[str]:
    """逐字段比对，返回人类可读的差异清单（空 = 逐字节相同）。"""
    diffs = []
    for field in ("rc", "stdout", "stderr", "world_text", "log_sha256", "files", "backups"):
        g_val = golden.get(field)
        a_val = actual.get(field)
        if field == "files" and ignore_events:
            if isinstance(g_val, list):
                g_val = [f for f in g_val if not (f == "events" or f.startswith("events/"))]
            if isinstance(a_val, list):
                a_val = [f for f in a_val if not (f == "events" or f.startswith("events/"))]
        if g_val != a_val:
            if field in ("stdout", "stderr", "world_text"):
                diffs.append("%s 不同（金标 %d 字节 / 实跑 %d 字节）" % (
                    field, len(golden.get(field) or ""), len(actual.get(field) or "")))
            else:
                diffs.append("%s 不同：%r ≠ %r" % (field, g_val, a_val))
    return diffs


def diff_detail(golden: dict, actual: dict) -> str:
    """差异的上下文，只给 stdout/stderr 用（world_text 太长，交给复盘沙盒）。"""
    out = []
    for field in ("stdout", "stderr"):
        a, b = golden.get(field) or "", actual.get(field) or ""
        if a == b:
            continue
        for lineno, (x, y) in enumerate(zip(a.splitlines(), b.splitlines()), 1):
            if x != y:
                out.append("    %s 第 %d 行：\n      金标 %r\n      实跑 %r" % (field, lineno, x, y))
                break
        else:
            out.append("    %s 行数不同（金标 %d / 实跑 %d）" % (field, len(a.splitlines()), len(b.splitlines())))
    return "\n".join(out)


# ── 金标存取（.json 或 .json.gz） ─────────────────────────────────

def save_golden(path: str, payload: dict) -> None:
    os.makedirs(os.path.dirname(path) or ".", exist_ok=True)
    if path.endswith(".gz"):
        import gzip  # noqa: PLC0415

        with gzip.open(path, "wb", compresslevel=9) as f:
            f.write(json.dumps(payload, ensure_ascii=False).encode("utf-8"))
    else:
        with open(path, "w", encoding="utf-8") as f:
            json.dump(payload, f, ensure_ascii=False, indent=1)


def load_golden(path: str) -> dict:
    if path.endswith(".gz"):
        import gzip  # noqa: PLC0415

        with gzip.open(path, "rb") as f:
            return json.loads(f.read().decode("utf-8"))
    with open(path, encoding="utf-8") as f:
        return json.load(f)


def case_id(mode: str, seed: int) -> str:
    return "%s-s%d" % (mode, seed)


def golden_path(directory: str, mode: str, seed: int) -> str:
    return os.path.join(directory, "%s.json.gz" % case_id(mode, seed))


def parse_seeds(spec: str) -> list[int]:
    """`1-20` / `1,3,7` / `5` → 种子表。"""
    out: list[int] = []
    for part in spec.split(","):
        part = part.strip()
        if not part:
            continue
        if "-" in part:
            lo, hi = part.split("-", 1)
            out.extend(range(int(lo), int(hi) + 1))
        else:
            out.append(int(part))
    seen, uniq = set(), []
    for s in out:
        if s not in seen:
            seen.add(s)
            uniq.append(s)
    return uniq


def clean_sandbox(path: str) -> None:
    """沙盒只许在 `_golden/_sandbox` 下，防止误删别处的目录。"""
    real = os.path.realpath(path)
    allowed_root = os.path.realpath(SANDBOX_DIR)
    if not (real == allowed_root or real.startswith(allowed_root + os.sep)):
        raise ValueError("拒绝清理沙盒外的目录：%s" % real)
    shutil.rmtree(real, ignore_errors=True)


def tempdir(prefix: str = "golden-") -> str:
    """在 `_golden/_sandbox/` 下开一个空目录（仓库内、已 gitignore）。

    并行跑时各进程 pid 不同、同名也会重开，故每次先清空：同一进程内的两次调用
    用同一个目录，但 `_sandbox()` 每次都会先删再建，不会串味。
    """
    os.makedirs(SANDBOX_DIR, exist_ok=True)
    path = os.path.join(SANDBOX_DIR, "%s%d" % (prefix, os.getpid()))
    shutil.rmtree(path, ignore_errors=True)
    os.makedirs(path, exist_ok=True)
    return path
