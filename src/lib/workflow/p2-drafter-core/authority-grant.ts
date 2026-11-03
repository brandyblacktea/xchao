/**
 * R7：权限签发与锁内复检绑定（非客户端自报版本）。
 */

import type {
  DrafterAuthorityContext,
  DrafterAuthorityGrant,
  DrafterAuthorityPort,
  DrafterAtomicAuthorityBinding,
} from "@/lib/workflow/p2-drafter-core/types";

export function grantFromContext(ctx: DrafterAuthorityContext, issuanceId: number): DrafterAuthorityGrant {
  return {
    issuanceId,
    node: ctx.node,
    orgRevision: ctx.orgRevision,
    drafterCharacterId: ctx.drafterCharacterId,
    drafterAppointmentId: ctx.drafterAppointmentId,
    contentRevision: ctx.contentRevision,
    sourceVersion: ctx.sourceVersion,
  };
}

/** 锁内同步复检：grant 仍有效且与当前 ctx 绑定字段一致。 */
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

/** R9：事务 atomic 写前同步复检（须紧接 CAS，中间不得 await）。 */
export function revalidateForAtomicWrite(
  authority: DrafterAuthorityPort,
  binding: DrafterAtomicAuthorityBinding,
): { ok: true } | { ok: false; reason: string; kind: "AUTHORITY_DENIED" } {
  const r = revalidateAuthorityGrant(authority, binding.grant, binding.ctx);
  if (!r.ok) return { ok: false, reason: r.reason, kind: "AUTHORITY_DENIED" };
  return { ok: true };
}
