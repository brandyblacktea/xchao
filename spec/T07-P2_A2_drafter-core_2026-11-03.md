# T07-P2 A2：`p2-drafter-core` 范围

> 独立 draft PR（线 A2）；**未接** API、schema/0015、执行器、UI、真实模型。

## 已含

- 拟旨状态：`awaiting_drafter` → `awaiting_review` → `awaiting_seal`（批准后 **不可执行**）
- 生成 attempt + `contentRevision` CAS；手写/改派/撤回 **supersede** active attempt
- 模型迟到/版本变化/attempt 失效 → 拒绝写回
- 可注入 `DrafterAuthorityPort`（fail-closed）；`InMemoryDrafterStore` 假件

## 必须由未来 DB 事务保证（本模块仅文档化）

- workflow 行 `FOR UPDATE` 与 attempt 写入同一事务
- 批准快照、org/source 版本与 envelope 一致性
- 跨请求幂等与重放表

## 未做

- 真实 `resolveFlowAuthority`、PostgreSQL、0015 迁移
- `runTask('edict_draft')`、路由、会议 UI
