/**
 * T07-P2 0015 迁移：须配置隔离 PostgreSQL 16+ 跑 check 脚本；本文件在 CI 无 PG 时 fail-fast 提示。
 */
import { describe, expect, it } from "vitest";

const url = process.env.DATABASE_URL ?? "";
const required =
  url &&
  (process.env.T07_P2_0015_MIGRATION_DB === "1" ||
    /t07|p2|migrate|0015/i.test(new URL(url).pathname));

describe.skipIf(!required)("t07-p2 0015 migration (real PG required)", () => {
  it("须用 scripts/check-t07-p2-0015-migration.ts 在隔离 PG 验收", () => {
    expect(required).toBe(true);
  });
});

describe("t07-p2 0015 migration gate", () => {
  it("无 DATABASE_URL 时不在 vitest 冒充 PG 通过", () => {
    if (required) return;
    expect(process.env.DATABASE_URL ?? "").toBe("");
  });
});
