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
