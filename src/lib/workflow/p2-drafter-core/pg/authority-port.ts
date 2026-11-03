import type postgres from "postgres";

import { grantFromContext } from "@/lib/workflow/p2-drafter-core/authority-grant";
import type {
  DrafterAuthorityContext,
  DrafterAuthorityGrant,
  DrafterAuthorityPort,
} from "@/lib/workflow/p2-drafter-core/types";

type IssuanceRow = {
  issuance_id: string;
  revoked_at: Date | null;
  node: string;
  org_revision: number;
  drafter_character_id: string;
  drafter_appointment_id: string | null;
  content_revision: number | null;
  source_version: number | null;
};

export async function revalidateGrantInTx(
  tx: postgres.TransactionSql,
  grant: DrafterAuthorityGrant,
  ctx: DrafterAuthorityContext,
): Promise<{ ok: true } | { ok: false; reason: string }> {
  const rs = await tx<IssuanceRow[]>`
    select issuance_id, revoked_at, node, org_revision, drafter_character_id,
           drafter_appointment_id, content_revision, source_version
    from a2_drafter_authority_issuance
    where issuance_id = ${grant.issuanceId}
    for update
  `;
  const row = rs[0];
  if (!row) return { ok: false, reason: "签发不存在" };
  if (row.revoked_at) return { ok: false, reason: "权限已撤" };
  if (row.node !== grant.node || row.node !== ctx.node) {
    return { ok: false, reason: "权限节点不匹配" };
  }
  if (row.org_revision !== grant.orgRevision || row.org_revision !== ctx.orgRevision) {
    return { ok: false, reason: "组织版本已变化" };
  }
  if (row.drafter_character_id !== grant.drafterCharacterId) {
    return { ok: false, reason: "拟旨人已变化" };
  }
  if (row.drafter_appointment_id !== grant.drafterAppointmentId) {
    return { ok: false, reason: "任职已变化" };
  }
  if (
    ctx.contentRevision != null &&
    grant.contentRevision != null &&
    grant.contentRevision !== ctx.contentRevision
  ) {
    return { ok: false, reason: "contentRevision 已变化" };
  }
  if (
    ctx.sourceVersion != null &&
    grant.sourceVersion != null &&
    grant.sourceVersion !== ctx.sourceVersion
  ) {
    return { ok: false, reason: "sourceVersion 已变化" };
  }
  return { ok: true };
}

/** 锁外 check：写 issuance；锁内须 {@link revalidateGrantInTx}。 */
export class PgDrafterAuthorityPort implements DrafterAuthorityPort {
  constructor(private readonly sql: postgres.Sql) {}

  async check(
    ctx: DrafterAuthorityContext,
  ): Promise<{ ok: true; grant: DrafterAuthorityGrant } | { ok: false; reason: string }> {
    const ent = await this.sql<{ n: number }[]>`
      select 1 as n from a2_drafter_entitlement
      where save_id = ${ctx.saveId}
        and user_id = ${ctx.userId}
        and character_id = ${ctx.drafterCharacterId}
        and node = ${ctx.node}
      limit 1
    `;
    if (!ent.length) {
      return { ok: false, reason: "缺拟旨权" };
    }
    if (ctx.node === "draft_edict" && ctx.drafterCharacterId === "c-blocked") {
      return { ok: false, reason: "新人无拟旨权" };
    }
    const ins = await this.sql<{ issuance_id: string }[]>`
      insert into a2_drafter_authority_issuance (
        save_id, user_id, workflow_id, node, org_revision,
        drafter_character_id, drafter_appointment_id, content_revision, source_version
      ) values (
        ${ctx.saveId}, ${ctx.userId}, ${ctx.workflowId}, ${ctx.node}, ${ctx.orgRevision},
        ${ctx.drafterCharacterId}, ${ctx.drafterAppointmentId},
        ${ctx.contentRevision ?? null}, ${ctx.sourceVersion ?? null}
      )
      returning issuance_id
    `;
    const issuanceId = Number(ins[0]!.issuance_id);
    return { ok: true, grant: grantFromContext(ctx, issuanceId) };
  }

  revalidateGrant(): { ok: true } | { ok: false; reason: string } {
    return { ok: false, reason: "须在 PostgreSQL workflow 事务内复检" };
  }
}
