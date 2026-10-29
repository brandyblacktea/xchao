"""T03第二轮设计诊断：仅在一次性临时目录证明设计中的边界问题。"""

from __future__ import annotations

import contextlib
import importlib
import io
import json
from pathlib import Path
import sys
import tempfile
from types import SimpleNamespace
import zipfile

sys.path.insert(0, str(Path(__file__).resolve().parents[2]))
import sim
import socsim
import numpy as np


def main():
    print("本机诊断运行时：", sys.version.split()[0], np.__version__)
    with tempfile.TemporaryDirectory(prefix="xc-t03-r2-") as temporary:
        root = Path(temporary)
        world = sim.INIT()
        state = socsim.init(world, n=300)
        assert isinstance(world["abm"], dict) and world["abm"] != 1
        print("R2-01：真实ABM字段是对象：", json.dumps(world["abm"], ensure_ascii=False))

        folder = root / "save"
        folder.mkdir()
        store = sim.Store(str(folder / "world.json"))
        store.save(world, backup=False, abm_state=state)
        store.backup()
        with zipfile.ZipFile(store.npz) as archive:
            assert "g_turn.npy" in archive.namelist()
            print("R2-01：真实回合条目为g_turn.npy，需按完整schema读取标量")

        world["turn"] = 1
        state["g"]["turn"][...] = 1
        store.save(world, backup=False, abm_state=state)
        for file in (folder / "backups").glob("*.npz"):
            file.unlink()
        with contextlib.redirect_stdout(io.StringIO()):
            sim.cmd_undo(store, SimpleNamespace(force=False))
        try:
            socsim.load(store.npz, store.load())
        except SystemExit as error:
            assert "回合不符" in str(error)
            print("R2-05：仅JSON备份执行真实undo后，npz与world回合不符")
        else:
            raise AssertionError("未复现ABM备份缺失问题")

        module_name = "xc_t03_design_isolation_probe"
        assert module_name not in sys.modules
        try:
            for name, value in [("old", "old"), ("new", "new")]:
                artifact = root / name
                artifact.mkdir()
                (artifact / (module_name + ".py")).write_text("VALUE=" + repr(value) + "\n")
            sys.path.insert(0, str(root / "old"))
            try:
                first = importlib.import_module(module_name)
            finally:
                sys.path.pop(0)
            sys.path.insert(0, str(root / "new"))
            try:
                second = importlib.import_module(module_name)
            finally:
                sys.path.pop(0)
            assert first is second and second.VALUE == "old"
            print("R2-03：仅切换sys.path，新制品导入仍得到旧模块")
        finally:
            sys.modules.pop(module_name, None)

    # 这里只演示设计流程顺序，不冒充尚未实现的升级服务测试。
    expected_version = 14
    current_version = 15
    receipt_exists = True
    result = "409" if current_version != expected_version else ("replayed" if receipt_exists else "execute")
    assert result == "409"
    print("R2-02：按文档顺序，已成功请求的旧expectedVersion先得到409，无法回放回执")


if __name__ == "__main__":
    main()
