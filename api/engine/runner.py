"""独立子进程分派执行器（T03 切片二 · 契约 §3.2）。

在独立子进程边界中执行纯计算操作（text_op、meta_op、open_op 等），
确保每次调用拥有独立的 sys.modules 命名空间，从根源消除跨制品模块缓存污染。
从 stdin 读取 JSON 载荷，在 stdout 吐出 JSON 结果并干净退出。
"""

from __future__ import annotations

import json
import os
import sys

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))

import ops as engine_ops  # noqa: E402  同目录共享纯计算模块


def handle_text_op(payload: dict) -> dict:
    """独立子进程内执行纯文本 op，绝不插入宿主 APP_DIR 到 sys.path。"""
    return engine_ops.run_text_op(payload, sys_path_dir=None)


def handle_meta_op(payload: dict) -> dict:
    """独立子进程内执行规则元数据 op，依赖 PYTHONPATH 隔离目标制品。"""
    return engine_ops.run_meta_op(payload, sys_path_dir=None)


def handle_open_op(payload: dict) -> dict:
    """独立子进程内执行开放旨意纯计算 op，依赖 PYTHONPATH 隔离目标制品。"""
    return engine_ops.run_open_op(payload, sys_path_dir=None)


def handle_org_op(payload: dict) -> dict:
    """独立子进程内执行组织纯计算 op，依赖 PYTHONPATH 隔离目标制品。"""
    return engine_ops.run_org_op(payload, sys_path_dir=None)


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
