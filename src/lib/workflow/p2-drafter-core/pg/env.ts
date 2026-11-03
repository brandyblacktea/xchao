/** 隔离 PostgreSQL 环境闸（禁止 PGlite / 远程生产库冒充）。 */
export function parsePgTestDatabaseUrl(): URL | null {
  const url = process.env.DATABASE_URL ?? "";
  if (!url) return null;
  try {
    return new URL(url);
  } catch {
    return null;
  }
}

export function isA2DrafterPgTestEnv(): boolean {
  const parsed = parsePgTestDatabaseUrl();
  if (!parsed) return false;
  const local = ["localhost", "127.0.0.1", "[::1]", "::1"].includes(parsed.hostname);
  if (!local) return false;
  const dbName = parsed.pathname.replace(/^\//, "");
  if (/p2.*drafter|drafter.*p2|a2_drafter/i.test(dbName)) return true;
  return process.env.T07_P2_A2_DRAFTER_PG === "1";
}

export function requireA2DrafterPgTestEnv(): URL {
  const parsed = parsePgTestDatabaseUrl();
  if (!parsed || !isA2DrafterPgTestEnv()) {
    throw new Error(
      "须配置本机隔离 DATABASE_URL（库名含 p2/drafter 或 T07_P2_A2_DRAFTER_PG=1）；不用 PGlite 冒充",
    );
  }
  return parsed;
}

/** R15 / R16 PG 文件各用独立 schema，避免并行 reset 互相污染。 */
export const A2_DRAFTER_PG_SCHEMA_R15 = "a2_drafter_isolated_r15";
export const A2_DRAFTER_PG_SCHEMA_R16 = "a2_drafter_isolated_r16";
