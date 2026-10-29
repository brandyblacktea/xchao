/**
 * 真实 PostgreSQL 上的手动/AI 竞争验收（R17-2/F5 回归）。
 *
 * 用法：DATABASE_URL=postgres://…/xchao_t02_xxx npx tsx scripts/check-portrait-race-pg.ts
 *
 * 让“玩家手动选 B”和“AI 建议选 A”并发；手动必须胜出，且同一人物只有一条 selected。
 * 连接串只从环境变量读，测试数据按 user 级联清理。
 */

import { eq } from "drizzle-orm";
import postgres from "postgres";
import { drizzle } from "drizzle-orm/postgres-js";
import { migrate } from "drizzle-orm/postgres-js/migrator";

import * as schema from "../src/db/schema";
import { appUser, portrait, save } from "../src/db/schema";
import { writeDir } from "../src/engine-client/dir";
import { seedOrgExt } from "../src/lib/org/seed";
import { selectPortrait, suggestPortraitSwitch, uploadPortrait } from "../src/lib/portrait/store";

const url = process.env.DATABASE_URL;
if (!url) {
  console.error("SKIP: 未设置 DATABASE_URL");
  process.exit(2);
}

const sql = postgres(url, { max: 8, prepare: false });
const db = drizzle(sql, { schema });
const tag = `r17-race-${Date.now()}`;
// 用独立 user，避免测试清理误删默认用户（默认用户会级联所有存档）。
const userId = crypto.randomUUID();
let failures = 0;
function check(name: string, cond: boolean, detail?: unknown) {
  if (cond) console.log(`PASS ${name}`);
  else { failures += 1; console.log(`FAIL ${name}`, detail ?? ""); }
}

function png(width: number, height: number): Buffer {
  const b = Buffer.alloc(64);
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(b, 0);
  b.writeUInt32BE(13, 8);
  b.write("IHDR", 12, "ascii");
  b.writeUInt32BE(width, 16);
  b.writeUInt32BE(height, 20);
  return b;
}

try {
  await migrate(db, { migrationsFolder: "drizzle" });
  await db.insert(appUser).values({ id: userId, email: `${tag}@test.invalid`, displayName: "皇上", role: "admin", allowed: true }).onConflictDoNothing();
  const [row] = await db.insert(save).values({ userId, name: tag, rulesVersion: "test" }).returning();
  if (!row) throw new Error("save insert failed");
  const roster = [{ name: "苏婉诗", post: "贵妃", org: "后宫", fac: "neiwan", fen: "贵妃", since: 0 }];
  const { ext } = seedOrgExt(row.id, roster);
  ext.revision = 1;
  ext.enabledAtTurn = 0;
  await db.transaction((tx) => writeDir(tx, row.id, {
    "world.json": Buffer.from(JSON.stringify({ turn: 1, roster, org_ext: ext })),
    "log.md": Buffer.from("x\n"),
  }));
  const stable = ext.characters[0]!.id;
  const a = await uploadPortrait({ saveId: row.id, userId, characterKey: stable, bytes: png(600, 900), outfit: "甲", select: true });
  const b = await uploadPortrait({ saveId: row.id, userId, characterKey: stable, bytes: png(600, 900), outfit: "乙", select: false });

  for (let i = 0; i < 8; i += 1) {
    await Promise.all([
      selectPortrait(row.id, userId, stable, b.id),
      suggestPortraitSwitch(row.id, userId, stable, { outfit: "甲" }),
    ]);
    const rows = await db.select().from(portrait).where(eq(portrait.saveId, row.id));
    const selected = rows.filter((r) => r.selected);
    check(`第 ${i + 1} 次：只有一条 selected`, selected.length === 1, selected.map((r) => r.id));
    check(`第 ${i + 1} 次：手动 B 胜出`, selected[0]?.id === b.id && selected[0]?.source === "manual", selected[0]);
    // 复位到 A，制造下一次竞争窗口
    await selectPortrait(row.id, userId, stable, a.id);
  }
} finally {
  await sql`delete from app_user where id = ${userId}`;
  await sql.end();
}

if (failures > 0) {
  console.error(`FAIL ${failures} 项`);
  process.exit(1);
}
console.log("PASS 真实 PG 手动优先竞争");
process.exit(0);
