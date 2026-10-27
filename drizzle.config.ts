import { defineConfig } from "drizzle-kit";

/**
 * 迁移必须走直连串（`DATABASE_URL_UNPOOLED`）：Neon 的 pooler 是 transaction 模式，
 * 建表语句在 pooler 上走不通。
 */
export default defineConfig({
  dialect: "postgresql",
  schema: "./src/db/schema.ts",
  out: "./drizzle",
  dbCredentials: {
    url:
      process.env.DATABASE_URL_UNPOOLED ??
      process.env.DATABASE_URL ??
      // 只用于本地生成 SQL，不连库
      "postgres://localhost:5432/xchao_placeholder",
  },
  verbose: true,
  strict: true,
});
