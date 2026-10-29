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

describe("R17-1：大归档经分片恢复", () => {
  it("两张合法大图导出的归档超过一次性上限，但分片能完整恢复", async () => {
    const { id, stableId } = await fixture("大归档");
    const tmp = require("node:os").tmpdir();

    // 两张 600×900 的真实 PNG（约 1.62 MB，均低于单张 3 MB 上限）
    const p1 = bigPng(17, `${tmp}/r17-a.png`);
    const p2 = bigPng(29, `${tmp}/r17-b.png`);
    expect(p1.length).toBeGreaterThan(1_500_000);
    expect(p1.length).toBeLessThan(3 * 1024 * 1024);

    const a = await uploadPortrait({ saveId: id, userId: owner, characterKey: stableId, bytes: p1, outfit: "朝服", expression: "平静", state: "常态" });
    const b = await uploadPortrait({ saveId: id, userId: owner, characterKey: stableId, bytes: p2, outfit: "常服", expression: "含笑", state: "常态", select: false });

    // 当前形象是「朝服」（先传的那套）
    const srcLib = await loadPortraitLibrary(id, owner, stableId);
    expect(srcLib.current?.id).toBe(a.id);
    expect(srcLib.all).toHaveLength(2);

    const srcDir = await loadDir(db, id);
    const srcWorld = srcDir["world.json"]!;

    // ── 导出 ──
    const res = await exportRoute(new Request(`http://t/api/saves/${id}/export`), { params: Promise.resolve({ id }) });
    const archiveBytes = Buffer.from(await res.arrayBuffer());
    const ONE_SHOT_LIMIT = 4 * 1024 * 1024;
    // 这就是审阅复现的那个数：> 一次性上限
    expect(archiveBytes.length, `归档 ${archiveBytes.length} 字节，未超过一次性上限`).toBeGreaterThan(ONE_SHOT_LIMIT);

    const parsed = JSON.parse(archiveBytes.toString("utf8")) as unknown;
    expect(isArchive(parsed)).toBe(true);

    // ── 分片导入：begin → chunk × N → commit ──
    const chunks = splitArchive(archiveBytes, MAX_CHUNK_BYTES);
    expect(chunks.length).toBeGreaterThan(1);
    // 每片都在单片上限内（这才是分片的意义）
    for (const c of chunks) expect(c.length).toBeLessThanOrEqual(MAX_CHUNK_BYTES);

    const beginRes = await importRoute(new Request("http://t/api/saves/import", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ phase: "begin", totalChunks: chunks.length, name: "分片恢复" }),
    }));
    const begin = (await beginRes.json()) as { ok: boolean; data?: { importId: string }; error?: string };
    expect(begin.ok, begin.error ?? "").toBe(true);
    const importId = begin.data!.importId;

    for (let i = 0; i < chunks.length; i += 1) {
      const form = new FormData();
      form.set("phase", "chunk");
      form.set("importId", importId);
      form.set("index", String(i));
      form.set("file", new File([new Uint8Array(chunks[i]!)], `part-${i}`, { type: "application/octet-stream" }));
      const r = await importRoute(new Request("http://t/api/saves/import", { method: "POST", body: form }));
      const body = (await r.json()) as { ok: boolean; data?: { received: number; totalChunks: number }; error?: string };
      expect(body.ok, `第 ${i} 片失败：${body.error ?? ""}`).toBe(true);
      expect(body.data!.received).toBe(i + 1);
    }

    const commitRes = await importRoute(new Request("http://t/api/saves/import", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ phase: "commit", importId }),
    }));
    const commit = (await commitRes.json()) as {
      ok: boolean;
      data?: { id: string; portraits: number; unmapped: unknown[]; format: string };
      error?: string;
    };
    expect(commit.ok, commit.error ?? "").toBe(true);
    expect(commit.data!.format).toBe("archive");
    expect(commit.data!.portraits).toBe(2);
    expect(commit.data!.unmapped).toEqual([]);

    // ── 恢复后核对 ──
    const newId = commit.data!.id;
    const newDir = await loadDir(db, newId);
    // world 逐字节一致（分片拼回的就是原始归档字节）
    expect(newDir["world.json"]!.equals(srcWorld)).toBe(true);

    const newExt = readOrgExt(JSON.parse(newDir["world.json"]!.toString("utf8")) as Record<string, any>)!;
    const newStable = newExt.characters.find((c) => c.engineName === "苏婉诗")!.id;
    const newLib = await loadPortraitLibrary(newId, owner, newStable);

    expect(newLib.all, "图库数量不对").toHaveLength(2);
    expect(newLib.all.map((r) => `${r.outfit}|${r.expression}|${r.state}`).sort())
      .toEqual(["常服|含笑|常态", "朝服|平静|常态"]);
    expect(newLib.current, "当前选择丢了").not.toBeNull();
    expect(newLib.current!.outfit).toBe("朝服");
    // 源档里这条是「上传后自动成为当前」，所以 source 是 upload；
    // 要验的是**当前选择本身被保住**（选中项一致），不是 source 的字面值。
    expect(newLib.current!.source).toBe(srcLib.current!.source);

    // 图片字节真的恢复了（不只是元数据）
    for (const r of newLib.all) {
      const bytes = newDir[r.path];
      expect(bytes, `图片 ${r.path} 没恢复`).toBeTruthy();
      expect(bytes!.length).toBeGreaterThan(1_500_000);
    }
    const restored = newLib.all.map((r) => newDir[r.path]!.length).sort();
    expect(restored).toEqual([p1.length, p2.length].sort());
    void b;
  }, 180_000);

  it("分片必须按序：乱序/重复/缺片都被明确拒绝（不会拼出错字节）", async () => {
    // 用一小段合法归档当样本（内容不重要，验的是协议）
    const { id, stableId } = await fixture("分片协议");
    await uploadPortrait({ saveId: id, userId: owner, characterKey: stableId, bytes: execFileSync("python3", ["-c", [
      "import struct,zlib,sys",
      "raw=b'\\x00'*5400",
      "def c(t,b): return struct.pack('>I',len(b))+t+b+struct.pack('>I',zlib.crc32(t+b)&0xffffffff)",
      "sys.stdout.buffer.write(b'\\x89PNG\\r\\n\\x1a\\n'+c(b'IHDR',struct.pack('>IIBBBBB',600,900,8,2,0,0,0))+c(b'IDAT',zlib.compress(raw))+c(b'IEND',b''))",
    ].join("\n")]), outfit: "朝服" });
    const res = await exportRoute(new Request("http://t/api/saves/${id}/export"), { params: Promise.resolve({ id }) });
    const archive = Buffer.from(await res.arrayBuffer());

    const beginRes = await importRoute(new Request("http://t/api/saves/import", {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ phase: "begin", totalChunks: 3 }),
    }));
    const importId = ((await beginRes.json()) as { data: { importId: string } }).data.importId;

    const send = async (index: number, bytes: Buffer) => {
      const form = new FormData();
      form.set("phase", "chunk");
      form.set("importId", importId);
      form.set("index", String(index));
      form.set("file", new File([new Uint8Array(bytes)], "p", { type: "application/octet-stream" }));
      return importRoute(new Request("http://t/api/saves/import", { method: "POST", body: form }));
    };

    // 乱序：直接传第 1 片 → 拒绝
    const outOfOrder = await send(1, archive.subarray(0, 10));
    expect(outOfOrder.status).toBe(400);
    expect(((await outOfOrder.json()) as { error: string }).error).toContain("按序");

    // 缺片就 commit → 拒绝，并说明还差几片
    const earlyCommit = await importRoute(new Request("http://t/api/saves/import", {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ phase: "commit", importId }),
    }));
    expect(earlyCommit.status).toBe(400);
    expect(((await earlyCommit.json()) as { error: string }).error).toContain("分片不齐");

    // 正常传第 0 片，再重复传 → 拒绝
    expect((await send(0, archive.subarray(0, 5))).status).toBe(200);
    const dup = await send(0, archive.subarray(0, 5));
    expect(dup.status).toBe(400);
    expect(((await dup.json()) as { error: string }).error).toContain("已经收过");
  }, 120_000);
});
