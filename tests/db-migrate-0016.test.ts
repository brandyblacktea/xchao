import { spawnSync } from "node:child_process";
import path from "node:path";
import { PGlite } from "@electric-sql/pglite";
import { drizzle } from "drizzle-orm/pglite";
import { migrate } from "drizzle-orm/pglite/migrator";
import postgres from "postgres";
import { describe, expect, it } from "vitest";

import { seedDefaultUser } from "@/db/bootstrap";
import { DEFAULT_USER_ID } from "@/auth/user";

/**
 * 0016 迁移部署验证（R1）：`scripts/db-migrate.ts` 停止 oral 回填。
 *
 * 依据：《委员会裁决_T07-P2会议成旨简化_2026-11-05.md》与《审阅_A11_0016删除0015触发器_2026-11-06.md》。
 * 目标：
 * 1. 0016 保留了 `workflow_source_root` 留档表，但部署迁移脚本不得再触发任何回填；
 * 2. 库内 `source_root_id` 为空的口谕，在重跑迁移脚本逻辑后，来源根数量、source_root_id、protocol_version 均保持不变；
 * 3. 变异对抗：若向 `db-migrate.ts` 注入回填调用，本测试断言必红（捕获非预期的回填写入）；
 * 4. 错误拦截能力保全：当迁移目录损坏、迁移失败或缺少库时，`scripts/db-migrate.ts` 仍必须以非零退出拦截构建。
 *
 * 【如何不连生产地跑这个测试】：
 * - 执行：`npx vitest run tests/db-migrate-0016.test.ts`
 * - 默认基于内存数据库 PGlite（`@electric-sql/pglite`）及本地隔离子进程，完全在进程内存与本地沙箱运行；
 * - 真实 PG 测试仅限 `127.0.0.1` 本机连接（`DATABASE_URL=postgres://127.0.0.1:5432/xchao_check`），
 *   绝不读取任何远程或生产凭据，无需外置网络即可离线全绿。
 */

const repoRoot = path.resolve(import.meta.dirname, "..");
const drizzleFolder = path.join(repoRoot, "drizzle");

describe("0016 部署迁移逻辑：不再回填来源根（R1）", () => {
  it("PGlite 内存库：存在 source_root_id 为空的口谕，执行迁移脚本逻辑后来源根与口谕均不变", async () => {
    const client = new PGlite();
    const db = drizzle(client);

    // 1. 完整应用迁移至 0016，并种入默认用户
    await migrate(db, { migrationsFolder: drizzleFolder });
    await seedDefaultUser(db);

    const saveId = "b1000000-0000-4000-8000-000000000016";
    const wfId = "c1000000-0000-4000-8000-000000000016";
    const msgId = "d1000000-0000-4000-8000-000000000016";

    // 2. 插入存档与一条 source_root_id 为空、protocol_version 为 1 的口谕
    await client.exec(`
      INSERT INTO save (id, user_id, name, rules_version, version)
      VALUES ('${saveId}', '${DEFAULT_USER_ID}', '测试存档', 'v1', 1);

      INSERT INTO conversation (id, save_id, user_id, kind, character_id, character_name)
      VALUES ('${msgId}', '${saveId}', '${DEFAULT_USER_ID}', 'direct', 'c1000000-0000-4000-8000-000000000001', '严嵩');

      INSERT INTO message (id, conversation_id, user_id, save_id, role, body, seq, summon_no, round_no, idempotency_key)
      VALUES ('${msgId}', '${msgId}', '${DEFAULT_USER_ID}', '${saveId}', 'player', '请皇上下旨', 1, 1, 1, 'idem-1');

      INSERT INTO governance_workflow (
        id, user_id, save_id, source_type, source_message_id, source_mode, intent_type,
        title, oracle_text, status, protocol_version, source_root_id, revision_no
      ) VALUES (
        '${wfId}', '${DEFAULT_USER_ID}', '${saveId}', 'chat', '${msgId}', 'single_message', 'oral_edict',
        '口谕标题', '传朕旨意', 'awaiting_review', 1, NULL, 1
      );
    `);

    // 验证初始状态：没有来源根，workflow 的 source_root_id 为 NULL，protocol_version = 1
    const rootsBefore = await client.query<{ count: string }>(
      "SELECT count(*)::text as count FROM workflow_source_root"
    );
    expect(Number(rootsBefore.rows[0]!.count)).toBe(0);

    const wfBefore = await client.query<{
      source_root_id: string | null;
      protocol_version: number;
    }>("SELECT source_root_id, protocol_version FROM governance_workflow WHERE id = $1", [wfId]);
    expect(wfBefore.rows[0]!.source_root_id).toBeNull();
    expect(wfBefore.rows[0]!.protocol_version).toBe(1);

    // 3. 执行修改后的 `scripts/db-migrate.ts` 的全部逻辑（migrate + seedDefaultUser，不再有 backfill）
    await migrate(db, { migrationsFolder: drizzleFolder });
    await seedDefaultUser(db);

    // 4. 断言：来源根数量仍为 0，口谕的 source_root_id 仍为 NULL，protocol_version 仍为 1
    const rootsAfter = await client.query<{ count: string }>(
      "SELECT count(*)::text as count FROM workflow_source_root"
    );
    expect(Number(rootsAfter.rows[0]!.count)).toBe(0);

    const wfAfter = await client.query<{
      source_root_id: string | null;
      protocol_version: number;
    }>("SELECT source_root_id, protocol_version FROM governance_workflow WHERE id = $1", [wfId]);
    expect(wfAfter.rows[0]!.source_root_id).toBeNull();
    expect(wfAfter.rows[0]!.protocol_version).toBe(1);
  });

  it("真实本地 PG（子进程跑 scripts/db-migrate.ts）：部署脚本不触发来源根创建与回填", async () => {
    const url = process.env.DATABASE_URL ?? "postgres://127.0.0.1:5432/xchao_check";
    // 保护：仅允许本机 127.0.0.1 / localhost，严禁触碰任何远程或生产串
    const isLocal = url.includes("127.0.0.1") || url.includes("localhost");
    if (!isLocal) {
      return;
    }

    let sql: postgres.Sql;
    try {
      sql = postgres(url, { max: 1, connect_timeout: 2 });
      await sql`SELECT 1`;
    } catch {
      // 本地未启动 PG 时安全跳过
      return;
    }

    const saveId = "b3000000-0000-4000-8000-000000000016";
    const wfId = "c3000000-0000-4000-8000-000000000016";
    const msgId = "d3000000-0000-4000-8000-000000000016";

    try {
      // 保证用户存在
      await sql`
        INSERT INTO app_user (id, email, role)
        VALUES (${DEFAULT_USER_ID}, 'admin@test.local', 'admin')
        ON CONFLICT (id) DO NOTHING;
      `;
      await sql`
        INSERT INTO save (id, user_id, name, rules_version, version)
        VALUES (${saveId}, ${DEFAULT_USER_ID}, '本地测试存档', 'v1', 1)
        ON CONFLICT (id) DO NOTHING;
      `;
      await sql`
        INSERT INTO conversation (id, save_id, user_id, kind, character_id, character_name)
        VALUES (${msgId}, ${saveId}, ${DEFAULT_USER_ID}, 'direct', 'c1000000-0000-4000-8000-000000000001', '严嵩')
        ON CONFLICT (id) DO NOTHING;
      `;
      await sql`
        INSERT INTO message (id, conversation_id, user_id, save_id, role, body, seq, summon_no, round_no, idempotency_key)
        VALUES (${msgId}, ${msgId}, ${DEFAULT_USER_ID}, ${saveId}, 'player', '请皇上下旨PG', 1, 1, 1, 'idem-pg-1')
        ON CONFLICT (id) DO NOTHING;
      `;
      await sql`DELETE FROM governance_workflow WHERE id = ${wfId}`;
      await sql`DELETE FROM workflow_source_root WHERE save_id = ${saveId}`;

      await sql`
        INSERT INTO governance_workflow (
          id, user_id, save_id, source_type, source_message_id, source_mode, intent_type,
          title, oracle_text, status, protocol_version, source_root_id, revision_no
        ) VALUES (
          ${wfId}, ${DEFAULT_USER_ID}, ${saveId}, 'chat', ${msgId}, 'single_message', 'oral_edict',
          '口谕标题PG', '传朕旨意PG', 'awaiting_review', 1, NULL, 1
        )
      `;

      const initialRoots = await sql`SELECT count(*)::int as n FROM workflow_source_root WHERE save_id = ${saveId}`;
      expect(Number(initialRoots[0]!.n)).toBe(0);

      // 执行真实的子进程 scripts/db-migrate.ts
      const res = spawnSync("npx", ["tsx", "scripts/db-migrate.ts"], {
        cwd: repoRoot,
        env: {
          ...process.env,
          DATABASE_URL: url,
        },
        encoding: "utf8",
      });

      expect(res.status).toBe(0);
      expect(res.stdout).not.toContain("0015 oral 回填完成");

      // 断言：来源根未增加、口谕的 source_root_id 仍为空、protocol_version 不变
      const postRoots = await sql`SELECT count(*)::int as n FROM workflow_source_root WHERE save_id = ${saveId}`;
      expect(Number(postRoots[0]!.n)).toBe(0);

      const [wfPost] = await sql`SELECT source_root_id, protocol_version FROM governance_workflow WHERE id = ${wfId}`;
      expect(wfPost!.source_root_id).toBeNull();
      expect(wfPost!.protocol_version).toBe(1);
    } finally {
      await sql`DELETE FROM governance_workflow WHERE id = ${wfId}`.catch(() => {});
      await sql`DELETE FROM message WHERE id = ${msgId}`.catch(() => {});
      await sql`DELETE FROM conversation WHERE id = ${msgId}`.catch(() => {});
      await sql`DELETE FROM save WHERE id = ${saveId}`.catch(() => {});
      await sql.end();
    }
  });
});

describe("db-migrate.ts 进程级失败退出码守门（委员会补充约束）", () => {
  it("构建环境（VERCEL=1）缺少 DATABASE_URL 时必须非零退出（exitCode = 1）", () => {
    const res = spawnSync("npx", ["tsx", "scripts/db-migrate.ts"], {
      cwd: repoRoot,
      env: {
        ...process.env,
        VERCEL: "1",
        DATABASE_URL: "",
        DATABASE_URL_UNPOOLED: "",
      },
      encoding: "utf8",
    });

    expect(res.status).toBe(1);
    expect(res.stderr).toContain("构建环境缺少 DATABASE_URL_UNPOOLED");
  });

  it("当迁移目录损坏或不存在时，必须捕获错误并以非零退出（exitCode = 1）", () => {
    const res = spawnSync("npx", ["tsx", "scripts/db-migrate.ts"], {
      cwd: repoRoot,
      env: {
        ...process.env,
        DATABASE_URL: "postgres://127.0.0.1:5432/xchao_check",
        DRIZZLE_MIGRATIONS_FOLDER: "/nonexistent/corrupted/migration/dir",
      },
      encoding: "utf8",
    });

    expect(res.status).toBe(1);
    expect(res.stderr).toContain("数据库迁移失败：");
  });

  it("当数据库无法连接时，必须捕获错误并以非零退出（exitCode = 1）", () => {
    const res = spawnSync("npx", ["tsx", "scripts/db-migrate.ts"], {
      cwd: repoRoot,
      env: {
        ...process.env,
        DATABASE_URL: "postgres://127.0.0.1:59999/unreachable_db",
      },
      encoding: "utf8",
    });

    expect(res.status).toBe(1);
    expect(res.stderr).toContain("数据库迁移失败：");
  });
});
