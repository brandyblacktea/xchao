import { PGlite } from "@electric-sql/pglite";
import { eq } from "drizzle-orm";
import { drizzle } from "drizzle-orm/pglite";
import { migrate } from "drizzle-orm/pglite/migrator";
import { renderToStaticMarkup } from "react-dom/server";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * 奏折箱 P1（只读）验收：
 * - API 只读 world.json 的 active[src=zou]，queued 独立计数；
 * - 跨用户/跨档 404、无 world 404、坏 JSON 500、空列表正常；
 * - 不写 save.version / save_file，不碰 memorial 表；
 * - 列表/详情服务端页面 smoke（真实 React 服务端渲染）。
 */

const state = vi.hoisted(() => ({
  db: null as unknown,
  user: null as { id: string; role?: string } | null,
}));

const notFound = vi.hoisted(() =>
  vi.fn(() => {
    throw new Error("NEXT_NOT_FOUND");
  }),
);

vi.mock("@/db", () => ({ getDb: () => state.db }));
vi.mock("@/auth/current-user", () => ({
  getCurrentUser: async () => state.user,
  requireUser: async () => state.user,
}));
vi.mock("next/navigation", () => ({
  notFound,
  redirect: vi.fn(() => {
    throw new Error("NEXT_REDIRECT");
  }),
}));

import * as schema from "@/db/schema";
import { appUser, save, saveFile } from "@/db/schema";
import { writeDir } from "@/engine-client/dir";
import { GET as getList } from "@/app/api/saves/[id]/memorials/route";
import { GET as getDetail } from "@/app/api/saves/[id]/memorials/[mid]/route";
import MemorialsPage from "@/app/court/[saveId]/memorials/page";
import MemorialDetailPage from "@/app/court/[saveId]/memorials/[mid]/page";
import { loadCourt } from "@/app/court/[saveId]/data";

const client = new PGlite();
const db = drizzle(client, { schema });
let owner = "";
let other = "";
let saveId = "";
let emptySaveId = "";
let noWorldSaveId = "";
let badJsonSaveId = "";

const world = {
  turn: 7,
  date: "嘉靖二年九月上旬",
  active: [
    {
      id: "E07",
      t: "奏·请拨银赈济浙江水灾",
      src: "zou",
      by: "顾惜珠",
      stage: "待圣裁",
      due: 6,
      t0: 5,
      kind: "灾",
      text: "请拨银赈济浙江水灾",
      plan: "act --type 赈灾 --target 浙江 --amount 10",
      piao: { who: "沈清漪", text: "拟准", t: 5 },
      pihong: { who: "魏芷凝", text: "照票拟", t: 6 },
      merged: [{ who: "秦惊鸿", text: "附议", t: 4 }],
      tag: "批红",
    },
    { id: "E08", t: "奏·宣大粮饷", src: "zou", by: "秦惊鸿", stage: "待票拟", due: 9, t0: 7, text: "请拨宣大粮饷" },
    { id: "E09", t: "奏·留中待查", src: "zou", by: "沈清漪", stage: "留中", due: 2, t0: 3, text: "留中查看" },
    { id: "E10", t: "廷议·是否开海", src: "open", k: "decide", stage: "待圣裁", by: "内阁" },
  ],
  auto: { zq: [{ who: "顾惜珠", text: "下一条顺延", t: 7 }, { who: "秦惊鸿", text: "再一条", t: 7 }] },
};

async function insertSave(files: Record<string, Buffer>): Promise<string> {
  const [row] = await db.insert(save).values({ userId: owner, name: "奏折 P1 测试档", rulesVersion: "test", version: 3 }).returning();
  await db.transaction((tx) => writeDir(tx, row!.id, files));
  return row!.id;
}

async function listRequest(id: string, status?: string): Promise<Response> {
  const url = `http://localhost/api/saves/${id}/memorials${status ? `?status=${encodeURIComponent(status)}` : ""}`;
  return getList(new Request(url), { params: Promise.resolve({ id }) });
}
async function detailRequest(id: string, mid: string): Promise<Response> {
  return getDetail(new Request(`http://localhost/api/saves/${id}/memorials/${mid}`), { params: Promise.resolve({ id, mid }) });
}
const bodyOf = async (res: Response): Promise<any> => res.json();

beforeAll(async () => {
  state.db = db;
  await migrate(db, { migrationsFolder: "drizzle" });
  const users = await db.insert(appUser).values([{ email: "memorials-owner@test.invalid" }, { email: "memorials-other@test.invalid" }]).returning();
  owner = users[0]!.id;
  other = users[1]!.id;
  saveId = await insertSave({ "world.json": Buffer.from(JSON.stringify(world)) });
  emptySaveId = await insertSave({ "world.json": Buffer.from(JSON.stringify({ ...world, active: [], auto: {} })) });
  noWorldSaveId = await insertSave({});
  badJsonSaveId = await insertSave({ "world.json": Buffer.from("{not json") });
}, 60_000);

afterAll(async () => client.close());
beforeEach(() => {
  state.user = { id: owner, role: "player" };
  notFound.mockClear();
});

describe("GET /api/saves/[id]/memorials", () => {
  it("只列 src=zou，count/pendingCount/queuedCount 分开，并给列表字段", async () => {
    const res = await listRequest(saveId);
    expect(res.status).toBe(200);
    const body = await bodyOf(res);
    expect(body.ok).toBe(true);
    expect(body.data.count).toBe(3);
    expect(body.data.pendingCount).toBe(1);
    expect(body.data.queuedCount).toBe(2);
    expect(body.data.items.map((item: any) => item.id)).toEqual(["E07", "E08", "E09"]);
    expect(body.data.items[0]).toMatchObject({
      id: "E07", title: "奏·请拨银赈济浙江水灾", author: "顾惜珠", stage: "待圣裁", due: 6, kind: "灾", source: "zou", mergedCount: 1, stageSinceTurn: 5,
    });
    expect(body.data.items.some((item: any) => item.id === "E10")).toBe(false);
  });

  it("status 只过滤 items，不改变 count/pendingCount/queuedCount", async () => {
    const body = await bodyOf(await listRequest(saveId, "待票拟"));
    expect(body.data).toMatchObject({ count: 3, pendingCount: 1, queuedCount: 2 });
    expect(body.data.items.map((item: any) => item.id)).toEqual(["E08"]);
  });

  it("空 active 正常返回空列表", async () => {
    const body = await bodyOf(await listRequest(emptySaveId));
    expect(body.data).toMatchObject({ count: 0, pendingCount: 0, queuedCount: 0, items: [] });
  });

  it("无 world 404、坏 JSON 500，均不修档", async () => {
    expect((await listRequest(noWorldSaveId)).status).toBe(404);
    const bad = await listRequest(badJsonSaveId);
    expect(bad.status).toBe(500);
    expect((await bodyOf(bad)).error).toContain("解析失败");
    const [badFile] = await db.select().from(saveFile).where(eq(saveFile.saveId, badJsonSaveId));
    expect(Buffer.from(badFile!.content).toString("utf8")).toBe("{not json");
  });

  it("跨用户/不存在存档 404", async () => {
    state.user = { id: other, role: "player" };
    expect((await listRequest(saveId)).status).toBe(404);
    state.user = { id: owner, role: "player" };
    expect((await listRequest("00000000-0000-0000-0000-000000000000")).status).toBe(404);
  });

  it("GET 不写 save.version / save_file", async () => {
    const [before] = await db.select().from(save).where(eq(save.id, saveId));
    const [beforeFile] = await db.select().from(saveFile).where(eq(saveFile.saveId, saveId));
    await listRequest(saveId);
    await detailRequest(saveId, "E07");
    const [after] = await db.select().from(save).where(eq(save.id, saveId));
    const [afterFile] = await db.select().from(saveFile).where(eq(saveFile.saveId, saveId));
    expect(after!.version).toBe(before!.version);
    expect(Buffer.from(afterFile!.content).equals(Buffer.from(beforeFile!.content))).toBe(true);
    expect(afterFile!.sha256).toBe(beforeFile!.sha256);
  });
});

describe("GET /api/saves/[id]/memorials/[mid]", () => {
  it("返回完整原始字段，不混入 open/其他折", async () => {
    const body = await bodyOf(await detailRequest(saveId, "E07"));
    expect(body.data.save).toMatchObject({ id: saveId, turn: 7 });
    expect(body.data.memorial).toMatchObject({
      id: "E07", title: "奏·请拨银赈济浙江水灾", author: "顾惜珠", stage: "待圣裁",
      text: "请拨银赈济浙江水灾", plan: "act --type 赈灾 --target 浙江 --amount 10", tag: "批红", source: "zou",
    });
    expect(body.data.memorial.piao).toEqual({ who: "沈清漪", text: "拟准", t: 5 });
    expect(body.data.memorial.pihong).toEqual({ who: "魏芷凝", text: "照票拟", t: 6 });
    expect(body.data.memorial.merged).toHaveLength(1);
  });

  it("open/不存在/跨用户 404；无 world 404；坏 JSON 500", async () => {
    expect((await detailRequest(saveId, "E10")).status).toBe(404);
    expect((await detailRequest(saveId, "E99")).status).toBe(404);
    state.user = { id: other, role: "player" };
    expect((await detailRequest(saveId, "E07")).status).toBe(404);
    state.user = { id: owner, role: "player" };
    expect((await detailRequest(noWorldSaveId, "E07")).status).toBe(404);
    expect((await detailRequest(badJsonSaveId, "E07")).status).toBe(500);
  });
});

describe("朝堂入口与页面 smoke", () => {
  it("loadCourt 提供奏折数量，queued 不混入奏折", async () => {
    const court = await loadCourt(saveId, owner);
    expect(court?.memorials).toEqual({ count: 3, pendingCount: 1, queuedCount: 2 });
  });

  it("列表页显示数量、字段和详情链接", async () => {
    const html = renderToStaticMarkup(await MemorialsPage({ params: Promise.resolve({ saveId }), searchParams: Promise.resolve({}) }));
    expect(html).toContain("奏折");
    expect(html).toContain("在办 3");
    expect(html).toContain("待圣裁 1");
    expect(html).toContain("顺延待入 2");
    expect(html).toContain("E07");
    expect(html).toContain("请拨银赈济浙江水灾");
    expect(html).toContain(`/court/${saveId}/memorials/E07`);
    expect(html).toContain("max-w-4xl");
  });

  it("详情页显示奏文、拟办、票拟、批红和并入条目", async () => {
    const html = renderToStaticMarkup(await MemorialDetailPage({ params: Promise.resolve({ saveId, mid: "E07" }) }));
    expect(html).toContain("请拨银赈济浙江水灾");
    expect(html).toContain("act --type 赈灾");
    expect(html).toContain("沈清漪");
    expect(html).toContain("魏芷凝");
    expect(html).toContain("并入条目");
    expect(html).toContain("只读核对");
  });
});
