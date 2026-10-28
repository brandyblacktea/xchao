import { describe, expect, it } from "vitest";

import { resolveActionAuthority, resolveCharacterAuthority, READINESS_CN } from "@/lib/org/authority";
import { ORG_SCHEMA_VERSION, emptyOrgExt, type OrgExt } from "@/lib/org/schema";

/**
 * 统一权限派生（P1b-1，工单 §4）。
 *
 * 这组测试逐条钉住工单里那些「确定性规则」，因为每一条都可能被写成模糊实现：
 *
 * - 只算已生效且未过期/撤回/终止的权力
 * - 授权只能收窄不能扩大（范围取交集）
 * - **重复授权不累加额度**（取最宽，不叠加）
 * - 显式撤限在覆盖范围内优先
 * - **个人授权不传给继任者**
 * - 岗位授权随有效任职派生
 * - 没配置标「待配置」，不凭空补
 * - **不输出虚构百分比**（本期无成功率）
 */

/** 造一份最小可测的扩展。 */
function makeExt(over: Partial<OrgExt> = {}): OrgExt {
  return {
    ...emptyOrgExt(),
    schemaVersion: ORG_SCHEMA_VERSION,
    revision: 7,
    units: [
      { id: "u_court", name: "朝廷", parentId: null, kind: "court", status: "active" },
      { id: "u_fund", name: "总会", parentId: null, kind: "fund", status: "active" },
    ],
    positions: [
      { id: "p_hubu", unitId: "u_court", name: "户部", powerIds: ["pw_tax"] },
      { id: "p_bingbu", unitId: "u_court", name: "兵部", powerIds: ["pw_army"] },
      // 故意不配权力，测「待配置」
      { id: "p_empty", unitId: "u_court", name: "钦天监" },
      { id: "p_boss", unitId: "u_fund", name: "总裁", powerIds: ["pw_fund"] },
    ],
    characters: [
      { id: "c_gu", engineName: "顾惜珠", status: "active" },
      { id: "c_qin", engineName: "秦惊鸿", status: "active" },
      { id: "c_su", engineName: "苏婉诗", status: "active" },
      { id: "c_new", engineName: "继任者", status: "active" },
    ],
    appointments: [
      { id: "a_gu_hubu", characterId: "c_gu", positionId: "p_hubu", startTurn: 0, primary: true, source: "seed", status: "active" },
      { id: "a_qin_bing", characterId: "c_qin", positionId: "p_bingbu", startTurn: 0, primary: true, source: "seed", status: "active" },
      // 苏婉诗兼任：后宫（无权力定义）+ 总会总裁
      { id: "a_su_boss", characterId: "c_su", positionId: "p_boss", startTurn: 0, primary: true, source: "seed", status: "active" },
      { id: "a_su_empty", characterId: "c_su", positionId: "p_empty", startTurn: 2, primary: false, source: "manual", status: "active" },
    ],
    powers: [
      { id: "pw_tax", actions: ["赈灾", "拨款"], unitScope: ["u_court"], ledger: "太仓" },
      { id: "pw_army", actions: ["出兵"], unitScope: ["u_court"], ledger: "太仓" },
      { id: "pw_fund", actions: ["fund-inject"], unitScope: ["u_fund"], ledger: "总会" },
    ],
    ...over,
  };
}

describe("有效任职：起止的边界语义", () => {
  const ext = makeExt({
    appointments: [
      // 第 3 回合起、第 6 回合止（不含 6）
      { id: "a_1", characterId: "c_gu", positionId: "p_hubu", startTurn: 3, endTurn: 6, primary: true, source: "manual", status: "active" },
    ],
  });

  it("startTurn 含起点", () => {
    expect(resolveCharacterAuthority({ ext, characterId: "c_gu", turn: 3 }).appointments).toHaveLength(1);
  });

  it("endTurn 不含终点", () => {
    expect(resolveCharacterAuthority({ ext, characterId: "c_gu", turn: 5 }).appointments).toHaveLength(1);
    expect(resolveCharacterAuthority({ ext, characterId: "c_gu", turn: 6 }).appointments).toHaveLength(0);
  });

  it("起点之前不算", () => {
    expect(resolveCharacterAuthority({ ext, characterId: "c_gu", turn: 2 }).appointments).toHaveLength(0);
  });
});

describe("岗位常设权力随有效任职派生", () => {
  it("在任时有权力", () => {
    const r = resolveCharacterAuthority({ ext: makeExt(), characterId: "c_gu", turn: 0 });
    expect(r.powers.map((p) => p.powerId)).toContain("pw_tax");
    expect(r.powers[0]!.source).toBe("position");
  });

  it("去职（无有效任职）就没有岗位权力——个人授权另算", () => {
    const ext = makeExt({
      appointments: [
        { id: "a_gu", characterId: "c_gu", positionId: "p_hubu", startTurn: 0, endTurn: 2, primary: true, source: "seed", status: "active" },
      ],
    });
    expect(resolveCharacterAuthority({ ext, characterId: "c_gu", turn: 3 }).powers).toHaveLength(0);
  });

  it("岗位没配权力 → 标「待配置」，不是「什么都不能办」", () => {
    // 钦天监那条任职 startTurn=2，所以要 turn>=2 才在任
    const r = resolveCharacterAuthority({ ext: makeExt(), characterId: "c_su", turn: 2 });
    // 总裁有权力；钦天监那个岗位没配
    expect(r.unconfigured.some((s) => s.includes("钦天监"))).toBe(true);
  });
});

describe("个人授权不传给继任者", () => {
  const ext = makeExt({
    grants: [
      {
        id: "g_gu_special",
        grantedBy: "c_emperor" as unknown as string,
        subjectType: "character",
        subjectId: "c_gu",
        powerId: "pw_army",
        startTurn: 0,
        status: "active",
      },
    ],
  });

  it("被授者本人有这条权力", () => {
    const r = resolveCharacterAuthority({ ext, characterId: "c_gu", turn: 0 });
    const g = r.powers.find((p) => p.source === "grant-character");
    expect(g?.powerId).toBe("pw_army");
  });

  it("**继任者拿不到**（即使继任同一岗位）", () => {
    const withSuccessor = makeExt({
      ...ext,
      appointments: [
        ...ext.appointments,
        { id: "a_new_hubu", characterId: "c_new", positionId: "p_hubu", startTurn: 5, primary: true, source: "manual", status: "active" },
      ],
    });
    const r = resolveCharacterAuthority({ ext: withSuccessor, characterId: "c_new", turn: 5 });
    expect(r.powers.some((p) => p.source === "grant-character")).toBe(false);
    // 只拿到户部自己的常设权力
    expect(r.powers.map((p) => p.powerId)).toEqual(["pw_tax"]);
  });
});

describe("岗位授权随有效任职派生", () => {
  const ext = makeExt({
    grants: [
      {
        id: "g_pos_relief",
        grantedBy: "c_emperor",
        subjectType: "position",
        subjectId: "p_hubu",
        powerId: "pw_army",
        startTurn: 0,
        status: "active",
      },
    ],
  });

  it("在任者拿到（岗位授权随任职）", () => {
    const r = resolveCharacterAuthority({ ext, characterId: "c_gu", turn: 0 });
    expect(r.powers.some((p) => p.source === "grant-position")).toBe(true);
  });

  it("换人后新在任者也拿到（这是岗位授权，不是个人授权）", () => {
    const swapped = makeExt({
      ...ext,
      appointments: [
        { id: "a_new", characterId: "c_new", positionId: "p_hubu", startTurn: 0, primary: true, source: "manual", status: "active" },
      ],
    });
    const r = resolveCharacterAuthority({ ext: swapped, characterId: "c_new", turn: 0 });
    expect(r.powers.some((p) => p.source === "grant-position")).toBe(true);
  });
});

describe("授权只能收窄，不能扩大", () => {
  const ext = makeExt({
    grants: [
      {
        id: "g_narrow",
        grantedBy: "c_emperor",
        subjectType: "character",
        subjectId: "c_gu",
        powerId: "pw_tax",
        // 原权力范围 u_court，授权只给 u_other —— 交集为空
        unitScope: ["u_other"],
        startTurn: 0,
        status: "active",
      },
    ],
  });

  it("授权范围与原权力取交集，取不到就为空", () => {
    // 顾惜珠同时有「岗位常设 pw_tax（u_court）」与「授权 pw_tax（u_other）」。
    // 合并语义：范围取并 → [u_court, u_other] 里取交集后的结果。
    // 但「u_other」不在原权力范围内，取交集后该来源为空 → 只有 u_court 留下。
    const r = resolveCharacterAuthority({ ext, characterId: "c_gu", turn: 0 });
    const p = r.powers.find((x) => x.powerId === "pw_tax")!;
    expect(p.unitScope).toEqual(["u_court"]);
    // 关键：不能因为「授权里写了 u_other」就把 u_other 也算进来
    expect(p.unitScope).not.toContain("u_other");
  });

  it("单条授权收窄，但不隐式撤销另一条岗位常设权力", () => {
    const withLimit = makeExt({
      powers: [{ id: "pw_tax", actions: ["拨款"], limitAmount: 100, limitUnit: "万两" }],
      grants: [
        {
          id: "g_small",
          grantedBy: "c_emperor",
          subjectType: "character",
          subjectId: "c_gu",
          powerId: "pw_tax",
          limitAmount: 10,
          limitUnit: "万两",
          startTurn: 0,
          status: "active",
        },
      ],
    });
    const r = resolveCharacterAuthority({ ext: withLimit, characterId: "c_gu", turn: 0 });
    const p = r.powers.find((x) => x.powerId === "pw_tax")!;
    // 岗位常设上限 100 保留；新专项授权单独收窄为 10，不是对岗位权力的撤限。
    expect(p.limitAmount).toBe(100);
    expect(r.powers.find((x) => x.source === "grant-character")?.limitAmount).toBe(10);
  });
});

describe("重复授权不累加额度", () => {
  it("同一权力授两次，额度取最大而不是相加", () => {
    const ext = makeExt({
      powers: [{ id: "pw_tax", actions: ["拨款"], limitAmount: 5, limitUnit: "万两" }],
      grants: [
        { id: "g1", grantedBy: "c_emperor", subjectType: "character", subjectId: "c_gu", powerId: "pw_tax", limitAmount: 10, startTurn: 0, status: "active" },
        { id: "g2", grantedBy: "c_emperor", subjectType: "character", subjectId: "c_gu", powerId: "pw_tax", limitAmount: 10, startTurn: 0, status: "active" },
      ],
    });
    const r = resolveCharacterAuthority({ ext, characterId: "c_gu", turn: 0 });
    const p = r.powers.filter((x) => x.powerId === "pw_tax");
    // 来源分别保留，但任一来源都不把重复授权的金额相加。
    expect(p).toHaveLength(3);
    expect(p[0]!.limitAmount).not.toBe(20);
    // 原始权力硬顶 5，所以最多 5
    expect(p[0]!.limitAmount).toBe(5);
  });
});

describe("过期/撤回的授权不参与", () => {
  const base = makeExt();

  it("status=revoked 不算", () => {
    const ext = { ...base, grants: [{ id: "g", grantedBy: "c_emperor", subjectType: "character" as const, subjectId: "c_gu", powerId: "pw_army", startTurn: 0, status: "revoked" as const }] };
    expect(resolveCharacterAuthority({ ext, characterId: "c_gu", turn: 0 }).powers.some((p) => p.source === "grant-character")).toBe(false);
  });

  it("过了 endTurn 不算（不含终点）", () => {
    const ext = { ...base, grants: [{ id: "g", grantedBy: "c_emperor", subjectType: "character" as const, subjectId: "c_gu", powerId: "pw_army", startTurn: 0, endTurn: 3, status: "active" as const }] };
    expect(resolveCharacterAuthority({ ext, characterId: "c_gu", turn: 2 }).powers.some((p) => p.source === "grant-character")).toBe(true);
    expect(resolveCharacterAuthority({ ext, characterId: "c_gu", turn: 3 }).powers.some((p) => p.source === "grant-character")).toBe(false);
  });

  it("还没到 startTurn 不算", () => {
    const ext = { ...base, grants: [{ id: "g", grantedBy: "c_emperor", subjectType: "character" as const, subjectId: "c_gu", powerId: "pw_army", startTurn: 5, status: "active" as const }] };
    expect(resolveCharacterAuthority({ ext, characterId: "c_gu", turn: 4 }).powers.some((p) => p.source === "grant-character")).toBe(false);
  });
});

describe("撤限在覆盖范围内优先", () => {
  it("撤掉具体范围后，该范围从权力里去掉", () => {
    const ext = makeExt({
      powers: [{ id: "pw_tax", actions: ["赈灾"], unitScope: ["u_court", "u_fund"] }],
      restrictions: [
        { id: "r1", powerId: "pw_tax", unitScope: ["u_fund"], effectiveTurn: 2, status: "active" },
      ],
    });
    expect(resolveCharacterAuthority({ ext, characterId: "c_gu", turn: 1 }).powers[0]!.unitScope).toContain("u_fund");
    expect(resolveCharacterAuthority({ ext, characterId: "c_gu", turn: 2 }).powers[0]!.unitScope).not.toContain("u_fund");
  });

  it("撤限未到生效回合时不生效", () => {
    const ext = makeExt({
      powers: [{ id: "pw_tax", actions: ["赈灾"], unitScope: ["u_court"] }],
      restrictions: [{ id: "r1", powerId: "pw_tax", effectiveTurn: 9, status: "active" }],
    });
    const r = resolveCharacterAuthority({ ext, characterId: "c_gu", turn: 3 });
    expect(r.powers).toHaveLength(1);
    expect(r.powers[0]!.actions).toEqual(["赈灾"]);
  });
});

describe("三种角色分别判，不共用一个结果", () => {
  const ext = makeExt({
    requirements: [
      {
        action: "赈灾",
        roles: {
          host: { task: "主持赈务", needPowerIds: ["pw_tax"] },
          assist: { task: "协拨粮", needPowerIds: ["pw_army"] },
          supervise: { task: "督查", needPowerIds: ["pw_super"] },
        },
      },
    ],
  });

  it("主办可办、协办缺权力、督办待配置——三者结论不同", () => {
    const requirement = ext.requirements.find((x) => x.action === "赈灾");
    const r = resolveActionAuthority({ ext, characterId: "c_gu", turn: 0, action: "赈灾", requirement, unitId: "u_court", ledger: "太仓" });
    const byRole = Object.fromEntries(r.roles.map((x) => [x.role, x]));
    expect(byRole.host!.readiness).toBe("ready");
    // 顾惜珠没有 pw_army（那是兵部的），所以协办不满足
    expect(byRole.assist!.readiness).not.toBe("ready");
    // pw_super 根本没定义
    expect(byRole.supervise!.readiness).not.toBe("ready");
  });

  it("没配要求的角色标「待配置」，不凭空通过", () => {
    const noReq = makeExt();
    const r = resolveActionAuthority({ ext: noReq, characterId: "c_gu", turn: 0, action: "赈灾" });
    expect(r.roles.every((x) => x.readiness === "missing-config")).toBe(true);
    expect(READINESS_CN["missing-config"]).toBe("待配置");
  });

  it("结果里没有任何概率字段（本期不输出虚构百分比）", () => {
    const r = resolveActionAuthority({ ext, characterId: "c_gu", turn: 0, action: "赈灾" });
    const json = JSON.stringify(r);
    expect(json).not.toMatch(/概率|percent|chance|successRate|%/);
  });
});

describe("结果带版本，供上层判断是否过期", () => {
  it("带 turn 与 orgRevision", () => {
    const r = resolveCharacterAuthority({ ext: makeExt(), characterId: "c_gu", turn: 4 });
    expect(r.turn).toBe(4);
    expect(r.orgRevision).toBe(7);
  });
});
