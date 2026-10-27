/**
 * 线上迁移：`npm run db:migrate`
 *
 * 必须用直连串（`DATABASE_URL_UNPOOLED`）——Neon 的 pooler 走不通建表语句。
 * 迁移是幂等的：drizzle 自己在库里记 `__drizzle_migrations`。
 */
import { drizzle } from "drizzle-orm/postgres-js";
import { migrate } from "drizzle-orm/postgres-js/migrator";
import postgres from "postgres";

const url = process.env.DATABASE_URL_UNPOOLED ?? process.env.DATABASE_URL;

if (!url) {
  console.error("缺少 DATABASE_URL_UNPOOLED（迁移不能用 pooler 串）。");
  process.exit(1);
}

const client = postgres(url, { max: 1 });
await migrate(drizzle(client), { migrationsFolder: "drizzle" });
await client.end();

console.log("迁移完成。");
