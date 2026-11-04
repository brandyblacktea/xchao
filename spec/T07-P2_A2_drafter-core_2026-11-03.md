# T07-P2 A2：`p2-drafter-core` 范围

> 独立 draft PR（线 A2）；**未接** API、schema/0015、执行器、UI、真实模型。

## 已含

- 拟旨状态：`awaiting_drafter` → `awaiting_review` → `awaiting_seal`（批准后 **不可执行**）
- **R7/R9** 事务 **同步** atomic 内 `revalidateForAtomicWrite`（与 CAS 同一边界；禁止复检后 await 再写）
- **R11** `DrafterOperationBound`：check 前快照 `contentRevision`/`sourceVersion`/`orgRevision`；grant 缺必需版本 **fail-closed**；CAS 用 **bound** 非 live 自适应
- **R12** atomic 复检按 **requiredNode + live scope + bound** 构造 ctx；`grant.node` 须与操作一致（防 tx 口误用 draft_edict 送审）
- **R13** 事务 atomic 端口：`validateAtomicPortBinding` / `validateAtomicReassignPort` 锁内对齐 live、CAS guard、bound、grant 与改派 **next**；禁止分片版本或错目标仍写入（非 service 独检）
- 全部写路径经 `runInWorkflowTransaction(workflowId, scope, authority, fn)`：check（锁外）→ 事务内 atomic（grant + bound + CAS）
- **R14** attempt 端口 + 事务全量回滚（内存 `@ d1bbf68`）
- **R15** `PgDrafterStore` / `PgDrafterAuthorityPort` + `a2_drafter_*` 隔离 PG 夹具（见 `spec/审阅_PR87_A2_R15_PostgreSQL_2026-11-03.md`）
- **R16** 双连接屏障 PG 回归（`tests/p2-drafter-core-pg-dual.test.ts`；A1 接线差 `spec/T07-P2_A2_PG_wiring_gap_2026-11-03.md`）
- 事务口 **async**（PG 同连接 SQL；内存假件同步实现）
- **R10** `applyModelGenerationResult` 严格使用调用方 `expectedContentRevision`
- R5/R6 `atomicSubmitForReview` / `atomicWithdraw`；R1–R4 回归
- 模型调用在锁外；`InMemoryDrafterStore` 进程内锁 + 快照回滚

## R9 — 真实 PG 事务接口（设计稿，**未实施**）

目标：权限撤权与 workflow 写入 **同一** `BEGIN … COMMIT` 边界内可证明串行化。

1. **入口**：`runInWorkflowTransaction(workflowId, scope, fn)` 在 PG 上 `BEGIN` → `SELECT … FROM governance_workflow WHERE id=$1 AND user_id AND save_id FOR UPDATE`。
2. **权限源**：同事务内 `SELECT`/条件读 `resolveFlowAuthority` 绑定表（或 materialized grant 行）并 **FOR UPDATE**；`revalidateGrant` 仅读该事务已锁行，禁止独立连接/async 查询。
3. **写入**：同一连接上 **同步** `UPDATE … WHERE content_revision=$bound`；失败 `ROLLBACK`；禁止「复检后 await 异步 SQL 再 UPDATE」。
4. **撤权**：使 `issuance_id` 失效的 UPDATE 与 workflow CAS 同事务可见，或 CAS `WHERE authority_issuance_id=$grant`。
5. **隔离验证计划**（后续专用分支/环境，**非本 PR**）：
   - 连接 A：送审事务停在 FOR UPDATE 后；
   - 连接 B：撤权 / 手写 bump revision；
   - 连接 A 继续 atomic → 须 AUTHORITY_DENIED 或 REVISION_MISMATCH，零错误状态。
6. **声明**：当前仅内存假件 + 单测；**不宣称**生产原子性已证实。

## 接线门槛

- 实现上述 PG 端口后再接 API/0015；多连接回归通过前内存假件 **不能** 声称生产安全

## 未做

- 真实 PostgreSQL、0015 迁移、路由、会议 UI、生产密钥
