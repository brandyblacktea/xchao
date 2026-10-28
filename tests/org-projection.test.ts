import { describe, expect, it } from "vitest";

import { pickPrimary, projectToLegacyRoster, resolveCharacterId } from "@/lib/org/projection";
import { ORG_SCHEMA_VERSION, emptyOrgExt, type OrgExt } from "@/lib/org/schema";

/**
 * 兼容投影（P1b-1，工单 §7）。
 *
 * 关键约束：
 * > 保持 `meta.roster` 的姓名→职务和旧 `roster_map` 返回形状
 * > 多任职动作携带明确 `appointmentId`；**兼容旧单岗位时不得按数组首条决定主职**
 * > 无法无损映射则留待办，不任取首职
 */

function makeExt(over: Partial<OrgExt> = {}): OrgExt {
  return {
    ...emptyOrgExt(),
    schemaVersion: ORG_SCHEMA_VERSION,
    revision: 3,
    units: [
      { id: "u_court", name: "朝廷", parentId: null, kind: "court", status: "active" },
      { id: "u_harem", name: "后宫", parentId: null, kind: "inner", status: "active" },
      { id: "u_fund", name: "总会", parentId: null, kind: "fund", status: "active" },
    ],
    positions: [
      { id: "p_hubu", unitId: "u_court", name: "户部", maxHolders: 1 },
      { id: "p_feI", unitId: "u_harem", name: "贵妃" },
      { id: "p_boss", unitId: "u_fund", name: "总裁" },
    ],
    characters: [
      { id: "c_gu", engineName: "顾惜珠", status: "active" },
      { id: "c_su", engineName: "苏婉诗", status: "active" },
      { id: "c_gone", engineName: "已去职者", status: "departed" },
    ],
    appointments: [
      { id: "a_gu", characterId: "c_gu", positionId: "p_hubu", startTurn: 0, primary: true, source: "seed", status: "active" },
      // 苏婉诗兼任：后宫 + 总会，primary 标在总会那条（显式）
      { id: "a_su_fe", characterId: "c_su", positionId: "p_feI", startTurn: 0, primary: false, source: "seed", status: "active" },
      { id: "a_su_boss", characterId: "c_su", positionId: "p_boss", startTurn: 0, primary: true, source: "seed", status: "active" },
    ],
    powers: [], grants: [], restrictions: [], requirements: [], flowRoles: [],
    legacyBindings: [
      { engineName: "顾惜珠", characterId: "c_gu", primaryAppointmentId: "a_gu" },
      { engineName: "苏婉诗", characterId: "c_su", primaryAppointmentId: "a_su_boss" },
    ],
    ...over,
  };
}

const fac = (name: string): string | undefined =>
  ({ 顾惜珠: "neige", 苏婉诗: "neiwan" })[name as "顾惜珠" | "苏婉诗"];

describe("投影出旧名册形状", () => {
  it("字段齐全（name/post/fac/org/fen/since）", () => {
    const { roster } = projectToLegacyRoster(makeExt(), 0, fac);
    const gu = roster.find((r) => r.name === "顾惜珠")!;
    expect(gu).toMatchObject({ post: "户部", org: "朝廷", fac: "neige", since: 0 });
    expect(gu.fen).toBeTruthy();
  });

  it("兼任者只投影**主职那一条**，不是两条也不是第一条", () => {
    const { roster } = projectToLegacyRoster(makeExt(), 0, fac);
    const su = roster.filter((r) => r.name === "苏婉诗");
    expect(su).toHaveLength(1);
    // 主职显式标在总会总裁那条（不是数组里靠前的那条）
    expect(su[0]!.post).toBe("总裁");
    expect(su[0]!.org).toBe("总会");
  });

  it("去职人物不投影（旧引擎会从 roster 删除、只留 roster_gone）", () => {
    const { roster } = projectToLegacyRoster(makeExt(), 0, fac);
    expect(roster.some((r) => r.name === "已去职者")).toBe(false);
  });

  it("派系来自既有角色数据，不从 org_ext 读", () => {
    const { roster } = projectToLegacyRoster(makeExt(), 0, () => undefined);
    expect(roster).toHaveLength(0);
    expect(projectToLegacyRoster(makeExt(), 0, () => undefined).pending.some((p) => p.reason.includes("派系来源未知"))).toBe(true);
  });
});

describe("不按数组首条决定主职", () => {
  it("多条在任但**没有**标 primary → 报待办，不任取一条", () => {
    const ext = makeExt({
      appointments: [
        { id: "a1", characterId: "c_su", positionId: "p_feI", startTurn: 0, primary: false, source: "seed", status: "active" },
        { id: "a2", characterId: "c_su", positionId: "p_boss", startTurn: 0, primary: false, source: "seed", status: "active" },
      ],
    });
    const { roster, pending } = projectToLegacyRoster(ext, 0, fac);
    expect(roster.some((r) => r.name === "苏婉诗")).toBe(false);
    expect(pending.find((p) => p.engineName === "苏婉诗")?.reason).toContain("未指定");
  });

  it("多条 primary（数据错误）→ 也报待办，不挑一条", () => {
    const ext = makeExt({
      appointments: [
        { id: "a1", characterId: "c_su", positionId: "p_feI", startTurn: 0, primary: true, source: "seed", status: "active" },
        { id: "a2", characterId: "c_su", positionId: "p_boss", startTurn: 0, primary: true, source: "seed", status: "active" },
      ],
    });
    const { pending } = projectToLegacyRoster(ext, 0, fac);
    expect(pending.some((p) => p.engineName === "苏婉诗")).toBe(true);
  });

  it("pickPrimary 只认唯一 primary", () => {
    expect(pickPrimary([{ id: "x", characterId: "c", positionId: "p", startTurn: 0, primary: true, source: "seed", status: "active" }])?.id).toBe("x");
    expect(pickPrimary([{ id: "x", characterId: "c", positionId: "p", startTurn: 0, primary: false, source: "seed", status: "active" }])).toBeNull();
    expect(pickPrimary([])).toBeNull();
  });
});

describe("在任判定影响投影", () => {
  it("主职已过期 → 那个人无法投影（除非另有在任）", () => {
    const ext = makeExt({
      appointments: [
        { id: "a_gu", characterId: "c_gu", positionId: "p_hubu", startTurn: 0, endTurn: 5, primary: true, source: "seed", status: "active" },
      ],
    });
    const inTime = projectToLegacyRoster(ext, 4, fac);
    expect(inTime.roster.some((r) => r.name === "顾惜珠")).toBe(true);

    const expired = projectToLegacyRoster(ext, 5, fac);
    expect(expired.roster.some((r) => r.name === "顾惜珠")).toBe(false);
    expect(expired.pending.some((p) => p.engineName === "顾惜珠")).toBe(true);
  });

  it("未到 startTurn 也不投影", () => {
    const ext = makeExt({
      appointments: [
        { id: "a", characterId: "c_gu", positionId: "p_hubu", startTurn: 5, primary: true, source: "manual", status: "active" },
      ],
    });
    expect(projectToLegacyRoster(ext, 4, fac).roster.some((r) => r.name === "顾惜珠")).toBe(false);
  });
});

describe("旧姓名 → 稳定人物 ID", () => {
  it("唯一匹配返回 ID", () => {
    expect(resolveCharacterId(makeExt(), "顾惜珠")).toEqual({ ok: true, id: "c_gu" });
  });

  it("找不到明确报出", () => {
    const r = resolveCharacterId(makeExt(), "不存在的人");
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.reason).toContain("没有");
  });

  it("重名冲突明报，不静默合并（工单 §3 末条）", () => {
    const ext = makeExt({
      characters: [
        { id: "c1", engineName: "张三", status: "active" },
        { id: "c2", engineName: "张三", status: "active" },
      ],
    });
    const r = resolveCharacterId(ext, "张三");
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.reason).toContain("重名");
  });
});
