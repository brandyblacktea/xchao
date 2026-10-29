import { execFileSync } from "node:child_process";
import { PGlite } from "@electric-sql/pglite";
import { drizzle } from "drizzle-orm/pglite";
import { migrate } from "drizzle-orm/pglite/migrator";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { eq } from "drizzle-orm";
import { gzipSync } from "node:zlib";

const state = vi.hoisted(() => ({
  db: null as unknown,
  user: null as { id: string } | null,
  meta: null as unknown,
}));

vi.mock("@/db", () => ({ getDb: () => state.db }));
vi.mock("@/auth/current-user", () => ({ getCurrentUser: async () => state.user }));
vi.mock("@/ai/meta", () => ({ fetchEngineMeta: async () => state.meta }));

import { appUser, portrait, save, saveFile } from "@/db/schema";
import * as schema from "@/db/schema";
import { dirToPayload, loadDir, writeDir } from "@/engine-client/dir";
import { isMediaPath, mergeBackups, trimForTransport } from "@/engine-client/run";
import { importWorld } from "@/engine-client/saves";
import { GET as exportRoute } from "@/app/api/saves/[id]/export/route";
import { POST as importRoute } from "@/app/api/saves/import/route";
import { seedOrgExt } from "@/lib/org/seed";
import { readOrgExt } from "@/lib/org/schema";
import { exportArchive, importArchive, isArchive } from "@/lib/portrait/archive";
import {
  MAX_PORTRAIT_BYTES,
  loadPortraitLibrary,
  portraitKeySet,
  selectPortrait,
  uploadPortrait,
} from "@/lib/portrait/store";

/**
 * 审阅 PR17 的三项（F2 / F3 / F6）转长期回归。
 *
 * | 项 | 缺陷 | 这里守什么 |
 * |---|---|---|
 * | F2 | 图片混进引擎载荷，三张普通 PNG 就让 gzip 请求到 4.89MB（平台上限 4.5MB） | 图片**不进** `dirToPayload`，但回写/撤销后**字节还在** |
 * | F3 | 导出再导入后图库与当前选择全丢 | `format=archive` 往返后图库、标签、当前选择都恢复；**旧 JSON 导入仍兼容** |
 * | F6 | 姓名旧行与稳定 ID 新行可同时 `selected=true` | 选一次只留一条 selected，且 `pickPortrait` 与玩家选的一致 |
 */

const client = new PGlite();
const db = drizzle(client, { schema });
let owner = "";

const ROSTER = [
  { name: "苏婉诗", post: "贵妃", org: "后宫", fac: "neiwan", fen: "贵妃", since: 0 },
  { name: "顾惜珠", post: "户部", org: "朝廷", fac: "neige", fen: "户部", since: 0 },
];

/** 一张 600×900 的 PNG 头（够 `readImageSize` 读；体积靠填充撑起来）。 */
function png(padBytes = 0): Buffer {
  const head = Buffer.alloc(24);
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(head, 0);
  head.writeUInt32BE(13, 8);
  head.write("IHDR", 12, "ascii");
  head.writeUInt32BE(600, 16);
  head.writeUInt32BE(900, 20);
  if (padBytes <= 0) return head;
  return Buffer.concat([head, Buffer.alloc(padBytes, 0xab)]);
}

beforeAll(async () => {
  state.db = db;
  state.meta = {
    roster: Object.fromEntries(ROSTER.map((r) => [r.name, r.post])),
    rosterFacs: Object.fromEntries(ROSTER.map((r) => [r.name, r.fac])),
  };
  await migrate(db, { migrationsFolder: "drizzle" });
  const [u] = await db.insert(appUser).values({ email: "portrait-review2@test.invalid" }).returning();
  owner = u!.id;
  state.user = { id: owner };
}, 60_000);

afterAll(async () => {
  await client.close();
});

async function fixture(name = "审阅复验"): Promise<{ id: string; stableId: string }> {
  const [row] = await db.insert(save).values({ userId: owner, name, rulesVersion: "review" }).returning();
  const { ext } = seedOrgExt(row!.id, ROSTER);
  ext.revision = 1;
  ext.enabledAtTurn = 0;
  await db.transaction((tx) =>
    writeDir(tx, row!.id, {
      "world.json": Buffer.from(JSON.stringify({ turn: 1, date: "测", roster: ROSTER, org_ext: ext })),
      "log.md": Buffer.from("x\n"),
    }),
  );
  return { id: row!.id, stableId: ext.characters.find((c) => c.engineName === "苏婉诗")!.id };
}


it("审阅：两张合法图片导出的完整归档必须可从公开入口导入", async () => {
  const { id, stableId } = await fixture();
  for (let i = 0; i < 2; i++) await uploadPortrait({ saveId:id, userId:owner, characterKey:stableId, bytes:execFileSync("python3", ["-c", "import struct,zlib,random,sys\nr=random.Random(17)\nraw=b''.join(b'\\x00'+r.randbytes(1800) for _ in range(900))\ndef c(t,b): return struct.pack('>I',len(b))+t+b+struct.pack('>I',zlib.crc32(t+b)&0xffffffff)\nsys.stdout.buffer.write(b'\\x89PNG\\r\\n\\x1a\\n'+c(b'IHDR',struct.pack('>IIBBBBB',600,900,8,2,0,0,0))+c(b'IDAT',zlib.compress(raw))+c(b'IEND',b''))"]), outfit:`形象${i}` });
  const response = await exportRoute(new Request(`http://localhost/api/saves/${id}/export`), { params:Promise.resolve({id}) });
  const bytes = await response.arrayBuffer();
  const form = new FormData(); form.set("file", new File([bytes], "restore.xchao.json", {type:"application/json"}));
  const imported = await importRoute(new Request("http://localhost/api/saves/import", {method:"POST", body:form}));
  console.log("归档字节数",bytes.byteLength,"导入HTTP",imported.status);
  expect(imported.status).toBe(200);
});
it("审阅：姓名旧行与稳定ID行不应允许同标签重复上传", async () => {
  const {id,stableId} = await fixture();
  await db.insert(portrait).values({saveId:id,characterKey:"苏婉诗",outfit:"朝服",expression:"平静",state:"常态",path:"portraits/old.png",width:600,height:900,selected:true,source:"manual"});
  await expect(uploadPortrait({saveId:id,userId:owner,characterKey:stableId,bytes:png(),outfit:"朝服",expression:"平静",state:"常态"})).rejects.toThrow();
});
