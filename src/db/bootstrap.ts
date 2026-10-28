import { sql } from "drizzle-orm";

// 用相对路径而不是 `@/` 别名：这个文件会被 scripts/ 下的 tsx 脚本直接引，
// 那条路径上没有 Next 的别名解析（scripts/db-local.ts 原本也是这么引的）。
import { DEFAULT_USER_EMAIL, DEFAULT_USER_ID, DEFAULT_USER_NAME } from "../auth/user";

/**
 * 建库后必须有的那一行：单用户模式的默认用户。
 *
 * 为什么单独抽出来：这一行是**库的一部分**，不是本地开发的便利。
 * `save`、`llm_usage` 都有外键指向 `app_user.id`，而 `getCurrentUser()` 返回的是
 * 一个写死的内存对象、从不写库——所以库里没有这一行，任何「开一朝」都会以
 * `23503 外键违反` 失败。
 *
 * 事故经过（2026-10-28）：`scripts/db-local.ts` 一直种了这一行，
 * `scripts/db-migrate.ts`（线上 `vercel-build` 跑的那个）没有。本地怎么试都好，
 * 线上从第一天起就缺。W0／W1 没有任何路径会写 `save`，所以一直没发作；
 * W3 的「新开一朝」上线当天即炸。
 *
 * 两个脚本现在都调这里，别再各写一份。
 */

/** 能跑 `execute(sql)` 的 drizzle 实例（postgres-js 与 pglite 都满足）。 */
type Executor = { execute: (query: ReturnType<typeof sql>) => Promise<unknown> };

export async function seedDefaultUser(db: Executor): Promise<void> {
  // 幂等：每次部署都会跑，已存在就什么都不做
  await db.execute(sql`
    insert into app_user (id, email, display_name, role, allowed)
    values (${DEFAULT_USER_ID}::uuid, ${DEFAULT_USER_EMAIL}, ${DEFAULT_USER_NAME}, 'admin', true)
    on conflict (id) do nothing
  `);
}
