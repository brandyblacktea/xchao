/**
 * 线上迁移：`npm run db:migrate`，并由 `vercel-build` 在每次部署时自动跑一遍。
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
try {
  await migrate(drizzle(client), { migrationsFolder: "drizzle" });
  console.log("迁移完成。");
} finally {
  await client.end();
}
