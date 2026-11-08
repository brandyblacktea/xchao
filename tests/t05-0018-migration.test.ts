import { PGlite } from "@electric-sql/pglite";
import { drizzle } from "drizzle-orm/pglite";
import { migrate } from "drizzle-orm/pglite/migrator";
import { sql } from "drizzle-orm";
import { cp, mkdtemp, readFile, readdir, writeFile } from "node:fs/promises";
import { readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import { describe, expect, it } from "vitest";

/** 造一个只含 0000–prefix 的临时迁移目录 */
async function migrationsUpto(prefix: number): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), "xchao-t05-0018-mig-"));
  await cp(path.join(process.cwd(), "drizzle", "meta"), path.join(dir, "meta"), { recursive: true });
  for (const f of await readdir(path.join(process.cwd(), "drizzle"))) {
    const m = /^(\d{4})_.*\.sql$/.exec(f);
    if (m && Number(m[1]) <= prefix) await cp(path.join(process.cwd(), "drizzle", f), path.join(dir, f));
  }
  const journalPath = path.join(dir, "meta", "_journal.json");
  const journal = JSON.parse(await readFile(journalPath, "utf8")) as { entries: { tag: string }[] };
  journal.entries = journal.entries.filter((e) => Number(e.tag.slice(0, 4)) <= prefix);
  await writeFile(journalPath, JSON.stringify(journal));
  return dir;
}

function sha256(data: string | Buffer): string {
  return crypto.createHash("sha256").update(data).digest("hex");
}

describe("0018 迁移与 down：旧数据校验和不变与约束验证", () => {
  it("0018 up 迁移不改动既有旧数据（校验和严格一致），默认 off，约束与部分索引生效；down 干净可逆", async () => {
    // 1. 迁移到 0017
    const mig0017Dir = await migrationsUpto(17);
    const client = new PGlite();
    const db = drizzle(client);

    await migrate(db, { migrationsFolder: mig0017Dir });

    const testUserId = "00000000-0000-0000-0000-000000000001";
    const testSaveId1 = "11111111-1111-1111-1111-111111111111";
    const testSaveId2 = "22222222-2222-2222-2222-222222222222";

    await db.execute(sql`INSERT INTO app_user (id, email) VALUES (${testUserId}, 'mig0018@test.local')`);
    await db.execute(sql`
      INSERT INTO save (id, user_id, name, rules_version, version, auto_on, archived)
      VALUES
        (${testSaveId1}, ${testUserId}, '测试档1', 'rules-v1', 5, true, false),
        (${testSaveId2}, ${testUserId}, '测试档2', 'rules-v1', 10, false, true)
    `);
    await db.execute(sql`
      INSERT INTO save_file (save_id, path, content, size, sha256)
      VALUES
        (${testSaveId1}, 'world.json', '{"turn": 5}'::bytea, 11, 'hash1'),
        (${testSaveId1}, 'log.md', '# 日志1'::bytea, 8, 'hash2'),
        (${testSaveId2}, 'world.json', '{"turn": 10}'::bytea, 12, 'hash3')
    `);

    // 计算 0017 时既有表数据与文件指纹
    const beforeSaveRows = await db.execute<{
      id: string;
      user_id: string;
      name: string;
      rules_version: string;
      version: string;
      auto_on: boolean;
      archived: boolean;
    }>(sql`
      SELECT id, user_id, name, rules_version, version, auto_on, archived
      FROM save ORDER BY id
    `);
    const beforeSaveHash = sha256(JSON.stringify(beforeSaveRows.rows));

    const beforeFiles = await db.execute<{ save_id: string; path: string }>(sql`
      SELECT save_id, path FROM save_file ORDER BY save_id, path
    `);
    const beforeFilesHash = sha256(JSON.stringify(beforeFiles.rows));

    // 2. 执行 0018 up 迁移
    const upSql = readFileSync(path.join(process.cwd(), "drizzle", "0018_save_advance_mode.sql"), "utf8");
    for (const stmt of upSql.split("--> statement-breakpoint")) {
      const trimmed = stmt.trim();
      if (trimmed) await db.execute(sql.raw(trimmed));
    }

    // 3. 验证既有字段数据校验和严格不变
    const afterSaveRows = await db.execute<{
      id: string;
      user_id: string;
      name: string;
      rules_version: string;
      version: string;
      auto_on: boolean;
      archived: boolean;
      advance_mode: string;
    }>(sql`
      SELECT id, user_id, name, rules_version, version, auto_on, archived, advance_mode
      FROM save ORDER BY id
    `);
    const afterSaveHashWithoutAdvanceMode = sha256(
      JSON.stringify(
        afterSaveRows.rows.map(({ advance_mode: _, ...rest }) => rest),
      ),
    );
    expect(afterSaveHashWithoutAdvanceMode).toBe(beforeSaveHash);

    const afterFiles = await db.execute<{ save_id: string; path: string }>(sql`
      SELECT save_id, path FROM save_file ORDER BY save_id, path
    `);
    expect(sha256(JSON.stringify(afterFiles.rows))).toBe(beforeFilesHash);

    // 4. 验证新列 advance_mode 默认全为 'off'，不替旧档开启
    for (const row of afterSaveRows.rows) {
      expect(row.advance_mode).toBe("off");
    }

    // 5. 验证约束：只允许 off | lazy | background
    await db.execute(sql`UPDATE save SET advance_mode = 'lazy' WHERE id = ${testSaveId1}`);
    await db.execute(sql`UPDATE save SET advance_mode = 'background' WHERE id = ${testSaveId2}`);
    await expect(
      db.execute(sql`UPDATE save SET advance_mode = 'invalid_mode' WHERE id = ${testSaveId1}`),
    ).rejects.toThrow();

    // 6. 验证部分索引存在并仅在 (advance_mode='background' and auto_on=true and archived=false) 下匹配
    const indexRow = await db.execute<{ indexname: string; indexdef: string }>(sql`
      SELECT indexname, indexdef FROM pg_indexes
      WHERE tablename = 'save' AND indexname = 'save_background_cron_idx'
    `);
    expect(indexRow.rows.length).toBe(1);
    expect(indexRow.rows[0]!.indexdef).toContain("advance_mode");
    expect(indexRow.rows[0]!.indexdef).toContain("auto_on");
    expect(indexRow.rows[0]!.indexdef).toContain("archived");

    // 7. 执行 0018 down 迁移
    const downSql = readFileSync(path.join(process.cwd(), "drizzle", "0018_down.sql"), "utf8");
    for (const stmt of downSql.split("--> statement-breakpoint")) {
      const trimmed = stmt.trim();
      if (trimmed) await db.execute(sql.raw(trimmed));
    }

    // 验证列与索引已安全删除，原始数据完好
    const downSaveRows = await db.execute<{
      id: string;
      user_id: string;
      name: string;
      rules_version: string;
      version: string;
      auto_on: boolean;
      archived: boolean;
    }>(sql`
      SELECT id, user_id, name, rules_version, version, auto_on, archived
      FROM save ORDER BY id
    `);
    expect(sha256(JSON.stringify(downSaveRows.rows))).toBe(beforeSaveHash);

    const downIndexRow = await db.execute<{ indexname: string }>(sql`
      SELECT indexname FROM pg_indexes
      WHERE tablename = 'save' AND indexname = 'save_background_cron_idx'
    `);
    expect(downIndexRow.rows.length).toBe(0);

    await client.close();
  });
});
