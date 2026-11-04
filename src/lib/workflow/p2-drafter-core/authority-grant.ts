/**
 * R7/R11/R12：权限签发与锁内 atomic 复检（非客户端自报；fail-closed）。
 */

import type {
  DrafterAuthorityContext,
  DrafterAuthorityGrant,
  DrafterAuthorityNode,
  DrafterAuthorityPort,
  DrafterAtomicAuthorityBinding,
  DrafterOperationBound,
  DrafterWorkflowSnapshot,
  DrafterWorkflowStatus,
  GenerationAttempt,
  ScopeKey,
} from "@/lib/workflow/p2-drafter-core/types";

export function grantFromContext(
  ctx: DrafterAuthorityContext,
  issuanceId: number,
  entitlementEpoch = 0,
): DrafterAuthorityGrant {
  return {
    issuanceId,
    entitlementEpoch,
    node: ctx.node,
    orgRevision: ctx.orgRevision,
    drafterCharacterId: ctx.drafterCharacterId,
    drafterAppointmentId: ctx.drafterAppointmentId,
    contentRevision: ctx.contentRevision,
    sourceVersion: ctx.sourceVersion,
  };
}

/** 操作起点（check 前）从 workflow 读取的版本快照；CAS 与锁内复检均用 bound，不用 live 自适应。 */
export function operationBoundFromRow(
  row: DrafterWorkflowSnapshot,
  extra: Partial<DrafterOperationBound> = {},
): DrafterOperationBound {
  return {
    contentRevision: row.contentRevision,
    orgRevision: row.orgRevision,
    sourceVersion: row.sourceVersion,
    ...extra,
  };
}

export function bindAtomicAuthority(
  grant: DrafterAuthorityGrant,
  bound: DrafterOperationBound,
): DrafterAtomicAuthorityBinding {
  return { grant, bound };
}

export type AtomicCasGuard = {
  expectedContentRevision: number;
  expectedSourceVersion?: number;
  expectedOrgRevision?: number;
};

export type AtomicPortReject = {
  ok: false;
  reason: string;
  kind: "AUTHORITY_DENIED" | "REVISION_MISMATCH";
};

function denyAtomic(reason: string, kind: "AUTHORITY_DENIED" | "REVISION_MISMATCH"): AtomicPortReject {
  return { ok: false, reason, kind };
}

/**
 * R13：事务 atomic 端口内，根据锁内 live + CAS guard + 调用方声称的 bound/grant 做一致性校验。
 * 禁止 bound/grant 一套版本、guard 另一套仍写入；改派 next 须与 operator/newDrafter 快照一致。
 */
export function validateAtomicPortBinding(
  live: DrafterWorkflowSnapshot,
  scope: ScopeKey,
  binding: DrafterAtomicAuthorityBinding,
  guard: AtomicCasGuard,
  opts?: { requireSourceVersion?: boolean },
): { ok: true } | AtomicPortReject {
  if (live.userId !== scope.userId || live.saveId !== scope.saveId) {
    return denyAtomic("跨用户或跨存档", "AUTHORITY_DENIED");
  }
  const { bound, grant } = binding;
  if (bound.contentRevision !== live.contentRevision) {
    return denyAtomic("锁内 contentRevision 与操作快照不一致", "REVISION_MISMATCH");
  }
  if (bound.orgRevision !== live.orgRevision) {
    return denyAtomic("锁内 orgRevision 与操作快照不一致", "REVISION_MISMATCH");
  }
  if (opts?.requireSourceVersion) {
    if (bound.sourceVersion == null || live.sourceVersion !== bound.sourceVersion) {
      return denyAtomic("锁内 sourceVersion 与操作快照不一致", "REVISION_MISMATCH");
    }
  }
  if (guard.expectedContentRevision !== bound.contentRevision) {
    return denyAtomic("CAS guard 与操作快照 contentRevision 不一致", "AUTHORITY_DENIED");
  }
  if (guard.expectedContentRevision !== live.contentRevision) {
    return denyAtomic("CAS guard 与锁内 workflow 不一致", "REVISION_MISMATCH");
  }
  if (guard.expectedOrgRevision != null && guard.expectedOrgRevision !== bound.orgRevision) {
    return denyAtomic("CAS guard 与操作快照 orgRevision 不一致", "AUTHORITY_DENIED");
  }
  if (guard.expectedSourceVersion != null) {
    if (bound.sourceVersion == null || guard.expectedSourceVersion !== bound.sourceVersion) {
      return denyAtomic("CAS guard 与操作快照 sourceVersion 不一致", "AUTHORITY_DENIED");
    }
  }
  if (grant.contentRevision != null && grant.contentRevision !== bound.contentRevision) {
    return denyAtomic("grant 与操作快照 contentRevision 不一致", "AUTHORITY_DENIED");
  }
  if (grant.orgRevision !== bound.orgRevision) {
    return denyAtomic("grant 与操作快照 orgRevision 不一致", "AUTHORITY_DENIED");
  }
  if (
    opts?.requireSourceVersion &&
    grant.sourceVersion != null &&
    grant.sourceVersion !== bound.sourceVersion
  ) {
    return denyAtomic("grant 与操作快照 sourceVersion 不一致", "AUTHORITY_DENIED");
  }
  if (grant.drafterCharacterId !== live.drafterCharacterId) {
    return denyAtomic("grant 拟旨人与锁内 workflow 不一致", "AUTHORITY_DENIED");
  }
  if (grant.drafterAppointmentId !== live.drafterAppointmentId) {
    return denyAtomic("grant 任职与锁内 workflow 不一致", "AUTHORITY_DENIED");
  }
  return { ok: true };
}

export type ActiveAttemptPortGuard = {
  expectedContentRevision: number;
  requiredStatus: DrafterWorkflowStatus;
};

/**
 * R14：事务内 tryInsertActiveAttempt — 从锁内 workflow 派生并校验 attempt 归属与 base 版本。
 * 禁止 attempt.workflowId 与事务端口不一致；越界 fail-closed 零写。
 */
export function validateActiveAttemptPortBinding(
  live: DrafterWorkflowSnapshot,
  scope: ScopeKey,
  guard: ActiveAttemptPortGuard,
  attempt: GenerationAttempt,
  binding: DrafterAtomicAuthorityBinding,
): { ok: true; attempt: GenerationAttempt } | AtomicPortReject {
  if (live.userId !== scope.userId || live.saveId !== scope.saveId) {
    return denyAtomic("跨用户或跨存档", "AUTHORITY_DENIED");
  }
  if (attempt.workflowId !== live.workflowId) {
    return denyAtomic("attempt workflow 与锁内事务端口不一致", "AUTHORITY_DENIED");
  }
  if (attempt.status !== "active") {
    return denyAtomic("attempt 须为 active", "AUTHORITY_DENIED");
  }
  if (live.status !== guard.requiredStatus) {
    return denyAtomic("workflow 状态与 guard 不一致", "AUTHORITY_DENIED");
  }
  const prep = validateAtomicPortBinding(live, scope, binding, {
    expectedContentRevision: guard.expectedContentRevision,
    expectedOrgRevision: binding.bound.orgRevision,
  });
  if (!prep.ok) return prep;
  const { bound } = binding;
  if (attempt.baseContentRevision !== guard.expectedContentRevision) {
    return denyAtomic("attempt baseContentRevision 与 CAS 不一致", "AUTHORITY_DENIED");
  }
  if (attempt.baseContentRevision !== live.contentRevision) {
    return denyAtomic("attempt baseContentRevision 与锁内 workflow 不一致", "REVISION_MISMATCH");
  }
  if (attempt.baseOrgRevision !== live.orgRevision || attempt.baseOrgRevision !== bound.orgRevision) {
    return denyAtomic("attempt baseOrgRevision 与锁内/快照不一致", "REVISION_MISMATCH");
  }
  if (attempt.baseSourceVersion !== live.sourceVersion) {
    return denyAtomic("attempt baseSourceVersion 与锁内 workflow 不一致", "REVISION_MISMATCH");
  }
  if (bound.sourceVersion != null && attempt.baseSourceVersion !== bound.sourceVersion) {
    return denyAtomic("attempt baseSourceVersion 与操作快照不一致", "AUTHORITY_DENIED");
  }
  return {
    ok: true,
    attempt: {
      ...attempt,
      workflowId: live.workflowId,
      baseContentRevision: live.contentRevision,
      baseOrgRevision: live.orgRevision,
      baseSourceVersion: live.sourceVersion,
    },
  };
}

export function validateAtomicReassignPort(
  live: DrafterWorkflowSnapshot,
  scope: ScopeKey,
  guard: AtomicCasGuard,
  next: {
    drafterCharacterId: string;
    drafterAppointmentId: string | null;
    orgRevision: number;
  },
  operator: DrafterAtomicAuthorityBinding,
  newDrafter: DrafterAtomicAuthorityBinding,
): { ok: true } | AtomicPortReject {
  const opPrep = validateAtomicPortBinding(live, scope, operator, guard);
  if (!opPrep.ok) return opPrep;
  const { bound: opBound, grant: opGrant } = operator;
  if (!opBound.nextDrafterCharacterId) {
    return denyAtomic("改派操作快照缺目标拟旨人", "AUTHORITY_DENIED");
  }
  if (
    next.drafterCharacterId !== opBound.nextDrafterCharacterId ||
    next.drafterAppointmentId !== opBound.nextDrafterAppointmentId
  ) {
    return denyAtomic("改派写入目标与操作者授权快照不一致", "AUTHORITY_DENIED");
  }
  if (opGrant.node !== "reassign") {
    return denyAtomic("操作者 grant 节点不正确", "AUTHORITY_DENIED");
  }

  const ndBound = newDrafter.bound;
  const ndGrant = newDrafter.grant;
  if (ndBound.expectedDrafterCharacterId !== next.drafterCharacterId) {
    return denyAtomic("新人 bound 与写入目标不一致", "AUTHORITY_DENIED");
  }
  if (ndBound.expectedDrafterAppointmentId !== next.drafterAppointmentId) {
    return denyAtomic("新人 bound 任职与写入目标不一致", "AUTHORITY_DENIED");
  }
  if (ndBound.orgRevision !== next.orgRevision) {
    return denyAtomic("新人 bound org 与写入目标不一致", "AUTHORITY_DENIED");
  }
  if (ndBound.contentRevision !== live.contentRevision) {
    return denyAtomic("新人 bound content 与锁内 workflow 不一致", "REVISION_MISMATCH");
  }
  if (ndGrant.drafterCharacterId !== next.drafterCharacterId) {
    return denyAtomic("新人 grant 与写入目标不一致", "AUTHORITY_DENIED");
  }
  if (ndGrant.drafterAppointmentId !== next.drafterAppointmentId) {
    return denyAtomic("新人 grant 任职与写入目标不一致", "AUTHORITY_DENIED");
  }
  if (ndGrant.orgRevision !== next.orgRevision) {
    return denyAtomic("新人 grant org 与写入目标不一致", "AUTHORITY_DENIED");
  }
  if (ndGrant.contentRevision != null && ndGrant.contentRevision !== live.contentRevision) {
    return denyAtomic("新人 grant content 与锁内 workflow 不一致", "AUTHORITY_DENIED");
  }
  if (ndGrant.node !== "draft_edict") {
    return denyAtomic("新人 grant 节点不正确", "AUTHORITY_DENIED");
  }
  return { ok: true };
}

function buildAtomicRevalidateCtx(
  live: DrafterWorkflowSnapshot,
  requiredNode: DrafterAuthorityNode,
  bound: DrafterOperationBound,
): DrafterAuthorityContext {
  const drafterCharacterId = bound.expectedDrafterCharacterId ?? live.drafterCharacterId;
  const drafterAppointmentId =
    bound.expectedDrafterAppointmentId !== undefined
      ? bound.expectedDrafterAppointmentId
      : live.drafterAppointmentId;
  return {
    userId: live.userId,
    saveId: live.saveId,
    workflowId: live.workflowId,
    drafterCharacterId,
    drafterAppointmentId,
    orgRevision: bound.orgRevision,
    node: requiredNode,
    contentRevision: bound.contentRevision,
    sourceVersion: bound.sourceVersion,
    nextDrafterCharacterId: bound.nextDrafterCharacterId,
    nextDrafterAppointmentId: bound.nextDrafterAppointmentId,
  };
}

/** 锁内同步复检：grant 仍有效且与当前 ctx 绑定字段一致（非 atomic 路径）。 */
export function revalidateAuthorityGrant(
  authority: DrafterAuthorityPort,
  grant: DrafterAuthorityGrant,
  ctx: DrafterAuthorityContext,
): { ok: true } | { ok: false; reason: string } {
  if (grant.node !== ctx.node) {
    return { ok: false, reason: "权限节点不匹配" };
  }
  const r = authority.revalidateGrant(grant, ctx);
  if (!r.ok) return r;
  if (grant.orgRevision !== ctx.orgRevision) {
    return { ok: false, reason: "组织版本已变化" };
  }
  if (grant.drafterCharacterId !== ctx.drafterCharacterId) {
    return { ok: false, reason: "拟旨人已变化" };
  }
  if (grant.drafterAppointmentId !== ctx.drafterAppointmentId) {
    return { ok: false, reason: "任职已变化" };
  }
  if (ctx.contentRevision != null && grant.contentRevision != null && grant.contentRevision !== ctx.contentRevision) {
    return { ok: false, reason: "contentRevision 已变化" };
  }
  if (ctx.sourceVersion != null && grant.sourceVersion != null && grant.sourceVersion !== ctx.sourceVersion) {
    return { ok: false, reason: "sourceVersion 已变化" };
  }
  return { ok: true };
}

/**
 * R9/R11/R12：事务 atomic 写前同步复检。
 * 从 live+scope+requiredNode 构造 ctx，禁止仅信调用方自带 node/版本；grant 缺必需版本 fail-closed。
 */
export function revalidateForAtomicWrite(
  authority: DrafterAuthorityPort,
  binding: DrafterAtomicAuthorityBinding,
  scope: ScopeKey,
  live: DrafterWorkflowSnapshot,
  requiredNode: DrafterAuthorityNode,
): { ok: true } | { ok: false; reason: string; kind: "AUTHORITY_DENIED" } {
  if (live.userId !== scope.userId || live.saveId !== scope.saveId) {
    return { ok: false, reason: "跨用户或跨存档", kind: "AUTHORITY_DENIED" };
  }
  if (binding.grant.node !== requiredNode) {
    return { ok: false, reason: "权限节点与操作不匹配", kind: "AUTHORITY_DENIED" };
  }

  const { grant, bound } = binding;

  if (grant.contentRevision == null) {
    return { ok: false, reason: "grant 缺 contentRevision", kind: "AUTHORITY_DENIED" };
  }
  if (grant.contentRevision !== bound.contentRevision) {
    return { ok: false, reason: "grant contentRevision 与操作快照不一致", kind: "AUTHORITY_DENIED" };
  }
  if (grant.orgRevision !== bound.orgRevision) {
    return { ok: false, reason: "grant orgRevision 与操作快照不一致", kind: "AUTHORITY_DENIED" };
  }

  if (requiredNode === "submit_review") {
    if (bound.sourceVersion == null) {
      return { ok: false, reason: "送审缺 sourceVersion 快照", kind: "AUTHORITY_DENIED" };
    }
    if (grant.sourceVersion == null) {
      return { ok: false, reason: "grant 缺 sourceVersion", kind: "AUTHORITY_DENIED" };
    }
    if (grant.sourceVersion !== bound.sourceVersion) {
      return { ok: false, reason: "grant sourceVersion 与操作快照不一致", kind: "AUTHORITY_DENIED" };
    }
  }

  const expectedDrafterId = bound.expectedDrafterCharacterId ?? live.drafterCharacterId;
  const expectedAppt =
    bound.expectedDrafterAppointmentId !== undefined
      ? bound.expectedDrafterAppointmentId
      : live.drafterAppointmentId;
  if (grant.drafterCharacterId !== expectedDrafterId) {
    return { ok: false, reason: "拟旨人与操作快照不一致", kind: "AUTHORITY_DENIED" };
  }
  if (grant.drafterAppointmentId !== expectedAppt) {
    return { ok: false, reason: "任职与操作快照不一致", kind: "AUTHORITY_DENIED" };
  }

  if (requiredNode === "reassign") {
    if (!bound.nextDrafterCharacterId) {
      return { ok: false, reason: "改派缺目标拟旨人", kind: "AUTHORITY_DENIED" };
    }
  }

  const ctx = buildAtomicRevalidateCtx(live, requiredNode, bound);
  const r = authority.revalidateGrant(grant, ctx);
  if (!r.ok) return { ok: false, reason: r.reason, kind: "AUTHORITY_DENIED" };

  return { ok: true };
}

/**
 * R15 PG：与 {@link revalidateForAtomicWrite} 相同前置校验；issuance 复检须同事务 await SQL。
 */
export async function revalidateForAtomicWriteInTx(
  binding: DrafterAtomicAuthorityBinding,
  scope: ScopeKey,
  live: DrafterWorkflowSnapshot,
  requiredNode: DrafterAuthorityNode,
  revalidateIssuance: (
    grant: DrafterAuthorityGrant,
    ctx: DrafterAuthorityContext,
  ) => Promise<{ ok: true } | { ok: false; reason: string }>,
): Promise<{ ok: true } | { ok: false; reason: string; kind: "AUTHORITY_DENIED" }> {
  if (live.userId !== scope.userId || live.saveId !== scope.saveId) {
    return { ok: false, reason: "跨用户或跨存档", kind: "AUTHORITY_DENIED" };
  }
  if (binding.grant.node !== requiredNode) {
    return { ok: false, reason: "权限节点与操作不匹配", kind: "AUTHORITY_DENIED" };
  }

  const { grant, bound } = binding;

  if (grant.contentRevision == null) {
    return { ok: false, reason: "grant 缺 contentRevision", kind: "AUTHORITY_DENIED" };
  }
  if (grant.contentRevision !== bound.contentRevision) {
    return { ok: false, reason: "grant contentRevision 与操作快照不一致", kind: "AUTHORITY_DENIED" };
  }
  if (grant.orgRevision !== bound.orgRevision) {
    return { ok: false, reason: "grant orgRevision 与操作快照不一致", kind: "AUTHORITY_DENIED" };
  }

  if (requiredNode === "submit_review") {
    if (bound.sourceVersion == null) {
      return { ok: false, reason: "送审缺 sourceVersion 快照", kind: "AUTHORITY_DENIED" };
    }
    if (grant.sourceVersion == null) {
      return { ok: false, reason: "grant 缺 sourceVersion", kind: "AUTHORITY_DENIED" };
    }
    if (grant.sourceVersion !== bound.sourceVersion) {
      return { ok: false, reason: "grant sourceVersion 与操作快照不一致", kind: "AUTHORITY_DENIED" };
    }
  }

  const expectedDrafterId = bound.expectedDrafterCharacterId ?? live.drafterCharacterId;
  const expectedAppt =
    bound.expectedDrafterAppointmentId !== undefined
      ? bound.expectedDrafterAppointmentId
      : live.drafterAppointmentId;
  if (grant.drafterCharacterId !== expectedDrafterId) {
    return { ok: false, reason: "拟旨人与操作快照不一致", kind: "AUTHORITY_DENIED" };
  }
  if (grant.drafterAppointmentId !== expectedAppt) {
    return { ok: false, reason: "任职与操作快照不一致", kind: "AUTHORITY_DENIED" };
  }

  if (requiredNode === "reassign") {
    if (!bound.nextDrafterCharacterId) {
      return { ok: false, reason: "改派缺目标拟旨人", kind: "AUTHORITY_DENIED" };
    }
  }

  const ctx = buildAtomicRevalidateCtx(live, requiredNode, bound);
  const r = await revalidateIssuance(grant, ctx);
  if (!r.ok) return { ok: false, reason: r.reason, kind: "AUTHORITY_DENIED" };

  return { ok: true };
}
