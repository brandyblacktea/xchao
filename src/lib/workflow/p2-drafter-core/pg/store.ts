/**
 * A2 PostgreSQL 事务 store（临时 a2_drafter_* fixture；非 A1 governance_workflow）。
 * 锁序：save FOR UPDATE → workflow FOR UPDATE → attempt FOR UPDATE → entitlement/issuance FOR UPDATE（各 atomic）→ CAS UPDATE。
 */
import type postgres from "postgres";

import {
  revalidateForAtomicWriteInTx,
  validateActiveAttemptPortBinding,
  validateAtomicPortBinding,
  validateAtomicReassignPort,
} from "@/lib/workflow/p2-drafter-core/authority-grant";
import { revalidateGrantInTx } from "@/lib/workflow/p2-drafter-core/pg/authority-port";
import type {
  AttemptStatus,
  DrafterAuthorityPort,
  DrafterStorePort,
  DrafterWorkflowSnapshot,
  DrafterWorkflowStatus,
  DrafterWorkflowTransaction,
  GenerationAttempt,
  ScopeKey,
} from "@/lib/workflow/p2-drafter-core/types";

type WfRow = {
  id: string;
  save_id: string;
  user_id: string;
  status: DrafterWorkflowStatus;
  content_revision: number;
  drafter_character_id: string;
  drafter_appointment_id: string | null;
  org_revision: number;
  source_version: number;
  edict_body: string | null;
  route_mode: "drafter";
};

type AttRow = {
  attempt_id: string;
  workflow_id: string;
  base_content_revision: number;
  base_org_revision: number;
  base_source_version: number;
  input_fingerprint: string;
  status: AttemptStatus;
  created_at_ms: string;
};

function mapWorkflow(r: WfRow): DrafterWorkflowSnapshot {
  return {
    workflowId: r.id,
    userId: r.user_id,
    saveId: r.save_id,
    status: r.status,
    contentRevision: r.content_revision,
    drafterCharacterId: r.drafter_character_id,
    drafterAppointmentId: r.drafter_appointment_id,
    orgRevision: r.org_revision,
    sourceVersion: r.source_version,
    edictBody: r.edict_body,
    routeMode: r.route_mode,
  };
}

function mapAttempt(r: AttRow): GenerationAttempt {
  return {
    attemptId: r.attempt_id,
    workflowId: r.workflow_id,
    baseContentRevision: r.base_content_revision,
    baseOrgRevision: r.base_org_revision,
    baseSourceVersion: r.base_source_version,
    inputFingerprint: r.input_fingerprint,
    status: r.status,
    createdAtMs: Number(r.created_at_ms),
  };
}

async function lockScopeAndWorkflow(
  tx: postgres.TransactionSql,
  workflowId: string,
  scope: ScopeKey,
): Promise<WfRow | null> {
  const save = await tx<{ id: string }[]>`
    select id from a2_drafter_save
    where id = ${scope.saveId} and user_id = ${scope.userId}
    for update
  `;
  if (!save.length) return null;
  const wf = await tx<WfRow[]>`
    select id, save_id, user_id, status, content_revision, drafter_character_id,
           drafter_appointment_id, org_revision, source_version, edict_body, route_mode
    from a2_drafter_workflow
    where id = ${workflowId} and save_id = ${scope.saveId} and user_id = ${scope.userId}
    for update
  `;
  return wf[0] ?? null;
}

async function readWorkflowTx(
  tx: postgres.TransactionSql,
  workflowId: string,
  scope: ScopeKey,
): Promise<DrafterWorkflowSnapshot | null> {
  const wf = await tx<WfRow[]>`
    select id, save_id, user_id, status, content_revision, drafter_character_id,
           drafter_appointment_id, org_revision, source_version, edict_body, route_mode
    from a2_drafter_workflow
    where id = ${workflowId} and save_id = ${scope.saveId} and user_id = ${scope.userId}
  `;
  return wf[0] ? mapWorkflow(wf[0]) : null;
}

async function getActiveAttemptTx(tx: postgres.TransactionSql, workflowId: string): Promise<GenerationAttempt | null> {
  const rs = await tx<AttRow[]>`
    select attempt_id, workflow_id, base_content_revision, base_org_revision, base_source_version,
           input_fingerprint, status, created_at_ms
    from a2_drafter_attempt
    where workflow_id = ${workflowId} and status = 'active'
    limit 1
  `;
  return rs[0] ? mapAttempt(rs[0]) : null;
}

async function supersedeActiveAttemptsTx(tx: postgres.TransactionSql, workflowId: string, exceptAttemptId?: string) {
  await tx`
    update a2_drafter_attempt
    set status = 'superseded'
    where workflow_id = ${workflowId}
      and status = 'active'
      and (${exceptAttemptId ?? null}::text is null or attempt_id <> ${exceptAttemptId ?? ""})
  `;
}

async function casUpdateWorkflow(
  tx: postgres.TransactionSql,
  workflowId: string,
  scope: ScopeKey,
  expectedRevision: number,
  patch: Partial<
    Pick<
      DrafterWorkflowSnapshot,
      | "status"
      | "contentRevision"
      | "drafterCharacterId"
      | "drafterAppointmentId"
      | "orgRevision"
      | "sourceVersion"
      | "edictBody"
    >
  >,
): Promise<DrafterWorkflowSnapshot | null> {
  const touchStatus = "status" in patch;
  const touchDrafterChar = "drafterCharacterId" in patch;
  const touchDrafterAppt = "drafterAppointmentId" in patch;
  const touchOrg = "orgRevision" in patch;
  const touchSource = "sourceVersion" in patch;
  const touchEdict = "edictBody" in patch;
  const nextRev = "contentRevision" in patch ? patch.contentRevision! : expectedRevision + 1;
  const rs = await tx<WfRow[]>`
    update a2_drafter_workflow
    set status = case when ${touchStatus} then ${touchStatus ? patch.status! : null} else status end,
        content_revision = ${nextRev},
        drafter_character_id = case when ${touchDrafterChar} then ${touchDrafterChar ? patch.drafterCharacterId! : null} else drafter_character_id end,
        drafter_appointment_id = case when ${touchDrafterAppt} then ${patch.drafterAppointmentId ?? null} else drafter_appointment_id end,
        org_revision = case when ${touchOrg} then ${touchOrg ? patch.orgRevision! : null} else org_revision end,
        source_version = case when ${touchSource} then ${touchSource ? patch.sourceVersion! : null} else source_version end,
        edict_body = case when ${touchEdict} then ${patch.edictBody ?? null} else edict_body end
    where id = ${workflowId}
      and save_id = ${scope.saveId}
      and user_id = ${scope.userId}
      and content_revision = ${expectedRevision}
    returning id, save_id, user_id, status, content_revision, drafter_character_id,
              drafter_appointment_id, org_revision, source_version, edict_body, route_mode
  `;
  return rs[0] ? mapWorkflow(rs[0]) : null;
}

export class PgDrafterStore implements DrafterStorePort {
  constructor(private readonly sql: postgres.Sql) {}

  async getWorkflow(workflowId: string): Promise<DrafterWorkflowSnapshot | null> {
    const rs = await this.sql<WfRow[]>`
      select id, save_id, user_id, status, content_revision, drafter_character_id,
             drafter_appointment_id, org_revision, source_version, edict_body, route_mode
      from a2_drafter_workflow where id = ${workflowId}
    `;
    return rs[0] ? mapWorkflow(rs[0]) : null;
  }

  async getActiveAttempt(workflowId: string): Promise<GenerationAttempt | null> {
    const rs = await this.sql<AttRow[]>`
      select attempt_id, workflow_id, base_content_revision, base_org_revision, base_source_version,
             input_fingerprint, status, created_at_ms
      from a2_drafter_attempt where workflow_id = ${workflowId} and status = 'active' limit 1
    `;
    return rs[0] ? mapAttempt(rs[0]) : null;
  }

  async getAttempt(attemptId: string): Promise<GenerationAttempt | null> {
    const rs = await this.sql<AttRow[]>`
      select attempt_id, workflow_id, base_content_revision, base_org_revision, base_source_version,
             input_fingerprint, status, created_at_ms
      from a2_drafter_attempt where attempt_id = ${attemptId}
    `;
    return rs[0] ? mapAttempt(rs[0]) : null;
  }

  async updateWorkflow(): Promise<{ ok: false; reason: string }> {
    return { ok: false, reason: "PgDrafterStore 写路径须 runInWorkflowTransaction" };
  }

  async insertAttempt(): Promise<{ ok: false; reason: string }> {
    return { ok: false, reason: "PgDrafterStore 写路径须 runInWorkflowTransaction" };
  }

  async supersedeActiveAttempts(): Promise<void> {
    throw new Error("PgDrafterStore 写路径须 runInWorkflowTransaction");
  }

  async markAttempt(): Promise<{ ok: false; reason: string }> {
    return { ok: false, reason: "PgDrafterStore 写路径须 runInWorkflowTransaction" };
  }

  async tryInsertActiveAttempt(): Promise<{ ok: false; reason: string; kind: "INVALID_STATE" }> {
    return { ok: false, reason: "use runInWorkflowTransaction", kind: "INVALID_STATE" };
  }

  async atomicHandwriteEdict(): Promise<{ ok: false; reason: string; kind: "INVALID_STATE" }> {
    return { ok: false, reason: "use runInWorkflowTransaction", kind: "INVALID_STATE" };
  }

  async atomicReassignClearDraft(): Promise<{ ok: false; reason: string; kind: "INVALID_STATE" }> {
    return { ok: false, reason: "use runInWorkflowTransaction", kind: "INVALID_STATE" };
  }

  async atomicCommitModelGeneration(): Promise<{ ok: false; reason: string; kind: "INVALID_STATE" }> {
    return { ok: false, reason: "use runInWorkflowTransaction", kind: "INVALID_STATE" };
  }

  async atomicSubmitForReview(): Promise<{ ok: false; reason: string; kind: "INVALID_STATE" }> {
    return { ok: false, reason: "use runInWorkflowTransaction", kind: "INVALID_STATE" };
  }

  async atomicWithdraw(): Promise<{ ok: false; reason: string; kind: "INVALID_STATE" }> {
    return { ok: false, reason: "use runInWorkflowTransaction", kind: "INVALID_STATE" };
  }

  async runInWorkflowTransaction<T>(
    workflowId: string,
    scope: ScopeKey,
    authority: DrafterAuthorityPort,
    fn: (tx: DrafterWorkflowTransaction) => Promise<T>,
  ): Promise<T> {
    void authority;
    return (await this.sql.begin(async (tx) => {
      const locked = await lockScopeAndWorkflow(tx, workflowId, scope);
      if (!locked) {
        throw new Error("NOT_FOUND");
      }
      await tx`
        select attempt_id from a2_drafter_attempt
        where workflow_id = ${workflowId}
        for update
      `;

      const pgTx: DrafterWorkflowTransaction = {
        readWorkflow: () => readWorkflowTx(tx, workflowId, scope),
        getActiveAttempt: () => getActiveAttemptTx(tx, workflowId),
        tryInsertActiveAttempt: async (guard, attempt, auth) => {
          const live = await readWorkflowTx(tx, workflowId, scope);
          if (!live) return { ok: false, reason: "NOT_FOUND", kind: "NOT_FOUND" };
          const attemptPrep = validateActiveAttemptPortBinding(live, scope, guard, attempt, auth);
          if (!attemptPrep.ok) return attemptPrep;
          const rev = await revalidateForAtomicWriteInTx(auth, scope, live, "draft_edict", (g, c) =>
            revalidateGrantInTx(tx, g, c),
          );
          if (!rev.ok) return rev;
          if (attemptPrep.attempt.workflowId !== workflowId) {
            return { ok: false, reason: "SCOPE_MISMATCH", kind: "SCOPE_MISMATCH" };
          }
          if (live.status !== guard.requiredStatus || live.contentRevision !== guard.expectedContentRevision) {
            return { ok: false, reason: "REVISION_MISMATCH", kind: "REVISION_MISMATCH" };
          }
          if (await getActiveAttemptTx(tx, workflowId)) {
            return { ok: false, reason: "GENERATION_IN_PROGRESS", kind: "GENERATION_IN_PROGRESS" };
          }
          try {
            await tx`
              insert into a2_drafter_attempt (
                attempt_id, workflow_id, base_content_revision, base_org_revision, base_source_version,
                input_fingerprint, status, created_at_ms
              ) values (
                ${attemptPrep.attempt.attemptId}, ${workflowId}, ${attemptPrep.attempt.baseContentRevision},
                ${attemptPrep.attempt.baseOrgRevision}, ${attemptPrep.attempt.baseSourceVersion},
                ${attemptPrep.attempt.inputFingerprint}, 'active', ${attemptPrep.attempt.createdAtMs}
              )
            `;
          } catch {
            return { ok: false, reason: "ATTEMPT_ID_CONFLICT", kind: "ATTEMPT_ID_CONFLICT" };
          }
          return { ok: true, attempt: attemptPrep.attempt };
        },
        atomicHandwriteEdict: async (guard, body, auth) => {
          const live = await readWorkflowTx(tx, workflowId, scope);
          if (!live) return { ok: false, reason: "NOT_FOUND", kind: "NOT_FOUND" };
          const prep = validateAtomicPortBinding(live, scope, auth, {
            expectedContentRevision: guard.expectedContentRevision,
            expectedOrgRevision: auth.bound.orgRevision,
          });
          if (!prep.ok) return prep;
          const rev = await revalidateForAtomicWriteInTx(auth, scope, live, "handwrite", (g, c) =>
            revalidateGrantInTx(tx, g, c),
          );
          if (!rev.ok) return rev;
          if (live.status !== guard.requiredStatus || live.contentRevision !== guard.expectedContentRevision) {
            return { ok: false, reason: "REVISION_MISMATCH", kind: "REVISION_MISMATCH" };
          }
          await supersedeActiveAttemptsTx(tx, workflowId);
          const row = await casUpdateWorkflow(tx, workflowId, scope, guard.expectedContentRevision, {
            edictBody: body,
          });
          if (!row) return { ok: false, reason: "REVISION_MISMATCH", kind: "REVISION_MISMATCH" };
          return { ok: true, row };
        },
        atomicReassignClearDraft: async (guard, next, auth) => {
          const live = await readWorkflowTx(tx, workflowId, scope);
          if (!live) return { ok: false, reason: "NOT_FOUND", kind: "NOT_FOUND" };
          const prep = validateAtomicReassignPort(live, scope, guard, next, auth.operator, auth.newDrafter);
          if (!prep.ok) return prep;
          const opRev = await revalidateForAtomicWriteInTx(auth.operator, scope, live, "reassign", (g, c) =>
            revalidateGrantInTx(tx, g, c),
          );
          if (!opRev.ok) return opRev;
          const ndRev = await revalidateForAtomicWriteInTx(auth.newDrafter, scope, live, "draft_edict", (g, c) =>
            revalidateGrantInTx(tx, g, c),
          );
          if (!ndRev.ok) return ndRev;
          if (live.status !== guard.requiredStatus || live.contentRevision !== guard.expectedContentRevision) {
            return { ok: false, reason: "REVISION_MISMATCH", kind: "REVISION_MISMATCH" };
          }
          await supersedeActiveAttemptsTx(tx, workflowId);
          const row = await casUpdateWorkflow(tx, workflowId, scope, guard.expectedContentRevision, {
            drafterCharacterId: next.drafterCharacterId,
            drafterAppointmentId: next.drafterAppointmentId,
            orgRevision: next.orgRevision,
            edictBody: null,
          });
          if (!row) return { ok: false, reason: "REVISION_MISMATCH", kind: "REVISION_MISMATCH" };
          return { ok: true, row };
        },
        atomicCommitModelGeneration: async (input, auth) => {
          const live = await readWorkflowTx(tx, workflowId, scope);
          if (!live) return { ok: false, reason: "NOT_FOUND", kind: "NOT_FOUND" };
          const prep = validateAtomicPortBinding(live, scope, auth, {
            expectedContentRevision: input.expectedContentRevision,
            expectedOrgRevision: auth.bound.orgRevision,
          });
          if (!prep.ok) return prep;
          const rev = await revalidateForAtomicWriteInTx(auth, scope, live, "draft_edict", (g, c) =>
            revalidateGrantInTx(tx, g, c),
          );
          if (!rev.ok) return rev;
          if (live.status !== "awaiting_drafter") {
            return { ok: false, reason: "INVALID_STATE", kind: "INVALID_STATE" };
          }
          const att = await getActiveAttemptTx(tx, workflowId);
          if (!att || att.attemptId !== input.attemptId) {
            return { ok: false, reason: "ATTEMPT_STALE", kind: "ATTEMPT_STALE" };
          }
          if (att.status !== "active") {
            return { ok: false, reason: "ATTEMPT_STALE", kind: "ATTEMPT_STALE" };
          }
          if (live.contentRevision !== input.expectedContentRevision) {
            return { ok: false, reason: "REVISION_MISMATCH", kind: "REVISION_MISMATCH" };
          }
          if (
            att.baseContentRevision !== live.contentRevision ||
            att.baseOrgRevision !== live.orgRevision ||
            att.baseSourceVersion !== live.sourceVersion
          ) {
            return { ok: false, reason: "ATTEMPT_STALE", kind: "ATTEMPT_STALE" };
          }
          const row = await casUpdateWorkflow(tx, workflowId, scope, input.expectedContentRevision, {
            edictBody: input.body,
          });
          if (!row) return { ok: false, reason: "REVISION_MISMATCH", kind: "REVISION_MISMATCH" };
          await tx`
            update a2_drafter_attempt set status = 'completed'
            where attempt_id = ${input.attemptId} and status = 'active'
          `;
          const completed = await getAttemptTx(tx, input.attemptId);
          if (!completed) return { ok: false, reason: "ATTEMPT_STALE", kind: "ATTEMPT_STALE" };
          return { ok: true, row, attempt: completed };
        },
        atomicSubmitForReview: async (guard, auth) => {
          const live = await readWorkflowTx(tx, workflowId, scope);
          if (!live) return { ok: false, reason: "NOT_FOUND", kind: "NOT_FOUND" };
          const prep = validateAtomicPortBinding(live, scope, auth, guard, { requireSourceVersion: true });
          if (!prep.ok) return prep;
          const rev = await revalidateForAtomicWriteInTx(auth, scope, live, "submit_review", (g, c) =>
            revalidateGrantInTx(tx, g, c),
          );
          if (!rev.ok) return rev;
          if (live.status !== "awaiting_drafter" || live.contentRevision !== guard.expectedContentRevision) {
            return { ok: false, reason: "REVISION_MISMATCH", kind: "REVISION_MISMATCH" };
          }
          if (live.sourceVersion !== guard.expectedSourceVersion || live.orgRevision !== guard.expectedOrgRevision) {
            return { ok: false, reason: "REVISION_MISMATCH", kind: "REVISION_MISMATCH" };
          }
          if (!live.edictBody?.trim()) {
            return { ok: false, reason: "INVALID_STATE", kind: "INVALID_STATE" };
          }
          if (await getActiveAttemptTx(tx, workflowId)) {
            return { ok: false, reason: "GENERATION_IN_PROGRESS", kind: "GENERATION_IN_PROGRESS" };
          }
          const row = await casUpdateWorkflow(tx, workflowId, scope, guard.expectedContentRevision, {
            status: "awaiting_review",
          });
          if (!row) return { ok: false, reason: "REVISION_MISMATCH", kind: "REVISION_MISMATCH" };
          return { ok: true, row };
        },
        atomicWithdraw: async (guard, auth) => {
          const live = await readWorkflowTx(tx, workflowId, scope);
          if (!live) return { ok: false, reason: "NOT_FOUND", kind: "NOT_FOUND" };
          const prep = validateAtomicPortBinding(live, scope, auth, {
            expectedContentRevision: guard.expectedContentRevision,
            expectedOrgRevision: guard.expectedOrgRevision,
          });
          if (!prep.ok) return prep;
          const rev = await revalidateForAtomicWriteInTx(auth, scope, live, "withdraw", (g, c) =>
            revalidateGrantInTx(tx, g, c),
          );
          if (!rev.ok) return rev;
          if (!guard.allowedStatuses.includes(live.status)) {
            return { ok: false, reason: "INVALID_STATE", kind: "INVALID_STATE" };
          }
          if (live.contentRevision !== guard.expectedContentRevision || live.orgRevision !== guard.expectedOrgRevision) {
            return { ok: false, reason: "REVISION_MISMATCH", kind: "REVISION_MISMATCH" };
          }
          await supersedeActiveAttemptsTx(tx, workflowId);
          const row = await casUpdateWorkflow(tx, workflowId, scope, guard.expectedContentRevision, {
            status: "withdrawn",
          });
          if (!row) return { ok: false, reason: "REVISION_MISMATCH", kind: "REVISION_MISMATCH" };
          return { ok: true, row };
        },
        atomicApproveAwaitingSeal: async (guard, auth) => {
          const live = await readWorkflowTx(tx, workflowId, scope);
          if (!live) return { ok: false, reason: "NOT_FOUND", kind: "NOT_FOUND" };
          const prep = validateAtomicPortBinding(live, scope, auth, guard);
          if (!prep.ok) return prep;
          const rev = await revalidateForAtomicWriteInTx(auth, scope, live, "approve_review", (g, c) =>
            revalidateGrantInTx(tx, g, c),
          );
          if (!rev.ok) return rev;
          if (live.status !== "awaiting_review" || live.contentRevision !== guard.expectedContentRevision) {
            return { ok: false, reason: "REVISION_MISMATCH", kind: "REVISION_MISMATCH" };
          }
          const row = await casUpdateWorkflow(tx, workflowId, scope, guard.expectedContentRevision, {
            status: "awaiting_seal",
          });
          if (!row) return { ok: false, reason: "REVISION_MISMATCH", kind: "REVISION_MISMATCH" };
          return { ok: true, row };
        },
      };

      return fn(pgTx);
    })) as T;
  }
}

async function getAttemptTx(tx: postgres.TransactionSql, attemptId: string): Promise<GenerationAttempt | null> {
  const rs = await tx<AttRow[]>`
    select attempt_id, workflow_id, base_content_revision, base_org_revision, base_source_version,
           input_fingerprint, status, created_at_ms
    from a2_drafter_attempt where attempt_id = ${attemptId}
  `;
  return rs[0] ? mapAttempt(rs[0]) : null;
}

export async function holdWorkflowRowLock(
  sql: postgres.Sql,
  workflowId: string,
  holdMs: number,
): Promise<void> {
  await sql.begin(async (tx) => {
    await tx`select id from a2_drafter_workflow where id = ${workflowId} for update`;
    await new Promise((r) => setTimeout(r, holdMs));
  });
}

/** 持 workflow 行锁直到 releaseGate；onLocked 在 FOR UPDATE 生效后同步调用。 */
export async function holdWorkflowRowLockUntil(
  sql: postgres.Sql,
  workflowId: string,
  releaseGate: Promise<void>,
  onLocked?: () => void,
): Promise<void> {
  await sql.begin(async (tx) => {
    await tx`select id from a2_drafter_workflow where id = ${workflowId} for update`;
    onLocked?.();
    await releaseGate;
  });
}
