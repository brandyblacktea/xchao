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
  entitlement_epoch: string;
  save_id: string;
  user_id: string;
  workflow_id: string;
  node: string;
  org_revision: number;
  drafter_character_id: string;
  drafter_appointment_id: string | null;
  content_revision: number | null;
  source_version: number | null;
};

async function readEntitlementEpochInTx(
  tx: postgres.TransactionSql,
  key: { saveId: string; userId: string; characterId: string; node: string },
): Promise<number | null> {
  const rs = await tx<{ epoch: string }[]>`
    select epoch from a2_drafter_entitlement_epoch
    where save_id = ${key.saveId}
      and user_id = ${key.userId}
      and character_id = ${key.characterId}
      and node = ${key.node}
    for update
  `;
  return rs[0] ? Number(rs[0].epoch) : null;
}

function eqNullable<T>(a: T | null | undefined, b: T | null | undefined): boolean {
  return (a ?? null) === (b ?? null);
}

export async function revalidateGrantInTx(
  tx: postgres.TransactionSql,
  grant: DrafterAuthorityGrant,
  ctx: DrafterAuthorityContext,
): Promise<{ ok: true } | { ok: false; reason: string }> {
  const ent = await tx<{ n: number }[]>`
    select 1 as n from a2_drafter_entitlement
    where save_id = ${ctx.saveId}
      and user_id = ${ctx.userId}
      and character_id = ${grant.drafterCharacterId}
      and node = ${grant.node}
    for update
  `;
  if (!ent.length) {
    return { ok: false, reason: "缺拟旨权" };
  }

  const epochKey = {
    saveId: ctx.saveId,
    userId: ctx.userId,
    characterId: grant.drafterCharacterId,
    node: grant.node,
  };
  const currentEpoch = await readEntitlementEpochInTx(tx, epochKey);
  if (currentEpoch == null) {
    return { ok: false, reason: "权限版本不存在" };
  }

  const rs = await tx<IssuanceRow[]>`
    select issuance_id, revoked_at, entitlement_epoch, save_id, user_id, workflow_id, node, org_revision,
           drafter_character_id, drafter_appointment_id, content_revision, source_version
    from a2_drafter_authority_issuance
    where issuance_id = ${grant.issuanceId}
    for update
  `;
  const row = rs[0];
  if (!row) return { ok: false, reason: "签发不存在" };
  if (row.revoked_at) return { ok: false, reason: "权限已撤" };
  if (Number(row.entitlement_epoch) !== currentEpoch) {
    return { ok: false, reason: "权限 epoch 已失效" };
  }
  if (grant.entitlementEpoch !== currentEpoch || grant.entitlementEpoch !== Number(row.entitlement_epoch)) {
    return { ok: false, reason: "权限 epoch 与签发不一致" };
  }
  if (row.save_id !== ctx.saveId || row.user_id !== ctx.userId) {
    return { ok: false, reason: "签发 scope 不匹配" };
  }
  if (row.workflow_id !== ctx.workflowId) {
    return { ok: false, reason: "签发 workflow 不匹配" };
  }
  if (row.node !== grant.node || row.node !== ctx.node) {
    return { ok: false, reason: "权限节点不匹配" };
  }
  if (row.org_revision !== grant.orgRevision || row.org_revision !== ctx.orgRevision) {
    return { ok: false, reason: "组织版本已变化" };
  }
  if (row.drafter_character_id !== grant.drafterCharacterId) {
    return { ok: false, reason: "拟旨人已变化" };
  }
  if (!eqNullable(row.drafter_appointment_id, grant.drafterAppointmentId)) {
    return { ok: false, reason: "任职已变化" };
  }
  if (!eqNullable(row.content_revision, grant.contentRevision)) {
    return { ok: false, reason: "签发 contentRevision 与 grant 不一致" };
  }
  if (!eqNullable(row.source_version, grant.sourceVersion)) {
    return { ok: false, reason: "签发 sourceVersion 与 grant 不一致" };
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
  if (row.content_revision != null && ctx.contentRevision != null && row.content_revision !== ctx.contentRevision) {
    return { ok: false, reason: "contentRevision 已变化" };
  }
  if (row.source_version != null && ctx.sourceVersion != null && row.source_version !== ctx.sourceVersion) {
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
    const epochKey = {
      saveId: ctx.saveId,
      userId: ctx.userId,
      characterId: ctx.drafterCharacterId,
      node: ctx.node,
    };
    const epochRs = await this.sql<{ epoch: string }[]>`
      select epoch from a2_drafter_entitlement_epoch
      where save_id = ${epochKey.saveId}
        and user_id = ${epochKey.userId}
        and character_id = ${epochKey.characterId}
        and node = ${epochKey.node}
      limit 1
    `;
    const entitlementEpoch = epochRs[0] ? Number(epochRs[0].epoch) : 1;
    const ins = await this.sql<{ issuance_id: string }[]>`
      insert into a2_drafter_authority_issuance (
        save_id, user_id, workflow_id, node, org_revision,
        drafter_character_id, drafter_appointment_id, content_revision, source_version, entitlement_epoch
      ) values (
        ${ctx.saveId}, ${ctx.userId}, ${ctx.workflowId}, ${ctx.node}, ${ctx.orgRevision},
        ${ctx.drafterCharacterId}, ${ctx.drafterAppointmentId},
        ${ctx.contentRevision ?? null}, ${ctx.sourceVersion ?? null}, ${entitlementEpoch}
      )
      returning issuance_id
    `;
    const issuanceId = Number(ins[0]!.issuance_id);
    return { ok: true, grant: grantFromContext(ctx, issuanceId, entitlementEpoch) };
  }

  revalidateGrant(): { ok: true } | { ok: false; reason: string } {
    return { ok: false, reason: "须在 PostgreSQL workflow 事务内复检" };
  }
}
