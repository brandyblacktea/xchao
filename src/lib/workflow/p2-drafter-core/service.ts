/**
 * T07-P2 A2 拟旨领域服务（纯逻辑 + 可注入端口）。
 */

import { isP2DrafterExecutionEligible } from "@/lib/workflow/p2-drafter-core/execution-guard";
import type {
  DrafterAuthorityPort,
  DrafterCoreResult,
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

async function assertAuthority(
  authority: DrafterAuthorityPort,
  ctx: Parameters<DrafterAuthorityPort["check"]>[0],
): Promise<DrafterCoreResult<void>> {
  try {
    const r = await authority.check(ctx);
    if (!r.ok) return { ok: false, errorCode: "AUTHORITY_DENIED", message: r.reason };
    return ok(undefined);
  } catch (e) {
    const message = e instanceof Error ? e.message : "权限端口异常";
    return { ok: false, errorCode: "AUTHORITY_DENIED", message };
  }
}

function authorityCtx(
  row: DrafterWorkflowSnapshot,
  node: Parameters<DrafterAuthorityPort["check"]>[0]["node"],
  extra?: Partial<Parameters<DrafterAuthorityPort["check"]>[0]>,
): Parameters<DrafterAuthorityPort["check"]>[0] {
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
  const auth = await assertAuthority(deps.authority, authorityCtx(row, "draft_edict"));
  if (!auth.ok) return auth;

  const attemptId = deps.newAttemptId?.() ?? defaultNewAttemptId();
  const attempt: GenerationAttempt = {
    attemptId,
    workflowId,
    baseContentRevision: row.contentRevision,
    baseOrgRevision: row.orgRevision,
    baseSourceVersion: row.sourceVersion,
    inputFingerprint,
    status: "active",
    createdAtMs: deps.nowMs?.() ?? Date.now(),
  };

  const inserted = await deps.store.tryInsertActiveAttempt(workflowId, scope, {
    expectedContentRevision: row.contentRevision,
    requiredStatus: "awaiting_drafter",
  }, attempt);

  if (!inserted.ok) {
    if (inserted.kind === "GENERATION_IN_PROGRESS") {
      return { ok: false, errorCode: "GENERATION_IN_PROGRESS", message: "已有进行中的生成" };
    }
    if (inserted.kind === "ATTEMPT_ID_CONFLICT") {
      return { ok: false, errorCode: "ATTEMPT_ID_CONFLICT", message: "attempt ID 冲突" };
    }
    if (inserted.kind === "REVISION_MISMATCH") {
      return { ok: false, errorCode: "REVISION_MISMATCH", message: "版本已变化" };
    }
    if (inserted.kind === "SCOPE_MISMATCH") {
      return { ok: false, errorCode: "SCOPE_MISMATCH", message: "跨用户或跨存档" };
    }
    if (inserted.kind === "INVALID_STATE") {
      return { ok: false, errorCode: "INVALID_STATE", message: "非待拟旨状态" };
    }
    return { ok: false, errorCode: "NOT_FOUND", message: "workflow 不存在" };
  }

  return ok({ attemptId: inserted.attempt.attemptId, contentRevision: row.contentRevision });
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
  const auth = await assertAuthority(deps.authority, authorityCtx(row, "handwrite"));
  if (!auth.ok) return auth;

  const upd = await deps.store.atomicHandwriteEdict(
    workflowId,
    scope,
    { expectedContentRevision: row.contentRevision, requiredStatus: "awaiting_drafter" },
    body,
  );
  if (!upd.ok) {
    if (upd.kind === "REVISION_MISMATCH") {
      return { ok: false, errorCode: "REVISION_MISMATCH", message: upd.reason };
    }
    if (upd.kind === "SCOPE_MISMATCH") {
      return { ok: false, errorCode: "SCOPE_MISMATCH", message: "跨用户或跨存档" };
    }
    if (upd.kind === "INVALID_STATE") {
      return { ok: false, errorCode: "INVALID_STATE", message: "非待拟旨状态" };
    }
    return { ok: false, errorCode: "NOT_FOUND", message: "workflow 不存在" };
  }
  return ok(upd.row);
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

  const operatorAuth = await assertAuthority(
    deps.authority,
    authorityCtx(row, "reassign", {
      nextDrafterCharacterId: next.drafterCharacterId,
      nextDrafterAppointmentId: next.drafterAppointmentId,
    }),
  );
  if (!operatorAuth.ok) return operatorAuth;

  const newDrafterAuth = await assertAuthority(
    deps.authority,
    authorityCtx(row, "draft_edict", {
      drafterCharacterId: next.drafterCharacterId,
      drafterAppointmentId: next.drafterAppointmentId,
      orgRevision: next.orgRevision,
    }),
  );
  if (!newDrafterAuth.ok) return newDrafterAuth;

  const upd = await deps.store.atomicReassignClearDraft(
    workflowId,
    scope,
    { expectedContentRevision: row.contentRevision, requiredStatus: "awaiting_drafter" },
    next,
  );
  if (!upd.ok) {
    if (upd.kind === "REVISION_MISMATCH") {
      return { ok: false, errorCode: "REVISION_MISMATCH", message: upd.reason };
    }
    if (upd.kind === "SCOPE_MISMATCH") {
      return { ok: false, errorCode: "SCOPE_MISMATCH", message: "跨用户或跨存档" };
    }
    return { ok: false, errorCode: "INVALID_STATE", message: upd.reason };
  }
  return ok(upd.row);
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
  const auth = await assertAuthority(deps.authority, authorityCtx(row, "withdraw"));
  if (!auth.ok) return auth;

  const withdrawn = await deps.store.atomicWithdraw(workflowId, scope, {
    expectedContentRevision: row.contentRevision,
    allowedStatuses: ["awaiting_drafter", "awaiting_review"],
  });
  if (!withdrawn.ok) {
    if (withdrawn.kind === "REVISION_MISMATCH") {
      return { ok: false, errorCode: "REVISION_MISMATCH", message: withdrawn.reason };
    }
    if (withdrawn.kind === "SCOPE_MISMATCH") {
      return { ok: false, errorCode: "SCOPE_MISMATCH", message: "跨用户或跨存档" };
    }
    if (withdrawn.kind === "INVALID_STATE") {
      return { ok: false, errorCode: "INVALID_STATE", message: withdrawn.reason };
    }
    return { ok: false, errorCode: "NOT_FOUND", message: "workflow 不存在" };
  }
  return ok(withdrawn.row);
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

  const auth = await assertAuthority(deps.authority, authorityCtx(row, "draft_edict"));
  if (!auth.ok) return auth;

  const committed = await deps.store.atomicCommitModelGeneration(input.workflowId, scope, input);
  if (!committed.ok) {
    if (committed.kind === "ATTEMPT_STALE") {
      return { ok: false, errorCode: "ATTEMPT_STALE", message: committed.reason };
    }
    if (committed.kind === "ATTEMPT_NOT_ACTIVE") {
      return { ok: false, errorCode: "ATTEMPT_NOT_ACTIVE", message: committed.reason };
    }
    if (committed.kind === "REVISION_MISMATCH") {
      return { ok: false, errorCode: "REVISION_MISMATCH", message: committed.reason };
    }
    if (committed.kind === "SCOPE_MISMATCH") {
      return { ok: false, errorCode: "SCOPE_MISMATCH", message: "跨用户或跨存档" };
    }
    if (committed.kind === "INVALID_STATE") {
      return { ok: false, errorCode: "INVALID_STATE", message: committed.reason };
    }
    return { ok: false, errorCode: "NOT_FOUND", message: "workflow 不存在" };
  }
  return ok(committed.row);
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

  const auth = await assertAuthority(
    deps.authority,
    authorityCtx(row, "submit_review", {
      contentRevision: row.contentRevision,
      sourceVersion: row.sourceVersion,
    }),
  );
  if (!auth.ok) return auth;

  const committed = await deps.store.atomicSubmitForReview(workflowId, scope, {
    expectedContentRevision: row.contentRevision,
    expectedSourceVersion: row.sourceVersion,
  });
  if (!committed.ok) {
    if (committed.kind === "GENERATION_IN_PROGRESS") {
      return { ok: false, errorCode: "GENERATION_IN_PROGRESS", message: "生成未完成" };
    }
    if (committed.kind === "REVISION_MISMATCH") {
      return { ok: false, errorCode: "REVISION_MISMATCH", message: committed.reason };
    }
    if (committed.kind === "SCOPE_MISMATCH") {
      return { ok: false, errorCode: "SCOPE_MISMATCH", message: "跨用户或跨存档" };
    }
    if (committed.kind === "INVALID_STATE") {
      return { ok: false, errorCode: "INVALID_STATE", message: committed.reason };
    }
    return { ok: false, errorCode: "NOT_FOUND", message: "workflow 不存在" };
  }
  return ok(committed.row);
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
  const auth = await assertAuthority(deps.authority, authorityCtx(row, "approve_review"));
  if (!auth.ok) return auth;

  const upd = await deps.store.updateWorkflow(workflowId, scope, {
    expectedContentRevision: row.contentRevision,
    status: "awaiting_seal",
    contentRevision: row.contentRevision + 1,
  });
  if (!upd.ok) return { ok: false, errorCode: "REVISION_MISMATCH", message: upd.reason };
  if (isP2DrafterExecutionEligible(upd.row)) {
    return { ok: false, errorCode: "INVALID_STATE", message: "drafter 批准后仍不可执行" };
  }
  return ok(upd.row);
}

export { isP2DrafterExecutionEligible };
