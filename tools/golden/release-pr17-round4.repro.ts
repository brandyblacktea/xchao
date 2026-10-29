import { eq } from "drizzle-orm";
import { execFileSync } from "node:child_process";
import { PGlite } from "@electric-sql/pglite";
import { drizzle } from "drizzle-orm/pglite";
import { migrate } from "drizzle-orm/pglite/migrator";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({
  db: null as unknown,
  user: null as { id: string } | null,
  meta: null as unknown,
}));

vi.mock("@/db", () => ({ getDb: () => state.db }));
vi.mock("@/auth/current-user", () => ({ getCurrentUser: async () => state.user }));
vi.mock("@/ai/meta", () => ({ fetchEngineMeta: async () => state.meta }));

import { appUser, save } from "@/db/schema";
import * as schema from "@/db/schema";
import { loadDir, writeDir } from "@/engine-client/dir";
import { GET as exportRoute } from "@/app/api/saves/[id]/export/route";
import { POST as importRoute } from "@/app/api/saves/import/route";
import { seedOrgExt } from "@/lib/org/seed";
import { readOrgExt } from "@/lib/org/schema";
import { isArchive } from "@/lib/portrait/archive";
import { MAX_CHUNK_BYTES, splitArchive } from "@/lib/portrait/chunks";
import { loadPortraitLibrary, uploadPortrait } from "@/lib/portrait/store";

/**
 * 审阅 R17-1：**大归档必须能从公开入口恢复**。
 *
 * 审阅的复现是两张 600×900、各 1,621,458 字节的合法 PNG（都低于单张 3 MB 上限），
 * 导出归档 4,326,826 字节 → 导入入口 4 MB 上限 → HTTP 400。
 *
 * 结论不是「上限调大点」：平台请求体 4.5 MB 是硬的，图越多单包越大。
 * 所以必须**分片**。
 *
 * 这里独立验一遍（不复用审阅脚本，因为它用 `execFileSync` 读 1.6 MB 的 PNG，
 * 会撞 Node 默认 1 MB 的 stdout 缓冲——那是脚本环境限制，不是产品行为）：
 *
 * 1. 两张合法大图 → 导出归档**大于**一次性入口上限（证明问题真实存在）；
 * 2. 走 begin → chunk × N → commit，**全部 200**；
 * 3. 恢复后的新档：图库数量、标签、人物关联、当前选择与源档一致；
 * 4. world 字节的 sha256 与源档**逐字节相同**。
 */

const client = new PGlite();
const db = drizzle(client, { schema });
let owner = "";

const ROSTER = [
  { name: "苏婉诗", post: "贵妃", org: "后宫", fac: "neiwan", fen: "贵妃", since: 0 },
  { name: "顾惜珠", post: "户部", org: "朝廷", fac: "neige", fen: "户部", since: 0 },
];

/**
 * 生成一张**可解码**的 600×900 PNG，体积约 1.6 MB。
 *
 * 为什么不用「伪造文件头 + 填充」：审阅明确要求「真实 PNG，不以伪文件头作证据」。
 * 这里用 Python 标准库写 IHDR/IDAT/IEND 并把随机像素压进去，和审阅的做法一致，
 * 但**走文件输出而不是 stdout**，避开 `execFileSync` 的缓冲上限。
 */
function bigPng(seed: number, outPath: string): Buffer {
  const code = [
    "import struct, zlib, random, sys",
    "r = random.Random(int(sys.argv[1]))",
    "raw = b''.join(b'\\x00' + r.randbytes(1800) for _ in range(900))",
    "def c(t, b): return struct.pack('>I', len(b)) + t + b + struct.pack('>I', zlib.crc32(t + b) & 0xffffffff)",
    "png = (b'\\x89PNG\\r\\n\\x1a\\n'",
    "       + c(b'IHDR', struct.pack('>IIBBBBB', 600, 900, 8, 2, 0, 0, 0))",
    "       + c(b'IDAT', zlib.compress(raw, 9))",
    "       + c(b'IEND', b''))",
    "open(sys.argv[2], 'wb').write(png)",
  ].join("\n");
  execFileSync("python3", ["-c", code, String(seed), outPath], { stdio: "ignore" });
  // 读回来交给上传（文件路径只是中转，避免把 1.6MB 塞进子进程 stdout）
  return require("node:fs").readFileSync(outPath) as Buffer;
}

beforeAll(async () => {
  state.db = db;
  state.meta = {
    roster: Object.fromEntries(ROSTER.map((r) => [r.name, r.post])),
    rosterFacs: Object.fromEntries(ROSTER.map((r) => [r.name, r.fac])),
  };
  await migrate(db, { migrationsFolder: "drizzle" });
  const [u] = await db.insert(appUser).values({ email: "r17-1@test.invalid" }).returning();
  owner = u!.id;
  state.user = { id: owner };
}, 120_000);

afterAll(async () => {
  await client.close();
});

async function fixture(name: string): Promise<{ id: string; stableId: string }> {
  const [row] = await db.insert(save).values({ userId: owner, name, rulesVersion: "test" }).returning();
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


it("审阅：三张合法图片的导出响应须符合平台缓冲载荷限制", async () => {
 const {id,stableId}=await fixture("审阅导出载荷");
 const bytes=bigPng(17,require("node:path").join(require("node:os").tmpdir(),"review-r17-payload.png"));
 for(let i=0;i<3;i++) await uploadPortrait({saveId:id,userId:owner,characterKey:stableId,bytes,outfit:`形象${i}`});
 const response=await exportRoute(new Request(`http://local/api/saves/${id}/export`),{params:Promise.resolve({id})});
 const size=(await response.arrayBuffer()).byteLength;
 console.log("缓冲导出响应字节数",size,"声明长度",response.headers.get("content-length"));
 expect(size).toBeLessThanOrEqual(4500000);
},30000);
it("审阅：同一批次并发commit只建立一份存档",async()=>{
 const name="审阅重复提交";
 const json=(body:unknown)=>new Request("http://local/api/saves/import",{method:"POST",headers:{"content-type":"application/json"},body:JSON.stringify(body)});
 const begin=await(await importRoute(json({phase:"begin",totalChunks:1,name}))).json();
 const importId=begin.data.importId;
 const form=new FormData();form.set("phase","chunk");form.set("importId",importId);form.set("index","0");form.set("file",new File([JSON.stringify({turn:1})],"chunk"));
 expect((await importRoute(new Request("http://local/api/saves/import",{method:"POST",body:form}))).status).toBe(200);
 const results=await Promise.all([importRoute(json({phase:"commit",importId})),importRoute(json({phase:"commit",importId}))]);
 const rows=await db.select().from(save).where(eq(save.name,name));
 console.log("并发commit状态",results.map(r=>r.status),"实际建档数",rows.length);
 expect(rows.length).toBe(1);
},30000);
