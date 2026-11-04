# T07-P2 A2：隔离 PG fixture 与 A1 真实 schema 接线差

> **范围**：PR #87 `cursor/p2-drafter-core-a2-c5ae`；**不修改** A1 迁移 / `governance_workflow` / 0015 生产路径。  
> **验证库**：本机 PostgreSQL **16** + `a2_drafter_*`（见 `src/lib/workflow/p2-drafter-core/pg/a2-fixture.sql`）。PGlite 与远程库不得冒充。

## 表与列映射（概念）

| A2 fixture | A1 / 0015+ 目标 | 接线前须补齐 |
| :--- | :--- | :--- |
| `a2_drafter_save` | `save` + `user_id` 租户 | 真实 save 行锁、`FOR UPDATE` 与 advisory 协议（见 A1 回填/对账） |
| `a2_drafter_workflow` | `governance_workflow` | `status` 枚举不同（拟旨 `awaiting_*` vs 草案 `draft/approved/…`）；缺 `source_type`、`intent_type`、`oracle_text`、`revision` 命名（A2 用 `content_revision`）；缺来源链 / 0015 root 触发器 |
| `a2_drafter_attempt` | （尚无一等表） | 须决定持久化位置或 JSON 侧车；唯一 active 约束需与真实 workflow 对齐 |
| `a2_drafter_entitlement` | T04 权限解析 / materialized grant | 生产权限源、节点名、角色任职与 `resolveFlowAuthority` 绑定 |
| `a2_drafter_authority_issuance` | 签发 / issuance 审计 | 与撤权、CAS、`authority_issuance_id` 列或同事务 UPDATE 撤权 |

## 锁序与事务（已证 vs 未证）

**已在隔离 PG 双连接证明（R16-DUAL-*，`tests/p2-drafter-core-pg-dual.test.ts`）**

- 写事务持 `entitlement` / `issuance` `FOR UPDATE` 时，另一连接 `DELETE entitlement` / `UPDATE revoked_at` 阻塞或 `lock_timeout`。
- 先提交撤权后，旧 grant 的 atomic 写 **AUTHORITY_DENIED**，workflow 零误写。
- 缺 entitlement、撤权后重授 entitlement（旧 issuance 仍无效）、交错 issuance/撤权、abort 回滚后锁释放。
- attempt 基准与 org/source/content 漂移 → **ATTEMPT_STALE**；伪造 workflow/scope/issuance 拒绝；改派 **显式 null** 任职与正文清零。

**未在 A1 schema 证明（接线门槛）**

- `governance_workflow` 真实列 CAS、`executed_version` / voided 状态机与拟旨状态并存。
- 权限撤权与 workflow 更新是否 **同一** `BEGIN…COMMIT`（R9 设计稿 §5–6）。
- 与 A1 advisory 150015 / 回填锁序的交互（见 PR #88 第八轮 A1 反例）；A2 当前 **无** session advisory。
- API 路由、0015 迁移、执行器、UI、多进程连接池 `max>1` 生产默认值。

## 测试命令

```bash
npm run typecheck
npx vitest run tests/p2-drafter-core.test.ts tests/p2-drafter-core-pg.test.ts tests/p2-drafter-core-pg-dual.test.ts
# 真 PG16（库名含 p2/drafter 或 T07_P2_A2_DRAFTER_PG=1）：
DATABASE_URL=postgres://127.0.0.1:5433/xchao_p2_drafter T07_P2_A2_DRAFTER_PG=1 \
  npx vitest run tests/p2-drafter-core-pg.test.ts tests/p2-drafter-core-pg-dual.test.ts
```

Cloud Agent 无本机 PG 时：**R15-PG 12 项 + R16-DUAL 10 项 honest skip**；不宣称 PG 验收通过。
