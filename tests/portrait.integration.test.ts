import { PGlite } from "@electric-sql/pglite";
import { drizzle } from "drizzle-orm/pglite";
import { migrate } from "drizzle-orm/pglite/migrator";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { eq } from "drizzle-orm";

const state = vi.hoisted(() => ({
  db: null as unknown,
  user: null as { id: string } | null,
  meta: null as unknown,
}));

vi.mock("@/db", () => ({ getDb: () => state.db }));
vi.mock("@/auth/current-user", () => ({ getCurrentUser: async () => state.user }));
vi.mock("@/ai/meta", () => ({ fetchEngineMeta: async () => state.meta }));

import { GET as getPortraits, POST as postPortraits } from "@/app/api/saves/[id]/portraits/route";
import { GET as getImage } from "@/app/api/saves/[id]/portraits/[portraitId]/route";
import { appUser, portrait, save, saveFile } from "@/db/schema";
import * as schema from "@/db/schema";
import { loadDir, writeDir } from "@/engine-client/dir";
import { seedOrgExt } from "@/lib/org/seed";
import { listPortraits } from "@/lib/portrait/store";

/**
 * 立绘存取（SPEC §3.9、R15）：同进程 PGlite，不依赖 dev server。
 *
 * 验的是「能不能真用」而不是「函数返回什么」：
 * - 上传 2:3 的图能进库、能读回字节；
 * - 横图/方图被拒（不是存下来再说）；
 * - 同角色同「服装×表情×状态」不能有两张；
 * - 手动切换优先于 AI；AI 只从图库选，选不到就明说；
 * - **跨用户拿不到图和字节**（图片不是公开资源）；
 * - 删图时 blob 一起删（不留孤儿）。
 */

const client = new PGlite();
const db = drizzle(client, { schema });
let owner = "";
let other = "";
let saveId = "";

const ROSTER = [
  { name: "苏婉诗", post: "贵妃", org: "后宫", fac: "neiwan", fen: "贵妃", since: 0 },
  { name: "顾惜珠", post: "户部", org: "朝廷", fac: "neige", fen: "户部", since: 0 },
];

/** 造一张指定宽高的 PNG 头（够 `readImageSize` 读，不参与解码）。 */
function png(width: number, height: number): Buffer {
  const b = Buffer.alloc(64);
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(b, 0);
  b.writeUInt32BE(13, 8);
  b.write("IHDR", 12, "ascii");
  b.writeUInt32BE(width, 16);
  b.writeUInt32BE(height, 20);
  return b;
}

beforeAll(async () => {
  state.db = db;
  state.meta = {
    roster: { 苏婉诗: "贵妃", 顾惜珠: "户部" },
    rosterFacs: { 苏婉诗: "neiwan", 顾惜珠: "neige" },
  };
  await migrate(db, { migrationsFolder: "drizzle" });
  const users = await db
    .insert(appUser)
    .values([{ email: "portrait-owner@test.invalid" }, { email: "portrait-other@test.invalid" }])
    .returning();
  owner = users[0]!.id;
  other = users[1]!.id;
  const [row] = await db.insert(save).values({ userId: owner, name: "立绘", rulesVersion: "test" }).returning();
  saveId = row!.id;
}, 60_000);

afterAll(async () => {
  await client.close();
});

beforeEach(async () => {
  state.user = { id: owner };
  await db.delete(portrait).where(eq(portrait.saveId, saveId));
  const [row] = await db.insert(save).values({ userId: owner, name: "立绘-临时", rulesVersion: "test" }).returning();
  void row;
  // 世界：启用 org_ext，两人都有稳定 ID
  const { ext } = seedOrgExt(saveId, ROSTER);
  ext.revision = 1;
  ext.enabledAtTurn = 0;
  await db.transaction((tx) =>
    writeDir(tx, saveId, {
      "world.json": Buffer.from(JSON.stringify({ turn: 1, date: "测", roster: ROSTER, org_ext: ext })),
      "log.md": Buffer.from("x\n"),
    }),
  );
});

const params = (): { params: Promise<{ id: string }> } => ({ params: Promise.resolve({ id: saveId }) });
const imageParams = (portraitId: string) => ({ params: Promise.resolve({ id: saveId, portraitId }) });

function uploadReq(fields: Record<string, string>, file: Buffer, name = "a.png"): Request {
  const form = new FormData();
  for (const [k, v] of Object.entries(fields)) form.set(k, v);
  form.set("file", new File([new Uint8Array(file)], name, { type: "image/png" }));
  return new Request("http://t/api", { method: "POST", body: form });
}

function jsonReq(body: unknown): Request {
  return new Request("http://t/api", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
}

describe("上传：2:3 才进库", () => {
  it("合规的竖向图能上传并立刻成为当前形象", async () => {
    const res = await postPortraits(uploadReq({ character: "苏婉诗", outfit: "朝服" }, png(1024, 1536)), params());
    const body = (await res.json()) as {
      ok: boolean;
      data?: { portrait: { id: string; width: number; height: number; selected: boolean; path: string } };
      error?: string;
    };
    expect(body.ok, body.error ?? "").toBe(true);
    expect(body.data!.portrait.width).toBe(1024);
    expect(body.data!.portrait.height).toBe(1536);
    expect(body.data!.portrait.selected).toBe(true);
    expect(body.data!.portrait.path).toMatch(/^portraits\/.+\.png$/);

    // 字节真的进了 blob 表
    const dir = await loadDir(db, saveId);
    expect(dir[body.data!.portrait.path]).toBeTruthy();
    expect(dir[body.data!.portrait.path]!.length).toBe(png(1024, 1536).length);
  });

  it("横图被拒，且库里一条记录都不留", async () => {
    const res = await postPortraits(uploadReq({ character: "苏婉诗" }, png(1536, 1024)), params());
    expect(res.status).toBe(400);
    const body = (await res.json()) as { error: string };
    expect(body.error).toContain("2:3");
    expect(await db.select().from(portrait).where(eq(portrait.saveId, saveId))).toHaveLength(0);
  });

  it("方图被拒", async () => {
    const res = await postPortraits(uploadReq({ character: "苏婉诗" }, png(1024, 1024)), params());
    expect(res.status).toBe(400);
  });

  it("同角色同「服装×表情×状态」不能有两张", async () => {
    await postPortraits(uploadReq({ character: "苏婉诗", outfit: "朝服", expression: "平静", state: "常态" }, png(1024, 1536)), params());
    const dupe = await postPortraits(uploadReq({ character: "苏婉诗", outfit: "朝服", expression: "平静", state: "常态" }, png(800, 1200)), params());
    expect(dupe.status).toBe(400);
    expect(((await dupe.json()) as { error: string }).error).toContain("同一组合只能一张");
  });

  it("同角色换一个标签可以再传（多形象）", async () => {
    const a = await postPortraits(uploadReq({ character: "苏婉诗", outfit: "朝服" }, png(1024, 1536)), params());
    const b = await postPortraits(uploadReq({ character: "苏婉诗", outfit: "常服", expression: "含笑" }, png(1024, 1536)), params());
    expect(((await a.json()) as { ok: boolean }).ok).toBe(true);
    expect(((await b.json()) as { ok: boolean }).ok).toBe(true);
    // 后传的成为当前形象，前一张取消选中
    const rows = await db.select().from(portrait).where(eq(portrait.saveId, saveId));
    expect(rows).toHaveLength(2);
    expect(rows.filter((r) => r.selected)).toHaveLength(1);
  });

  it("不存在的人物不给传", async () => {
    const res = await postPortraits(uploadReq({ character: "查无此人" }, png(1024, 1536)), params());
    expect(res.status).toBe(400);
    expect(((await res.json()) as { error: string }).error).toContain("没有");
  });

  it("不是图片的字节被拒（不猜尺寸）", async () => {
    const res = await postPortraits(uploadReq({ character: "苏婉诗" }, Buffer.from("not an image at all")), params());
    expect(res.status).toBe(400);
    expect(((await res.json()) as { error: string }).error).toContain("只支持");
  });
});

describe("读取：当前形象与缺图原因", () => {
  it("没有图时 current 为 null 并说明原因", async () => {
    const res = await getPortraits(new Request(`http://t/api?s=1&character=${encodeURIComponent("苏婉诗")}`), params());
    const body = (await res.json()) as { data: { library: { current: unknown; missingReason?: string } } };
    expect(body.data.library.current).toBeNull();
    expect(body.data.library.missingReason).toContain("占位");
  });

  it("读图片字节：content-type 正确、带 nosniff", async () => {
    const up = await postPortraits(uploadReq({ character: "苏婉诗" }, png(1024, 1536)), params());
    const id = ((await up.json()) as { data: { portrait: { id: string } } }).data.portrait.id;

    const res = await getImage(new Request("http://t/api"), imageParams(id));
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe("image/png");
    expect(res.headers.get("x-content-type-options")).toBe("nosniff");
    expect(res.headers.get("cache-control")).toContain("private");
    const bytes = Buffer.from(await res.arrayBuffer());
    expect(bytes.length).toBe(png(1024, 1536).length);
  });
});

describe("跨用户：图和记录都拿不到", () => {
  it("另一个用户列不到、也读不到图片字节", async () => {
    const up = await postPortraits(uploadReq({ character: "苏婉诗" }, png(1024, 1536)), params());
    const id = ((await up.json()) as { data: { portrait: { id: string } } }).data.portrait.id;

    state.user = { id: other };
    const list = await getPortraits(new Request("http://t/api"), params());
    expect(list.status).toBe(404);

    const img = await getImage(new Request("http://t/api"), imageParams(id));
    expect(img.status).toBe(404);
  });

  it("另一个用户不能上传到这个存档", async () => {
    state.user = { id: other };
    const res = await postPortraits(uploadReq({ character: "苏婉诗" }, png(1024, 1536)), params());
    expect(res.status).toBe(404);
  });
});

describe("切换：手动优先，AI 只从图库选", () => {
  async function twoPortraits(): Promise<{ a: string; b: string }> {
    const ra = await postPortraits(uploadReq({ character: "苏婉诗", outfit: "朝服" }, png(1024, 1536)), params());
    const rb = await postPortraits(uploadReq({ character: "苏婉诗", outfit: "常服", expression: "含笑" }, png(1024, 1536)), params());
    return {
      a: ((await ra.json()) as { data: { portrait: { id: string } } }).data.portrait.id,
      b: ((await rb.json()) as { data: { portrait: { id: string } } }).data.portrait.id,
    };
  }

  it("手动选回旧的：当前形象跟着变，source 记 manual", async () => {
    const { a } = await twoPortraits();
    const res = await postPortraits(jsonReq({ op: "select", character: "苏婉诗", portraitId: a }), params());
    const body = (await res.json()) as { ok: boolean; data: { library: { current: { id: string; source: string } } } };
    expect(body.ok).toBe(true);
    expect(body.data.library.current.id).toBe(a);
    expect(body.data.library.current.source).toBe("manual");
  });

  it("AI 建议：图库里有匹配就切过去", async () => {
    await twoPortraits();
    const res = await postPortraits(jsonReq({ op: "suggest", character: "苏婉诗", outfit: "朝服" }), params());
    const body = (await res.json()) as { data: { switched: boolean; library: { current: { outfit: string; source: string } } } };
    expect(body.data.switched).toBe(true);
    expect(body.data.library.current.outfit).toBe("朝服");
    expect(body.data.library.current.source).toBe("ai");
  });

  it("AI 建议：图库里没有就明说，保留当前图（不假称已换装）", async () => {
    await twoPortraits();
    const before = await getPortraits(new Request(`http://t/api?character=${encodeURIComponent("苏婉诗")}`), params());
    const beforeId = ((await before.json()) as { data: { library: { current: { id: string } } } }).data.library.current.id;

    const res = await postPortraits(jsonReq({ op: "suggest", character: "苏婉诗", outfit: "甲胄" }), params());
    const body = (await res.json()) as { data: { switched: boolean; reason?: string; library: { current: { id: string } } } };
    expect(body.data.switched).toBe(false);
    expect(body.data.reason).toContain("没有符合");
    expect(body.data.library.current.id).toBe(beforeId); // 图没变
  });

  it("手动选过之后，晚到的 AI 建议不能覆盖", async () => {
    const { a } = await twoPortraits();
    // 玩家手动选 a
    await postPortraits(jsonReq({ op: "select", character: "苏婉诗", portraitId: a }), params());
    // AI 想切到「常服」
    const res = await postPortraits(jsonReq({ op: "suggest", character: "苏婉诗", outfit: "常服" }), params());
    const body = (await res.json()) as { data: { switched: boolean; reason?: string; library: { current: { id: string } } } };
    expect(body.data.switched).toBe(false);
    expect(body.data.reason).toContain("手动");
    expect(body.data.library.current.id).toBe(a);
  });
});

describe("键规范化：上传用姓名、详情页查稳定 ID（真事故回归）", () => {
  /**
   * 真事故：上传时前端传引擎姓名「苏婉诗」，人物详情里查的是稳定 ID
   * `c_ce6dd3c0…`。两边都能查到「同一个人」，但立绘行只写了一种 key，
   * 于是**传上去了却一直显示占位符**，而数据库里明明有图。
   *
   * 修法：`resolveCharacterKey` 把两种写法都归到稳定 ID，读取时两种都匹配。
   */
  async function stableIdOf(name: string): Promise<string> {
    const { ext } = seedOrgExt(saveId, ROSTER);
    void ext;
    const dir = await loadDir(db, saveId);
    const world = JSON.parse(dir["world.json"]!.toString("utf8")) as { org_ext?: { characters: { id: string; engineName: string }[] } };
    return world.org_ext!.characters.find((c) => c.engineName === name)!.id;
  }

  it("用姓名上传，按稳定 ID 能查到同一套图", async () => {
    const up = await postPortraits(uploadReq({ character: "苏婉诗", outfit: "朝服" }, png(1024, 1536)), params());
    expect(((await up.json()) as { ok: boolean }).ok).toBe(true);

    const id = await stableIdOf("苏婉诗");
    const res = await getPortraits(
      new Request(`http://t/api?character=${encodeURIComponent(id)}`),
      params(),
    );
    const body = (await res.json()) as { data: { library: { current: { outfit: string } | null; all: unknown[] } } };
    expect(body.data.library.current, "按稳定 ID 查不到刚上传的图——就是那个「传了但显示不出来」的事故").not.toBeNull();
    expect(body.data.library.current!.outfit).toBe("朝服");
    expect(body.data.library.all).toHaveLength(1);
  });

  it("落库时归一化身份存稳定 ID（characterKey 保留原始写法作追溯）", async () => {
    await postPortraits(uploadReq({ character: "苏婉诗", outfit: "朝服" }, png(1024, 1536)), params());
    const rows = await db.select().from(portrait).where(eq(portrait.saveId, saveId));
    const id = await stableIdOf("苏婉诗");
    // 唯一性以 characterId 为准（改名、换写法都不影响）
    expect(rows[0]!.characterId).toBe(id);
    expect(rows[0]!.characterId).not.toBe("苏婉诗");
    // characterKey 只是「这一行当初是哪种写法」，按原样留痕
    expect(rows[0]!.characterKey).toBe("苏婉诗");
  });

  it("按稳定 ID 上传，按姓名也能查到（反方向同样成立）", async () => {
    const id = await stableIdOf("顾惜珠");
    const up = await postPortraits(uploadReq({ character: id, outfit: "朝服" }, png(1024, 1536)), params());
    expect(((await up.json()) as { ok: boolean }).ok).toBe(true);

    const res = await getPortraits(
      new Request(`http://t/api?character=${encodeURIComponent("顾惜珠")}`),
      params(),
    );
    const body = (await res.json()) as { data: { library: { current: unknown } } };
    expect(body.data.library.current).not.toBeNull();
  });

  it("同一个人用两种写法分别上传不会各存一份（同一组合被挡）", async () => {
    const id = await stableIdOf("苏婉诗");
    const a = await postPortraits(uploadReq({ character: "苏婉诗", outfit: "朝服" }, png(1024, 1536)), params());
    expect(((await a.json()) as { ok: boolean }).ok).toBe(true);
    const b = await postPortraits(uploadReq({ character: id, outfit: "朝服" }, png(1024, 1536)), params());
    expect(b.status).toBe(400);
    expect(((await b.json()) as { error: string }).error).toContain("同一组合只能一张");
  });

  it("切换时把两种写法都覆盖（不留一条没取消 selected 的记录）", async () => {
    const ra = await postPortraits(uploadReq({ character: "苏婉诗", outfit: "朝服" }, png(1024, 1536)), params());
    const rb = await postPortraits(uploadReq({ character: "苏婉诗", outfit: "常服" }, png(1024, 1536)), params());
    const aId = ((await ra.json()) as { data: { portrait: { id: string } } }).data.portrait.id;
    void rb;

    const id = await stableIdOf("苏婉诗");
    // 按稳定 ID 选回第一套
    const sel = await postPortraits(jsonReq({ op: "select", character: id, portraitId: aId }), params());
    expect(((await sel.json()) as { ok: boolean }).ok).toBe(true);

    const rows = await db.select().from(portrait).where(eq(portrait.saveId, saveId));
    const selected = rows.filter((r) => r.selected);
    expect(selected, "同一角色只能有一条 selected").toHaveLength(1);
    expect(selected[0]!.id).toBe(aId);
  });
});

describe("删除：blob 一起删", () => {
  it("删掉形象后记录与图片文件都没了", async () => {
    const up = await postPortraits(uploadReq({ character: "苏婉诗" }, png(1024, 1536)), params());
    const { id, path } = ((await up.json()) as { data: { portrait: { id: string; path: string } } }).data.portrait;
    expect((await loadDir(db, saveId))[path]).toBeTruthy();

    const del = await postPortraits(jsonReq({ op: "delete", portraitId: id }), params());
    expect(((await del.json()) as { ok: boolean }).ok).toBe(true);

    expect(await db.select().from(portrait).where(eq(portrait.saveId, saveId))).toHaveLength(0);
    expect((await loadDir(db, saveId))[path]).toBeUndefined();
    // save_file 里也不该留
    const files = await db.select().from(saveFile).where(eq(saveFile.saveId, saveId));
    expect(files.some((f) => f.path === path)).toBe(false);
  });
});

describe("R17-5：历史重复行不混进玩家图库", () => {
  it("默认只列 active；显式 includeDuplicates 才看得到 duplicate", async () => {
    const up = await postPortraits(uploadReq({ character: "苏婉诗", outfit: "朝服" }, png(1024, 1536)), params());
    const active = ((await up.json()) as { data: { portrait: { id: string; characterId: string } } }).data.portrait;
    await db.insert(portrait).values({
      saveId,
      characterId: active.characterId,
      characterKey: "苏婉诗",
      outfit: "朝服",
      expression: "平静",
      state: "常态",
      path: "portraits/history.png",
      width: 600,
      height: 900,
      selected: false,
      source: "upload",
      status: "duplicate",
      duplicateOf: active.id,
      duplicateReason: "R17-5:same_combo",
    });
    const normal = await listPortraits(saveId, owner);
    expect(normal).toHaveLength(1);
    expect(normal[0]!.status).toBe("active");
    const all = await listPortraits(saveId, owner, { includeDuplicates: true });
    expect(all).toHaveLength(2);
    expect(all.some((r) => r.status === "duplicate")).toBe(true);
  });
});
