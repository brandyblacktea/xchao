import { describe, expect, it } from "vitest";

import { ORG_SCHEMA_VERSION, emptyOrgExt, type OrgExt } from "@/lib/org/schema";
import {
  DIAGNOSTIC_DISCLAIMER,
  diagnoseDrafterAuthorityReadonly,
  listPowerSourceDiagnostics,
} from "@/lib/workflow/p2-drafter-core/authority-readonly-diagnostic";

function makeExt(over: Partial<OrgExt> = {}): OrgExt {
  return {
    ...emptyOrgExt(),
    schemaVersion: ORG_SCHEMA_VERSION,
    revision: 3,
    units: [{ id: "u_court", name: "朝廷", parentId: null, kind: "court", status: "active" }],
    positions: [
      { id: "p_draft", unitId: "u_court", name: "内阁", powerIds: ["pw_draft_global"] },
      { id: "p_other", unitId: "u_court", name: "他部", powerIds: ["pw_local"] },
    ],
    characters: [
      { id: "c_a", engineName: "甲", status: "active" },
      { id: "c_off", engineName: "离任", status: "departed" },
    ],
    appointments: [
      {
        id: "a_draft",
        characterId: "c_a",
        positionId: "p_draft",
        startTurn: 0,
        primary: true,
        source: "seed",
        status: "active",
      },
      {
        id: "a_other",
        characterId: "c_a",
        positionId: "p_other",
        startTurn: 0,
        endTurn: 5,
        primary: false,
        source: "manual",
        status: "active",
      },
    ],
    powers: [
      {
        id: "pw_draft_global",
        actions: ["draft", "赈灾"],
        unitScope: ["*"],
        objectScope: ["*"],
      },
      {
        id: "pw_local",
        actions: ["赈灾"],
        unitScope: ["u_court"],
        objectScope: ["*"],
        ledger: "太仓",
      },
    ],
    grants: [],
    restrictions: [],
    requirements: [
      {
        action: "赈灾",
        roles: {
          host: { needPowerIds: ["pw_local"], needResources: ["银"] },
        },
      },
    ],
    flowRoles: [
      { node: "draft", positionIds: ["p_draft"], needPowerIds: ["pw_draft_global"] },
      { node: "review", positionIds: ["p_draft"] },
    ],
    legacyBindings: [],
    ...over,
  };
}

describe("A2 拟旨权限只读诊断 L2", () => {
  it("返回免责声明且不含 grant/authorized 字段", () => {
    const ext = makeExt();
    const r = diagnoseDrafterAuthorityReadonly({
      ext,
      characterId: "c_a",
      turn: 0,
      nodes: ["draft_edict"],
    });
    expect(r.disclaimer).toBe(DIAGNOSTIC_DISCLAIMER);
    expect(JSON.stringify(r)).not.toMatch(/"grant"|"authorized"|issuanceId/);
  });

  it("无 flowRoles 时报告 configGaps", () => {
    const ext = makeExt({ flowRoles: [] });
    const r = diagnoseDrafterAuthorityReadonly({
      ext,
      characterId: "c_a",
      turn: 0,
      nodes: ["draft_edict"],
    });
    expect(r.nodes[0]!.flowRole.flowRolesPresent).toBe(false);
    expect(r.nodes[0]!.flowRole.configGaps.some((g) => g.includes("flowRoles"))).toBe(true);
  });

  it("离任人物：有效任职为空且 T04 conflicts", () => {
    const ext = makeExt();
    const r = diagnoseDrafterAuthorityReadonly({
      ext,
      characterId: "c_off",
      turn: 0,
      nodes: ["draft_edict"],
    });
    expect(r.nodes[0]!.appointments.activeAppointments).toHaveLength(0);
    expect(r.nodes[0]!.characterAuthority.conflicts.length).toBeGreaterThan(0);
  });

  it("过期任职 endTurn 不含终点", () => {
    const ext = makeExt();
    const r = diagnoseDrafterAuthorityReadonly({
      ext,
      characterId: "c_a",
      turn: 6,
      nodes: ["draft_edict"],
    });
    expect(r.nodes[0]!.appointments.activeAppointments).toHaveLength(1);
    expect(r.nodes[0]!.appointments.activeAppointments[0]!.positionId).toBe("p_draft");
  });

  it("撤权后 grant 不再出现在 T04 powers", () => {
    const ext = makeExt({
      grants: [
        {
          id: "g1",
          grantedBy: "c_emperor",
          subjectType: "character",
          subjectId: "c_a",
          powerId: "pw_local",
          startTurn: 0,
          endTurn: 3,
          status: "active",
        },
      ],
    });
    const before = diagnoseDrafterAuthorityReadonly({
      ext,
      characterId: "c_a",
      turn: 2,
      nodes: ["draft_edict"],
    });
    expect(before.nodes[0]!.characterAuthority.powers.some((p) => p.sourceId === "g1")).toBe(true);

    const after = diagnoseDrafterAuthorityReadonly({
      ext,
      characterId: "c_a",
      turn: 4,
      nodes: ["draft_edict"],
    });
    expect(after.nodes[0]!.characterAuthority.powers.some((p) => p.sourceId === "g1")).toBe(false);
  });

  it("多任职：appointments 列表保留多条有效任职", () => {
    const ext = makeExt();
    const r = diagnoseDrafterAuthorityReadonly({
      ext,
      characterId: "c_a",
      turn: 2,
      nodes: ["draft_edict"],
    });
    expect(r.nodes[0]!.appointments.activeAppointments.length).toBeGreaterThanOrEqual(2);
  });

  it("局部权力 globalShapeEvidence 为 false", () => {
    const ext = makeExt();
    const r = diagnoseDrafterAuthorityReadonly({
      ext,
      characterId: "c_a",
      turn: 0,
      nodes: ["draft_edict"],
    });
    const locals = listPowerSourceDiagnostics(r.nodes[0]!.characterAuthority).filter((p) => p.powerId === "pw_local");
    expect(locals.length).toBeGreaterThan(0);
    expect(locals[0]!.globalShapeEvidence).toBe(false);
  });

  it("submit_review 无 matter 时 indicativeReadiness 为 need-context", () => {
    const ext = makeExt();
    const r = diagnoseDrafterAuthorityReadonly({
      ext,
      characterId: "c_a",
      turn: 0,
      nodes: ["submit_review"],
    });
    expect(r.nodes[0]!.indicative.indicativeReadiness).toBe("need-context");
    expect(r.matter).toBeUndefined();
  });

  it("事项缺 ledger/amount 时沿用 T04 need-context（非一律必填）", () => {
    const ext = makeExt({
      requirements: [
        {
          action: "赈灾",
          roles: { host: { needPowerIds: ["pw_local"] } },
        },
      ],
    });
    const r = diagnoseDrafterAuthorityReadonly({
      ext,
      characterId: "c_a",
      turn: 0,
      nodes: ["submit_review"],
      matter: { action: "赈灾", unitId: "u_court" },
    });
    expect(r.matter!.actionAuthority.roles[0]!.readiness).toBe("need-context");
    expect(r.nodes[0]!.indicative.indicativeReadiness).toBe("need-context");
  });

  it("事项 context 齐全时透传 T04 host readiness（仍非授权）", () => {
    const ext = makeExt();
    const r = diagnoseDrafterAuthorityReadonly({
      ext,
      characterId: "c_a",
      turn: 0,
      nodes: ["submit_review"],
      matter: {
        action: "赈灾",
        unitId: "u_court",
        object: "江南",
        ledger: "太仓",
        amount: 1,
        amountUnit: "万两",
        resourcesVerified: true,
      },
    });
    expect(r.matter!.actionAuthority.roles[0]!.readiness).toBe("ready");
    expect(r.nodes[0]!.indicative.indicativeReadiness).toBe("ready");
    expect(r.disclaimer).toContain("不是授权");
  });

  it("reassign/withdraw 映射 pending", () => {
    const ext = makeExt();
    const r = diagnoseDrafterAuthorityReadonly({
      ext,
      characterId: "c_a",
      turn: 0,
      nodes: ["reassign", "withdraw"],
    });
    expect(r.nodes.every((n) => n.mapping.status === "pending")).toBe(true);
    expect(r.nodes[0]!.indicative.indicativeReadiness).toBe("missing-config");
  });

  it("不修改输入 ext", () => {
    const ext = makeExt();
    const snap = JSON.stringify(ext);
    diagnoseDrafterAuthorityReadonly({
      ext,
      characterId: "c_a",
      turn: 0,
      nodes: ["draft_edict", "approve_review"],
      matter: { action: "赈灾", unitId: "u_court", ledger: "太仓", amount: 1, amountUnit: "万两" },
    });
    expect(JSON.stringify(ext)).toBe(snap);
  });
});
