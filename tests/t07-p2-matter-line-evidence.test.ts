import { describe, expect, it } from "vitest";

import {
  classifyMatterLineEvidence,
  matterLinePairKey,
  type MatterLineSourceSnapshot,
  type ServerDecisionEvent,
} from "@/lib/workflow/p2/matter-line-evidence";

const scope = { userId: "u1", saveId: "s1", meetingId: "m1" };

function snapshot(partial: Partial<MatterLineSourceSnapshot> & Pick<MatterLineSourceSnapshot, "id" | "sourceMessageIds">): MatterLineSourceSnapshot {
  return {
    kind: "resolution",
    lineId: null,
    scope,
    sourceVersion: "1",
    sourceFingerprint: `fp:${partial.id}`,
    snapshotHash: `hash:${partial.id}:${partial.sourceMessageIds.join(",")}`,
    visible: true,
    state: "active",
    origin: "server_transaction",
    ...partial,
  };
}

function decision(left: MatterLineSourceSnapshot, right: MatterLineSourceSnapshot, eventId = "ev-1"): ServerDecisionEvent {
  return {
    kind: "server_decision",
    eventId,
    scope,
    pairKey: matterLinePairKey(left, right),
    decision: "authorize_independent",
    status: "committed",
    revoked: false,
  };
}

describe("t07-p2 事项归属完整冲突集（纯核心）", () => {
  it("精确同源只走继承，不能用决策覆盖", () => {
    const candidate = snapshot({ id: "r-new", sourceMessageIds: ["m1", "m2"] });
    const inherited = snapshot({
      id: "r-old",
      sourceMessageIds: ["m2", "m1"],
      state: "approved",
      lineId: "line-1",
    });
    const r = classifyMatterLineEvidence({
      candidate,
      related: [inherited],
      decisions: [decision(candidate, inherited)],
    });
    expect(r.outcome).toBe("requires_inherit");
    expect(r.conflicts[0]?.relation).toBe("exact_same_source");
    expect(r.conflicts[0]?.status).toBe("requires_inherit");
    expect(r.conflicts[0]?.decisionEventIds).toEqual([]);
  });

  it("精确同源且既有解决已同线时视为已继承，不要求新授权", () => {
    const candidate = snapshot({ id: "r-new", sourceMessageIds: ["m1"], lineId: "line-1" });
    const existing = snapshot({ id: "r-old", sourceMessageIds: ["m1"], lineId: "line-1" });
    const r = classifyMatterLineEvidence({ candidate, related: [existing] });
    expect(r.outcome).toBe("ready_for_server_transaction"); // 已同线，无新授权冲突；仍非开线成功
    expect(r.conflicts[0]?.relation).toBe("already_inherited");
    expect(r.conflicts[0]?.status).toBe("already_inherited");
  });

  it("不相交但无独立证据必须皇帝确认，不是 UNKNOWN 放行", () => {
    const candidate = snapshot({ id: "r-new", sourceMessageIds: ["m1"] });
    const other = snapshot({ id: "r-old", sourceMessageIds: ["m2"], lineId: "line-1" });
    const r = classifyMatterLineEvidence({ candidate, related: [other] });
    expect(r.outcome).toBe("requires_emperor_confirmation");
    expect(r.conflicts[0]?.relation).toBe("disjoint");
    expect(r.conflicts[0]?.reasons).toContain("DISJOINT_SOURCE_WITHOUT_INDEPENDENT_DECISION");
  });

  it("不相交且有合成服务端决策可进入服务端事务候选（不声称开线成功）", () => {
    const candidate = snapshot({ id: "r-new", sourceMessageIds: ["m1"] });
    const other = snapshot({ id: "r-old", sourceMessageIds: ["m2"], lineId: "line-1" });
    const r = classifyMatterLineEvidence({
      candidate,
      related: [other],
      decisions: [decision(candidate, other)],
    });
    expect(r.outcome).toBe("ready_for_server_transaction");
    expect(r.conflicts[0]?.status).toBe("authorized_independent");
    expect(r.conflicts[0]?.decisionEventIds).toEqual(["ev-1"]);
  });

  it("完整来源部分重叠必须逐对皇帝确认", () => {
    const candidate = snapshot({ id: "r-new", sourceMessageIds: ["m1", "m2"] });
    const other = snapshot({ id: "r-old", sourceMessageIds: ["m2", "m3"], lineId: "line-1" });
    const r = classifyMatterLineEvidence({ candidate, related: [other] });
    expect(r.outcome).toBe("requires_emperor_confirmation");
    expect(r.conflicts[0]?.relation).toBe("partial_overlap");
    expect(r.conflicts[0]?.overlapMessageIds).toEqual(["m2"]);
    expect(r.conflicts[0]?.leftOnlyMessageIds).toEqual(["m1"]);
    expect(r.conflicts[0]?.rightOnlyMessageIds).toEqual(["m3"]);
  });

  it("缺来源/版本/可见性一律 UNKNOWN，不生成授权出口", () => {
    const candidate = snapshot({ id: "r-new", sourceMessageIds: ["m1"], visible: false });
    const other = snapshot({ id: "r-old", sourceMessageIds: ["m2"], lineId: "line-1" });
    const r = classifyMatterLineEvidence({
      candidate,
      related: [other],
      decisions: [decision(candidate, other)],
    });
    expect(r.outcome).toBe("insufficient_evidence");
    expect(r.issues).toContain("CANDIDATE_SOURCE_INCOMPLETE");
    expect(r.conflicts).toEqual([]);
  });

  it("A–B 已授权但 A–C 未处理不得放行", () => {
    const a = snapshot({ id: "r-a", sourceMessageIds: ["m1", "m2"] });
    const b = snapshot({ id: "r-b", sourceMessageIds: ["m2", "m3"], lineId: "line-b" });
    const c = snapshot({ id: "r-c", sourceMessageIds: ["m4", "m5"], lineId: "line-c" });
    const r = classifyMatterLineEvidence({
      candidate: a,
      related: [b, c],
      decisions: [decision(a, b)],
    });
    expect(r.outcome).toBe("requires_emperor_confirmation");
    const byKey = new Map(r.conflicts.map((pair) => [pair.pairKey, pair]));
    expect(byKey.get(matterLinePairKey(a, b))?.status).toBe("authorized_independent");
    expect(byKey.get(matterLinePairKey(a, c))?.status).toBe("requires_emperor_confirmation");
    expect(byKey.get(matterLinePairKey(b, c))?.status).toBe("requires_emperor_confirmation");
  });

  it("A/B/C 全部逐对授权后才为服务端事务候选", () => {
    const a = snapshot({ id: "r-a", sourceMessageIds: ["m1", "m2"] });
    const b = snapshot({ id: "r-b", sourceMessageIds: ["m2", "m3"], lineId: "line-b" });
    const c = snapshot({ id: "r-c", sourceMessageIds: ["m4"], lineId: "line-c" });
    const r = classifyMatterLineEvidence({
      candidate: a,
      related: [b, c],
      decisions: [decision(a, b, "ev-ab"), decision(a, c, "ev-ac"), decision(b, c, "ev-bc")],
    });
    expect(r.outcome).toBe("ready_for_server_transaction");
    expect(r.conflicts.every((pair) => pair.status === "authorized_independent")).toBe(true);
  });

  it("精确同源 + 部分重叠混合：任何精确同源都使整体需继承", () => {
    const a = snapshot({ id: "r-a", sourceMessageIds: ["m1", "m2"] });
    const exact = snapshot({ id: "r-exact", sourceMessageIds: ["m2", "m1"], lineId: "line-exact" });
    const partial = snapshot({ id: "r-partial", sourceMessageIds: ["m2", "m3"], lineId: "line-p" });
    const r = classifyMatterLineEvidence({
      candidate: a,
      related: [exact, partial],
      decisions: [decision(a, partial)],
    });
    expect(r.outcome).toBe("requires_inherit");
    expect(r.conflicts.some((pair) => pair.status === "requires_inherit")).toBe(true);
  });

  it("rejected/withdrawn 只可走既有修订链；partial 不能借皇帝决定绕过", () => {
    const a = snapshot({ id: "r-a", sourceMessageIds: ["m1", "m2"] });
    const rejectedExact = snapshot({
      id: "r-rejected",
      sourceMessageIds: ["m1", "m2"],
      lineId: "line-old",
      state: "rejected",
    });
    const r1 = classifyMatterLineEvidence({ candidate: a, related: [rejectedExact] });
    expect(r1.outcome).toBe("requires_inherit");

    const partialWithdrawn = snapshot({
      id: "r-withdrawn",
      sourceMessageIds: ["m2", "m9"],
      lineId: "line-old",
      state: "withdrawn",
    });
    const r2 = classifyMatterLineEvidence({
      candidate: a,
      related: [partialWithdrawn],
      decisions: [decision(a, partialWithdrawn)],
    });
    expect(r2.outcome).toBe("blocked");
    expect(r2.conflicts[0]?.status).toBe("blocked");
  });

  it("voided 占位阻断，不能被不相交的合成决策绕过", () => {
    const a = snapshot({ id: "r-a", sourceMessageIds: ["m1"] });
    const voided = snapshot({
      id: "r-voided",
      sourceMessageIds: ["m2"],
      lineId: "line-voided",
      state: "voided",
    });
    const r = classifyMatterLineEvidence({
      candidate: a,
      related: [voided],
      decisions: [decision(a, voided)],
    });
    expect(r.outcome).toBe("blocked");
    expect(r.conflicts[0]?.status).toBe("blocked");
  });

  it("voided/frozen 占位阻断，即使有合成决策", () => {
    const a = snapshot({ id: "r-a", sourceMessageIds: ["m1"] });
    const frozen = snapshot({
      id: "r-frozen",
      sourceMessageIds: ["m2"],
      lineId: "line-frozen",
      state: "frozen",
    });
    const r = classifyMatterLineEvidence({
      candidate: a,
      related: [frozen],
      decisions: [decision(a, frozen)],
    });
    expect(r.outcome).toBe("blocked");
    expect(r.conflicts[0]?.status).toBe("blocked");
    expect(r.conflicts[0]?.decisionEventIds).toEqual([]);
  });

  it("非规范空白来源 ID 直接拒绝，不把 m1 与 m1空格 当不同来源授权", () => {
    const padded = snapshot({ id: "r-padded", sourceMessageIds: ["m1 "] });
    const r1 = classifyMatterLineEvidence({ candidate: padded, related: [] });
    expect(r1.outcome).toBe("insufficient_evidence");
    expect(r1.issues).toContain("CANDIDATE_SOURCE_INCOMPLETE");

    const a = snapshot({ id: "r-a", sourceMessageIds: ["m1"] });
    const badRelated = snapshot({ id: "r-bad", sourceMessageIds: ["m1 "], lineId: "line-b" });
    const r2 = classifyMatterLineEvidence({
      candidate: a,
      related: [badRelated],
      decisions: [decision(a, badRelated)],
    });
    expect(r2.outcome).toBe("insufficient_evidence");
    expect(r2.issues).toContain("SOURCE_EVIDENCE_INCOMPLETE:resolution:r-bad");
  });

  it("来源 ID 子串不绑定：m1 与 m10 是不同来源，不是精确同源", () => {
    const a = snapshot({ id: "r-a", sourceMessageIds: ["m1"] });
    const b = snapshot({ id: "r-b", sourceMessageIds: ["m10"], lineId: "line-b" });
    const r = classifyMatterLineEvidence({ candidate: a, related: [b] });
    expect(r.outcome).toBe("requires_emperor_confirmation");
    expect(r.conflicts[0]?.relation).toBe("disjoint");
    expect(r.conflicts[0]?.overlapMessageIds).toEqual([]);
  });

  it("候选自身副本 scope 对象属性顺序不同仍识别为一致", () => {
    const a = snapshot({
      id: "r-a",
      sourceMessageIds: ["m1"],
      scope: { userId: "u1", saveId: "s1", meetingId: "m1" },
    });
    const sameValuesDifferentOrder = snapshot({
      id: "r-a",
      sourceMessageIds: ["m1"],
      scope: { meetingId: "m1", saveId: "s1", userId: "u1" },
    });
    const r = classifyMatterLineEvidence({ candidate: a, related: [sameValuesDifferentOrder] });
    expect(r.outcome).toBe("first_line_requires_server_creation_entitlement");
    expect(r.issues).not.toContain("SELF_ENTITY_CONFLICT:resolution:r-a");
    expect(r.firstLineCandidate).toBe(true);
  });

  it("重复 related scope 对象属性顺序不同仍正确去重", () => {
    const a = snapshot({ id: "r-a", sourceMessageIds: ["m1"] });
    const b1 = snapshot({
      id: "r-b",
      sourceMessageIds: ["m2"],
      lineId: "line-b",
      scope: { userId: "u1", saveId: "s1", meetingId: "m1" },
    });
    const b2 = snapshot({
      id: "r-b",
      sourceMessageIds: ["m2"],
      lineId: "line-b",
      scope: { meetingId: "m1", saveId: "s1", userId: "u1" },
    });
    const r = classifyMatterLineEvidence({ candidate: a, related: [b1, b2] });
    expect(r.issues).not.toContain("DUPLICATE_ENTITY_CONFLICT:resolution:r-b");
    expect(r.conflicts.length).toBe(1);
    expect(r.outcome).toBe("requires_emperor_confirmation");
  });

  it("候选自身同 ID 跨 scope 不得被排除，UNKNOWN 且不误报首线", () => {
    const a = snapshot({ id: "r-a", sourceMessageIds: ["m1"] });
    const sameIdOtherScope = snapshot({
      id: "r-a",
      sourceMessageIds: ["m1"],
      lineId: "line-other-scope",
      scope: { userId: "u1", saveId: "s2", meetingId: "m1" },
    });
    const r = classifyMatterLineEvidence({ candidate: a, related: [sameIdOtherScope] });
    expect(r.outcome).toBe("insufficient_evidence");
    expect(r.issues).toContain("SELF_ENTITY_CONFLICT:resolution:r-a");
    expect(r.firstLineCandidate).toBe(false);
    expect(r.conflicts).toEqual([]);
  });

  it("候选自身同 ID 状态/来源矛盾不得被吞掉，不能返回首线/ready", () => {
    const a = snapshot({ id: "r-a", sourceMessageIds: ["m1"] });
    const frozenSelf = snapshot({
      id: "r-a",
      sourceMessageIds: ["m1"],
      lineId: "line-existing",
      state: "frozen",
    });
    const r = classifyMatterLineEvidence({ candidate: a, related: [frozenSelf] });
    expect(r.outcome).toBe("insufficient_evidence");
    expect(r.issues).toContain("SELF_ENTITY_CONFLICT:resolution:r-a");
    expect(r.firstLineCandidate).toBe(false);
  });

  it("候选自身完全一致时排除，不产生自比较", () => {
    const a = snapshot({ id: "r-a", sourceMessageIds: ["m1"] });
    const r = classifyMatterLineEvidence({ candidate: a, related: [a] });
    expect(r.outcome).toBe("first_line_requires_server_creation_entitlement");
    expect(r.conflicts).toEqual([]);
  });

  it("related 的 legacy/unknown 来源 fail-closed，不能因同 line 或 decision 返回 ready", () => {
    const a = snapshot({ id: "r-a", sourceMessageIds: ["m1"] });
    const legacy = snapshot({
      id: "r-legacy",
      sourceMessageIds: ["m1"],
      lineId: "line-1",
      origin: "legacy_history",
    });
    const r1 = classifyMatterLineEvidence({
      candidate: a,
      related: [legacy],
      decisions: [decision(a, legacy)],
    });
    expect(r1.outcome).toBe("insufficient_evidence");
    expect(r1.issues.some((issue) => issue.startsWith("RELATED_ORIGIN_UNVERIFIED:"))).toBe(true);
    expect(r1.conflicts).toEqual([]);

    const unknown = snapshot({
      id: "r-unknown",
      sourceMessageIds: ["m2"],
      lineId: "line-2",
      origin: "unknown",
    });
    const r2 = classifyMatterLineEvidence({
      candidate: a,
      related: [unknown],
      decisions: [decision(a, unknown)],
    });
    expect(r2.outcome).toBe("insufficient_evidence");
    expect(r2.issues.some((issue) => issue.startsWith("RELATED_ORIGIN_UNVERIFIED:unknown:"))).toBe(true);
  });

  it("合成 decision 只按 pairKey 匹配；错 pair/错 scope 不能授权", () => {
    const a = snapshot({ id: "r-a", sourceMessageIds: ["m1"] });
    const b = snapshot({ id: "r-b", sourceMessageIds: ["m2"], lineId: "line-b" });
    const c = snapshot({ id: "r-c", sourceMessageIds: ["m3"], lineId: "line-c" });
    const wrongPair: ServerDecisionEvent = {
      ...decision(a, b),
      pairKey: matterLinePairKey(a, c),
    };
    const r = classifyMatterLineEvidence({ candidate: a, related: [b], decisions: [wrongPair] });
    expect(r.outcome).toBe("requires_emperor_confirmation");
    expect(r.conflicts[0]?.decisionEventIds).toEqual([]);
  });

  it("跨 user/save/meeting 是 scope 错误，不能拿外部证据授权", () => {
    const a = snapshot({ id: "r-a", sourceMessageIds: ["m1"] });
    const otherScope = snapshot({
      id: "r-other",
      sourceMessageIds: ["m2"],
      lineId: "line-other",
      scope: { userId: "u1", saveId: "s2", meetingId: "m1" },
    });
    const r = classifyMatterLineEvidence({
      candidate: a,
      related: [otherScope],
      decisions: [{ ...decision(a, otherScope), scope: otherScope.scope }],
    });
    expect(r.outcome).toBe("insufficient_evidence");
    expect(r.issues.some((issue) => issue.startsWith("CROSS_SCOPE_EVIDENCE:"))).toBe(true);
    expect(r.conflicts).toEqual([]);
  });

  it("候选自身排除、重复实体去重、顺序无关", () => {
    const a = snapshot({ id: "r-a", sourceMessageIds: ["m1"] });
    const b = snapshot({ id: "r-b", sourceMessageIds: ["m2"], lineId: "line-b" });
    const c = snapshot({ id: "r-c", sourceMessageIds: ["m3"], lineId: "line-c" });
    const r1 = classifyMatterLineEvidence({ candidate: a, related: [a, b, b, c] });
    const r2 = classifyMatterLineEvidence({ candidate: a, related: [c, b, b] });
    expect(r1.outcome).toBe("requires_emperor_confirmation");
    expect(r1.conflicts.map((p) => p.pairKey)).toEqual(r2.conflicts.map((p) => p.pairKey));
    expect(r1.conflicts.some((p) => p.left.id === "r-a" && p.right.id === "r-a")).toBe(false);
    expect(r1.conflicts.length).toBe(3); // a-b, a-c, b-c；重复 b/自身 a 不重复
  });

  it("同一实体重复但快照不一致 → UNKNOWN", () => {
    const a = snapshot({ id: "r-a", sourceMessageIds: ["m1"] });
    const b1 = snapshot({ id: "r-b", sourceMessageIds: ["m2"], lineId: "line-b" });
    const b2 = snapshot({ id: "r-b", sourceMessageIds: ["m3"], lineId: "line-b" });
    const r = classifyMatterLineEvidence({ candidate: a, related: [b1, b2] });
    expect(r.outcome).toBe("insufficient_evidence");
    expect(r.issues).toContain("DUPLICATE_ENTITY_CONFLICT:resolution:r-b");
  });

  it("同一 line 的 frozen 实体仍阻断，不能被 already_inherited 绕过", () => {
    const a = snapshot({ id: "r-a", sourceMessageIds: ["m1"], lineId: "line-1" });
    const frozen = snapshot({
      id: "r-frozen",
      sourceMessageIds: ["m2"],
      lineId: "line-1",
      state: "frozen",
    });
    const r = classifyMatterLineEvidence({
      candidate: a,
      related: [frozen],
      decisions: [decision(a, frozen)],
    });
    expect(r.outcome).toBe("blocked");
    expect(r.conflicts[0]?.status).toBe("blocked");
  });

  it("root 实体参与完整冲突集、去重与顺序无关", () => {
    const a = snapshot({ id: "r-a", sourceMessageIds: ["m1"] });
    const b = snapshot({ id: "r-b", sourceMessageIds: ["m2"], lineId: "line-b" });
    const root = snapshot({
      kind: "root",
      id: "root-1",
      sourceMessageIds: ["m3"],
      lineId: "line-b",
    });
    const decisions = [decision(a, b, "ev-ab"), decision(a, root, "ev-ar"), decision(b, root, "ev-br")];
    const r1 = classifyMatterLineEvidence({ candidate: a, related: [b, root, b], decisions });
    const r2 = classifyMatterLineEvidence({ candidate: a, related: [root, b], decisions: [...decisions].reverse() });
    expect(r1.outcome).toBe("ready_for_server_transaction");
    expect(r1.conflicts.length).toBe(3);
    expect(r1.conflicts.map((pair) => pair.pairKey)).toEqual(r2.conflicts.map((pair) => pair.pairKey));
  });

  it("首线：空冲突集不能自动授权新独立线，只输出需服务端新建资格", () => {
    const a = snapshot({ id: "r-new", sourceMessageIds: ["m1"] });
    const r = classifyMatterLineEvidence({ candidate: a, related: [] });
    expect(r.outcome).toBe("first_line_requires_server_creation_entitlement");
    expect(r.firstLineCandidate).toBe(true);
    expect(r.conflicts).toEqual([]);
  });

  it("旧数据/非服务端来源首线不追认，返回 UNKNOWN", () => {
    const a = snapshot({ id: "r-old", sourceMessageIds: ["m1"], origin: "legacy_history" });
    const r = classifyMatterLineEvidence({ candidate: a, related: [] });
    expect(r.outcome).toBe("insufficient_evidence");
    expect(r.issues).toContain("CANDIDATE_ORIGIN_UNVERIFIED:legacy_history");
    expect(r.firstLineCandidate).toBe(false);
  });

  it("空来源/空集合不能授权：候选缺来源 → UNKNOWN", () => {
    const a = snapshot({ id: "r-empty", sourceMessageIds: [] });
    const r = classifyMatterLineEvidence({ candidate: a, related: [] });
    expect(r.outcome).toBe("insufficient_evidence");
    expect(r.issues).toContain("CANDIDATE_SOURCE_INCOMPLETE");
  });

  it("已撤销/重复 decision 不能授权；顺序无关", () => {
    const a = snapshot({ id: "r-a", sourceMessageIds: ["m1"] });
    const b = snapshot({ id: "r-b", sourceMessageIds: ["m2"], lineId: "line-b" });
    const revoked = { ...decision(a, b, "ev-revoked"), revoked: true };
    const r = classifyMatterLineEvidence({ candidate: a, related: [b], decisions: [revoked] });
    expect(r.outcome).toBe("requires_emperor_confirmation");
    expect(r.conflicts[0]?.decisionEventIds).toEqual([]);
  });
});
