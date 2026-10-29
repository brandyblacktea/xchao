import { unitKey, type OrgUnit } from "./view";

/**
 * 角色页部门展示顺序（R14）的纯逻辑。
 *
 * 这里只处理**展示顺序**，不碰 world.json / org_ext / 任职 / 职权 / 派单。
 *
 * 重要说明：R14 还要求「部门内人物按职位等级由高到低」。当前 `PositionRow`
 * 没有 level/rank/grade/职级/品级字段，seed 也不产出等级，因此本期**不实现**
 * 人物等级排序，人物保持现有稳定次序；不能按姓名、派系或数组偶然顺序猜等级。
 */

export interface DepartmentOrderPreference {
  parentKey: string;
  departmentIds: string[];
  version: number;
  updatedAt: string;
}

export type DepartmentOrders = Record<string, string[]>;

/**
 * 同一父级的分组键。
 *
 * 三种单位必须分清（F11）：
 * - **真实组织节点**：有 `parentId`（根级是 null），按真正的父级分组。
 *   同一父级下不同 ID 的户部/兵部才是同一组，才可互换顺序。
 * - **旧投影拆出的虚拟部门**：`departmentUnits()` 会给它 `parent`（来源组织名）
 *   与来源组织 `id`；它们按来源组织分组，不能和真实组织树混在一起。
 * - 更旧、无 ID 的投影：用父组织显示名兜底。
 *
 * 前缀避免稳定 ID、父级 ID 与旧档姓名撞车。
 */
export function departmentGroupKey(
  unit: Pick<OrgUnit, "id" | "parentId" | "parent" | "name">,
): string {
  if (unit.parent !== undefined) {
    // 虚拟部门：有来源组织 ID 时按来源组织分组；更旧的投影按父组织名兜底。
    return unit.id ? `unit:${unit.id}` : `name:${unit.parent ?? unit.name}`;
  }
  if (unit.parentId !== undefined) return `parent:${unit.parentId ?? "__root__"}`;
  if (unit.id) return `unit:${unit.id}`;
  return `name:${unit.parent ?? unit.name}`;
}

/**
 * 合并「已保存顺序」与「当前默认部门」。
 *
 * 规则（R14）：
 * 1. 保存顺序中仍存在的部门保持相对顺序；
 * 2. 新增部门按默认顺序追加在末尾；
 * 3. 已撤编/不存在的 ID 丢弃；
 * 4. 重复 ID 只保留第一次，不产生丢失或悬空。
 */
export function mergeDepartmentOrder(defaultIds: string[], savedIds: string[]): string[] {
  const available = new Set(defaultIds);
  const seen = new Set<string>();
  const out: string[] = [];
  for (const id of savedIds) {
    if (!available.has(id) || seen.has(id)) continue;
    seen.add(id);
    out.push(id);
  }
  for (const id of defaultIds) {
    if (seen.has(id)) continue;
    seen.add(id);
    out.push(id);
  }
  return out;
}

/**
 * 按已保存偏好重排部门；分组块之间保持默认出现顺序，块内按合并结果。
 *
 * 搜索/折叠/切换分组只影响调用方过滤后的列表，不修改这里传入的 orders。
 */
export function applyDepartmentOrder(units: OrgUnit[], orders: DepartmentOrders): OrgUnit[] {
  const groups = new Map<string, OrgUnit[]>();
  for (const unit of units) {
    const key = departmentGroupKey(unit);
    const list = groups.get(key) ?? [];
    list.push(unit);
    groups.set(key, list);
  }
  const out: OrgUnit[] = [];
  for (const [key, group] of groups) {
    const byKey = new Map(group.map((unit) => [unitKey(unit), unit]));
    const defaults = group.map(unitKey);
    const merged = mergeDepartmentOrder(defaults, orders[key] ?? []);
    for (const id of merged) {
      const unit = byKey.get(id);
      if (unit) out.push(unit);
    }
  }
  return out;
}

/** 当前组内默认/合并后的完整顺序（用于上移、下移与拖动）。 */
export function currentDepartmentOrder(
  units: OrgUnit[],
  orders: DepartmentOrders,
  target: OrgUnit,
): { parentKey: string; order: string[]; index: number } | null {
  const parentKey = departmentGroupKey(target);
  const group = units.filter((unit) => departmentGroupKey(unit) === parentKey);
  const defaults = group.map(unitKey);
  const order = mergeDepartmentOrder(defaults, orders[parentKey] ?? []);
  const index = order.indexOf(unitKey(target));
  return index >= 0 ? { parentKey, order, index } : null;
}

/** 上移/下移一位；越界返回 null。 */
export function moveDepartment(
  units: OrgUnit[],
  orders: DepartmentOrders,
  target: OrgUnit,
  delta: -1 | 1,
): { parentKey: string; order: string[] } | null {
  const current = currentDepartmentOrder(units, orders, target);
  if (!current) return null;
  const nextIndex = current.index + delta;
  if (nextIndex < 0 || nextIndex >= current.order.length) return null;
  const order = [...current.order];
  [order[current.index], order[nextIndex]] = [order[nextIndex]!, order[current.index]!];
  return { parentKey: current.parentKey, order };
}

/**
 * 拖动排序：把 `source` 移到 `target` 的位置。
 * 跨父级拖动返回 null（本期只允许同一父级内调整）。
 */
export function moveDepartmentTo(
  units: OrgUnit[],
  orders: DepartmentOrders,
  source: OrgUnit,
  target: OrgUnit,
): { parentKey: string; order: string[] } | null {
  if (departmentGroupKey(source) !== departmentGroupKey(target)) return null;
  const current = currentDepartmentOrder(units, orders, source);
  if (!current) return null;
  const sourceKey = unitKey(source);
  const targetKey = unitKey(target);
  const from = current.order.indexOf(sourceKey);
  const to = current.order.indexOf(targetKey);
  if (from < 0 || to < 0 || from === to) return null;
  const order = [...current.order];
  order.splice(from, 1);
  order.splice(to, 0, sourceKey);
  return { parentKey: current.parentKey, order };
}
