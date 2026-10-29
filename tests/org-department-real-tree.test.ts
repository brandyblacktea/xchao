import { PGlite } from "@electric-sql/pglite";
import { drizzle } from "drizzle-orm/pglite";
import { migrate } from "drizzle-orm/pglite/migrator";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { eq } from "drizzle-orm";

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
import { readOrg } from "@/lib/org/load";
import { departmentUnits, unitKey, type OrgUnit } from "@/lib/org/view";
import { currentDepartmentOrder, departmentGroupKey, moveDepartment, moveDepartmentTo } from "@/lib/org/order";
import { saveDepartmentOrder, loadDepartmentOrders } from "@/lib/org/order-store";
import { seedOrgExt } from "@/lib/org/seed";

/**
 * R5（审阅复验，属 #16）：**真实角色页的组织节点必须还能拖动排序**。
 *
 * 缺陷原样：`departmentUnits()` 无条件给每个 unit 加 `parent`（= 自己的名字），
 * 于是 `departmentGroupKey` 把它们全判成「虚拟部门」，按 `unit:<自己的id>` 分组——
 * 每个组只有自己。真实同父级的户部(u_a)/兵部(u_b) 于是永远 `moveDepartment → null`。
 *
 * 关键区别：
 * - **真实组织节点**（`org_ext.units` 建出来的，有稳定 `id` + `parentId`）：
 *   保留自身身份，按 `parentId` 成组。→ 可移动、改名保序。
 * - **旧聚合投影**（无 `id` 的 `buildOrgView`，或 `kind === "legacy-court"`）：
 *   拆成旧部门名并加 `parent`，继续兼容。
 *
 * 测试必须走 `departmentUnits → current/moveDepartment → 保存/读回` 这条**实际调用链**：
 * 只给 `order.ts` 手造节点测不出这个问题（审阅原话）。
 */

const client = new PGlite();
const db = drizzle(client, { schema });
let owner = "";
let saveId = "";

const ROSTER = [
  { name: "沈清漪", post: "首辅·内阁", org: "朝廷", fac: "neige", fen: "票拟", since: 0 },
  { name: "顾惜珠", post: "户部", org: "朝廷", fac: "neige", fen: "户部", since: 0 },
  { name: "秦惊鸿", post: "兵部", org: "朝廷", fac: "neige", fen: "戎政", since: 0 },
];

beforeAll(async () => {
  state.db = db;
  state.meta = {
    roster: Object.fromEntries(ROSTER.map((r) => [r.name, r.post])),
    rosterFacs: Object.fromEntries(ROSTER.map((r) => [r.name, r.fac])),
  };
  await migrate(db, { migrationsFolder: "drizzle" });
  const [user] = await db.insert(appUser).values({ email: "r5-dept@test.invalid" }).returning();
  owner = user!.id;
  state.user = { id: owner };
  const [row] = await db.insert(save).values({ userId: owner, name: "R5 部门排序", rulesVersion: "test", version: 1 }).returning();
  saveId = row!.id;
}, 30_000);

afterAll(async () => {
  await client.close();
});

/**
 * 建一份**真实组织树**：root 下三个同级组织（户部/兵部/礼部），户部为空编。
 *
 * 为什么自己拼 `org_ext` 而不全靠 `seedOrgExt`：种子把衙门压成「朝廷」一个大节点，
 * 而 R5 讲的是**真实同级组织**。所以这里按 `org_ext.units` 的真实形状造数据。
 */
async function realTree(turn = 3): Promise<Record<string, any>> {
  const { ext } = seedOrgExt(saveId, ROSTER);
  // 改成真实层级：一个「朝廷」根 + 三个同级部门
  const units = [
    { id: "u_root", name: "朝廷", parentId: null, kind: "court" as const, status: "active" as const },
    { id: "u_a", name: "户部", parentId: "u_root", kind: "custom" as const, status: "active" as const },
    { id: "u_b", name: "兵部", parentId: "u_root", kind: "custom" as const, status: "active" as const },
    { id: "u_c", name: "礼部", parentId: "u_root", kind: "custom" as const, status: "active" as const },
  ];
  const positions = [
    { id: "p_a", unitId: "u_a", name: "户部", maxHolders: 1 },
    { id: "p_b", unitId: "u_b", name: "兵部", maxHolders: 1 },
    { id: "p_c", unitId: "u_c", name: "礼部", maxHolders: 1 },
  ];
  const chars = [
    { id: "c_gu", engineName: "顾惜珠", status: "active" as const },
    { id: "c_qin", engineName: "秦惊鸿", status: "active" as const },
  ];
  const appointments = [
    { id: "a_gu", characterId: "c_gu", positionId: "p_a", startTurn: 0, primary: true, source: "manual" as const, status: "active" as const },
    { id: "a_qin", characterId: "c_qin", positionId: "p_b", startTurn: 0, primary: true, source: "manual" as const, status: "active" as const },
  ];
  ext.units = units;
  ext.positions = positions;
  ext.characters = chars;
  ext.appointments = appointments;
  ext.powers = [];
  ext.grants = [];
  ext.restrictions = [];
  ext.revision = 1;
  ext.enabledAtTurn = 0;

  const world = { turn, date: "嘉靖元年正月上旬", roster: ROSTER, org_ext: ext, auto: {} };
  await db.transaction((tx) =>
    writeDir(tx, saveId, { "world.json": Buffer.from(JSON.stringify(world)), "log.md": Buffer.from("x\n") }),
  );
  await db.update(save).set({ version: 1 }).where(eq(save.id, saveId));
  return world;
}

/**
 * 保存部门顺序（自动带当前版本）。
 *
 * 为什么要帮手：`saveDepartmentOrder` 的 `expectedVersion` 是乐观锁，
 * 同一份存档的第二个用例必然撞上第一个用例留下的版本号。
 * 这些用例验的是「顺序与稳定键」，不是版本冲突（那个另有专门用例）。
 */
async function saveOrder(parentKey: string, departmentIds: string[]): Promise<void> {
  const existing = await loadDepartmentOrders(saveId, owner);
  const current = existing.find((r) => r.parentKey === parentKey);
  await saveDepartmentOrder({
    saveId,
    userId: owner,
    parentKey,
    departmentIds,
    expectedVersion: current?.version ?? 0,
  });
}
async function pageDepartments(): Promise<OrgUnit[]> {
  const org = await readOrg(saveId, owner);
  expect(org?.ext).not.toBeNull();
  return departmentUnits(org!.view);
}

describe("R5：真实角色页的组织展开后仍可排序", () => {
  it("真实组织节点不被打上 parent（否则会被当成虚拟部门）", async () => {
    await realTree();
    const units = await pageDepartments();
    const names = units.map((u) => u.name).sort();
    expect(names).toEqual(["兵部", "礼部", "朝廷", "户部"].sort());
    const hu = units.find((u) => u.name === "户部")!;
    expect(hu.id).toBe("u_a");
    expect(hu.parent).toBeUndefined(); // 关键：真实节点没有 parent
    expect(hu.parentId).toBe("u_root");
    // 键就是稳定 ID，改名不丢顺序
    expect(unitKey(hu)).toBe("u_a");
  });

  it("同父级的两个部门能真正上下移动（不是各成一组）", async () => {
    await realTree();
    const units = await pageDepartments();
    const hu = units.find((u) => u.name === "户部")!;
    const bing = units.find((u) => u.name === "兵部")!;
    expect(departmentGroupKey(hu)).toBe(departmentGroupKey(bing));
    expect(departmentGroupKey(hu)).toBe("parent:u_root");

    const moved = moveDepartment(units, {}, bing, -1);
    expect(moved).not.toBeNull();
    expect(moved!.order).toContain("u_a");
    expect(moved!.order.indexOf("u_b")).toBeLessThan(moved!.order.indexOf("u_a"));
  });

  it("空部门也在同一组里，可以参与排序", async () => {
    await realTree();
    const units = await pageDepartments();
    const li = units.find((u) => u.name === "礼部")!;
    expect(li.headcount).toBe(0); // 确实空编
    expect(li.parent).toBeUndefined();
    const cur = currentDepartmentOrder(units, {}, li);
    expect(cur, "空部门必须能算出自己的顺序位置").not.toBeNull();
    expect(cur!.parentKey).toBe("parent:u_root");
    expect(moveDepartment(units, {}, li, -1)).not.toBeNull();
  });

  it("拖动排序：跨父级仍拒绝（不放开边界）", async () => {
    await realTree();
    const units = await pageDepartments();
    const hu = units.find((u) => u.name === "户部")!;
    // 造一个不同父级的部门，验证跨组拖动被拒
    const other: OrgUnit = { ...hu, id: "u_x", name: "外省", parentId: "u_other" };
    expect(moveDepartmentTo([...units, other], {}, hu, other)).toBeNull();
    // 同组拖动可以
    const bing = units.find((u) => u.name === "兵部")!;
    expect(moveDepartmentTo(units, {}, hu, bing)).not.toBeNull();
  });

  it("保存再读回：顺序真的落库，且按 parent 分组存", async () => {
    await realTree();
    const units = await pageDepartments();
    const bing = units.find((u) => u.name === "兵部")!;
    const moved = moveDepartment(units, {}, bing, -1)!;

    await saveOrder(moved.parentKey, moved.order);
    const loaded = await loadDepartmentOrders(saveId, owner);
    const saved = loaded.find((r) => r.parentKey === moved.parentKey)!;
    expect(saved, "保存的顺序必须能读回").toBeTruthy();
    expect(saved.departmentIds).toEqual(moved.order);

    // 读回后重排，兵部真的排到户部之前
    const { applyDepartmentOrder } = await import("@/lib/org/order");
    const reordered = applyDepartmentOrder(units, { [saved.parentKey]: saved.departmentIds });
    const iB = reordered.findIndex((u) => u.name === "兵部");
    const iA = reordered.findIndex((u) => u.name === "户部");
    expect(iB).toBeLessThan(iA);
  });

  it("改名不丢顺序：键是稳定 ID，不是名字", async () => {
    await realTree();
    const units = await pageDepartments();
    const bing = units.find((u) => u.name === "兵部")!;
    const moved = moveDepartment(units, {}, bing, -1)!;
    await saveOrder(moved.parentKey, moved.order);

    // 改名（只改显示名，ID 不变）——模拟 rename-unit 之后
    const renamed = units.map((u) => (u.id === "u_b" ? { ...u, name: "戎政司" } : u));
    const { applyDepartmentOrder } = await import("@/lib/org/order");
    const loaded = await loadDepartmentOrders(saveId, owner);
    const saved = loaded.find((r) => r.parentKey === moved.parentKey)!;
    const out = applyDepartmentOrder(renamed, { [saved.parentKey]: saved.departmentIds });
    expect(out.findIndex((u) => u.id === "u_b")).toBeLessThan(out.findIndex((u) => u.id === "u_a"));
  });
});

describe("R5：旧聚合投影继续兼容（不因修正而破坏旧档）", () => {
  it("无 org_ext 的旧档仍按衙门名展开（这些是虚拟部门）", async () => {
    const { buildOrgView } = await import("@/lib/org/view");
    const view = buildOrgView(
      [
        { name: "甲", post: "户部", org: "朝廷", fac: "neige" },
        { name: "甲", post: "兵部", org: "朝廷", fac: "neige" },
      ],
      {},
    );
    const departments = departmentUnits(view);
    expect(departments.map((u) => u.name).sort()).toEqual(["兵部", "户部"]);
    // 虚拟部门：有 parent，键是 [来源, 名字]
    expect(departments[0]!.parent).toBe("朝廷");
    expect(JSON.parse(unitKey(departments[0]!))).toHaveLength(2);
  });
});
