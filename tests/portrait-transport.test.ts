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

beforeEach(() => {
  state.user = { id: owner };
});

// ───────────────────────── F2：图片不进引擎载荷 ─────────────────────────
describe("F2：图片资源不随引擎结算整包传输", () => {
  it("portraits/ 被识别为媒体，且不出现在传输载荷里", async () => {
    const f = await fixture();
    for (let i = 0; i < 3; i += 1) {
      await uploadPortrait({
        saveId: f.id, userId: owner, characterKey: f.stableId,
        bytes: png(1_600_000), outfit: `测试形象${i}`,
      });
    }
    const dir = await loadDir(db, f.id);
    // 库里确实有图片
    const media = Object.keys(dir).filter((p) => p.startsWith("portraits/"));
    expect(media).toHaveLength(3);
    expect(media.every(isMediaPath)).toBe(true);

    const payload = dirToPayload(trimForTransport(dir));
    const sentMedia = Object.keys(payload).filter((p) => p.startsWith("portraits/"));
    expect(sentMedia, "图片被塞进了引擎载荷").toEqual([]);

    // 审阅给的判据：三张 600×900 的图让真实请求约 4.89MB。这里直接量一遍。
    const wire = gzipSync(Buffer.from(JSON.stringify({ argv: ["status"], files: payload }))).length;
    expect(wire).toBeLessThan(1_000_000);
  }, 60_000);

  it("回写引擎目录时媒体完整保留（不送 ≠ 丢）", async () => {
    const f = await fixture();
    await uploadPortrait({ saveId: f.id, userId: owner, characterKey: f.stableId, bytes: png(2048) });
    const before = await loadDir(db, f.id);
    const sent = trimForTransport(before);
    expect(Object.keys(sent).some((p) => p.startsWith("portraits/"))).toBe(false);

    // 模拟引擎回传：只回它收到的东西 + 改了日志
    const returned = {
      ...sent,
      "log.md": Buffer.from("引擎写过\n"),
    };
    const merged = mergeBackups(before, returned);
    const media = Object.keys(merged).filter((p) => p.startsWith("portraits/"));
    expect(media, "媒体在合并时被丢了").toHaveLength(1);
    expect(merged[media[0]!]!.equals(before[media[0]!]!)).toBe(true);
    expect(merged["log.md"]!.toString()).toBe("引擎写过\n");
  }, 30_000);

  it("上传上限不高于平台能收的体积（4.5MB 请求体）", () => {
    // 审阅：8MB 单图的 multipart 在真实平台上进不来
    expect(MAX_PORTRAIT_BYTES).toBeLessThan(4.5 * 1024 * 1024);
    expect(MAX_PORTRAIT_BYTES).toBeGreaterThanOrEqual(1 * 1024 * 1024);
  });
});

// ───────────────────────── F3：导出/导入带图库 ─────────────────────────
describe("F3：导出再导入后图库与当前选择能恢复", () => {
  it("format=archive 往返：字节、标签、当前选择都在", async () => {
    const f = await fixture("归档源");
    const a = await uploadPortrait({ saveId: f.id, userId: owner, characterKey: f.stableId, bytes: png(1024), outfit: "朝服" });
    const b = await uploadPortrait({ saveId: f.id, userId: owner, characterKey: f.stableId, bytes: png(1024), outfit: "常服", expression: "含笑" });
    // 玩家手动选第一套
    await selectPortrait(f.id, owner, f.stableId, a.id);

    const res = await exportRoute(
      new Request(`http://t/api?format=archive`),
      { params: Promise.resolve({ id: f.id }) },
    );
    expect(res.status).toBe(200);
    const bytes = Buffer.from(await res.arrayBuffer());
    const parsed = JSON.parse(bytes.toString("utf8")) as unknown;
    expect(isArchive(parsed)).toBe(true);

    // 走真实 import 路由
    const form = new FormData();
    form.set("name", "归档导入");
    form.set("file", new File([new Uint8Array(bytes)], "a.xchao.json", { type: "application/json" }));
    const imported = await importRoute(new Request("http://t/api/import", { method: "POST", body: form }));
    const body = (await imported.json()) as {
      ok: boolean;
      data?: { id: string; portraits: number; format: string; unmapped: unknown[] };
      error?: string;
    };
    expect(body.ok, body.error ?? "").toBe(true);
    expect(body.data!.format).toBe("archive");
    expect(body.data!.portraits).toBe(2);
    expect(body.data!.unmapped).toEqual([]);

    const newId = body.data!.id;
    // 导入的是**整份 world**（org_ext 原样复制），所以人物稳定 ID 与源档相同——
    // 这正是旧 world.json 导入的既有语义。立绘必须绑到这份 world 里的 ID 上。
    const newDir = await loadDir(db, newId);
    const newWorld = JSON.parse(newDir["world.json"]!.toString("utf8")) as Record<string, any>;
    const importedExt = readOrgExt(newWorld)!;
    const newStable = importedExt.characters.find((c) => c.engineName === "苏婉诗")!.id;
    const lib = await loadPortraitLibrary(newId, owner, newStable);
    expect(lib.all, "导入后图库是空的").toHaveLength(2);
    expect(lib.current, "导入后当前选择丢了").not.toBeNull();
    expect(lib.current!.outfit).toBe("朝服");
    expect(lib.current!.source).toBe("manual");

    // 字节真的能读回来（不是只有元数据）
    const dir = await loadDir(db, newId);
    const media = Object.keys(dir).filter((p) => p.startsWith("portraits/"));
    expect(media).toHaveLength(2);
    for (const p of media) expect(dir[p]!.length).toBeGreaterThan(0);
    void b;
  }, 60_000);

  it("旧 JSON（纯 world.json）导入仍兼容，不被归档格式拦住", async () => {
    const f = await fixture("旧格式源");
    const dir = await loadDir(db, f.id);
    const worldBytes = dir["world.json"]!;

    const form = new FormData();
    form.set("name", "旧格式导入");
    form.set("file", new File([new Uint8Array(worldBytes)], "w.json", { type: "application/json" }));
    const res = await importRoute(new Request("http://t/api/import", { method: "POST", body: form }));
    const body = (await res.json()) as { ok: boolean; data?: { id: string; format: string; turn: number } };
    expect(body.ok).toBe(true);
    expect(body.data!.format).toBe("world");
    expect(body.data!.turn).toBe(1);
  }, 30_000);

  it("默认导出是完整归档，且里面的 world 与原始字节逐字节一致（sha256 可比）", async () => {
    const f = await fixture("默认导出");
    const dir = await loadDir(db, f.id);
    // 默认（不带 format）= 归档：用户点「导出」预期拿到整份存档，不是只有一半
    const res = await exportRoute(new Request("http://t/api"), { params: Promise.resolve({ id: f.id }) });
    const body = (await res.json()) as { format: string; worldBytes: string };
    expect(body.format).toBe("archive-v1");
    // 归档里的 world 是**原始字节**：解析再序列化会丢 int/float，往返 sha256 就废了
    expect(Buffer.from(body.worldBytes, "base64").equals(dir["world.json"]!)).toBe(true);

    // 显式要纯 world 时仍给纯 world（旧行为保留给「只看世界」的场合）
    const plain = await exportRoute(new Request("http://t/api?format=world"), { params: Promise.resolve({ id: f.id }) });
    const plainBytes = Buffer.from(await plain.arrayBuffer());
    expect(plainBytes.equals(dir["world.json"]!)).toBe(true);
  });
});

// ───────────────────────── F6：别名并存只选中一套 ─────────────────────────
describe("F6：姓名旧行与稳定 ID 新行并存时只选中一套", () => {
  it("旧姓名行 + 稳定 ID 新行，选手动后同一人物只有一条 selected", async () => {
    const f = await fixture("别名并存");
    // 先造「启用扩展前上传」的姓名行：直接写库模拟历史数据
    const oldId = crypto.randomUUID();
    await db.transaction(async (tx) => {
      await tx.insert(saveFile).values({
        saveId: f.id, path: `portraits/${oldId}.png`, content: png(256), size: png(256).length, sha256: "x",
      });
      await tx.insert(portrait).values({
        id: oldId, saveId: f.id,
        // 旧行只有姓名写法；character_id 是迁移回填后的规范化身份
        characterId: f.stableId, characterKey: "苏婉诗", outfit: "旧形象",
        expression: "平静", state: "常态", path: `portraits/${oldId}.png`,
        width: 600, height: 900, selected: true, source: "upload",
      });
    });
    // 再按稳定 ID 上传新行（会把它设为当前）
    const newer = await uploadPortrait({
      saveId: f.id, userId: owner, characterKey: f.stableId, bytes: png(256), outfit: "新形象",
    });

    // 关键：手动选回旧行
    await selectPortrait(f.id, owner, f.stableId, oldId);

    const rows = await db.select().from(portrait).where(eq(portrait.saveId, f.id));
    const selected = rows.filter((r) => r.selected);
    expect(selected, "同一人物留下了两条 selected").toHaveLength(1);
    expect(selected[0]!.id).toBe(oldId);

    const lib = await loadPortraitLibrary(f.id, owner, f.stableId);
    expect(lib.current?.id, "读取到的当前形象与玩家选的不一致").toBe(oldId);
    expect(lib.all).toHaveLength(2);
    void newer;
  }, 30_000);

  it("portraitKeySet 把两种写法归到同一个稳定键", async () => {
    const f = await fixture("键集合");
    const byId = await portraitKeySet(f.id, f.stableId);
    const byName = await portraitKeySet(f.id, "苏婉诗");
    expect(byId.stableKey).toBe(f.stableId);
    expect(byName.stableKey).toBe(f.stableId);
    expect(byId.keys).toContain("苏婉诗");
    expect(byName.keys).toContain(f.stableId);
  }, 30_000);

  it("AI 建议也不能让同一人物出现两条 selected（按全别名清）", async () => {
    const f = await fixture("AI 清组");
    const oldId = crypto.randomUUID();
    await db.transaction(async (tx) => {
      await tx.insert(saveFile).values({
        saveId: f.id, path: `portraits/${oldId}.png`, content: png(256), size: png(256).length, sha256: "y",
      });
      await tx.insert(portrait).values({
        id: oldId, saveId: f.id,
        // 旧行只有姓名写法；character_id 是迁移回填后的规范化身份
        characterId: f.stableId, characterKey: "苏婉诗", outfit: "旧形象",
        expression: "平静", state: "常态", path: `portraits/${oldId}.png`,
        width: 600, height: 900, selected: true, source: "upload",
      });
    });
    await uploadPortrait({
      saveId: f.id, userId: owner, characterKey: f.stableId, bytes: png(256), outfit: "新形象", select: false,
    });
    const { suggestPortraitSwitch } = await import("@/lib/portrait/store");
    await suggestPortraitSwitch(f.id, owner, f.stableId, { outfit: "新形象" });

    const rows = await db.select().from(portrait).where(eq(portrait.saveId, f.id));
    expect(rows.filter((r) => r.selected)).toHaveLength(1);
  }, 30_000);
});

// ───────────────────────── 归档格式的基本契约 ─────────────────────────
describe("归档格式", () => {
  it("exportArchive 只收有字节的行（坏引用不进归档）", async () => {
    const f = await fixture("坏引用");
    const ghost = crypto.randomUUID();
    await db.insert(portrait).values({
      id: ghost, saveId: f.id, characterId: f.stableId, characterKey: "苏婉诗", outfit: "没有字节",
      expression: "平静", state: "常态", path: `portraits/${ghost}.png`,
      width: 600, height: 900, selected: false, source: "upload",
    });
    const archive = await exportArchive(f.id, owner);
    expect(archive.portraits.some((p) => p.outfit === "没有字节")).toBe(false);
  }, 30_000);

  it("importWorld 仍只认 world.json（旧路径不变）", async () => {
    const f = await fixture("旧路径");
    const dir = await loadDir(db, f.id);
    const created = await importWorld(owner, "旧路径导入", dir["world.json"]!);
    expect(created.turn).toBe(1);
    // 旧路径不写立绘
    const rows = await db.select().from(portrait).where(eq(portrait.saveId, created.id));
    expect(rows).toHaveLength(0);
  }, 30_000);

  it("归档导入时找不到人物 → 明确报 unmapped，不静默丢", async () => {
    const f = await fixture("缺人物");
    await uploadPortrait({ saveId: f.id, userId: owner, characterKey: f.stableId, bytes: png(256) });
    const archive = await exportArchive(f.id, owner);
    expect(archive.portraits.length, "夹具里得先有一套形象").toBeGreaterThan(0);
    // 把一个条目伪造成「新档没有这个人」
    archive.portraits = archive.portraits.map((p) => ({ ...p, key: "c_nobody", engineName: "查无此人" }));
    const created = await importArchive(owner, "缺人物导入", Buffer.from(JSON.stringify(archive)), async () => "test");
    expect(created.portraits).toBe(0);
    expect(created.unmapped).toHaveLength(1);
    expect(created.unmapped[0]!.engineName).toBe("查无此人");
  }, 30_000);
});
