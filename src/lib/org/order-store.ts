import { and, asc, eq, sql } from "drizzle-orm";

import { getDb } from "@/db";
import { departmentOrder, save } from "@/db/schema";

import type { DepartmentOrderPreference } from "./order";

/**
 * 部门展示顺序的持久化（R14）。
 *
 * 只读写 `department_order`：不碰 save.version、world.json、org_ext，
 * 也不调用引擎。所有查询都带 user_id + save_id。
 */

export class OrderVersionConflict extends Error {
  constructor(
    message: string,
    readonly currentVersion: number,
  ) {
    super(message);
    this.name = "OrderVersionConflict";
  }
}

export function normalizeDepartmentIds(raw: unknown): string[] | null {
  if (!Array.isArray(raw)) return null;
  const seen = new Set<string>();
  const out: string[] = [];
  for (const value of raw) {
    if (typeof value !== "string") return null;
    const key = value.trim();
    if (!key) return null;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(key);
  }
  return out;
}

function toView(row: typeof departmentOrder.$inferSelect): DepartmentOrderPreference {
  return {
    parentKey: row.parentKey,
    departmentIds: Array.isArray(row.departmentIds)
      ? (row.departmentIds as string[])
      : [],
    version: row.version,
    updatedAt: row.updatedAt.toISOString(),
  };
}

export async function loadDepartmentOrders(
  saveId: string,
  userId: string,
): Promise<DepartmentOrderPreference[]> {
  const db = getDb();
  const rows = await db
    .select()
    .from(departmentOrder)
    .where(and(eq(departmentOrder.userId, userId), eq(departmentOrder.saveId, saveId)))
    .orderBy(asc(departmentOrder.parentKey));
  return rows.map(toView);
}

export async function saveDepartmentOrder(input: {
  saveId: string;
  userId: string;
  parentKey: string;
  departmentIds: string[];
  expectedVersion: number;
}): Promise<DepartmentOrderPreference> {
  const parentKey = input.parentKey.trim();
  if (!parentKey || parentKey.length > 300) {
    throw new Error("parentKey 不能为空且不超过 300 字");
  }
  const db = getDb();
  return db.transaction(async (tx) => {
    // 存档归属也在这里复核一次：路由已检查，但服务被直接调用时不能只靠调用方。
    const [owned] = await tx
      .select({ id: save.id })
      .from(save)
      .where(and(eq(save.id, input.saveId), eq(save.userId, input.userId)))
      .limit(1);
    if (!owned) throw new Error("存档不存在或不属于当前用户");
    const [existing] = await tx
      .select()
      .from(departmentOrder)
      .where(
        and(
          eq(departmentOrder.userId, input.userId),
          eq(departmentOrder.saveId, input.saveId),
          eq(departmentOrder.parentKey, parentKey),
        ),
      )
      .for("update")
      .limit(1);

    if (!existing) {
      if (input.expectedVersion !== 0) {
        throw new OrderVersionConflict(
          `排序版本已变（当前没有保存记录，按 0 处理；请求基于 ${input.expectedVersion}），请刷新`,
          0,
        );
      }
      const [created] = await tx
        .insert(departmentOrder)
        .values({
          userId: input.userId,
          saveId: input.saveId,
          parentKey,
          departmentIds: input.departmentIds,
          version: 1,
        })
        .onConflictDoNothing()
        .returning();
      if (created) return toView(created);
      // 并发创建：读回赢家，再按版本冲突处理，避免静默覆盖。
      const [winner] = await tx
        .select()
        .from(departmentOrder)
        .where(
          and(
            eq(departmentOrder.userId, input.userId),
            eq(departmentOrder.saveId, input.saveId),
            eq(departmentOrder.parentKey, parentKey),
          ),
        )
        .limit(1);
      throw new OrderVersionConflict(
        `排序已被另一请求创建（当前版本 ${winner?.version ?? 0}），请刷新`,
        winner?.version ?? 0,
      );
    }

    if (existing.version !== input.expectedVersion) {
      throw new OrderVersionConflict(
        `排序版本已变（当前 ${existing.version}，请求基于 ${input.expectedVersion}），请刷新`,
        existing.version,
      );
    }
    const [updated] = await tx
      .update(departmentOrder)
      .set({
        departmentIds: input.departmentIds,
        version: sql`${departmentOrder.version} + 1`,
        updatedAt: sql`now()`,
      })
      .where(
        and(
          eq(departmentOrder.userId, input.userId),
          eq(departmentOrder.saveId, input.saveId),
          eq(departmentOrder.parentKey, parentKey),
          eq(departmentOrder.version, input.expectedVersion),
        ),
      )
      .returning();
    if (!updated) {
      const [current] = await tx
        .select()
        .from(departmentOrder)
        .where(
          and(
            eq(departmentOrder.userId, input.userId),
            eq(departmentOrder.saveId, input.saveId),
            eq(departmentOrder.parentKey, parentKey),
          ),
        )
        .limit(1);
      throw new OrderVersionConflict(
        `排序版本冲突（当前 ${current?.version ?? existing.version}），请刷新`,
        current?.version ?? existing.version,
      );
    }
    return toView(updated);
  });
}
