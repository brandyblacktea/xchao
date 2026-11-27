import { PGlite } from "@electric-sql/pglite";
import { drizzle } from "drizzle-orm/pglite";
import { migrate } from "drizzle-orm/pglite/migrator";
import { cp, mkdtemp, readFile, readdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import { isPortraitRatio } from "@/lib/portrait/core";
import {
  PORTRAIT_IDENTITY_PRE_MIGRATION_SELECT,
  PORTRAIT_IDENTITY_SELECT,
  RECOMPUTE_BEGIN,
  RECOMPUTE_END,
  loadRecomputeStatements,
  mapPortraitIdentityRows,
  planPortraitIdentity,
  readRecomputeStatements,
  type PortraitIdentityDbRow,
  type PortraitIdentityRow,
} from "../scripts/repair-portrait-identity-lib";

/**
 * R17-7：迁移、应用、只读预演/重算必须共用同一比例判据。
 *
 * 基线缺陷：旧 0008 的排序 `ORDER BY (width * 3 = height * 2) DESC` 只认精确 2:3、
 * 且不查正尺寸；应用端 `isPortraitRatio` 却是 2% 相对容差。结果同一组合里
 * 600×1000（应用判非法、但 manual/selected）会把 600×910（容差内合法）挤成
 * duplicate 隐藏起来。
 *
 * 这里真跑 PGlite + drizzle migrator 验证四件事：
 * 1. 0008 里建的 SQL 函数 `portrait_ratio_ok()` 与 `isPortraitRatio` 逐点一致
 *    （含 600×910、600×1000、恰好在 2% 边界的整数尺寸、0/负/超大值）；
 * 2. 真实迁移（0000→0007 造旧数据，再 migrate 当前 drizzle）会按应用判据选保留行；
 * 3. 已跑过旧 0008 的副本能被仓库内的重算入口恢复（重算覆盖已标 duplicate 的行），
 *    重跑幂等，且不删行、不动 save_file 字节；
 * 4. 正常 migrator 重跑修订版 0008（journal 时间已更新）同样能恢复错标副本。
 */

/** 造一个只含 `0000`–`0007` 的迁移目录（把库停在前一版，参考既有迁移测试）。 */
async function migrationsUpto(prefix: number): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), "xchao-r17-mig-"));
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

function orgExt(name: string, stableId: string) {
  return {
    schemaVersion: 1, revision: 1, units: [], positions: [],
    characters: [{ id: stableId, engineName: name, status: "active" }],
    appointments: [], powers: [], grants: [], restrictions: [], requirements: [], flowRoles: [], legacyBindings: [],
  };
}

const clients: PGlite[] = [];
afterEach(async () => {
  for (const client of clients.splice(0)) await client.close();
});

async function newClient(): Promise<PGlite> {
  const client = new PGlite();
  clients.push(client);
  return client;
}

type Db = ReturnType<typeof drizzle>;

/** 停在 0007、塞进一个存档与人物扩展，返回 saveId。 */
async function seedAt0007(db: Db, tag: string): Promise<string> {
  await migrate(db, { migrationsFolder: await migrationsUpto(7) });
  await db.execute(`insert into app_user (id, email) values ('00000000-0000-0000-0000-000000000001', '${tag}@test.invalid')`);
  const saveId = "11111111-1111-1111-1111-111111111111";
  await db.execute(`insert into save (id, user_id, name, rules_version) values
    ('${saveId}', '00000000-0000-0000-0000-000000000001', '${tag}', 'test')`);
  const world = JSON.stringify({ turn: 1, roster: [], org_ext: orgExt("苏婉诗", "c_stable") });
  const escaped = world.replace(/'/g, "''");
  await db.execute(`insert into save_file (save_id, path, content, size, sha256) values
    ('${saveId}', 'world.json', convert_to('${escaped}', 'UTF8'), ${Buffer.byteLength(world)}, 'h'),
    ('${saveId}', 'portraits/a.png', convert_to('AAAA', 'UTF8'), 4, 'a'),
    ('${saveId}', 'portraits/b.png', convert_to('BBBB', 'UTF8'), 4, 'b')`);
  return saveId;
}

/** 旧库（0007）里“同名 + 稳定 ID”冲突组：A 为 600×1000 手动选中，B 为 600×910 未选中。 */
async function seedConflictRows(db: Db, saveId: string): Promise<void> {
  await db.execute(`insert into portrait (save_id, character_key, outfit, expression, state, path, width, height, selected, source) values
    ('${saveId}', '苏婉诗', '朝服', '平静', '常态', 'portraits/a.png', 600, 1000, true, 'manual'),
    ('${saveId}', 'c_stable', '朝服', '平静', '常态', 'portraits/b.png', 600, 910, false, 'upload')`);
}

interface PortraitStateRow {
  id: string;
  character_key: string;
  character_id: string;
  path: string;
  status: string;
  selected: boolean;
  source: string;
  duplicate_of: string | null;
  /** 供 drizzle `db.execute<T>` 的 Record 约束使用 */
  [key: string]: unknown;
}

async function portraitRows(db: Db): Promise<PortraitStateRow[]> {
  const result = await db.execute<PortraitStateRow>(
    `select id, character_key, character_id, path, status, selected, source, duplicate_of from portrait order by path`,
  );
  return result.rows;
}

async function readIdentityRows(db: Db): Promise<PortraitIdentityRow[]> {
  const result = await db.execute<PortraitIdentityDbRow>(PORTRAIT_IDENTITY_SELECT);
  return mapPortraitIdentityRows(result.rows);
}

async function saveFileSnapshot(db: Db): Promise<{ path: string; size: number; sha256: string }[]> {
  const result = await db.execute<{ path: string; size: number; sha256: string }>(
    `select path, size, sha256 from save_file order by path`,
  );
  return result.rows.map((row) => ({ path: row.path, size: Number(row.size), sha256: row.sha256 }));
}

/** 模拟“旧 0008 已跑过且把 600×910 合法图错标成 duplicate”的副本状态。 */
async function markAsOld0008Misclassification(db: Db): Promise<void> {
  const rows = await portraitRows(db);
  const a = rows.find((row) => row.path === "portraits/a.png")!;
  const b = rows.find((row) => row.path === "portraits/b.png")!;
  await db.execute(
    `update portrait set status = 'duplicate', duplicate_of = '${a.id}', duplicate_reason = 'R17-5:same_combo', selected = false where id = '${b.id}'`,
  );
  await db.execute(
    `update portrait set status = 'active', duplicate_of = null, duplicate_reason = null, selected = true, source = 'manual' where id = '${a.id}'`,
  );
}

describe("R17-7 比例判据：0008 的 SQL 函数与 isPortraitRatio 逐点一致", () => {
  it("边界/非正/超大尺寸向量逐点一致（真跑迁移建函数）", async () => {
    const client = await newClient();
    const db = drizzle(client);
    await migrate(db, { migrationsFolder: path.join(process.cwd(), "drizzle") });

    const vectors: [number, number][] = [
      // 审阅给出的实际尺寸
      [600, 910], [600, 1000], [1024, 1536], [1024, 1537], [1920, 2880], [600, 900],
      // 恰好落在 2% 边界上的整数解（h=300，|3w−2h|=12=300/25）与紧邻外侧
      [204, 300], [196, 300], [203, 300], [197, 300], [205, 300], [195, 300],
      // 横图/方图/明显异常比例
      [1536, 1024], [1024, 1024], [1920, 1080], [3000, 1000], [1024, 1613],
      // 0 / 负 / 超大
      [0, 100], [100, 0], [-600, -900], [-600, 900], [600, -900],
      [204_000_000, 300_000_000], [196_000_000, 300_000_000], [205_000_000, 300_000_000],
      [3_000_000_000, 4_500_000_000], [9_007_199_254_740_991, 4_500_000_000],
    ];
    // 在若干高度上扫 2% 边界附近（含恰好在边界与越过 1 像素）
    for (const height of [300, 900, 910, 1000, 1536, 1537, 2880]) {
      const boundary = Math.floor(height / 75); // |3w−2h| ≤ h/25 对应宽度偏差 ≈ h/75
      const base = Math.round((2 * height) / 3);
      for (const delta of [-boundary - 1, -boundary, -boundary + 1, -1, 0, 1, boundary - 1, boundary, boundary + 1]) {
        const width = base + delta;
        if (width > 0) vectors.push([width, height]);
      }
    }

    const values = vectors.map(([width, height]) => `(${width}::numeric,${height}::numeric)`).join(",");
    const result = await db.execute<{ w: string; h: string; ok: boolean }>(
      `select v.w::text as w, v.h::text as h, portrait_ratio_ok(v.w, v.h) as ok from (values ${values}) as v(w,h)`,
    );
    expect(result.rows).toHaveLength(vectors.length);
    for (const row of result.rows) {
      const width = Number(row.w);
      const height = Number(row.h);
      expect(row.ok, `${row.w}×${row.h}：SQL 函数与 isPortraitRatio 必须同判`).toBe(
        isPortraitRatio({ width, height }),
      );
    }
  }, 90_000);

  it("0008 的排序只认统一函数，不再写精确 2:3 表达式；重算块可被脚本原样取出", async () => {
    const sqlText = await readFile(path.join(process.cwd(), "drizzle", "0008_ancient_thunderbird.sql"), "utf8");
    expect(sqlText).toContain("portrait_ratio_ok(width, height)");
    expect(sqlText).not.toContain("width * 3 = height * 2");
    expect(sqlText).toContain(RECOMPUTE_BEGIN);
    expect(sqlText).toContain(RECOMPUTE_END);
    const statements = readRecomputeStatements(sqlText);
    // 旧 0008 副本没有 portrait_ratio_ok()；函数必须**在重算块内**，否则
    // repair --apply 只会拿到“先删索引→重算”而缺函数，第一条 ranking 就报错。
    expect(statements[0]).toContain("CREATE OR REPLACE FUNCTION portrait_ratio_ok");
    expect(statements.some((statement) => statement.includes("portrait_ratio_ok"))).toBe(true);
    expect(statements.some((statement) => statement.includes("DROP INDEX IF EXISTS"))).toBe(true);
    expect(statements.some((statement) => statement.includes("WITH ranked AS"))).toBe(true);
    expect(statements.some((statement) => statement.includes("CREATE UNIQUE INDEX"))).toBe(true);
    expect(await loadRecomputeStatements()).toEqual(statements);
  }, 90_000);
});

describe("R17-7 真跑迁移：600×910 合法图不被 600×1000 手动旧图挤成 duplicate", () => {
  it("迁移按应用判据选保留行；重跑 0008 幂等；不删行、不动字节", async () => {
    const client = await newClient();
    const db = drizzle(client);
    const saveId = await seedAt0007(db, "ratio-mig");
    await seedConflictRows(db, saveId);
    const beforeFiles = await saveFileSnapshot(db);

    // 只读预演（0008 之前的库）：预检脚本用的同一条 SELECT 能提前算出正确保留行
    const preRows = mapPortraitIdentityRows(
      (await db.execute<PortraitIdentityDbRow>(PORTRAIT_IDENTITY_PRE_MIGRATION_SELECT)).rows,
    );
    expect(preRows.every((row) => row.characterId === "c_stable")).toBe(true);
    const prePlan = planPortraitIdentity(preRows, { mode: "pre-migration" });
    expect(prePlan.groups).toHaveLength(1);
    expect(prePlan.groups[0]!.canonical.row.path).toBe("portraits/b.png");
    expect(prePlan.demoteRows).toBe(1);
    expect(prePlan.restoreRows).toBe(0);

    await migrate(db, { migrationsFolder: path.join(process.cwd(), "drizzle") });

    const rows = await portraitRows(db);
    expect(rows).toHaveLength(2);
    const a = rows.find((row) => row.path === "portraits/a.png")!;
    const b = rows.find((row) => row.path === "portraits/b.png")!;
    expect(isPortraitRatio({ width: 600, height: 910 })).toBe(true);
    expect(isPortraitRatio({ width: 600, height: 1000 })).toBe(false);
    // 合法的那张成为可用行，选择从手动旧图转移过来
    expect(b.status).toBe("active");
    expect(b.selected).toBe(true);
    expect(b.source).toBe("manual");
    expect(a.status).toBe("duplicate");
    expect(a.selected).toBe(false);
    expect(a.duplicate_of).toBe(b.id);
    // 两行都保留、都归一到稳定 ID
    expect(a.character_id).toBe("c_stable");
    expect(b.character_id).toBe("c_stable");
    expect(await saveFileSnapshot(db)).toEqual(beforeFiles);

    // 预演/重算逻辑对迁移后的库报“无需重算”
    expect(planPortraitIdentity(await readIdentityRows(db)).groups).toEqual([]);

    // 再执行一遍整份 0008：幂等（同输入同结果）
    const sqlText = await readFile(path.join(process.cwd(), "drizzle", "0008_ancient_thunderbird.sql"), "utf8");
    for (const statement of sqlText.split("--> statement-breakpoint")) {
      if (statement.trim()) await db.execute(statement);
    }
    expect(await portraitRows(db)).toEqual(rows);
    expect(await saveFileSnapshot(db)).toEqual(beforeFiles);
  }, 90_000);
});

describe("R17-7 旧 0008 错标副本：重算入口与正常 migrator 都能恢复", () => {
  it("重算覆盖已标 duplicate 的行、幂等；正常 migrator 重跑修订版 0008 也恢复；始终不删行不改字节", async () => {
    const client = await newClient();
    const db = drizzle(client);
    const saveId = await seedAt0007(db, "ratio-repair");
    await seedConflictRows(db, saveId);
    await migrate(db, { migrationsFolder: path.join(process.cwd(), "drizzle") });

    // 模拟“已跑过旧 0008”的错误归类：600×1000 手动图 active，600×910 合法图 duplicate
    await markAsOld0008Misclassification(db);
    // 旧 0008 不会建 portrait_ratio_ok()；删掉它才能证明重算块自己带函数
    await db.execute(`drop function portrait_ratio_ok(numeric, numeric)`);
    const beforeFiles = await saveFileSnapshot(db);
    let rows = await portraitRows(db);
    const aId = rows.find((row) => row.path === "portraits/a.png")!.id;
    const bId = rows.find((row) => row.path === "portraits/b.png")!.id;
    expect(rows.find((row) => row.id === aId)!.status).toBe("active");
    expect(rows.find((row) => row.id === bId)!.status).toBe("duplicate");

    // 只读预演能看出“旧错标行将恢复”
    const preview = planPortraitIdentity(await readIdentityRows(db), { mode: "post-migration" });
    expect(preview.groups).toHaveLength(1);
    expect(preview.restoreRows).toBe(1);
    expect(preview.demoteRows).toBe(1);
    expect(preview.groups[0]!.canonical.row.id).toBe(bId);
    expect(preview.groups[0]!.restores.map((row) => row.row.id)).toEqual([bId]);

    // 复用 0008 的重算块（修复脚本 --apply 的真实路径）：事务内执行
    const statements = await loadRecomputeStatements();
    await db.transaction(async (tx) => {
      for (const statement of statements) await tx.execute(statement);
    });
    rows = await portraitRows(db);
    const restoredB = rows.find((row) => row.id === bId)!;
    const demotedA = rows.find((row) => row.id === aId)!;
    expect(restoredB.status).toBe("active");
    expect(restoredB.selected).toBe(true);
    expect(restoredB.duplicate_of).toBeNull();
    expect(demotedA.status).toBe("duplicate");
    expect(demotedA.selected).toBe(false);
    expect(demotedA.duplicate_of).toBe(bId);
    // 没有删行、没有改 save_file 字节
    expect(rows).toHaveLength(2);
    expect(await saveFileSnapshot(db)).toEqual(beforeFiles);
    // 重算块自己把旧副本缺的 SQL 函数建回来了（旧 0008 没有这个函数）
    const fn = await db.execute<{ ok: boolean }>(`select portrait_ratio_ok(600, 910) as ok`);
    expect(fn.rows[0]!.ok).toBe(true);
    // 重算后差异归零；再跑一遍仍然幂等
    expect(planPortraitIdentity(await readIdentityRows(db)).groups).toEqual([]);
    await db.transaction(async (tx) => {
      for (const statement of statements) await tx.execute(statement);
    });
    expect(await portraitRows(db)).toEqual(rows);

    // 再模拟一次旧错标，走“正常 migrator 重跑修订版 0008”的入口：
    // 旧副本的迁移记录时间戳比修订版 journal 的 when 早，drizzle 会重跑 0008。
    await markAsOld0008Misclassification(db);
    await db.execute(`drop function portrait_ratio_ok(numeric, numeric)`);
    // 模拟“旧副本停在 0008、尚未跑 0009”：把 0008 的迁移记录时间改早，并回退
    // 0009 的记录与它加的列（否则 migrator 会因 0009 记录比 0008 新而跳过 0008，
    // 直接重跑 0009 又会撞重复列）。断言不变，只把「旧副本」模拟完整。
    const journal = JSON.parse(await readFile(path.join(process.cwd(), "drizzle", "meta", "_journal.json"), "utf8")) as {
      entries: { tag: string; when: number }[];
    };
    const when0008 = journal.entries.find((entry) => entry.tag.startsWith("0008_"))!.when;
    const when0009 = journal.entries.find((entry) => entry.tag.startsWith("0009_"))!.when;
    const when0010 = journal.entries.find((entry) => entry.tag.startsWith("0010_"))!.when;
    const when0011 = journal.entries.find((entry) => entry.tag.startsWith("0011_"))?.when;
    const when0012 = journal.entries.find((entry) => entry.tag.startsWith("0012_"))?.when;
    const when0013 = journal.entries.find((entry) => entry.tag.startsWith("0013_"))?.when;
    const when0014 = journal.entries.find((entry) => entry.tag.startsWith("0014_"))?.when;
    const when0015 = journal.entries.find((entry) => entry.tag.startsWith("0015_"))?.when;
    const when0016 = journal.entries.find((entry) => entry.tag.startsWith("0016_"))?.when;
    const when0017 = journal.entries.find((entry) => entry.tag.startsWith("0017_"))?.when;
    const when0018 = journal.entries.find((entry) => entry.tag.startsWith("0018_"))?.when;
    const when0019 = journal.entries.find((entry) => entry.tag.startsWith("0019_"))?.when;
    const when0020 = journal.entries.find((entry) => entry.tag.startsWith("0020_"))?.when;
    // 回退 0009（conduct）、0010（scale 两列 + user_chat_setting）、0011（governance_workflow）、
    // 0012（voided）、0013（导演提示表/设置列）、0014（召见成谕列）、0015（P2 来源根）、0016（删除触发器）、
    // 0017（会议成旨）、0018（推进方式）、0019（隔离暂存）与 0020（持久可信来源授权），
    // 否则 migrator 会因更新的迁移记录跳过修订版 0008。
    if (when0020) {
      await db.execute(`drop table if exists version_binding_provenance`);
      await db.execute(`delete from drizzle.__drizzle_migrations where created_at = ${when0020}`);
    }
    if (when0019) {
      await db.execute(`drop table if exists state_delta_v2_file`);
      await db.execute(`drop table if exists state_delta_v2_tombstone`);
      await db.execute(`drop table if exists state_delta_v2_chunk`);
      await db.execute(`drop table if exists state_delta_v2_session`);
      await db.execute(`drop table if exists state_delta_v2_quota`);
      await db.execute(`delete from drizzle.__drizzle_migrations where created_at = ${when0019}`);
    }
    if (when0018) {
      await db.execute(`drop index if exists "save_background_cron_idx"`);
      await db.execute(`alter table "save" drop constraint if exists "save_advance_mode_check"`);
      await db.execute(`alter table "save" drop column if exists "advance_mode"`);
      await db.execute(`delete from drizzle.__drizzle_migrations where created_at = ${when0018}`);
    }
    if (when0017) {
      await db.execute(`delete from drizzle.__drizzle_migrations where created_at = ${when0017}`);
    }
    if (when0016) {
      await db.execute(`delete from drizzle.__drizzle_migrations where created_at = ${when0016}`);
    }
    if (when0015) {
      // 0015 给 governance_workflow 加了列、约束与触发器；把 0015 对象撤干净，
      // 下面 0011 的 drop table 才不会漏对象。
      await db.execute(`alter table public.governance_workflow drop constraint if exists governance_workflow_source_root_id_workflow_source_root_id_fk`);
      await db.execute(`alter table public.governance_workflow drop constraint if exists governance_workflow_parent_workflow_id_governance_workflow_id_fk`);
      await db.execute(`alter table public.governance_workflow drop constraint if exists governance_workflow_root_workflow_id_governance_workflow_id_fk`);
      await db.execute(`drop table if exists workflow_source_root cascade`);
      await db.execute(`delete from drizzle.__drizzle_migrations where created_at = ${when0015}`);
    }
    if (when0014) {
      await db.execute(`delete from drizzle.__drizzle_migrations where created_at = ${when0014}`);
    }
    if (when0013) {
      await db.execute(`drop table if exists director_note`);
      await db.execute(`delete from drizzle.__drizzle_migrations where created_at = ${when0013}`);
    }
    if (when0012) {
      await db.execute(`delete from drizzle.__drizzle_migrations where created_at = ${when0012}`);
    }
    if (when0011) {
      await db.execute(`drop table if exists governance_workflow`);
      await db.execute(`delete from drizzle.__drizzle_migrations where created_at = ${when0011}`);
    }
    await db.execute(`alter table npc_card drop column conduct`);
    await db.execute(`alter table npc_card drop column scale_note`);
    await db.execute(`alter table npc_card drop column scale`);
    await db.execute(`drop table user_chat_setting`);
    await db.execute(`delete from drizzle.__drizzle_migrations where created_at = ${when0010}`);
    await db.execute(`delete from drizzle.__drizzle_migrations where created_at = ${when0009}`);
    await db.execute(
      `update drizzle.__drizzle_migrations set created_at = ${1793246130780} where created_at = ${when0008}`,
    );
    await migrate(db, { migrationsFolder: path.join(process.cwd(), "drizzle") });
    rows = await portraitRows(db);
    expect(rows.find((row) => row.id === bId)!.status).toBe("active");
    expect(rows.find((row) => row.id === bId)!.selected).toBe(true);
    expect(rows.find((row) => row.id === aId)!.status).toBe("duplicate");
    expect(rows.find((row) => row.id === aId)!.duplicate_of).toBe(bId);
    expect(await saveFileSnapshot(db)).toEqual(beforeFiles);
    const fnAfterMigrate = await db.execute<{ ok: boolean }>(`select portrait_ratio_ok(600, 1000) as ok`);
    expect(fnAfterMigrate.rows[0]!.ok).toBe(false);
    const applied = await db.execute<{ count: number }>(
      `select count(*)::int as count from drizzle.__drizzle_migrations where created_at = ${when0008}`,
    );
    expect(applied.rows[0]!.count).toBeGreaterThanOrEqual(1);
  }, 90_000);
});

describe("R17-7 重算计划：只读预演与目标状态（纯函数）", () => {
  function identityRow(over: Partial<PortraitIdentityRow> & { id: string }): PortraitIdentityRow {
    return {
      saveId: "s1",
      characterId: "c_su",
      characterKey: "c_su",
      outfit: "朝服",
      expression: "平静",
      state: "常态",
      path: `portraits/${over.id}.png`,
      width: 600,
      height: 900,
      selected: false,
      source: "upload",
      createdAtMicros: "100",
      createdAtText: "2026-10-29 00:00:00.0001+00",
      status: "active",
      duplicateOf: null,
      duplicateReason: null,
      size: 4,
      sha256: "h",
      ...over,
    };
  }

  it("迁移前：同组合多行会被报成需要标 duplicate（旧行不会被误报恢复）", () => {
    const plan = planPortraitIdentity([
      identityRow({ id: "a", selected: true, source: "manual" }),
      identityRow({ id: "b", selected: true }),
    ], { mode: "pre-migration" });
    expect(plan.groups).toHaveLength(1);
    expect(plan.demoteRows).toBe(1);
    expect(plan.restoreRows).toBe(0);
    // 两行都合法时，手动选中的 a 仍优先
    expect(plan.groups[0]!.canonical.row.id).toBe("a");
  });

  it("旧 0008 错标：合法行是 duplicate 时计划里出现“恢复 active”，非法手动行被降级", () => {
    const plan = planPortraitIdentity([
      identityRow({ id: "a", width: 600, height: 1000, selected: true, source: "manual" }),
      identityRow({ id: "b", width: 600, height: 910, selected: false, status: "duplicate", duplicateOf: "a", duplicateReason: "R17-5:same_combo" }),
    ], { mode: "post-migration" });
    expect(plan.groups).toHaveLength(1);
    const group = plan.groups[0]!;
    expect(group.canonical.row.id).toBe("b");
    expect(group.selectionTransferred).toBe(true);
    expect(group.restores.map((row) => row.row.id)).toEqual(["b"]);
    expect(group.demotes.map((row) => row.row.id)).toEqual(["a"]);
  });

  it("保留行被删后留下的单行 duplicate 会恢复为 active；已正确的重复组不再报冲突", () => {
    const restored = planPortraitIdentity([
      identityRow({ id: "a", status: "duplicate", duplicateOf: "gone", duplicateReason: "R17-5:same_combo" }),
    ], { mode: "post-migration" });
    expect(restored.groups).toHaveLength(1);
    expect(restored.restoreRows).toBe(1);

    const settled = planPortraitIdentity([
      identityRow({ id: "a", selected: true, source: "manual" }),
      identityRow({ id: "b", status: "duplicate", duplicateOf: "a", duplicateReason: "R17-5:same_combo" }),
    ], { mode: "post-migration" });
    expect(settled.groups).toEqual([]);
    expect(settled.duplicateGroups).toBe(1);
  });
});
