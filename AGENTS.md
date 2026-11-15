<!-- BEGIN:nextjs-agent-rules -->

## This is NOT the Next.js you know

This version has breaking changes — APIs, conventions, and file structure may all differ from your training data. Read the relevant guide in `node_modules/next/dist/docs/` (resolved from this file's directory; in monorepos the `next` package may not be visible from the repo root) before writing any code. Heed deprecation notices.

This block is written and re-added by `next dev` — verify at `node_modules/next/dist/server/lib/generate-agent-files.js`. Removing it from a diff only re-creates the uncommitted change; committing it with your work keeps the tree clean.

<!-- END:nextjs-agent-rules -->

## 本仓库的项目规则

任何编程助手（Codex、Cursor、Claude 等）开工前，**必须先完整读仓库根目录的 `CLAUDE.md`**，再读派单板上的本期任务。`CLAUDE.md` 的硬性规则同样适用于你，例如：十三个规则制品 Python 文件未经站主批准一行不改；git 作者邮箱必须是 `43712342+brandyblacktea@users.noreply.github.com`；实现方只推自己的功能分支，不推 `master`、不自行合并（主理依授权独立审阅后负责合并与探活）；代码注释与测试名用中文。需求以 `spec/SPEC.md` 为准。
