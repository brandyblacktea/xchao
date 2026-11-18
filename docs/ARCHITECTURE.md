# xchao 架构索引

本索引定位当前实现。需求和未来规则以 [SPEC](../spec/SPEC.md) 和 [纲领](../spec/纲领.md) 为准，部署与环境以 [运维现状](../spec/运维现状.md) 为准。

| 层 | 代码入口和职责 |
|---|---|
| Web | Next.js 16.4.3、React、TypeScript。页面和路由在 [src/app](../src/app)。鉴权在 [src/auth](../src/auth)，路由校验见 `npm run check:routes`。 |
| 存档 | PostgreSQL、postgres-js、Drizzle。表定义在 [src/db/schema.ts](../src/db/schema.ts)，迁移在 [drizzle](../drizzle)。`runInSaveTx`、`dispatchInSaveTx` 在 [src/engine-client](../src/engine-client) 处理存档锁、调用与写回，业务查询按当前用户过滤。 |
| 引擎边界 | [client.ts](../src/engine-client/client.ts) 的 `callEngine` 选择 HTTP 或本地执行。[index.py](../api/engine/index.py) 的 `run` 校验制品树摘要，在临时目录调 CLI 并返回文件与结果。历史制品和版本能力见 [engine_manifest.json](../engine_manifest.json)。 |
| 规则和历史 | [sim.py](../sim.py) 提供世界状态与结算，[auto.py](../auto.py) 提供推进及补算，[socsim.py](../socsim.py) 负责社会模拟，[evlog.py](../evlog.py) 记录结构化历史。规则文件与冻结制品的变更遵循 CLAUDE.md。 |
| AI 文本与互动 | [src/ai](../src/ai)、[src/prompts](../src/prompts) 和 [src/lib](../src/lib) 支持网页角色和工作流。业务模型调用经 `runTask`，配置来自数据库。阶段 1 的 J5/J6/J7 以当前卡片状态为准。 |
| 验证与部署 | [tests](../tests) 使用 Vitest，包含需真 PG 的专项。[tools](../tools) 保存对拍、金标及长跑工具。Web 与 Python 引擎是两个 Vercel 项目，master 合并可能触发生产构建。 |

当前工作和可续接的验证看 [派单板](../spec/派单板.md)。变更包含共享状态、接口、迁移或规则制品时，主理先确定拥有者和验收边界。
