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
  grantFromContext,
  revalidateAuthorityGrant,
  bindAtomicAuthority,
  operationBoundFromRow,
  type DrafterAuthorityPort,
  type DrafterWorkflowSnapshot,
  type GenerationAttempt,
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
  let seq = 0;
  return {
    check: async (ctx) => ({ ok: true, grant: grantFromContext(ctx, ++seq) }),
    revalidateGrant: () => ({ ok: true }),
  };
}

function denyAuthority(reason = "缺拟旨权"): DrafterAuthorityPort {
  return {
    check: async () => ({ ok: false, reason }),
    revalidateGrant: () => ({ ok: false, reason }),
  };
}

/** 改派：操作者有权；新人须通过 draft_edict 校验 */
function reassignAuthority(opts: {
  operatorOk?: boolean;
  newDrafterIds?: Set<string>;
}): DrafterAuthorityPort {
  const { operatorOk = true, newDrafterIds = new Set(["c2"]) } = opts;
  let seq = 0;
  return {
    check: async (ctx) => {
      if (ctx.node === "reassign") {
        return operatorOk
          ? { ok: true, grant: grantFromContext(ctx, ++seq) }
          : { ok: false, reason: "无改派权" };
      }
      if (ctx.node === "draft_edict") {
        if (ctx.drafterCharacterId === "c1") {
          return { ok: true, grant: grantFromContext(ctx, ++seq) };
        }
        return newDrafterIds.has(ctx.drafterCharacterId)
          ? { ok: true, grant: grantFromContext(ctx, ++seq) }
          : { ok: false, reason: "新人无拟旨权" };
      }
      return { ok: true, grant: grantFromContext(ctx, ++seq) };
    },
    revalidateGrant: () => ({ ok: true }),
  };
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
    if (!late.ok) expect(["ATTEMPT_STALE", "REVISION_MISMATCH"]).toContain(late.errorCode);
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
    let seq = 0;
    const authority: DrafterAuthorityPort = {
      check: async (ctx) =>
        allowed ? { ok: true, grant: grantFromContext(ctx, ++seq) } : { ok: false, reason: "已失权" },
      revalidateGrant: () => (allowed ? { ok: true } : { ok: false, reason: "已失权" }),
    };
    const deps = { store, authority };
    allowed = false;
    const r = await applyHandwrittenEdict(deps, { userId: "u1", saveId: "s1" }, "wf-1", "x");
    expect(r.ok).toBe(false);
  });

  it("R1：有稿但送审缺拟旨权时零状态变化", async () => {
    const store = new InMemoryDrafterStore();
    store.seed(baseRow({ edictBody: "已有稿", contentRevision: 5 }));
    const deps = { store, authority: denyAuthority("送审缺权") };
    const scope = { userId: "u1", saveId: "s1" };
    const before = await store.getWorkflow("wf-1");
    const r = await submitEdictForReview(deps, scope, "wf-1");
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.errorCode).toBe("AUTHORITY_DENIED");
    const after = await store.getWorkflow("wf-1");
    expect(after?.status).toBe(before?.status);
    expect(after?.contentRevision).toBe(before?.contentRevision);
    expect(after?.edictBody).toBe(before?.edictBody);
  });

  it("送审权限端口抛错 fail-closed", async () => {
    const store = new InMemoryDrafterStore();
    store.seed(baseRow({ edictBody: "稿" }));
    const authority: DrafterAuthorityPort = {
      check: async (ctx) => {
        if (ctx.node === "submit_review") throw new Error("端口宕机");
        return { ok: true, grant: grantFromContext(ctx, 1) };
      },
      revalidateGrant: () => ({ ok: true }),
    };
    const deps = { store, authority };
    const r = await submitEdictForReview(deps, { userId: "u1", saveId: "s1" }, "wf-1");
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.errorCode).toBe("AUTHORITY_DENIED");
    const row = await store.getWorkflow("wf-1");
    expect(row?.status).toBe("awaiting_drafter");
  });
});

describe("p2-drafter-core 改派/撤回", () => {
  it("改派递增 revision、清正文并 supersedes 生成", async () => {
    const store = new InMemoryDrafterStore();
    store.seed(baseRow({ edictBody: "旧拟旨人正文" }));
    const deps = {
      store,
      authority: reassignAuthority({ newDrafterIds: new Set(["c2"]) }),
      newAttemptId: () => "att-1",
    };
    const scope = { userId: "u1", saveId: "s1" };
    await startModelGeneration(deps, scope, "wf-1", "fp");
    const r = await reassignDrafter(deps, scope, "wf-1", {
      drafterCharacterId: "c2",
      drafterAppointmentId: "ap2",
      orgRevision: 11,
    });
    expect(r.ok).toBe(true);
    if (r.ok) {
      expect(r.value.drafterCharacterId).toBe("c2");
      expect(r.value.edictBody).toBeNull();
    }
    const att = await store.getAttempt("att-1");
    expect(att?.status).toBe("superseded");

    const nullAppt = await reassignDrafter(deps, scope, "wf-1", {
      drafterCharacterId: "c2",
      drafterAppointmentId: null,
      orgRevision: 12,
    });
    expect(nullAppt.ok).toBe(true);
    const cleared = await store.getWorkflow("wf-1");
    expect(cleared?.drafterAppointmentId).toBeNull();
    expect(cleared?.edictBody).toBeNull();
  });

  it("R3：新人无拟旨权拒绝改派", async () => {
    const store = new InMemoryDrafterStore();
    store.seed(baseRow());
    const deps = {
      store,
      authority: reassignAuthority({ newDrafterIds: new Set(["c-allowed-only"]) }),
    };
    const r = await reassignDrafter(
      deps,
      { userId: "u1", saveId: "s1" },
      "wf-1",
      { drafterCharacterId: "c2", drafterAppointmentId: "ap2", orgRevision: 11 },
    );
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.errorCode).toBe("AUTHORITY_DENIED");
  });

  it("R3：旧人失权仍可改派（操作者改派权独立）", async () => {
    const store = new InMemoryDrafterStore();
    store.seed(baseRow());
    let seq = 0;
    const authority: DrafterAuthorityPort = {
      check: async (ctx) => {
        if (ctx.node === "reassign") return { ok: true, grant: grantFromContext(ctx, ++seq) };
        if (ctx.node === "draft_edict" && ctx.drafterCharacterId === "c1") {
          return { ok: false, reason: "旧拟旨人已失权" };
        }
        if (ctx.node === "draft_edict" && ctx.drafterCharacterId === "c2") {
          return { ok: true, grant: grantFromContext(ctx, ++seq) };
        }
        return { ok: true, grant: grantFromContext(ctx, ++seq) };
      },
      revalidateGrant: () => ({ ok: true }),
    };
    const deps = { store, authority };
    const r = await reassignDrafter(
      deps,
      { userId: "u1", saveId: "s1" },
      "wf-1",
      { drafterCharacterId: "c2", drafterAppointmentId: "ap2", orgRevision: 11 },
    );
    expect(r.ok).toBe(true);
  });

  it("改派后旧正文不可直接送审", async () => {
    const store = new InMemoryDrafterStore();
    store.seed(baseRow({ edictBody: "旧稿" }));
    const deps = { store, authority: reassignAuthority({}) };
    const scope = { userId: "u1", saveId: "s1" };
    await reassignDrafter(deps, scope, "wf-1", {
      drafterCharacterId: "c2",
      drafterAppointmentId: "ap2",
      orgRevision: 11,
    });
    const submit = await submitEdictForReview(deps, scope, "wf-1");
    expect(submit.ok).toBe(false);
  });

  it("撤回后不可送审", async () => {
    const store = new InMemoryDrafterStore();
    store.seed(baseRow({ edictBody: "已有稿" }));
    const deps = { store, authority: allowAuthority(), newAttemptId: () => "att-wd" };
    const scope = { userId: "u1", saveId: "s1" };
    await startModelGeneration(deps, scope, "wf-1", "fp");
    const w = await withdrawDrafterWorkflow(deps, scope, "wf-1");
    expect(w.ok).toBe(true);
    const late = await applyModelGenerationResult(deps, scope, {
      workflowId: "wf-1",
      attemptId: "att-wd",
      expectedContentRevision: 3,
      body: "不应写入",
    });
    expect(late.ok).toBe(false);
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

  it("R2：failed 后同 revision 重试须新 ID，旧回包不得写回", async () => {
    const store = new InMemoryDrafterStore();
    store.seed(baseRow());
    let seq = 0;
    const deps = {
      store,
      authority: allowAuthority(),
      newAttemptId: () => `att-retry-${++seq}`,
    };
    const scope = { userId: "u1", saveId: "s1" };
    const first = await startModelGeneration(deps, scope, "wf-1", "fp-a");
    expect(first.ok).toBe(true);
    if (!first.ok) return;
    await store.markAttempt(first.value.attemptId, { status: "failed" });

    const second = await startModelGeneration(deps, scope, "wf-1", "fp-b");
    expect(second.ok).toBe(true);
    if (!second.ok) return;
    expect(second.value.attemptId).not.toBe(first.value.attemptId);

    const stale = await applyModelGenerationResult(deps, scope, {
      workflowId: "wf-1",
      attemptId: first.value.attemptId,
      expectedContentRevision: 3,
      body: "旧模型冒充",
    });
    expect(stale.ok).toBe(false);
    if (!stale.ok) expect(stale.errorCode).toBe("ATTEMPT_STALE");

    const row = await store.getWorkflow("wf-1");
    expect(row?.edictBody).toBeNull();
  });

  it("R2：attempt ID 冲突拒绝", async () => {
    const store = new InMemoryDrafterStore();
    store.seed(baseRow());
    const deps = { store, authority: allowAuthority(), newAttemptId: () => "att-dup" };
    const scope = { userId: "u1", saveId: "s1" };
    expect((await startModelGeneration(deps, scope, "wf-1", "a")).ok).toBe(true);
    await store.markAttempt("att-dup", { status: "failed" });
    const again = await startModelGeneration(deps, scope, "wf-1", "b");
    expect(again.ok).toBe(false);
    if (!again.ok) expect(again.errorCode).toBe("ATTEMPT_ID_CONFLICT");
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

  it("改派跨 scope 拒绝", async () => {
    const store = new InMemoryDrafterStore();
    store.seed(baseRow());
    const deps = { store, authority: reassignAuthority({}) };
    const r = await reassignDrafter(
      deps,
      { userId: "u2", saveId: "s1" },
      "wf-1",
      { drafterCharacterId: "c2", drafterAppointmentId: "ap2", orgRevision: 11 },
    );
    expect(r.ok).toBe(false);
  });
});

describe("p2-drafter-core 生成互斥", () => {
  it("双 start 第二次 GENERATION_IN_PROGRESS", async () => {
    const store = new InMemoryDrafterStore();
    store.seed(baseRow());
    let n = 0;
    const deps = {
      store,
      authority: allowAuthority(),
      newAttemptId: () => `att-${++n}`,
    };
    const scope = { userId: "u1", saveId: "s1" };
    expect((await startModelGeneration(deps, scope, "wf-1", "a")).ok).toBe(true);
    const second = await startModelGeneration(deps, scope, "wf-1", "b");
    expect(second.ok).toBe(false);
    if (!second.ok) expect(second.errorCode).toBe("GENERATION_IN_PROGRESS");
  });

  it("R4：并发双 start 仅一 active", async () => {
    const store = new InMemoryDrafterStore();
    store.seed(baseRow());
    let n = 0;
    const deps = {
      store,
      authority: allowAuthority(),
      newAttemptId: () => `att-par-${++n}`,
    };
    const scope = { userId: "u1", saveId: "s1" };
    const [a, b] = await Promise.all([
      startModelGeneration(deps, scope, "wf-1", "x"),
      startModelGeneration(deps, scope, "wf-1", "y"),
    ]);
    const okCount = [a, b].filter((r) => r.ok).length;
    expect(okCount).toBe(1);
    const active = await store.getActiveAttempt("wf-1");
    expect(active).not.toBeNull();
  });

  it("R4：supersede 后迟到回包不得 completed", async () => {
    const store = new InMemoryDrafterStore();
    store.seed(baseRow());
    const deps = { store, authority: allowAuthority(), newAttemptId: () => "att-late" };
    const scope = { userId: "u1", saveId: "s1" };
    await startModelGeneration(deps, scope, "wf-1", "fp");
    await applyHandwrittenEdict(deps, scope, "wf-1", "手写保留");
    const late = await applyModelGenerationResult(deps, scope, {
      workflowId: "wf-1",
      attemptId: "att-late",
      expectedContentRevision: 3,
      body: "不应写入",
    });
    expect(late.ok).toBe(false);
    const att = await store.getAttempt("att-late");
    expect(att?.status).toBe("superseded");
    const row = await store.getWorkflow("wf-1");
    expect(row?.edictBody).toBe("手写保留");
  });

  it("R4：终态 attempt 不可 mark 为 completed", async () => {
    const store = new InMemoryDrafterStore();
    store.seed(baseRow());
    const deps = { store, authority: allowAuthority(), newAttemptId: () => "att-term" };
    const scope = { userId: "u1", saveId: "s1" };
    await startModelGeneration(deps, scope, "wf-1", "fp");
    await store.markAttempt("att-term", { status: "superseded" });
    const m = await store.markAttempt("att-term", { status: "completed" });
    expect(m.ok).toBe(false);
  });
});

describe("p2-drafter-core R5/R6 送审与撤回竞态", () => {
  const scope = { userId: "u1", saveId: "s1" };

  function authorityGate(node: "submit_review" | "withdraw" | "draft_edict") {
    let release!: () => void;
    let seq = 0;
    const blocked = new Promise<void>((resolve) => {
      release = resolve;
    });
    const authority: DrafterAuthorityPort = {
      check: async (ctx) => {
        if (ctx.node === node) await blocked;
        return { ok: true, grant: grantFromContext(ctx, ++seq) };
      },
      revalidateGrant: () => ({ ok: true }),
    };
    return { authority, release: () => release() };
  }

  it("R5：送审权限暂停期间 start 成功，atomic 拒绝且仍 awaiting_drafter", async () => {
    const store = new InMemoryDrafterStore();
    store.seed(baseRow({ edictBody: "可送审稿" }));
    const gate = authorityGate("submit_review");
    const deps = { store, authority: gate.authority, newAttemptId: () => "att-r5" };

    const submitP = submitEdictForReview(deps, scope, "wf-1");
    await Promise.resolve();
    await Promise.resolve();
    const startR = await startModelGeneration(deps, scope, "wf-1", "fp");
    expect(startR.ok).toBe(true);
    gate.release();
    const submitR = await submitP;
    expect(submitR.ok).toBe(false);
    if (!submitR.ok) expect(submitR.errorCode).toBe("GENERATION_IN_PROGRESS");
    const row = await store.getWorkflow("wf-1");
    expect(row?.status).toBe("awaiting_drafter");
    expect(row?.contentRevision).toBe(3);
    expect(await store.getActiveAttempt("wf-1")).not.toBeNull();
  });

  it("R5 反向：start 权限暂停期间送审成功，随后 start 不得 active 于 awaiting_review", async () => {
    const store = new InMemoryDrafterStore();
    store.seed(baseRow({ edictBody: "稿" }));
    const gate = authorityGate("draft_edict");
    const deps = {
      store,
      authority: gate.authority,
      newAttemptId: () => "att-r5b",
    };

    const startP = startModelGeneration(deps, scope, "wf-1", "fp");
    await Promise.resolve();
    await Promise.resolve();
    const submitR = await submitEdictForReview(
      { store, authority: allowAuthority() },
      scope,
      "wf-1",
    );
    expect(submitR.ok).toBe(true);
    gate.release();
    const startR = await startP;
    expect(startR.ok).toBe(false);
    if (!startR.ok) expect(["INVALID_STATE", "GENERATION_IN_PROGRESS"]).toContain(startR.errorCode);
    const row = await store.getWorkflow("wf-1");
    expect(row?.status).toBe("awaiting_review");
    expect(await store.getActiveAttempt("wf-1")).toBeNull();
  });

  it("R6：撤回权限暂停期间手写+start，CAS 失败且不 supersede 新 attempt", async () => {
    const store = new InMemoryDrafterStore();
    store.seed(baseRow());
    const gate = authorityGate("withdraw");
    const deps = { store, authority: gate.authority, newAttemptId: () => "att-r6" };

    const withdrawP = withdrawDrafterWorkflow(deps, scope, "wf-1");
    await Promise.resolve();
    await Promise.resolve();
    const hw = await applyHandwrittenEdict({ store, authority: allowAuthority() }, scope, "wf-1", "新稿");
    expect(hw.ok).toBe(true);
    const startR = await startModelGeneration(
      { store, authority: allowAuthority(), newAttemptId: () => "att-r6" },
      scope,
      "wf-1",
      "fp",
    );
    expect(startR.ok).toBe(true);
    gate.release();
    const withdrawR = await withdrawP;
    expect(withdrawR.ok).toBe(false);
    if (!withdrawR.ok) expect(["REVISION_MISMATCH", "AUTHORITY_DENIED"]).toContain(withdrawR.errorCode);
    const att = await store.getAttempt("att-r6");
    expect(att?.status).toBe("active");
    const row = await store.getWorkflow("wf-1");
    expect(row?.status).toBe("awaiting_drafter");
  });

  it("R6：撤回权限暂停期间插入 active，atomic 一并 supersede 后 withdrawn", async () => {
    const store = new InMemoryDrafterStore();
    store.seed(baseRow());
    const gate = authorityGate("withdraw");
    const deps = { store, authority: gate.authority, newAttemptId: () => "att-r6b" };

    const withdrawP = withdrawDrafterWorkflow(deps, scope, "wf-1");
    await Promise.resolve();
    await Promise.resolve();
    const startR = await startModelGeneration(
      { store, authority: allowAuthority(), newAttemptId: () => "att-r6b" },
      scope,
      "wf-1",
      "fp",
    );
    expect(startR.ok).toBe(true);
    gate.release();
    const withdrawR = await withdrawP;
    expect(withdrawR.ok).toBe(true);
    const row = await store.getWorkflow("wf-1");
    expect(row?.status).toBe("withdrawn");
    const att = await store.getAttempt("att-r6b");
    expect(att?.status).toBe("superseded");
  });
});

describe("p2-drafter-core R7/R8 授权绑定与事务回滚", () => {
  const scope = { userId: "u1", saveId: "s1" };

  function revocableSubmitAuthority() {
    let seq = 0;
    const revoked = new Set<number>();
    let pendingIssuanceId: number | null = null;
    let releaseGate!: () => void;
    let gate = new Promise<void>((r) => {
      releaseGate = r;
    });

    const authority: DrafterAuthorityPort = {
      check: async (ctx) => {
        const grant = grantFromContext(ctx, ++seq);
        if (ctx.node === "submit_review") {
          pendingIssuanceId = grant.issuanceId;
          await gate;
        }
        return { ok: true, grant };
      },
      revalidateGrant(grant, ctx) {
        if (revoked.has(grant.issuanceId)) return { ok: false, reason: "已撤权" };
        if (grant.node !== ctx.node) return { ok: false, reason: "节点不匹配" };
        if (grant.orgRevision !== ctx.orgRevision) return { ok: false, reason: "组织版本已变化" };
        if (grant.contentRevision != null && ctx.contentRevision != null && grant.contentRevision !== ctx.contentRevision) {
          return { ok: false, reason: "contentRevision 已变化" };
        }
        if (grant.sourceVersion != null && ctx.sourceVersion != null && grant.sourceVersion !== ctx.sourceVersion) {
          return { ok: false, reason: "sourceVersion 已变化" };
        }
        return { ok: true };
      },
    };

    return {
      authority,
      revokePending() {
        if (pendingIssuanceId != null) revoked.add(pendingIssuanceId);
      },
      releaseGate: () => releaseGate(),
    };
  }

  it("R7：check 返回后撤权，锁内 revalidate 拒绝送审且零写入", async () => {
    const store = new InMemoryDrafterStore();
    store.seed(baseRow({ edictBody: "稿" }));
    const rev = revocableSubmitAuthority();
    const deps = { store, authority: rev.authority };

    const submitP = submitEdictForReview(deps, scope, "wf-1");
    await Promise.resolve();
    await Promise.resolve();
    rev.revokePending();
    rev.releaseGate();
    const submitR = await submitP;
    expect(submitR.ok).toBe(false);
    if (!submitR.ok) expect(submitR.errorCode).toBe("AUTHORITY_DENIED");
    const row = await store.getWorkflow("wf-1");
    expect(row?.status).toBe("awaiting_drafter");
    expect(row?.contentRevision).toBe(3);
  });

  it("R7：撤回路径同样受撤权 revalidate 保护", async () => {
    const store = new InMemoryDrafterStore();
    store.seed(baseRow());
    let seq = 0;
    const revoked = new Set<number>();
    let pending: number | null = null;
    let release!: () => void;
    const gate = new Promise<void>((r) => {
      release = r;
    });
    const authority: DrafterAuthorityPort = {
      check: async (ctx) => {
        const grant = grantFromContext(ctx, ++seq);
        if (ctx.node === "withdraw") {
          pending = grant.issuanceId;
          await gate;
        }
        return { ok: true, grant };
      },
      revalidateGrant(grant, ctx) {
        if (revoked.has(grant.issuanceId)) return { ok: false, reason: "已撤权" };
        if (grant.orgRevision !== ctx.orgRevision) return { ok: false, reason: "组织版本已变化" };
        return { ok: true };
      },
    };
    const deps = { store, authority };
    const withdrawP = withdrawDrafterWorkflow(deps, scope, "wf-1");
    await Promise.resolve();
    await Promise.resolve();
    if (pending != null) revoked.add(pending);
    release();
    const w = await withdrawP;
    expect(w.ok).toBe(false);
    if (!w.ok) expect(w.errorCode).toBe("AUTHORITY_DENIED");
    expect((await store.getWorkflow("wf-1"))?.status).toBe("awaiting_drafter");
  });

  it("R8：事务回调抛错时回滚送审写入", async () => {
    const store = new InMemoryDrafterStore();
    store.seed(baseRow({ edictBody: "稿" }));
    const authority = allowAuthority();
    const auth = bindAtomicAuthority(
      grantFromContext(
        {
          userId: "u1",
          saveId: "s1",
          workflowId: "wf-1",
          drafterCharacterId: "c1",
          drafterAppointmentId: "ap1",
          orgRevision: 10,
          node: "submit_review",
          contentRevision: 3,
          sourceVersion: 1,
        },
        1,
      ),
      { contentRevision: 3, orgRevision: 10, sourceVersion: 1 },
    );
    await expect(
      store.runInWorkflowTransaction("wf-1", scope, authority, async (tx) => {
        const r = await tx.atomicSubmitForReview(
          {
            expectedContentRevision: 3,
            expectedSourceVersion: 1,
            expectedOrgRevision: 10,
          },
          auth,
        );
        expect(r.ok).toBe(true);
        throw new Error("rollback-submit");
      }),
    ).rejects.toThrow("rollback-submit");
    expect((await store.getWorkflow("wf-1"))?.status).toBe("awaiting_drafter");
  });

  it("R8：事务回调抛错时回滚撤回与 attempt supersede", async () => {
    const store = new InMemoryDrafterStore();
    store.seed(baseRow());
    const authority = allowAuthority();
    const draftAuth = bindAtomicAuthority(
      grantFromContext(
        {
          userId: "u1",
          saveId: "s1",
          workflowId: "wf-1",
          drafterCharacterId: "c1",
          drafterAppointmentId: "ap1",
          orgRevision: 10,
          node: "draft_edict",
          contentRevision: 3,
        },
        1,
      ),
      { contentRevision: 3, orgRevision: 10, sourceVersion: 1 },
    );
    await store.runInWorkflowTransaction("wf-1", scope, authority, async (tx) => {
      await tx.tryInsertActiveAttempt(
        { expectedContentRevision: 3, requiredStatus: "awaiting_drafter" },
        {
          attemptId: "att-r8",
          workflowId: "wf-1",
          baseContentRevision: 3,
          baseOrgRevision: 10,
          baseSourceVersion: 1,
          inputFingerprint: "fp",
          status: "active",
          createdAtMs: 1,
        },
        draftAuth,
      );
    });
    const withdrawAuth = bindAtomicAuthority(
      grantFromContext(
        {
          userId: "u1",
          saveId: "s1",
          workflowId: "wf-1",
          drafterCharacterId: "c1",
          drafterAppointmentId: "ap1",
          orgRevision: 10,
          node: "withdraw",
          contentRevision: 3,
        },
        2,
      ),
      { contentRevision: 3, orgRevision: 10, sourceVersion: 1 },
    );
    await expect(
      store.runInWorkflowTransaction("wf-1", scope, authority, async (tx) => {
        const r = await tx.atomicWithdraw(
          {
            expectedContentRevision: 3,
            expectedOrgRevision: 10,
            allowedStatuses: ["awaiting_drafter"],
          },
          withdrawAuth,
        );
        expect(r.ok).toBe(true);
        throw new Error("rollback-withdraw");
      }),
    ).rejects.toThrow("rollback-withdraw");
    expect((await store.getWorkflow("wf-1"))?.status).toBe("awaiting_drafter");
    expect((await store.getAttempt("att-r8"))?.status).toBe("active");
  });
});

describe("p2-drafter-core R9/R10 事务授权边界与模型版本", () => {
  const scope = { userId: "u1", saveId: "s1" };

  it("R9：atomic 送审口同步返回，撤权后复检拒绝且零写", async () => {
    const store = new InMemoryDrafterStore();
    store.seed(baseRow({ edictBody: "稿" }));
    let seq = 0;
    const revoked = new Set<number>();
    const authority: DrafterAuthorityPort = {
      check: async (ctx) => ({ ok: true, grant: grantFromContext(ctx, ++seq) }),
      revalidateGrant(grant) {
        if (revoked.has(grant.issuanceId)) return { ok: false, reason: "已撤权" };
        return { ok: true };
      },
    };
    const deps = { store, authority };
    const submitP = submitEdictForReview(deps, scope, "wf-1");
    await Promise.resolve();
    revoked.add(1);
    const submitR = await submitP;
    expect(submitR.ok).toBe(false);
    if (!submitR.ok) expect(submitR.errorCode).toBe("AUTHORITY_DENIED");
    const row = await store.getWorkflow("wf-1");
    expect(row?.status).toBe("awaiting_drafter");
  });

  it("R9：事务 atomic 方法不得返回 Promise（禁止复检后 async 间隙）", async () => {
    const store = new InMemoryDrafterStore();
    store.seed(baseRow({ edictBody: "稿" }));
    const authority = allowAuthority();
    await store.runInWorkflowTransaction("wf-1", scope, authority, async (tx) => {
      const r = await tx.atomicSubmitForReview(
        {
          expectedContentRevision: 3,
          expectedSourceVersion: 1,
          expectedOrgRevision: 10,
        },
        bindAtomicAuthority(
          grantFromContext(
            {
              userId: "u1",
              saveId: "s1",
              workflowId: "wf-1",
              drafterCharacterId: "c1",
              drafterAppointmentId: "ap1",
              orgRevision: 10,
              node: "submit_review",
              contentRevision: 3,
              sourceVersion: 1,
            },
            1,
          ),
          { contentRevision: 3, orgRevision: 10, sourceVersion: 1 },
        ),
      );
      expect(r).not.toBeInstanceOf(Promise);
      expect(r.ok).toBe(true);
    });
  });

  it("R10：rev=3 attempt base=3 传 expectedContentRevision=999 零写", async () => {
    const store = new InMemoryDrafterStore();
    store.seed(baseRow({ contentRevision: 3 }));
    const deps = { store, authority: allowAuthority(), newAttemptId: () => "att-r10" };
    await startModelGeneration(deps, scope, "wf-1", "fp");
    const bad = await applyModelGenerationResult(deps, scope, {
      workflowId: "wf-1",
      attemptId: "att-r10",
      expectedContentRevision: 999,
      body: "错版本",
    });
    expect(bad.ok).toBe(false);
    if (!bad.ok) expect(bad.errorCode).toBe("REVISION_MISMATCH");
    const row = await store.getWorkflow("wf-1");
    expect(row?.contentRevision).toBe(3);
    expect(row?.edictBody).toBeNull();
    expect((await store.getAttempt("att-r10"))?.status).toBe("active");
  });

  it("R10：正确 expectedContentRevision 写回成功", async () => {
    const store = new InMemoryDrafterStore();
    store.seed(baseRow());
    const deps = { store, authority: allowAuthority(), newAttemptId: () => "att-ok" };
    await startModelGeneration(deps, scope, "wf-1", "fp");
    const okR = await applyModelGenerationResult(deps, scope, {
      workflowId: "wf-1",
      attemptId: "att-ok",
      expectedContentRevision: 3,
      body: "模型稿",
    });
    expect(okR.ok).toBe(true);
    const row = await store.getWorkflow("wf-1");
    expect(row?.edictBody).toBe("模型稿");
    expect(row?.contentRevision).toBe(4);
    expect((await store.getAttempt("att-ok"))?.status).toBe("completed");
  });
});

describe("p2-drafter-core R11/R12 版本绑定与 atomic 节点", () => {
  const scope = { userId: "u1", saveId: "s1" };

  function omitVersionGrantAuthority(node: "submit_review") {
    let release!: () => void;
    const blocked = new Promise<void>((r) => {
      release = r;
    });
    let seq = 0;
    const authority: DrafterAuthorityPort = {
      check: async (ctx) => {
        if (ctx.node === node) await blocked;
        const grant = grantFromContext(ctx, ++seq);
        delete (grant as { contentRevision?: number }).contentRevision;
        delete (grant as { sourceVersion?: number }).sourceVersion;
        return { ok: true, grant };
      },
      revalidateGrant: () => ({ ok: true }),
    };
    return { authority, release: () => release() };
  }

  it("R11：旧送审暂停→手写 rev4→恢复缺版本 grant 送审失败", async () => {
    const store = new InMemoryDrafterStore();
    store.seed(baseRow({ edictBody: "旧稿" }));
    const gate = omitVersionGrantAuthority("submit_review");
    const submitP = submitEdictForReview({ store, authority: gate.authority }, scope, "wf-1");
    await Promise.resolve();
    await Promise.resolve();
    const hw = await applyHandwrittenEdict({ store, authority: allowAuthority() }, scope, "wf-1", "新稿");
    expect(hw.ok).toBe(true);
    expect((await store.getWorkflow("wf-1"))?.contentRevision).toBe(4);
    gate.release();
    const submitR = await submitP;
    expect(submitR.ok).toBe(false);
    if (!submitR.ok) {
      expect(["AUTHORITY_DENIED", "REVISION_MISMATCH"]).toContain(submitR.errorCode);
    }
    expect((await store.getWorkflow("wf-1"))?.status).toBe("awaiting_drafter");
  });

  it("R12：tx.atomicSubmitForReview 误用 draft_edict grant 拒绝", async () => {
    const store = new InMemoryDrafterStore();
    store.seed(baseRow({ edictBody: "稿" }));
    const authority = allowAuthority();
    const row = (await store.getWorkflow("wf-1"))!;
    const bound = operationBoundFromRow(row);
    await store.runInWorkflowTransaction("wf-1", scope, authority, async (tx) => {
      const r = await tx.atomicSubmitForReview(
        {
          expectedContentRevision: bound.contentRevision,
          expectedSourceVersion: bound.sourceVersion!,
          expectedOrgRevision: bound.orgRevision,
        },
        bindAtomicAuthority(
          grantFromContext(
            {
              userId: row.userId,
              saveId: row.saveId,
              workflowId: row.workflowId,
              drafterCharacterId: row.drafterCharacterId,
              drafterAppointmentId: row.drafterAppointmentId,
              orgRevision: row.orgRevision,
              node: "draft_edict",
              contentRevision: row.contentRevision,
              sourceVersion: row.sourceVersion,
            },
            99,
          ),
          bound,
        ),
      );
      expect(r.ok).toBe(false);
      if (!r.ok) expect(r.kind).toBe("AUTHORITY_DENIED");
    });
    expect((await store.getWorkflow("wf-1"))?.status).toBe("awaiting_drafter");
  });

  it("R12：错 scope 的 tx atomic 送审拒绝", async () => {
    const store = new InMemoryDrafterStore();
    store.seed(baseRow({ edictBody: "稿" }));
    const authority = allowAuthority();
    const row = (await store.getWorkflow("wf-1"))!;
    const bound = operationBoundFromRow(row);
    const grant = grantFromContext(
      {
        userId: "u1",
        saveId: "s1",
        workflowId: "wf-1",
        drafterCharacterId: "c1",
        drafterAppointmentId: "ap1",
        orgRevision: 10,
        node: "submit_review",
        contentRevision: 3,
        sourceVersion: 1,
      },
      1,
    );
    await store.runInWorkflowTransaction(
      "wf-1",
      { userId: "u2", saveId: "s1" },
      authority,
      async (tx) => {
        const r = await tx.atomicSubmitForReview(
          {
            expectedContentRevision: bound.contentRevision,
            expectedSourceVersion: bound.sourceVersion!,
            expectedOrgRevision: bound.orgRevision,
          },
          bindAtomicAuthority(grant, bound),
        );
        expect(r.ok).toBe(false);
        if (!r.ok) expect(["AUTHORITY_DENIED", "SCOPE_MISMATCH"]).toContain(r.kind);
      },
    );
  });

  it("R12：七条 service 写路径 allowAuthority 仍成功", async () => {
    const store = new InMemoryDrafterStore();
    store.seed(baseRow());
    const deps = { store, authority: allowAuthority(), newAttemptId: () => "att-7" };
    expect((await startModelGeneration(deps, scope, "wf-1", "fp")).ok).toBe(true);
    expect((await applyModelGenerationResult(deps, scope, {
      workflowId: "wf-1",
      attemptId: "att-7",
      expectedContentRevision: 3,
      body: "模型",
    })).ok).toBe(true);
    expect((await applyHandwrittenEdict(deps, scope, "wf-1", "手改")).ok).toBe(true);
    expect((await submitEdictForReview(deps, scope, "wf-1")).ok).toBe(true);
    expect((await approveEdictAwaitingSeal(deps, scope, "wf-1")).ok).toBe(true);
    store.seed(baseRow());
    expect((await withdrawDrafterWorkflow(deps, scope, "wf-1")).ok).toBe(true);
    store.seed(baseRow());
    expect(
      (
        await reassignDrafter(
          { store, authority: reassignAuthority({ newDrafterIds: new Set(["c2"]) }) },
          scope,
          "wf-1",
          {
            drafterCharacterId: "c2",
            drafterAppointmentId: "ap2",
            orgRevision: 11,
          },
        )
      ).ok,
    ).toBe(true);
  });
});

describe("p2-drafter-core R13 atomic 端口授权与 CAS 绑定", () => {
  const scope = { userId: "u1", saveId: "s1" };

  it("R13 主理：授权 c2/a2 却 atomic next=c3/a3 拒绝且零写", async () => {
    const store = new InMemoryDrafterStore();
    store.seed(baseRow());
    const authority = reassignAuthority({ newDrafterIds: new Set(["c2"]) });
    const row = (await store.getWorkflow("wf-1"))!;
    const bound = operationBoundFromRow(row, {
      nextDrafterCharacterId: "c2",
      nextDrafterAppointmentId: "ap2",
    });
    const operatorGrant = grantFromContext(
      {
        userId: row.userId,
        saveId: row.saveId,
        workflowId: row.workflowId,
        drafterCharacterId: row.drafterCharacterId,
        drafterAppointmentId: row.drafterAppointmentId,
        orgRevision: row.orgRevision,
        node: "reassign",
        contentRevision: row.contentRevision,
        nextDrafterCharacterId: "c2",
        nextDrafterAppointmentId: "ap2",
      },
      1,
    );
    const newGrant = grantFromContext(
      {
        userId: row.userId,
        saveId: row.saveId,
        workflowId: row.workflowId,
        drafterCharacterId: "c2",
        drafterAppointmentId: "ap2",
        orgRevision: 11,
        node: "draft_edict",
        contentRevision: row.contentRevision,
      },
      2,
    );
    const newBound = {
      contentRevision: row.contentRevision,
      orgRevision: 11,
      sourceVersion: row.sourceVersion,
      expectedDrafterCharacterId: "c2",
      expectedDrafterAppointmentId: "ap2",
    };
    await store.runInWorkflowTransaction("wf-1", scope, authority, async (tx) => {
      const r = await tx.atomicReassignClearDraft(
        { expectedContentRevision: row.contentRevision, requiredStatus: "awaiting_drafter" },
        { drafterCharacterId: "c3", drafterAppointmentId: "ap3", orgRevision: 11 },
        {
          operator: bindAtomicAuthority(operatorGrant, bound),
          newDrafter: bindAtomicAuthority(newGrant, newBound),
        },
      );
      expect(r.ok).toBe(false);
      if (!r.ok) expect(r.kind).toBe("AUTHORITY_DENIED");
    });
    const after = await store.getWorkflow("wf-1");
    expect(after?.drafterCharacterId).toBe("c1");
    expect(after?.contentRevision).toBe(3);
  });

  it("R13 Sol：grant/bound=rev3 而 guard/live=rev4 送审拒绝零写", async () => {
    const store = new InMemoryDrafterStore();
    store.seed(baseRow({ edictBody: "稿", contentRevision: 4 }));
    const authority = allowAuthority();
    const staleBound = { contentRevision: 3, orgRevision: 10, sourceVersion: 1 };
    const grant = grantFromContext(
      {
        userId: "u1",
        saveId: "s1",
        workflowId: "wf-1",
        drafterCharacterId: "c1",
        drafterAppointmentId: "ap1",
        orgRevision: 10,
        node: "submit_review",
        contentRevision: 3,
        sourceVersion: 1,
      },
      1,
    );
    await store.runInWorkflowTransaction("wf-1", scope, authority, async (tx) => {
      const r = await tx.atomicSubmitForReview(
        {
          expectedContentRevision: 4,
          expectedSourceVersion: 1,
          expectedOrgRevision: 10,
        },
        bindAtomicAuthority(grant, staleBound),
      );
      expect(r.ok).toBe(false);
      if (!r.ok) {
        expect(["AUTHORITY_DENIED", "REVISION_MISMATCH"]).toContain(r.kind);
      }
    });
    expect((await store.getWorkflow("wf-1"))?.status).toBe("awaiting_drafter");
    expect((await store.getWorkflow("wf-1"))?.contentRevision).toBe(4);
  });

  it("R13：新人 grant org 与 next 不一致拒绝", async () => {
    const store = new InMemoryDrafterStore();
    store.seed(baseRow());
    const authority = reassignAuthority({ newDrafterIds: new Set(["c2"]) });
    const row = (await store.getWorkflow("wf-1"))!;
    const bound = operationBoundFromRow(row, {
      nextDrafterCharacterId: "c2",
      nextDrafterAppointmentId: "ap2",
    });
    await store.runInWorkflowTransaction("wf-1", scope, authority, async (tx) => {
      const r = await tx.atomicReassignClearDraft(
        { expectedContentRevision: 3, requiredStatus: "awaiting_drafter" },
        { drafterCharacterId: "c2", drafterAppointmentId: "ap2", orgRevision: 11 },
        {
          operator: bindAtomicAuthority(
            grantFromContext(
              {
                userId: "u1",
                saveId: "s1",
                workflowId: "wf-1",
                drafterCharacterId: "c1",
                drafterAppointmentId: "ap1",
                orgRevision: 10,
                node: "reassign",
                contentRevision: 3,
                nextDrafterCharacterId: "c2",
                nextDrafterAppointmentId: "ap2",
              },
              1,
            ),
            bound,
          ),
          newDrafter: bindAtomicAuthority(
            grantFromContext(
              {
                userId: "u1",
                saveId: "s1",
                workflowId: "wf-1",
                drafterCharacterId: "c2",
                drafterAppointmentId: "ap2",
                orgRevision: 99,
                node: "draft_edict",
                contentRevision: 3,
              },
              2,
            ),
            {
              contentRevision: 3,
              orgRevision: 11,
              expectedDrafterCharacterId: "c2",
              expectedDrafterAppointmentId: "ap2",
            },
          ),
        },
      );
      expect(r.ok).toBe(false);
      if (!r.ok) expect(r.kind).toBe("AUTHORITY_DENIED");
    });
    expect((await store.getWorkflow("wf-1"))?.drafterCharacterId).toBe("c1");
  });

  it("R13：空 appointment 改派仍须 bound/grant/next 一致", async () => {
    const store = new InMemoryDrafterStore();
    store.seed(baseRow());
    const authority = reassignAuthority({ newDrafterIds: new Set(["c2"]) });
    const row = (await store.getWorkflow("wf-1"))!;
    const bound = operationBoundFromRow(row, {
      nextDrafterCharacterId: "c2",
      nextDrafterAppointmentId: null,
    });
    await store.runInWorkflowTransaction("wf-1", scope, authority, async (tx) => {
      const okR = await tx.atomicReassignClearDraft(
        { expectedContentRevision: 3, requiredStatus: "awaiting_drafter" },
        { drafterCharacterId: "c2", drafterAppointmentId: null, orgRevision: 11 },
        {
          operator: bindAtomicAuthority(
            grantFromContext(
              {
                userId: "u1",
                saveId: "s1",
                workflowId: "wf-1",
                drafterCharacterId: "c1",
                drafterAppointmentId: "ap1",
                orgRevision: 10,
                node: "reassign",
                contentRevision: 3,
                nextDrafterCharacterId: "c2",
                nextDrafterAppointmentId: null,
              },
              1,
            ),
            bound,
          ),
          newDrafter: bindAtomicAuthority(
            grantFromContext(
              {
                userId: "u1",
                saveId: "s1",
                workflowId: "wf-1",
                drafterCharacterId: "c2",
                drafterAppointmentId: null,
                orgRevision: 11,
                node: "draft_edict",
                contentRevision: 3,
              },
              2,
            ),
            {
              contentRevision: 3,
              orgRevision: 11,
              expectedDrafterCharacterId: "c2",
              expectedDrafterAppointmentId: null,
            },
          ),
        },
      );
      expect(okR.ok).toBe(true);
    });
    const after = await store.getWorkflow("wf-1");
    expect(after?.drafterCharacterId).toBe("c2");
    expect(after?.drafterAppointmentId).toBeNull();
  });

  it("R13：错 appointment 与 bound 不一致拒绝", async () => {
    const store = new InMemoryDrafterStore();
    store.seed(baseRow());
    const authority = reassignAuthority({ newDrafterIds: new Set(["c2"]) });
    const row = (await store.getWorkflow("wf-1"))!;
    const bound = operationBoundFromRow(row, {
      nextDrafterCharacterId: "c2",
      nextDrafterAppointmentId: "ap2",
    });
    await store.runInWorkflowTransaction("wf-1", scope, authority, async (tx) => {
      const r = await tx.atomicReassignClearDraft(
        { expectedContentRevision: 3, requiredStatus: "awaiting_drafter" },
        { drafterCharacterId: "c2", drafterAppointmentId: "ap-wrong", orgRevision: 11 },
        {
          operator: bindAtomicAuthority(
            grantFromContext(
              {
                userId: "u1",
                saveId: "s1",
                workflowId: "wf-1",
                drafterCharacterId: "c1",
                drafterAppointmentId: "ap1",
                orgRevision: 10,
                node: "reassign",
                contentRevision: 3,
                nextDrafterCharacterId: "c2",
                nextDrafterAppointmentId: "ap2",
              },
              1,
            ),
            bound,
          ),
          newDrafter: bindAtomicAuthority(
            grantFromContext(
              {
                userId: "u1",
                saveId: "s1",
                workflowId: "wf-1",
                drafterCharacterId: "c2",
                drafterAppointmentId: "ap-wrong",
                orgRevision: 11,
                node: "draft_edict",
                contentRevision: 3,
              },
              2,
            ),
            {
              contentRevision: 3,
              orgRevision: 11,
              expectedDrafterCharacterId: "c2",
              expectedDrafterAppointmentId: "ap2",
            },
          ),
        },
      );
      expect(r.ok).toBe(false);
    });
    expect((await store.getWorkflow("wf-1"))?.drafterCharacterId).toBe("c1");
  });

  it("R13：端口内撤权后 atomic 送审拒绝（观察反例）", async () => {
    const store = new InMemoryDrafterStore();
    store.seed(baseRow({ edictBody: "稿" }));
    let seq = 0;
    const revoked = new Set<number>();
    const authority: DrafterAuthorityPort = {
      check: async (ctx) => ({ ok: true, grant: grantFromContext(ctx, ++seq) }),
      revalidateGrant(grant) {
        if (revoked.has(grant.issuanceId)) return { ok: false, reason: "已撤权" };
        return { ok: true };
      },
    };
    const row = (await store.getWorkflow("wf-1"))!;
    const bound = operationBoundFromRow(row);
    const grant = grantFromContext(
      {
        userId: "u1",
        saveId: "s1",
        workflowId: "wf-1",
        drafterCharacterId: "c1",
        drafterAppointmentId: "ap1",
        orgRevision: 10,
        node: "submit_review",
        contentRevision: 3,
        sourceVersion: 1,
      },
      1,
    );
    revoked.add(1);
    await store.runInWorkflowTransaction("wf-1", scope, authority, async (tx) => {
      const r = await tx.atomicSubmitForReview(
        {
          expectedContentRevision: bound.contentRevision,
          expectedSourceVersion: bound.sourceVersion!,
          expectedOrgRevision: bound.orgRevision,
        },
        bindAtomicAuthority(grant, bound),
      );
      expect(r.ok).toBe(false);
      if (!r.ok) expect(r.kind).toBe("AUTHORITY_DENIED");
    });
    expect((await store.getWorkflow("wf-1"))?.status).toBe("awaiting_drafter");
  });

  it("R13：端口拒绝后事务抛错仍回滚（锁释放）", async () => {
    const store = new InMemoryDrafterStore();
    store.seed(baseRow({ edictBody: "稿" }));
    const authority = allowAuthority();
    await expect(
      store.runInWorkflowTransaction("wf-1", scope, authority, async (tx) => {
        const r = await tx.atomicSubmitForReview(
          {
            expectedContentRevision: 4,
            expectedSourceVersion: 1,
            expectedOrgRevision: 10,
          },
          bindAtomicAuthority(
            grantFromContext(
              {
                userId: "u1",
                saveId: "s1",
                workflowId: "wf-1",
                drafterCharacterId: "c1",
                drafterAppointmentId: "ap1",
                orgRevision: 10,
                node: "submit_review",
                contentRevision: 3,
                sourceVersion: 1,
              },
              1,
            ),
            { contentRevision: 3, orgRevision: 10, sourceVersion: 1 },
          ),
        );
        expect(r.ok).toBe(false);
        throw new Error("abort-after-r13-deny");
      }),
    ).rejects.toThrow("abort-after-r13-deny");
    expect((await store.getWorkflow("wf-1"))?.status).toBe("awaiting_drafter");
    expect((await store.getWorkflow("wf-1"))?.contentRevision).toBe(3);
  });

  it("R13：七条 service 路径在端口绑定下仍成功", async () => {
    const store = new InMemoryDrafterStore();
    store.seed(baseRow());
    const deps = { store, authority: allowAuthority(), newAttemptId: () => "att-r13-7" };
    expect((await startModelGeneration(deps, scope, "wf-1", "fp")).ok).toBe(true);
    expect(
      (
        await applyModelGenerationResult(deps, scope, {
          workflowId: "wf-1",
          attemptId: "att-r13-7",
          expectedContentRevision: 3,
          body: "模型",
        })
      ).ok,
    ).toBe(true);
    expect((await applyHandwrittenEdict(deps, scope, "wf-1", "手改")).ok).toBe(true);
    expect((await submitEdictForReview(deps, scope, "wf-1")).ok).toBe(true);
    expect((await approveEdictAwaitingSeal(deps, scope, "wf-1")).ok).toBe(true);
    store.seed(baseRow());
    expect((await withdrawDrafterWorkflow(deps, scope, "wf-1")).ok).toBe(true);
    store.seed(baseRow());
    expect(
      (
        await reassignDrafter(
          { store, authority: reassignAuthority({ newDrafterIds: new Set(["c2"]) }) },
          scope,
          "wf-1",
          { drafterCharacterId: "c2", drafterAppointmentId: "ap2", orgRevision: 11 },
        )
      ).ok,
    ).toBe(true);
  });
});

describe("p2-drafter-core R14 attempt 端口绑定与事务回滚", () => {
  const scope = { userId: "u1", saveId: "s1" };

  function draftInsertBinding(row: DrafterWorkflowSnapshot, issuanceId = 1) {
    const bound = operationBoundFromRow(row);
    const grant = grantFromContext(
      {
        userId: row.userId,
        saveId: row.saveId,
        workflowId: row.workflowId,
        drafterCharacterId: row.drafterCharacterId,
        drafterAppointmentId: row.drafterAppointmentId,
        orgRevision: row.orgRevision,
        node: "draft_edict",
        contentRevision: row.contentRevision,
        sourceVersion: row.sourceVersion,
      },
      issuanceId,
    );
    return bindAtomicAuthority(grant, bound);
  }

  function baseAttempt(over: Partial<GenerationAttempt> = {}): GenerationAttempt {
    return {
      attemptId: "att-r14",
      workflowId: "wf-1",
      baseContentRevision: 3,
      baseOrgRevision: 10,
      baseSourceVersion: 1,
      inputFingerprint: "fp",
      status: "active",
      createdAtMs: 1,
      ...over,
    };
  }

  it("R14：事务 wf-1 却 attempt.workflowId=wf-2 拒绝且 wf-2 零写", async () => {
    const store = new InMemoryDrafterStore();
    store.seed(baseRow({ workflowId: "wf-1" }));
    store.seed(baseRow({ workflowId: "wf-2" }));
    const row = (await store.getWorkflow("wf-1"))!;
    const authority = allowAuthority();
    await store.runInWorkflowTransaction("wf-1", scope, authority, async (tx) => {
      const r = await tx.tryInsertActiveAttempt(
        { expectedContentRevision: 3, requiredStatus: "awaiting_drafter" },
        baseAttempt({ workflowId: "wf-2", attemptId: "att-cross-wf" }),
        draftInsertBinding(row),
      );
      expect(r.ok).toBe(false);
      if (!r.ok) expect(r.kind).toBe("AUTHORITY_DENIED");
    });
    expect(await store.getActiveAttempt("wf-2")).toBeNull();
    expect(await store.getAttempt("att-cross-wf")).toBeNull();
  });

  it("R14 Sol 观察：错 workflow 插入后抛错时 other 不得残留 active", async () => {
    const store = new InMemoryDrafterStore();
    store.seed(baseRow({ workflowId: "wf-1" }));
    store.seed(baseRow({ workflowId: "wf-2" }));
    const row = (await store.getWorkflow("wf-1"))!;
    const authority = allowAuthority();
    await expect(
      store.runInWorkflowTransaction("wf-1", scope, authority, async (tx) => {
        const r = await tx.tryInsertActiveAttempt(
          { expectedContentRevision: 3, requiredStatus: "awaiting_drafter" },
          baseAttempt({ workflowId: "wf-2", attemptId: "att-leak" }),
          draftInsertBinding(row),
        );
        expect(r.ok).toBe(false);
        throw new Error("abort-after-r14-cross-wf");
      }),
    ).rejects.toThrow("abort-after-r14-cross-wf");
    expect(await store.getActiveAttempt("wf-2")).toBeNull();
    expect(await store.getActiveAttempt("wf-1")).toBeNull();
  });

  it("R14：跨用户 scope 拒绝零写", async () => {
    const store = new InMemoryDrafterStore();
    store.seed(baseRow());
    const row = (await store.getWorkflow("wf-1"))!;
    const authority = allowAuthority();
    const r = await store.tryInsertActiveAttempt(
      "wf-1",
      { userId: "u-other", saveId: "s1" },
      { expectedContentRevision: 3, requiredStatus: "awaiting_drafter" },
      baseAttempt(),
    );
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.kind).toBe("SCOPE_MISMATCH");
    await store.runInWorkflowTransaction("wf-1", { userId: "u-other", saveId: "s1" }, authority, async (tx) => {
      const txr = await tx.tryInsertActiveAttempt(
        { expectedContentRevision: 3, requiredStatus: "awaiting_drafter" },
        baseAttempt(),
        draftInsertBinding(row),
      );
      expect(txr.ok).toBe(false);
    });
    expect(await store.getActiveAttempt("wf-1")).toBeNull();
  });

  it("R14：跨存档 scope 拒绝零写", async () => {
    const store = new InMemoryDrafterStore();
    store.seed(baseRow());
    const row = (await store.getWorkflow("wf-1"))!;
    const authority = allowAuthority();
    await store.runInWorkflowTransaction("wf-1", { userId: "u1", saveId: "s-other" }, authority, async (tx) => {
      const r = await tx.tryInsertActiveAttempt(
        { expectedContentRevision: 3, requiredStatus: "awaiting_drafter" },
        baseAttempt(),
        draftInsertBinding(row),
      );
      expect(r.ok).toBe(false);
    });
    expect(await store.getActiveAttempt("wf-1")).toBeNull();
  });

  it("R14：伪造 baseContentRevision 拒绝", async () => {
    const store = new InMemoryDrafterStore();
    store.seed(baseRow());
    const row = (await store.getWorkflow("wf-1"))!;
    await store.runInWorkflowTransaction("wf-1", scope, allowAuthority(), async (tx) => {
      const r = await tx.tryInsertActiveAttempt(
        { expectedContentRevision: 3, requiredStatus: "awaiting_drafter" },
        baseAttempt({ baseContentRevision: 99 }),
        draftInsertBinding(row),
      );
      expect(r.ok).toBe(false);
      if (!r.ok) expect(["AUTHORITY_DENIED", "REVISION_MISMATCH"]).toContain(r.kind);
    });
    expect(await store.getActiveAttempt("wf-1")).toBeNull();
  });

  it("R14：伪造 baseOrgRevision 拒绝", async () => {
    const store = new InMemoryDrafterStore();
    store.seed(baseRow());
    const row = (await store.getWorkflow("wf-1"))!;
    await store.runInWorkflowTransaction("wf-1", scope, allowAuthority(), async (tx) => {
      const r = await tx.tryInsertActiveAttempt(
        { expectedContentRevision: 3, requiredStatus: "awaiting_drafter" },
        baseAttempt({ baseOrgRevision: 99 }),
        draftInsertBinding(row),
      );
      expect(r.ok).toBe(false);
      if (!r.ok) expect(r.kind).toBe("REVISION_MISMATCH");
    });
    const deps = { store, authority: allowAuthority(), newAttemptId: () => "att-org-drift" };
    await startModelGeneration(deps, scope, "wf-1", "fp");
    const live = await store.getWorkflow("wf-1");
    store.seed({ ...live!, orgRevision: 99 });
    const late = await applyModelGenerationResult(deps, scope, {
      workflowId: "wf-1",
      attemptId: "att-org-drift",
      expectedContentRevision: 3,
      body: "漂移",
    });
    expect(late.ok).toBe(false);
    if (!late.ok) expect(late.errorCode).toBe("ATTEMPT_STALE");
  });

  it("R14：伪造 baseSourceVersion 拒绝", async () => {
    const store = new InMemoryDrafterStore();
    store.seed(baseRow());
    const row = (await store.getWorkflow("wf-1"))!;
    await store.runInWorkflowTransaction("wf-1", scope, allowAuthority(), async (tx) => {
      const r = await tx.tryInsertActiveAttempt(
        { expectedContentRevision: 3, requiredStatus: "awaiting_drafter" },
        baseAttempt({ baseSourceVersion: 99 }),
        draftInsertBinding(row),
      );
      expect(r.ok).toBe(false);
      if (!r.ok) expect(r.kind).toBe("REVISION_MISMATCH");
    });
  });

  it("R14：attempt ID 冲突零写", async () => {
    const store = new InMemoryDrafterStore();
    store.seed(baseRow());
    await store.insertAttempt(
      baseAttempt({ attemptId: "att-dup", status: "superseded", workflowId: "wf-1" }),
    );
    const row = (await store.getWorkflow("wf-1"))!;
    await store.runInWorkflowTransaction("wf-1", scope, allowAuthority(), async (tx) => {
      const r = await tx.tryInsertActiveAttempt(
        { expectedContentRevision: 3, requiredStatus: "awaiting_drafter" },
        baseAttempt({ attemptId: "att-dup" }),
        draftInsertBinding(row),
      );
      expect(r.ok).toBe(false);
      if (!r.ok) expect(r.kind).toBe("ATTEMPT_ID_CONFLICT");
    });
    expect((await store.getAttempt("att-dup"))?.status).toBe("superseded");
  });

  it("R14：正常 startModelGeneration 仍成功", async () => {
    const store = new InMemoryDrafterStore();
    store.seed(baseRow());
    const deps = { store, authority: allowAuthority(), newAttemptId: () => "att-r14-ok" };
    const r = await startModelGeneration(deps, scope, "wf-1", "fp");
    expect(r.ok).toBe(true);
    if (r.ok) {
      expect(r.value.attemptId).toBe("att-r14-ok");
      const att = await store.getActiveAttempt("wf-1");
      expect(att?.workflowId).toBe("wf-1");
      expect(att?.baseContentRevision).toBe(3);
    }
  });

  it("R14：合法插入后抛错回滚且锁释放后可重试", async () => {
    const store = new InMemoryDrafterStore();
    store.seed(baseRow({ workflowId: "wf-1" }));
    store.seed(
      baseRow({
        workflowId: "wf-2",
        drafterCharacterId: "c9",
        drafterAppointmentId: "ap9",
      }),
    );
    await store.insertAttempt(
      baseAttempt({
        attemptId: "att-wf2-prior",
        workflowId: "wf-2",
        status: "completed",
      }),
    );
    const row = (await store.getWorkflow("wf-1"))!;
    const authority = allowAuthority();
    await expect(
      store.runInWorkflowTransaction("wf-1", scope, authority, async (tx) => {
        const ins = await tx.tryInsertActiveAttempt(
          { expectedContentRevision: 3, requiredStatus: "awaiting_drafter" },
          baseAttempt({ attemptId: "att-tx-roll" }),
          draftInsertBinding(row),
        );
        expect(ins.ok).toBe(true);
        throw new Error("abort-after-r14-insert");
      }),
    ).rejects.toThrow("abort-after-r14-insert");
    expect(await store.getActiveAttempt("wf-1")).toBeNull();
    expect(await store.getAttempt("att-tx-roll")).toBeNull();
    expect((await store.getAttempt("att-wf2-prior"))?.status).toBe("completed");

    const retry = await startModelGeneration(
      { store, authority, newAttemptId: () => "att-r14-retry" },
      scope,
      "wf-1",
      "fp2",
    );
    expect(retry.ok).toBe(true);
    expect(await store.getActiveAttempt("wf-1")).toMatchObject({ attemptId: "att-r14-retry" });
  });
});
