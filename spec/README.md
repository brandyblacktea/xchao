# X朝 网页版 Spec

把现有 X朝 Python 引擎做成部署在 Vercel、在浏览器里玩的网页游戏。

| 文件 | 内容 |
|---|---|
| [SPEC.md](SPEC.md) | 完整开发文档（PRD + 技术设计）：规则与数值、角色与 LLM、页面、架构、迁移、测试与里程碑、待确认事项 |
| [schema.sql](schema.sql) | Postgres（Neon / Supabase）表结构 |
| [api.yaml](api.yaml) | OpenAPI 3.1 接口定义（27 个端点） |
| [pycompat.ts](pycompat.ts) | 让 TypeScript 的随机数、取整、格式化、JSON 输出与 Python 一致的工具库 |
| [vercel.json.example](vercel.json.example) | Vercel Cron 样例（每天 3 次推进） |
| [工单_W0-W2.md](工单_W0-W2.md) | 交实现方：W0 骨架 / W1 引擎服务化 / W2 对照测试底座（**三期均已上线**） |
| [工单_W3-W6.md](工单_W3-W6.md) | 交实现方：W3 之后各期。含 2026-10-28 补充工单；整期进度需结合代码另行核实 |
| [运维现状.md](运维现状.md) | 仓库之外的那一半：Vercel 两个项目、环境变量布局、预览怎么接的、欠着的账、谁能做什么 |
| [实施计划.md](实施计划.md) | 决策摘要与 2026-10-28 新需求排期 |
| [需求对照_2026-10-28.md](需求对照_2026-10-28.md) | 原九项及追加职权需求的差异、P0–P4 与 W5c 计划、代码依据及验收 |
| [交接说明_2026-10-28.md](交接说明_2026-10-28.md) | PR #5 上线基线、补充计划阅读顺序及下一期工作 |

工作规矩（分工、引擎一行不许改、不碰线上、中文注释、验收谁签）在仓库根的
[CLAUDE.md](../CLAUDE.md)。**接手时按 CLAUDE.md → SPEC.md → 运维现状.md →
当期工单 的顺序读。**

## 路径对照

SPEC.md 里写的 `/workspace/xchao-sim-dev/` 就是本仓库根目录；`/workspace/xchao-sim/` 是线上运行目录，代码与 `master` 一致，存档 `world.json` 以线上为准，不在本仓库的最新状态里。

## 引擎方案：已定为 A（2026-10-27）

**保留 Python 引擎，包成一个 Vercel Python 函数对外服务**，网页端只做界面、存档、
调度和文本层。方案 B（移植成 TypeScript）已作废，`pycompat.ts` 只作历史参考保留。

方案 A 的全部价值在于**线上与网页共用同一份规则源**——所以引擎那十个 Python
文件一行都不许改，这是本项目最硬的一条规矩（见 [CLAUDE.md](../CLAUDE.md)）。

SPEC.md 第 8 章原列的 18 项待确认，多数已在 W0–W2 期间拍板并写回对应章节；
仍然欠着的见 [运维现状.md](运维现状.md) §6。

本仓库不含任何密钥；部署时一律用环境变量。
