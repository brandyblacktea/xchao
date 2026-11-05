import { describe, expect, it } from "vitest";

import { ORG_SCHEMA_VERSION, emptyOrgExt, type OrgExt } from "@/lib/org/schema";
import {
  DIAGNOSTIC_DISCLAIMER,
  canonicalFlowRoleRowSignature,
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

  it("无 flowRoles 时节点 missing-config，不与 matter host ready 混淆", () => {
    const ext = makeExt({
      flowRoles: [],
      requirements: [{ action: "赈灾", roles: { host: { needPowerIds: ["pw_local"] } } }],
    });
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
      },
    });
    expect(r.matter!.actionAuthority.roles[0]!.readiness).toBe("ready");
    expect(r.nodes[0]!.nodeLayer.resolution).toBe("scheme-s-deferred");
    expect(r.nodes[0]!.nodeLayer.resolution).not.toBe("ready");
  });

  it("无 flowRoles 时 draft 节点报告 configGaps", () => {
    const ext = makeExt({ flowRoles: [] });
    const r = diagnoseDrafterAuthorityReadonly({
      ext,
      characterId: "c_a",
      turn: 0,
      nodes: ["draft_edict"],
    });
    expect(r.nodes[0]!.flowRole.flowRolesPresent).toBe(false);
    expect(r.nodes[0]!.nodeLayer.resolution).toBe("missing-config");
  });

  it("证据俱全的 draft 节点为 unresolved，不是 need-grant", () => {
    const ext = makeExt();
    const r = diagnoseDrafterAuthorityReadonly({
      ext,
      characterId: "c_a",
      turn: 0,
      nodes: ["draft_edict"],
    });
    expect(r.nodes[0]!.nodeLayer.resolution).toBe("unresolved");
    expect(r.nodes[0]!.nodeLayer.reasons.some((x) => x.includes("G/S"))).toBe(true);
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

  it("submit_review 无 matter 时节点 scheme-s-deferred（非 T04 need-context）", () => {
    const ext = makeExt();
    const r = diagnoseDrafterAuthorityReadonly({
      ext,
      characterId: "c_a",
      turn: 0,
      nodes: ["submit_review"],
    });
    expect(r.nodes[0]!.nodeLayer.resolution).toBe("scheme-s-deferred");
    expect(r.nodes[0]!.nodeLayer.reasons.some((x) => x.includes("候选方案 S") && x.includes("G/S"))).toBe(true);
    expect(r.matter).toBeUndefined();
  });

  it("事项缺 ledger 时 matter 为 need-context，节点仍为 scheme-s-deferred", () => {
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
    expect(r.nodes[0]!.nodeLayer.resolution).toBe("scheme-s-deferred");
  });

  it("事项 context 齐全时 matter host ready，节点 scheme-s-deferred", () => {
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
    expect(r.nodes[0]!.nodeLayer.resolution).toBe("scheme-s-deferred");
    expect(r.disclaimer).toContain("不是授权");
  });

  it("reassign/withdraw 映射 pending-mapping", () => {
    const ext = makeExt();
    const r = diagnoseDrafterAuthorityReadonly({
      ext,
      characterId: "c_a",
      turn: 0,
      nodes: ["reassign", "withdraw"],
    });
    expect(r.nodes.every((n) => n.mapping.status === "pending")).toBe(true);
    expect(r.nodes[0]!.nodeLayer.resolution).toBe("pending-mapping");
  });

  it("重复 flowRoles 同 node 展示全部行", () => {
    const ext = makeExt({
      flowRoles: [
        { node: "draft", positionIds: ["p_draft"], needPowerIds: ["pw_draft_global"] },
        { node: "draft", positionIds: ["p_draft"], needPowerIds: ["pw_draft_global"] },
      ],
    });
    const r = diagnoseDrafterAuthorityReadonly({
      ext,
      characterId: "c_a",
      turn: 0,
      nodes: ["draft_edict"],
    });
    expect(r.nodes[0]!.flowRole.matchingRows).toHaveLength(2);
    expect(r.nodes[0]!.flowRole.duplicateNode).toBe(true);
    expect(r.nodes[0]!.flowRole.conflictingDefinitions).toBe(false);
  });

  it("冲突 flowRoles 定义标记 duplicate-flow-role", () => {
    const ext = makeExt({
      flowRoles: [
        { node: "draft", positionIds: ["p_draft"], needPowerIds: ["pw_draft_global"] },
        { node: "draft", positionIds: ["p_other"], needPowerIds: [] },
      ],
    });
    const r = diagnoseDrafterAuthorityReadonly({
      ext,
      characterId: "c_a",
      turn: 0,
      nodes: ["draft_edict"],
    });
    expect(r.nodes[0]!.flowRole.conflictingDefinitions).toBe(true);
    expect(r.nodes[0]!.nodeLayer.resolution).toBe("duplicate-flow-role");
  });

  it("交换重复行顺序仍报告两行", () => {
    const a = { node: "draft" as const, positionIds: ["p_draft"], needPowerIds: ["pw_draft_global"] };
    const b = { node: "draft" as const, positionIds: ["p_other"], needPowerIds: [] as string[] };
    const r1 = diagnoseDrafterAuthorityReadonly({
      ext: makeExt({ flowRoles: [a, b] }),
      characterId: "c_a",
      turn: 0,
      nodes: ["draft_edict"],
    });
    const r2 = diagnoseDrafterAuthorityReadonly({
      ext: makeExt({ flowRoles: [b, a] }),
      characterId: "c_a",
      turn: 0,
      nodes: ["draft_edict"],
    });
    expect(r1.nodes[0]!.flowRole.matchingRows.map((x) => x.index)).toEqual([0, 1]);
    expect(r2.nodes[0]!.flowRole.matchingRows.map((x) => x.index)).toEqual([0, 1]);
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

  it("返回结果可变引用隔离：改 mapping/任职不影响 ext 与后续调用", () => {
    const ext = makeExt();
    const r1 = diagnoseDrafterAuthorityReadonly({
      ext,
      characterId: "c_a",
      turn: 0,
      nodes: ["draft_edict", "handwrite"],
    });
    r1.nodes[0]!.mapping.status = "pending";
    r1.nodes[0]!.characterAuthority.appointments[0]!.positionId = "mutated";
    r1.nodes[1]!.mapping.candidateFlowNode = "review";

    const snap = JSON.stringify(ext);
    const r2 = diagnoseDrafterAuthorityReadonly({
      ext,
      characterId: "c_a",
      turn: 0,
      nodes: ["draft_edict", "handwrite"],
    });
    expect(JSON.stringify(ext)).toBe(snap);
    expect(r2.nodes[0]!.mapping.status).toBe("candidate");
    expect(r2.nodes[0]!.characterAuthority.appointments[0]!.positionId).toBe("p_draft");
    expect(r2.nodes[1]!.mapping.candidateFlowNode).toBe("draft");
  });

  it("matter actionAuthority 深拷贝：修改返回不影响 T04 语义字段来源", () => {
    const ext = makeExt({
      requirements: [{ action: "赈灾", roles: { host: { needPowerIds: ["pw_local"] } } }],
    });
    const r = diagnoseDrafterAuthorityReadonly({
      ext,
      characterId: "c_a",
      turn: 0,
      nodes: ["submit_review"],
      matter: { action: "赈灾", unitId: "u_court", ledger: "太仓", amount: 1, amountUnit: "万两" },
    });
    const before = r.matter!.actionAuthority.roles[0]!.readiness;
    r.matter!.actionAuthority.roles[0]!.readiness = "ready";
    r.matter!.actionAuthority.roles[0]!.reasons.push("tampered");
    const r2 = diagnoseDrafterAuthorityReadonly({
      ext,
      characterId: "c_a",
      turn: 0,
      nodes: ["submit_review"],
      matter: { action: "赈灾", unitId: "u_court", ledger: "太仓", amount: 1, amountUnit: "万两" },
    });
    expect(r2.matter!.actionAuthority.roles[0]!.readiness).toBe(before);
    expect(r2.matter!.actionAuthority.roles[0]!.reasons).not.toContain("tampered");
  });
});

describe("canonicalFlowRoleRowSignature", () => {
  it("逗号在 ID 内：单元素 a,b 与 a+b 两元素签名不同", () => {
    const one = canonicalFlowRoleRowSignature({ positionIds: ["a,b"], needPowerIds: [] });
    const two = canonicalFlowRoleRowSignature({ positionIds: ["a", "b"], needPowerIds: [] });
    expect(one).not.toBe(two);
  });

  it("竖线在 ID 内不与拼接分隔符混淆", () => {
    const withPipe = canonicalFlowRoleRowSignature({ positionIds: ["p|x"], needPowerIds: ["pw|1"] });
    const split = canonicalFlowRoleRowSignature({ positionIds: ["p", "x"], needPowerIds: ["pw", "1"] });
    expect(withPipe).not.toBe(split);
  });

  it("组内排序无关：相同配置不同顺序签名相同", () => {
    const a = canonicalFlowRoleRowSignature({
      positionIds: ["p_b", "p_a"],
      needPowerIds: ["pw2", "pw1"],
    });
    const b = canonicalFlowRoleRowSignature({
      positionIds: ["p_a", "p_b"],
      needPowerIds: ["pw1", "pw2"],
    });
    expect(a).toBe(b);
  });

  it("诊断：a,b 与 a+b 两行标记 conflictingDefinitions", () => {
    const ext = makeExt({
      flowRoles: [
        { node: "draft", positionIds: ["a,b"], needPowerIds: [] },
        { node: "draft", positionIds: ["a", "b"], needPowerIds: [] },
      ],
    });
    const r = diagnoseDrafterAuthorityReadonly({
      ext,
      characterId: "c_a",
      turn: 0,
      nodes: ["draft_edict"],
    });
    expect(r.nodes[0]!.flowRole.conflictingDefinitions).toBe(true);
    expect(r.nodes[0]!.nodeLayer.resolution).toBe("duplicate-flow-role");
  });

  it("诊断：相同重复行仍 duplicate 但不冲突", () => {
    const row = { node: "draft" as const, positionIds: ["p_draft"], needPowerIds: ["pw_draft_global"] };
    const ext = makeExt({ flowRoles: [row, row] });
    const r = diagnoseDrafterAuthorityReadonly({
      ext,
      characterId: "c_a",
      turn: 0,
      nodes: ["draft_edict"],
    });
    expect(r.nodes[0]!.flowRole.duplicateNode).toBe(true);
    expect(r.nodes[0]!.flowRole.conflictingDefinitions).toBe(false);
  });
});
