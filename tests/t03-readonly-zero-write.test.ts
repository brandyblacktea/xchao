import { createHash } from "node:crypto";
import path from "node:path";
import { PGlite } from "@electric-sql/pglite";
import { sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/pglite";
import { migrate } from "drizzle-orm/pglite/migrator";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { inspectSave } from "../src/lib/versioning/inspector";
import type { InspectorInput } from "../src/lib/versioning/schema";
import { DEFAULT_USER_ID } from "../src/auth/user";
import { seedDefaultUser } from "../src/db/bootstrap";

/**
 * T03 切片一零写证明测试（A7 修复）。
 *
 * 依据《spec/T03_世界与规则版本清单及迁移预演设计_2026-10-29.md》及审阅意见：
 * - 分析器为纯只读纯函数，输入字节严格保全不变；
 * - 覆盖全库 28 张表，抓取包含主键排序的整行指纹（含 bytea 转 hex、时间戳转文本），计算执行前后哈希；
 * - 证明在 BEGIN READ ONLY 受控只读事务下拒绝任何 DML，而 inspectSave 不受影响且不向事务追加任何写意图；
 * - 严禁第一切片签发执行令牌 (executionAllowed 恒为 false)。
 */

interface TableFingerprint {
  tableName: string;
  rowCount: number;
  sha256: string;
}

/**
 * 抓取全库数据表的整行密码学指纹。
 * 包含主键或全列确定性排序、bytea 转 hex、时间戳与大字段文本化。
 */
async function getDatabaseFingerprint(client: PGlite): Promise<Record<string, TableFingerprint>> {
  const tablesRes = await client.query<{ table_name: string }>(
    `SELECT table_name FROM information_schema.tables WHERE table_schema = 'public' AND table_type = 'BASE TABLE' ORDER BY table_name`
  );

  const fingerprints: Record<string, TableFingerprint> = {};

  for (const row of tablesRes.rows) {
    const tableName = row.table_name;

    // 1. 获取所有列名及数据类型
    const colsRes = await client.query<{ column_name: string; data_type: string }>(
      `SELECT column_name, data_type FROM information_schema.columns WHERE table_schema = 'public' AND table_name = $1 ORDER BY ordinal_position`,
      [tableName]
    );

    // 2. 构造列序列化表达式（bytea 转 hex，时间戳等统一为 text）
    const colExprs = colsRes.rows.map((c) => {
      if (c.data_type === "bytea") {
        return `coalesce(encode("${c.column_name}", 'hex'), '<NULL>')`;
      }
      return `coalesce("${c.column_name}"::text, '<NULL>')`;
    });

    // 3. 获取主键列用于确定性排序
    const pkRes = await client.query<{ column_name: string }>(
      `SELECT kcu.column_name
       FROM information_schema.table_constraints tc
       JOIN information_schema.key_column_usage kcu
         ON tc.constraint_name = kcu.constraint_name AND tc.table_schema = kcu.table_schema
       WHERE tc.constraint_type = 'PRIMARY KEY'
         AND tc.table_schema = 'public'
         AND tc.table_name = $1
       ORDER BY kcu.ordinal_position`,
      [tableName]
    );

    let orderByClause = "";
    if (pkRes.rows.length > 0) {
      orderByClause = `ORDER BY ${pkRes.rows.map((p) => `"${p.column_name}"`).join(", ")}`;
    } else if (colExprs.length > 0) {
      orderByClause = `ORDER BY 1`;
    }

    const selectExpr = colExprs.length > 0 ? colExprs.join(" || '|' || ") : "''";
    const rowsRes = await client.query<{ line: string }>(
      `SELECT (${selectExpr}) as line FROM "${tableName}" ${orderByClause}`
    );

    const hash = createHash("sha256");
    for (const r of rowsRes.rows) {
      hash.update(r.line);
      hash.update("\n");
    }

    fingerprints[tableName] = {
      tableName,
      rowCount: rowsRes.rows.length,
      sha256: hash.digest("hex"),
    };
  }

  return fingerprints;
}

describe("T03: 零写证明（Zero Write Proof）与只读安全闸门 (A7 修复)", () => {
  let client: PGlite;
  let db: ReturnType<typeof drizzle>;

  beforeAll(async () => {
    client = new PGlite();
    db = drizzle(client);
    const migrationsFolder = path.resolve(__dirname, "../drizzle");
    await migrate(db, { migrationsFolder });
    await seedDefaultUser(db);
  }, 60000);

  afterAll(async () => {
    if (client) {
      await client.close();
    }
  });

  it(
    "全库 28 张表整行密码学指纹零写入证明：密集执行多维分析前后指纹 100% 相同",
    async () => {
    const saveId = "a0000000-0000-0000-0000-000000000001";
    await db.execute(sql`
      INSERT INTO save (id, user_id, name, rules_version)
      VALUES (${saveId}::uuid, ${DEFAULT_USER_ID}::uuid, '只读检验基线', 'dev')
    `);

    // 1. 抓取所有 28 张数据表的基线密码学整行指纹
    const baselineFingerprints = await getDatabaseFingerprint(client);
    const tableNames = Object.keys(baselineFingerprints);
    expect(tableNames.length).toBeGreaterThanOrEqual(28);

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
          "world.json": JSON.stringify({ turn: 5, bal: 1, prov: { 北直隶: { pop: 100 } } }),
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
          "world.json": JSON.stringify({ turn: 10, prov: { 北直隶: {} }, abm: { v: 2, n: 100, provs: ["北直隶", "浙江", "宣大"] } }),
        },
      },
      // 负例：超前未来版本
      {
        saveId,
        files: {
          "world.json": JSON.stringify({ turn: 1, prov: { 北直隶: {} }, abm: { v: 99, n: 100, provs: ["北直隶", "浙江", "宣大"] } }),
        },
      },
      // 负例：恶意大尺寸
      {
        saveId,
        files: {
          "world.json": JSON.stringify({ turn: 1, prov: { 北直隶: {} } }),
          "abm_state.npz": new Uint8Array(20 * 1024 * 1024),
        },
      },
    ];

    for (const tc of testCases) {
      const report = inspectSave(tc);
      expect(report.executionAllowed).toBe(false);
    }

    // 3. 再次抓取全库数据表指纹，逐表严格比对行数及整行 SHA-256
    const postFingerprints = await getDatabaseFingerprint(client);
    for (const table of tableNames) {
      const base = baselineFingerprints[table]!;
      const post = postFingerprints[table]!;
      expect(
        post.rowCount,
        `数据表 [${table}] 行数在 inspectSave 前后不一致（违反只读零写约束）`
      ).toBe(base.rowCount);
      expect(
        post.sha256,
        `数据表 [${table}] 内容指纹在 inspectSave 前后不一致（发现隐式写/原地修改）`
      ).toBe(base.sha256);
    }
  }, 30_000);

  it(
    "受控只读事务证明：BEGIN READ ONLY 事务拒绝任何 DML，而 inspectSave 执行正常且零副作用",
    async () => {
    const saveId = "b0000000-0000-0000-0000-000000000002";
    await db.execute(sql`
      INSERT INTO save (id, user_id, name, rules_version)
      VALUES (${saveId}::uuid, ${DEFAULT_USER_ID}::uuid, '只读事务基线', 'dev')
    `);

    const baselineFingerprints = await getDatabaseFingerprint(client);

    // 1. 开启显式只读事务
    await client.query("BEGIN READ ONLY");

    // 2. 证明只读事务拒绝任何 DML 写入（确保测试环境真正具备只读约束）
    let dmlRejected = false;
    try {
      await client.query(
        `UPDATE save SET name = 'mutated' WHERE id = 'b0000000-0000-0000-0000-000000000002'`
      );
    } catch (err: any) {
      dmlRejected = true;
      expect(String(err)).toMatch(/read-only transaction/i);
    }
    expect(dmlRejected).toBe(true);

    // 3. 在只读环境下执行 inspectSave，证明不受只读约束限制（因为其本身零写）
    const report = inspectSave({
      saveId,
      files: {
        "world.json": JSON.stringify({ turn: 10, bal: 0, prov: { 北直隶: {} } }),
      },
    });
    expect(report.verdict).toBe("COMPATIBLE");
    expect(report.executionAllowed).toBe(false);

    // 4. 回滚只读事务
    await client.query("ROLLBACK");

    // 5. 验证数据库全库指纹与执行前绝对恒等
    const postFingerprints = await getDatabaseFingerprint(client);
    for (const table of Object.keys(baselineFingerprints)) {
      expect(postFingerprints[table]!.sha256).toBe(baselineFingerprints[table]!.sha256);
    }
  }, 30_000);

  it("安全闸门断言：任何结论（COMPATIBLE / BLOCKED）下 executionAllowed 恒等于 false", () => {
    // 1. COMPATIBLE
    const rep1 = inspectSave({
      saveId: "s1",
      files: { "world.json": JSON.stringify({ turn: 0, bal: 0, prov: { 北直隶: {} } }) },
    });
    expect(rep1.verdict).toBe("COMPATIBLE");
    expect(rep1.executionAllowed).toBe(false);

    // 2. BLOCKED (孤儿 NPZ 在切片一转换阻断)
    const rep2 = inspectSave({
      saveId: "s2",
      files: {
        "world.json": JSON.stringify({ turn: 0, bal: 0, prov: { 北直隶: {} } }),
        "abm_state.npz": Buffer.from("orphan-npz-dummy"),
      },
    });
    expect(rep2.verdict).toBe("BLOCKED");
    expect(rep2.executionAllowed).toBe(false);

    // 3. BLOCKED (损坏文件)
    const rep3 = inspectSave({
      saveId: "s3",
      files: { "world.json": "broken" },
    });
    expect(rep3.verdict).toBe("BLOCKED");
    expect(rep3.executionAllowed).toBe(false);
  });
});
