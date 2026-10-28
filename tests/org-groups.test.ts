import { describe, expect, it } from "vitest";
import { departmentUnits, buildOrgView } from "../src/lib/org/view";
import { roleGroup, isRoleGroup } from "../src/lib/org/groups";

describe("角色页内廷与后宫独立分组", () => {
  it("司礼监与御马监归内廷，六部留朝廷，原归属和派系不变", () => {
    const rows = [
      { name: "掌印", post: "司礼监", org: "朝廷", fac: "silijian" },
      { name: "提督", post: "御马监", org: "朝廷", fac: "silijian" },
      { name: "尚书", post: "户部", org: "朝廷", fac: "neige" },
    ];
    const before = JSON.stringify(rows);
    const units = departmentUnits(buildOrgView(rows, {}));
    expect(units.filter((u) => roleGroup(u) === "内廷").map((u) => u.name).sort()).toEqual(["司礼监", "御马监"]);
    expect(units.filter((u) => roleGroup(u) === "朝廷").map((u) => u.name)).toEqual(["户部"]);
    expect(JSON.stringify(rows)).toBe(before);
  });

  it("贵妃的后宫身份与总会职责分组不同，仍关联同一个人物", () => {
    const view = buildOrgView([{ name: "苏婉诗", post: "贵妃·总会", org: "总会", fac: "neiwan", fen: "总裁" }], {});
    expect(view.members.size).toBe(1);
    expect(departmentUnits(view).map(roleGroup)).toEqual(["后宫", "总会"]);
  });

  it("不按内廷派系或相似部门名把角色误放后宫或内廷", () => {
    expect(roleGroup({ name: "总会", parent: "总会" })).toBe("总会");
    expect(roleGroup({ name: "新司礼监", parent: "自定义组织" })).toBe("其他");
    expect(roleGroup({ name: "后宫", parent: "朝廷" })).toBe("朝廷");
    expect(isRoleGroup("内廷")).toBe(true);
    expect(isRoleGroup("内廷后宫")).toBe(false);
  });
});
