"""存档工作目录 ⇄ 传输包。

**按整目录快照，不逐个列举文件。** 引擎自己决定写哪些东西：`world.json`、`log.md`、
`backups/`（留 10 份）、`abm_state.npz`、`open_cache.json`、`ticks.jsonl`、`inbox/`
（含 `_旬摘.md`）、`.auto.lock`。这份模块用 `os.walk` 把目录整个打包，将来引擎多写
一个文件也不会漏——白名单式列举迟早会漏。

SQL 那一侧（`save_file` 表、行锁、事务）在 `src/engine-client/dir.ts`，不在这里：
Python 函数的环境里**不放数据库连接串**，它只做「文件进 → 跑 CLI → 文件出」的纯计算，
这样函数既拿不到库、也拿不到玩家的 API key（SPEC §5.3.2、§5.12）。
"""

from __future__ import annotations

import base64
import hashlib
import os
from typing import Any

# 单文件上限：world.json 在长局里也就几百 KB，超过这个数说明拿错东西了
MAX_FILE_BYTES = 32 * 1024 * 1024
MAX_FILES = 4096


def _safe_rel(path: str) -> str:
    """把载荷里的路径收敛成目录内的相对路径；越界一律拒绝。"""
    p = path.replace("\\", "/").lstrip("/")
    parts = [seg for seg in p.split("/") if seg not in ("", ".")]
    if not parts or any(seg == ".." for seg in parts):
        raise ValueError("非法路径：%r" % (path,))
    return "/".join(parts)


def unpack(files: dict[str, str], root: str) -> list[str]:
    """把 base64 文件表铺到 root 下，返回写出的相对路径列表。"""
    if len(files) > MAX_FILES:
        raise ValueError("文件过多：%d" % len(files))
    written = []
    for raw_path, b64 in files.items():
        rel = _safe_rel(raw_path)
        data = base64.b64decode(b64, validate=True)
        if len(data) > MAX_FILE_BYTES:
            raise ValueError("单文件过大：%s %d 字节" % (rel, len(data)))
        dst = os.path.join(root, *rel.split("/"))
        os.makedirs(os.path.dirname(dst) or root, exist_ok=True)
        with open(dst, "wb") as f:
            f.write(data)
        written.append(rel)
    return written


def pack_with_manifest(root: str) -> tuple[dict[str, str], list[dict[str, Any]]]:
    """单趟扫描目录，同时生成 base64 文件表与 sha256 清单（与 (pack, manifest) 逐字段一致，减半磁盘 I/O）。"""
    out: dict[str, str] = {}
    rows: list[dict[str, Any]] = []
    for dirpath, dirnames, filenames in os.walk(root):
        dirnames.sort()
        for name in sorted(filenames):
            full = os.path.join(dirpath, name)
            if os.path.islink(full) or not os.path.isfile(full):
                continue
            rel = os.path.relpath(full, root).replace(os.sep, "/")
            with open(full, "rb") as f:
                data = f.read()
            out[rel] = base64.b64encode(data).decode("ascii")
            rows.append({
                "path": rel,
                "size": len(data),
                "sha256": hashlib.sha256(data).hexdigest(),
            })
    return out, rows


def pack(root: str) -> dict[str, str]:
    """把 root 整个目录打回 base64 文件表（含子目录、含空文件）。"""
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


def manifest(root: str) -> list[dict[str, Any]]:
    """目录清单（路径、字节数、sha256），用于对拍与审计。"""
    rows = []
    for dirpath, dirnames, filenames in os.walk(root):
        dirnames.sort()
        for name in sorted(filenames):
            full = os.path.join(dirpath, name)
            if os.path.islink(full) or not os.path.isfile(full):
                continue
            rel = os.path.relpath(full, root).replace(os.sep, "/")
            rows.append({"path": rel, "size": os.path.getsize(full), "sha256": sha256_file(full)})
    return rows


def sha256_file(path: str) -> str:
    h = hashlib.sha256()
    with open(path, "rb") as f:
        for chunk in iter(lambda: f.read(1 << 20), b""):
            h.update(chunk)
    return h.hexdigest()
