# T03 · 真实冻结引擎测试底本与验收基线说明

> **定位**：本目录为 T03 世界与规则版本契约（切片一）提供来自原有冻结 Python 引擎（`sim.py`、`socsim.py`）的真实底本，作为只读分析器的独立验收基准。
> **目标**：彻底避免测试仅依赖手造数据而再次写错 ABM 结构（如将字典误写为标量 `world.abm === 1`，或将标量数组条目 `g_turn.npy` 误写为顶层标量键 `npz.turn`）。

---

## 1. 交付文件与职责划分

| 文件 | 职责与交付形式 |
| :--- | :--- |
| [`generate.py`](./generate.py) | **一键生成脚本**：原生调用仓库内冻结引擎生成隔离测试档，按规范精准派生负例。**仅写指定临时输出目录，不向 Git 提交大体积生成二进制**。 |
| [`verify.py`](./verify.py) | **独立核验脚本**：在独立临时沙盒中一键生成全部底本，并严格对照清单逐一复验文件存在性、大小、sha256 指纹（含坏 ZIP 容器字节）、NPZ 数组键/形状/dtype、数组整体数值载荷哈希（`arrayPayloadDigest`）及 18 份负例专属缺陷特征。 |
| [`manifest.json`](./manifest.json) | **元数据清单**：固化记录 26 份样本的来源命令、运行时环境、冻结引擎指纹、世界回合、文件指纹、数值载荷哈希、全部 42 个 NPZ 数组规格及 T03 四维预期分类。 |
| [`README.md`](./README.md) | **本说明文档**：定义底本清单、目录约定、真实数组规范、派生负例规则、双层核验机制及 v1 历史边界。 |

---

## 2. 目录结构约定

调用 `python3 tools/golden/t03-fixtures/generate.py --out-dir <TARGET_DIR>` 后，目标目录下结构如下：

```
<TARGET_DIR>/
└── fixtures/
    ├── pos_01_legacy_r0/               # 经典模式初始档 (回合 0)
    │   ├── world.json
    │   └── log.md
    ├── pos_02_bal_r0/                  # 平衡模式初始档 (回合 0)
    │   ├── world.json
    │   └── log.md
    ├── pos_03_bal_org_r0/              # 平衡模式 + 完好组织架构 (回合 0)
    │   ├── world.json
    │   └── log.md
    ├── pos_04_abm_v2_small_r0/         # ABM v2 小规模代表户初始档 (300户, 回合 0)
    │   ├── world.json
    │   ├── abm_state.npz
    │   └── log.md
    ├── pos_05_abm_v2_small_r1/         # ABM v2 小规模推进 1 回合档 (300户, 回合 1)
    │   ├── world.json
    │   ├── abm_state.npz
    │   └── log.md
    ├── pos_06_abm_v2_default_r0/       # ABM v2 默认全规模初始档 (30000户, 回合 0)
    │   ├── world.json
    │   ├── abm_state.npz
    │   └── log.md
    ├── pos_07_full_composite_r1/       # 四维全开复合状态档 (回合 1)
    │   ├── world.json
    │   ├── abm_state.npz
    │   └── log.md
    ├── neg_01_abm_file_missing/        # 负例：开启 ABM 但缺失 npz
    ├── neg_02_abm_orphan_file/         # 负例：未开启 ABM 但残留孤儿 npz
    ├── neg_03_abm_turn_mismatched/     # 负例：world.turn 与 g_turn.npy 回合不一致
    ├── neg_04_abm_schema_missing_column/ # 负例：npz 缺失必需列 c_mstock
    ├── neg_05_abm_schema_shape_mismatch/ # 负例：户级数组形状与 world.abm.n 不符
    ├── neg_06_abm_schema_dtype_mismatch/ # 负例：h_prov dtype 篡改为 float32
    ├── neg_07_abm_future_version/      # 负例：未来版本 v=3
    ├── neg_08_abm_corrupted_zip/       # 负例：npz 压缩包截断损坏
    ├── neg_09_abm_corrupted_npy_magic/ # 负例：g_turn.npy 魔数损坏
    ├── neg_10_abm_object_dtype/        # 负例：禁止的 |O object/pickle dtype
    ├── neg_11_abm_duplicate_zip_entries/ # 负例：Central Directory 存在重复条目
    ├── neg_12_abm_resource_entry_count/  # 负例：条目数超限 (65 > 64)
    ├── neg_13_abm_resource_header_len/ # 负例：Header 长度超限 (4150 > 4096)
    ├── neg_14_abm_resource_uncompressed_bytes/ # 负例：累计展开字节超限 (~69.9MiB > 64MiB)
    ├── neg_15_world_bal_invalid/       # 负例：world.bal=2 非法规则标量
    ├── neg_16_world_org_corrupted_empty_dict/ # 负例：org_ext 为空对象 {}
    ├── neg_17_world_org_corrupted_bad_string/ # 负例：org_ext 为非法字符串
    ├── neg_18_world_abm_corrupted_scalar_1/   # 负例：world.abm=1 错误标量
    └── unv_01_abm_v1_synthetic/        # 未验证历史：合成 v1 历史样本 (明确未验证)
```

---

## 3. 26 份底本清单与预期分类矩阵

根据 T03 设计规范（切片一），底本未传入 `declaredRef` 时，制品解析状态统一为 `unmapped_ref`（切片一尚未建立制品注册表）：

| 编号 (ID) | 类别 | 回合 | 规则模式 (`ruleMode`) | 组织状态 (`orgMode`) | 社会模拟 (`abmMode`) | 结构兼容性 | 来源凭据 | 制品解析性 | 预期裁定 (`verdict`) | 说明与突变依据 |
| :--- | :--- | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :--- |
| `pos_01_legacy_r0` | 正例 | 0 | `legacy` | `none` | `none` | `compatible` | `untracked_legacy` | `unmapped_ref` | `COMPATIBLE` | `sim.py init --legacy` 经典规则开局档 |
| `pos_02_bal_r0` | 正例 | 0 | `bal` | `none` | `none` | `compatible` | `untracked_legacy` | `unmapped_ref` | `COMPATIBLE` | `sim.py init` 平衡规则开局档 |
| `pos_03_bal_org_r0` | 正例 | 0 | `bal` | `valid` | `none` | `compatible` | `untracked_legacy` | `unmapped_ref` | `COMPATIBLE` | Python 原生合成符合 `orgSchema` 完好组织架构 |
| `pos_04_abm_v2_small_r0` | 正例 | 0 | `bal` | `none` | `active_v2` | `compatible` | `untracked_legacy` | `unmapped_ref` | `COMPATIBLE` | `sim.py abm on --n 300` 小规模代表户初始档 |
| `pos_05_abm_v2_small_r1` | 正例 | 1 | `bal` | `none` | `active_v2` | `compatible` | `untracked_legacy` | `unmapped_ref` | `COMPATIBLE` | `sim.py act` 推进 1 回合，带运行期 `lpop` 字段 |
| `pos_06_abm_v2_default_r0`| 正例 | 0 | `bal` | `none` | `active_v2` | `compatible` | `untracked_legacy` | `unmapped_ref` | `COMPATIBLE` | 默认 30,000 户全规模初始档（约 712KB npz） |
| `pos_07_full_composite_r1`| 正例 | 1 | `bal` | `valid` | `active_v2` | `compatible` | `untracked_legacy` | `unmapped_ref` | `COMPATIBLE` | 四维全开复合状态档（bal + Python org + abm 推进） |
| `neg_01_abm_file_missing` | 负例 | 0 | `bal` | `none` | `file_missing` | `corrupted` | `untracked_legacy` | `unmapped_ref` | `BLOCKED` | 派生自 pos_04：删除 `abm_state.npz` |
| `neg_02_abm_orphan_file` | 负例 | 0 | `bal` | `none` | `orphan_file` | `needs_migration` | `untracked_legacy` | `unmapped_ref` | `BLOCKED` | 派生自 pos_04：移除 `world.abm`，残留孤儿 npz（不混同为普通损坏，首片阻断） |
| `neg_03_abm_turn_mismatched`| 负例 | 2 | `bal` | `none` | `turn_mismatched` | `corrupted` | `untracked_legacy` | `unmapped_ref` | `BLOCKED` | 派生自 pos_04：修改 `world.turn=2`，npz 中 `g_turn=0` |
| `neg_04_abm_schema_missing_column`| 负例 | 0 | `bal` | `none` | `schema_mismatch` | `corrupted` | `untracked_legacy` | `unmapped_ref` | `BLOCKED` | 派生自 pos_04：从 npz 剔除必需列 `c_mstock` |
| `neg_05_abm_schema_shape_mismatch`| 负例 | 0 | `bal` | `none` | `schema_mismatch` | `corrupted` | `untracked_legacy` | `unmapped_ref` | `BLOCKED` | 派生自 pos_04：`h_kou` 长度 150 !== `n=300` |
| `neg_06_abm_schema_dtype_mismatch`| 负例 | 0 | `bal` | `none` | `schema_mismatch` | `corrupted` | `untracked_legacy` | `unmapped_ref` | `BLOCKED` | 派生自 pos_04：`h_prov` 类型为 `<f4` 而非 `\|i1` |
| `neg_07_abm_future_version`| 负例 | 0 | `bal` | `none` | `unsupported_version` | `unsupported_future` | `untracked_legacy` | `unmapped_ref` | `BLOCKED` | 派生自 pos_04：`world.abm.v=3` 且 `g_version=3` |
| `neg_08_abm_corrupted_zip` | 负例 | 0 | `bal` | `none` | `corrupted` | `corrupted` | `untracked_legacy` | `unmapped_ref` | `BLOCKED` | 派生自 pos_04：破坏 npz 压缩包为截断字节（全运行时严格核验容器指纹） |
| `neg_09_abm_corrupted_npy_magic`| 负例 | 0 | `bal` | `none` | `corrupted` | `corrupted` | `untracked_legacy` | `unmapped_ref` | `BLOCKED` | 派生自 pos_04：`g_turn.npy` 魔数替换为零字节 |
| `neg_10_abm_object_dtype` | 负例 | 0 | `bal` | `none` | `corrupted` | `corrupted` | `untracked_legacy` | `unmapped_ref` | `BLOCKED` | 派生自 pos_04：注入 `descr: "\|O"` 禁止条目 |
| `neg_11_abm_duplicate_zip_entries`| 负例 | 0 | `bal` | `none` | `corrupted` | `corrupted` | `untracked_legacy` | `unmapped_ref` | `BLOCKED` | 派生自 pos_04：zip 目录写入重复名称条目 |
| `neg_12_abm_resource_entry_count`| 负例 | 0 | `bal` | `none` | `resource_exceeded` | `corrupted` | `untracked_legacy` | `unmapped_ref` | `BLOCKED` | 派生自 pos_04：条目数超限（65 项 > 上限 64） |
| `neg_13_abm_resource_header_len`| 负例 | 0 | `bal` | `none` | `resource_exceeded` | `corrupted` | `untracked_legacy` | `unmapped_ref` | `BLOCKED` | 派生自 pos_04：NPY Header 长度超限（4150 > 4096，按偏移 8 强制断言） |
| `neg_14_abm_resource_uncompressed_bytes`| 负例 | 0 | `bal` | `none` | `resource_exceeded` | `corrupted` | `untracked_legacy` | `unmapped_ref` | `BLOCKED` | 派生自 pos_04：解压总字节数超限 (~69.9MiB > 64MiB) |
| `neg_15_world_bal_invalid`| 负例 | 0 | `invalid` | `none` | `none` | `corrupted` | `untracked_legacy` | `unmapped_ref` | `BLOCKED` | 派生自 pos_02：设置 `world.bal = 2` |
| `neg_16_world_org_corrupted_empty_dict`| 负例 | 0 | `bal` | `corrupted` | `none` | `corrupted` | `untracked_legacy` | `unmapped_ref` | `BLOCKED` | 派生自 pos_03：设置 `world.org_ext = {}` |
| `neg_17_world_org_corrupted_bad_string`| 负例 | 0 | `bal` | `corrupted` | `none` | `corrupted` | `untracked_legacy` | `unmapped_ref` | `BLOCKED` | 派生自 pos_03：设置 `world.org_ext = "bad"` |
| `neg_18_world_abm_corrupted_scalar_1`| 负例 | 0 | `bal` | `none` | `corrupted` | `corrupted` | `untracked_legacy` | `unmapped_ref` | `BLOCKED` | 派生自 pos_04：设置 `world.abm = 1` 历史错误格式 |
| `unv_01_abm_v1_synthetic` | 合成历史 | 0 | `bal` | `none` | `unsupported_version` | `unsupported_future` | `untracked_legacy` | `unmapped_ref` | `BLOCKED` | 按 `socsim.py` v1 规范合成（**明确未验证**，缺真实历史样本判为 `unsupported_version` 与 `BLOCKED`） |

---

## 4. 真实 ABM / NPZ 数组规范清单

`abm_state.npz` 为标准的 ZIP 压缩包，内部包含 `.npy` 二进制条目。标准 v2 格式包含恰好 **42 个** `.npy` 数组：

### 4.1 户级数组 (`h_<col>.npy`，共 22 项，形状均为 `(N,)` 且 `N === world.abm.n`)
- `|i1` (int8)：`h_prov`, `h_kind`, `h_kou`, `h_ding`, `h_jia`, `h_status`
- `<i2` (int16)：`h_county`, `h_home`, `h_li`
- `<i4` (int32)：`h_creditor`, `h_landlord`
- `<f4` (float32)：`h_anger`, `h_arrear`, `h_debt`, `h_exempt`, `h_grain`, `h_hung`, `h_land_real`, `h_land_reg`, `h_silver`, `h_till`, `h_wt`

### 4.2 县级数组 (`c_<col>.npy`，共 7 项，形状均为 `(38,)`，对应北直隶15、浙江15、宣大8)
- v1/v2 共有项：`c_cprov` (`|i1`), `c_yield` (`<f4`), `c_price` (`<f4`), `c_disaster` (`<f4`)
- v2 必需新增项（`<f8` float64）：`c_mstock`, `c_inbound`, `c_msilver`

### 4.3 全局与省级数组 (`g_<key>.npy`，共 13 项)
- v1/v2 共有项：`g_due_hist` (`<f8, (3, 36)`), `g_paid_hist` (`<f8, (3, 36)`), `g_min_prev` (`<f8, (3,)`), `g_base_coef` (`<f8, (3,)`), `g_c0` (`<f8, (3,)`), `g_tax_rate` (`<f8, (3,)`), `g_turn` (**`0D 标量 <i8`**)
- v2 必需新增项：
  - `g_version`：**`0D 标量 <i8`**，值为 `2`
  - `g_tun_stock`：**`0D 标量 <f8`**
  - `g_stats`：`<f8, (3, 6)`
  - `g_pop_prev` / `g_reg0` / `g_out_acc`：`<f8, (3,)`

---

## 5. 资源边界与防 zip 炸弹设计

对照设计文档第 2.2 节规范，资源上限指标如下：

1. **压缩总字节**：`compressedBytes <= 16 MiB` (16,777,216 字节)；
2. **ZIP 条目总数**：`entryCount <= 64`（标准 v2 为 42 项）；
3. **累计展开总字节**：`sum(uncompressedBytes) <= 64 MiB` (67,108,864 字节)；
4. **单条目最大展开字节**：`maxMemberUncompressedBytes <= 16 MiB`；
5. **单条目 Header 最大长度**：`headerLen <= 4096` 字节；
6. **单个数组元素个数**：`prod(shape) <= 1,000,000`。

> [!IMPORTANT]
> **为什么不能对单条目限制 10x 压缩比**：
> 初始开局的全零常量数组（如 `h_debt.npy`、`c_inbound.npy`）其单条目压缩比高达 **561.35x**。若按单条目限 10x 会直接误杀 100% 的正常开局档。因此规范严格限定为**解压后累计总字节不超过 64 MiB**，既有效防御 zip 炸弹，又完全兼容正常业务数据。

---

## 6. 跨运行时基线、双层核验与缺陷绝对断言机制

### 6.1 运行时基线差异逐字节定位结论
在 Python 3.12（如 Linux CI）与基线环境（macOS Darwin, Python 3.9.6, numpy 2.0.2）交叉复验中，出现 14/26 容器字节完全匹配、12/26 容器哈希不同的现象。经逐字节对比定位，其确切成因为：
- `socsim.py:185` 冻结引擎与部分负例调用 `np.savez_compressed(f, **arrs)` 进行 NPZ 打包，numpy 内部以 `zipfile.ZipFile.open(..., "w", force_zip64=True)` 写入每个 `.npy` 条目；
- 在 Python 3.9 的 `zipfile` 实现中，当单条目大小 < 4 GiB 时，`force_zip64=True` 仍写入 `create_version=20, extract_version=20`；而在 Python 3.11+（含 Python 3.12）中，`force_zip64=True` 无条件写入 `create_version=45, extract_version=45` 及本地文件头 ZIP64 扩展信息（在 `pos_04` 中 42 个条目 × 11 字节 = 462 字节差异）；
- **核心事实**：
  1. 解压后的 42 个 `.npy` 条目的完整二进制字节（含 NPY Header）、CRC32 校验和、Deflate 压缩后字节长度（`compress_size`）在两个运行时下 **100% 逐字节一致**；
  2. 不经 `np.savez_compressed(force_zip64=True)`、而由 `write_deterministic_zip_entry` 直接写入 `ZipInfo` 的 6 份派生负例（`neg_09`～`neg_14`）以及固定坏包 `neg_08`，在 Python 3.9 与 Python 3.12 下整包 SHA-256 **100% 相同**。

### 6.2 双层核验架构与全运行时坏 ZIP 严格校验
为了严谨区分**业务数据一致性**与**打包容器头差异**，本交付在 `manifest.json` 与 `verify.py` 中建立双层核验机制：
1. **容器归档字节层（Container Byte SHA-256）**：
   - 记录基线环境（macOS Darwin, Python 3.9.6, numpy 2.0.2）下生成的 `abm_state.npz` 文件 SHA-256；
   - **全运行时覆盖损坏包（B4 修复）**：无法解析的损坏 ZIP（`npzMeta.corrupted`，如 `neg_08`）由固定字节构造，与运行时无关，且无法通过内部数组载荷建立一致性证明。因此**无论在基准还是非基准运行环境下，均强制逐字节核对文件大小与 SHA-256 指纹**，任何坏字节替换在两种模式下均直接判定 `container: FAIL` 并报错拒绝，绝不被 `--allow-container-drift` 放行；
   - 此外，凡 `container_status == "DRIFT"` 但 `payload_status not in ("MATCH", "VERIFIED")` 的归档，一律降级为 `FAIL` 并阻断；
   - 在基准环境下执行 100% 逐位强校验；在异构环境下如实报告 `UNVERIFIED_RUNTIME`，不隐瞒、不掩盖、不重写清单。
2. **数组数值载荷层（Payload Digest）**：
   - 提取全部数组按键名升序排列，计算 `hashlib.sha256(f"{k}:{list(arr.shape)}:{arr.dtype.str}:{data_hash}".encode())`；
   - 记录各数组的 `dataSha256` 以及整个 NPZ 的 `arrayPayloadDigest`；
   - 保证无论在任何操作系统、Python 或 numpy 版本下，数值载荷均具备绝对确定性。

### 6.3 负例缺陷特征绝对断言与守门自检（B3 修复）
针对派生负例，`verify.py` 为全部 18 项负例均建立了独立于清单结构的特定缺陷强制断言，并内置 `run_canary_self_tests` 守门自检：
- **`neg_13_abm_resource_header_len`**：通过 `read_npy_header_len` 先读取 8 字节前缀（`\x93NUMPY` + 主次版本），再严格从**偏移 8** 起按版本读取头长度字段（NPY 1.0 为 2 字节 `<H`，NPY 2.0/3.0 为 4 字节 `<I`），对未支持主版本或截断长度字段直接抛出 `ValueError`，强制断言存在 `hdr_len > 4096`；无论将超长头替换为 NPY 1.0 普通头（118B）还是 NPY 2.0 普通头（116B），核验均立即报错拦截；
- **`neg_08_abm_corrupted_zip`**：强制调用 ZIP 测试接口确认必须抛出损坏异常，并在基准与非基准模式下均严格校验其容器字节指纹；
- **其它负例**：对必需列缺失、形状撕裂、类型篡改、未来版本、坏魔数、禁止 object、重复条目及资源超限等均执行精确正向检测。

### 6.4 入口前置断言
`verify.py` 启动时强制执行两项入口前置检查：
1. **`engineFingerprint`**：计算并核对 `sim.py`、`socsim.py` 等十个冻结引擎文件 SHA-256，任何一处变动即刻报错退出，确保底本绝非被篡改引擎生成；
2. **`runtimeEnvironment`**：核验当前 OS、Python 与 numpy 版本，显式标明当前核验模式（基准强校验模式 vs 异构双层对照模式）。

---

## 7. v1 历史样本合规声明（执行要求 4 与 B2 收口）

在交付的底本中，包含 `unv_01_abm_v1_synthetic` 样本：
- **事实记录**：未取得经验证的真实历史 v1 存档样本；
- **构造依据**：按照 `socsim.py` 代码中保留的 v1 分支字段结构合成（`v: 1`，剔除 v2 的 3 项县级与 6 项全局新增数组）；
- **明确边界与分类（按审定设计 2.2 与 4.1）**：本底本在清单中明确标注为 `provenance: "UNVERIFIED_SYNTHETIC"`，**绝不声称、不伪造、不追认为真实历史存档，亦不能据此认证历史兼容**。依设计 2.2，缺少足够真实历史样本支持 v1 结构校验时，预期分类为 `abmMode: "unsupported_version"`, `structuralCompatibility: "unsupported_future"`；依设计 4.1，第一切片对需改写世界的转换一律返回 `verdict: "BLOCKED"`, `actionsRequired: []`。

---

## 8. 一键运行与验收指令

### 8.1 生成底本至临时目录
```bash
python3 tools/golden/t03-fixtures/generate.py --out-dir /tmp/t03-fixtures --emit-manifest tools/golden/t03-fixtures/manifest.json
```

### 8.2 运行独立复验脚本
```bash
# 在基准环境下运行完整自验（或指定沙盒目录）：
python3 tools/golden/t03-fixtures/verify.py

# 在非基准环境（如 Linux CI）下放行数值一致的容器哈希漂移：
python3 tools/golden/t03-fixtures/verify.py --allow-container-drift
```

### 8.3 供任务一只读分析器引用的方式
在任务一（切片一）的测试或预演逻辑中，可通过环境变量或调用参数直接指向生成的测试目录：
```ts
const FIXTURE_DIR = process.env.T03_FIXTURE_DIR || "/tmp/t03-fixtures/fixtures";
```
所有 26 个用例的预期特征与裁定结论均在 [`manifest.json`](./manifest.json) 中完整自包含，可作为跨语言分析器的统一黄金标准。
