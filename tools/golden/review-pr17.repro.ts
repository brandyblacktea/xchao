import { PGlite } from "@electric-sql/pglite";
import { drizzle } from "drizzle-orm/pglite";
import { migrate } from "drizzle-orm/pglite/migrator";
import { and, eq } from "drizzle-orm";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { randomBytes } from "node:crypto";
import { gzipSync } from "node:zlib";
import { execFileSync } from "node:child_process";

const state = vi.hoisted(() => ({ db: null as unknown, user: null as { id: string } | null }));
vi.mock("@/db", () => ({ getDb: () => state.db }));
vi.mock("@/auth/current-user", () => ({ getCurrentUser: async () => state.user }));

import * as schema from "@/db/schema";
import { appUser, portrait, save } from "@/db/schema";
import { loadDir, writeDir, dirToPayload } from "@/engine-client/dir";
import { trimForTransport } from "@/engine-client/run";
import { importWorld } from "@/engine-client/saves";
import { GET as exportSave } from "@/app/api/saves/[id]/export/route";
import { seedOrgExt } from "@/lib/org/seed";
import { loadPortraitLibrary, selectPortrait, uploadPortrait } from "@/lib/portrait/store";

const client = new PGlite();
const db = drizzle(client, { schema });
const roster = [{ name: "苏婉诗", post: "贵妃", org: "后宫", fac: "neiwan", fen: "贵妃" }];
let owner = "";

beforeAll(async () => {
  state.db = db;
  await migrate(db, { migrationsFolder: "drizzle" });
  const [user] = await db.insert(appUser).values({ email: "portrait-review@test.invalid" }).returning();
  owner = user!.id;
  state.user = { id: owner };
}, 30_000);
afterAll(() => client.close());

function png(bytes = 64): Buffer {
  if (bytes > 64) {
    // 标准库生成可解码的随机像素 PNG，避免用伪造文件头推断真实传输体积。
    const code = [
      "import os,struct,zlib,binascii,sys",
      "def chunk(k,v): return struct.pack('!I',len(v))+k+v+struct.pack('!I',binascii.crc32(k+v)&0xffffffff)",
      "raw=b''.join(b'\\x00'+os.urandom(600*3) for _ in range(900))",
      "sys.stdout.buffer.write(b'\\x89PNG\\r\\n\\x1a\\n'+chunk(b'IHDR',struct.pack('!IIBBBBB',600,900,8,2,0,0,0))+chunk(b'IDAT',zlib.compress(raw))+chunk(b'IEND',b''))",
    ].join("\n");
    return execFileSync("python3", ["-c", code], { maxBuffer: 8 * 1024 * 1024 });
  }
  const b = randomBytes(bytes);
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(b);
  b.writeUInt32BE(13, 8);
  b.write("IHDR", 12);
  b.writeUInt32BE(600, 16);
  b.writeUInt32BE(900, 20);
  return b;
}
async function fixture() {
  const [row] = await db.insert(save).values({ userId: owner, name: "立绘复验", rulesVersion: "review" }).returning();
  const ext = seedOrgExt(row!.id, roster).ext;
  await db.transaction(tx => writeDir(tx, row!.id, { "world.json": Buffer.from(JSON.stringify({ turn: 1, roster, org_ext: ext })) }));
  return { id: row!.id, key: ext.characters[0]!.id };
}

it("旧姓名行与稳定编号行共同存在时手动切换只选中一套", async () => {
  const f = await fixture();
  const old = await uploadPortrait({ saveId: f.id, userId: owner, characterKey: f.key, bytes: png(), outfit: "旧形象" });
  await db.update(portrait).set({ characterKey: "苏婉诗" }).where(eq(portrait.id, old.id));
  const newer = await uploadPortrait({ saveId: f.id, userId: owner, characterKey: f.key, bytes: png(), outfit: "新形象" });
  await selectPortrait(f.id, owner, f.key, old.id);
  const selected = await db.select().from(portrait).where(and(eq(portrait.saveId, f.id), eq(portrait.selected, true)));
  expect(selected.map(p => p.id)).toEqual([old.id]);
  const current = await loadPortraitLibrary(f.id, owner, f.key);
  expect(current.current?.id).toBe(old.id);
  void newer;
});

it("导出导入存档后形象库和当前选择能够恢复", async () => {
  const f = await fixture();
  await uploadPortrait({ saveId: f.id, userId: owner, characterKey: f.key, bytes: png() });
  const response = await exportSave(new Request("http://local/export"), { params: Promise.resolve({ id: f.id }) });
  const restored = await importWorld(owner, "导入立绘复验", Buffer.from(await response.arrayBuffer()));
  const library = await loadPortraitLibrary(restored.id, owner, f.key);
  expect(library.all).toHaveLength(1);
  expect(library.current).not.toBeNull();
});

it("图片资源不应随每次引擎结算整包传输", async () => {
  const f = await fixture();
  for (let i = 0; i < 3; i++) {
    await uploadPortrait({ saveId: f.id, userId: owner, characterKey: f.key, bytes: png(1700_000), outfit: `测试形象${i}` });
  }
  const payload = dirToPayload(trimForTransport(await loadDir(db, f.id)));
  const bytes = gzipSync(Buffer.from(JSON.stringify({ argv: ["status"], files: payload }))).length;
  expect(Object.keys(payload).filter(p => p.startsWith("portraits/")), `实际引擎请求 gzip 体积 ${bytes} 字节`).toEqual([]);
});
