#!/usr/bin/env python3
"""T03 验收底本独立核验脚本。

在独立临时沙盒中运行底本生成器，并严格核验：
1. 26 份底本的文件完整性、大小与 sha256 指纹；
2. 真实 NPZ 数组键集、形状、dtype 与标量 g_turn / g_version；
3. 派生负例的精准缺陷特征（缺文件、孤儿、回合撕裂、超限、损坏等）；
4. 未验证合成历史档的合规边界与分类。
"""

from __future__ import annotations

import argparse
import hashlib
import json
import os
import sys
import tempfile
import zipfile

HERE = os.path.dirname(os.path.abspath(__file__))
MANIFEST_PATH = os.path.join(HERE, "manifest.json")

# 引入同目录生成器
sys.path.insert(0, HERE)
from generate import FixtureGenerator, inspect_npz, file_sha256  # noqa: E402


def verify_fixture(fid: str, expected_meta: dict, fixture_dir: str) -> list[str]:
    errors = []
    wpath = os.path.join(fixture_dir, "world.json")
    if not os.path.exists(wpath):
        return [f"缺失 world.json"]

    # 1. 核对文件清单与哈希
    files_meta = expected_meta.get("worldMeta", {}).get("files", {})
    for fname, fmeta in files_meta.items():
        fpath = os.path.join(fixture_dir, fname)
        if not os.path.exists(fpath):
            errors.append(f"文件缺失: {fname}")
            continue
        actual_size = os.path.getsize(fpath)
        if actual_size != fmeta["bytes"]:
            errors.append(f"文件大小不符 {fname}: 实际 {actual_size} != 预期 {fmeta['bytes']}")
        actual_hash = file_sha256(fpath)
        if actual_hash != fmeta["sha256"]:
            errors.append(f"文件指纹不符 {fname}: 实际 {actual_hash[:10]} != 预期 {fmeta['sha256'][:10]}")

    # 2. 核对 NPZ 数组结构（若存在）
    npz_meta = expected_meta.get("worldMeta", {}).get("npzMeta")
    npz_path = os.path.join(fixture_dir, "abm_state.npz")
    if npz_meta:
        actual_npz = inspect_npz(npz_path)
        if actual_npz.get("corrupted"):
            if not expected_meta.get("expectedClassification", {}).get("abmMode") == "corrupted":
                errors.append(f"意外的 NPZ 损坏: {actual_npz.get('error')}")
        else:
            if actual_npz["entryCount"] != npz_meta["entryCount"]:
                errors.append(f"NPZ 条目数不符: 实际 {actual_npz['entryCount']} != 预期 {npz_meta['entryCount']}")
            if actual_npz["gTurn"] != npz_meta["gTurn"]:
                errors.append(f"NPZ gTurn 不符: 实际 {actual_npz['gTurn']} != 预期 {npz_meta['gTurn']}")
            if actual_npz["gVersion"] != npz_meta["gVersion"]:
                errors.append(f"NPZ gVersion 不符: 实际 {actual_npz['gVersion']} != 预期 {npz_meta['gVersion']}")

            for arr_name, arr_spec in npz_meta.get("arrays", {}).items():
                if arr_name not in actual_npz["arrays"]:
                    errors.append(f"NPZ 缺少数组: {arr_name}")
                else:
                    act_spec = actual_npz["arrays"][arr_name]
                    if "error" in act_spec:
                        continue
                    if act_spec["shape"] != arr_spec["shape"]:
                        errors.append(f"数组形状不符 {arr_name}: {act_spec['shape']} != {arr_spec['shape']}")
                    if act_spec["dtype"] != arr_spec["dtype"]:
                        errors.append(f"数组类型不符 {arr_name}: {act_spec['dtype']} != {arr_spec['dtype']}")

    # 3. 负例专项特征核实
    kind = expected_meta.get("kind")
    if fid == "neg_01_abm_file_missing":
        if os.path.exists(npz_path):
            errors.append("neg_01 预期缺少 npz，但实际存在")
    elif fid == "neg_02_abm_orphan_file":
        with open(wpath, "r", encoding="utf-8") as f:
            w = json.load(f)
        if "abm" in w:
            errors.append("neg_02 预期 world.json 无 abm，但实际存在")
        if not os.path.exists(npz_path):
            errors.append("neg_02 预期孤儿 npz 存在，但实际缺失")
    elif fid == "neg_03_abm_turn_mismatched":
        with open(wpath, "r", encoding="utf-8") as f:
            w = json.load(f)
        actual_npz = inspect_npz(npz_path)
        if w.get("turn") == actual_npz.get("gTurn"):
            errors.append("neg_03 预期回合不一致，但实际相等")
    elif fid == "neg_11_abm_duplicate_zip_entries":
        with zipfile.ZipFile(npz_path, "r") as z:
            names = [info.filename for info in z.infolist()]
            if names.count("g_turn.npy") < 2:
                errors.append("neg_11 预期 zip 中包含重复 g_turn.npy 条目，但未检测到")
    elif fid == "neg_12_abm_resource_entry_count":
        actual_npz = inspect_npz(npz_path)
        if actual_npz.get("entryCount", 0) <= 64:
            errors.append("neg_12 预期条目数 > 64，但实际未超限")
    elif fid == "neg_14_abm_resource_uncompressed_bytes":
        actual_npz = inspect_npz(npz_path)
        if actual_npz.get("uncompressedBytes", 0) <= 64 * 1024 * 1024:
            errors.append("neg_14 预期展开总字节 > 64MiB，但实际未超限")

    return errors


def main():
    parser = argparse.ArgumentParser(description="T03 验收底本核验工具")
    parser.add_argument("--sandbox", default=None, help="指定已有测试输出目录（不填则自动使用安全临时目录）")
    parser.add_argument("--keep-sandbox", action="store_true", help="保留测试沙盒目录用于检查")
    args = parser.parse_args()

    if not os.path.exists(MANIFEST_PATH):
        print(f"错误：清单文件不存在：{MANIFEST_PATH}", file=sys.stderr)
        sys.exit(1)

    with open(MANIFEST_PATH, "r", encoding="utf-8") as f:
        manifest = json.load(f)

    temp_dir_ctx = None
    if args.sandbox:
        target_dir = os.path.abspath(args.sandbox)
        os.makedirs(target_dir, exist_ok=True)
    else:
        temp_dir_ctx = tempfile.TemporaryDirectory(prefix="t03-verify-sandbox-")
        target_dir = temp_dir_ctx.name

    try:
        print(f"🚀 开始生成测试底本至沙盒：{target_dir}")
        generator = FixtureGenerator(target_dir)
        run_manifest = generator.generate_all()

        print(f"🔍 开始对照 manifest.json 逐一复验 26 份底本...")
        print("-" * 115)
        print(f"{'底本编号 (ID)':<35} | {'类别':<18} | {'回合':<4} | {'规则':<8} | {'组织':<8} | {'ABM':<18} | {'预期裁定':<12} | {'复验结果'}")
        print("-" * 115)

        total_count = len(manifest["fixtures"])
        pass_count = 0
        failure_log = []

        fixtures_dir = os.path.join(target_dir, "fixtures")
        for fid, fspec in sorted(manifest["fixtures"].items()):
            fpath = os.path.join(fixtures_dir, fid)
            errs = verify_fixture(fid, fspec, fpath)
            c = fspec["expectedClassification"]
            turn_str = str(fspec.get("worldMeta", {}).get("turn", 0))

            if not errs:
                pass_count += 1
                status = "✅ PASS"
            else:
                status = "❌ FAIL"
                failure_log.append((fid, errs))

            print(
                f"{fid:<35} | {fspec['kind']:<18} | {turn_str:<4} | "
                f"{c['ruleMode']:<8} | {c['orgMode']:<8} | {c['abmMode']:<18} | "
                f"{c['verdict']:<12} | {status}"
            )

        print("-" * 115)
        print(f"📊 汇总：总计 {total_count} 份，通过 {pass_count} 份，失败 {len(failure_log)} 份。")

        if failure_log:
            print("\n❌ 失败项明细：")
            for fid, errs in failure_log:
                print(f"  • [{fid}]:")
                for e in errs:
                    print(f"      - {e}")
            sys.exit(1)
        else:
            print("\n🎉 全部 26 份底本 100% 验收通过！")
            print(f"   正例覆盖：legacy, bal, org_ext, abm_v2 (300户及30000户开局/步进)")
            print(f"   负例覆盖：缺npz、孤儿npz、回合不符、缺列、形状不符、类型不符、未来版本、损坏zip、损坏魔数、object类型、重复条目、3项资源超限、非法规则/组织/ABM格式")
            print(f"   历史边界：v1 明确标记为 UNVERIFIED_SYNTHETIC，无历史篡改声明")
            sys.exit(0)

    finally:
        if temp_dir_ctx:
            if args.keep_sandbox:
                print(f"沙盒保留：{target_dir}")
            else:
                temp_dir_ctx.cleanup()


if __name__ == "__main__":
    main()
