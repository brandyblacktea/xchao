"""规则制品清单（engine_manifest.json）Python 侧加载与摘要校验（T03 切片二 · 契约 §3.4）。

本模块仅存在于 api/ 目录下，不改动十个冻结规则引擎文件。
"""

from __future__ import annotations

import copy
import hashlib
import json
import os
import re
import sys

# 规则制品包含的 13 个关键 Python 文件列表（当前制品含 evlog.py，历史兼容制品通过各自清单 pythonFiles 校验）
ARTIFACT_PYTHON_FILES = (
    "api/org/authority_change.py",
    "api/org/dispatch.py",
    "auto.py",
    "evlog.py",
    "openedict.py",
    "opennorm.py",
    "play.py",
    "qi.py",
    "shangci.py",
    "sim.py",
    "socsim.py",
    "xiangbing.py",
    "zonghui.py",
)

# 默认部署根目录：/var/task/api/engine/manifest.py -> /var/task
APP_DIR = os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__))))

PASSTHROUGH_ENV = frozenset({
    "PATH", "HOME", "USER", "LOGNAME", "SHELL",
    "TMPDIR", "TEMP", "TMP",
    "LANG", "TZ", "TZDIR", "LOCPATH",
    "VIRTUAL_ENV", "CONDA_PREFIX",
    "PYTHON_BIN", "PYTHONHOME", "PYTHONEXECUTABLE", "PYTHONUSERBASE",
})
PROXY_ENV = frozenset({
    "HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "NO_PROXY",
    "http_proxy", "https_proxy", "all_proxy", "no_proxy",
})


def _strip_proxy_password(value: str) -> str:
    m = re.match(r"^([a-z+]+://)([^:/@]+):([^@]*)@(.*)$", value, re.I)
    if m:
        return "%s%s:***@%s" % (m.group(1), m.group(2), m.group(4))
    return value


def build_python_path(artifact_dir: str | None = None) -> str:
    """构建独立子进程的 PYTHONPATH。

    T03 切片二要求：目标制品目录必须处于 PYTHONPATH 首位！
    严禁把部署根 /var/task 放入快照制品的 PYTHONPATH 首位！
    """
    target = artifact_dir or APP_DIR
    parts = [target, os.path.join(target, "api", "org")]
    for p in sys.path:
        if p and p != "." and os.path.isdir(p) and (artifact_dir is None or p != APP_DIR):
            parts.append(p)
    inherited = os.environ.get("PYTHONPATH", "")
    if inherited:
        for x in inherited.split(os.pathsep):
            if x and (artifact_dir is None or x != APP_DIR):
                parts.append(x)
    return os.pathsep.join(dict.fromkeys(parts))


def build_engine_env(artifact_dir: str | None = None) -> dict:
    """白名单环境变量构建（与 src/engine-client/child-env.ts 同口径）。"""
    out = {}
    for key in (PASSTHROUGH_ENV | set(k for k in os.environ if k.startswith(("LC_", "PYTHON")))):
        value = os.environ.get(key)
        if value is not None:
            out[key] = value
    for key in PROXY_ENV:
        value = os.environ.get(key)
        if value is not None:
            out[key] = _strip_proxy_password(value)
    out["PYTHONHASHSEED"] = "0"
    out["TZ"] = "Asia/Shanghai"
    out["PYTHONIOENCODING"] = "utf-8"
    out["PYTHONDONTWRITEBYTECODE"] = "1"
    out["PYTHONPATH"] = build_python_path(artifact_dir)
    return out


def get_manifest_path(custom_path: str | None = None) -> str:
    if custom_path:
        return custom_path
    env_path = os.environ.get("ENGINE_MANIFEST_PATH")
    if env_path:
        return env_path
    return os.path.join(APP_DIR, "engine_manifest.json")


# 进程级清单缓存：(abs_path, st_ino, st_mtime_ns, st_size) -> manifest dict
_MANIFEST_CACHE: dict[tuple[str, int, int, int], dict] = {}


def load_manifest(custom_path: str | None = None) -> dict:
    path = os.path.abspath(get_manifest_path(custom_path))
    if not os.path.exists(path):
        raise FileNotFoundError("找不到规则制品清单文件：%s" % (path,))
    st = os.stat(path)
    mtime_ns = getattr(st, "st_mtime_ns", int(st.st_mtime * 1e9))
    cache_key = (path, getattr(st, "st_ino", 0), mtime_ns, st.st_size)
    cached = _MANIFEST_CACHE.get(cache_key)
    if cached is not None:
        return copy.deepcopy(cached)

    with open(path, "r", encoding="utf-8") as fp:
        manifest = json.load(fp)
    if manifest.get("schemaVersion") != "v1":
        raise ValueError("不支持的清单版本：%r" % (manifest.get("schemaVersion"),))
    current_id = manifest.get("currentArtifactId")
    if not current_id or current_id not in manifest.get("artifacts", {}):
        raise ValueError("清单缺少合法的 currentArtifactId 或对应制品未声明")
    for aid, art in manifest.get("artifacts", {}).items():
        if "compatibleFrom" in art:
            cf = art["compatibleFrom"]
            if not isinstance(cf, list) or not all(isinstance(x, str) and x.strip() for x in cf):
                raise ValueError("制品 %s 的 compatibleFrom 必须是字符串数组：%r" % (aid, cf))
    _MANIFEST_CACHE[cache_key] = copy.deepcopy(manifest)
    return manifest


def get_manifest() -> dict:
    return load_manifest()


def get_current_artifact(manifest: dict | None = None) -> dict:
    m = manifest or get_manifest()
    return m["artifacts"][m["currentArtifactId"]]


def get_artifact(artifact_id: str | None = None, manifest: dict | None = None) -> dict | None:
    m = manifest or get_manifest()
    aid = artifact_id or m["currentArtifactId"]
    return m.get("artifacts", {}).get(aid)


def compute_python_tree_digest(artifact_dir: str, python_files=None) -> str:
    """计算指定制品目录下 Python 文件集合的规范化 SHA-256 树摘要。"""
    sorted_files = sorted(python_files if python_files is not None else ARTIFACT_PYTHON_FILES)
    lines = []
    for rel in sorted_files:
        full = os.path.join(artifact_dir, *rel.split("/"))
        if not os.path.exists(full):
            raise FileNotFoundError("制品缺少必需的 Python 文件：%s（全路径：%s）" % (rel, full))
        with open(full, "rb") as fp:
            file_hash = hashlib.sha256(fp.read()).hexdigest()
        lines.append("%s:%s\n" % (rel, file_hash))
    combined = "".join(lines)
    tree_hash = hashlib.sha256(combined.encode("utf-8")).hexdigest()
    return "sha256:%s" % (tree_hash,)


# 进程级树摘要缓存：(artifact_dir, sorted_files_tuple, stat_tuple) -> tree_digest
_TREE_DIGEST_CACHE: dict[tuple, str] = {}


def get_artifact_file_stat_signature(artifact_dir: str, python_files=None) -> tuple:
    """获取关键文件的 (rel, mtime_ns, size) 元组签名，用于极速缓存判定。"""
    sorted_files = sorted(python_files if python_files is not None else ARTIFACT_PYTHON_FILES)
    sig = []
    for rel in sorted_files:
        full = os.path.join(artifact_dir, *rel.split("/"))
        try:
            st = os.stat(full)
            mtime_ns = getattr(st, "st_mtime_ns", int(st.st_mtime * 1e9))
            sig.append((rel, mtime_ns, st.st_size))
        except OSError:
            sig.append((rel, -1, -1))
    return tuple(sig)


def get_or_compute_python_tree_digest(artifact_dir: str, python_files=None) -> str:
    """按进程缓存获取或计算制品目录的规范化树摘要（键为目录 + 文件列表 + mtime/size）。"""
    sorted_files = tuple(sorted(python_files if python_files is not None else ARTIFACT_PYTHON_FILES))
    sig = get_artifact_file_stat_signature(artifact_dir, sorted_files)
    cache_key = (artifact_dir, sorted_files, sig)
    cached = _TREE_DIGEST_CACHE.get(cache_key)
    if cached is not None:
        return cached
    digest = compute_python_tree_digest(artifact_dir, sorted_files)
    _TREE_DIGEST_CACHE[cache_key] = digest
    return digest


def verify_artifact_tree_digest(artifact_dir: str, expected_digest: str, python_files=None) -> tuple[bool, str]:
    """核对实际文件摘要（按进程缓存，有改动立即重新实算，Fail-Closed）。"""
    try:
        actual = get_or_compute_python_tree_digest(artifact_dir, python_files)
        if actual != expected_digest:
            return False, "Python 树摘要不匹配：期望 %s，实际计算 %s" % (expected_digest, actual)
        return True, actual
    except Exception as exc:  # noqa: BLE001
        return False, "校验 Python 树摘要失败：%r" % (exc,)


def resolve_artifact_dir(artifact_id: str | None = None, app_dir: str | None = None) -> tuple[dict, str]:
    """解析制品定义与对应绝对目录路径。"""
    root = app_dir or APP_DIR
    manifest = get_manifest()
    aid = artifact_id or manifest["currentArtifactId"]
    art = get_artifact(aid, manifest)
    if not art:
        raise KeyError("未找到已注册的规则制品：%s" % (aid,))

    exec_path = art.get("executionPath", ".")
    if exec_path == ".":
        artifact_dir = root
    elif os.path.isabs(exec_path):
        artifact_dir = exec_path
    else:
        artifact_dir = os.path.join(root, exec_path)

    if not os.path.exists(artifact_dir):
        raise FileNotFoundError("规则制品目录不存在：%s（artifactId: %s）" % (artifact_dir, aid))

    return art, artifact_dir
