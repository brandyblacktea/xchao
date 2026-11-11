import { describe, expect, it, vi } from "vitest";

import {
  deriveLegacyRootState,
  detectLegacyGroupConflict,
  deriveLegacyCurrentWorkflowId,
} from "@/lib/workflow/p2/legacy-root-conflicts";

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

describe("t07-p2 legacy R21", () => {
  it("rejected + draft(parent=null) → conflict_frozen", () => {
    const rows = [
      { id: "r", status: "rejected" },
      { id: "d", status: "draft", parentWorkflowId: null },
    ];
    expect(detectLegacyGroupConflict(rows)).toBe(true);
    expect(deriveLegacyRootState(rows)).toBe("conflict_frozen");
  });

  it("self-parent → frozen", () => {
    expect(
      deriveLegacyRootState([{ id: "d", status: "draft", parentWorkflowId: "d" }]),
    ).toBe("conflict_frozen");
  });

  it("rejected cycle → frozen", () => {
    const rows = [
      { id: "a", status: "rejected", parentWorkflowId: "b" },
      { id: "b", status: "rejected", parentWorkflowId: "a" },
    ];
    expect(detectLegacyGroupConflict(rows)).toBe(true);
  });

  it("executedVersion != null (0) → executed", () => {
    expect(
      deriveLegacyRootState([{ id: "a", status: "approved", executedVersion: 0 }]),
    ).toBe("executed");
  });

  it("invalid executedVersion → frozen", () => {
    expect(
      deriveLegacyRootState([{ id: "a", status: "approved", executedVersion: -1 }]),
    ).toBe("conflict_frozen");
  });
});

describe("t07-p2 legacy R26", () => {
  it("withdrawn parent rejected with intent/time mismatch → frozen", () => {
    const rows = [
      { id: "r", status: "rejected", intentType: "A", createdAtMs: 2 },
      { id: "w", status: "withdrawn", parentWorkflowId: "r", intentType: "B", createdAtMs: 1 },
    ];
    expect(detectLegacyGroupConflict(rows)).toBe(true);
    expect(deriveLegacyRootState(rows)).toBe("conflict_frozen");
  });

  it("equal time parent/child → frozen", () => {
    const rows = [
      { id: "r", status: "rejected", createdAtMs: 100 },
      { id: "d", status: "draft", parentWorkflowId: "r", createdAtMs: 100 },
    ];
    expect(detectLegacyGroupConflict(rows)).toBe(true);
  });

  it("rejected + valid draft successor → open + current=d", () => {
    const rows = [
      { id: "r", status: "rejected", intentType: "grant", createdAtMs: 1 },
      {
        id: "d",
        status: "draft",
        parentWorkflowId: "r",
        intentType: "grant",
        createdAtMs: 2,
        inheritTrust: "explicit_revision" as const,
      },
    ];
    expect(detectLegacyGroupConflict(rows)).toBe(false);
    expect(deriveLegacyRootState(rows)).toBe("open");
    expect(deriveLegacyCurrentWorkflowId(rows)).toBe("d");
  });
});

describe("t07-p2 legacy R28–R30", () => {
  it("R28: rejected + draft(parent=r) without intent/time/trust → frozen", () => {
    const rows = [
      { id: "r", status: "rejected" },
      { id: "d", status: "draft", parentWorkflowId: "r" },
    ];
    expect(detectLegacyGroupConflict(rows)).toBe(true);
    expect(deriveLegacyRootState(rows)).toBe("conflict_frozen");
    expect(deriveLegacyCurrentWorkflowId(rows)).toBeNull();
  });

  it("R28b: tab-only intent on trusted chain → frozen (align SQL trim whitespace)", () => {
    const tab = "\t";
    const rows = [
      { id: "r", status: "rejected", intentType: tab, createdAtMs: 1 },
      {
        id: "d",
        status: "draft",
        parentWorkflowId: "r",
        intentType: tab,
        createdAtMs: 2,
        inheritTrust: "explicit_revision" as const,
      },
    ];
    expect(detectLegacyGroupConflict(rows)).toBe(true);
    expect(deriveLegacyRootState(rows)).toBe("conflict_frozen");
  });

  it.each([
    ["U+00A0 NBSP", "\u00A0"],
    ["U+FEFF BOM", "\uFEFF"],
    ["U+202F narrow NBSP", "\u202F"],
  ] as const)("R28c: %s-only intent on trusted chain → frozen (JS trim)", (_label, ch) => {
    const rows = [
      { id: "r", status: "rejected", intentType: ch, createdAtMs: 1 },
      {
        id: "d",
        status: "draft",
        parentWorkflowId: "r",
        intentType: ch,
        createdAtMs: 2,
        inheritTrust: "explicit_revision" as const,
      },
    ];
    expect(detectLegacyGroupConflict(rows)).toBe(true);
    expect(deriveLegacyRootState(rows)).toBe("conflict_frozen");
  });

  it("R29: executed approved + orphan draft → frozen, current null", () => {
    const rows = [
      { id: "a", status: "approved", executedVersion: 1, createdAtMs: 1 },
      { id: "d", status: "draft", createdAtMs: 2 },
    ];
    expect(detectLegacyGroupConflict(rows)).toBe(true);
    expect(deriveLegacyRootState(rows)).toBe("conflict_frozen");
    expect(deriveLegacyCurrentWorkflowId(rows)).toBeNull();
  });

  it("R30: r→w→d unique chain → open, current=d", () => {
    const rows = [
      { id: "r", status: "rejected", intentType: "g", createdAtMs: 1 },
      {
        id: "w",
        status: "withdrawn",
        parentWorkflowId: "r",
        intentType: "g",
        createdAtMs: 2,
        inheritTrust: "explicit_revision" as const,
      },
      {
        id: "d",
        status: "draft",
        parentWorkflowId: "w",
        intentType: "g",
        createdAtMs: 3,
        inheritTrust: "explicit_revision" as const,
      },
    ];
    expect(detectLegacyGroupConflict(rows)).toBe(false);
    expect(deriveLegacyRootState(rows)).toBe("open");
    expect(deriveLegacyCurrentWorkflowId(rows)).toBe("d");
  });

  it("R30: fork two drafts from same w → frozen", () => {
    const rows = [
      { id: "r", status: "rejected", intentType: "g", createdAtMs: 1 },
      { id: "w", status: "withdrawn", parentWorkflowId: "r", intentType: "g", createdAtMs: 2, inheritTrust: "explicit_revision" as const },
      {
        id: "d1",
        status: "draft",
        parentWorkflowId: "w",
        intentType: "g",
        createdAtMs: 3,
        inheritTrust: "explicit_revision" as const,
      },
      {
        id: "d2",
        status: "awaiting_review",
        parentWorkflowId: "w",
        intentType: "g",
        createdAtMs: 4,
        inheritTrust: "explicit_revision" as const,
      },
    ];
    expect(detectLegacyGroupConflict(rows)).toBe(true);
  });
});

describe("t07-p2 legacy R31", () => {
  it("independent rejected r + unrelated w→d → frozen", () => {
    const rows = [
      { id: "r", status: "rejected", intentType: "g", createdAtMs: 1 },
      {
        id: "w",
        status: "withdrawn",
        intentType: "g",
        createdAtMs: 5,
        inheritTrust: "explicit_revision" as const,
      },
      {
        id: "d",
        status: "draft",
        parentWorkflowId: "w",
        intentType: "g",
        createdAtMs: 6,
        inheritTrust: "explicit_revision" as const,
      },
    ];
    expect(detectLegacyGroupConflict(rows)).toBe(true);
    expect(deriveLegacyCurrentWorkflowId(rows)).toBeNull();
  });

  it("r→w1→d plus r→w2 fork → frozen", () => {
    const rows = [
      { id: "r", status: "rejected", intentType: "g", createdAtMs: 1 },
      {
        id: "w1",
        status: "withdrawn",
        parentWorkflowId: "r",
        intentType: "g",
        createdAtMs: 2,
        inheritTrust: "explicit_revision" as const,
      },
      {
        id: "w2",
        status: "withdrawn",
        parentWorkflowId: "r",
        intentType: "g",
        createdAtMs: 3,
        inheritTrust: "explicit_revision" as const,
      },
      {
        id: "d",
        status: "draft",
        parentWorkflowId: "w1",
        intentType: "g",
        createdAtMs: 4,
        inheritTrust: "explicit_revision" as const,
      },
    ];
    expect(detectLegacyGroupConflict(rows)).toBe(true);
  });

  it("r→w without inheritTrust on edge → frozen", () => {
    const rows = [
      { id: "r", status: "rejected", intentType: "g", createdAtMs: 1 },
      { id: "w", status: "withdrawn", parentWorkflowId: "r", intentType: "g", createdAtMs: 2 },
      {
        id: "d",
        status: "draft",
        parentWorkflowId: "w",
        intentType: "g",
        createdAtMs: 3,
        inheritTrust: "explicit_revision" as const,
      },
    ];
    expect(detectLegacyGroupConflict(rows)).toBe(true);
  });

  it("NaN createdAtMs → frozen", () => {
    const rows = [
      { id: "r", status: "rejected", intentType: "g", createdAtMs: 1 },
      {
        id: "d",
        status: "draft",
        parentWorkflowId: "r",
        intentType: "g",
        createdAtMs: Number.NaN,
        inheritTrust: "explicit_revision" as const,
      },
    ];
    expect(detectLegacyGroupConflict(rows)).toBe(true);
  });
});

type LegacyRowFixture = Parameters<typeof deriveLegacyRootState>[0];

describe("t07-p2 legacy R32 无活动稿整组单链", () => {
  const trust = "explicit_revision" as const;
  const g = "grant";

  it.each([
    {
      name: "M27 独立 rejected + 独立 withdrawn → frozen/null",
      rows: [
        { id: "r", status: "rejected", intentType: g, createdAtMs: 1 },
        { id: "w", status: "withdrawn", intentType: g, createdAtMs: 2 },
      ] satisfies LegacyRowFixture,
      conflict: true,
      state: "conflict_frozen",
      current: null,
    },
    {
      name: "M28 两个独立 withdrawn → frozen",
      rows: [
        { id: "w1", status: "withdrawn", intentType: g, createdAtMs: 1 },
        { id: "w2", status: "withdrawn", intentType: g, createdAtMs: 2 },
      ] satisfies LegacyRowFixture,
      conflict: true,
      state: "conflict_frozen",
      current: null,
    },
    {
      name: "M29 可信 r→w 无活动 → withdrawn",
      rows: [
        { id: "r", status: "rejected", intentType: g, createdAtMs: 1 },
        {
          id: "w",
          status: "withdrawn",
          parentWorkflowId: "r",
          intentType: g,
          createdAtMs: 2,
          inheritTrust: trust,
        },
      ] satisfies LegacyRowFixture,
      conflict: false,
      state: "withdrawn",
      current: null,
    },
    {
      name: "M30 voided + 无关 rejected 仍 voided 占位",
      rows: [
        { id: "a", status: "rejected", intentType: g, createdAtMs: 1 },
        { id: "v", status: "voided", createdAtMs: 2 },
      ] satisfies LegacyRowFixture,
      conflict: false,
      state: "voided",
      current: null,
    },
    {
      name: "M31 无关 approved + 可信 r→w → frozen",
      rows: [
        { id: "ap", status: "approved", createdAtMs: 0 },
        { id: "r", status: "rejected", intentType: g, createdAtMs: 1 },
        {
          id: "w",
          status: "withdrawn",
          parentWorkflowId: "r",
          intentType: g,
          createdAtMs: 2,
          inheritTrust: trust,
        },
      ] satisfies LegacyRowFixture,
      conflict: true,
      state: "conflict_frozen",
      current: null,
    },
    {
      name: "M32 可信 r→w→d 无分叉 → open",
      rows: [
        { id: "r", status: "rejected", intentType: g, createdAtMs: 1 },
        {
          id: "w",
          status: "withdrawn",
          parentWorkflowId: "r",
          intentType: g,
          createdAtMs: 2,
          inheritTrust: trust,
        },
        {
          id: "d",
          status: "awaiting_drafter",
          parentWorkflowId: "w",
          intentType: g,
          createdAtMs: 3,
          inheritTrust: trust,
        },
      ] satisfies LegacyRowFixture,
      conflict: false,
      state: "open",
      current: "d",
    },
  ] as const)("$name", ({ rows, conflict, state, current }) => {
    expect(detectLegacyGroupConflict(rows)).toBe(conflict);
    expect(deriveLegacyRootState(rows)).toBe(state);
    expect(deriveLegacyCurrentWorkflowId(rows)).toBe(current);
  });

  it("legacy 已执行单行仍 executed", () => {
    expect(
      deriveLegacyRootState([{ id: "x", status: "approved", executedVersion: 1, createdAtMs: 1 }]),
    ).toBe("executed");
  });
});

describe("t07-p2 legacy R33 可信 approved 后继", () => {
  const trust = "explicit_revision" as const;
  const intent = "grant";

  it.each([
    {
      name: "M33 可信 rejected→approved 未执行 → approved",
      rows: [
        { id: "r", status: "rejected", intentType: intent, createdAtMs: 1 },
        {
          id: "a",
          status: "approved",
          parentWorkflowId: "r",
          intentType: intent,
          createdAtMs: 2,
          inheritTrust: trust,
        },
      ] satisfies LegacyRowFixture,
      conflict: false,
      state: "approved",
      current: null,
    },
    {
      name: "M34 可信 withdrawn→approved",
      rows: [
        { id: "w", status: "withdrawn", intentType: intent, createdAtMs: 1 },
        {
          id: "a",
          status: "approved",
          parentWorkflowId: "w",
          intentType: intent,
          createdAtMs: 2,
          inheritTrust: trust,
        },
      ] satisfies LegacyRowFixture,
      conflict: false,
      state: "approved",
      current: null,
    },
    {
      name: "M35 rejected→approved 缺 inheritTrust → frozen",
      rows: [
        { id: "r", status: "rejected", intentType: intent, createdAtMs: 1 },
        { id: "a", status: "approved", parentWorkflowId: "r", intentType: intent, createdAtMs: 2 },
      ] satisfies LegacyRowFixture,
      conflict: true,
      state: "conflict_frozen",
      current: null,
    },
    {
      name: "M36 两个独立 approved → frozen",
      rows: [
        { id: "a1", status: "approved", intentType: intent, createdAtMs: 1 },
        { id: "a2", status: "approved", intentType: intent, createdAtMs: 2 },
      ] satisfies LegacyRowFixture,
      conflict: true,
      state: "conflict_frozen",
      current: null,
    },
    {
      name: "M37 独立 rejected + 独立 approved → frozen",
      rows: [
        { id: "r", status: "rejected", intentType: intent, createdAtMs: 1 },
        { id: "a", status: "approved", intentType: intent, createdAtMs: 2 },
      ] satisfies LegacyRowFixture,
      conflict: true,
      state: "conflict_frozen",
      current: null,
    },
    {
      name: "M38 voided + 可信 r→a → voided 占位",
      rows: [
        { id: "r", status: "rejected", intentType: intent, createdAtMs: 1 },
        {
          id: "a",
          status: "approved",
          parentWorkflowId: "r",
          intentType: intent,
          createdAtMs: 2,
          inheritTrust: trust,
        },
        { id: "v", status: "voided", createdAtMs: 3 },
      ] satisfies LegacyRowFixture,
      conflict: false,
      state: "voided",
      current: null,
    },
    {
      name: "M39 已执行 approved 单行 → executed",
      rows: [{ id: "x", status: "approved", executedVersion: 2, createdAtMs: 1 }] satisfies LegacyRowFixture,
      conflict: false,
      state: "executed",
      current: null,
    },
  ] as const)("$name", ({ rows, conflict, state, current }) => {
    expect(detectLegacyGroupConflict(rows)).toBe(conflict);
    expect(deriveLegacyRootState(rows)).toBe(state);
    expect(deriveLegacyCurrentWorkflowId(rows)).toBe(current);
  });
});

describe("t07-p2 legacy R34 多级终态→approved", () => {
  const trust = "explicit_revision" as const;
  const intent = "grant";

  it.each([
    {
      name: "M40 可信 rejected→withdrawn→approved",
      rows: [
        { id: "r", status: "rejected", intentType: intent, createdAtMs: 1 },
        {
          id: "w",
          status: "withdrawn",
          parentWorkflowId: "r",
          intentType: intent,
          createdAtMs: 2,
          inheritTrust: trust,
        },
        {
          id: "a",
          status: "approved",
          parentWorkflowId: "w",
          intentType: intent,
          createdAtMs: 3,
          inheritTrust: trust,
        },
      ] satisfies LegacyRowFixture,
      conflict: false,
      state: "approved",
      current: null,
    },
    {
      name: "M41 可信 withdrawn→rejected→approved",
      rows: [
        { id: "w", status: "withdrawn", intentType: intent, createdAtMs: 1 },
        {
          id: "r",
          status: "rejected",
          parentWorkflowId: "w",
          intentType: intent,
          createdAtMs: 2,
          inheritTrust: trust,
        },
        {
          id: "a",
          status: "approved",
          parentWorkflowId: "r",
          intentType: intent,
          createdAtMs: 3,
          inheritTrust: trust,
        },
      ] satisfies LegacyRowFixture,
      conflict: false,
      state: "approved",
      current: null,
    },
    {
      name: "M42 r→w→approved 末边缺 inheritTrust → frozen",
      rows: [
        { id: "r", status: "rejected", intentType: intent, createdAtMs: 1 },
        {
          id: "w",
          status: "withdrawn",
          parentWorkflowId: "r",
          intentType: intent,
          createdAtMs: 2,
          inheritTrust: trust,
        },
        { id: "a", status: "approved", parentWorkflowId: "w", intentType: intent, createdAtMs: 3 },
      ] satisfies LegacyRowFixture,
      conflict: true,
      state: "conflict_frozen",
      current: null,
    },
    {
      name: "M43 r→w→approved 中 r→w 缺 inheritTrust → frozen",
      rows: [
        { id: "r", status: "rejected", intentType: intent, createdAtMs: 1 },
        { id: "w", status: "withdrawn", parentWorkflowId: "r", intentType: intent, createdAtMs: 2 },
        {
          id: "a",
          status: "approved",
          parentWorkflowId: "w",
          intentType: intent,
          createdAtMs: 3,
          inheritTrust: trust,
        },
      ] satisfies LegacyRowFixture,
      conflict: true,
      state: "conflict_frozen",
      current: null,
    },
    {
      name: "M44 独立 rejected + 无关 w→approved → frozen",
      rows: [
        { id: "r", status: "rejected", intentType: intent, createdAtMs: 1 },
        { id: "w", status: "withdrawn", intentType: intent, createdAtMs: 5 },
        {
          id: "a",
          status: "approved",
          parentWorkflowId: "w",
          intentType: intent,
          createdAtMs: 6,
          inheritTrust: trust,
        },
      ] satisfies LegacyRowFixture,
      conflict: true,
      state: "conflict_frozen",
      current: null,
    },
    {
      name: "M45 r→w1/w2 分叉后 w1→approved → frozen",
      rows: [
        { id: "r", status: "rejected", intentType: intent, createdAtMs: 1 },
        {
          id: "w1",
          status: "withdrawn",
          parentWorkflowId: "r",
          intentType: intent,
          createdAtMs: 2,
          inheritTrust: trust,
        },
        {
          id: "w2",
          status: "withdrawn",
          parentWorkflowId: "r",
          intentType: intent,
          createdAtMs: 3,
          inheritTrust: trust,
        },
        {
          id: "a",
          status: "approved",
          parentWorkflowId: "w1",
          intentType: intent,
          createdAtMs: 4,
          inheritTrust: trust,
        },
      ] satisfies LegacyRowFixture,
      conflict: true,
      state: "conflict_frozen",
      current: null,
    },
    {
      name: "M46 voided + 可信 r→w→approved → voided",
      rows: [
        { id: "r", status: "rejected", intentType: intent, createdAtMs: 1 },
        {
          id: "w",
          status: "withdrawn",
          parentWorkflowId: "r",
          intentType: intent,
          createdAtMs: 2,
          inheritTrust: trust,
        },
        {
          id: "a",
          status: "approved",
          parentWorkflowId: "w",
          intentType: intent,
          createdAtMs: 3,
          inheritTrust: trust,
        },
        { id: "v", status: "voided", createdAtMs: 4 },
      ] satisfies LegacyRowFixture,
      conflict: false,
      state: "voided",
      current: null,
    },
    {
      name: "M47 已执行 approved 单行 → executed（旧协议）",
      rows: [
        { id: "x", status: "approved", executedVersion: 1, intentType: intent, createdAtMs: 1 },
      ] satisfies LegacyRowFixture,
      conflict: false,
      state: "executed",
      current: null,
    },
  ] as const)("$name", ({ rows, conflict, state, current }) => {
    expect(detectLegacyGroupConflict(rows)).toBe(conflict);
    expect(deriveLegacyRootState(rows)).toBe(state);
    expect(deriveLegacyCurrentWorkflowId(rows)).toBe(current);
  });

  it("R34 合成：r→w→a 与 w→r→a 均非 frozen", () => {
    const mk = (
      chain: "rwa" | "wra",
    ): LegacyRowFixture => {
      if (chain === "rwa") {
        return [
          { id: "r", status: "rejected", intentType: intent, createdAtMs: 1 },
          {
            id: "w",
            status: "withdrawn",
            parentWorkflowId: "r",
            intentType: intent,
            createdAtMs: 2,
            inheritTrust: trust,
          },
          {
            id: "a",
            status: "approved",
            parentWorkflowId: "w",
            intentType: intent,
            createdAtMs: 3,
            inheritTrust: trust,
          },
        ];
      }
      return [
        { id: "w", status: "withdrawn", intentType: intent, createdAtMs: 1 },
        {
          id: "r",
          status: "rejected",
          parentWorkflowId: "w",
          intentType: intent,
          createdAtMs: 2,
          inheritTrust: trust,
        },
        {
          id: "a",
          status: "approved",
          parentWorkflowId: "r",
          intentType: intent,
          createdAtMs: 3,
          inheritTrust: trust,
        },
      ];
    };
    for (const c of ["rwa", "wra"] as const) {
      const rows = mk(c);
      expect(detectLegacyGroupConflict(rows)).toBe(false);
      expect(deriveLegacyRootState(rows)).toBe("approved");
    }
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

  it("404 when resolution draft does not exist", async () => {
    vi.resetModules();
    vi.doMock("@/lib/api", async () => {
      const actual = await vi.importActual<typeof import("@/lib/api")>("@/lib/api");
      return {
        ...actual,
        apiUser: async () => ({ user: { id: "00000000-0000-0000-0000-000000000001" } }),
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
    expect(res.status).toBe(404);
    const body = (await res.json()) as { error?: string };
    expect(body.error).toContain("决议草稿不存在");
  });
});
