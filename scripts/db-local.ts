/**
 * 本地开发库：初始化 PGlite 目录、跑迁移、种上默认用户。
 *
 * 用法：`npm run db:local`
 *
 * 与 SPEC §5.1「PGlite 起在 5433」的差异：PGlite 是进程内的 WASM Postgres，
 * 应用（`src/db/index.ts`）直接连它，不需要监听端口；这里只做建库与迁移。
 * 好处是不用起第二个进程、不用管端口冲突，代价是外部 GUI 工具连不进来。
 */
import { PGlite } from "@electric-sql/pglite";
import { sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/pglite";
import { migrate } from "drizzle-orm/pglite/migrator";

import { DEFAULT_USER_EMAIL, DEFAULT_USER_ID, DEFAULT_USER_NAME } from "../src/auth/user";

const dir = process.env.PGLITE_DIR ?? ".pglite";

const client = new PGlite(dir);
const db = drizzle(client);

await migrate(db, { migrationsFolder: "drizzle" });

// 单用户模式：库里永远有这一行，业务外键都指向它
await db.execute(sql`
  insert into app_user (id, email, display_name, role, allowed)
  values (${DEFAULT_USER_ID}::uuid, ${DEFAULT_USER_EMAIL}, ${DEFAULT_USER_NAME}, 'admin', true)
  on conflict (id) do nothing
`);

const tables = await db.execute<{ table_name: string }>(sql`
  select table_name from information_schema.tables
  where table_schema = 'public' order by table_name
`);

console.log(`本地库就绪：${dir}`);
console.log(`表 ${tables.rows.length} 张：${tables.rows.map((r) => r.table_name).join(", ")}`);

await client.close();
