import { PGlite } from "@electric-sql/pglite";
import { drizzle } from "drizzle-orm/pglite";
import { migrate } from "drizzle-orm/pglite/migrator";
import { afterAll, beforeAll, beforeEach, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({ db: null as unknown, meta: vi.fn() }));
vi.mock("@/db", () => ({ getDb: () => state.db }));
vi.mock("@/ai/meta", () => ({ fetchEngineMeta: state.meta }));
import { loadOrgView } from "@/app/court/[saveId]/data";
import { appUser, save, saveFile, worldState } from "@/db/schema";
import * as schema from "@/db/schema";
import { writeDir } from "@/engine-client/dir";

const client = new PGlite();
const db = drizzle(client, { schema });
let owner: string;
let other: string;
let id: string;

beforeAll(async () => {
  state.db = db;
  await migrate(db, { migrationsFolder: "drizzle" });
  const users = await db.insert(appUser).values([{ email: "org-owner@test.invalid" }, { email: "org-other@test.invalid" }]).returning();
  owner = users[0]!.id; other = users[1]!.id;
  const [row] = await db.insert(save).values({ userId: owner, name: "组织只读", rulesVersion: "test" }).returning();
  id = row!.id;
}, 30000);
afterAll(async () => { await client.close(); });
beforeEach(() => { state.meta.mockReset(); });

async function world(value: object) {
  await db.transaction((tx) => writeDir(tx, id, {
    "world.json": Buffer.from(JSON.stringify({ turn: 7, date: "测试旬", ...value })),
    "log.md": Buffer.from("只读前的原始日志\n"),
  }));
}

it("有名册时不访问引擎，暂时断网仍可浏览且不回填默认人", async () => {
  await world({ roster: [{ name: "甲", post: "户部", org: "朝廷" }] });
  state.meta.mockRejectedValue(new Error("引擎不可用"));
  const data = await loadOrgView(id, owner);
  expect([...data!.view.members.keys()]).toEqual(["甲"]);
  expect(state.meta).not.toHaveBeenCalled();
});

it("显式空名册不请求引擎也不补默认成员", async () => {
  await world({ roster: [] });
  const data = await loadOrgView(id, owner);
  expect(data!.view.members.size).toBe(0);
  expect(state.meta).not.toHaveBeenCalled();
});

it("跨用户请求被拒绝且不读取引擎元数据", async () => {
  await expect(loadOrgView(id, other)).resolves.toBeNull();
  expect(state.meta).not.toHaveBeenCalled();
});

it("缺名册使用引擎完整归属，浏览前后文件/版本/世界投影无写入", async () => {
  await world({});
  state.meta.mockResolvedValue({ roster: { 苏婉诗: "贵妃·总会" }, rosterFacs: { 苏婉诗: "neiwan" },
    rosterDefaults: [{ name: "苏婉诗", post: "贵妃·总会", fac: "neiwan", org: "总会", fen: "总裁" }] });
  const before = { files: await db.select().from(saveFile), saves: await db.select().from(save), worlds: await db.select().from(worldState) };
  const data = await loadOrgView(id, owner);
  expect(data!.view.units.map((u) => u.name)).toEqual(["后宫", "总会"]);
  const after = { files: await db.select().from(saveFile), saves: await db.select().from(save), worlds: await db.select().from(worldState) };
  expect(after).toEqual(before);
});
