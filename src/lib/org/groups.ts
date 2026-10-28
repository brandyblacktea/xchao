import type { OrgUnit } from "./view";

/** 角色页浏览分组，独立于存档中的 org 和参与数值判定的 fac。 */
export const ROLE_GROUPS = ["全部", "朝廷", "内廷", "后宫", "总会", "其他"] as const;
export type RoleGroup = (typeof ROLE_GROUPS)[number];

/** 旧朝廷预设中明确属于宫廷行政的部门；不按派系或名称包含关系推断。 */
const INNER_DEPARTMENTS = new Set(["司礼监", "御马监"]);

export function roleGroup(unit: Pick<OrgUnit, "name" | "parent" | "kind">): Exclude<RoleGroup, "全部"> {
  const org = unit.parent ?? unit.name;
  if (org === "后宫" || unit.kind === "harem") return "后宫";
  if (unit.kind === "inner") return "内廷";
  if (unit.kind === "fund") return "总会";
  if (unit.kind === "court") return "朝廷";
  if (unit.kind === "custom") return "其他";
  if (org === "内廷" || (org === "朝廷" && INNER_DEPARTMENTS.has(unit.name))) return "内廷";
  if (org === "后宫") return "后宫";
  if (org === "总会") return "总会";
  if (org === "朝廷") return "朝廷";
  return "其他";
}

export function isRoleGroup(value: string): value is RoleGroup {
  return ROLE_GROUPS.some((group) => group === value);
}
