# T07-P2 A2：`p2-drafter-core` 范围

> 独立 draft PR（线 A2）；**未接** API、schema/0015、执行器、UI、真实模型。

## 已含

- 拟旨状态：`awaiting_drafter` → `awaiting_review` → `awaiting_seal`（批准后 **不可执行**）
- **R7/R9** `DrafterAuthorityGrant` + 事务 **同步** atomic 内 `revalidateForAtomicWrite`（与 CAS 同一边界；禁止复检后 await 再写）
- 全部写路径经 `runInWorkflowTransaction(workflowId, scope, authority, fn)`：check（锁外）→ 事务内 atomic（grant 绑定 + CAS）
- **R8** 事务异常回滚 workflow + attempt 快照（内存假件；非 PG WAL）
- **R10** `applyModelGenerationResult` 严格使用调用方 `expectedContentRevision`（与 attempt base / workflow 一致；不一致零写）
- R5/R6 `atomicSubmitForReview` / `atomicWithdraw`；R1–R4 回归（唯一 attempt、改派清稿等）
- 模型调用在锁外；`InMemoryDrafterStore` 进程内锁 + 快照回滚

## 接线门槛

- 真实 PG：`FOR UPDATE` + `BEGIN/COMMIT/ROLLBACK` + 锁内 `resolveFlowAuthority` 与 grant 同源
- 多连接并发与权限源联动须隔离 PG 验证；内存假件 **不能** 声称生产安全

## 未做

- 真实 PostgreSQL、0015 迁移、路由、会议 UI、生产密钥
