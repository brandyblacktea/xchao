# X朝 网页版 Spec

把现有 X朝 Python 引擎做成部署在 Vercel、在浏览器里玩的网页游戏。

| 文件 | 内容 |
|---|---|
| [SPEC.md](SPEC.md) | 完整开发文档（PRD + 技术设计）：规则与数值、角色与 LLM、页面、架构、迁移、测试与里程碑、待确认事项 |
| [schema.sql](schema.sql) | Postgres（Neon / Supabase）表结构 |
| [api.yaml](api.yaml) | OpenAPI 3.1 接口定义（27 个端点） |
| [pycompat.ts](pycompat.ts) | 让 TypeScript 的随机数、取整、格式化、JSON 输出与 Python 一致的工具库 |
| [vercel.json.example](vercel.json.example) | Vercel Cron 样例（每天 3 次推进） |

## 路径对照

SPEC.md 里写的 `/workspace/xchao-sim-dev/` 就是本仓库根目录；`/workspace/xchao-sim/` 是线上运行目录，代码与 `master` 一致，存档 `world.json` 以线上为准，不在本仓库的最新状态里。

## 开工前需产品方拍板

见 SPEC.md 第 8 章「待确认事项」，共 18 项。其中引擎方案尚未定：
- **方案 A**：保留 Python 引擎，放在 Vercel Python 函数里，前端通过接口调用。改动最少，结果与现有引擎完全一致。
- **方案 B**：按 SPEC.md 第 5 章移植成 TypeScript，用 Python 版做逐字节对照测试。

本仓库不含任何密钥；部署时一律用环境变量。
