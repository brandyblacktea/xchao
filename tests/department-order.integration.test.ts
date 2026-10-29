import { PGlite } from "@electric-sql/pglite";
import { drizzle } from "drizzle-orm/pglite";
import { migrate } from "drizzle-orm/pglite/migrator";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { eq } from "drizzle-orm";

const state = vi.hoisted(() => ({
  db: null as unknown,
  user: null as { id: string } | null,
}));

vi.mock("@/db", () => ({ getDb: () => state.db }));
vi.mock("@/auth/current-user", () => ({ getCurrentUser: async () => state.user }));

import { GET as orderGet, PUT as orderPut } from "@/app/api/saves/[id]/department-order/route";
import { appUser, departmentOrder, save } from "@/db/schema";
import * as schema from "@/db/schema";
import { loadDir, writeDir } from "@/engine-client/dir";
import {
  OrderVersionConflict,
  loadDepartmentOrders,
  saveDepartmentOrder,
} from "@/lib/org/order-store";
import { applyDepartmentOrder, departmentGroupKey } from "@/lib/org/order";
import { unitKey, type OrgUnit } from "@/lib/org/view";

/**
 * R14 部门顺序持久化：同进程 PGlite，不连远程库。
 * 验收：保存后读取、跨存档隔离、跨用户拒绝、幂等、版本冲突、不改 save/world。
 */

const client = new PGlite();
const db = drizzle(client, { schema });
let owner = "";
let other = "";
let saveA = "";
let saveB = "";

beforeAll(async () => {
  state.db = db;
  await migrate(db, { migrationsFolder: "drizzle" });
  const users = await db
    .insert(appUser)
    .values([{ email: "order-owner@test.invalid" }, { email: "order-other@test.invalid" }])
    .returning();
  owner = users[0]!.id;
  other = users[1]!.id;
}, 30_000);

afterAll(async () => {
  await client.close();
});

beforeEach(async () => {
  state.user = { id: owner };
  const rows = await db
    .insert(save)
    .values([
      { userId: owner, name: `排序 A ${Date.now()}`, rulesVersion: "test" },
      { userId: owner, name: `排序 B ${Date.now()}`, rulesVersion: "test" },
    ])
    .returning();
  saveA = rows[0]!.id;
  saveB = rows[1]!.id;
  for (const id of [saveA, saveB]) {
    await db.transaction((tx) =>
      writeDir(tx, id, {
        "world.json": Buffer.from(JSON.stringify({ turn: 3, date: "测试旬" })),
        "log.md": Buffer.from("原日志\n"),
      }),
    );
  }
});

function put(body: Record<string, unknown>, key = "order-key") {
  return orderPut(
    new Request("http://local.invalid", {
      method: "PUT",
      headers: { "content-type": "application/json", "idempotency-key": key },
      body: JSON.stringify(body),
    }),
    { params: Promise.resolve({ id: saveA }) },
  );
}

describe("保存、读取与隔离", () => {
  it("保存后按用户/存档读取；不同存档互不影响", async () => {
    const first = await saveDepartmentOrder({
      saveId: saveA, userId: owner, parentKey: "unit:u_court",
      departmentIds: ["dept_c", "dept_a"], expectedVersion: 0,
    });
    expect(first.version).toBe(1);
    const second = await saveDepartmentOrder({
      saveId: saveA, userId: owner, parentKey: "unit:u_court",
      departmentIds: ["dept_a", "dept_c"], expectedVersion: 1,
    });
    expect(second.version).toBe(2);
    expect((await loadDepartmentOrders(saveA, owner))[0]!.departmentIds).toEqual(["dept_a", "dept_c"]);
    expect(await loadDepartmentOrders(saveB, owner)).toEqual([]);

    await saveDepartmentOrder({
      saveId: saveB, userId: owner, parentKey: "unit:u_court",
      departmentIds: ["dept_b"], expectedVersion: 0,
    });
    expect((await loadDepartmentOrders(saveB, owner))[0]!.departmentIds).toEqual(["dept_b"]);
    expect((await loadDepartmentOrders(saveA, owner))[0]!.departmentIds).toEqual(["dept_a", "dept_c"]);
  });

  it("跨用户拒绝：API 404，直接读取为空", async () => {
    state.user = { id: other };
    const response = await orderGet(
      new Request("http://local.invalid"),
      { params: Promise.resolve({ id: saveA }) },
    );
    expect(response.status).toBe(404);
    expect(await loadDepartmentOrders(saveA, other)).toEqual([]);
    await expect(saveDepartmentOrder({
      saveId: saveA, userId: other, parentKey: "unit:u_court",
      departmentIds: ["x"], expectedVersion: 0,
    })).rejects.toThrow(/存档不存在/);
    const putResponse = await orderPut(
      new Request("http://local.invalid", {
        method: "PUT",
        headers: { "content-type": "application/json", "idempotency-key": "other-key" },
        body: JSON.stringify({ parentKey: "unit:u_court", departmentIds: ["x"], expectedVersion: 0 }),
      }),
      { params: Promise.resolve({ id: saveA }) },
    );
    expect(putResponse.status).toBe(404);
  });

  it("保存/读取不改 save.version 与 world", async () => {
    const beforeDir = await loadDir(db, saveA);
    const [beforeSave] = await db.select().from(save).where(eq(save.id, saveA));
    const response = await put({ parentKey: "unit:u_court", departmentIds: ["dept_a"], expectedVersion: 0 });
    expect(response.status).toBe(200);
    expect((await loadDepartmentOrders(saveA, owner))[0]!.departmentIds).toEqual(["dept_a"]);
    expect(await loadDir(db, saveA)).toEqual(beforeDir);
    const [afterSave] = await db.select().from(save).where(eq(save.id, saveA));
    expect(afterSave!.version).toBe(beforeSave!.version);
  });
});

describe("幂等与版本", () => {
  it("同键同载荷回放，不重复写；同键异载荷拒绝", async () => {
    const first = await put({ parentKey: "unit:u_court", departmentIds: ["dept_b", "dept_a"], expectedVersion: 0 });
    expect(first.status).toBe(200);
    const firstBody = await first.json();
    expect(firstBody.data.version).toBe(1);

    const replay = await put({ parentKey: "unit:u_court", departmentIds: ["dept_b", "dept_a"], expectedVersion: 0 });
    const replayBody = await replay.json();
    expect(replayBody.data.replayed).toBe(true);
    expect(replayBody.data.version).toBe(1);
    const rows = await db.select().from(departmentOrder).where(eq(departmentOrder.saveId, saveA));
    expect(rows).toHaveLength(1);
    expect(rows[0]!.version).toBe(1);

    const conflict = await put({ parentKey: "unit:u_court", departmentIds: ["dept_a"], expectedVersion: 0 });
    expect(conflict.status).toBe(409);
    expect((await db.select().from(departmentOrder).where(eq(departmentOrder.saveId, saveA)))[0]!.version).toBe(1);
  });

  it("PUT 缺少 Idempotency-Key 返回 400", async () => {
    const response = await orderPut(
      new Request("http://local.invalid", {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ parentKey: "unit:u_court", departmentIds: ["a"], expectedVersion: 0 }),
      }),
      { params: Promise.resolve({ id: saveA }) },
    );
    expect(response.status).toBe(400);
  });

  it("版本冲突 409，不覆盖已保存顺序", async () => {
    await saveDepartmentOrder({
      saveId: saveA, userId: owner, parentKey: "unit:u_court",
      departmentIds: ["old"], expectedVersion: 0,
    });
    const response = await put({ parentKey: "unit:u_court", departmentIds: ["new"], expectedVersion: 0 });
    expect(response.status).toBe(409);
    expect((await loadDepartmentOrders(saveA, owner))[0]!.departmentIds).toEqual(["old"]);
    await expect(saveDepartmentOrder({
      saveId: saveA, userId: owner, parentKey: "unit:u_court",
      departmentIds: ["new"], expectedVersion: 99,
    })).rejects.toBeInstanceOf(OrderVersionConflict);
  });
});

/**
 * F11：真实同级组织保存后，刷新仍能按保存顺序应用。
 */
describe("F11：真实同级组织的保存与刷新", () => {
  function realUnit(id: string, name: string, parentId: string | null): OrgUnit {
    return { id, name, parentId, offices: [], headcount: 0, vacant: true, factions: [] };
  }

  it("不同 ID、同 parentId 的部门按 parent:root 保存并在刷新后保持顺序", async () => {
    const hubu = realUnit("u_a", "户部", "root");
    const bingbu = realUnit("u_b", "兵部", "root");
    const libu = realUnit("u_c", "礼部", "root");
    const units = [hubu, bingbu, libu];
    const parentKey = departmentGroupKey(hubu);
    expect(parentKey).toBe("parent:root");

    await saveDepartmentOrder({
      saveId: saveA,
      userId: owner,
      parentKey,
      departmentIds: [unitKey(bingbu), unitKey(libu), unitKey(hubu)],
      expectedVersion: 0,
    });
    const loaded = await loadDepartmentOrders(saveA, owner);
    expect(loaded).toHaveLength(1);
    expect(loaded[0]!.parentKey).toBe("parent:root");

    // 刷新：从库里重新读，再应用到当前组织树。
    const refreshed = await loadDepartmentOrders(saveA, owner);
    const orders = Object.fromEntries(refreshed.map((row) => [row.parentKey, row.departmentIds]));
    expect(applyDepartmentOrder(units, orders).map((u) => u.name)).toEqual(["兵部", "礼部", "户部"]);

    // 改名不丢顺序（真实组织以稳定 ID 排序）。
    const renamed = units.map((u) => (u.id === "u_b" ? { ...u, name: "兵部（改名）" } : u));
    expect(applyDepartmentOrder(renamed, orders).map((u) => u.name)).toEqual(["兵部（改名）", "礼部", "户部"]);

    // 另一存档不共享。
    expect(await loadDepartmentOrders(saveB, owner)).toEqual([]);
  });
});
