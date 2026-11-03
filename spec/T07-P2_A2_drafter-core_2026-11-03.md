# T07-P2 A2：`p2-drafter-core` 范围

> 独立 draft PR（线 A2）；**未接** API、schema/0015、执行器、UI、真实模型。

## 已含

- 拟旨状态：`awaiting_drafter` → `awaiting_review` → `awaiting_seal`（批准后 **不可执行**）
- 送审独立 `submit_review` 权限节点 + 来源 `contentRevision`/`sourceVersion` 绑定（R1）
- 每次唯一、不可覆盖的 attempt ID；`tryInsertActiveAttempt` / `atomicCommitModelGeneration`（R2/R4）
- 改派：操作者 `reassign` 与新人 `draft_edict` 分开校验；原子清正文 + supersede（R3 / #84 §4.3）
- 模型迟到/版本变化/attempt 失效 → 拒绝写回；终态 attempt 不可复活（R4）
- 可注入 `DrafterAuthorityPort`（fail-closed，端口异常零写入）；`InMemoryDrafterStore` 带进程内锁假件

## Store 原子端口（接线门槛）

真实 PostgreSQL 须在同一事务内保证：

- scope、workflow 状态、`contentRevision`/`sourceVersion`/org 与 **latest active attempt** 一致
- `tryInsertActiveAttempt`、`atomicHandwriteEdict`、`atomicReassignClearDraft`、`atomicCommitModelGeneration` 等价于 `FOR UPDATE` + 条件写
- 模型调用在锁外；失败回滚时 attempt 保持 active、workflow 不变
- `insertAttempt` 禁止覆盖；`markAttempt` 禁止终态再变

内存假件 **不能** 证明生产 PG 并发安全；隔离 PG + 金标为后续接线门槛。

## 未做

- 真实 `resolveFlowAuthority`、PostgreSQL、0015 迁移
- `runTask('edict_draft')`、路由、会议 UI
- 全量 build 以外的生产入口、密钥、部署
