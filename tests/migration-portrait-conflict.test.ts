import { PGlite } from "@electric-sql/pglite";
import { drizzle } from "drizzle-orm/pglite";
import { migrate } from "drizzle-orm/pglite/migrator";
import { afterEach, describe, expect, it } from "vitest";
import { cp, mkdtemp, readFile, readdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

/**
 * R17-5：0008 遇到既有重复组合时**不删图**。
 *
 * 旧 0007 允许姓名行与稳定 ID 行有相同标签组合；0008 回填到同一 character_id 后
 * 若直接加唯一约束会报 23505。这里验修订版：
 * - 两行都保留，图片字节不动；
 * - 一行 active、一行 duplicate，duplicate_of 指向保留行；
 * - 当前选择转移到保留行；
 * - 再次执行幂等；新 active 重复组合仍被部分唯一索引拒绝。
 */

async function migrationsUpto(prefix: number): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), "xchao-mig-"));
  await cp(path.join(process.cwd(), "drizzle", "meta"), path.join(dir, "meta"), { recursive: true });
  for (const f of await readdir(path.join(process.cwd(), "drizzle"))) {
    const m = /^(\d{4})_.*\.sql$/.exec(f);
    if (m && Number(m[1]) <= prefix) await cp(path.join(process.cwd(), "drizzle", f), path.join(dir, f));
  }
  const jp = path.join(dir, "meta", "_journal.json");
  const j = JSON.parse(await readFile(jp, "utf8")) as { entries: { tag: string }[] };
  j.entries = j.entries.filter((e) => Number(e.tag.slice(0, 4)) <= prefix);
  await writeFile(jp, JSON.stringify(j));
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
  for (const c of clients.splice(0)) await c.close();
});

describe("R17-5：0008 冲突保全", () => {
  it("姓名行 + 稳定 ID 行同组合：两行与字节都保留，选择转移", async () => {
    const client = new PGlite();
    clients.push(client);
    const db = drizzle(client);
    await migrate(db, { migrationsFolder: await migrationsUpto(7) });
    await db.execute(`insert into app_user (id, email) values ('00000000-0000-0000-0000-000000000001','conflict@test.invalid')`);
    await db.execute(`insert into save (id, user_id, name, rules_version) values
      ('11111111-1111-1111-1111-111111111111','00000000-0000-0000-0000-000000000001','冲突','test')`);
    const world = JSON.stringify({ turn: 1, roster: [], org_ext: orgExt("苏婉诗", "c_stable") });
    const esc = world.replace(/'/g, "''");
    await db.execute(`insert into save_file (save_id, path, content, size, sha256) values
      ('11111111-1111-1111-1111-111111111111','world.json',convert_to('${esc}','UTF8'),${Buffer.byteLength(world)},'h'),
      ('11111111-1111-1111-1111-111111111111','portraits/a.png',convert_to('AAAA','UTF8'),4,'a'),
      ('11111111-1111-1111-1111-111111111111','portraits/b.png',convert_to('BBBB','UTF8'),4,'b')`);
    await db.execute(`insert into portrait (save_id, character_key, outfit, expression, state, path, width, height, selected, source) values
      ('11111111-1111-1111-1111-111111111111','苏婉诗','朝服','平静','常态','portraits/a.png',600,900,true,'manual'),
      ('11111111-1111-1111-1111-111111111111','c_stable','朝服','平静','常态','portraits/b.png',600,900,true,'upload')`);

    await migrate(db, { migrationsFolder: path.join(process.cwd(), "drizzle") });

    const rows = await db.execute<{
      id: string; character_key: string; character_id: string; selected: boolean;
      source: string; status: string; duplicate_of: string | null; path: string;
    }>(`select id, character_key, character_id, selected, source, status, duplicate_of, path from portrait order by path`);
    expect(rows.rows).toHaveLength(2);
    const a = rows.rows.find((r) => r.path === "portraits/a.png")!;
    const b = rows.rows.find((r) => r.path === "portraits/b.png")!;
    expect(a.status).toBe("active");
    expect(a.selected).toBe(true);
    expect(a.character_id).toBe("c_stable");
    expect(b.status).toBe("duplicate");
    expect(b.selected).toBe(false);
    expect(b.duplicate_of).toBe(a.id);
    expect(b.character_id).toBe("c_stable");

    // 字节没被删
    const files = await db.execute<{ path: string; size: number }>(`select path, size from save_file where path like 'portraits/%' order by path`);
    expect(files.rows).toEqual([
      { path: "portraits/a.png", size: 4 },
      { path: "portraits/b.png", size: 4 },
    ]);

    // 再次执行迁移 SQL：幂等
    const sqlText = await readFile(path.join(process.cwd(), "drizzle", "0008_ancient_thunderbird.sql"), "utf8");
    for (const part of sqlText.split("--> statement-breakpoint")) {
      if (part.trim()) await db.execute(part);
    }
    const again = await db.execute<{ status: string; selected: boolean }>(`select status, selected from portrait order by path`);
    expect(again.rows).toEqual([
      { status: "active", selected: true },
      { status: "duplicate", selected: false },
    ]);

    // 新 active 同组合仍被拒
    await expect(db.execute(`insert into portrait (save_id, character_id, character_key, outfit, expression, state, path, width, height, selected, source) values
      ('11111111-1111-1111-1111-111111111111','c_stable','c_stable','朝服','平静','常态','portraits/c.png',600,900,false,'upload')`))
      .rejects.toThrow();
  }, 60_000);
});
