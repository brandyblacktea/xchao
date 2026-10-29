#!/usr/bin/env python3
"""T03 验收底本生成器（真实冻结引擎驱动）。

根据《T03_世界与规则版本清单及迁移预演设计_2026-10-29.md》与第二轮复验单规范，
通过原生调用冻结引擎（sim.py / socsim.py）生成正例测试档，并精确派生负例。

约束：
1. 仅向命令行指定的输出目录写入临时测试档，不向仓库提交大体积生成二进制；
2. 不读取线上目录或玩家存档，所有命令环境固定（PYTHONHASHSEED=0, TZ=Asia/Shanghai）；
3. v1 样本明确标注为未验证合成档（UNVERIFIED_SYNTHETIC），绝不声称为真实历史存档。
"""

from __future__ import annotations

import argparse
import copy
import hashlib
import io
import json
import os
import platform
import shutil
import struct
import subprocess
import sys
import warnings
import zipfile

import numpy as np

REPO_ROOT = os.path.dirname(os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__)))))
ENGINE_FILES = (
    "sim.py", "auto.py", "shangci.py", "xiangbing.py", "qi.py",
    "zonghui.py", "openedict.py", "opennorm.py", "socsim.py", "play.py",
)

SOCSIM_V2_EXTRA_C = {"c_mstock", "c_inbound", "c_msilver"}
SOCSIM_V2_EXTRA_G = {"g_stats", "g_version", "g_tun_stock", "g_pop_prev", "g_reg0", "g_out_acc"}


FIXED_ZIP_DATETIME = (2026, 10, 29, 0, 0, 0)


def write_deterministic_zip_entry(
    z_out: zipfile.ZipFile,
    name: str,
    data: bytes,
    compress_type: int = zipfile.ZIP_DEFLATED,
) -> None:
    info = zipfile.ZipInfo(name, FIXED_ZIP_DATETIME)
    info.compress_type = compress_type
    info.external_attr = 0o644 << 16
    z_out.writestr(info, data)


def get_engine_fingerprint() -> dict[str, str]:
    hashes = {}
    for name in ENGINE_FILES:
        path = os.path.join(REPO_ROOT, name)
        if os.path.exists(path):
            with open(path, "rb") as f:
                hashes[name] = hashlib.sha256(f.read()).hexdigest()
    return hashes


def file_sha256(path: str) -> str:
    h = hashlib.sha256()
    with open(path, "rb") as f:
        while chunk := f.read(65536):
            h.update(chunk)
    return h.hexdigest()


def stable_id(namespace: str, kind: str, val: str) -> str:
    digest = hashlib.sha256(f"{namespace}:{kind}:{val}".encode("utf-8")).hexdigest()[:16]
    return f"{kind}_{digest}"


def build_valid_org_ext(namespace: str = "t03-seed") -> dict:
    u_court = stable_id(namespace, "u", "朝廷")
    p_hubu = stable_id(namespace, "p", "户部")
    p_bingbu = stable_id(namespace, "p", "兵部")
    c_gu = stable_id(namespace, "c", "顾惜珠")
    c_qin = stable_id(namespace, "c", "秦惊鸿")
    a_gu = stable_id(namespace, "a", json.dumps(["顾惜珠", "朝廷", "户部"], ensure_ascii=False))
    a_qin = stable_id(namespace, "a", json.dumps(["秦惊鸿", "朝廷", "兵部"], ensure_ascii=False))

    return {
        "schemaVersion": 1,
        "revision": 0,
        "source": "seed-v1",
        "units": [
            {"id": u_court, "name": "朝廷", "parentId": None, "kind": "court", "status": "active"}
        ],
        "positions": [
            {"id": p_hubu, "unitId": u_court, "name": "户部", "parentPositionId": None, "powerIds": []},
            {"id": p_bingbu, "unitId": u_court, "name": "兵部", "parentPositionId": None, "powerIds": []}
        ],
        "characters": [
            {"id": c_gu, "engineName": "顾惜珠", "status": "active"},
            {"id": c_qin, "engineName": "秦惊鸿", "status": "active"}
        ],
        "appointments": [
            {
                "id": a_gu, "characterId": c_gu, "positionId": p_hubu,
                "startTurn": 0, "endTurn": None, "primary": True,
                "startTurnKnown": True, "fen": "户部", "source": "seed", "status": "active"
            },
            {
                "id": a_qin, "characterId": c_qin, "positionId": p_bingbu,
                "startTurn": 0, "endTurn": None, "primary": True,
                "startTurnKnown": True, "fen": "兵部", "source": "seed", "status": "active"
            }
        ],
        "powers": [],
        "grants": [],
        "restrictions": [],
        "requirements": [],
        "flowRoles": [],
        "legacyBindings": [
            {"engineName": "顾惜珠", "characterId": c_gu, "primaryAppointmentId": a_gu, "seedVersion": 1},
            {"engineName": "秦惊鸿", "characterId": c_qin, "primaryAppointmentId": a_qin, "seedVersion": 1}
        ]
    }


def run_sim_cmd(argv: list[str], cwd: str) -> None:
    env = os.environ.copy()
    env["PYTHONHASHSEED"] = "0"
    env["TZ"] = "Asia/Shanghai"
    env["XCHAO_ALLOW_ANY_DIR"] = "1"
    cmd = [sys.executable, os.path.join(REPO_ROOT, "sim.py")] + argv
    proc = subprocess.run(cmd, cwd=cwd, env=env, capture_output=True, text=True)
    if proc.returncode != 0:
        raise RuntimeError(f"sim.py 执行失败 ({' '.join(cmd)}):\n{proc.stderr}")


def compute_array_payload_digest(arrays: dict[str, np.ndarray]) -> str:
    parts = []
    for k in sorted(arrays.keys()):
        arr = arrays[k]
        data_hash = hashlib.sha256(arr.tobytes()).hexdigest()
        parts.append(f"{k}:{list(arr.shape)}:{arr.dtype.str}:{data_hash}")
    return hashlib.sha256(";".join(parts).encode("utf-8")).hexdigest()


def inspect_npz(npz_path: str) -> dict:
    if not os.path.exists(npz_path):
        return {}

    entries = {}
    loaded_arrays = {}
    g_turn_val = None
    g_version_val = None
    uncompressed_total = 0

    try:
        with zipfile.ZipFile(npz_path, "r") as z:
            infolist = z.infolist()
            entry_count = len(infolist)
            for info in infolist:
                uncompressed_total += info.file_size
                if info.filename.endswith(".npy"):
                    with z.open(info.filename) as f:
                        try:
                            arr = np.load(f)
                            arr_key = info.filename[:-4]
                            data_hash = hashlib.sha256(arr.tobytes()).hexdigest()
                            entries[arr_key] = {
                                "shape": list(arr.shape),
                                "dtype": arr.dtype.str,
                                "bytes": info.file_size,
                                "dataSha256": data_hash,
                            }
                            loaded_arrays[arr_key] = arr
                            if info.filename == "g_turn.npy":
                                g_turn_val = int(arr)
                            elif info.filename == "g_version.npy":
                                g_version_val = int(arr)
                        except Exception as err:
                            entries[info.filename[:-4]] = {"error": str(err)}

        payload_digest = compute_array_payload_digest(loaded_arrays) if loaded_arrays else None

        return {
            "entryCount": entry_count,
            "compressedBytes": os.path.getsize(npz_path),
            "uncompressedBytes": uncompressed_total,
            "arrayPayloadDigest": payload_digest,
            "arrays": entries,
            "gTurn": g_turn_val,
            "gVersion": g_version_val,
        }
    except Exception as err:
        return {
            "corrupted": True,
            "error": str(err),
            "compressedBytes": os.path.getsize(npz_path),
            "uncompressedBytes": 0,
            "arrayPayloadDigest": None,
            "arrays": {},
            "gTurn": None,
            "gVersion": None,
        }


def collect_save_meta(save_dir: str) -> dict:
    wpath = os.path.join(save_dir, "world.json")
    npz_path = os.path.join(save_dir, "abm_state.npz")
    log_path = os.path.join(save_dir, "log.md")

    with open(wpath, "r", encoding="utf-8") as f:
        world = json.load(f)

    meta = {
        "turn": world.get("turn", 0),
        "date": world.get("date", ""),
        "files": {
            "world.json": {
                "bytes": os.path.getsize(wpath),
                "sha256": file_sha256(wpath),
            }
        }
    }

    if os.path.exists(log_path):
        meta["files"]["log.md"] = {
            "bytes": os.path.getsize(log_path),
            "sha256": file_sha256(log_path),
        }

    if os.path.exists(npz_path):
        meta["files"]["abm_state.npz"] = {
            "bytes": os.path.getsize(npz_path),
            "sha256": file_sha256(npz_path),
        }
        meta["npzMeta"] = inspect_npz(npz_path)

    return meta


class FixtureGenerator:
    def __init__(self, out_root: str):
        self.out_root = os.path.abspath(out_root)
        self.fixtures_dir = os.path.join(self.out_root, "fixtures")
        os.makedirs(self.fixtures_dir, exist_ok=True)
        self.manifest_entries = {}

    def _prepare_dir(self, fid: str) -> str:
        d = os.path.join(self.fixtures_dir, fid)
        if os.path.exists(d):
            shutil.rmtree(d)
        os.makedirs(d, exist_ok=True)
        return d

    def _copy_base(self, src_fid: str, dst_fid: str) -> str:
        src = os.path.join(self.fixtures_dir, src_fid)
        dst = self._prepare_dir(dst_fid)
        for item in os.listdir(src):
            s_path = os.path.join(src, item)
            d_path = os.path.join(dst, item)
            if os.path.isdir(s_path):
                shutil.copytree(s_path, d_path)
            else:
                shutil.copy2(s_path, d_path)
        return dst

    # ── 1. 真实正例生成 ────────────────────────────────────────────────

    def gen_pos_01_legacy_r0(self) -> None:
        fid = "pos_01_legacy_r0"
        d = self._prepare_dir(fid)
        wpath = os.path.join(d, "world.json")
        run_sim_cmd(["--world", wpath, "init", "--legacy"], cwd=d)
        meta = collect_save_meta(d)

        self.manifest_entries[fid] = {
            "id": fid,
            "kind": "positive",
            "name": "经典模式初始存档（回合0）",
            "command": "python3 sim.py --world world.json init --legacy",
            "provenance": "FROZEN_ENGINE_INIT",
            "worldMeta": meta,
            "expectedClassification": {
                "ruleMode": "legacy",
                "orgMode": "none",
                "abmMode": "none",
                "declaredRef": None,
                "evidenceStatus": "untracked_legacy",
                "structuralCompatibility": "compatible",
                "artifactResolvability": "unmapped_ref",
                "verdict": "COMPATIBLE",
                "actionsRequired": [],
                "warnings": [],
            },
            "description": "无 bal 键、无 org_ext、无 abm 的经典规则开局档。"
        }

    def gen_pos_02_bal_r0(self) -> None:
        fid = "pos_02_bal_r0"
        d = self._prepare_dir(fid)
        wpath = os.path.join(d, "world.json")
        run_sim_cmd(["--world", wpath, "init"], cwd=d)
        meta = collect_save_meta(d)

        self.manifest_entries[fid] = {
            "id": fid,
            "kind": "positive",
            "name": "平衡模式初始存档（回合0）",
            "command": "python3 sim.py --world world.json init",
            "provenance": "FROZEN_ENGINE_INIT",
            "worldMeta": meta,
            "expectedClassification": {
                "ruleMode": "bal",
                "orgMode": "none",
                "abmMode": "none",
                "declaredRef": None,
                "evidenceStatus": "untracked_legacy",
                "structuralCompatibility": "compatible",
                "artifactResolvability": "unmapped_ref",
                "verdict": "COMPATIBLE",
                "actionsRequired": [],
                "warnings": [],
            },
            "description": "bal === 1、无 org_ext、无 abm 的平衡规则开局档。"
        }

    def gen_pos_03_bal_org_r0(self) -> None:
        fid = "pos_03_bal_org_r0"
        d = self._copy_base("pos_02_bal_r0", fid)
        wpath = os.path.join(d, "world.json")
        with open(wpath, "r", encoding="utf-8") as f:
            w = json.load(f)
        w["org_ext"] = build_valid_org_ext("pos-03-org")
        with open(wpath, "w", encoding="utf-8") as f:
            json.dump(w, f, ensure_ascii=False, indent=2)
        meta = collect_save_meta(d)

        self.manifest_entries[fid] = {
            "id": fid,
            "kind": "positive",
            "name": "平衡模式+完好组织扩展初始档（回合0）",
            "command": "python3 sim.py init + build_valid_org_ext(namespace)",
            "provenance": "PYTHON_SYNTHESIZED_VALID_ORG_EXT",
            "worldMeta": meta,
            "expectedClassification": {
                "ruleMode": "bal",
                "orgMode": "valid",
                "abmMode": "none",
                "declaredRef": None,
                "evidenceStatus": "untracked_legacy",
                "structuralCompatibility": "compatible",
                "artifactResolvability": "unmapped_ref",
                "verdict": "COMPATIBLE",
                "actionsRequired": [],
                "warnings": [],
            },
            "description": "bal === 1 且带有按 orgSchema 规范由 Python 脚本合成的有效组织扩展（包含朝廷、六部、人物与任职映射，通过 readOrgExt() 结构与引用闭合校验；此为测试叠加层，未实际调用 TS 播种运行时）。"
        }

    def gen_pos_04_abm_v2_small_r0(self) -> None:
        fid = "pos_04_abm_v2_small_r0"
        d = self._copy_base("pos_02_bal_r0", fid)
        wpath = os.path.join(d, "world.json")
        run_sim_cmd(["--world", wpath, "abm", "on", "--n", "300"], cwd=d)
        meta = collect_save_meta(d)

        self.manifest_entries[fid] = {
            "id": fid,
            "kind": "positive",
            "name": "ABM v2 小规模代表户初始档（300户，回合0）",
            "command": "python3 sim.py init && python3 sim.py abm on --n 300",
            "provenance": "FROZEN_ENGINE_SOCSIM_INIT_300",
            "worldMeta": meta,
            "expectedClassification": {
                "ruleMode": "bal",
                "orgMode": "none",
                "abmMode": "active_v2",
                "declaredRef": None,
                "evidenceStatus": "untracked_legacy",
                "structuralCompatibility": "compatible",
                "artifactResolvability": "unmapped_ref",
                "verdict": "COMPATIBLE",
                "actionsRequired": [],
                "warnings": [],
            },
            "description": "300 户规模，包含完整 42 个 .npy 数组，g_turn=0，world.turn=0。"
        }

    def gen_pos_05_abm_v2_small_r1(self) -> None:
        fid = "pos_05_abm_v2_small_r1"
        d = self._copy_base("pos_04_abm_v2_small_r0", fid)
        wpath = os.path.join(d, "world.json")
        run_sim_cmd(["--world", wpath, "act", "--type", "查案", "--target", "E01", "--actor", "温若兰"], cwd=d)
        meta = collect_save_meta(d)

        self.manifest_entries[fid] = {
            "id": fid,
            "kind": "positive",
            "name": "ABM v2 小规模推进1回合档（300户，回合1）",
            "command": "python3 sim.py act --type 查案 --target E01 --actor 温若兰",
            "provenance": "FROZEN_ENGINE_ACT_STEP",
            "worldMeta": meta,
            "expectedClassification": {
                "ruleMode": "bal",
                "orgMode": "none",
                "abmMode": "active_v2",
                "declaredRef": None,
                "evidenceStatus": "untracked_legacy",
                "structuralCompatibility": "compatible",
                "artifactResolvability": "unmapped_ref",
                "verdict": "COMPATIBLE",
                "actionsRequired": [],
                "warnings": [],
            },
            "description": "真实下旨推进1回合，world.turn=1，npz g_turn=1，world.abm 带运行期 lpop 字段。"
        }

    def gen_pos_06_abm_v2_default_r0(self) -> None:
        fid = "pos_06_abm_v2_default_r0"
        d = self._copy_base("pos_02_bal_r0", fid)
        wpath = os.path.join(d, "world.json")
        run_sim_cmd(["--world", wpath, "abm", "on"], cwd=d)
        meta = collect_save_meta(d)

        self.manifest_entries[fid] = {
            "id": fid,
            "kind": "positive",
            "name": "ABM v2 默认全规模初始档（30000户，回合0）",
            "command": "python3 sim.py init && python3 sim.py abm on",
            "provenance": "FROZEN_ENGINE_SOCSIM_INIT_30000",
            "worldMeta": meta,
            "expectedClassification": {
                "ruleMode": "bal",
                "orgMode": "none",
                "abmMode": "active_v2",
                "declaredRef": None,
                "evidenceStatus": "untracked_legacy",
                "structuralCompatibility": "compatible",
                "artifactResolvability": "unmapped_ref",
                "verdict": "COMPATIBLE",
                "actionsRequired": [],
                "warnings": [],
            },
            "description": "默认 30,000 代表户，压缩约 712KB、解压 1.9MB，42 个数组，验证资源边界不误杀。"
        }

    def gen_pos_07_full_composite_r1(self) -> None:
        fid = "pos_07_full_composite_r1"
        d = self._copy_base("pos_03_bal_org_r0", fid)
        wpath = os.path.join(d, "world.json")
        run_sim_cmd(["--world", wpath, "abm", "on", "--n", "300"], cwd=d)
        run_sim_cmd(["--world", wpath, "act", "--type", "查案", "--target", "E01", "--actor", "温若兰"], cwd=d)
        meta = collect_save_meta(d)

        self.manifest_entries[fid] = {
            "id": fid,
            "kind": "positive",
            "name": "四维全开复合状态档（bal+org+abm，回合1）",
            "command": "bal + build_valid_org_ext + abm on --n 300 + act",
            "provenance": "FROZEN_ENGINE_WITH_SYNTHESIZED_ORG_EXT",
            "worldMeta": meta,
            "expectedClassification": {
                "ruleMode": "bal",
                "orgMode": "valid",
                "abmMode": "active_v2",
                "declaredRef": None,
                "evidenceStatus": "untracked_legacy",
                "structuralCompatibility": "compatible",
                "artifactResolvability": "unmapped_ref",
                "verdict": "COMPATIBLE",
                "actionsRequired": [],
                "warnings": [],
            },
            "description": "四维同时开启状态：bal=1, orgMode=valid (Python合成有效组织扩展), abmMode=active_v2 (n=300, turn=1)。"
        }

    # ── 2. 派生负例生成 ────────────────────────────────────────────────

    def gen_neg_01_abm_file_missing(self) -> None:
        fid = "neg_01_abm_file_missing"
        d = self._copy_base("pos_04_abm_v2_small_r0", fid)
        npz = os.path.join(d, "abm_state.npz")
        if os.path.exists(npz):
            os.remove(npz)
        meta = collect_save_meta(d)

        self.manifest_entries[fid] = {
            "id": fid,
            "kind": "negative_derived",
            "name": "ABM 开启但缺少 npz 二进制文件",
            "derivedFrom": "pos_04_abm_v2_small_r0",
            "mutation": "从有效存档中物理删除 abm_state.npz",
            "worldMeta": meta,
            "expectedClassification": {
                "ruleMode": "bal",
                "orgMode": "none",
                "abmMode": "file_missing",
                "declaredRef": None,
                "evidenceStatus": "untracked_legacy",
                "structuralCompatibility": "corrupted",
                "artifactResolvability": "unmapped_ref",
                "verdict": "BLOCKED",
                "actionsRequired": [],
                "warnings": ["ABM_FILE_MISSING"],
            },
            "description": "world.abm 存在但 save_file 缺少 abm_state.npz，判为 file_missing 与 corrupted。"
        }

    def gen_neg_02_abm_orphan_file(self) -> None:
        fid = "neg_02_abm_orphan_file"
        d = self._copy_base("pos_04_abm_v2_small_r0", fid)
        wpath = os.path.join(d, "world.json")
        with open(wpath, "r", encoding="utf-8") as f:
            w = json.load(f)
        w.pop("abm", None)
        w.pop("soc", None)
        with open(wpath, "w", encoding="utf-8") as f:
            json.dump(w, f, ensure_ascii=False, indent=2)
        meta = collect_save_meta(d)

        self.manifest_entries[fid] = {
            "id": fid,
            "kind": "negative_derived",
            "name": "ABM 未开启但残留孤儿 npz 文件",
            "derivedFrom": "pos_04_abm_v2_small_r0",
            "mutation": "从 world.json 中移除 abm 键，但保留 abm_state.npz",
            "worldMeta": meta,
            "expectedClassification": {
                "ruleMode": "bal",
                "orgMode": "none",
                "abmMode": "orphan_file",
                "declaredRef": None,
                "evidenceStatus": "untracked_legacy",
                "structuralCompatibility": "corrupted",
                "artifactResolvability": "unmapped_ref",
                "verdict": "BLOCKED",
                "actionsRequired": [],
                "warnings": ["ABM_ORPHAN_FILE"],
            },
            "description": "world.json 无 abm 声明，但存在孤儿 npz，严禁静默判为 none。"
        }

    def gen_neg_03_abm_turn_mismatched(self) -> None:
        fid = "neg_03_abm_turn_mismatched"
        d = self._copy_base("pos_04_abm_v2_small_r0", fid)
        wpath = os.path.join(d, "world.json")
        with open(wpath, "r", encoding="utf-8") as f:
            w = json.load(f)
        w["turn"] = 2
        with open(wpath, "w", encoding="utf-8") as f:
            json.dump(w, f, ensure_ascii=False, indent=2)
        meta = collect_save_meta(d)

        self.manifest_entries[fid] = {
            "id": fid,
            "kind": "negative_derived",
            "name": "world.turn 与 abm_state.npz 回合不一致",
            "derivedFrom": "pos_04_abm_v2_small_r0",
            "mutation": "修改 world.turn=2，但保留 npz 中 g_turn.npy=0",
            "worldMeta": meta,
            "expectedClassification": {
                "ruleMode": "bal",
                "orgMode": "none",
                "abmMode": "turn_mismatched",
                "declaredRef": None,
                "evidenceStatus": "untracked_legacy",
                "structuralCompatibility": "corrupted",
                "artifactResolvability": "unmapped_ref",
                "verdict": "BLOCKED",
                "actionsRequired": [],
                "warnings": ["ABM_TURN_MISMATCHED"],
            },
            "description": "npzTurn (0) !== world.turn (2)，模拟仅恢复 JSON 导致的回合撕裂。"
        }

    def gen_neg_04_abm_schema_missing_column(self) -> None:
        fid = "neg_04_abm_schema_missing_column"
        d = self._copy_base("pos_04_abm_v2_small_r0", fid)
        npz_path = os.path.join(d, "abm_state.npz")

        with np.load(npz_path) as z:
            data = {k: z[k] for k in z.files if k != "c_mstock"}
        np.savez_compressed(npz_path, **data)
        meta = collect_save_meta(d)

        self.manifest_entries[fid] = {
            "id": fid,
            "kind": "negative_derived",
            "name": "npz 缺失必需列 c_mstock",
            "derivedFrom": "pos_04_abm_v2_small_r0",
            "mutation": "从 npz 中剔除 v2 必需列 c_mstock.npy",
            "worldMeta": meta,
            "expectedClassification": {
                "ruleMode": "bal",
                "orgMode": "none",
                "abmMode": "schema_mismatch",
                "declaredRef": None,
                "evidenceStatus": "untracked_legacy",
                "structuralCompatibility": "corrupted",
                "artifactResolvability": "unmapped_ref",
                "verdict": "BLOCKED",
                "actionsRequired": [],
                "warnings": ["SCHEMA_MISSING_COLUMN:c_mstock"],
            },
            "description": "缺少必需的县级市场存粮列 c_mstock，判为 schema_mismatch。"
        }

    def gen_neg_05_abm_schema_shape_mismatch(self) -> None:
        fid = "neg_05_abm_schema_shape_mismatch"
        d = self._copy_base("pos_04_abm_v2_small_r0", fid)
        npz_path = os.path.join(d, "abm_state.npz")

        with np.load(npz_path) as z:
            data = {k: z[k] for k in z.files}
        # 将 h_kou 截断为 150，与 world.abm.n=300 冲突
        data["h_kou"] = data["h_kou"][:150]
        np.savez_compressed(npz_path, **data)
        meta = collect_save_meta(d)

        self.manifest_entries[fid] = {
            "id": fid,
            "kind": "negative_derived",
            "name": "户级数组形状与 world.abm.n 不符",
            "derivedFrom": "pos_04_abm_v2_small_r0",
            "mutation": "将 h_kou 数组长度缩减为 150 (world.abm.n 为 300)",
            "worldMeta": meta,
            "expectedClassification": {
                "ruleMode": "bal",
                "orgMode": "none",
                "abmMode": "schema_mismatch",
                "declaredRef": None,
                "evidenceStatus": "untracked_legacy",
                "structuralCompatibility": "corrupted",
                "artifactResolvability": "unmapped_ref",
                "verdict": "BLOCKED",
                "actionsRequired": [],
                "warnings": ["SCHEMA_SHAPE_MISMATCH:h_kou"],
            },
            "description": "len(h_kou)=150 !== world.abm.n (300)，判为 schema_mismatch。"
        }

    def gen_neg_06_abm_schema_dtype_mismatch(self) -> None:
        fid = "neg_06_abm_schema_dtype_mismatch"
        d = self._copy_base("pos_04_abm_v2_small_r0", fid)
        npz_path = os.path.join(d, "abm_state.npz")

        with np.load(npz_path) as z:
            data = {k: z[k] for k in z.files}
        # 将 h_prov 从 |i1 转成 <f4
        data["h_prov"] = data["h_prov"].astype("<f4")
        np.savez_compressed(npz_path, **data)
        meta = collect_save_meta(d)

        self.manifest_entries[fid] = {
            "id": fid,
            "kind": "negative_derived",
            "name": "省份数组 dtype 类型非法（float32 冒充 int8）",
            "derivedFrom": "pos_04_abm_v2_small_r0",
            "mutation": "将 h_prov.npy 的 dtype 篡改为 <f4",
            "worldMeta": meta,
            "expectedClassification": {
                "ruleMode": "bal",
                "orgMode": "none",
                "abmMode": "schema_mismatch",
                "declaredRef": None,
                "evidenceStatus": "untracked_legacy",
                "structuralCompatibility": "corrupted",
                "artifactResolvability": "unmapped_ref",
                "verdict": "BLOCKED",
                "actionsRequired": [],
                "warnings": ["SCHEMA_DTYPE_MISMATCH:h_prov"],
            },
            "description": "h_prov 的 dtype 为 float32 而非必需的 int8 (|i1)，判为 schema_mismatch。"
        }

    def gen_neg_07_abm_future_version(self) -> None:
        fid = "neg_07_abm_future_version"
        d = self._copy_base("pos_04_abm_v2_small_r0", fid)
        wpath = os.path.join(d, "world.json")
        npz_path = os.path.join(d, "abm_state.npz")

        with open(wpath, "r", encoding="utf-8") as f:
            w = json.load(f)
        w["abm"]["v"] = 3
        with open(wpath, "w", encoding="utf-8") as f:
            json.dump(w, f, ensure_ascii=False, indent=2)

        with np.load(npz_path) as z:
            data = {k: z[k] for k in z.files}
        data["g_version"] = np.int64(3)
        np.savez_compressed(npz_path, **data)
        meta = collect_save_meta(d)

        self.manifest_entries[fid] = {
            "id": fid,
            "kind": "negative_derived",
            "name": "未来未支持版本（v=3）",
            "derivedFrom": "pos_04_abm_v2_small_r0",
            "mutation": "设置 world.abm.v=3 且 g_version.npy=3",
            "worldMeta": meta,
            "expectedClassification": {
                "ruleMode": "bal",
                "orgMode": "none",
                "abmMode": "unsupported_version",
                "declaredRef": None,
                "evidenceStatus": "untracked_legacy",
                "structuralCompatibility": "unsupported_future",
                "artifactResolvability": "unmapped_ref",
                "verdict": "BLOCKED",
                "actionsRequired": [],
                "warnings": ["UNSUPPORTED_ABM_VERSION:3"],
            },
            "description": "版本号为 3，超出当前制品支持上限，判为 unsupported_version 与 unsupported_future。"
        }

    def gen_neg_08_abm_corrupted_zip(self) -> None:
        fid = "neg_08_abm_corrupted_zip"
        d = self._copy_base("pos_04_abm_v2_small_r0", fid)
        npz_path = os.path.join(d, "abm_state.npz")
        # 破坏 zip 二进制流
        with open(npz_path, "wb") as f:
            f.write(b"PK\x03\x04" + b"\x00" * 32 + b"CORRUPTED_INCOMPLETE_ZIP_STREAM")
        meta = collect_save_meta(d)

        self.manifest_entries[fid] = {
            "id": fid,
            "kind": "negative_derived",
            "name": "npz 压缩包二进制截断损坏",
            "derivedFrom": "pos_04_abm_v2_small_r0",
            "mutation": "以损坏的不完整字节替换 abm_state.npz",
            "worldMeta": meta,
            "expectedClassification": {
                "ruleMode": "bal",
                "orgMode": "none",
                "abmMode": "corrupted",
                "declaredRef": None,
                "evidenceStatus": "untracked_legacy",
                "structuralCompatibility": "corrupted",
                "artifactResolvability": "unmapped_ref",
                "verdict": "BLOCKED",
                "actionsRequired": [],
                "warnings": ["CORRUPTED_ZIP_ARCHIVE"],
            },
            "description": "ZIP Central Directory 缺失或头部损坏，判为 corrupted。"
        }

    def gen_neg_09_abm_corrupted_npy_magic(self) -> None:
        fid = "neg_09_abm_corrupted_npy_magic"
        d = self._copy_base("pos_04_abm_v2_small_r0", fid)
        npz_path = os.path.join(d, "abm_state.npz")

        with zipfile.ZipFile(npz_path, "r") as z_in:
            raw_entries = {name: z_in.read(name) for name in z_in.namelist()}

        # 篡改 g_turn.npy 魔数
        bad_g_turn = b"\x00\x00\x00\x00\x00\x00" + raw_entries["g_turn.npy"][6:]
        raw_entries["g_turn.npy"] = bad_g_turn

        with zipfile.ZipFile(npz_path, "w") as z_out:
            for name, content in raw_entries.items():
                write_deterministic_zip_entry(z_out, name, content)
        meta = collect_save_meta(d)

        self.manifest_entries[fid] = {
            "id": fid,
            "kind": "negative_derived",
            "name": "NPY 魔数非法（非 \\x93NUMPY）",
            "derivedFrom": "pos_04_abm_v2_small_r0",
            "mutation": "将 g_turn.npy 开头魔数篡改为零字节",
            "worldMeta": meta,
            "expectedClassification": {
                "ruleMode": "bal",
                "orgMode": "none",
                "abmMode": "corrupted",
                "declaredRef": None,
                "evidenceStatus": "untracked_legacy",
                "structuralCompatibility": "corrupted",
                "artifactResolvability": "unmapped_ref",
                "verdict": "BLOCKED",
                "actionsRequired": [],
                "warnings": ["CORRUPTED_NPY_MAGIC:g_turn.npy"],
            },
            "description": "g_turn.npy 魔数无效，NPY 校验失败，判为 corrupted。"
        }

    def gen_neg_10_abm_object_dtype(self) -> None:
        fid = "neg_10_abm_object_dtype"
        d = self._copy_base("pos_04_abm_v2_small_r0", fid)
        npz_path = os.path.join(d, "abm_state.npz")

        with zipfile.ZipFile(npz_path, "r") as z_in:
            raw_entries = {name: z_in.read(name) for name in z_in.namelist()}

        # 构造 descr 为 |O 的 NPY 条目
        magic = b"\x93NUMPY\x01\x00"
        hdr_dict = "{'descr': '|O', 'fortran_order': False, 'shape': (1,)}"
        pad = " " * (128 - len(magic) - 2 - len(hdr_dict) - 1)
        hdr_bytes = (hdr_dict + pad + "\n").encode("latin1")
        bad_entry = magic + struct.pack("<H", len(hdr_bytes)) + hdr_bytes + b"\x80\x04\x95..."  # pickle 头部模拟
        raw_entries["g_extra_obj.npy"] = bad_entry

        with zipfile.ZipFile(npz_path, "w") as z_out:
            for name, content in raw_entries.items():
                write_deterministic_zip_entry(z_out, name, content)
        meta = collect_save_meta(d)

        self.manifest_entries[fid] = {
            "id": fid,
            "kind": "negative_derived",
            "name": "包含禁止的 Object/pickle dtype (|O)",
            "derivedFrom": "pos_04_abm_v2_small_r0",
            "mutation": "注入 descr: '|O' 的 NPY 条目",
            "worldMeta": meta,
            "expectedClassification": {
                "ruleMode": "bal",
                "orgMode": "none",
                "abmMode": "corrupted",
                "declaredRef": None,
                "evidenceStatus": "untracked_legacy",
                "structuralCompatibility": "corrupted",
                "artifactResolvability": "unmapped_ref",
                "verdict": "BLOCKED",
                "actionsRequired": [],
                "warnings": ["PROHIBITED_OBJECT_DTYPE:g_extra_obj.npy"],
            },
            "description": "严禁反序列化 Python 对象类型（|O），防止执行任意代码，判为 corrupted。"
        }

    def gen_neg_11_abm_duplicate_zip_entries(self) -> None:
        fid = "neg_11_abm_duplicate_zip_entries"
        d = self._copy_base("pos_04_abm_v2_small_r0", fid)
        npz_path = os.path.join(d, "abm_state.npz")

        with zipfile.ZipFile(npz_path, "r") as z_in:
            raw_entries = [(info.filename, z_in.read(info.filename)) for info in z_in.infolist()]

        # 在目录中重复写入 g_turn.npy
        turn_data = [item[1] for item in raw_entries if item[0] == "g_turn.npy"][0]

        with warnings.catch_warnings():
            warnings.simplefilter("ignore", UserWarning)
            with zipfile.ZipFile(npz_path, "w") as z_out:
                for name, content in raw_entries:
                    write_deterministic_zip_entry(z_out, name, content)
                write_deterministic_zip_entry(z_out, "g_turn.npy", turn_data)  # 第二次写入
        meta = collect_save_meta(d)

        self.manifest_entries[fid] = {
            "id": fid,
            "kind": "negative_derived",
            "name": "ZIP Central Directory 存在同名重复条目",
            "derivedFrom": "pos_04_abm_v2_small_r0",
            "mutation": "向 zip 目录重复写入两次 g_turn.npy 条目",
            "worldMeta": meta,
            "expectedClassification": {
                "ruleMode": "bal",
                "orgMode": "none",
                "abmMode": "corrupted",
                "declaredRef": None,
                "evidenceStatus": "untracked_legacy",
                "structuralCompatibility": "corrupted",
                "artifactResolvability": "unmapped_ref",
                "verdict": "BLOCKED",
                "actionsRequired": [],
                "warnings": ["DUPLICATE_ZIP_ENTRY:g_turn.npy"],
            },
            "description": "ZIP Central Directory 存在重复条目名，防歧义解析攻击，判为 corrupted。"
        }

    def gen_neg_12_abm_resource_entry_count(self) -> None:
        fid = "neg_12_abm_resource_entry_count"
        d = self._copy_base("pos_04_abm_v2_small_r0", fid)
        npz_path = os.path.join(d, "abm_state.npz")

        with zipfile.ZipFile(npz_path, "r") as z_in:
            raw_entries = {name: z_in.read(name) for name in z_in.namelist()}

        # 42 项基础条目，补充 23 项 dummy 条目至 65 项（超过限额 64）
        magic = b"\x93NUMPY\x01\x00"
        hdr = "{'descr': '<i8', 'fortran_order': False, 'shape': ()}   \n".encode("latin1")
        dummy_entry = magic + struct.pack("<H", len(hdr)) + hdr + struct.pack("<q", 0)

        for i in range(23):
            raw_entries[f"dummy_{i:02d}.npy"] = dummy_entry

        with zipfile.ZipFile(npz_path, "w") as z_out:
            for name, content in raw_entries.items():
                write_deterministic_zip_entry(z_out, name, content)
        meta = collect_save_meta(d)

        self.manifest_entries[fid] = {
            "id": fid,
            "kind": "negative_derived",
            "name": "ZIP 条目数超限（65项 > 64）",
            "derivedFrom": "pos_04_abm_v2_small_r0",
            "mutation": "注入无害 dummy 条目使总条目数达到 65",
            "worldMeta": meta,
            "expectedClassification": {
                "ruleMode": "bal",
                "orgMode": "none",
                "abmMode": "resource_exceeded",
                "declaredRef": None,
                "evidenceStatus": "untracked_legacy",
                "structuralCompatibility": "corrupted",
                "artifactResolvability": "unmapped_ref",
                "verdict": "BLOCKED",
                "actionsRequired": [],
                "warnings": ["RESOURCE_ENTRY_COUNT_EXCEEDED:65>64"],
            },
            "description": "条目总数 65 超过上限 64，触发资源限制，判为 resource_exceeded。"
        }

    def gen_neg_13_abm_resource_header_len(self) -> None:
        fid = "neg_13_abm_resource_header_len"
        d = self._copy_base("pos_04_abm_v2_small_r0", fid)
        npz_path = os.path.join(d, "abm_state.npz")

        with zipfile.ZipFile(npz_path, "r") as z_in:
            raw_entries = {name: z_in.read(name) for name in z_in.namelist()}

        # 构造 NPY Header 长度为 4160 (> 4096)
        magic = b"\x93NUMPY\x01\x00"
        hdr_dict = "{'descr': '<i8', 'fortran_order': False, 'shape': ()}"
        pad = " " * (4160 - len(magic) - 2 - len(hdr_dict) - 1)
        hdr_bytes = (hdr_dict + pad + "\n").encode("latin1")
        big_hdr_entry = magic + struct.pack("<H", len(hdr_bytes)) + hdr_bytes + struct.pack("<q", 0)
        raw_entries["g_big_hdr.npy"] = big_hdr_entry

        with zipfile.ZipFile(npz_path, "w") as z_out:
            for name, content in raw_entries.items():
                write_deterministic_zip_entry(z_out, name, content)
        meta = collect_save_meta(d)

        self.manifest_entries[fid] = {
            "id": fid,
            "kind": "negative_derived",
            "name": "NPY Header 长度超限（4150 > 4096）",
            "derivedFrom": "pos_04_abm_v2_small_r0",
            "mutation": "构造 Header 长度超过 4096 字节的 NPY 条目",
            "worldMeta": meta,
            "expectedClassification": {
                "ruleMode": "bal",
                "orgMode": "none",
                "abmMode": "resource_exceeded",
                "declaredRef": None,
                "evidenceStatus": "untracked_legacy",
                "structuralCompatibility": "corrupted",
                "artifactResolvability": "unmapped_ref",
                "verdict": "BLOCKED",
                "actionsRequired": [],
                "warnings": ["RESOURCE_HEADER_LEN_EXCEEDED:4150>4096"],
            },
            "description": "NPY Header 长度超 4096 字节，防内存探测与畸形头，判为 resource_exceeded。"
        }

    def gen_neg_14_abm_resource_uncompressed_bytes(self) -> None:
        fid = "neg_14_abm_resource_uncompressed_bytes"
        d = self._copy_base("pos_04_abm_v2_small_r0", fid)
        npz_path = os.path.join(d, "abm_state.npz")

        with zipfile.ZipFile(npz_path, "r") as z_in:
            raw_entries = {name: z_in.read(name) for name in z_in.namelist()}

        # 构造解压尺寸为 68 MiB 的零填充条目（压缩后仅约 69 KB，不耗费磁盘空间）
        magic = b"\x93NUMPY\x01\x00"
        hdr_dict = "{'descr': '|u1', 'fortran_order': False, 'shape': (71303152,)}"
        pad = " " * (128 - len(magic) - 2 - len(hdr_dict) - 1)
        hdr_bytes = (hdr_dict + pad + "\n").encode("latin1")
        prefix = magic + struct.pack("<H", len(hdr_bytes)) + hdr_bytes
        # 写入 68MiB 零
        zeros_payload = b"\x00" * (68 * 1024 * 1024 - len(prefix))
        raw_entries["huge_zeros.npy"] = prefix + zeros_payload

        with zipfile.ZipFile(npz_path, "w") as z_out:
            for name, content in raw_entries.items():
                write_deterministic_zip_entry(z_out, name, content)
        meta = collect_save_meta(d)

        self.manifest_entries[fid] = {
            "id": fid,
            "kind": "negative_derived",
            "name": "累计未压缩字节超限（~69.9MiB > 64MiB）",
            "derivedFrom": "pos_04_abm_v2_small_r0",
            "mutation": "注入解压后达到 68MiB 的高压缩比零阵列条目",
            "worldMeta": meta,
            "expectedClassification": {
                "ruleMode": "bal",
                "orgMode": "none",
                "abmMode": "resource_exceeded",
                "declaredRef": None,
                "evidenceStatus": "untracked_legacy",
                "structuralCompatibility": "corrupted",
                "artifactResolvability": "unmapped_ref",
                "verdict": "BLOCKED",
                "actionsRequired": [],
                "warnings": ["RESOURCE_UNCOMPRESSED_EXCEEDED"],
            },
            "description": "累计展开字节超过 64 MiB 上限，防 zip 炸弹，判为 resource_exceeded。"
        }

    def gen_neg_15_world_bal_invalid(self) -> None:
        fid = "neg_15_world_bal_invalid"
        d = self._copy_base("pos_02_bal_r0", fid)
        wpath = os.path.join(d, "world.json")
        with open(wpath, "r", encoding="utf-8") as f:
            w = json.load(f)
        w["bal"] = 2  # 非法数值（仅认 1 与 0）
        with open(wpath, "w", encoding="utf-8") as f:
            json.dump(w, f, ensure_ascii=False, indent=2)
        meta = collect_save_meta(d)

        self.manifest_entries[fid] = {
            "id": fid,
            "kind": "negative_derived",
            "name": "world.bal 字段非法（bal=2）",
            "derivedFrom": "pos_02_bal_r0",
            "mutation": "设置 world.bal=2",
            "worldMeta": meta,
            "expectedClassification": {
                "ruleMode": "invalid",
                "orgMode": "none",
                "abmMode": "none",
                "declaredRef": None,
                "evidenceStatus": "untracked_legacy",
                "structuralCompatibility": "corrupted",
                "artifactResolvability": "unmapped_ref",
                "verdict": "BLOCKED",
                "actionsRequired": [],
                "warnings": ["INVALID_RULE_BAL:2"],
            },
            "description": "bal 字段为非 0/1 整数，无法识别规则平衡状态，判为 ruleMode=invalid 与 corrupted。"
        }

    def gen_neg_16_world_org_corrupted_empty_dict(self) -> None:
        fid = "neg_16_world_org_corrupted_empty_dict"
        d = self._copy_base("pos_03_bal_org_r0", fid)
        wpath = os.path.join(d, "world.json")
        with open(wpath, "r", encoding="utf-8") as f:
            w = json.load(f)
        w["org_ext"] = {}  # 损坏的空对象
        with open(wpath, "w", encoding="utf-8") as f:
            json.dump(w, f, ensure_ascii=False, indent=2)
        meta = collect_save_meta(d)

        self.manifest_entries[fid] = {
            "id": fid,
            "kind": "negative_derived",
            "name": "world.org_ext 为空对象 {}",
            "derivedFrom": "pos_03_bal_org_r0",
            "mutation": "设置 world.org_ext={}",
            "worldMeta": meta,
            "expectedClassification": {
                "ruleMode": "bal",
                "orgMode": "corrupted",
                "abmMode": "none",
                "declaredRef": None,
                "evidenceStatus": "untracked_legacy",
                "structuralCompatibility": "corrupted",
                "artifactResolvability": "unmapped_ref",
                "verdict": "BLOCKED",
                "actionsRequired": [],
                "warnings": ["ORG_EXT_CORRUPTED:EMPTY_OBJECT"],
            },
            "description": "org_ext 存在但结构为空对象，严禁退回旧名册，判为 corrupted。"
        }

    def gen_neg_17_world_org_corrupted_bad_string(self) -> None:
        fid = "neg_17_world_org_corrupted_bad_string"
        d = self._copy_base("pos_03_bal_org_r0", fid)
        wpath = os.path.join(d, "world.json")
        with open(wpath, "r", encoding="utf-8") as f:
            w = json.load(f)
        w["org_ext"] = "bad"  # 损坏的字符串
        with open(wpath, "w", encoding="utf-8") as f:
            json.dump(w, f, ensure_ascii=False, indent=2)
        meta = collect_save_meta(d)

        self.manifest_entries[fid] = {
            "id": fid,
            "kind": "negative_derived",
            "name": "world.org_ext 为非法字符串 'bad'",
            "derivedFrom": "pos_03_bal_org_r0",
            "mutation": "设置 world.org_ext='bad'",
            "worldMeta": meta,
            "expectedClassification": {
                "ruleMode": "bal",
                "orgMode": "corrupted",
                "abmMode": "none",
                "declaredRef": None,
                "evidenceStatus": "untracked_legacy",
                "structuralCompatibility": "corrupted",
                "artifactResolvability": "unmapped_ref",
                "verdict": "BLOCKED",
                "actionsRequired": [],
                "warnings": ["ORG_EXT_CORRUPTED:INVALID_TYPE"],
            },
            "description": "org_ext 非对象类型，校验不通过，判为 corrupted。"
        }

    def gen_neg_18_world_abm_corrupted_scalar_1(self) -> None:
        fid = "neg_18_world_abm_corrupted_scalar_1"
        d = self._copy_base("pos_04_abm_v2_small_r0", fid)
        wpath = os.path.join(d, "world.json")
        with open(wpath, "r", encoding="utf-8") as f:
            w = json.load(f)
        w["abm"] = 1  # 历史错误标量写法
        with open(wpath, "w", encoding="utf-8") as f:
            json.dump(w, f, ensure_ascii=False, indent=2)
        meta = collect_save_meta(d)

        self.manifest_entries[fid] = {
            "id": fid,
            "kind": "negative_derived",
            "name": "world.abm 标量错误格式（world.abm === 1）",
            "derivedFrom": "pos_04_abm_v2_small_r0",
            "mutation": "设置 world.abm=1",
            "worldMeta": meta,
            "expectedClassification": {
                "ruleMode": "bal",
                "orgMode": "none",
                "abmMode": "corrupted",
                "declaredRef": None,
                "evidenceStatus": "untracked_legacy",
                "structuralCompatibility": "corrupted",
                "artifactResolvability": "unmapped_ref",
                "verdict": "BLOCKED",
                "actionsRequired": [],
                "warnings": ["CORRUPTED_ABM_STRUCTURE:SCALAR_1"],
            },
            "description": "真实结构必须为字典对象，数值 1 属于历史误判格式，判为 corrupted。"
        }

    # ── 3. 未验证合成历史样本（v1 历史） ──────────────────────────────

    def gen_unv_01_abm_v1_synthetic(self) -> None:
        fid = "unv_01_abm_v1_synthetic"
        d = self._copy_base("pos_04_abm_v2_small_r0", fid)
        wpath = os.path.join(d, "world.json")
        npz_path = os.path.join(d, "abm_state.npz")

        with open(wpath, "r", encoding="utf-8") as f:
            w = json.load(f)
        w["abm"]["v"] = 1
        with open(wpath, "w", encoding="utf-8") as f:
            json.dump(w, f, ensure_ascii=False, indent=2)

        # 仅保留 v1 规范列，剔除全部 v2 新增列
        with np.load(npz_path) as z:
            data = {}
            for k in z.files:
                if k in SOCSIM_V2_EXTRA_C or k in SOCSIM_V2_EXTRA_G:
                    continue
                data[k] = z[k]
        np.savez_compressed(npz_path, **data)
        meta = collect_save_meta(d)

        self.manifest_entries[fid] = {
            "id": fid,
            "kind": "unverified_synthetic",
            "name": "ABM v1 合成历史样本（未验证）",
            "derivedFrom": "pos_04_abm_v2_small_r0",
            "provenance": "UNVERIFIED_SYNTHETIC",
            "mutation": "按 socsim.py v1 规范合成（v:1，剔除 v2 新增列）",
            "worldMeta": meta,
            "expectedClassification": {
                "ruleMode": "bal",
                "orgMode": "none",
                "abmMode": "active_v1_legacy",
                "declaredRef": None,
                "evidenceStatus": "untracked_legacy",
                "structuralCompatibility": "needs_migration",
                "artifactResolvability": "unmapped_ref",
                "verdict": "UPGRADE_REQUIRED",
                "actionsRequired": [
                    {
                        "code": "MIGRATE_ABM_V1_TO_V2",
                        "summary": "通过 init_p2 补齐市场粮银与状态列至 v2 格式",
                        "risk": "medium",
                        "reversible": True
                    }
                ],
                "warnings": ["ABM_V1_LEGACY_MIGRATION_REQUIRED"],
            },
            "description": "【明确未验证】此样本按 socsim.py 保留的 v1 规范合成（v:1，剔除 v2 新增列）。当前仓库未包含经密码学签名的真实历史生产样本，仅供迁移预演分析器分支逻辑验证。"
        }

    # ── 主流程 ────────────────────────────────────────────────────────

    def generate_all(self) -> dict:
        # 正例
        self.gen_pos_01_legacy_r0()
        self.gen_pos_02_bal_r0()
        self.gen_pos_03_bal_org_r0()
        self.gen_pos_04_abm_v2_small_r0()
        self.gen_pos_05_abm_v2_small_r1()
        self.gen_pos_06_abm_v2_default_r0()
        self.gen_pos_07_full_composite_r1()

        # 负例
        self.gen_neg_01_abm_file_missing()
        self.gen_neg_02_abm_orphan_file()
        self.gen_neg_03_abm_turn_mismatched()
        self.gen_neg_04_abm_schema_missing_column()
        self.gen_neg_05_abm_schema_shape_mismatch()
        self.gen_neg_06_abm_schema_dtype_mismatch()
        self.gen_neg_07_abm_future_version()
        self.gen_neg_08_abm_corrupted_zip()
        self.gen_neg_09_abm_corrupted_npy_magic()
        self.gen_neg_10_abm_object_dtype()
        self.gen_neg_11_abm_duplicate_zip_entries()
        self.gen_neg_12_abm_resource_entry_count()
        self.gen_neg_13_abm_resource_header_len()
        self.gen_neg_14_abm_resource_uncompressed_bytes()
        self.gen_neg_15_world_bal_invalid()
        self.gen_neg_16_world_org_corrupted_empty_dict()
        self.gen_neg_17_world_org_corrupted_bad_string()
        self.gen_neg_18_world_abm_corrupted_scalar_1()

        # 未验证历史合成档
        self.gen_unv_01_abm_v1_synthetic()

        manifest = {
            "version": "1.0.0",
            "generator": "tools/golden/t03-fixtures/generate.py",
            "generatedAt": "2026-10-29T16:00:00Z",
            "engineFingerprint": get_engine_fingerprint(),
            "runtimeEnvironment": {
                "python": platform.python_version(),
                "numpy": np.__version__,
                "os": sys.platform,
            },
            "resourceLimits": {
                "maxCompressedBytes": 16 * 1024 * 1024,
                "maxUncompressedBytes": 64 * 1024 * 1024,
                "maxMemberUncompressedBytes": 16 * 1024 * 1024,
                "maxEntryCount": 64,
                "maxNpyHeaderBytes": 4096,
                "maxElementCount": 1000000,
            },
            "socsimConstants": {
                "provinces": ["北直隶", "浙江", "宣大"],
                "expectedCounties": 38,
                "hColsCount": 22,
                "cColsV2Count": 7,
                "gKeysV2Count": 13,
                "totalV2Arrays": 42,
            },
            "fixtures": self.manifest_entries,
        }
        return manifest


def main():
    parser = argparse.ArgumentParser(description="T03 验收底本生成器")
    parser.add_argument("--out-dir", default="/tmp/t03-fixtures", help="生成样本输出目录（默认 /tmp/t03-fixtures）")
    parser.add_argument("--emit-manifest", default=None, help="同步写入清单 JSON 路径")
    parser.add_argument("--quiet", action="store_true", help="静默模式")
    args = parser.parse_args()

    gen = FixtureGenerator(args.out_dir)
    manifest = gen.generate_all()

    if args.emit_manifest:
        os.makedirs(os.path.dirname(os.path.abspath(args.emit_manifest)), exist_ok=True)
        with open(args.emit_manifest, "w", encoding="utf-8") as f:
            json.dump(manifest, f, ensure_ascii=False, indent=2)
        if not args.quiet:
            print(f"清单已写入：{args.emit_manifest}")

    if not args.quiet:
        print(f"成功生成 {len(manifest['fixtures'])} 份底本至：{args.out_dir}/fixtures")
        pos_cnt = sum(1 for f in manifest["fixtures"].values() if f["kind"] == "positive")
        neg_cnt = sum(1 for f in manifest["fixtures"].values() if f["kind"] == "negative_derived")
        unv_cnt = sum(1 for f in manifest["fixtures"].values() if f["kind"] == "unverified_synthetic")
        print(f"统计：正例 {pos_cnt} 份，派生负例 {neg_cnt} 份，未验证历史合成档 {unv_cnt} 份。")


if __name__ == "__main__":
    main()
