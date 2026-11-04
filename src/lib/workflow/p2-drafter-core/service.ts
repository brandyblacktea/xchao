/**
 * T07-P2 A2 拟旨领域服务（纯逻辑 + 可注入端口）。
 */

import {
  bindAtomicAuthority,
  grantFromContext,
  operationBoundFromRow,
} from "@/lib/workflow/p2-drafter-core/authority-grant";
import { isP2DrafterExecutionEligible } from "@/lib/workflow/p2-drafter-core/execution-guard";
import type {
  DrafterAuthorityContext,
  DrafterAuthorityGrant,
  DrafterAuthorityPort,
  DrafterCoreResult,
  DrafterOperationBound,
  DrafterStorePort,
  DrafterWorkflowSnapshot,
  GenerationAttempt,
  ScopeKey,
} from "@/lib/workflow/p2-drafter-core/types";

function ok<T>(value: T): DrafterCoreResult<T> {
  return { ok: true, value };
}

function defaultNewAttemptId(): string {
  const c = globalThis.crypto;
  if (c && typeof c.randomUUID === "function") {
    return `att-${c.randomUUID()}`;
  }
  return `att-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
}

async function assertScope(
  store: DrafterStorePort,
  workflowId: string,
  scope: ScopeKey,
): Promise<DrafterCoreResult<DrafterWorkflowSnapshot>> {
  const row = await store.getWorkflow(workflowId);
  if (!row) return { ok: false, errorCode: "NOT_FOUND", message: "workflow 不存在" };
  if (row.userId !== scope.userId || row.saveId !== scope.saveId) {
    return { ok: false, errorCode: "SCOPE_MISMATCH", message: "跨用户或跨存档" };
  }
  return ok(row);
}

async function obtainAuthorityGrant(
  authority: DrafterAuthorityPort,
  ctx: DrafterAuthorityContext,
): Promise<DrafterCoreResult<DrafterAuthorityGrant>> {
  try {
    const r = await authority.check(ctx);
    if (!r.ok) return { ok: false, errorCode: "AUTHORITY_DENIED", message: r.reason };
    return ok(r.grant);
  } catch (e) {
    const message = e instanceof Error ? e.message : "权限端口异常";
    return { ok: false, errorCode: "AUTHORITY_DENIED", message };
  }
}

function authorityCtx(
  row: DrafterWorkflowSnapshot,
  node: DrafterAuthorityContext["node"],
  extra?: Partial<DrafterAuthorityContext>,
): DrafterAuthorityContext {
  return {
    userId: row.userId,
    saveId: row.saveId,
    workflowId: row.workflowId,
    drafterCharacterId: row.drafterCharacterId,
    drafterAppointmentId: row.drafterAppointmentId,
    orgRevision: row.orgRevision,
    node,
    ...extra,
  };
}

function authorityDeniedFromAtomic(reason: string): DrafterCoreResult<never> {
  return { ok: false, errorCode: "AUTHORITY_DENIED", message: reason };
}

export type DrafterCoreDeps = {
  store: DrafterStorePort;
  authority: DrafterAuthorityPort;
  nowMs?: () => number;
  newAttemptId?: () => string;
};

export async function startModelGeneration(
  deps: DrafterCoreDeps,
  scope: ScopeKey,
  workflowId: string,
  inputFingerprint: string,
): Promise<DrafterCoreResult<{ attemptId: string; contentRevision: number }>> {
  const rowR = await assertScope(deps.store, workflowId, scope);
  if (!rowR.ok) return rowR;
  const row = rowR.value;
  if (row.status !== "awaiting_drafter") {
    return { ok: false, errorCode: "INVALID_STATE", message: "非待拟旨状态" };
  }
  const bound = operationBoundFromRow(row);
  const ctx = authorityCtx(row, "draft_edict", { contentRevision: bound.contentRevision });
  const grantR = await obtainAuthorityGrant(deps.authority, ctx);
  if (!grantR.ok) return grantR;

  return deps.store.runInWorkflowTransaction(workflowId, scope, deps.authority, async (tx) => {
    const live = await tx.readWorkflow();
    if (!live) return { ok: false, errorCode: "NOT_FOUND", message: "workflow 不存在" } as const;
    if (live.status !== "awaiting_drafter") {
      return { ok: false, errorCode: "INVALID_STATE", message: "非待拟旨状态" } as const;
    }

    const attemptId = deps.newAttemptId?.() ?? defaultNewAttemptId();
    const attempt: GenerationAttempt = {
      attemptId,
      workflowId,
      baseContentRevision: bound.contentRevision,
      baseOrgRevision: bound.orgRevision,
      baseSourceVersion: bound.sourceVersion ?? live.sourceVersion,
      inputFingerprint,
      status: "active",
      createdAtMs: deps.nowMs?.() ?? Date.now(),
    };

    const inserted = await tx.tryInsertActiveAttempt(
      { expectedContentRevision: bound.contentRevision, requiredStatus: "awaiting_drafter" },
      attempt,
      bindAtomicAuthority(grantR.value, bound),
    );
    if (!inserted.ok) {
      if (inserted.kind === "AUTHORITY_DENIED") return authorityDeniedFromAtomic(inserted.reason);
      if (inserted.kind === "GENERATION_IN_PROGRESS") {
        return { ok: false, errorCode: "GENERATION_IN_PROGRESS", message: "已有进行中的生成" } as const;
      }
      if (inserted.kind === "ATTEMPT_ID_CONFLICT") {
        return { ok: false, errorCode: "ATTEMPT_ID_CONFLICT", message: "attempt ID 冲突" } as const;
      }
      if (inserted.kind === "REVISION_MISMATCH") {
        return { ok: false, errorCode: "REVISION_MISMATCH", message: "版本已变化" } as const;
      }
      return { ok: false, errorCode: "INVALID_STATE", message: inserted.reason } as const;
    }
    return ok({ attemptId: inserted.attempt.attemptId, contentRevision: bound.contentRevision });
  });
}

export async function applyHandwrittenEdict(
  deps: DrafterCoreDeps,
  scope: ScopeKey,
  workflowId: string,
  body: string,
): Promise<DrafterCoreResult<DrafterWorkflowSnapshot>> {
  const rowR = await assertScope(deps.store, workflowId, scope);
  if (!rowR.ok) return rowR;
  const row = rowR.value;
  if (row.status !== "awaiting_drafter") {
    return { ok: false, errorCode: "INVALID_STATE", message: "非待拟旨状态" };
  }
  const bound = operationBoundFromRow(row);
  const grantR = await obtainAuthorityGrant(
    deps.authority,
    authorityCtx(row, "handwrite", { contentRevision: bound.contentRevision }),
  );
  if (!grantR.ok) return grantR;

  return deps.store.runInWorkflowTransaction(workflowId, scope, deps.authority, async (tx) => {
    const live = await tx.readWorkflow();
    if (!live) return { ok: false, errorCode: "NOT_FOUND", message: "workflow 不存在" } as const;
    const upd = await tx.atomicHandwriteEdict(
      { expectedContentRevision: bound.contentRevision, requiredStatus: "awaiting_drafter" },
      body,
      bindAtomicAuthority(grantR.value, bound),
    );
    if (!upd.ok) {
      if (upd.kind === "AUTHORITY_DENIED") return authorityDeniedFromAtomic(upd.reason);
      if (upd.kind === "REVISION_MISMATCH") {
        return { ok: false, errorCode: "REVISION_MISMATCH", message: upd.reason } as const;
      }
      return { ok: false, errorCode: "INVALID_STATE", message: upd.reason } as const;
    }
    return ok(upd.row);
  });
}

export async function reassignDrafter(
  deps: DrafterCoreDeps,
  scope: ScopeKey,
  workflowId: string,
  next: { drafterCharacterId: string; drafterAppointmentId: string | null; orgRevision: number },
): Promise<DrafterCoreResult<DrafterWorkflowSnapshot>> {
  const rowR = await assertScope(deps.store, workflowId, scope);
  if (!rowR.ok) return rowR;
  const row = rowR.value;
  if (row.status !== "awaiting_drafter") {
    return { ok: false, errorCode: "INVALID_STATE", message: "非待拟旨状态" };
  }

  const bound = operationBoundFromRow(row, {
    nextDrafterCharacterId: next.drafterCharacterId,
    nextDrafterAppointmentId: next.drafterAppointmentId,
  });

  const operatorGrant = await obtainAuthorityGrant(
    deps.authority,
    authorityCtx(row, "reassign", {
      contentRevision: bound.contentRevision,
      nextDrafterCharacterId: next.drafterCharacterId,
      nextDrafterAppointmentId: next.drafterAppointmentId,
    }),
  );
  if (!operatorGrant.ok) return operatorGrant;

  const newDrafterBound: DrafterOperationBound = {
    contentRevision: bound.contentRevision,
    orgRevision: next.orgRevision,
    sourceVersion: bound.sourceVersion,
    expectedDrafterCharacterId: next.drafterCharacterId,
    expectedDrafterAppointmentId: next.drafterAppointmentId,
  };

  const newGrant = await obtainAuthorityGrant(
    deps.authority,
    authorityCtx(row, "draft_edict", {
      drafterCharacterId: next.drafterCharacterId,
      drafterAppointmentId: next.drafterAppointmentId,
      orgRevision: next.orgRevision,
      contentRevision: bound.contentRevision,
    }),
  );
  if (!newGrant.ok) return newGrant;

  return deps.store.runInWorkflowTransaction(workflowId, scope, deps.authority, async (tx) => {
    const live = await tx.readWorkflow();
    if (!live) return { ok: false, errorCode: "NOT_FOUND", message: "workflow 不存在" } as const;

    const upd = await tx.atomicReassignClearDraft(
      { expectedContentRevision: bound.contentRevision, requiredStatus: "awaiting_drafter" },
      next,
      {
        operator: bindAtomicAuthority(operatorGrant.value, bound),
        newDrafter: bindAtomicAuthority(newGrant.value, newDrafterBound),
      },
    );
    if (!upd.ok) {
      if (upd.kind === "AUTHORITY_DENIED") return authorityDeniedFromAtomic(upd.reason);
      return { ok: false, errorCode: "REVISION_MISMATCH", message: upd.reason } as const;
    }
    return ok(upd.row);
  });
}

export async function withdrawDrafterWorkflow(
  deps: DrafterCoreDeps,
  scope: ScopeKey,
  workflowId: string,
): Promise<DrafterCoreResult<DrafterWorkflowSnapshot>> {
  const rowR = await assertScope(deps.store, workflowId, scope);
  if (!rowR.ok) return rowR;
  const row = rowR.value;
  if (row.status !== "awaiting_drafter" && row.status !== "awaiting_review") {
    return { ok: false, errorCode: "INVALID_STATE", message: "当前状态不可撤回" };
  }
  const bound = operationBoundFromRow(row);
  const grantR = await obtainAuthorityGrant(
    deps.authority,
    authorityCtx(row, "withdraw", { contentRevision: bound.contentRevision }),
  );
  if (!grantR.ok) return grantR;

  return deps.store.runInWorkflowTransaction(workflowId, scope, deps.authority, async (tx) => {
    const live = await tx.readWorkflow();
    if (!live) return { ok: false, errorCode: "NOT_FOUND", message: "workflow 不存在" } as const;

    const withdrawn = await tx.atomicWithdraw(
      {
        expectedContentRevision: bound.contentRevision,
        expectedOrgRevision: bound.orgRevision,
        allowedStatuses: ["awaiting_drafter", "awaiting_review"],
      },
      bindAtomicAuthority(grantR.value, bound),
    );
    if (!withdrawn.ok) {
      if (withdrawn.kind === "AUTHORITY_DENIED") return authorityDeniedFromAtomic(withdrawn.reason);
      if (withdrawn.kind === "REVISION_MISMATCH") {
        return { ok: false, errorCode: "REVISION_MISMATCH", message: withdrawn.reason } as const;
      }
      return { ok: false, errorCode: "INVALID_STATE", message: withdrawn.reason } as const;
    }
    return ok(withdrawn.row);
  });
}

export async function applyModelGenerationResult(
  deps: DrafterCoreDeps,
  scope: ScopeKey,
  input: {
    workflowId: string;
    attemptId: string;
    expectedContentRevision: number;
    body: string;
  },
): Promise<DrafterCoreResult<DrafterWorkflowSnapshot>> {
  const rowR = await assertScope(deps.store, input.workflowId, scope);
  if (!rowR.ok) return rowR;
  const row = rowR.value;
  if (row.status !== "awaiting_drafter") {
    return { ok: false, errorCode: "INVALID_STATE", message: "非待拟旨状态" };
  }
  if (row.contentRevision !== input.expectedContentRevision) {
    return { ok: false, errorCode: "REVISION_MISMATCH", message: "workflow 版本与调用方预期不一致" };
  }
  const bound = operationBoundFromRow(row, { contentRevision: input.expectedContentRevision });
  const grantR = await obtainAuthorityGrant(
    deps.authority,
    authorityCtx(row, "draft_edict", { contentRevision: bound.contentRevision }),
  );
  if (!grantR.ok) return grantR;
  if (
    grantR.value.contentRevision != null &&
    grantR.value.contentRevision !== input.expectedContentRevision
  ) {
    return { ok: false, errorCode: "REVISION_MISMATCH", message: "调用方预期版本与授权不一致" };
  }

  return deps.store.runInWorkflowTransaction(input.workflowId, scope, deps.authority, async (tx) => {
    const live = await tx.readWorkflow();
    if (!live) return { ok: false, errorCode: "NOT_FOUND", message: "workflow 不存在" } as const;

    const committed = await tx.atomicCommitModelGeneration(input, bindAtomicAuthority(grantR.value, bound));
    if (!committed.ok) {
      if (committed.kind === "AUTHORITY_DENIED") return authorityDeniedFromAtomic(committed.reason);
      if (committed.kind === "ATTEMPT_STALE") {
        return { ok: false, errorCode: "ATTEMPT_STALE", message: committed.reason } as const;
      }
      if (committed.kind === "REVISION_MISMATCH") {
        return { ok: false, errorCode: "REVISION_MISMATCH", message: committed.reason } as const;
      }
      return { ok: false, errorCode: "INVALID_STATE", message: committed.reason } as const;
    }
    return ok(committed.row);
  });
}

export async function submitEdictForReview(
  deps: DrafterCoreDeps,
  scope: ScopeKey,
  workflowId: string,
): Promise<DrafterCoreResult<DrafterWorkflowSnapshot>> {
  const rowR = await assertScope(deps.store, workflowId, scope);
  if (!rowR.ok) return rowR;
  const row = rowR.value;
  if (row.status !== "awaiting_drafter") {
    return { ok: false, errorCode: "INVALID_STATE", message: "非待拟旨" };
  }
  if (!row.edictBody?.trim()) {
    return { ok: false, errorCode: "INVALID_STATE", message: "无稿不可送审" };
  }

  const bound = operationBoundFromRow(row);
  const grantR = await obtainAuthorityGrant(
    deps.authority,
    authorityCtx(row, "submit_review", {
      contentRevision: bound.contentRevision,
      sourceVersion: bound.sourceVersion,
    }),
  );
  if (!grantR.ok) return grantR;

  return deps.store.runInWorkflowTransaction(workflowId, scope, deps.authority, async (tx) => {
    const live = await tx.readWorkflow();
    if (!live) return { ok: false, errorCode: "NOT_FOUND", message: "workflow 不存在" } as const;
    if (live.status !== "awaiting_drafter") {
      return { ok: false, errorCode: "INVALID_STATE", message: "非待拟旨" } as const;
    }
    if (!live.edictBody?.trim()) {
      return { ok: false, errorCode: "INVALID_STATE", message: "无稿不可送审" } as const;
    }

    const committed = await tx.atomicSubmitForReview(
      {
        expectedContentRevision: bound.contentRevision,
        expectedSourceVersion: bound.sourceVersion!,
        expectedOrgRevision: bound.orgRevision,
      },
      bindAtomicAuthority(grantR.value, bound),
    );
    if (!committed.ok) {
      if (committed.kind === "AUTHORITY_DENIED") return authorityDeniedFromAtomic(committed.reason);
      if (committed.kind === "GENERATION_IN_PROGRESS") {
        return { ok: false, errorCode: "GENERATION_IN_PROGRESS", message: "生成未完成" } as const;
      }
      if (committed.kind === "REVISION_MISMATCH") {
        return { ok: false, errorCode: "REVISION_MISMATCH", message: committed.reason } as const;
      }
      return { ok: false, errorCode: "INVALID_STATE", message: committed.reason } as const;
    }
    return ok(committed.row);
  });
}

/** 御览批准 → 待用印（不取得执行资格）。 */
export async function approveEdictAwaitingSeal(
  deps: DrafterCoreDeps,
  scope: ScopeKey,
  workflowId: string,
): Promise<DrafterCoreResult<DrafterWorkflowSnapshot>> {
  const rowR = await assertScope(deps.store, workflowId, scope);
  if (!rowR.ok) return rowR;
  const row = rowR.value;
  if (row.status !== "awaiting_review") {
    return { ok: false, errorCode: "INVALID_STATE", message: "非待御览" };
  }
  const bound = operationBoundFromRow(row);
  const grantR = await obtainAuthorityGrant(
    deps.authority,
    authorityCtx(row, "approve_review", { contentRevision: bound.contentRevision }),
  );
  if (!grantR.ok) return grantR;

  return deps.store.runInWorkflowTransaction(workflowId, scope, deps.authority, async (tx) => {
    const live = await tx.readWorkflow();
    if (!live) return { ok: false, errorCode: "NOT_FOUND", message: "workflow 不存在" } as const;

    const upd = await tx.atomicApproveAwaitingSeal(
      { expectedContentRevision: bound.contentRevision },
      bindAtomicAuthority(grantR.value, bound),
    );
    if (!upd.ok) {
      if (upd.kind === "AUTHORITY_DENIED") return authorityDeniedFromAtomic(upd.reason);
      return { ok: false, errorCode: "REVISION_MISMATCH", message: upd.reason } as const;
    }
    if (isP2DrafterExecutionEligible(upd.row)) {
      return { ok: false, errorCode: "INVALID_STATE", message: "drafter 批准后仍不可执行" } as const;
    }
    return ok(upd.row);
  });
}

export { isP2DrafterExecutionEligible } from "@/lib/workflow/p2-drafter-core/execution-guard";
export {
  bindAtomicAuthority,
  grantFromContext,
  operationBoundFromRow,
  revalidateAuthorityGrant,
  revalidateForAtomicWrite,
  validateAtomicPortBinding,
  validateAtomicReassignPort,
} from "@/lib/workflow/p2-drafter-core/authority-grant";
