/**
 * 线上迁移：`npm run db:migrate`，并由 `vercel-build` 在每次部署时自动跑一遍。
 * 迁移之后还会种上默认用户——那一行是库的一部分，不是本地便利，缺了「开一朝」就炸。
 *
 * 必须用直连串（`DATABASE_URL_UNPOOLED`）——Neon 的 pooler 是 transaction 模式，
 * 建表语句走不通。迁移是幂等的：drizzle 自己在库里记 `__drizzle_migrations`。
 *
 * 三种情形：
 * - 有串 → 迁移，失败即退出非零（让部署失败，别把没建表的版本发上线）；
 * - 没串且是本地构建（`npm run build`）→ 跳过，只提示；
 * - 没串却在 Vercel 上构建（`VERCEL=1`）→ 直接失败：线上不可能没有库。
 */
import { drizzle } from "drizzle-orm/postgres-js";
import { migrate } from "drizzle-orm/postgres-js/migrator";
import postgres from "postgres";

import { seedDefaultUser } from "../src/db/bootstrap";

const url = process.env.DATABASE_URL_UNPOOLED ?? process.env.DATABASE_URL;

if (!url) {
  if (process.env.VERCEL) {
    console.error("构建环境缺少 DATABASE_URL_UNPOOLED：线上必须有库，拒绝构建。");
    process.exit(1);
  }
  console.warn("没有 DATABASE_URL_UNPOOLED，跳过迁移（本地构建）。");
  process.exit(0);
}

const client = postgres(url, { max: 1 });
let failed = false;
try {
  const db = drizzle(client);
  const migrationsFolder = process.env.DRIZZLE_MIGRATIONS_FOLDER ?? "drizzle";
  await migrate(db, { migrationsFolder });

  // 建表之后必须补这一行，否则「开一朝」会以 23503 外键违反失败。
  // 这里和 scripts/db-local.ts 走同一个函数，别再各写一份（见 src/db/bootstrap.ts）。
  await seedDefaultUser(db);
  console.log("迁移完成，默认用户已就位。");
} catch (err) {
  failed = true;
  console.error("数据库迁移失败：", err);
} finally {
  await client.end();
}

if (failed) {
  process.exit(1);
}
