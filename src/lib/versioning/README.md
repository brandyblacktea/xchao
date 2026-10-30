# T03 世界与规则版本契约与只读分析器（切片一使用说明）

本文档对应《T03_世界与规则版本清单及迁移预演设计_2026-10-29.md》第一实施切片交付内容，并包含基于审阅意见（A1–A7）的完整安全与准确性增强说明。

## 1. 模块职责与定位

第一实施切片为**纯只读分析器与数据契约定义**，不介入任何生产写路径，不开放升级或恢复 API，不签发可执行升级令牌（`executionAllowed` 恒为 `false`）。任何需要修改世界或依赖第二切片迁移器的转换路径（如旧版本升级、孤立 NPZ 清理等），在切片一均明确判定为 `verdict: "BLOCKED"`。

- `src/lib/versioning/schema.ts`：定义四维模式矩阵枚举、NPZ 资源预算硬限、42 个 Socsim 数组的严格形状与类型模式字典（`H_COLS_DTYPES`, `C_COLS_DTYPES`, `G_KEYS_SCHEMA`）、`SaveProfile`、`ProvenanceVerifierContext` 与只读预演报告 `PreflightReport` 类型。
- `src/lib/versioning/npz-reader.ts`：纯只读、有界资源的 ZIP/NPY Header 及标量读取器（零依赖、无 `eval`、无 `pickle`、不调用 Python、硬件加速 CRC32 校验、防重复条目、防路径穿越）。
- `src/lib/versioning/inspector.ts`：只读分析器入口函数 `inspectSave()`，接收输入文件字典与元数据，执行完备的引用完整性校验、42 数组模式匹配及目标能力计算，返回正交状态诊断与兼容性报告。

## 2. 核心规程与诊断矩阵

### 2.1 四维正交诊断
分析器将存档特征拆分为四个相互正交的维度，不将来源凭证与数据结构混淆：
1. **规则模式 (`ruleMode`)**：`bal`（`world.bal === 1`）/ `legacy`（`world.bal === 0` 或缺省）/ `invalid`（非法非数值或非 0/1）。
2. **组织架构 (`orgMode`)**：`none`（未开启）/ `valid`（通过 `readOrgExt` 校验及外键引用完整性检查）/ `corrupted`（损坏，严禁静默退回旧名册）。
3. **社会模拟 (`abmMode`)**：严格对照真实 `socsim.py` 对象结构与 `abm_state.npz` 二进制：
   - `none`：未开启且无残留文件；
   - `active_v2`：格式完好的 P2/P4 激活状态；
   - `active_v1_legacy`：格式完好的 P1 旧格式；
   - `file_missing`：开启但缺少 `.npz` 文件；
   - `orphan_file`：未开启但存在孤立 `.npz`；
   - `turn_mismatched`：`npz` 内 `g_turn` 与 `world.turn` 不一致；
   - `schema_mismatch`：缺少数组或形状/数据类型不匹配；
   - `unsupported_version`：版本高于支持上限；
   - `corrupted`：数据结构损坏或包含非法类型；
   - `resource_exceeded`：超出有界资源预算。
4. **来源凭据 (`evidenceStatus`)**：`verified_provenance`（经验证的绑定）/ `unverified_declared`（未经验证的标称）/ `untracked_legacy`（无记录历史）。

### 2.2 安全规程与完整性保证（A1–A7 及 C1–C5 增强）
1. **真实来源校验与同步布尔门禁 (A1 / C2)**：
   - 严禁单凭存在非空 `signature` 即认定为验证通过；
   - 存在 `system/version_binding.json` 时，调用方必须同时传入非空的 `saveId` 与 `userId` 并与绑定记录严格一致，且注入的 `provenanceVerifier` 必须**同步返回严格布尔值 `true`（`=== true`）**；
   - 若缺 `saveId`/`userId`、未提供验证器、返回 `false` 或返回非布尔值（如异步 `Promise` 对象），一律降级为 `unverified_declared`，杜绝真值判断导致的 fail-open。
2. **严格 ZIP/ZIP64/NPY 校验与防注入 (A2 / C1)**：
   - 支持按 PKWARE APPNOTE 4.5.3 解析 `0x0001` ZIP64 扩展字段（兼容 `numpy.savez` / `savez_compressed` 默认开启的 `force_zip64=True` 本地头 `0xFFFFFFFF` 尺寸标记），解析出真实 64 位尺寸后再与中央目录严格比对；扩展字段缺失或截断立即判为 `corrupted`；
   - 采用 CRC32 循环冗余校验，解压数据与头部 CRC 不符时立即拒绝；
   - 严禁 ZIP 内包含重复文件名条目；
   - NPY 字典解析器采用严格单字典语法分析，禁止重复键、禁止白名单以外的键（仅允许 `descr`, `fortran_order`, `shape`）、禁止右括号后有多余表达式，彻底封堵对象类型伪装（如重复键覆盖）；
   - 严禁路径穿越（禁止包含 `..`、绝对路径或反斜杠）。
3. **完整 42 维 Socsim 数组契约 (A3)**：
   - 22 个户级数组 `h_*`：必须为一维，长度严格等于 `world.abm.n`，数据类型逐一严格对齐 `H_COLS_DTYPES`；
   - 7 个县级数组 `c_*`：必须为一维长度 38，数据类型逐一严格对齐（如 `c_cprov: |i1`, `c_yield: <f4`, `c_mstock: <f8` 等）；
   - 13 个全局数组 `g_*`：包含 `due_hist` (3, 36)、`paid_hist` (3, 36)、`stats` (3, 6)、各类 (3,) 向量以及 `turn`、`version`、`tun_stock` 标量，严格匹配预期维度与类型。
4. **制品可解析性与目标兼容性正交分离 (A4 / C3 / C5)**：
   - `artifactResolvability` 严格仅描述存档自身声明的 `declaredRef` 在 `manifest` 中的解析状态，枚举值固定为：`resolvable_active`、`resolvable_readonly`、`missing_artifact`、`runtime_incompatible`、`unmapped_ref`；
   - 目标制品 `targetArtifactId` 的存在性、状态与能力检查（如是否支持 `bal`、`org_ext`、`abm v2`）仅写入 `verdict`（不满足时置为 `"BLOCKED"`）与 `unsupportedReasons`，绝不覆盖存档自身的 `artifactResolvability`。
5. **引用完整性与回合安全 (A5)**：
   - `world.turn` 必须为非负安全整数，缺失或非数值直接判定为 `corrupted` 与 `BLOCKED`，禁止静默退化为 0；
   - 空世界 `{}` 明确判定为 `corrupted`；
   - 深度验证 `org_ext` 内部跨表外键引用一致性（岗位 `unitId` 必须存在于 `units`、上级岗位 `parentPositionId` 必须存在于 `positions`、任免记录引用的角色与岗位必须存在、赋权记录引用的职权必须存在）。
6. **切片一执行闸门与未验证历史档边界 (A6 / C4)**：
   - `executionAllowed` 恒为 `false`，第一切片 `actionsRequired` 统一为空数组 `[]`（处置建议写入 `warnings`）；
   - 在未取得经验证的真实历史 v1 存档样本前，检测到 `v=1` 的社会模拟格式统一判为 `abmMode: "unsupported_version"`、`structuralCompatibility: "unsupported_future"`、`verdict: "BLOCKED"`；
   - 所有标明需要数据迁移的存档（如 `orphan_file` 对应的 `needs_migration`）在切片一均返回 `verdict: "BLOCKED"`。
7. **零写证明 (A7)**：
   - 遍历数据库全部业务表，以完整有序行与字节指纹计算运行前后快照，确保无任何数据库 DML 变更；
   - 确保 `inspectSave()` 在 `BEGIN READ ONLY` 事务下平稳执行。

## 3. 调用示例

```typescript
import { inspectSave, type InspectorInput } from "@/lib/versioning/inspector";

// 构造只读输入（内存 Buffer 或自库中读取的字典，输入字节完全不会被修改）
const input: InspectorInput = {
  saveId: "3fa85f64-5717-4562-b3fc-2c963f66afa6",
  userId: "user-123",
  declaredRef: "v1.2-s0-a2f4c0c",
  provenanceVerifier: (binding, ctx) => {
    // 接入同步签名与摘要核验逻辑，必须返回严格布尔值 boolean
    return verifyCryptoSignatureSync(binding, ctx.saveId, ctx.userId, ctx.worldBytes, ctx.npzBytes);
  },
  files: {
    "world.json": Buffer.from(JSON.stringify(worldObject)),
    "abm_state.npz": npzBuffer, // 可选
  },
};

const report = inspectSave(input);

console.log("诊断结论:", report.verdict); // "COMPATIBLE" | "UPGRADE_REQUIRED" | "BLOCKED"
console.log("详细特征:", report.profile);
console.log("执行是否允许:", report.executionAllowed); // false
```
