import { PGlite } from "@electric-sql/pglite";
import { drizzle } from "drizzle-orm/pglite";
import { migrate } from "drizzle-orm/pglite/migrator";
import { afterAll, beforeAll, beforeEach, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({ db: null as unknown, user: null as { id: string } | null, meta: vi.fn() }));
vi.mock("@/db", () => ({ getDb: () => state.db }));
vi.mock("@/auth/current-user", () => ({ getCurrentUser: async () => state.user }));
vi.mock("@/ai/meta", () => ({ fetchEngineMeta: state.meta }));
import { GET as orgGet } from "@/app/api/saves/[id]/organization/route";
import { GET as charGet } from "@/app/api/saves/[id]/characters/[characterId]/route";
import { departmentUnits } from "@/lib/org/view";
import { roleGroup } from "@/lib/org/groups";
import { seedOrgExt } from "@/lib/org/seed";
import { readCharacter } from "@/lib/org/load";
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
beforeEach(() => { state.meta.mockReset(); state.user = { id: owner }; });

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

it("启用后全部兼任和空部门保留稳定引用，兼容主职投影不替代界面权威", async () => {
  const roster = [
    { name: "贵妃%本人", post: "贵妃", org: "后宫", fac: "neiwan" },
    { name: "贵妃%本人", post: "总裁", org: "总会", fac: "neiwan", fen: "总裁", primary: true },
  ];
  const { ext } = seedOrgExt(id, roster);
  ext.units.push({ id: "empty-unit", name: "尚膳监", kind: "inner", parentId: null, status: "active" });
  await world({ roster: [roster[1]], org_ext: ext });
  const before = { files: await db.select().from(saveFile), saves: await db.select().from(save), worlds: await db.select().from(worldState) };
  const page = await loadOrgView(id, owner);
  expect(page!.view.members.get("贵妃%本人")).toHaveLength(2);
  expect(page!.view.units.find((u) => u.id === "empty-unit")?.headcount).toBe(0);
  expect(page!.view.members.get("贵妃%本人")!.every((m) => m.characterId === ext.characters[0]!.id)).toBe(true);
  const org = await orgGet(new Request("http://local.invalid"), { params: Promise.resolve({ id }) });
  const body = await org.json();
  expect(body.data.characters[0].id).toBe(ext.characters[0]!.id);
  expect(body.data.appointments).toHaveLength(2);
  expect(body.data.units.find((u: { id: string }) => u.id === "empty-unit")).toBeTruthy();
  const route = await charGet(new Request("http://local.invalid"), { params: Promise.resolve({ id, characterId: "贵妃%本人" }) });
  expect(route.status).toBe(200);
  expect((await route.json()).data.posts).toHaveLength(2);
  expect((await readCharacter(id, owner, ext.characters[0]!.id))?.rows).toHaveLength(2);
  expect(state.meta).not.toHaveBeenCalled();
  expect({ files: await db.select().from(saveFile), saves: await db.select().from(save), worlds: await db.select().from(worldState) }).toEqual(before);
});

it("接口拒绝未知版本/坏结构，不静默退旧名册，也不写档", async () => {
  await world({ roster: [], org_ext: { schemaVersion: 999 } });
  const response = await orgGet(new Request("http://local.invalid"), { params: Promise.resolve({ id }) });
  expect(response.status).toBe(409);
  expect((await response.json()).ok).toBe(false);
});

it("组织及人物接口拒绝跨用户访问，未登录返回401", async () => {
  state.user = { id: other };
  const response = await orgGet(new Request("http://local.invalid"), { params: Promise.resolve({ id }) });
  expect(response.status).toBe(404);
  const character = await charGet(new Request("http://local.invalid"), { params: Promise.resolve({ id, characterId: "任意" }) });
  expect(character.status).toBe(404);
  state.user = null;
  expect((await orgGet(new Request("http://local.invalid"), { params: Promise.resolve({ id }) })).status).toBe(401);
});

it("技术映射后的朝廷旧岗位仍可按部门浏览并区分内廷", async () => {
  const roster = [{ name: "甲", post: "司礼监", org: "朝廷", fac: "silijian" }, { name: "乙", post: "户部", org: "朝廷", fac: "neige" }];
  await world({ roster, org_ext: seedOrgExt(id, roster).ext });
  const page = await loadOrgView(id, owner);
  const units = departmentUnits(page!.view);
  expect(units.find((u) => u.name === "司礼监")).toBeTruthy();
  expect(roleGroup(units.find((u) => u.name === "司礼监")!)).toBe("内廷");
  expect(roleGroup(units.find((u) => u.name === "户部")!)).toBe("朝廷");
});
