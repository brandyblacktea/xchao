import { PGlite } from "@electric-sql/pglite";
import { drizzle } from "drizzle-orm/pglite";
import { migrate } from "drizzle-orm/pglite/migrator";
import { afterEach, describe, expect, it } from "vitest";
import { cp, mkdtemp, readFile, readdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

/**
 * 迁移 `0008` 的回填（审阅 R17-2 的数据侧）。
 *
 * 这一条**只能靠真跑迁移验**：把库停在 `0007`、塞进「姓名写法」的旧立绘行，
 * 再跑 `0008`，看 `character_id` 有没有被正确规范化。
 *
 * 为什么必须验回填：`character_id` 是新加的唯一性依据。回填错了（比如一律
 * 等于原写法），旧数据不会被「统一身份」，R17-2 那个「换写法绕过唯一性」
 * 的问题就仍然存在——而且是在**已有数据的库**上存在，全新库测不出来。
 *
 * 回填规则与 `resolveCharacterKey` 完全一致：能按 `org_ext` 映射到稳定 ID 就映射，
 * 映射不上（旧档没扩展、或人物已不在名册）保留原写法。
 */

/** 造一个只含 `0000`–`0007` 的迁移目录（用于把库停在前一版）。 */
async function migrationsUpto(prefix: number): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), "xchao-mig-"));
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

const clients: PGlite[] = [];
afterEach(async () => {
  for (const c of clients.splice(0)) await c.close();
});

/** 写一份 world.json（PGlite 的 execute 参数绑定形状与 postgres-js 不同，内联最省事）。 */
async function insertWorld(db: ReturnType<typeof drizzle>, saveId: string, json: string): Promise<void> {
  const escaped = json.replace(/'/g, "''");
  await db.execute(
    `insert into save_file (save_id, path, content, size, sha256) values ('${saveId}', 'world.json', convert_to('${escaped}', 'UTF8'), ${Buffer.byteLength(json)}, 'h')`,
  );
}

function orgExt(name: string, stableId: string) {
  return {
    schemaVersion: 1,
    revision: 1,
    units: [],
    positions: [],
    characters: [{ id: stableId, engineName: name, status: "active" }],
    appointments: [],
    powers: [],
    grants: [],
    restrictions: [],
    requirements: [],
    flowRoles: [],
    legacyBindings: [],
  };
}

describe("0008 回填 character_id", () => {
  it("姓名写法的旧行被规范化到稳定 ID；旧档（无扩展）保留姓名", async () => {
    const client = new PGlite();
    clients.push(client);
    const db = drizzle(client);

    // 1) 停在 0007，造旧数据
    await migrate(db, { migrationsFolder: await migrationsUpto(7) });
    await db.execute(`insert into app_user (id, email) values ('00000000-0000-0000-0000-000000000001', 'm8@test.invalid')`);
    await db.execute(
      `insert into save (id, user_id, name, rules_version) values
         ('11111111-1111-1111-1111-111111111111', '00000000-0000-0000-0000-000000000001', '有扩展', 'test'),
         ('22222222-2222-2222-2222-222222222222', '00000000-0000-0000-0000-000000000001', '旧档无扩展', 'test')`,
    );
    const withExt = JSON.stringify({ turn: 1, roster: [], org_ext: orgExt("苏婉诗", "c_stable") });
    const noExt = JSON.stringify({ turn: 1, roster: [{ name: "顾惜珠", post: "户部" }] });
    await insertWorld(db, "11111111-1111-1111-1111-111111111111", withExt);
    await insertWorld(db, "22222222-2222-2222-2222-222222222222", noExt);
    await db.execute(
      `insert into portrait (save_id, character_key, outfit, expression, state, path, width, height, selected, source) values
         ('11111111-1111-1111-1111-111111111111', '苏婉诗', '朝服', '平静', '常态', 'portraits/a.png', 600, 900, true,  'manual'),
         ('11111111-1111-1111-1111-111111111111', 'c_stable', '常服', '含笑', '常态', 'portraits/b.png', 600, 900, false, 'upload'),
         ('22222222-2222-2222-2222-222222222222', '顾惜珠', '朝服', '平静', '常态', 'portraits/c.png', 600, 900, true,  'manual')`,
    );

    // 2) 跑 0008
    await migrate(db, { migrationsFolder: path.join(process.cwd(), "drizzle") });

    const rows = await db.execute<{ save_id: string; character_key: string; character_id: string; outfit: string }>(
      `select save_id, character_key, character_id, outfit from portrait order by save_id, outfit`,
    );
    const byKey = rows.rows.map((r) => `${r.character_key}→${r.character_id}`);

    // 有扩展的档：两种写法都归到稳定 ID
    expect(byKey).toContain("苏婉诗→c_stable");
    expect(byKey).toContain("c_stable→c_stable");
    // 旧档无扩展：保留姓名（姓名即身份）
    expect(byKey).toContain("顾惜珠→顾惜珠");
  }, 60_000);

  it("回填后唯一约束按规范化身份生效：两种写法不能再存同一组合", async () => {
    const client = new PGlite();
    clients.push(client);
    const db = drizzle(client);

    await migrate(db, { migrationsFolder: await migrationsUpto(7) });
    await db.execute(`insert into app_user (id, email) values ('00000000-0000-0000-0000-000000000001', 'm8b@test.invalid')`);
    await db.execute(
      `insert into save (id, user_id, name, rules_version) values ('33333333-3333-3333-3333-333333333333', '00000000-0000-0000-0000-000000000001', '冲突', 'test')`,
    );
    const w = JSON.stringify({ turn: 1, roster: [], org_ext: orgExt("苏婉诗", "c_stable") });
    await insertWorld(db, "33333333-3333-3333-3333-333333333333", w);
    // 旧行：姓名写法
    await db.execute(
      `insert into portrait (save_id, character_key, outfit, expression, state, path, width, height, selected, source) values
         ('33333333-3333-3333-3333-333333333333', '苏婉诗', '朝服', '平静', '常态', 'portraits/x.png', 600, 900, true, 'manual')`,
    );

    await migrate(db, { migrationsFolder: path.join(process.cwd(), "drizzle") });

    // 回填后：旧行已归到 c_stable，所以再用稳定 ID 插同组合必须被唯一约束拒绝。
    // （不断言错误文案：PGlite 会把 cause 包一层，文案因驱动而异；要验的是「插不进去」。）
    await expect(
      db.execute(
        `insert into portrait (save_id, character_id, character_key, outfit, expression, state, path, width, height, selected, source) values
           ('33333333-3333-3333-3333-333333333333', 'c_stable', 'c_stable', '朝服', '平静', '常态', 'portraits/y.png', 600, 900, false, 'upload')`,
      ),
    ).rejects.toThrow();
  }, 60_000);
});
