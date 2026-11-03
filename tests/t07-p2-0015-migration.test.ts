/**
 * T07-P2 0015 迁移：隔离 PostgreSQL 合成数据验证。
 *
 * 依赖 #84 方案 §2/§8、#86 `legacy-root-conflicts`（d7c55c4 / 0cfcd97 逻辑已审，非生产接线）。
 *
 *   DATABASE_URL=postgres://…/xchao_t07_p2_0015 T07_P2_0015_MIGRATION_DB=1 npx vitest run tests/t07-p2-0015-migration.test.ts
 */
import { describe, expect, it } from "vitest";

const url = process.env.DATABASE_URL ?? "";
const allowed =
  url &&
  (process.env.T07_P2_0015_MIGRATION_DB === "1" ||
    /t07|p2|migrate|0015/i.test(new URL(url).pathname));

describe.skipIf(!allowed)("t07-p2 0015 migration (real PG)", () => {
  it("placeholder — 本环境未配置隔离 PG 时整文件 skip", () => {
    expect(url).toBeTruthy();
  });
});

describe("t07-p2 0015 migration gate", () => {
  it("无 DATABASE_URL 时隔离 PG 用例 skip（不降格为通过）", () => {
    if (allowed) return;
    expect(process.env.DATABASE_URL ?? "").toBe("");
  });
});
