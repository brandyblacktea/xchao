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
  row: DrafterWorkflowSnapshot,
  node: Parameters<DrafterAuthorityPort["check"]>[0]["node"],
): Promise<DrafterCoreResult<void>> {
  const r = await authority.check({
    userId: row.userId,
    saveId: row.saveId,
    workflowId: row.workflowId,
    drafterCharacterId: row.drafterCharacterId,
    drafterAppointmentId: row.drafterAppointmentId,
    orgRevision: row.orgRevision,
    node,
  });
  if (!r.ok) return { ok: false, errorCode: "AUTHORITY_DENIED", message: r.reason };
  return ok(undefined);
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
  const auth = await assertAuthority(deps.authority, row, "draft_edict");
  if (!auth.ok) return auth;

  const active = await deps.store.getActiveAttempt(workflowId);
  if (active) {
    return { ok: false, errorCode: "GENERATION_IN_PROGRESS", message: "已有进行中的生成" };
  }

  const attemptId = deps.newAttemptId?.() ?? `att-${workflowId}-${row.contentRevision}`;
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
  await deps.store.insertAttempt(attempt);
  return ok({ attemptId, contentRevision: row.contentRevision });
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
  const auth = await assertAuthority(deps.authority, row, "handwrite");
  if (!auth.ok) return auth;

  await deps.store.supersedeActiveAttempts(workflowId);
  const upd = await deps.store.updateWorkflow(workflowId, scope, {
    expectedContentRevision: row.contentRevision,
    edictBody: body,
    contentRevision: row.contentRevision + 1,
  });
  if (!upd.ok) {
    return { ok: false, errorCode: "REVISION_MISMATCH", message: upd.reason };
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
  const auth = await assertAuthority(deps.authority, row, "reassign");
  if (!auth.ok) return auth;

  await deps.store.supersedeActiveAttempts(workflowId);
  const upd = await deps.store.updateWorkflow(workflowId, scope, {
    expectedContentRevision: row.contentRevision,
    drafterCharacterId: next.drafterCharacterId,
    drafterAppointmentId: next.drafterAppointmentId,
    orgRevision: next.orgRevision,
    contentRevision: row.contentRevision + 1,
  });
  if (!upd.ok) return { ok: false, errorCode: "REVISION_MISMATCH", message: upd.reason };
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
  const auth = await assertAuthority(deps.authority, row, "withdraw");
  if (!auth.ok) return auth;

  await deps.store.supersedeActiveAttempts(workflowId);
  const upd = await deps.store.updateWorkflow(workflowId, scope, {
    expectedContentRevision: row.contentRevision,
    status: "withdrawn",
    contentRevision: row.contentRevision + 1,
  });
  if (!upd.ok) return { ok: false, errorCode: "REVISION_MISMATCH", message: upd.reason };
  return ok(upd.row);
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

  const attempt = await deps.store.getAttempt(input.attemptId);
  if (!attempt || attempt.workflowId !== input.workflowId) {
    return { ok: false, errorCode: "ATTEMPT_STALE", message: "attempt 不存在" };
  }
  if (attempt.status !== "active") {
    return { ok: false, errorCode: "ATTEMPT_STALE", message: "attempt 已失效" };
  }
  if (row.contentRevision !== input.expectedContentRevision) {
    return { ok: false, errorCode: "REVISION_MISMATCH", message: "版本已变化" };
  }
  if (
    attempt.baseContentRevision !== row.contentRevision ||
    attempt.baseOrgRevision !== row.orgRevision ||
    attempt.baseSourceVersion !== row.sourceVersion
  ) {
    return { ok: false, errorCode: "ATTEMPT_STALE", message: "基准版本不一致" };
  }

  const auth = await assertAuthority(deps.authority, row, "draft_edict");
  if (!auth.ok) return auth;

  const marked = await deps.store.markAttempt(input.attemptId, { status: "completed" });
  if (!marked.ok) return { ok: false, errorCode: "ATTEMPT_NOT_ACTIVE", message: marked.reason };

  const upd = await deps.store.updateWorkflow(input.workflowId, scope, {
    expectedContentRevision: row.contentRevision,
    edictBody: input.body,
    contentRevision: row.contentRevision + 1,
  });
  if (!upd.ok) return { ok: false, errorCode: "REVISION_MISMATCH", message: upd.reason };
  return ok(upd.row);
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
  const active = await deps.store.getActiveAttempt(workflowId);
  if (active) {
    return { ok: false, errorCode: "GENERATION_IN_PROGRESS", message: "生成未完成" };
  }
  const upd = await deps.store.updateWorkflow(workflowId, scope, {
    expectedContentRevision: row.contentRevision,
    status: "awaiting_review",
    contentRevision: row.contentRevision + 1,
  });
  if (!upd.ok) return { ok: false, errorCode: "REVISION_MISMATCH", message: upd.reason };
  return ok(upd.row);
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
  const auth = await assertAuthority(deps.authority, row, "approve_review");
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
