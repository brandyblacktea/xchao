import { describe, expect, it } from "vitest";

import {
  applyHandwrittenEdict,
  applyModelGenerationResult,
  approveEdictAwaitingSeal,
  InMemoryDrafterStore,
  isP2DrafterExecutionEligible,
  reassignDrafter,
  startModelGeneration,
  submitEdictForReview,
  withdrawDrafterWorkflow,
  type DrafterAuthorityPort,
  type DrafterWorkflowSnapshot,
} from "@/lib/workflow/p2-drafter-core";

function baseRow(over: Partial<DrafterWorkflowSnapshot> = {}): DrafterWorkflowSnapshot {
  return {
    workflowId: "wf-1",
    userId: "u1",
    saveId: "s1",
    status: "awaiting_drafter",
    contentRevision: 3,
    drafterCharacterId: "c1",
    drafterAppointmentId: "ap1",
    orgRevision: 10,
    sourceVersion: 1,
    edictBody: null,
    routeMode: "drafter",
    ...over,
  };
}

function allowAuthority(): DrafterAuthorityPort {
  return { check: async () => ({ ok: true }) };
}

function denyAuthority(reason = "缺拟旨权"): DrafterAuthorityPort {
  return { check: async () => ({ ok: false, reason }) };
}

describe("p2-drafter-core 执行门禁", () => {
  it("awaiting_seal 不可执行", () => {
    expect(isP2DrafterExecutionEligible({ routeMode: "drafter", status: "awaiting_seal" })).toBe(false);
  });
});

describe("p2-drafter-core 成功路径", () => {
  it("生成→写回→送审→批准待用印", async () => {
    const store = new InMemoryDrafterStore();
    store.seed(baseRow());
    const deps = { store, authority: allowAuthority(), newAttemptId: () => "att-1" };
    const scope = { userId: "u1", saveId: "s1" };

    const start = await startModelGeneration(deps, scope, "wf-1", "fp1");
    expect(start.ok).toBe(true);

    const applied = await applyModelGenerationResult(deps, scope, {
      workflowId: "wf-1",
      attemptId: "att-1",
      expectedContentRevision: 3,
      body: "圣旨正文",
    });
    expect(applied.ok).toBe(true);
    if (applied.ok) expect(applied.value.contentRevision).toBe(4);

    const review = await submitEdictForReview(deps, scope, "wf-1");
    expect(review.ok).toBe(true);
    if (review.ok) expect(review.value.status).toBe("awaiting_review");

    const approved = await approveEdictAwaitingSeal(deps, scope, "wf-1");
    expect(approved.ok).toBe(true);
    if (approved.ok) {
      expect(approved.value.status).toBe("awaiting_seal");
      expect(isP2DrafterExecutionEligible(approved.value)).toBe(false);
    }
  });

  it("生成中手写 supersedes attempt", async () => {
    const store = new InMemoryDrafterStore();
    store.seed(baseRow());
    const deps = { store, authority: allowAuthority(), newAttemptId: () => "att-1" };
    const scope = { userId: "u1", saveId: "s1" };
    await startModelGeneration(deps, scope, "wf-1", "fp");
    const hw = await applyHandwrittenEdict(deps, scope, "wf-1", "手写稿");
    expect(hw.ok).toBe(true);
    const late = await applyModelGenerationResult(deps, scope, {
      workflowId: "wf-1",
      attemptId: "att-1",
      expectedContentRevision: 3,
      body: "迟到",
    });
    expect(late.ok).toBe(false);
    if (!late.ok) expect(late.errorCode).toBe("ATTEMPT_STALE");
  });
});

describe("p2-drafter-core 权限 fail-closed", () => {
  it("缺权不能生成", async () => {
    const store = new InMemoryDrafterStore();
    store.seed(baseRow());
    const deps = { store, authority: denyAuthority() };
    const r = await startModelGeneration(deps, { userId: "u1", saveId: "s1" }, "wf-1", "fp");
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.errorCode).toBe("AUTHORITY_DENIED");
  });

  it("失权后手写拒绝", async () => {
    const store = new InMemoryDrafterStore();
    store.seed(baseRow());
    let allowed = true;
    const authority: DrafterAuthorityPort = {
      check: async () => (allowed ? { ok: true } : { ok: false, reason: "已失权" }),
    };
    const deps = { store, authority };
    allowed = false;
    const r = await applyHandwrittenEdict(deps, { userId: "u1", saveId: "s1" }, "wf-1", "x");
    expect(r.ok).toBe(false);
  });
});

describe("p2-drafter-core 改派/撤回", () => {
  it("改派递增 revision 并 supersedes 生成", async () => {
    const store = new InMemoryDrafterStore();
    store.seed(baseRow());
    const deps = { store, authority: allowAuthority(), newAttemptId: () => "att-1" };
    const scope = { userId: "u1", saveId: "s1" };
    await startModelGeneration(deps, scope, "wf-1", "fp");
    const r = await reassignDrafter(deps, scope, "wf-1", {
      drafterCharacterId: "c2",
      drafterAppointmentId: "ap2",
      orgRevision: 11,
    });
    expect(r.ok).toBe(true);
    if (r.ok) expect(r.value.drafterCharacterId).toBe("c2");
  });

  it("撤回后不可送审", async () => {
    const store = new InMemoryDrafterStore();
    store.seed(baseRow({ edictBody: "已有稿" }));
    const deps = { store, authority: allowAuthority() };
    const scope = { userId: "u1", saveId: "s1" };
    const w = await withdrawDrafterWorkflow(deps, scope, "wf-1");
    expect(w.ok).toBe(true);
    const review = await submitEdictForReview(deps, scope, "wf-1");
    expect(review.ok).toBe(false);
  });
});

describe("p2-drafter-core 模型迟到与版本", () => {
  it("expectedContentRevision 不匹配拒绝", async () => {
    const store = new InMemoryDrafterStore();
    store.seed(baseRow());
    const deps = { store, authority: allowAuthority(), newAttemptId: () => "att-1" };
    const scope = { userId: "u1", saveId: "s1" };
    await startModelGeneration(deps, scope, "wf-1", "fp");
    await applyHandwrittenEdict(deps, scope, "wf-1", "bump");
    const late = await applyModelGenerationResult(deps, scope, {
      workflowId: "wf-1",
      attemptId: "att-1",
      expectedContentRevision: 3,
      body: "旧 revision",
    });
    expect(late.ok).toBe(false);
  });
});

describe("p2-drafter-core 跨 scope", () => {
  it("跨用户拒绝", async () => {
    const store = new InMemoryDrafterStore();
    store.seed(baseRow());
    const deps = { store, authority: allowAuthority() };
    const r = await applyHandwrittenEdict(deps, { userId: "other", saveId: "s1" }, "wf-1", "x");
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.errorCode).toBe("SCOPE_MISMATCH");
  });

  it("跨存档拒绝", async () => {
    const store = new InMemoryDrafterStore();
    store.seed(baseRow());
    const deps = { store, authority: allowAuthority() };
    const r = await applyHandwrittenEdict(deps, { userId: "u1", saveId: "s2" }, "wf-1", "x");
    expect(r.ok).toBe(false);
  });
});

describe("p2-drafter-core 生成互斥", () => {
  it("双 start 第二次 GENERATION_IN_PROGRESS", async () => {
    const store = new InMemoryDrafterStore();
    store.seed(baseRow());
    const deps = { store, authority: allowAuthority(), newAttemptId: () => "att-1" };
    const scope = { userId: "u1", saveId: "s1" };
    expect((await startModelGeneration(deps, scope, "wf-1", "a")).ok).toBe(true);
    const second = await startModelGeneration(deps, scope, "wf-1", "b");
    expect(second.ok).toBe(false);
    if (!second.ok) expect(second.errorCode).toBe("GENERATION_IN_PROGRESS");
  });
});
