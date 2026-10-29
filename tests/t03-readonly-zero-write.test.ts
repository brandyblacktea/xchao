import { PGlite } from "@electric-sql/pglite";
import { sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/pglite";
import { migrate } from "drizzle-orm/pglite/migrator";
import { describe, expect, it } from "vitest";

import { inspectSave } from "../src/lib/versioning/inspector";
import type { InspectorInput } from "../src/lib/versioning/schema";
import { DEFAULT_USER_ID } from "../src/auth/user";
import { seedDefaultUser } from "../src/db/bootstrap";

/**
 * T03 切片一零写证明测试。
 *
 * 依据《spec/T03_世界与规则版本清单及迁移预演设计_2026-10-29.md》：
 * - 分析器为纯只读纯函数；
 * - 第一切片不接生产写路径、不开放升级/恢复 API、不签发可执行升级令牌；
 * - 绝不修改输入数据，绝不对数据库任何表产生写操作（0 写证明）。
 */

async function initTestDb() {
  const client = new PGlite();
  const db = drizzle(client);
  await migrate(db, { migrationsFolder: "drizzle" });
  await seedDefaultUser(db);
  return { client, db };
}

async function getTableCounts(client: PGlite): Promise<Record<string, number>> {
  // 动态查询 public 下的所有用户数据表
  const tablesRes = await client.query<{ table_name: string }>(
    `SELECT table_name FROM information_schema.tables WHERE table_schema = 'public' AND table_type = 'BASE TABLE'`
  );
  const counts: Record<string, number> = {};
  for (const row of tablesRes.rows) {
    const tableName = row.table_name;
    const cRes = await client.query<{ count: string }>(
      `SELECT count(*)::text as count FROM "${tableName}"`
    );
    counts[tableName] = Number(cRes.rows[0]?.count ?? "0");
  }
  return counts;
}

describe("T03: 零写证明（Zero Write Proof）与只读安全闸门", () => {
  it("数据库全表零写入证明：密集执行多维分析后全库表行数变化严格为 0", async () => {
    const { client, db } = await initTestDb();

    try {
      // 插入一条初始存档作为测试基线
      const saveId = "a0000000-0000-0000-0000-000000000001";
      await db.execute(sql`
        INSERT INTO save (id, user_id, name, rules_version)
        VALUES (${saveId}::uuid, ${DEFAULT_USER_ID}::uuid, '只读检验基线', 'dev')
      `);

      // 1. 抓取所有数据表的行数基线
      const baselineCounts = await getTableCounts(client);
      const tableNames = Object.keys(baselineCounts);
      expect(tableNames.length).toBeGreaterThan(0);

      // 2. 构造正负例样本密集调用 inspectSave
      const testCases: InspectorInput[] = [
        // 正例：标准 legacy
        {
          saveId,
          files: {
            "world.json": JSON.stringify({ turn: 1, bal: 0, prov: { 北直隶: { pop: 100 } } }),
          },
        },
        // 正例：bal 模式
        {
          saveId,
          files: {
            "world.json": JSON.stringify({ turn: 5, bal: 1 }),
          },
        },
        // 负例：损坏的 JSON
        {
          saveId,
          files: {
            "world.json": "NOT_A_VALID_JSON{",
          },
        },
        // 负例：丢失 NPZ
        {
          saveId,
          files: {
            "world.json": JSON.stringify({ turn: 10, abm: { v: 2, n: 100, provs: ["北直隶", "浙江", "宣大"] } }),
          },
        },
        // 负例：超前未来版本
        {
          saveId,
          files: {
            "world.json": JSON.stringify({ turn: 1, abm: { v: 99, n: 100, provs: ["北直隶", "浙江", "宣大"] } }),
          },
        },
        // 负例：恶意大尺寸
        {
          saveId,
          files: {
            "world.json": JSON.stringify({ turn: 1 }),
            "abm_state.npz": new Uint8Array(20 * 1024 * 1024),
          },
        },
      ];

      for (const tc of testCases) {
        const report = inspectSave(tc);
        // 安全闸门断言：执行令牌恒为 false
        expect(report.executionAllowed).toBe(false);
      }

      // 3. 再次抓取所有数据表的行数，逐表对比
      const postCounts = await getTableCounts(client);
      for (const table of tableNames) {
        expect(
          postCounts[table],
          `数据表 [${table}] 行数在 inspectSave 前后不一致（违反只读零写约束）`
        ).toBe(baselineCounts[table]);
      }
    } finally {
      await client.close();
    }
  });

  it("安全闸门断言：任何结论（COMPATIBLE / UPGRADE_REQUIRED / BLOCKED）下 executionAllowed 恒等于 false", () => {
    // 1. COMPATIBLE
    const rep1 = inspectSave({
      saveId: "s1",
      files: { "world.json": JSON.stringify({ turn: 0, bal: 0 }) },
    });
    expect(rep1.verdict).toBe("COMPATIBLE");
    expect(rep1.executionAllowed).toBe(false);

    // 2. UPGRADE_REQUIRED
    const rep2 = inspectSave({
      saveId: "s2",
      files: {
        "world.json": JSON.stringify({ turn: 0, bal: 0 }),
        "abm_state.npz": Buffer.from("orphan-npz-dummy"),
      },
    });
    expect(rep2.verdict).toBe("UPGRADE_REQUIRED");
    expect(rep2.executionAllowed).toBe(false);

    // 3. BLOCKED
    const rep3 = inspectSave({
      saveId: "s3",
      files: { "world.json": "broken" },
    });
    expect(rep3.verdict).toBe("BLOCKED");
    expect(rep3.executionAllowed).toBe(false);
  });
});
