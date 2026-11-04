import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import type postgres from "postgres";
import postgresLib from "postgres";

import type { DrafterWorkflowSnapshot } from "@/lib/workflow/p2-drafter-core/types";

const fixtureSql = readFileSync(
  path.join(path.dirname(fileURLToPath(import.meta.url)), "a2-fixture.sql"),
  "utf8",
);

export type A2EntitlementKey = {
  saveId: string;
  userId: string;
  characterId: string;
  node: string;
};

/** R15 / R16 各用独立 schema，避免 vitest 文件并行 reset 同一表互相污染。 */
export async function ensureA2DrafterPgSchema(sql: postgres.Sql, schema: string): Promise<void> {
  if (!/^[a-z][a-z0-9_]*$/i.test(schema)) {
    throw new Error(`invalid a2 pg schema: ${schema}`);
  }
  await sql.unsafe(`create schema if not exists ${schema}`);
  await sql.unsafe(`set search_path to ${schema}`);
}

/** 每个连接池成员均带 search_path，避免并行 revoke/check 落到 public。 */
export function createA2DrafterPgSql(databaseUrl: string, schema: string, max = 5): postgres.Sql {
  if (!/^[a-z][a-z0-9_]*$/i.test(schema)) {
    throw new Error(`invalid a2 pg schema: ${schema}`);
  }
  const parsed = new URL(databaseUrl);
  parsed.searchParams.set("options", `-c search_path=${schema}`);
  return postgresLib(parsed.toString(), { max, prepare: false });
}

export async function resetA2DrafterFixture(sql: postgres.Sql, schema?: string): Promise<void> {
  if (schema) {
    if (!/^[a-z][a-z0-9_]*$/i.test(schema)) {
      throw new Error(`invalid a2 pg schema: ${schema}`);
    }
    await sql.unsafe(`drop schema if exists ${schema} cascade`);
    await sql.unsafe(`create schema ${schema}`);
    await sql.unsafe(`set search_path to ${schema}`);
  } else {
    await sql.unsafe(`
      drop table if exists a2_drafter_attempt cascade;
      drop table if exists a2_drafter_authority_issuance cascade;
      drop table if exists a2_drafter_entitlement cascade;
      drop table if exists a2_drafter_entitlement_epoch cascade;
      drop table if exists a2_drafter_workflow cascade;
      drop table if exists a2_drafter_save cascade;
    `);
  }
  await sql.unsafe(fixtureSql);
}

export async function seedA2DrafterSave(
  sql: postgres.Sql,
  saveId: string,
  userId: string,
): Promise<void> {
  await sql`
    insert into a2_drafter_save (id, user_id)
    values (${saveId}, ${userId})
    on conflict (id) do nothing
  `;
}

export async function seedA2DrafterWorkflow(
  sql: postgres.Sql,
  row: DrafterWorkflowSnapshot,
): Promise<void> {
  await seedA2DrafterSave(sql, row.saveId, row.userId);
  await sql`
    insert into a2_drafter_workflow (
      id, save_id, user_id, status, content_revision,
      drafter_character_id, drafter_appointment_id, org_revision, source_version, edict_body, route_mode
    ) values (
      ${row.workflowId}, ${row.saveId}, ${row.userId}, ${row.status}, ${row.contentRevision},
      ${row.drafterCharacterId}, ${row.drafterAppointmentId}, ${row.orgRevision}, ${row.sourceVersion},
      ${row.edictBody}, ${row.routeMode}
    )
    on conflict (id) do update set
      status = excluded.status,
      content_revision = excluded.content_revision,
      drafter_character_id = excluded.drafter_character_id,
      drafter_appointment_id = excluded.drafter_appointment_id,
      org_revision = excluded.org_revision,
      source_version = excluded.source_version,
      edict_body = excluded.edict_body
  `;
}

export async function grantEntitlement(
  sql: postgres.Sql,
  opts: { saveId: string; userId: string; characterId: string; node: string },
): Promise<void> {
  await sql`
    insert into a2_drafter_entitlement_epoch (save_id, user_id, character_id, node, epoch)
    values (${opts.saveId}, ${opts.userId}, ${opts.characterId}, ${opts.node}, 1)
    on conflict (save_id, user_id, character_id, node) do nothing
  `;
  await sql`
    insert into a2_drafter_entitlement (save_id, user_id, character_id, node)
    values (${opts.saveId}, ${opts.userId}, ${opts.characterId}, ${opts.node})
    on conflict do nothing
  `;
}

/** 与写路径 / check 一致：entitlement 已 FOR UPDATE 后 bump epoch（同事务）。 */
async function bumpEntitlementEpochInTx(
  tx: postgres.TransactionSql,
  opts: A2EntitlementKey,
): Promise<number> {
  await tx<{ epoch: string }[]>`
    select epoch from a2_drafter_entitlement_epoch
    where save_id = ${opts.saveId}
      and user_id = ${opts.userId}
      and character_id = ${opts.characterId}
      and node = ${opts.node}
    for update
  `;
  const rs = await tx<{ epoch: string }[]>`
    insert into a2_drafter_entitlement_epoch (save_id, user_id, character_id, node, epoch)
    values (${opts.saveId}, ${opts.userId}, ${opts.characterId}, ${opts.node}, 1)
    on conflict (save_id, user_id, character_id, node)
    do update set epoch = a2_drafter_entitlement_epoch.epoch + 1
    returning epoch
  `;
  return Number(rs[0]!.epoch);
}

/** 撤 entitlement 并单调递增 epoch（旧 issuance 绑定旧 epoch，重授后不得复活）。 */
export async function bumpEntitlementEpoch(
  sql: postgres.Sql,
  opts: A2EntitlementKey,
): Promise<number> {
  return sql.begin(async (tx) => {
    const ent = await tx<{ n: number }[]>`
      select 1 as n from a2_drafter_entitlement
      where save_id = ${opts.saveId}
        and user_id = ${opts.userId}
        and character_id = ${opts.characterId}
        and node = ${opts.node}
      for update
    `;
    if (!ent.length) {
      throw new Error("entitlement missing for epoch bump");
    }
    return bumpEntitlementEpochInTx(tx, opts);
  });
}

export async function readEntitlementEpoch(sql: postgres.Sql, opts: A2EntitlementKey): Promise<number> {
  const rs = await sql<{ epoch: string }[]>`
    select epoch from a2_drafter_entitlement_epoch
    where save_id = ${opts.saveId}
      and user_id = ${opts.userId}
      and character_id = ${opts.characterId}
      and node = ${opts.node}
    limit 1
  `;
  return rs[0] ? Number(rs[0].epoch) : 1;
}

export async function revokeIssuance(sql: postgres.Sql, issuanceId: number): Promise<void> {
  await sql`
    update a2_drafter_authority_issuance
    set revoked_at = now()
    where issuance_id = ${issuanceId} and revoked_at is null
  `;
}

export async function revokeEntitlement(
  sql: postgres.Sql,
  opts: { saveId: string; userId: string; characterId: string; node: string },
): Promise<void> {
  await sql.begin(async (tx) => {
    const ent = await tx<{ n: number }[]>`
      select 1 as n from a2_drafter_entitlement
      where save_id = ${opts.saveId}
        and user_id = ${opts.userId}
        and character_id = ${opts.characterId}
        and node = ${opts.node}
      for update
    `;
    if (!ent.length) return;
    await bumpEntitlementEpochInTx(tx, opts);
    await tx`
      delete from a2_drafter_entitlement
      where save_id = ${opts.saveId}
        and user_id = ${opts.userId}
        and character_id = ${opts.characterId}
        and node = ${opts.node}
    `;
  });
}

/**
 * PG 屏障：撤权事务内已 bump epoch、尚未 DELETE entitlement 时持锁，直到 releaseGate 结束。
 * 用于证明 check 无法在「epoch 已变但 entitlement 仍在」窗口签发。
 */
export async function holdRevokeEntitlementAfterEpochBump(
  sql: postgres.Sql,
  opts: A2EntitlementKey,
  releaseGate: Promise<void>,
  onEpochBumped?: () => void,
): Promise<void> {
  await sql.begin(async (tx) => {
    const ent = await tx<{ n: number }[]>`
      select 1 as n from a2_drafter_entitlement
      where save_id = ${opts.saveId}
        and user_id = ${opts.userId}
        and character_id = ${opts.characterId}
        and node = ${opts.node}
      for update
    `;
    if (!ent.length) throw new Error("entitlement missing");
    await bumpEntitlementEpochInTx(tx, opts);
    onEpochBumped?.();
    await releaseGate;
    await tx`
      delete from a2_drafter_entitlement
      where save_id = ${opts.saveId}
        and user_id = ${opts.userId}
        and character_id = ${opts.characterId}
        and node = ${opts.node}
    `;
  });
}

/** 撤权事务在 bump 后 abort：epoch 与 entitlement 均不得变更。 */
export async function abortRevokeEntitlementAfterEpochBump(
  sql: postgres.Sql,
  opts: A2EntitlementKey,
): Promise<void> {
  await expectAbort(async () => {
    await sql.begin(async (tx) => {
      const ent = await tx<{ n: number }[]>`
        select 1 as n from a2_drafter_entitlement
        where save_id = ${opts.saveId}
          and user_id = ${opts.userId}
          and character_id = ${opts.characterId}
          and node = ${opts.node}
        for update
      `;
      if (!ent.length) throw new Error("entitlement missing");
      await bumpEntitlementEpochInTx(tx, opts);
      throw new Error("a2-revoke-abort");
    });
  }, "a2-revoke-abort");
}

export async function bumpWorkflowRevisionCasFail(
  sql: postgres.Sql,
  workflowId: string,
  expectedRevision: number,
  patch: { orgRevision?: number; contentRevision?: number; sourceVersion?: number },
): Promise<boolean> {
  const rows = await sql<{ id: string }[]>`
    update a2_drafter_workflow
    set org_revision = coalesce(${patch.orgRevision ?? null}, org_revision),
        content_revision = coalesce(${patch.contentRevision ?? null}, content_revision),
        source_version = coalesce(${patch.sourceVersion ?? null}, source_version)
    where id = ${workflowId}
      and content_revision = ${expectedRevision}
    returning id
  `;
  return rows.length > 0;
}

/**
 * 双连接屏障：复刻 PgDrafterStore 锁序至 entitlement `FOR UPDATE` 后持锁（仅 PG 隔离测试）。
 */
export async function holdA2DrafterWriteLockAtEntitlement(
  sql: postgres.Sql,
  workflowId: string,
  scope: { userId: string; saveId: string },
  ent: A2EntitlementKey,
  holdMs: number,
  onEntitlementLocked?: () => void,
): Promise<void> {
  await sql.begin(async (tx) => {
    const save = await tx<{ id: string }[]>`
      select id from a2_drafter_save
      where id = ${scope.saveId} and user_id = ${scope.userId}
      for update
    `;
    if (!save.length) throw new Error("save missing");
    const wf = await tx<{ id: string }[]>`
      select id from a2_drafter_workflow
      where id = ${workflowId} and save_id = ${scope.saveId} and user_id = ${scope.userId}
      for update
    `;
    if (!wf.length) throw new Error("workflow missing");
    await tx`
      select attempt_id from a2_drafter_attempt
      where workflow_id = ${workflowId}
      for update
    `;
    await tx`
      select 1 as n from a2_drafter_entitlement
      where save_id = ${ent.saveId}
        and user_id = ${ent.userId}
        and character_id = ${ent.characterId}
        and node = ${ent.node}
      for update
    `;
    onEntitlementLocked?.();
    await new Promise((r) => setTimeout(r, holdMs));
  });
}

/** 持 entitlement 锁后 ROLLBACK（验证阻塞方在 abort 后可继续）。 */
export async function holdA2DrafterWriteLockAtEntitlementThenAbort(
  sql: postgres.Sql,
  workflowId: string,
  scope: { userId: string; saveId: string },
  ent: A2EntitlementKey,
  holdMs: number,
  onEntitlementLocked?: () => void,
): Promise<void> {
  await expectAbort(async () => {
    await sql.begin(async (tx) => {
      await tx`
        select id from a2_drafter_save
        where id = ${scope.saveId} and user_id = ${scope.userId}
        for update
      `;
      await tx`
        select id from a2_drafter_workflow
        where id = ${workflowId} and save_id = ${scope.saveId} and user_id = ${scope.userId}
        for update
      `;
      await tx`
        select attempt_id from a2_drafter_attempt where workflow_id = ${workflowId} for update
      `;
      await tx`
        select 1 as n from a2_drafter_entitlement
        where save_id = ${ent.saveId}
          and user_id = ${ent.userId}
          and character_id = ${ent.characterId}
          and node = ${ent.node}
        for update
      `;
      onEntitlementLocked?.();
      await new Promise((r) => setTimeout(r, holdMs));
      throw new Error("a2-barrier-abort");
    });
  });
}

async function expectAbort(fn: () => Promise<void>, expectedMessage = "a2-barrier-abort"): Promise<void> {
  let threw = false;
  try {
    await fn();
  } catch (e) {
    threw = true;
    if (!(e instanceof Error) || e.message !== expectedMessage) throw e;
  }
  if (!threw) throw new Error(`expected ${expectedMessage}`);
}

/** 在独立连接上 DELETE entitlement；可选 lock_timeout（毫秒）。 */
export async function revokeEntitlementOnConnection(
  sql: postgres.Sql,
  opts: A2EntitlementKey,
  conn?: { lockTimeoutMs?: number },
): Promise<{ ok: true } | { ok: false; pgCode?: string; message: string }> {
  if (conn?.lockTimeoutMs != null) {
    await sql.unsafe(`set lock_timeout = '${conn.lockTimeoutMs}ms'`);
  }
  try {
    await revokeEntitlement(sql, opts);
    return { ok: true };
  } catch (e) {
    const err = e as { code?: string; message?: string };
    return { ok: false, pgCode: err.code, message: err.message ?? String(e) };
  } finally {
    if (conn?.lockTimeoutMs != null) {
      await sql.unsafe(`set lock_timeout = '0'`);
    }
  }
}

export async function entitlementRowExists(sql: postgres.Sql, opts: A2EntitlementKey): Promise<boolean> {
  const rs = await sql<{ n: number }[]>`
    select 1 as n from a2_drafter_entitlement
    where save_id = ${opts.saveId}
      and user_id = ${opts.userId}
      and character_id = ${opts.characterId}
      and node = ${opts.node}
    limit 1
  `;
  return rs.length > 0;
}
