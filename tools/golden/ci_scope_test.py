"""CI 分流边界回归，不调用游戏引擎或外部服务。"""

import unittest

from ci_scope import docs_only


class 文档分流测试(unittest.TestCase):
    def test_只有纯文档PR可跳过业务检查(self):
        self.assertTrue(docs_only("pull_request", ["README.md", "spec/实施计划.md"]))

    def test_业务混合依赖和工作流改动都跑完整检查(self):
        for paths in (
            ["README.md", "src/a.ts"], ["package-lock.json"],
            [".github/workflows/ci.yml"], [".github/instructions.md"],
            ["old.py", "new.md"], [],
        ):
            with self.subTest(paths=paths):
                self.assertFalse(docs_only("pull_request", paths))

    def test_主干手动及未知事件不跳过(self):
        for event in ("push", "workflow_dispatch", "unknown"):
            with self.subTest(event=event):
                self.assertFalse(docs_only(event, ["README.md"]))


if __name__ == "__main__":
    unittest.main()
