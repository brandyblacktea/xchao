import { describe, expect, it } from "vitest";

import {
  applyDepartmentOrder,
  departmentGroupKey,
  mergeDepartmentOrder,
  moveDepartment,
  moveDepartmentTo,
} from "@/lib/org/order";
import { unitKey, type OrgUnit } from "@/lib/org/view";

/** R14 部门展示顺序的纯逻辑；不涉及职位等级（字段尚不存在，见最终报告）。 */

function unit(name: string, options: { id?: string; parent?: string; parentId?: string | null } = {}): OrgUnit {
  return {
    name,
    ...(options.id ? { id: options.id } : {}),
    ...(options.parent ? { parent: options.parent } : {}),
    ...(options.parentId !== undefined ? { parentId: options.parentId } : {}),
    offices: [],
    headcount: 0,
    vacant: true,
    factions: [],
  };
}

describe("部门顺序合并", () => {
  it("已保存且仍存在的部门保持相对顺序", () => {
    expect(mergeDepartmentOrder(["a", "b", "c"], ["c", "a"])).toEqual(["c", "a", "b"]);
  });

  it("新增部门按默认顺序追加在末尾", () => {
    expect(mergeDepartmentOrder(["a", "b", "c", "d"], ["c", "a"])).toEqual(["c", "a", "b", "d"]);
  });

  it("已撤编/不存在的 ID 丢弃，重复 ID 只留第一次", () => {
    expect(mergeDepartmentOrder(["a", "b"], ["gone", "b", "b", "a", "gone"])).toEqual(["b", "a"]);
  });

  it("空保存顺序回落到默认顺序", () => {
    expect(mergeDepartmentOrder(["a", "b"], [])).toEqual(["a", "b"]);
  });
});

describe("分组应用", () => {
  it("同一组织 ID 下按保存顺序；不同父级不串", () => {
    const a = unit("户部", { id: "u_court" });
    const b = unit("兵部", { id: "u_court" });
    const c = unit("礼部", { id: "u_court" });
    const x = unit("内廷甲", { id: "u_inner" });
    const y = unit("内廷乙", { id: "u_inner" });
    const ordered = applyDepartmentOrder([a, b, c, x, y], {
      "unit:u_court": [unitKey(c), unitKey(a)],
    });
    expect(ordered.map((u) => u.name)).toEqual(["礼部", "户部", "兵部", "内廷甲", "内廷乙"]);
    expect(departmentGroupKey(a)).toBe("unit:u_court");
    expect(departmentGroupKey(x)).toBe("unit:u_inner");
  });

  it("旧档无稳定 ID 时按父组织名分组，未知保存 ID 不产生悬空项", () => {
    const a = unit("户部", { parent: "朝廷" });
    const b = unit("兵部", { parent: "朝廷" });
    const c = unit("礼部", { parent: "朝廷" });
    const ordered = applyDepartmentOrder([a, b, c], {
      "name:朝廷": ["missing", unitKey(b)],
    });
    expect(ordered.map((u) => u.name)).toEqual(["兵部", "户部", "礼部"]);
    expect(departmentGroupKey(a)).toBe("name:朝廷");
  });
});

describe("上移/下移与拖动", () => {
  const a = unit("户部", { id: "u_court" });
  const b = unit("兵部", { id: "u_court" });
  const c = unit("礼部", { id: "u_court" });
  const x = unit("内廷", { id: "u_inner" });
  const units = [a, b, c, x];

  it("上移/下移只改当前组", () => {
    expect(moveDepartment(units, {}, b, -1)?.order.map((id) => id)).toEqual([unitKey(b), unitKey(a), unitKey(c)]);
    expect(moveDepartment(units, {}, a, -1)).toBeNull();
    expect(moveDepartment(units, {}, c, 1)).toBeNull();
  });

  it("拖动到组内目标位置，跨组拒绝", () => {
    const moved = moveDepartmentTo(units, {}, c, a);
    expect(moved?.order).toEqual([unitKey(c), unitKey(a), unitKey(b)]);
    expect(moveDepartmentTo(units, {}, a, x)).toBeNull();
  });
});

/**
 * F11：真正同级的组织节点（不同 ID、相同 parentId）必须能排序。
 *
 * 旧实现拿部门自己的 `id` 当组键，户部 u_a / 兵部 u_b 各成一组，
 * 于是 moveDepartment 永远返回 null。真实组织应按 `parentId` 成组，
 * 排序项仍用稳定 ID（改名不丢顺序）；不同父级仍拒绝。
 */
describe("F11：真实同级组织", () => {
  const a = unit("户部", { id: "u_a", parentId: "root" });
  const b = unit("兵部", { id: "u_b", parentId: "root" });
  const c = unit("礼部", { id: "u_c", parentId: "root" });
  const units = [a, b, c];

  it("不同 ID、相同 parentId 可上移/下移/拖动", () => {
    expect(departmentGroupKey(a)).toBe("parent:root");
    expect(departmentGroupKey(b)).toBe("parent:root");
    expect(moveDepartment(units, {}, b, -1)?.order).toEqual([unitKey(b), unitKey(a), unitKey(c)]);
    expect(moveDepartment(units, {}, b, 1)?.order).toEqual([unitKey(a), unitKey(c), unitKey(b)]);
    expect(moveDepartment(units, {}, a, -1)).toBeNull();
    expect(moveDepartment(units, {}, c, 1)).toBeNull();
    expect(moveDepartmentTo(units, {}, c, a)?.order).toEqual([unitKey(c), unitKey(a), unitKey(b)]);
  });

  it("根级 parentId=null 也按同一父级分组并可排序", () => {
    const x = unit("内阁", { id: "u_x", parentId: null });
    const y = unit("都察院", { id: "u_y", parentId: null });
    expect(departmentGroupKey(x)).toBe("parent:__root__");
    expect(moveDepartment([x, y], {}, y, -1)?.order).toEqual([unitKey(y), unitKey(x)]);
    expect(moveDepartmentTo([x, y], {}, y, x)?.order).toEqual([unitKey(y), unitKey(x)]);
  });

  it("不同父级仍拒绝拖动/移动", () => {
    const other = unit("织造局", { id: "u_other", parentId: "inner" });
    expect(departmentGroupKey(other)).toBe("parent:inner");
    expect(moveDepartmentTo(units, {}, a, other)).toBeNull();
    expect(moveDepartment([a, other], {}, a, -1)).toBeNull();
    expect(moveDepartment([a, other], {}, other, 1)).toBeNull();
  });

  it("改组名不丢顺序（排序项是稳定 ID）", () => {
    const renamed = { ...b, name: "兵部（改名）" };
    const ordered = applyDepartmentOrder([a, renamed, c], {
      "parent:root": [unitKey(b), unitKey(a), unitKey(c)],
    });
    expect(ordered.map((u) => u.name)).toEqual(["兵部（改名）", "户部", "礼部"]);
    expect(moveDepartment([a, renamed], {}, renamed, -1)?.order).toEqual([unitKey(b), unitKey(a)]);
  });

  it("真实同级节点与旧投影虚拟部门不混组", () => {
    const virtual = unit("清吏司", { id: "u_a", parent: "户部" });
    expect(departmentGroupKey(a)).toBe("parent:root");
    expect(departmentGroupKey(virtual)).toBe("unit:u_a");
    // 旧投影无来源 ID 时仍按父组织名兜底。
    const legacy = unit("文选司", { parent: "吏部" });
    expect(departmentGroupKey(legacy)).toBe("name:吏部");
  });
});
