import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import type postgres from "postgres";

import type { DrafterWorkflowSnapshot } from "@/lib/workflow/p2-drafter-core/types";

const fixtureSql = readFileSync(
  path.join(path.dirname(fileURLToPath(import.meta.url)), "a2-fixture.sql"),
  "utf8",
);

export async function resetA2DrafterFixture(sql: postgres.Sql): Promise<void> {
  await sql.unsafe(`
    drop table if exists a2_drafter_attempt cascade;
    drop table if exists a2_drafter_authority_issuance cascade;
    drop table if exists a2_drafter_entitlement cascade;
    drop table if exists a2_drafter_workflow cascade;
    drop table if exists a2_drafter_save cascade;
  `);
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
    insert into a2_drafter_entitlement (save_id, user_id, character_id, node)
    values (${opts.saveId}, ${opts.userId}, ${opts.characterId}, ${opts.node})
    on conflict do nothing
  `;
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
  await sql`
    delete from a2_drafter_entitlement
    where save_id = ${opts.saveId}
      and user_id = ${opts.userId}
      and character_id = ${opts.characterId}
      and node = ${opts.node}
  `;
}

export async function bumpWorkflowRevisionCasFail(
  sql: postgres.Sql,
  workflowId: string,
  expectedRevision: number,
  patch: { orgRevision?: number; contentRevision?: number },
): Promise<boolean> {
  const rows = await sql<{ id: string }[]>`
    update a2_drafter_workflow
    set org_revision = coalesce(${patch.orgRevision ?? null}, org_revision),
        content_revision = coalesce(${patch.contentRevision ?? null}, content_revision)
    where id = ${workflowId}
      and content_revision = ${expectedRevision}
    returning id
  `;
  return rows.length > 0;
}
