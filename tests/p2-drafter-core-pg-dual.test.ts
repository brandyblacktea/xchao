/**
 * A2 R16：真实 PostgreSQL 16 双连接屏障（a2_drafter_* fixture；非 A1 / 非 PGlite）。
 *
 * DATABASE_URL=postgres://127.0.0.1:5433/xchao_p2_drafter T07_P2_A2_DRAFTER_PG=1
 * npx vitest run tests/p2-drafter-core.test.ts tests/p2-drafter-core-pg.test.ts tests/p2-drafter-core-pg-dual.test.ts
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import postgres from "postgres";

import {
  applyModelGenerationResult,
  bindAtomicAuthority,
  operationBoundFromRow,
  reassignDrafter,
  startModelGeneration,
  submitEdictForReview,
  type DrafterWorkflowSnapshot,
} from "@/lib/workflow/p2-drafter-core";
import { isA2DrafterPgTestEnv, A2_DRAFTER_PG_SCHEMA_R16 } from "@/lib/workflow/p2-drafter-core/pg/env";
import { PgDrafterAuthorityPort } from "@/lib/workflow/p2-drafter-core/pg/authority-port";
import {
  abortRevokeEntitlementAfterEpochBump,
  bumpWorkflowRevisionCasFail,
  createA2DrafterPgSql,
  entitlementRowExists,
  grantEntitlement,
  holdA2DrafterWriteLockAtEntitlement,
  holdA2DrafterWriteLockAtEntitlementThenAbort,
  holdRevokeEntitlementAfterEpochBump,
  readEntitlementEpoch,
  resetA2DrafterFixture,
  revokeEntitlementOnConnection,
  revokeIssuance,
  seedA2DrafterWorkflow,
} from "@/lib/workflow/p2-drafter-core/pg/fixture";
import { PgDrafterStore } from "@/lib/workflow/p2-drafter-core/pg/store";

const pgReady = isA2DrafterPgTestEnv();

async function pgSideConn(max = 1): Promise<postgres.Sql> {
  return createA2DrafterPgSql(process.env.DATABASE_URL!, A2_DRAFTER_PG_SCHEMA_R16, max);
}

function baseRow(over: Partial<DrafterWorkflowSnapshot> = {}): DrafterWorkflowSnapshot {
  return {
    workflowId: "f6000000-0000-4000-8000-000000000101",
    userId: "a6000000-0000-4000-8000-000000000001",
    saveId: "b6000000-0000-4000-8000-000000000001",
    status: "awaiting_drafter",
    contentRevision: 3,
    drafterCharacterId: "c1",
    drafterAppointmentId: "ap1",
    orgRevision: 10,
    sourceVersion: 1,
    edictBody: "屏障稿",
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

describe.skipIf(!pgReady)("p2-drafter-core R16 双连接 PG 屏障", () => {
  let sql: postgres.Sql;
  let store: PgDrafterStore;
  let authority: PgDrafterAuthorityPort;
  const scope = { userId: baseRow().userId, saveId: baseRow().saveId };

  beforeAll(async () => {
    sql = createA2DrafterPgSql(process.env.DATABASE_URL!, A2_DRAFTER_PG_SCHEMA_R16, 6);
    await resetA2DrafterFixture(sql, A2_DRAFTER_PG_SCHEMA_R16);
    store = new PgDrafterStore(sql);
    authority = new PgDrafterAuthorityPort(sql);
    const row = baseRow();
    await seedA2DrafterWorkflow(sql, row);
    await seedEntitlements(sql, row);
  });

  afterAll(async () => {
    await sql.end({ timeout: 2 });
  });

  it("R16-DUAL-01 写路径持 entitlement 锁时 revoke 阻塞至提交", async () => {
    const wf = "f6000000-0000-4000-8000-000000000102";
    const row = baseRow({ workflowId: wf });
    await seedA2DrafterWorkflow(sql, row);
    const ent = {
      saveId: row.saveId,
      userId: row.userId,
      characterId: row.drafterCharacterId,
      node: "submit_review",
    };
    const sqlB = await pgSideConn();
    const holdMs = 250;
    let bMayStart!: () => void;
    const bGate = new Promise<void>((r) => {
      bMayStart = r;
    });

    const hold = holdA2DrafterWriteLockAtEntitlement(sql, wf, scope, ent, holdMs, () => bMayStart());
    await bGate;
    const revokeStarted = Date.now();
    const revokeP = revokeEntitlementOnConnection(sqlB, ent);
    await hold;
    const revokeR = await revokeP;
    const revokeElapsed = Date.now() - revokeStarted;
    await sqlB.end({ timeout: 1 });

    expect(revokeR.ok).toBe(true);
    expect(revokeElapsed).toBeGreaterThanOrEqual(holdMs - 80);
    expect(await entitlementRowExists(sql, ent)).toBe(false);
    await grantEntitlement(sql, ent);
  });

  it("R16-DUAL-02 先撤 issuance 后旧 grant 送审拒绝且零写", async () => {
    const wf = "f6000000-0000-4000-8000-000000000103";
    const row = baseRow({ workflowId: wf });
    await seedA2DrafterWorkflow(sql, row);
    const bound = operationBoundFromRow(row);
    const grantR = await authority.check({
      userId: row.userId,
      saveId: row.saveId,
      workflowId: wf,
      drafterCharacterId: row.drafterCharacterId,
      drafterAppointmentId: row.drafterAppointmentId,
      orgRevision: row.orgRevision,
      node: "submit_review",
      contentRevision: bound.contentRevision,
      sourceVersion: bound.sourceVersion,
    });
    expect(grantR.ok).toBe(true);
    if (!grantR.ok) return;

    const sqlB = await pgSideConn();
    await revokeIssuance(sqlB, grantR.grant.issuanceId);
    await sqlB.end({ timeout: 1 });

    const r = await store.runInWorkflowTransaction(wf, scope, authority, async (tx) =>
      tx.atomicSubmitForReview(
        {
          expectedContentRevision: bound.contentRevision,
          expectedSourceVersion: bound.sourceVersion!,
          expectedOrgRevision: bound.orgRevision,
        },
        bindAtomicAuthority(grantR.grant, bound),
      ),
    );
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.kind).toBe("AUTHORITY_DENIED");
    expect((await store.getWorkflow(wf))?.status).toBe("awaiting_drafter");
  });

  it("R16-DUAL-03 另一连接先删 entitlement，旧 grant 手写拒绝", async () => {
    const wf = "f6000000-0000-4000-8000-000000000104";
    const row = baseRow({ workflowId: wf });
    await seedA2DrafterWorkflow(sql, row);
    const bound = operationBoundFromRow(row);
    const grantR = await authority.check({
      userId: row.userId,
      saveId: row.saveId,
      workflowId: wf,
      drafterCharacterId: row.drafterCharacterId,
      drafterAppointmentId: row.drafterAppointmentId,
      orgRevision: row.orgRevision,
      node: "handwrite",
      contentRevision: bound.contentRevision,
    });
    expect(grantR.ok).toBe(true);
    if (!grantR.ok) return;

    const ent = {
      saveId: row.saveId,
      userId: row.userId,
      characterId: row.drafterCharacterId,
      node: "handwrite",
    };
    const sqlB = await pgSideConn();
    await revokeEntitlementOnConnection(sqlB, ent);
    await sqlB.end({ timeout: 1 });

    const writeR = await store.runInWorkflowTransaction(wf, scope, authority, async (tx) =>
      tx.atomicHandwriteEdict(
        { expectedContentRevision: bound.contentRevision, requiredStatus: "awaiting_drafter" },
        "缺权",
        bindAtomicAuthority(grantR.grant, bound),
      ),
    );
    expect(writeR.ok).toBe(false);
    if (!writeR.ok) expect(writeR.kind).toBe("AUTHORITY_DENIED");
    await grantEntitlement(sql, ent);
  });

  it("R16-DUAL-04 撤权后重授 entitlement，旧 issuance 仍拒绝", async () => {
    const wf = "f6000000-0000-4000-8000-000000000105";
    const row = baseRow({ workflowId: wf });
    await seedA2DrafterWorkflow(sql, row);
    const bound = operationBoundFromRow(row);
    const grantR = await authority.check({
      userId: row.userId,
      saveId: row.saveId,
      workflowId: wf,
      drafterCharacterId: row.drafterCharacterId,
      drafterAppointmentId: row.drafterAppointmentId,
      orgRevision: row.orgRevision,
      node: "submit_review",
      contentRevision: bound.contentRevision,
      sourceVersion: bound.sourceVersion,
    });
    expect(grantR.ok).toBe(true);
    if (!grantR.ok) return;

    const ent = {
      saveId: row.saveId,
      userId: row.userId,
      characterId: row.drafterCharacterId,
      node: "submit_review",
    };
    await revokeEntitlementOnConnection(sql, ent);
    await grantEntitlement(sql, ent);

    const r = await store.runInWorkflowTransaction(wf, scope, authority, async (tx) =>
      tx.atomicSubmitForReview(
        {
          expectedContentRevision: bound.contentRevision,
          expectedSourceVersion: bound.sourceVersion!,
          expectedOrgRevision: bound.orgRevision,
        },
        bindAtomicAuthority(grantR.grant, bound),
      ),
    );
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.kind).toBe("AUTHORITY_DENIED");
    expect((await submitEdictForReview({ store, authority }, scope, wf)).ok).toBe(true);
  });

  it("R16-DUAL-05 交错 issuance 撤权：后签发先撤，旧 grant 手写拒绝", async () => {
    const wf = "f6000000-0000-4000-8000-000000000106";
    const row = baseRow({ workflowId: wf, edictBody: null });
    await seedA2DrafterWorkflow(sql, row);
    const bound = operationBoundFromRow(row);
    const ctxBase = {
      userId: row.userId,
      saveId: row.saveId,
      workflowId: wf,
      drafterCharacterId: row.drafterCharacterId,
      drafterAppointmentId: row.drafterAppointmentId,
      orgRevision: row.orgRevision,
      node: "handwrite" as const,
    };
    const g1 = await authority.check({ ...ctxBase, contentRevision: bound.contentRevision });
    expect(g1.ok).toBe(true);
    if (!g1.ok) return;

    const r1 = await store.runInWorkflowTransaction(wf, scope, authority, async (tx) =>
      tx.atomicHandwriteEdict(
        { expectedContentRevision: bound.contentRevision, requiredStatus: "awaiting_drafter" },
        "先写",
        bindAtomicAuthority(g1.grant, bound),
      ),
    );
    expect(r1.ok).toBe(true);
    const liveRev = r1.ok ? r1.row.contentRevision : bound.contentRevision + 1;
    const boundLive = operationBoundFromRow({ ...row, contentRevision: liveRev, edictBody: "先写" });

    const g2 = await authority.check({ ...ctxBase, contentRevision: liveRev });
    expect(g2.ok).toBe(true);
    if (!g2.ok) return;
    await revokeIssuance(sql, g2.grant.issuanceId);

    const r2 = await store.runInWorkflowTransaction(wf, scope, authority, async (tx) =>
      tx.atomicHandwriteEdict(
        {
          expectedContentRevision: liveRev,
          requiredStatus: "awaiting_drafter",
        },
        "后写",
        bindAtomicAuthority(g2.grant, boundLive),
      ),
    );
    expect(r2.ok).toBe(false);
    if (!r2.ok) expect(r2.kind).toBe("AUTHORITY_DENIED");
  });

  it("R16-DUAL-06 持锁 abort 后 revoke 可完成且 entitlement 仍在", async () => {
    const wf = "f6000000-0000-4000-8000-000000000107";
    const row = baseRow({ workflowId: wf });
    await seedA2DrafterWorkflow(sql, row);
    const ent = {
      saveId: row.saveId,
      userId: row.userId,
      characterId: row.drafterCharacterId,
      node: "withdraw",
    };
    const sqlB = await pgSideConn();
    let bMayStart!: () => void;
    const bGate = new Promise<void>((r) => {
      bMayStart = r;
    });
    const holdMs = 150;
    const hold = holdA2DrafterWriteLockAtEntitlementThenAbort(sql, wf, scope, ent, holdMs, () => bMayStart());
    await bGate;
    const revokeP = revokeEntitlementOnConnection(sqlB, ent);
    await hold;
    const revokeR = await revokeP;
    await sqlB.end({ timeout: 1 });
    expect(revokeR.ok).toBe(true);
    expect(await entitlementRowExists(sql, ent)).toBe(false);
    await grantEntitlement(sql, ent);
  });

  it("R16-DUAL-07 lock_timeout：持锁时 revoke 快速失败", async () => {
    const wf = "f6000000-0000-4000-8000-000000000108";
    const row = baseRow({ workflowId: wf });
    await seedA2DrafterWorkflow(sql, row);
    const ent = {
      saveId: row.saveId,
      userId: row.userId,
      characterId: row.drafterCharacterId,
      node: "draft_edict",
    };
    const sqlB = await pgSideConn();
    let bMayStart!: () => void;
    const bGate = new Promise<void>((r) => {
      bMayStart = r;
    });
    const holdMs = 400;
    const hold = holdA2DrafterWriteLockAtEntitlement(sql, wf, scope, ent, holdMs, () => bMayStart());
    await bGate;
    const revokeR = await revokeEntitlementOnConnection(sqlB, ent, { lockTimeoutMs: 80 });
    await hold;
    await sqlB.end({ timeout: 1 });
    expect(revokeR.ok).toBe(false);
    expect(revokeR.ok === false && (revokeR.pgCode === "55P03" || /timeout/i.test(revokeR.message))).toBe(true);
    expect(await entitlementRowExists(sql, ent)).toBe(true);
  });

  it("R16-DUAL-08 双连接：bump org/source/content 后 model commit ATTEMPT_STALE", async () => {
    const wfOrg = "f6000000-0000-4000-8000-000000000109";
    await seedA2DrafterWorkflow(sql, baseRow({ workflowId: wfOrg }));
    const depsOrg = { store, authority, newAttemptId: () => "att-dual-org" };
    expect((await startModelGeneration(depsOrg, scope, wfOrg, "fp")).ok).toBe(true);
    const sqlB = await pgSideConn();
    expect(await bumpWorkflowRevisionCasFail(sqlB, wfOrg, 3, { orgRevision: 88 })).toBe(true);
    await sqlB.end({ timeout: 1 });
    const orgLate = await applyModelGenerationResult(depsOrg, scope, {
      workflowId: wfOrg,
      attemptId: "att-dual-org",
      expectedContentRevision: 3,
      body: "org 漂移",
    });
    expect(orgLate.ok).toBe(false);
    if (!orgLate.ok) expect(orgLate.errorCode).toBe("ATTEMPT_STALE");

    const wfSrc = "f6000000-0000-4000-8000-00000000010a";
    await seedA2DrafterWorkflow(sql, baseRow({ workflowId: wfSrc }));
    const depsSrc = { store, authority, newAttemptId: () => "att-dual-src" };
    expect((await startModelGeneration(depsSrc, scope, wfSrc, "fp2")).ok).toBe(true);
    const sqlC = await pgSideConn();
    expect(await bumpWorkflowRevisionCasFail(sqlC, wfSrc, 3, { sourceVersion: 77 })).toBe(true);
    await sqlC.end({ timeout: 1 });
    const srcLate = await applyModelGenerationResult(depsSrc, scope, {
      workflowId: wfSrc,
      attemptId: "att-dual-src",
      expectedContentRevision: 3,
      body: "source 漂移",
    });
    expect(srcLate.ok).toBe(false);
    if (!srcLate.ok) expect(srcLate.errorCode).toBe("ATTEMPT_STALE");

    const wfRev = "f6000000-0000-4000-8000-00000000010b";
    await seedA2DrafterWorkflow(sql, baseRow({ workflowId: wfRev }));
    const depsRev = { store, authority, newAttemptId: () => "att-dual-rev" };
    expect((await startModelGeneration(depsRev, scope, wfRev, "fp3")).ok).toBe(true);
    expect(await bumpWorkflowRevisionCasFail(sql, wfRev, 3, { contentRevision: 4 })).toBe(true);
    const revLate = await applyModelGenerationResult(depsRev, scope, {
      workflowId: wfRev,
      attemptId: "att-dual-rev",
      expectedContentRevision: 4,
      body: "rev 漂移",
    });
    expect(revLate.ok).toBe(false);
    if (!revLate.ok) expect(revLate.errorCode).toBe("ATTEMPT_STALE");
  });

  it("R16-DUAL-09 错 workflow / scope / issuance 绑定拒绝", async () => {
    const wf = "f6000000-0000-4000-8000-000000000110";
    const wfOther = "f6000000-0000-4000-8000-000000000111";
    await seedA2DrafterWorkflow(sql, baseRow({ workflowId: wf }));
    await seedA2DrafterWorkflow(sql, baseRow({ workflowId: wfOther }));
    const row = baseRow({ workflowId: wf });
    const bound = operationBoundFromRow(row);
    const otherCheck = await authority.check({
      userId: row.userId,
      saveId: row.saveId,
      workflowId: wfOther,
      drafterCharacterId: row.drafterCharacterId,
      drafterAppointmentId: row.drafterAppointmentId,
      orgRevision: row.orgRevision,
      node: "submit_review",
      contentRevision: row.contentRevision,
      sourceVersion: row.sourceVersion,
    });
    expect(otherCheck.ok).toBe(true);
    if (!otherCheck.ok) return;
    const wrongWf = await store.runInWorkflowTransaction(wf, scope, authority, async (tx) =>
      tx.atomicSubmitForReview(
        {
          expectedContentRevision: bound.contentRevision,
          expectedSourceVersion: bound.sourceVersion!,
          expectedOrgRevision: bound.orgRevision,
        },
        bindAtomicAuthority(otherCheck.grant, bound),
      ),
    );
    expect(wrongWf.ok).toBe(false);
    if (!wrongWf.ok) expect(wrongWf.kind).toBe("AUTHORITY_DENIED");

    const scopeBad = await submitEdictForReview({ store, authority }, { userId: "bad", saveId: scope.saveId }, wf);
    expect(scopeBad.ok).toBe(false);
    if (!scopeBad.ok) expect(scopeBad.errorCode).toBe("SCOPE_MISMATCH");

    const validGrant = await authority.check({
      userId: row.userId,
      saveId: row.saveId,
      workflowId: wf,
      drafterCharacterId: row.drafterCharacterId,
      drafterAppointmentId: row.drafterAppointmentId,
      orgRevision: row.orgRevision,
      node: "submit_review",
      contentRevision: row.contentRevision,
      sourceVersion: row.sourceVersion,
    });
    expect(validGrant.ok).toBe(true);
    if (!validGrant.ok) return;
    await revokeIssuance(sql, validGrant.grant.issuanceId);
    const badIssuance = await store.runInWorkflowTransaction(wf, scope, authority, async (tx) =>
      tx.atomicSubmitForReview(
        {
          expectedContentRevision: bound.contentRevision,
          expectedSourceVersion: bound.sourceVersion!,
          expectedOrgRevision: bound.orgRevision,
        },
        bindAtomicAuthority(validGrant.grant, bound),
      ),
    );
    expect(badIssuance.ok).toBe(false);
    if (!badIssuance.ok) expect(badIssuance.kind).toBe("AUTHORITY_DENIED");
  });

  it("R16-DUAL-10 改派显式 null 任职与正文清零（回归）", async () => {
    const wf = "f6000000-0000-4000-8000-000000000112";
    await seedA2DrafterWorkflow(sql, baseRow({ workflowId: wf, edictBody: "旧稿" }));
    const deps = { store, authority };
    const re = await reassignDrafter(deps, scope, wf, {
      drafterCharacterId: "c2",
      drafterAppointmentId: null,
      orgRevision: 11,
    });
    expect(re.ok).toBe(true);
    if (re.ok) {
      expect(re.value.drafterAppointmentId).toBeNull();
      expect(re.value.edictBody).toBeNull();
      expect(re.value.drafterCharacterId).toBe("c2");
    }
    const live = await store.getWorkflow(wf);
    expect(live?.drafterAppointmentId).toBeNull();
    expect(live?.edictBody).toBeNull();
  });

  it("R16-DUAL-11 撤权 epoch 窗口：check 阻塞至撤权完成，重授后旧 grant 拒绝", async () => {
    const wf = "f6000000-0000-4000-8000-000000000113";
    const row = baseRow({ workflowId: wf });
    await seedA2DrafterWorkflow(sql, row);
    const bound = operationBoundFromRow(row);
    const ent = {
      saveId: row.saveId,
      userId: row.userId,
      characterId: row.drafterCharacterId,
      node: "submit_review" as const,
    };
    const epochBefore = await readEntitlementEpoch(sql, ent);
    const grantBefore = await authority.check({
      userId: row.userId,
      saveId: row.saveId,
      workflowId: wf,
      drafterCharacterId: row.drafterCharacterId,
      drafterAppointmentId: row.drafterAppointmentId,
      orgRevision: row.orgRevision,
      node: "submit_review",
      contentRevision: bound.contentRevision,
      sourceVersion: bound.sourceVersion,
    });
    expect(grantBefore.ok).toBe(true);
    if (!grantBefore.ok) return;

    const sqlB = await pgSideConn();
    let checkMayStart!: () => void;
    const checkGate = new Promise<void>((r) => {
      checkMayStart = r;
    });
    let releaseRevoke!: () => void;
    const releaseGate = new Promise<void>((r) => {
      releaseRevoke = r;
    });

    const revokeP = holdRevokeEntitlementAfterEpochBump(sqlB, ent, releaseGate, () => checkMayStart());
    await checkGate;

    let checkDone = false;
    const checkP = authority
      .check({
        userId: row.userId,
        saveId: row.saveId,
        workflowId: wf,
        drafterCharacterId: row.drafterCharacterId,
        drafterAppointmentId: row.drafterAppointmentId,
        orgRevision: row.orgRevision,
        node: "submit_review",
        contentRevision: bound.contentRevision,
        sourceVersion: bound.sourceVersion,
      })
      .then((r) => {
        checkDone = true;
        return r;
      });
    await new Promise<void>((r) => setImmediate(r));
    expect(checkDone).toBe(false);

    releaseRevoke();
    const checkR = await checkP;
    await revokeP;
    await sqlB.end({ timeout: 1 });

    expect(checkR.ok).toBe(false);
    if (!checkR.ok) expect(checkR.reason).toBe("缺拟旨权");

    await grantEntitlement(sql, ent);
    const rOld = await store.runInWorkflowTransaction(wf, scope, authority, async (tx) =>
      tx.atomicSubmitForReview(
        {
          expectedContentRevision: bound.contentRevision,
          expectedSourceVersion: bound.sourceVersion!,
          expectedOrgRevision: bound.orgRevision,
        },
        bindAtomicAuthority(grantBefore.grant, bound),
      ),
    );
    expect(rOld.ok).toBe(false);
    if (!rOld.ok) expect(rOld.kind).toBe("AUTHORITY_DENIED");
    expect(await readEntitlementEpoch(sql, ent)).toBeGreaterThan(epochBefore);
    expect((await submitEdictForReview({ store, authority }, scope, wf)).ok).toBe(true);
  });

  it("R16-DUAL-12 撤权 abort 不提交 epoch", async () => {
    const wf = "f6000000-0000-4000-8000-000000000114";
    const row = baseRow({ workflowId: wf });
    await seedA2DrafterWorkflow(sql, row);
    const ent = {
      saveId: row.saveId,
      userId: row.userId,
      characterId: row.drafterCharacterId,
      node: "withdraw" as const,
    };
    const epochBefore = await readEntitlementEpoch(sql, ent);
    await abortRevokeEntitlementAfterEpochBump(sql, ent);
    expect(await readEntitlementEpoch(sql, ent)).toBe(epochBefore);
    expect(await entitlementRowExists(sql, ent)).toBe(true);
  });
});
