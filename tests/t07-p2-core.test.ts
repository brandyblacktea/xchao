import { describe, expect, it, vi } from "vitest";

import { verifyConfirmationTokenV2, signConfirmationTokenV2 } from "@/lib/workflow/p2/confirmation-token-v2";
import { workflowEnvelopeFingerprint } from "@/lib/workflow/p2/envelope-v2";
import {
  evaluateFastEligibility,
  parseSimpleGrantFullSource,
} from "@/lib/workflow/p2/fast-eligibility";
import { deriveLegacyRootState, detectLegacyGroupConflict } from "@/lib/workflow/p2/legacy-root-conflicts";
import {
  resolveMatterLineAttribution,
  resolveMatterLineAttributionLegacyExplicitNew,
} from "@/lib/workflow/p2/meeting-attribution";

describe("t07-p2 legacy R18", () => {
  it("M1 voided+rejected → voided when no F10", () => {
    expect(
      deriveLegacyRootState([
        { id: "a", status: "rejected" },
        { id: "b", status: "voided" },
      ]),
    ).toBe("voided");
  });

  it("voided + 2 drafts → conflict_frozen (F10)", () => {
    const rows = [
      { id: "v", status: "voided" },
      { id: "d1", status: "draft" },
      { id: "d2", status: "awaiting_review" },
    ];
    expect(detectLegacyGroupConflict(rows)).toBe(true);
    expect(deriveLegacyRootState(rows)).toBe("conflict_frozen");
  });

  it("executed via executedVersion not status", () => {
    expect(
      deriveLegacyRootState([{ id: "a", status: "approved", executedVersion: 2 }]),
    ).toBe("executed");
  });

  it("approved + draft with parent→approved still frozen (F6)", () => {
    const rows = [
      { id: "a", status: "approved" },
      { id: "d", status: "draft", parentWorkflowId: "a" },
    ];
    expect(deriveLegacyRootState(rows)).toBe("conflict_frozen");
  });

  it("bogus parent → frozen", () => {
    expect(
      deriveLegacyRootState([{ id: "d", status: "draft", parentWorkflowId: "missing" }]),
    ).toBe("conflict_frozen");
  });
});

describe("t07-p2 meeting R17", () => {
  const existing = [
    { resolutionId: "r1", matterLineId: "line-1", sourceMessageIds: ["m1", "m2"] },
  ];

  it("explicitNewMatterLine true → UNKNOWN (not new_line)", () => {
    const r = resolveMatterLineAttributionLegacyExplicitNew({
      existingResolutions: existing,
      matterLines: [{ matterLineId: "line-1", anchorMessageIds: ["m1", "m2"] }],
      sourceMessageIds: ["m1", "m2"],
      explicitNewMatterLine: true,
    });
    expect(r.ok).toBe(false);
  });

  it("same ids without inherit → REQUIRES_INHERIT", () => {
    const r = resolveMatterLineAttribution({
      existingResolutions: existing,
      matterLines: [{ matterLineId: "line-1", anchorMessageIds: ["m1", "m2"] }],
      sourceMessageIds: ["m2", "m1"],
    });
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.errorCode).toBe("MATTER_LINE_REQUIRES_INHERIT");
  });

  it("server line bind with matching anchor", () => {
    const r = resolveMatterLineAttribution({
      existingResolutions: [],
      matterLines: [{ matterLineId: "line-2", anchorMessageIds: ["m9"] }],
      sourceMessageIds: ["m9"],
      serverMatterLineId: "line-2",
    });
    expect(r.ok).toBe(true);
    if (r.ok) expect(r.action).toBe("bind_server_line");
  });
});

describe("t07-p2 fast R19", () => {
  it("拨银1万100两 parser returns null", () => {
    expect(parseSimpleGrantFullSource("拨银1万100两")).toBeNull();
  });

  it("mixed amount text + 100两 payload ineligible", () => {
    const r = evaluateFastEligibility({
      sourceKind: "single_message",
      sourceText: "拨银1万100两",
      oracleText: "拨银1万100两",
      actionPayload: { actType: "拨款", proposal: { amount: "100", amount_unit: "两" } },
    });
    expect(r.eligible).toBe(false);
  });

  it("extra target not in source ineligible", () => {
    const r = evaluateFastEligibility({
      sourceKind: "single_message",
      sourceText: "拨银100两",
      oracleText: "拨银100两",
      actionPayload: {
        actType: "拨款",
        proposal: { amount: "100", amount_unit: "两", target: "户部" },
      },
    });
    expect(r.eligible).toBe(false);
    expect(r.reasons).toContain("GRANT_PAYLOAD_SOURCE_MISMATCH");
  });

  it("summon bool-only trust ineligible", () => {
    const r = evaluateFastEligibility({
      sourceKind: "summon",
      sourceText: "拨银100两",
      oracleText: "拨银100两",
      actionPayload: { actType: "拨款", proposal: { amount: "100", amount_unit: "两" } },
      summonTrust: {
        readerVersion: 0,
        roundClosed: true,
        messageIdsComplete: true,
      } as unknown as import("@/lib/workflow/p2/fast-eligibility").SummonTrustEvidence,
    });
    expect(r.eligible).toBe(false);
  });
});

describe("t07-p2 envelope/token R20", () => {
  it("envelope fingerprint stable order", () => {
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
    expect(workflowEnvelopeFingerprint(base)).toHaveLength(32);
  });

  it("token verify exp", () => {
    const secret = "test-secret";
    const token = signConfirmationTokenV2(
      {
        v: 2,
        userId: "u",
        saveId: "s",
        workflowId: "w",
        contentRevision: 7,
        envelopeFp: "fp",
        exp: 1,
        scope: "workflow_confirm",
      },
      secret,
    );
    const v = verifyConfirmationTokenV2(token, secret, 9999);
    expect(v.ok).toBe(false);
  });
});

describe("t07-p2 decree route", () => {
  it("401 unauthenticated", async () => {
    vi.resetModules();
    vi.doMock("@/lib/api", async () => {
      const actual = await vi.importActual<typeof import("@/lib/api")>("@/lib/api");
      return {
        ...actual,
        apiUser: async () => ({ response: actual.fail(401, "未登录", 401) }),
      };
    });
    const { POST } = await import(
      "@/app/api/saves/[id]/meetings/[meetingId]/resolutions/[resolutionId]/decree/route"
    );
    const res = await POST(new Request("http://local/x", { method: "POST" }), {
      params: Promise.resolve({ id: "s", meetingId: "m", resolutionId: "r" }),
    });
    expect(res.status).toBe(401);
  });

  it("400 missing idempotency key", async () => {
    vi.resetModules();
    vi.doMock("@/lib/api", async () => {
      const actual = await vi.importActual<typeof import("@/lib/api")>("@/lib/api");
      return {
        ...actual,
        apiUser: async () => ({ user: { id: "u" } }),
      };
    });
    const { POST } = await import(
      "@/app/api/saves/[id]/meetings/[meetingId]/resolutions/[resolutionId]/decree/route"
    );
    const res = await POST(new Request("http://local/x", { method: "POST" }), {
      params: Promise.resolve({ id: "s", meetingId: "m", resolutionId: "r" }),
    });
    expect(res.status).toBe(400);
  });

  it("503 when authed with key", async () => {
    vi.resetModules();
    vi.doMock("@/lib/api", async () => {
      const actual = await vi.importActual<typeof import("@/lib/api")>("@/lib/api");
      return {
        ...actual,
        apiUser: async () => ({ user: { id: "u" } }),
      };
    });
    const { POST } = await import(
      "@/app/api/saves/[id]/meetings/[meetingId]/resolutions/[resolutionId]/decree/route"
    );
    const res = await POST(
      new Request("http://local/x", {
        method: "POST",
        headers: { "Idempotency-Key": "k" },
      }),
      { params: Promise.resolve({ id: "s", meetingId: "m", resolutionId: "r" }) },
    );
    expect(res.status).toBe(503);
    const body = (await res.json()) as { error?: string };
    expect(body.error).toContain("MEETING_DECREE_DISABLED");
  });
});
