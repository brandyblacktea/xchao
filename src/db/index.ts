import { PGlite } from "@electric-sql/pglite";
import { drizzle as drizzlePglite, type PgliteDatabase } from "drizzle-orm/pglite";
import { drizzle as drizzlePostgres, type PostgresJsDatabase } from "drizzle-orm/postgres-js";
import postgres from "postgres";

import * as schema from "./schema";

/**
 * 数据库连接。
 *
 * - 线上/预发：`DATABASE_URL`（Neon 带 `-pooler` 的串）。Neon 的 pooler 是 transaction 模式，
 *   不支持 prepared statements，所以 `prepare: false`。
 * - 本地：没有 `DATABASE_URL` 时自动用 PGlite（WASM 版 Postgres，进程内，不装 Docker、不联网），
 *   数据落在 `PGLITE_DIR`（默认 `.pglite`）。先用 `npm run db:local` 建库与迁移。
 *
 * 注意：W1 的结算必须整段放在一个事务里（`db.transaction`），失败即回滚。
 */

export type Db = PostgresJsDatabase<typeof schema> | PgliteDatabase<typeof schema>;

let cached: Db | null = null;

export function getDb(): Db {
  if (cached) return cached;

  const url = process.env.DATABASE_URL;
  if (url && url.length > 0) {
    const client = postgres(url, {
      max: 3,
      prepare: false,
      // Serverless + Neon pooler 场景：主动回收空闲连接，避免半开连接悬停与建连过久阻塞。
      idle_timeout: 20,
      max_lifetime: 60 * 5,
      connect_timeout: 10,
    });
    cached = drizzlePostgres(client, { schema });
  } else {
    const client = new PGlite(process.env.PGLITE_DIR ?? ".pglite");
    cached = drizzlePglite(client, { schema });
  }

  return cached;
}

export { schema };
