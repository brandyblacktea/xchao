# 审阅 PR #87 A2 — R15 PostgreSQL 事务/授权（2026-11-03）

> **基线**：R14 @ `d1bbf68`；内存 56/56 **≠** 生产 PG 通过。  
> **fixture**：`a2_drafter_*` 临时表（见 `src/lib/workflow/p2-drafter-core/pg/a2-fixture.sql`），**非** A1 `governance_workflow` / 0015；对接须映射锁序与列。

## 实现

| 组件 | 说明 |
| :--- | :--- |
| `PgDrafterStore` | `BEGIN` → save/workflow/attempt `FOR UPDATE` → CAS `UPDATE content_revision` |
| `PgDrafterAuthorityPort` | 锁外 `check` 写 issuance；锁内 `revalidateGrantInTx` `FOR UPDATE` |
| `revalidateForAtomicWriteInTx` | 与内存 `revalidateForAtomicWrite` 同前置校验 + await 复检 |
| 事务口 | `DrafterWorkflowTransaction` 方法改为 **async**（PG 同连接顺序 SQL） |

锁序：`a2_drafter_save` → `a2_drafter_workflow` → `a2_drafter_attempt` → `a2_drafter_authority_issuance`。

## 验证

```bash
npm run typecheck
npx vitest run tests/p2-drafter-core.test.ts tests/p2-drafter-core-pg.test.ts
# 隔离 PG（勿用 PGlite 冒充）：
DATABASE_URL=postgres://…/xchao_p2_drafter T07_P2_A2_DRAFTER_PG=1 npx vitest run tests/p2-drafter-core-pg.test.ts
```

Cloud 无隔离 PG：**12 项 R15-PG skip**；不宣称 PG 验收通过。
