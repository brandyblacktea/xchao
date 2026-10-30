#!/usr/bin/env python3
"""T03 验收底本独立核验脚本。

在独立临时沙盒中运行底本生成器，并严格核验：
1. 入口检查：引擎冻结十文件指纹（engineFingerprint）与运行时环境（runtimeEnvironment）；
2. 逐项核验：所有文件（world.json, log.md, abm_state.npz）的大小与 sha256 容器字节指纹（包括损坏归档）；
3. NPZ 双层核验：
   - 容器字节哈希层（Container Byte Hash，在受支持基准环境中严格逐位核对，损坏 ZIP 亦不例外）；
   - 数组数值载荷层（Array Payload Digest、42 数组键/形状/dtype/dataSha256、标量 g_turn/g_version）；
4. 负例绝对缺陷断言（18 份派生负例均强制检测特定缺陷特征，防止缺陷被移除后仍被放行）；
5. 未验证合成历史档的合规边界与分类。
"""

from __future__ import annotations

import argparse
import hashlib
import io
import json
import os
import platform
import shutil
import struct
import sys
import tempfile
import zipfile

import numpy as np

HERE = os.path.dirname(os.path.abspath(__file__))
MANIFEST_PATH = os.path.join(HERE, "manifest.json")

# 引入同目录生成器
sys.path.insert(0, HERE)
from generate import FixtureGenerator, inspect_npz, file_sha256, get_engine_fingerprint  # noqa: E402


def read_npy_header_len(f) -> int:
    """按 NPY 版本读取头长度字段（偏移 8 起：1.0 为 2 字节 <H，2.0/3.0 为 4 字节 <I）。

    - 非 NPY 魔数、前缀不足、未支持的主版本或长度字段读取不完整均抛出 ValueError，
      绝不静默返回 0 或跳过。
    """
    prefix = f.read(8)
    if len(prefix) != 8 or not prefix.startswith(b"\x93NUMPY"):
        raise ValueError("NPY 魔数或版本前缀非法/不完整")
    major = prefix[6]
    if major == 1:
        size, fmt = 2, "<H"
    elif major in (2, 3):
        size, fmt = 4, "<I"
    else:
        raise ValueError(f"不支持的 NPY 主版本 {major}")
    raw = f.read(size)
    if len(raw) != size:
        raise ValueError("NPY 头长度字段读取不完整")
    return struct.unpack(fmt, raw)[0]


def verify_fixture(
    fid: str,
    expected_meta: dict,
    fixture_dir: str,
    is_baseline_runtime: bool,
) -> tuple[list[str], list[str], str, str]:
    """核验单份底本。

    返回: (errors, notes, payload_status, container_status)
    """
    errors: list[str] = []
    notes: list[str] = []
    payload_status = "N/A"
    container_status = "N/A"

    wpath = os.path.join(fixture_dir, "world.json")
    if not os.path.exists(wpath):
        return ["缺失 world.json"], notes, "FAIL", "FAIL"

    files_meta = expected_meta.get("worldMeta", {}).get("files", {})

    # 1. 核对文本辅助文件 (world.json, log.md)
    for fname in ["world.json", "log.md"]:
        if fname not in files_meta:
            continue
        fmeta = files_meta[fname]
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

    # 2. 核对 NPZ 容器文件（无论是否为损坏归档，严格模式下必须严格核验容器字节哈希与大小）
    npz_fmeta = files_meta.get("abm_state.npz")
    npz_path = os.path.join(fixture_dir, "abm_state.npz")
    if npz_fmeta:
        if not os.path.exists(npz_path):
            errors.append("文件缺失: abm_state.npz")
            container_status = "FAIL"
        else:
            actual_size = os.path.getsize(npz_path)
            actual_hash = file_sha256(npz_path)
            expected_hash = npz_fmeta["sha256"]
            expected_size = npz_fmeta["bytes"]

            if actual_hash == expected_hash:
                container_status = "MATCH"
                if actual_size != expected_size:
                    errors.append(f"文件大小不符 abm_state.npz: 实际 {actual_size} != 预期 {expected_size}")
            else:
                # 无法解析的坏包（npzMeta.corrupted）由固定字节构造，不经 zlib 压缩，
                # 其字节与运行时无关：任何运行时下都必须逐字节一致，不得当作压缩漂移放行。
                bytes_runtime_independent = bool(
                    expected_meta.get("worldMeta", {}).get("npzMeta", {}).get("corrupted")
                )
                if is_baseline_runtime or bytes_runtime_independent:
                    container_status = "FAIL"
                    errors.append(f"容器文件指纹不符 abm_state.npz: 实际 {actual_hash[:10]} != 预期 {expected_hash[:10]}")
                    if actual_size != expected_size:
                        errors.append(f"文件大小不符 abm_state.npz: 实际 {actual_size} != 预期 {expected_size}")
                else:
                    container_status = "DRIFT"
                    notes.append(f"容器哈希受跨运行时 ZIP/NPZ 头编码差异影响漂移: 实际 {actual_hash[:10]} != 基线 {expected_hash[:10]}")

    # 3. 核对 NPZ 数组数值载荷与内部结构（若声明 npzMeta）
    npz_meta = expected_meta.get("worldMeta", {}).get("npzMeta")
    if npz_meta:
        if not os.path.exists(npz_path):
            payload_status = "FAIL"
        else:
            actual_npz = inspect_npz(npz_path)

            if npz_meta.get("corrupted"):
                # 预期为无法解压或内部结构严重损坏的 NPZ
                if actual_npz.get("corrupted"):
                    payload_status = "CORRUPTED_OK"
                else:
                    payload_status = "FAIL"
                    errors.append(f"预期 NPZ 归档损坏无法解析 (abmMode: corrupted)，但实际解析成功: {fid}")
            else:
                if actual_npz.get("corrupted"):
                    payload_status = "FAIL"
                    errors.append(f"意外的 NPZ 损坏: {actual_npz.get('error')}")
                else:
                    # 3.1 结构规格核验 (条目数、标量、形状、dtype)
                    if actual_npz["entryCount"] != npz_meta["entryCount"]:
                        errors.append(f"NPZ 条目数不符: 实际 {actual_npz['entryCount']} != 预期 {npz_meta['entryCount']}")
                    if actual_npz["gTurn"] != npz_meta["gTurn"]:
                        errors.append(f"NPZ gTurn 不符: 实际 {actual_npz['gTurn']} != 预期 {npz_meta['gTurn']}")
                    if actual_npz["gVersion"] != npz_meta["gVersion"]:
                        errors.append(f"NPZ gVersion 不符: 实际 {actual_npz['gVersion']} != 预期 {npz_meta['gVersion']}")

                    array_errors = False
                    for arr_name, arr_spec in npz_meta.get("arrays", {}).items():
                        if arr_name not in actual_npz["arrays"]:
                            errors.append(f"NPZ 缺少数组: {arr_name}")
                            array_errors = True
                        else:
                            act_spec = actual_npz["arrays"][arr_name]
                            if "error" in arr_spec:
                                if "error" not in act_spec:
                                    errors.append(f"预期数组损坏 {arr_name}，但实际成功加载")
                                    array_errors = True
                            elif "error" in act_spec:
                                errors.append(f"数组意外损坏 {arr_name}: {act_spec['error']}")
                                array_errors = True
                            else:
                                if act_spec["shape"] != arr_spec["shape"]:
                                    errors.append(f"数组形状不符 {arr_name}: {act_spec['shape']} != {arr_spec['shape']}")
                                    array_errors = True
                                if act_spec["dtype"] != arr_spec["dtype"]:
                                    errors.append(f"数组类型不符 {arr_name}: {act_spec['dtype']} != {arr_spec['dtype']}")
                                    array_errors = True
                                if "dataSha256" in arr_spec and act_spec.get("dataSha256") != arr_spec["dataSha256"]:
                                    errors.append(f"数组内容数值哈希不符 {arr_name}: 实际 {act_spec.get('dataSha256')[:10]} != 预期 {arr_spec['dataSha256'][:10]}")
                                    array_errors = True

                    # 3.2 整体数组数值载荷对比 (独立于容器压缩算法)
                    exp_digest = npz_meta.get("arrayPayloadDigest")
                    act_digest = actual_npz.get("arrayPayloadDigest")
                    if exp_digest and act_digest:
                        if act_digest == exp_digest and not array_errors:
                            payload_status = "MATCH"
                        else:
                            payload_status = "DIVERGED"
                            errors.append(f"数组整体数值载荷不符 (Payload Digest): 实际 {act_digest[:10]} != 预期 {exp_digest[:10]}")
                    else:
                        payload_status = "VERIFIED" if not array_errors else "FAIL"

    # 3.3 容器漂移只能放行“数值载荷已实际逐项验证一致”的可解析归档；
    #     无法证明载荷一致（未解析/不匹配）的容器差异必须保持失败。
    if container_status == "DRIFT" and payload_status not in ("MATCH", "VERIFIED"):
        container_status = "FAIL"
        errors.append(f"容器哈希漂移但数值载荷未能验证一致 (payload={payload_status})，不可放行")

    # 4. 负例缺陷特征绝对断言 (每个负例均必须检测到其特定缺陷，防止缺陷被移除后仍被放行)
    if fid == "neg_01_abm_file_missing":
        if os.path.exists(npz_path):
            errors.append("neg_01 预期缺少 abm_state.npz，但实际存在")
        with open(wpath, "r", encoding="utf-8") as f:
            w = json.load(f)
        if not w.get("abm"):
            errors.append("neg_01 预期 world.json 开启 abm，但实际未开启")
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
    elif fid == "neg_04_abm_schema_missing_column":
        if os.path.exists(npz_path):
            with zipfile.ZipFile(npz_path, "r") as z:
                if "c_mstock.npy" in z.namelist():
                    errors.append("neg_04 预期缺少必需列 c_mstock.npy，但实际存在")
    elif fid == "neg_05_abm_schema_shape_mismatch":
        if os.path.exists(npz_path):
            with open(wpath, "r", encoding="utf-8") as f:
                w = json.load(f)
            expected_n = w.get("abm", {}).get("n", 300)
            with np.load(npz_path) as data:
                h_kou_len = len(data["h_kou"])
                if h_kou_len == expected_n:
                    errors.append(f"neg_05 预期 h_kou 长度与 n={expected_n} 不符，但实际长度相等 ({h_kou_len})")
    elif fid == "neg_06_abm_schema_dtype_mismatch":
        if os.path.exists(npz_path):
            with np.load(npz_path) as data:
                prov_dtype = data["h_prov"].dtype.str
                if prov_dtype == "|i1":
                    errors.append("neg_06 预期 h_prov dtype 异常，但实际为标准合法类型 |i1")
    elif fid == "neg_07_abm_future_version":
        with open(wpath, "r", encoding="utf-8") as f:
            w = json.load(f)
        v_world = w.get("abm", {}).get("v", 0)
        v_npz = 0
        if os.path.exists(npz_path):
            with np.load(npz_path) as data:
                v_npz = int(data["g_version"])
        if v_world <= 2 or v_npz <= 2:
            errors.append(f"neg_07 预期未来版本号 > 2，但实际 world.v={v_world}, npz.v={v_npz}")
    elif fid == "neg_08_abm_corrupted_zip":
        try:
            with zipfile.ZipFile(npz_path, "r") as z:
                z.testzip()
            errors.append("neg_08 预期 ZIP 容器截断损坏，但实际解压测试未报错")
        except Exception:
            pass  # 必须抛出解压损坏异常
    elif fid == "neg_09_abm_corrupted_npy_magic":
        if os.path.exists(npz_path):
            with zipfile.ZipFile(npz_path, "r") as z:
                magic_bytes = z.read("g_turn.npy")[:6]
                if magic_bytes == b"\x93NUMPY":
                    errors.append("neg_09 预期 g_turn.npy 魔数损坏，但实际魔数正常")
    elif fid == "neg_10_abm_object_dtype":
        has_obj = False
        if os.path.exists(npz_path):
            with zipfile.ZipFile(npz_path, "r") as z:
                for name in z.namelist():
                    raw = z.read(name)
                    if b"|O" in raw:
                        has_obj = True
                        break
        if not has_obj:
            errors.append("neg_10 预期包含禁止的 object (|O) 条目，但未检测到")
    elif fid == "neg_11_abm_duplicate_zip_entries":
        if os.path.exists(npz_path):
            with zipfile.ZipFile(npz_path, "r") as z:
                names = [info.filename for info in z.infolist()]
                if names.count("g_turn.npy") < 2:
                    errors.append("neg_11 预期 zip 中包含重复 g_turn.npy 条目，但未检测到")
    elif fid == "neg_12_abm_resource_entry_count":
        if os.path.exists(npz_path):
            with zipfile.ZipFile(npz_path, "r") as z:
                entry_cnt = len(z.infolist())
                if entry_cnt <= 64:
                    errors.append(f"neg_12 预期条目数 > 64，但实际仅为 {entry_cnt}")
    elif fid == "neg_13_abm_resource_header_len":
        has_oversized_header = False
        max_hdr_len = 0
        if os.path.exists(npz_path):
            try:
                with zipfile.ZipFile(npz_path, "r") as z:
                    for zinfo in z.infolist():
                        if zinfo.filename.endswith(".npy"):
                            with z.open(zinfo.filename) as entry_f:
                                try:
                                    hdr_len = read_npy_header_len(entry_f)
                                except ValueError as e:
                                    errors.append(f"neg_13 {zinfo.filename} 头解析失败: {e}")
                                    continue
                                if hdr_len is None:
                                    continue
                                if hdr_len > max_hdr_len:
                                    max_hdr_len = hdr_len
                                if hdr_len > 4096:
                                    has_oversized_header = True
            except Exception as e:
                errors.append(f"neg_13 读取 ZIP 异常: {e}")
        if not has_oversized_header:
            errors.append(f"neg_13 预期存在 Header 长度超过 4096 字节的 NPY 条目，但实际最大 Header 长度为 {max_hdr_len} (超长缺陷缺失或已被移除)")
    elif fid == "neg_14_abm_resource_uncompressed_bytes":
        if os.path.exists(npz_path):
            with zipfile.ZipFile(npz_path, "r") as z:
                total_uncompressed = sum(info.file_size for info in z.infolist())
                if total_uncompressed <= 64 * 1024 * 1024:
                    errors.append(f"neg_14 预期展开总字节 > 64MiB，但实际仅为 {total_uncompressed} 字节")
    elif fid == "neg_15_world_bal_invalid":
        with open(wpath, "r", encoding="utf-8") as f:
            w = json.load(f)
        if w.get("bal") in (0, 1):
            errors.append("neg_15 预期 bal 非法，但为合法值")
    elif fid == "neg_16_world_org_corrupted_empty_dict":
        with open(wpath, "r", encoding="utf-8") as f:
            w = json.load(f)
        if w.get("org_ext") != {}:
            errors.append("neg_16 预期 org_ext 为空对象 {}")
    elif fid == "neg_17_world_org_corrupted_bad_string":
        with open(wpath, "r", encoding="utf-8") as f:
            w = json.load(f)
        if w.get("org_ext") != "bad":
            errors.append("neg_17 预期 org_ext 为 'bad'")
    elif fid == "neg_18_world_abm_corrupted_scalar_1":
        with open(wpath, "r", encoding="utf-8") as f:
            w = json.load(f)
        if w.get("abm") != 1:
            errors.append("neg_18 预期 abm 为标量 1")

    return errors, notes, payload_status, container_status


def run_canary_self_tests(manifest: dict, fixtures_dir: str) -> list[str]:
    """内置守门自检（覆盖 NPY 1.0/2.0 普通头 vs 超长头、未支持版本、双运行时坏包替换及数值突变）。"""
    canary_errors: list[str] = []

    # 1. NPY 1.0 / 2.0 普通头、超长头及未支持主版本直接解析对照
    hdr_dict = "{'descr': '<i8', 'fortran_order': False, 'shape': ()}"
    v1_normal = b"\x93NUMPY\x01\x00" + struct.pack("<H", 118) + (hdr_dict + " " * (118 - len(hdr_dict) - 1) + "\n").encode("latin1")
    v1_oversized = b"\x93NUMPY\x01\x00" + struct.pack("<H", 4150) + (hdr_dict + " " * (4150 - len(hdr_dict) - 1) + "\n").encode("latin1")
    v2_normal = b"\x93NUMPY\x02\x00" + struct.pack("<I", 116) + (hdr_dict + " " * (116 - len(hdr_dict) - 1) + "\n").encode("latin1")
    v2_oversized = b"\x93NUMPY\x02\x00" + struct.pack("<I", 4148) + (hdr_dict + " " * (4148 - len(hdr_dict) - 1) + "\n").encode("latin1")

    if read_npy_header_len(io.BytesIO(v1_normal)) != 118:
        canary_errors.append("NPY 1.0 普通头长度解析错误")
    if read_npy_header_len(io.BytesIO(v1_oversized)) != 4150:
        canary_errors.append("NPY 1.0 超长头长度解析错误")
    if read_npy_header_len(io.BytesIO(v2_normal)) != 116:
        canary_errors.append("NPY 2.0 普通头长度解析错误")
    if read_npy_header_len(io.BytesIO(v2_oversized)) != 4148:
        canary_errors.append("NPY 2.0 超长头长度解析错误")

    try:
        read_npy_header_len(io.BytesIO(b"\x93NUMPY\x09\x00\x00\x00\x00\x00"))
        canary_errors.append("未支持的 NPY 主版本 v9.0 未抛出异常")
    except ValueError:
        pass

    try:
        read_npy_header_len(io.BytesIO(b"\x93NUMPY\x02\x00\x74\x00"))
        canary_errors.append("不完整的 NPY 2.0 长度字段未抛出异常")
    except ValueError:
        pass

    with tempfile.TemporaryDirectory(prefix="t03-verify-canary-") as tmp:
        # 2. 移除 neg_13 超长头缺陷（NPY 1.0 与 NPY 2.0 普通头）在基准与非基准模式下均必须报错拒绝
        fid_13 = "neg_13_abm_resource_header_len"
        for ver in [(1, 0), (2, 0)]:
            for baseline_flag in (True, False):
                target = os.path.join(tmp, f"neg13_v{ver[0]}_b{int(baseline_flag)}")
                shutil.copytree(os.path.join(fixtures_dir, fid_13), target)
                npz_file = os.path.join(target, "abm_state.npz")
                with zipfile.ZipFile(npz_file, "r") as zin:
                    entries = {info.filename: zin.read(info.filename) for info in zin.infolist()}
                buf = io.BytesIO()
                np.lib.format.write_array(buf, np.array(0, dtype=np.int64), version=ver, allow_pickle=False)
                entries["g_big_hdr.npy"] = buf.getvalue()
                with zipfile.ZipFile(npz_file, "w", compression=zipfile.ZIP_DEFLATED) as zout:
                    for k, v in entries.items():
                        zout.writestr(k, v)
                errs, _, _, _ = verify_fixture(fid_13, manifest["fixtures"][fid_13], target, baseline_flag)
                if not errs:
                    canary_errors.append(f"neg_13 替换为 NPY {ver[0]}.0 普通头 (baseline={baseline_flag}) 后未被拒绝")

        # 3. 将 neg_08 坏 ZIP 替换为无关坏字节，在基准与非基准模式下均必须报错拒绝且 container=FAIL
        fid_08 = "neg_08_abm_corrupted_zip"
        for baseline_flag in (True, False):
            target = os.path.join(tmp, f"neg08_b{int(baseline_flag)}")
            shutil.copytree(os.path.join(fixtures_dir, fid_08), target)
            with open(os.path.join(target, "abm_state.npz"), "wb") as f:
                f.write(b"unrelated different corrupted bytes")
            errs, _, _, c_status = verify_fixture(fid_08, manifest["fixtures"][fid_08], target, baseline_flag)
            if not errs or c_status != "FAIL":
                canary_errors.append(f"neg_08 替换为无关坏字节 (baseline={baseline_flag}) 后未被拒绝 (container={c_status})")

    return canary_errors


def main():
    parser = argparse.ArgumentParser(description="T03 验收底本核验工具")
    parser.add_argument("--sandbox", default=None, help="指定已有测试输出目录（不填则自动使用安全临时目录）")
    parser.add_argument("--keep-sandbox", action="store_true", help="保留测试沙盒目录用于检查")
    parser.add_argument("--allow-container-drift", action="store_true", help="在非基准运行时中放行已验证数值载荷的容器哈希漂移")
    args = parser.parse_args()

    if not os.path.exists(MANIFEST_PATH):
        print(f"错误：清单文件不存在：{MANIFEST_PATH}", file=sys.stderr)
        sys.exit(1)

    with open(MANIFEST_PATH, "r", encoding="utf-8") as f:
        manifest = json.load(f)

    # ── 入口核验 1：冻结引擎十文件指纹核验 ────────────────────────────
    print("=" * 115)
    print("🔎 入口核验 1：核对冻结引擎十文件 SHA-256 指纹")
    print("-" * 115)
    current_engine_hashes = get_engine_fingerprint()
    expected_engine_hashes = manifest.get("engineFingerprint", {})
    engine_mismatches = []
    for fname, exp_h in expected_engine_hashes.items():
        curr_h = current_engine_hashes.get(fname)
        if curr_h != exp_h:
            engine_mismatches.append((fname, curr_h, exp_h))

    if engine_mismatches:
        print("❌ 严重错误：冻结引擎文件指纹不符！严禁修改冻结引擎文件：")
        for fname, curr_h, exp_h in engine_mismatches:
            print(f"  • {fname}: 当前 {curr_h} != 基线 {exp_h}")
        sys.exit(1)
    else:
        print("✅ 冻结十文件指纹 100% 匹配基线（sim.py, socsim.py 等均未被修改）")

    # ── 入口核验 2：运行时环境核验 ──────────────────────────────────
    print("-" * 115)
    print("🔎 入口核验 2：核对运行时生成环境")
    print("-" * 115)
    curr_runtime = {
        "python": platform.python_version(),
        "numpy": sys.modules.get("numpy", None).__version__ if "numpy" in sys.modules else "unknown",
        "os": sys.platform,
    }
    rec_runtime = manifest.get("runtimeEnvironment", {})
    is_baseline_runtime = (
        curr_runtime.get("os") == rec_runtime.get("os") and
        curr_runtime.get("python") == rec_runtime.get("python") and
        curr_runtime.get("numpy") == rec_runtime.get("numpy")
    )

    print(f"  当前环境: OS={curr_runtime['os']}, Python={curr_runtime['python']}, numpy={curr_runtime['numpy']}")
    print(f"  基线环境: OS={rec_runtime.get('os')}, Python={rec_runtime.get('python')}, numpy={rec_runtime.get('numpy')}")

    if is_baseline_runtime:
        print("✅ 当前运行环境与基线环境完全一致，执行逐位容器字节强校验模式。")
    else:
        print("⚠️  [NOTICE] 当前运行环境与清单基线不一致：")
        print("   • 跨 Python/numpy 版本时，np.savez_compressed(force_zip64=True) 写入的 ZIP 本地文件头版本可能不同；")
        print("   • verify.py 将同时输出【容器字节哈希】与【数组数值载荷 (Payload Digest)】核验结果；")
        print("   • 无法解析/无法验证数值载荷的坏包在任何运行时下均强制比对原始字节哈希，不作为容器漂移放行。")

    print("=" * 115)

    # ── 开始生成与核验 ──────────────────────────────────────────────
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
        generator.generate_all()

        print("🔍 开始对照 manifest.json 逐一复验 26 份底本...")
        print("-" * 125)
        print(
            f"{'底本编号 (ID)':<35} | {'类别':<18} | {'回合':<4} | "
            f"{'规则':<7} | {'组织':<7} | {'ABM':<16} | {'预期裁定':<10} | "
            f"{'载荷':<6} | {'容器':<6} | {'综合结果'}"
        )
        print("-" * 125)

        total_count = len(manifest["fixtures"])
        pass_count = 0
        container_drift_count = 0
        failure_log = []
        drift_log = []

        fixtures_dir = os.path.join(target_dir, "fixtures")
        for fid, fspec in sorted(manifest["fixtures"].items()):
            fpath = os.path.join(fixtures_dir, fid)
            errs, notes, payload_status, container_status = verify_fixture(
                fid, fspec, fpath, is_baseline_runtime
            )
            c = fspec["expectedClassification"]
            turn_str = str(fspec.get("worldMeta", {}).get("turn", 0))

            if notes:
                drift_log.append((fid, notes))

            if not errs:
                if container_status == "DRIFT":
                    container_drift_count += 1
                    status = "⚠️ UNVERIFIED_RUNTIME"
                else:
                    pass_count += 1
                    status = "✅ PASS"
            else:
                status = "❌ FAIL"
                failure_log.append((fid, errs))

            p_icon = "✅" if payload_status in ("MATCH", "VERIFIED", "CORRUPTED_OK", "N/A") else "❌"
            c_icon = "✅" if container_status in ("MATCH", "CORRUPTED_OK", "N/A") else ("⚠️" if container_status == "DRIFT" else "❌")

            print(
                f"{fid:<35} | {fspec['kind']:<18} | {turn_str:<4} | "
                f"{c['ruleMode']:<7} | {c['orgMode']:<7} | {c['abmMode']:<16} | "
                f"{c['verdict']:<10} | {p_icon} {payload_status:<3} | "
                f"{c_icon} {container_status:<3} | {status}"
            )

        print("-" * 125)
        canary_errs = run_canary_self_tests(manifest, fixtures_dir)
        if canary_errs:
            for ce in canary_errs:
                failure_log.append(("__canary_self_test__", [ce]))
            print(f"❌ 守门反例回归自检失败：{len(canary_errs)} 项")
        else:
            print("🛡️  守门反例回归自检通过（NPY 1.0/2.0 普通头与超长头对照、未支持版本拒绝、双运行时坏包替换拒绝均生效）")

        print("-" * 125)
        print(f"📊 汇总：总计 {total_count} 份底本：")
        print(f"   • 逐位完全匹配（PASS）：{pass_count} 份")
        if container_drift_count:
            print(f"   • 数组载荷与负例缺陷已核实、仅容器头差异（UNVERIFIED_RUNTIME）：{container_drift_count} 份")
        if failure_log:
            print(f"   • 确定性错误（FAIL）：{len(failure_log)} 份")

        if failure_log:
            print("\n❌ 确定性失败明细：")
            for fid, errs in failure_log:
                print(f"  • [{fid}]:")
                for e in errs:
                    print(f"      - {e}")
            sys.exit(1)

        if container_drift_count > 0:
            print(f"\n⚠️  [B1 跨运行时容器差异记录] 当前运行环境下有 {container_drift_count} 份已验证载荷的 NPZ 容器哈希与基线不同：")
            for fid, notes in drift_log:
                for n in notes:
                    print(f"  • [{fid}] {n}")
            print("\n说明：上述底本的内部数组形状、类型、数值载荷 (Payload Digest) 及负例缺陷特征已逐项验证一致（不可解析的坏包不在此列）。")
            if not args.allow_container_drift:
                print("未开启 --allow-container-drift，按审阅要求返回非零退出码以保留容器字节差异。")
                sys.exit(1)
            else:
                print("已显式指定 --allow-container-drift（仅用作非基准运行时载荷诊断，不代表 26 份容器逐字节一致）。")
                sys.exit(0)

        print("\n🎉 全部 26 份底本 100% 验收通过（容器哈希与数组载荷双层完全匹配）！")
        sys.exit(0)

    finally:
        if temp_dir_ctx:
            if args.keep_sandbox:
                print(f"沙盒保留：{target_dir}")
            else:
                temp_dir_ctx.cleanup()


if __name__ == "__main__":
    main()
