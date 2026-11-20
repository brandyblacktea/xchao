#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""跨 PYTHONHASHSEED 验证事件日志与索引原始字节一致。"""

from __future__ import annotations

import os
import hashlib
import shutil
import subprocess
import sys
import tempfile
import unittest


仓库根目录 = os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
模拟器路径 = os.path.join(仓库根目录, "sim.py")
哈希种子组 = ("0", "1", "42")


def 运行命令(工作目录: str, 哈希种子: str, *参数: str) -> subprocess.CompletedProcess[bytes]:
    环境 = {
        "PATH": os.environ.get("PATH", ""),
        "HOME": os.environ.get("HOME", "/tmp"),
        "LANG": "C.UTF-8",
        "PYTHONHASHSEED": 哈希种子,
        "PYTHONDONTWRITEBYTECODE": "1",
        "TZ": "Asia/Shanghai",
        "XCHAO_EVLOG_STRICT": "1",
        "XCHAO_NOW": "2030-01-01T12:00:00",
    }
    return subprocess.run(
        [sys.executable, "-B", 模拟器路径, "--world", os.path.join(工作目录, "world.json"), *参数],
        cwd=工作目录,
        env=环境,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        check=False,
    )


def 收集事件文件(工作目录: str) -> dict[str, bytes]:
    事件目录 = os.path.join(工作目录, "events")
    文件 = {}
    for 当前目录, _, 文件名组 in os.walk(事件目录):
        for 文件名 in 文件名组:
            完整路径 = os.path.join(当前目录, 文件名)
            相对路径 = os.path.relpath(完整路径, 事件目录).replace(os.sep, "/")
            with open(完整路径, "rb") as 文件流:
                文件[相对路径] = 文件流.read()
    return 文件


def 运行完整序列(工作目录: str, 哈希种子: str) -> dict[str, bytes]:
    os.makedirs(工作目录)

    def 执行(*参数: str) -> None:
        结果 = 运行命令(工作目录, 哈希种子, *参数)
        if 结果.returncode != 0:
            raise AssertionError(
                f"PYTHONHASHSEED={哈希种子} 命令失败：{参数!r}；退出码={结果.returncode}；"
                f"stdout={结果.stdout.decode('utf-8', 'replace')}；"
                f"stderr={结果.stderr.decode('utf-8', 'replace')}"
            )

    执行("init", "--legacy")
    执行("act", "--type", "拨款", "--target", "确定性首项", "--amount", "5", "--actor", "顾惜珠", "--seed", "17")
    执行(
        "open", "--plan",
        '{"title":"确定性故事","actor":"沈清漪","ops":[{"op":"story","text":"记录一项合成叙事"}]}',
        "--note", "确定性开放旨意",
    )
    执行("undo")

    # 连续推进超过事件日志保留旬数，确保本例实际覆盖归档轮转。
    for 编号 in range(1, 33):
        执行(
            "act", "--type", "拨款", "--target", f"确定性工程{编号:02d}",
            "--amount", "5", "--actor", "顾惜珠", "--seed", str(100 + 编号),
        )

    执行("auto", "on", "--by", "确定性回归")
    执行("tick", "--slot", "2030-01-01")
    执行("auto", "catchup", "--until", "2030-01-03", "--max-xun", "3", "--json")
    return 收集事件文件(工作目录)


class 跨哈希种子事件字节测试(unittest.TestCase):
    def test_同一命令序列的事件当前文件索引与归档逐字节一致(self) -> None:
        """独立进程执行 act/open/undo/catchup 并触发轮转后，所有事件文件应完全一致。"""
        临时根目录 = tempfile.mkdtemp(prefix="xchao-事件哈希种子-", dir="/tmp")
        try:
            结果组 = {
                哈希种子: 运行完整序列(os.path.join(临时根目录, f"seed-{哈希种子}"), 哈希种子)
                for 哈希种子 in 哈希种子组
            }
            基准 = 结果组[哈希种子组[0]]
            self.assertIn("cur.jsonl", 基准)
            self.assertIn("index.json", 基准)
            self.assertTrue(any(路径.startswith("arch-") for 路径 in 基准), "测试序列必须实际触发归档轮转")
            for 哈希种子 in 哈希种子组[1:]:
                with self.subTest(哈希种子=哈希种子):
                    实际 = 结果组[哈希种子]
                    self.assertEqual(sorted(基准), sorted(实际), "跨哈希种子的事件文件清单一致")
                    self.assertEqual(基准["cur.jsonl"], 实际["cur.jsonl"], "cur.jsonl 原始字节一致")
                    self.assertEqual(基准["index.json"], 实际["index.json"], "index.json 原始字节一致")
                    for 路径 in sorted(基准):
                        self.assertEqual(基准[路径], 实际[路径], f"事件文件 {路径} 原始字节一致")
            for 哈希种子 in 哈希种子组:
                文件证据 = ", ".join(
                    f"{路径}={len(内容)}B/sha256:{hashlib.sha256(内容).hexdigest()}"
                    for 路径, 内容 in sorted(结果组[哈希种子].items())
                )
                print(f"PASS PYTHONHASHSEED={哈希种子} 子进程退出码=0；events/ 文件数={len(结果组[哈希种子])}；{文件证据}")
        finally:
            shutil.rmtree(临时根目录, ignore_errors=True)


if __name__ == "__main__":
    unittest.main(verbosity=2)
