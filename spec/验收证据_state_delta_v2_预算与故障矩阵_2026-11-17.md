# 验收证据：state_delta_v2 预算与故障矩阵（草案）

状态：`UNVALIDATED_PROPOSAL / NOT_PASS`。本文件只整理已存在证据和后续验收矩阵，不表示 v2 已实现或验证。

## 来源与真实诊断

主理核对基准 master `1574338989bf2d6d7113edfbdd2a4e023b3c9b9a`；与事实代码基线 `d3a1bfb00e3cd90be03fcc03af00f846eb8c7c64` 的 `src/api/engine_manifest.json/vercel.json` 无代码差异。真实 manifest 源文件是 `api/engine/manifest.py`；`index.py` 的 `engine_manifest` 是导入别名。

| J5-P1 协议准备 PR #157 场景 | Req B | Resp B | 按候选 1.5 MiB 片长的数学推导（Req/Resp） |
|---|---:|---:|---:|
| S3a2 | 2,258,849 | 3,026,633 | 2/2 |
| S3b | 2,305,005 | 3,072,789 | 2/2 |
| S5 | 2,258,841 | 4,905,980 | 2/4 |
| S6d | 3,130,140 | 23,435 | 2/1 |
| S8 | 3,450,686 | 4,218,469 | 3/3 |

上述场景及其余协议预算样本均来自 J5-P1 协议准备 PR #157：原始 J5 分别 410,337 / 444,952 / 1,304,210 B，Base64 547,116 / 593,272 / 1,738,948 B；S5 中间 NPZ 968,886→1,291,848 B，turn183 NPZ 949,829→1,266,440 B；HWM 256 条合法样本 29,920→39,896 B。片数只是按候选 1.5 MiB 片长作数学推导，不代表旧 v1 已实现分片，也不是 v2 请求。缺少可靠 gzip 分项，故不补值。PR #160 提供的是 12 场、8640 旬完整运行（exit 1）及本卡下述真实保存目录来源；这是失败诊断，不是放行证据。

## 保存的 1800 旬目录静态量测

只读脚本读取原目录 `s{1,2,3}-1800-hs0/world`，未运行引擎、PG 或 HTTP。每档 `world.turn=1800`，共 1818 个文件；两个精确根相对路径 `.phase1_baseline_world.json`、`.pure_auto_owner.json` 只计 inventory、不进 payload；`.auto.lock` 保留。payload 1816 文件。测前后每文件路径、size、SHA-256 相同。完整 evidence JSON 在 `/tmp/xchao-v2-1800-measure/measurement.json`，SHA-256 `89ca304027fdce225cec3135f7f5ca2294e2ea36201d3ff45a634b640c4ae6b0`；脚本 `/tmp/measure_stage1_transport_v2.py` SHA-256 `16b94c1b75e0d61aadd0e0acbd0a91881ab66d907c7336e36e7efb0456939c71`。

每方向 43 片上限配合单片 1.5 MiB，是新提议的数学容量：输入及输出各最多 43 片，各自逻辑大小 ≤64 MiB，会话合计最多 86 片、逻辑大小 ≤128 MiB；每个现有 HTTP 请求/响应仍须各自实际未压缩 JSON body <3,000,000 B。

计量对象仅为 `{path: base64(fileBytes)}` 完整目录字典的紧凑 JSON 静态包装，非合法协议包、实际请求或响应；不含 HTTP 外层、argv、stdout/stderr、`txMeta`、绑定与 org 回传。

| 世界 | raw 文件字节 | Base64 文件内容字节 | 静态字典 JSON 字节 | gzip-6 字节 | 显式范围核对 |
|---|---:|---:|---:|---:|---|
| s1 | 37,760,399 | 50,349,688 | 50,407,528 | 9,488,645 | 3,000,000 < 50,407,528 ≤ 67,108,864 |
| s2 | 35,557,569 | 47,412,580 | 47,470,420 | 10,604,978 | 3,000,000 < 47,470,420 ≤ 67,108,864 |
| s3 | 24,823,257 | 33,100,180 | 33,158,020 | 8,874,421 | 3,000,000 < 33,158,020 ≤ 67,108,864 |

此比较只说明测得的静态字典数值低于 64 MiB 数值；它不证明 v2 对应逻辑配额定义、协议 schema、selector 覆盖、传输时限或 HTTP 请求/响应合规。完整 P1/v2 包与真实 `Resp/stdout/stderr/txMeta/org_return` 均为 `missing_evidence`。不能将 Base64 片段累计的 wire 大小与逻辑暂存字节额度混用，也不能将 gzip 结果当协议门槛。

### 原目录分项清单（raw bytes）

以下分类由已保存 `measurement.json` 逐文件 size/path 汇总，没有重跑长测或改动档案；`other` 包含 `world.json`、ticks、HWM、绑定文件及其他未归类文件。

| 世界 | NPZ | log.md | inbox | J2活动索引/当前 | J2 arch归档 | 全部备份 | 其他 | 合计 |
|---|---:|---:|---:|---:|---:|---:|---:|---:|
| s1 | 501,301 | 771,625 | 16,724,263 | 327,073 | 11,817,369 | 5,339,116 | 2,279,652 | 37,760,399 |
| s2 | 631,619 | 775,837 | 14,274,659 | 302,676 | 10,749,627 | 6,651,012 | 2,172,139 | 35,557,569 |
| s3 | 552,886 | 593,319 | 7,643,567 | 220,543 | 8,273,823 | 5,870,844 | 1,668,275 | 24,823,257 |

### 现行 selector 下的 files 字典静态计长

源码位置是 `src/engine-client/transport-delta.ts::selectEnginePathsForTransport`，排序委托 `src/engine-client/run.ts::latestBackupSort`。规则制品必须显式声明协议能力，未来 v2 才可由宿主按实际制品能力交集选路；客户端声明支持本身不够。`system/version_binding.json` 只供 TS 门禁读取、不发给引擎；只选择最新一份 JSON 备份及其同名 NPZ；排除 `portraits/`、`upgrades/`、`system/`、旧备份和 `events/arch-*`；其余引擎路径（含 world、log、当前 NPZ、inbox、当前 J2 文件、ticks、HWM、`.auto.lock`）按保守规则入选。Harness 两个根文件不是存档路径，不入 selector。

主理在已有依赖的 `/workspace/xchao-review160-gates` 实际运行真实 TypeScript 纯函数 `selectEnginePathsForTransport`；先核对 `transport-delta.ts`、`run.ts`、`undo-ledger.ts`、`event-archive.ts` 与本卡代码基线一致。函数只读取 measurement inventory 的路径清单；大小来自逐文件 size，未读文件正文、未调用引擎、PG 或 HTTP。三档均选中 27 个文件，最新备份配对为 turn 1799：

| 世界 | selector文件数 | 选中inbox raw B | 选中当前J2 raw B | 选中J2归档 | 选中log raw B | 选中NPZ raw B | 最新备份配对raw B | files字典紧凑JSON B |
|---|---:|---:|---:|---:|---:|---:|---:|---:|
| s1 | 27 | 16,724,263 | 327,073 | 0 | 771,625 | 501,301 | 532,440 | 28,182,556 |
| s2 | 27 | 14,274,659 | 302,676 | 0 | 775,837 | 631,619 | 662,838 | 25,093,776 |
| s3 | 27 | 7,643,567 | 220,543 | 0 | 593,319 | 552,886 | 582,448 | 15,015,464 |

这列只有 Base64 `files` JSON 字典，不含 `argv`、artifactId、外层请求JSON、gzip、manifest、stdout/`txMeta`、绑定或 org 回传，因此不是实际 Req/Resp。该 15–28 MB 字典本身已高于 3,000,000 B 数字门槛，指出现行 full-files 选集对这些目录存在明确预算缺口；它不等同于 v2 新协议已实现或响应准入结果。P1/v2 完整模式和真实 HTTP 输入/输出仍 `missing_evidence`。

原始目录量测命令（输出路径须是新的 `/tmp` 子路径；现有量测已留存，本轮未重跑）：

```bash
python3 -B /tmp/measure_stage1_transport_v2.py --repo /workspace/xchao-stage1-transport-v2 --suite /tmp/xchao160-final-suite --out /tmp/xchao-v2-1800-rerun
```

真实 selector 只读调用的复跑命令（使用既有依赖与已保存 inventory；脚本位于 `/tmp`）：

```bash
cd /workspace/xchao-review160-gates && ./node_modules/.bin/tsx /tmp/stage1-selector-account.ts
```

该脚本把各世界 `inventory_before.filter(v => !v.control_only).map(v => v.path)` 传入真实 TS 纯函数，再用同一清单的每文件 size 按 Base64 JSON 字典公式计长；不加载正文，不执行引擎、PG 或 HTTP。它只测 `files` 字典，不产生实际 Req/Resp。脚本 SHA-256：`717f77a5118e681cc10647fbbef2a13b65acd0dc018d0b52cfc200bc45df3284`。

### P1 已审回执闭包边界与拒绝例

J5-P1 已审协议要求完整业务闭包，不可因分片而裁剪：`world.json` 永存；最新备份连同配对 `.npz` 与 `.j5state` 等适用配对项原子处理，未送出的其余备份字节保留；未送达观察、事件归档和错误历史不得因普通前向调用被遗漏/删除；`epoch_hwm.json` 单调、有界且不随 undo 回退，版本绑定须按回执恢复/校验。正例：普通前向调用未送入的观察和备份逐字节保留；撤销最新备份时一并消费真实配对文件并按回执恢复绑定/HWM；含未知归档的未送入路径仍保留。负例：缺失或降级 HWM、HWM 回退或跨 lineage、绑定不匹配/缺失、需要的配对 NPZ/J5 状态缺失、首片目标非空、试图删除免删 `events/arch-*` 或未获搬移回执的 `events/errors.jsonl`、未知协议或制品未声明能力，均 fail closed / 整事务零写入。实际 HTTP 每个未压缩 body 仍必须各自 `<3,000,000 B`；gzip 不能代签。

## 故障及验收矩阵（全部待测）

| 场景 | 必须成立的拒绝/原子性结果 | 当前证据 |
|---|---|---|
| 片缺失、错序、重复且内容不同、逐片/整包 SHA 或长度错误 | 不封存、不执行、不改 save/version/账 | 未实现、未测 |
| 错用户、saveId、saveVersion、规则绑定、协议版本或键 | fail closed，不跨档/跨用户读取 | 未实现、未测 |
| 同键重放、TTL 到期、旧 generation 迟到 Push | 幂等返回终态；旧 generation 被 fencing 拒绝 | 未实现、未测 |
| 同用户并发、站点并发、墓碑满、逻辑额度满 | 限流/拒新，不绕过配额 | 仅建议值，未实现、未测 |
| Pull/规则/Push 超时或进程崩溃 | 不产生部分权威提交，不递增 save.version 或记账 | 未实现、未测 |
| legacy 写抢先 CAS、两个结果竞争 | 一个 CAS 成功；另一个终态冲突，不套用旧输出 | 未实现、未测 |
| `existingTx`/组织回投/COS 有不可回滚副作用 | v2 不执行并 fail closed | 设计要求，未验证 |
| 清理失败/计数不一致/PG 物理空间与 WAL | 逻辑上拒新；物理边界另做真 PG 测量 | 未实现、未测 |
| v1 与旧规则制品 | 旧路径字节及行为不变，未知协议拒绝 | 需实现后对拍 |

## 对照纲领

证据必须可复算、完整且有边界；不以压缩或静态计数掩盖请求/响应缺口。保存目录没有任何写入或推进，量测不能代替协议验证或实施授权。
