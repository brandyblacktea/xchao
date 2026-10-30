/**
 * 真实 PostgreSQL + 本地 Python 引擎：多图后下旨 / tick / undo 不传图库且回写不丢图。
 *
 * 用法：DATABASE_URL=postgres://…/xchao_t02_xxx npx tsx scripts/check-portrait-engine-pg.ts
 *
 * 复现口径与 _regress 相同：用 `ref/live_world.json` 起跑，关掉 ABM，接上
 * `auto.new_auto()`；三张 600×900 立绘入库后依次 act（赈灾）、tick、undo，
 * 每一步都比对 portraits/ 的路径与字节。连接串只从环境变量读，数据用独立 user
 * 级联清理。
 */

import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { eq } from "drizzle-orm";
import postgres from "postgres";
import { drizzle } from "drizzle-orm/postgres-js";
import { migrate } from "drizzle-orm/postgres-js/migrator";

import * as schema from "../src/db/schema";
import { appUser, save } from "../src/db/schema";
import { getDb } from "../src/db";
import { loadDir, writeDir } from "../src/engine-client/dir";
import { runInSave } from "../src/engine-client/run";
import { uploadPortrait } from "../src/lib/portrait/store";

const url = process.env.DATABASE_URL;
if (!url) {
  console.error("SKIP: 未设置 DATABASE_URL");
  process.exit(2);
}

const sql = postgres(url, { max: 4, prepare: false });
const db = drizzle(sql, { schema });
const tag = `r17-media-${Date.now()}`;
const userId = crypto.randomUUID();
let failures = 0;
function check(name: string, cond: boolean, detail?: unknown) {
  if (cond) console.log(`PASS ${name}`);
  else { failures += 1; console.log(`FAIL ${name}`, detail ?? ""); }
}
function media(dir: Record<string, Buffer>): Record<string, Buffer> {
  return Object.fromEntries(Object.entries(dir).filter(([p]) => p.startsWith("portraits/")));
}
function sameMedia(a: Record<string, Buffer>, b: Record<string, Buffer>): boolean {
  return Object.keys(a).length === Object.keys(b).length
    && Object.keys(a).every((p) => Boolean(b[p]) && a[p]!.equals(b[p]!));
}

try {
  await migrate(db, { migrationsFolder: "drizzle" });
  await db.insert(appUser).values({ id: userId, email: `${tag}@test.invalid` });
  const [row] = await db.insert(save).values({ userId, name: tag, rulesVersion: "test" }).returning();
  if (!row) throw new Error("save insert failed");

  const auto = JSON.parse(execFileSync("python3", ["-c", "import sys,json;sys.path.insert(0,'.');import auto;print(json.dumps(auto.new_auto(),ensure_ascii=False))"], { cwd: process.cwd() }).toString("utf8"));
  const world = JSON.parse(readFileSync("ref/live_world.json", "utf8")) as Record<string, unknown>;
  delete world["abm"];
  world["auto"] = auto;
  world["turn"] = 7;
  world["date"] = "嘉靖元年三月中旬";
  world["evn"] = 0;
  await db.transaction((tx) => writeDir(tx, row.id, {
    "world.json": Buffer.from(JSON.stringify(world)),
    "log.md": Buffer.from("原有起居注\n"),
  }));
  await db.update(save).set({ version: 1 }).where(eq(save.id, row.id));

  const pngPath = "/tmp/t02-portrait-engine.png";
  const code = [
    "import struct, zlib, random, sys",
    "r=random.Random(13)",
    "raw=b''.join(b'\\x00'+r.randbytes(1800) for _ in range(900))",
    "def c(t,b): return struct.pack('>I',len(b))+t+b+struct.pack('>I',zlib.crc32(t+b)&0xffffffff)",
    "png=b'\\x89PNG\\r\\n\\x1a\\n'+c(b'IHDR',struct.pack('>IIBBBBB',600,900,8,2,0,0,0))+c(b'IDAT',zlib.compress(raw,9))+c(b'IEND',b'')",
    "open(sys.argv[1],'wb').write(png)",
  ].join("\n");
  execFileSync("python3", ["-c", code, pngPath]);
  const png = readFileSync(pngPath);
  for (const outfit of ["朝服", "常服", "甲胄"]) {
    await uploadPortrait({ saveId: row.id, userId, characterKey: "顾惜珠", bytes: png, outfit, expression: "平静", state: "常态", select: outfit === "朝服" });
  }

  const beforeDir = await loadDir(getDb(), row.id);
  const before = media(beforeDir);
  check("入库三张立绘", Object.keys(before).length === 3, Object.keys(before).length);

  const act = await runInSave({
    saveId: row.id,
    argv: ["act", "--type", "赈灾", "--target", "浙江", "--amount", "10", "--actor", "顾惜珠", "--seed", "4"],
    kind: "act",
  });
  check("下旨成功写档", act.code === 0 && act.persisted, { code: act.code, persisted: act.persisted, stderr: act.stderr });
  check("下旨后图片字节不丢", sameMedia(before, media(await loadDir(getDb(), row.id))));

  const tick = await runInSave({ saveId: row.id, argv: ["tick"], kind: "tick" });
  check("tick 成功写档", tick.code === 0 && tick.persisted, { code: tick.code, persisted: tick.persisted, stderr: tick.stderr });
  check("tick 后图片字节不丢", sameMedia(before, media(await loadDir(getDb(), row.id))));

  const undo = await runInSave({ saveId: row.id, argv: ["undo"], kind: "admin" });
  check("undo 成功写档", undo.code === 0 && undo.persisted, { code: undo.code, persisted: undo.persisted, stderr: undo.stderr });
  check("undo 后图片字节不丢", sameMedia(before, media(await loadDir(getDb(), row.id))));
} finally {
  await sql`delete from app_user where id = ${userId}`.catch(() => undefined);
  await sql.end();
}

if (failures > 0) {
  console.error(`FAIL ${failures} 项`);
  process.exit(1);
}
console.log("PASS 多图下旨/tick/undo 媒体保全");
process.exit(0);
