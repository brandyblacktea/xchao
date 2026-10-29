# T03 世界与规则版本契约与只读分析器（切片一使用说明）

本文档对应《T03_世界与规则版本清单及迁移预演设计_2026-10-29.md》第一实施切片交付内容。

## 1. 模块职责与定位

第一实施切片为**纯只读分析器与数据契约定义**，不介入任何生产写路径，不开放升级或恢复 API，不签发可执行升级令牌（`executionAllowed` 恒为 `false`）。

- `src/lib/versioning/schema.ts`：定义四维模式矩阵枚举、NPZ 资源预算硬限、`SaveProfile` 与只读预演报告 `PreflightReport` 类型。
- `src/lib/versioning/npz-reader.ts`：纯只读、有界资源的 ZIP/NPY Header 及标量读取器（零依赖、无 `eval`、无 `pickle`、不调用 Python）。
- `src/lib/versioning/inspector.ts`：只读分析器入口函数 `inspectSave()`，接收输入文件字典与元数据，返回正交状态诊断与兼容性报告。

## 2. 核心规程与诊断矩阵

### 2.1 四维正交诊断
分析器将存档特征拆分为四个相互正交的维度，不将来源凭证与数据结构混淆：
1. **规则模式 (`ruleMode`)**：`bal`（`world.bal === 1`）/ `legacy`（`world.bal === 0` 或缺省）/ `invalid`（非法非数值或非 0/1）。
2. **组织架构 (`orgMode`)**：`none`（未开启）/ `valid`（通过 `readOrgExt` 校验）/ `corrupted`（损坏，严禁静默退回旧名册）。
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

### 2.2 有界资源预算与安全
- **单条目压缩比不限制**：常量全零数组正常压缩比可超 500x，因此不设单条目压缩比上限，避免误杀正常存档。
- **总体硬限**：
  - 压缩包总字节数：`<= 16 MiB`；
  - 条目总数：`<= 64` 条；
  - 累计解压字节数：`<= 64 MiB`；
  - 单条目解压字节数：`<= 16 MiB`；
  - NPY Header 长度：`<= 4096` 字节；
  - 单数组元素个数：`<= 1,000,000`。
- **零代码执行**：仅读取 Header 与基础标量，拒绝 `|O`（Object / pickle）数据类型。

## 3. 调用示例

```typescript
import { inspectSave, type InspectorInput } from "@/lib/versioning/inspector";

// 构造只读输入（内存 Buffer 或自库中读取的字典，输入字节完全不会被修改）
const input: InspectorInput = {
  saveId: "3fa85f64-5717-4562-b3fc-2c963f66afa6",
  declaredRef: "v1.2-s0-a2f4c0c",
  files: {
    "world.json": Buffer.from(JSON.stringify(worldObject)),
    "abm_state.npz": npzBuffer, // 可选
  },
};

const report = inspectSave(input);

console.log("诊断结论:", report.verdict); // "COMPATIBLE" | "UPGRADE_REQUIRED" | "BLOCKED"
console.log("详细特征:", report.profile);
console.log("待执行计划:", report.actionsRequired);
```
