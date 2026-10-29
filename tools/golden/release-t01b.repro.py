"""显式审阅诊断：超长行切块不得让合成凭证原文进入产物。"""

import importlib.util
from pathlib import Path
import tempfile
import unittest


spec = importlib.util.spec_from_file_location("review_pi_run", "tools/pi_run.py")
module = importlib.util.module_from_spec(spec)
spec.loader.exec_module(module)


class 写入前脱敏测试(unittest.TestCase):
    def test_强制切块仍不可落盘完整合成凭证(self):
        # 只使用合成数据；输出只报告布尔结果，绝不打印凭证或巨型行。
        sample = "sk-" + "AbcDeF0123456789" * 3
        self.assertNotIn(sample, module.scrub(sample))
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / "output.log"
            writer = module._ScrubWriter(str(path))
            writer.write(" " * (writer.MAX_CARRY - 10) + sample[:10])
            writer.write(sample[10:] + "\n")
            writer.close()
            leaked = sample in path.read_text()
            print("超长行跨强制切块后，落盘仍含完整合成凭证：", leaked)
            self.assertFalse(leaked, "写入前脱敏不能依赖结束后的再次清洗")


if __name__ == "__main__":
    unittest.main()
