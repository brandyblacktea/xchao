/**
 * A2 PostgreSQL 隔离验证（临时 a2_drafter_* fixture；非 A1 schema / 非 PGlite）。
 *
 * DATABASE_URL=postgres://…/xchao_p2_drafter T07_P2_A2_DRAFTER_PG=1
 * npx vitest run tests/p2-drafter-core.test.ts tests/p2-drafter-core-pg.test.ts
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import postgres from "postgres";

import {
  applyHandwrittenEdict,
  applyModelGenerationResult,
  approveEdictAwaitingSeal,
  bindAtomicAuthority,
  grantFromContext,
  isP2DrafterExecutionEligible,
  operationBoundFromRow,
  reassignDrafter,
  startModelGeneration,
  submitEdictForReview,
  withdrawDrafterWorkflow,
  type DrafterWorkflowSnapshot,
} from "@/lib/workflow/p2-drafter-core";
import { isA2DrafterPgTestEnv } from "@/lib/workflow/p2-drafter-core/pg/env";
import { PgDrafterAuthorityPort } from "@/lib/workflow/p2-drafter-core/pg/authority-port";
import {
  bumpWorkflowRevisionCasFail,
  grantEntitlement,
  resetA2DrafterFixture,
  revokeIssuance,
  seedA2DrafterWorkflow,
} from "@/lib/workflow/p2-drafter-core/pg/fixture";
import { holdWorkflowRowLock, PgDrafterStore } from "@/lib/workflow/p2-drafter-core/pg/store";

const pgReady = isA2DrafterPgTestEnv();

function baseRow(over: Partial<DrafterWorkflowSnapshot> = {}): DrafterWorkflowSnapshot {
  return {
    workflowId: "f6000000-0000-4000-8000-000000000001",
    userId: "a6000000-0000-4000-8000-000000000001",
    saveId: "b6000000-0000-4000-8000-000000000001",
    status: "awaiting_drafter",
    contentRevision: 3,
    drafterCharacterId: "c1",
    drafterAppointmentId: "ap1",
    orgRevision: 10,
    sourceVersion: 1,
    edictBody: "稿",
    routeMode: "drafter",
    ...over,
  };
}

async function seedEntitlements(sql: postgres.Sql, row: DrafterWorkflowSnapshot) {
  const nodes = [
    "draft_edict",
    "handwrite",
    "reassign",
    "withdraw",
    "submit_review",
    "approve_review",
  ] as const;
  for (const node of nodes) {
    await grantEntitlement(sql, {
      saveId: row.saveId,
      userId: row.userId,
      characterId: row.drafterCharacterId,
      node,
    });
  }
  await grantEntitlement(sql, {
    saveId: row.saveId,
    userId: row.userId,
    characterId: "c2",
    node: "draft_edict",
  });
}

describe.skipIf(!pgReady)("p2-drafter-core R15 PostgreSQL 事务/授权", () => {
  let sql: postgres.Sql;
  let store: PgDrafterStore;
  let authority: PgDrafterAuthorityPort;
  const scope = { userId: baseRow().userId, saveId: baseRow().saveId };

  beforeAll(async () => {
    sql = postgres(process.env.DATABASE_URL!, { max: 5, prepare: false });
    await resetA2DrafterFixture(sql);
    store = new PgDrafterStore(sql);
    authority = new PgDrafterAuthorityPort(sql);
    const row = baseRow();
    await seedA2DrafterWorkflow(sql, row);
    await seedEntitlements(sql, row);
  });

  afterAll(async () => {
    await sql.end({ timeout: 2 });
  });

  it("R15-PG-01 送审成功路径", async () => {
    await seedA2DrafterWorkflow(sql, baseRow());
    const deps = { store, authority, newAttemptId: () => "att-pg-01" };
    expect((await submitEdictForReview(deps, scope, baseRow().workflowId)).ok).toBe(true);
  });

  it("R15-PG-02 送审事务中撤权拒绝", async () => {
    await seedA2DrafterWorkflow(sql, baseRow({ edictBody: "送审稿" }));
    const row = baseRow();
    const bound = operationBoundFromRow(row);
    const grantR = await authority.check({
      userId: row.userId,
      saveId: row.saveId,
      workflowId: row.workflowId,
      drafterCharacterId: row.drafterCharacterId,
      drafterAppointmentId: row.drafterAppointmentId,
      orgRevision: row.orgRevision,
      node: "submit_review",
      contentRevision: bound.contentRevision,
      sourceVersion: bound.sourceVersion,
    });
    expect(grantR.ok).toBe(true);
    if (!grantR.ok) return;
    const r = await store.runInWorkflowTransaction(row.workflowId, scope, authority, async (tx) => {
      await revokeIssuance(sql, grantR.grant.issuanceId);
      return tx.atomicSubmitForReview(
        {
          expectedContentRevision: bound.contentRevision,
          expectedSourceVersion: bound.sourceVersion!,
          expectedOrgRevision: bound.orgRevision,
        },
        bindAtomicAuthority(grantR.grant, bound),
      );
    });
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.kind).toBe("AUTHORITY_DENIED");
    expect((await store.getWorkflow(row.workflowId))?.status).toBe("awaiting_drafter");
  });

  it("R15-PG-03 撤回与 revision 冲突", async () => {
    await seedA2DrafterWorkflow(sql, baseRow());
    const deps = { store, authority };
    const wf = baseRow().workflowId;
    await bumpWorkflowRevisionCasFail(sql, wf, 3, { contentRevision: 4 });
    const w = await withdrawDrafterWorkflow(deps, scope, wf);
    expect(w.ok).toBe(false);
    if (!w.ok) expect(w.errorCode).toBe("REVISION_MISMATCH");
  });

  it("R15-PG-04 生成迟到结果在撤回后拒绝", async () => {
    const wf = "f6000000-0000-4000-8000-000000000004";
    await seedA2DrafterWorkflow(sql, baseRow({ workflowId: wf }));
    const deps = { store, authority, newAttemptId: () => "att-late" };
    expect((await startModelGeneration(deps, scope, wf, "fp")).ok).toBe(true);
    expect((await withdrawDrafterWorkflow(deps, scope, wf)).ok).toBe(true);
    const late = await applyModelGenerationResult(deps, scope, {
      workflowId: wf,
      attemptId: "att-late",
      expectedContentRevision: 3,
      body: "迟到",
    });
    expect(late.ok).toBe(false);
  });

  it("R15-PG-05 改派后新人 entitlement 缺失拒绝", async () => {
    const wf = "f6000000-0000-4000-8000-000000000005";
    await seedA2DrafterWorkflow(sql, baseRow({ workflowId: wf }));
    const deps = {
      store,
      authority: new PgDrafterAuthorityPort(sql),
    };
    const r = await reassignDrafter(deps, scope, wf, {
      drafterCharacterId: "c-blocked",
      drafterAppointmentId: "ap9",
      orgRevision: 11,
    });
    expect(r.ok).toBe(false);
  });

  it("R15-PG-06 scope 切换拒绝", async () => {
    await seedA2DrafterWorkflow(sql, baseRow());
    const deps = { store, authority };
    const r = await submitEdictForReview(deps, { userId: "other", saveId: scope.saveId }, baseRow().workflowId);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.errorCode).toBe("SCOPE_MISMATCH");
  });

  it("R15-PG-07 attempt 跨 workflow 拒绝", async () => {
    const wf2 = "f6000000-0000-4000-8000-000000000007";
    await seedA2DrafterWorkflow(sql, baseRow());
    await seedA2DrafterWorkflow(sql, baseRow({ workflowId: wf2 }));
    const row = baseRow();
    const bound = operationBoundFromRow(row);
    const grant = grantFromContext(
      {
        userId: row.userId,
        saveId: row.saveId,
        workflowId: row.workflowId,
        drafterCharacterId: row.drafterCharacterId,
        drafterAppointmentId: row.drafterAppointmentId,
        orgRevision: row.orgRevision,
        node: "draft_edict",
        contentRevision: row.contentRevision,
      },
      1,
    );
    await store.runInWorkflowTransaction(row.workflowId, scope, authority, async (tx) => {
      const r = await tx.tryInsertActiveAttempt(
        { expectedContentRevision: 3, requiredStatus: "awaiting_drafter" },
        {
          attemptId: "att-cross",
          workflowId: wf2,
          baseContentRevision: 3,
          baseOrgRevision: 10,
          baseSourceVersion: 1,
          inputFingerprint: "fp",
          status: "active",
          createdAtMs: 1,
        },
        bindAtomicAuthority(grant, bound),
      );
      expect(r.ok).toBe(false);
    });
    expect(await store.getActiveAttempt(wf2)).toBeNull();
  });

  it("R15-PG-08 attempt 幂等冲突", async () => {
    const wf = "f6000000-0000-4000-8000-000000000008";
    await seedA2DrafterWorkflow(sql, baseRow({ workflowId: wf }));
    const deps = { store, authority, newAttemptId: () => "att-dup" };
    expect((await startModelGeneration(deps, scope, wf, "a")).ok).toBe(true);
    expect((await startModelGeneration(deps, scope, wf, "b")).ok).toBe(false);
  });

  it("R15-PG-09 事务抛错回滚 attempt", async () => {
    const wf = "f6000000-0000-4000-8000-000000000009";
    await seedA2DrafterWorkflow(sql, baseRow({ workflowId: wf }));
    const row = baseRow({ workflowId: wf });
    const bound = operationBoundFromRow(row);
    const grant = grantFromContext(
      {
        userId: row.userId,
        saveId: row.saveId,
        workflowId: wf,
        drafterCharacterId: row.drafterCharacterId,
        drafterAppointmentId: row.drafterAppointmentId,
        orgRevision: row.orgRevision,
        node: "draft_edict",
        contentRevision: row.contentRevision,
      },
      99,
    );
    await expect(
      store.runInWorkflowTransaction(wf, scope, authority, async (tx) => {
        const ins = await tx.tryInsertActiveAttempt(
          { expectedContentRevision: 3, requiredStatus: "awaiting_drafter" },
          {
            attemptId: "att-roll",
            workflowId: wf,
            baseContentRevision: 3,
            baseOrgRevision: 10,
            baseSourceVersion: 1,
            inputFingerprint: "fp",
            status: "active",
            createdAtMs: 1,
          },
          bindAtomicAuthority(grant, bound),
        );
        expect(ins.ok).toBe(true);
        throw new Error("abort-pg-tx");
      }),
    ).rejects.toThrow("abort-pg-tx");
    expect(await store.getAttempt("att-roll")).toBeNull();
  });

  it("R15-PG-10 awaiting_seal 不可执行", async () => {
    const wf = "f6000000-0000-4000-8000-000000000010";
    await seedA2DrafterWorkflow(sql, baseRow({ workflowId: wf, status: "awaiting_seal", contentRevision: 6 }));
    const row = await store.getWorkflow(wf);
    expect(row && isP2DrafterExecutionEligible(row)).toBe(false);
  });

  it("R15-PG-11 多连接：持锁期间 bump revision 送审失败", async () => {
    const wf = "f6000000-0000-4000-8000-000000000011";
    await seedA2DrafterWorkflow(sql, baseRow({ workflowId: wf, edictBody: "锁" }));
    const sql2 = postgres(process.env.DATABASE_URL!, { max: 1, prepare: false });
    const hold = holdWorkflowRowLock(sql2, wf, 300);
    await new Promise((r) => setTimeout(r, 40));
    await bumpWorkflowRevisionCasFail(sql, wf, 3, { contentRevision: 4 });
    await hold;
    const r = await submitEdictForReview({ store, authority }, scope, wf);
    expect(r.ok).toBe(false);
    await sql2.end({ timeout: 1 });
  });

  it("R15-PG-12 批准待用印完整链", async () => {
    const wf = "f6000000-0000-4000-8000-000000000012";
    await seedA2DrafterWorkflow(sql, baseRow({ workflowId: wf }));
    const deps = { store, authority, newAttemptId: () => "att-chain" };
    expect((await applyHandwrittenEdict(deps, scope, wf, "定稿")).ok).toBe(true);
    expect((await submitEdictForReview(deps, scope, wf)).ok).toBe(true);
    const ap = await approveEdictAwaitingSeal(deps, scope, wf);
    expect(ap.ok).toBe(true);
    if (ap.ok) expect(ap.value.status).toBe("awaiting_seal");
  });
});
