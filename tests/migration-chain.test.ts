import { PGlite } from "@electric-sql/pglite";
import { sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/pglite";
import { migrate } from "drizzle-orm/pglite/migrator";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { readFileSync, readdirSync } from "node:fs";
import path from "node:path";

/**
 * 迁移链的自洽性（一次真实事故的回归网）。
 *
 * 事故形状：几条分支各自 `drizzle-kit generate`，合并时 `drizzle/meta/*_snapshot.json`
 * 被下游分支的版本覆盖——`0005` 里少了 `0004` 加的 `message.generation_*`，
 * `0006` 里连 `meeting_round.generation_*` 也没了。
 *
 * 后果不是「迁移报错」，而是**下一次 `generate` 会以为这些列不存在**，
 * 生成一堆 `ALTER TABLE … ADD COLUMN`。那些列在库里早就有，于是从零建库时
 * 直接 `column already exists` 失败——而这只有在**全新库**上才会显形，
 * 已有库跑得很正常。
 *
 * 所以这一组做三件事：
 * 1. **从零建库必须成功**（真跑一遍全部迁移）；
 * 2. 快照链首尾相接（`prevId` 对上一条的 `id`），且 `id` 不重复；
 * 3. 每条 `.sql` 里 `ADD COLUMN` 的列，必须在**之前某条迁移建表时**已存在，
 *    或者本条之前没有加过——即不许出现「同一列被 ADD 两次」。
 *
 * 第 3 条是最有用的：它直接抓「快照丢了列 → 生成重复 ADD」。
 */

const ROOT = process.cwd();
const DRIZZLE = path.join(ROOT, "drizzle");
const META = path.join(DRIZZLE, "meta");

interface Snapshot {
  id: string;
  prevId: string;
  tables: Record<string, { columns: Record<string, unknown> }>;
}

function snapshots(): { tag: string; snap: Snapshot }[] {
  const journal = JSON.parse(readFileSync(path.join(META, "_journal.json"), "utf8")) as {
    entries: { tag: string; idx: number }[];
  };
  return journal.entries.map((e) => {
    // tag 形如 `0007_petite_rocket_raccoon`；快照文件名是 `0007_snapshot.json`
    const prefix = e.tag.slice(0, 4);
    return {
      tag: e.tag,
      snap: JSON.parse(readFileSync(path.join(META, `${prefix}_snapshot.json`), "utf8")) as Snapshot,
    };
  });
}

describe("迁移链：快照首尾相接", () => {
  const list = snapshots();

  it("至少有一条迁移", () => {
    expect(list.length).toBeGreaterThan(0);
  });

  it("id 不重复", () => {
    const ids = list.map((x) => x.snap.id);
    expect(new Set(ids).size, `重复的快照 id：${ids.join(",")}`).toBe(ids.length);
  });

  it("每条的 prevId 等于上一条的 id（链不断）", () => {
    for (let i = 1; i < list.length; i += 1) {
      expect(
        list[i]!.snap.prevId,
        `${list[i]!.tag} 的 prevId 与 ${list[i - 1]!.tag} 的 id 对不上——说明快照被覆盖过`,
      ).toBe(list[i - 1]!.snap.id);
    }
  });

  it("列只增不减（后一条快照必须包含前一条的全部列）", () => {
    // 唯一例外是有意的删除；出现时要在这里显式放行并写清原因。
    const ALLOW_DROPPED: string[] = [];
    for (let i = 1; i < list.length; i += 1) {
      const before = list[i - 1]!.snap.tables;
      const after = list[i]!.snap.tables;
      for (const [table, def] of Object.entries(before)) {
        const next = after[table];
        if (!next) continue; // 整表删除：另由 ALTER/DROP 迁移负责，此处不拦
        for (const col of Object.keys(def.columns)) {
          if (Object.hasOwn(next.columns, col)) continue;
          const key = `${table}.${col}`;
          if (ALLOW_DROPPED.includes(key)) continue;
          expect.fail(
            `${list[i]!.tag} 的快照里丢了 ${key}——`
            + "合并分支时快照被覆盖过。这会让下一次 generate 重复 ADD COLUMN，"
            + "从零建库时直接失败。",
          );
        }
      }
    }
  });
});

describe("迁移链：从零建库必须成功", () => {
  const client = new PGlite();
  const db = drizzle(client);

  beforeAll(async () => {
    await migrate(db, { migrationsFolder: "drizzle" });
  }, 60_000);

  afterAll(async () => {
    await client.close();
  });

  it("全部迁移跑完后，立绘表与关键列都在", async () => {
    const cols = await db.execute<{ table_name: string; column_name: string }>(sql`
      select table_name, column_name from information_schema.columns
      where table_schema = 'public'
        and ((table_name = 'portrait')
          or (table_name = 'message' and column_name like 'generation%')
          or (table_name = 'message' and column_name = 'lease_until')
          or (table_name = 'meeting_round' and column_name like 'generation%'))
    `);
    const names = new Set(cols.rows.map((r) => `${r.table_name}.${r.column_name}`));
    for (const need of [
      "portrait.save_id",
      "portrait.character_key",
      "portrait.outfit",
      "portrait.expression",
      "portrait.state",
      "portrait.width",
      "portrait.height",
      "portrait.selected",
      "message.generation_attempt",
      "message.generation_token",
      "message.lease_until",
      "meeting_round.generation_epoch",
      "meeting_round.generation_token",
    ]) {
      expect(names.has(need), `缺列 ${need}——快照链又漂了`).toBe(true);
    }
  });

  it("迁移脚本里没有重复 ADD COLUMN", () => {
    const files = readdirSync(DRIZZLE).filter((f) => f.endsWith(".sql")).sort();
    const added = new Map<string, string>(); // "table.column" → 首次出现的文件
    for (const file of files) {
      const text = readFileSync(path.join(DRIZZLE, file), "utf8");
      // ALTER TABLE "x" ADD COLUMN "y"
      for (const m of text.matchAll(/ALTER TABLE "([^"]+)" ADD COLUMN "([^"]+)"/g)) {
        const key = `${m[1]}.${m[2]}`;
        const prev = added.get(key);
        expect(prev, `${file} 又 ADD 了一次 ${key}（${prev} 已经加过）——快照覆盖的典型症状`)
          .toBeUndefined();
        added.set(key, file);
      }
    }
  });
});

describe("迁移链：0015 down 回滚契约（迁自已清理的 t07-p2-source-root-backfill.test.ts）", () => {
  const downSql = readFileSync(path.join(DRIZZLE, "0015_down.sql"), "utf8");

  it("down 不 drop 0015 保留的 legacy 唯一索引（R1 分阶段）", () => {
    expect(downSql).not.toMatch(/DROP\s+INDEX[^;]*gov_workflow_oral_decree_unique/i);
    expect(downSql).not.toMatch(/DROP\s+INDEX[^;]*gov_workflow_summon_unique/i);
  });

  it("down 以 IF NOT EXISTS 恢复 legacy 索引（防重复的闸门在索引本身，不在 down）", () => {
    const restore = downSql
      .split("\n")
      .filter((l) => l.includes("gov_workflow_oral_decree_unique"));
    expect(restore).toHaveLength(1);
    expect(restore[0]).toMatch(/CREATE UNIQUE INDEX IF NOT EXISTS/);
  });

  it("down 清理 0015 新建对象", () => {
    for (const idx of [
      "gov_workflow_p2_active_unique",
      "gov_workflow_parent_unique",
      "gov_workflow_source_root_revision_unique",
    ]) {
      expect(downSql).toMatch(new RegExp(`DROP INDEX IF EXISTS "${idx}"`));
    }
    expect(downSql).toMatch(/DROP TABLE IF EXISTS "workflow_source_root"/);
    expect(downSql).toMatch(/DROP COLUMN IF EXISTS "source_root_id"/);
  });
});
