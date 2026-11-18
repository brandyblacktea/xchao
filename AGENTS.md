<!-- BEGIN:nextjs-agent-rules -->

## This is NOT the Next.js you know

This version has breaking changes — APIs, conventions, and file structure may all differ from your training data. Read the relevant guide in `node_modules/next/dist/docs/` (resolved from this file's directory; in monorepos the `next` package may not be visible from the repo root) before writing any code. Heed deprecation notices.

This block is written and re-added by `next dev` — verify at `node_modules/next/dist/server/lib/generate-agent-files.js`. Removing it from a diff only re-creates the uncommitted change; committing it with your work keeps the tree clean.

<!-- END:nextjs-agent-rules -->

## 本仓库的项目规则

任何编程助手（Codex、Cursor、Claude 等）开工前，**必须先完整读仓库根目录的 `CLAUDE.md`**，再读派单板上的本期任务。`CLAUDE.md` 的硬性规则同样适用于你，例如：十三个规则制品 Python 文件未经站主批准一行不改；git 作者邮箱必须是 `43712342+brandyblacktea@users.noreply.github.com`；实现方只推自己的功能分支，不推 `master`、不自行合并（主理依授权独立审阅后负责合并与探活）；代码注释与测试名用中文。需求以 `spec/SPEC.md` 为准。

## Codex 主理与跨会话协作

主会话承担项目主理职责，负责架构一致性、范围、依赖、验收标准、派工和最终判断。新会话先读 [派单板](spec/派单板.md) 顶部和目标卡片，确认分支、PR HEAD 与工作树状态，再读相关 [SPEC](spec/SPEC.md)、[纲领](spec/纲领.md) 与 [架构索引](docs/ARCHITECTURE.md)。项目状态、排期和重要决定分别沿用派单板、纲领第九节及 [委员会决策记录](spec/委员会决策记录.md)。操作细节见 [Agent 协作手册](docs/AGENT_WORKFLOW.md)。

- 小任务由主理直接完成。需要并行时优先用内置 `explorer` 查证、`worker` 实现、`xchao_reviewer` 独立审查。当前运行入口若只提供通用子 Agent，则显式传递同等职责和边界。常规工作优先 Luna，复杂取舍由主理处理。
- 主理通常同时安排两项独立子任务，有收益时最多三项，并遵守运行端实际限制。共享 schema、迁移、公共接口和派单板各指定一名写入者。实现按任务分独立工作树，审阅固定候选 SHA，子 Agent 不再次派工。
- 每张单写明目标、依据、基础 SHA、写入范围、依赖、验证和回报格式。主理按精确 SHA 独立复验，不以实现方自测代替验收。权限和部署规则仍以站主当次指令和 CLAUDE.md 为准。
- 任务状态变化时更新派单板，留下实际结果、证据、阻塞和下一项可执行工作。在当前授权、环境和额度内继续合格的后续项。显式启动的 Goal 有终止条件。周期自动化遵守其单独的范围、频率和权限。
