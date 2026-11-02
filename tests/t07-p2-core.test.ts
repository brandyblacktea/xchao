import { describe, expect, it } from "vitest";

import {
  assertGrantPayloadMatchesSource,
  evaluateFastEligibility,
  matchFullSourceSimpleGrant,
} from "@/lib/workflow/p2/fast-eligibility";
import { deriveLegacyRootState, detectLegacyGroupConflict } from "@/lib/workflow/p2/legacy-root-conflicts";
import { resolveMatterLineAttribution } from "@/lib/workflow/p2/meeting-attribution";
import { workflowEnvelopeFingerprint } from "@/lib/workflow/p2/envelope-v2";

describe("t07-p2 legacy root conflicts", () => {
  it("M1 voided+rejected → voided", () => {
    const rows = [
      { id: "a", status: "rejected" },
      { id: "b", status: "voided" },
    ];
    expect(deriveLegacyRootState(rows)).toBe("voided");
  });

  it("M8 rejected + draft without parent → frozen", () => {
    const rows = [
      { id: "a", status: "rejected" },
      { id: "b", status: "draft", parentWorkflowId: null },
    ];
    expect(detectLegacyGroupConflict(rows)).toBe(true);
    expect(deriveLegacyRootState(rows)).toBe("conflict_frozen");
  });

  it("M9 approved + awaiting_review → frozen but approved row exists", () => {
    const rows = [
      { id: "a", status: "approved" },
      { id: "b", status: "awaiting_review" },
    ];
    expect(deriveLegacyRootState(rows)).toBe("conflict_frozen");
  });
});

describe("t07-p2 fast eligibility", () => {
  it("composite source 拨银并查办", () => {
    const m = matchFullSourceSimpleGrant("拨银一百两并查办甲");
    expect(m.composite).toBe(true);
    expect(m.ok).toBe(false);
  });

  it("single grant eligible", () => {
    const r = evaluateFastEligibility({
      sourceKind: "single_message",
      sourceText: "拨银一百两",
      oracleText: "拨银一百两",
      actionPayload: { actType: "拨款", proposal: { amount: "100", amount_unit: "两" } },
    });
    expect(r.eligible).toBe(true);
  });

  it("payload amount mismatch", () => {
    expect(
      assertGrantPayloadMatchesSource("拨银一百两", {
        proposal: { amount: "50", amount_unit: "两" },
      }),
    ).toBe(false);
  });

  it("summon incomplete defaults O2", () => {
    const r = evaluateFastEligibility({
      sourceKind: "summon",
      sourceText: "拨银一百两",
      oracleText: "拨银一百两",
      actionPayload: { actType: "拨款", proposal: { amount: "100", amount_unit: "两" } },
      summonTrust: { roundClosed: false, messageIdsComplete: false },
    });
    expect(r.eligible).toBe(false);
    expect(r.reasons).toContain("SUMMON_INCOMPLETE_O2");
  });
});

describe("t07-p2 meeting attribution", () => {
  const existing = [
    {
      resolutionId: "r1",
      matterLineId: "line-1",
      sourceMessageIds: ["m1", "m2"],
    },
  ];

  it("same message ids without inherit → requires inherit", () => {
    const r = resolveMatterLineAttribution({
      existing,
      sourceMessageIds: ["m2", "m1"],
    });
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.errorCode).toBe("MATTER_LINE_REQUIRES_INHERIT");
  });

  it("explicit new line allowed", () => {
    const r = resolveMatterLineAttribution({
      existing,
      sourceMessageIds: ["m9"],
      explicitNewMatterLine: true,
    });
    expect(r.ok).toBe(true);
    if (r.ok) expect(r.action).toBe("new_line");
  });

  it("unknown overlap partial", () => {
    const r = resolveMatterLineAttribution({
      existing,
      sourceMessageIds: ["m1", "m3"],
    });
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.errorCode).toBe("MATTER_ATTRIBUTION_UNKNOWN");
  });
});

describe("t07-p2 envelope v2", () => {
  it("contentRevision stable for execute recalc", () => {
    const base = {
      protocolVersion: 2 as const,
      sourceRootId: "root",
      sourceKind: "single_message",
      sourceVersion: 1,
      sourceFingerprint: "fp",
      saveId: "s",
      workflowId: "w",
      contentRevision: 7,
      routeMode: "fast" as const,
      actionPayloadFp: "a",
      oracleTextFp: "o",
      edictRevision: 0,
      edictFp: null,
      drafterCharacterId: null,
      drafterAppointmentId: null,
      drafterOrgRevision: null,
      singleActionAckFp: "ack",
    };
    const fp7 = workflowEnvelopeFingerprint(base);
    const fp8 = workflowEnvelopeFingerprint({ ...base, contentRevision: 8 });
    expect(fp7).not.toBe(fp8);
  });
});
