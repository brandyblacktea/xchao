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
import { isA2DrafterPgTestEnv, A2_DRAFTER_PG_SCHEMA_R15 } from "@/lib/workflow/p2-drafter-core/pg/env";
import { PgDrafterAuthorityPort } from "@/lib/workflow/p2-drafter-core/pg/authority-port";
import {
  bumpWorkflowRevisionCasFail,
  createA2DrafterPgSql,
  grantEntitlement,
  resetA2DrafterFixture,
  revokeEntitlement,
  revokeIssuance,
  seedA2DrafterWorkflow,
} from "@/lib/workflow/p2-drafter-core/pg/fixture";
import { holdWorkflowRowLock, PgDrafterStore } from "@/lib/workflow/p2-drafter-core/pg/store";

const pgReady = isA2DrafterPgTestEnv();

async function pgSideConn(max = 1): Promise<postgres.Sql> {
  return createA2DrafterPgSql(process.env.DATABASE_URL!, A2_DRAFTER_PG_SCHEMA_R15, max);
}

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
    sql = createA2DrafterPgSql(process.env.DATABASE_URL!, A2_DRAFTER_PG_SCHEMA_R15, 5);
    await resetA2DrafterFixture(sql, A2_DRAFTER_PG_SCHEMA_R15);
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

    await revokeEntitlement(sql, {
      saveId: row.saveId,
      userId: row.userId,
      characterId: row.drafterCharacterId,
      node: "submit_review",
    });
    const entRevoked = await store.runInWorkflowTransaction(row.workflowId, scope, authority, async (tx) => {
      const grant2 = await authority.check({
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
      expect(grant2.ok).toBe(false);
      return tx.atomicSubmitForReview(
        {
          expectedContentRevision: bound.contentRevision,
          expectedSourceVersion: bound.sourceVersion!,
          expectedOrgRevision: bound.orgRevision,
        },
        bindAtomicAuthority(grantR.grant, bound),
      );
    });
    expect(entRevoked.ok).toBe(false);
    await grantEntitlement(sql, {
      saveId: row.saveId,
      userId: row.userId,
      characterId: row.drafterCharacterId,
      node: "submit_review",
    });

    const forgedGrant = { ...grantR.grant, contentRevision: 999 };
    const forged = await store.runInWorkflowTransaction(row.workflowId, scope, authority, async (tx) =>
      tx.atomicSubmitForReview(
        {
          expectedContentRevision: bound.contentRevision,
          expectedSourceVersion: bound.sourceVersion!,
          expectedOrgRevision: bound.orgRevision,
        },
        bindAtomicAuthority(forgedGrant, bound),
      ),
    );
    expect(forged.ok).toBe(false);
    if (!forged.ok) expect(forged.kind).toBe("AUTHORITY_DENIED");
  });

  it("R15-PG-03 撤回与 revision 冲突", async () => {
    const wf = baseRow().workflowId;
    await seedA2DrafterWorkflow(sql, baseRow());

    // 前提变更（R15-PG-03）：原用例在 bump 到 rev 4 之后调用 withdrawDrafterWorkflow，期望其
    // 拒绝过期快照；但该函数经 assertScope（service.ts:258）在 bump 之后才重读行，故它看到的
    // 就是 rev 4，撤回 rev 4 本就应当成功 — 断言失败源于前提错，不是 CAS 有洞。
    // 现在改为真正制造过期快照：先按 rev 3 取得授权（签发 issuance 绑定 contentRevision=3），
    // bump 行到 rev 4，再直接以该 rev-3 快照进入事务 atomicWithdraw，CAS 路才被真正执行。
    // 这比原用例更强：原用例走的是服务层重读（自适应 live），本用例固定 bound=3 与 live=4 冲突。
    const staleRow = await store.getWorkflow(wf);
    expect(staleRow?.contentRevision).toBe(3);
    const bound = operationBoundFromRow(staleRow!);
    const grantR = await authority.check({
      userId: staleRow!.userId,
      saveId: staleRow!.saveId,
      workflowId: wf,
      drafterCharacterId: staleRow!.drafterCharacterId,
      drafterAppointmentId: staleRow!.drafterAppointmentId,
      orgRevision: staleRow!.orgRevision,
      node: "withdraw",
      contentRevision: bound.contentRevision,
    });
    expect(grantR.ok).toBe(true);
    if (!grantR.ok) return;

    expect(await bumpWorkflowRevisionCasFail(sql, wf, 3, { contentRevision: 4 })).toBe(true);

    const r = await store.runInWorkflowTransaction(wf, scope, authority, async (tx) => {
      const live = await tx.readWorkflow();
      expect(live?.contentRevision).toBe(4);
      return tx.atomicWithdraw(
        {
          expectedContentRevision: bound.contentRevision,
          expectedOrgRevision: bound.orgRevision,
          allowedStatuses: ["awaiting_drafter", "awaiting_review"],
        },
        bindAtomicAuthority(grantR.grant, bound),
      );
    });
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.kind).toBe("REVISION_MISMATCH");

    // 零写入：撤回未落库，行仍是 bump 后的 rev 4 且未 withdrawn。
    const after = await store.getWorkflow(wf);
    expect(after?.status).toBe("awaiting_drafter");
    expect(after?.contentRevision).toBe(4);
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

    const wfDrift = "f6000000-0000-4000-8000-00000000004b";
    await seedA2DrafterWorkflow(sql, baseRow({ workflowId: wfDrift }));
    const driftDeps = { store, authority, newAttemptId: () => "att-drift" };
    expect((await startModelGeneration(driftDeps, scope, wfDrift, "fp2")).ok).toBe(true);
    expect(await bumpWorkflowRevisionCasFail(sql, wfDrift, 3, { orgRevision: 99 })).toBe(true);
    const driftLate = await applyModelGenerationResult(driftDeps, scope, {
      workflowId: wfDrift,
      attemptId: "att-drift",
      expectedContentRevision: 3,
      body: "漂移",
    });
    expect(driftLate.ok).toBe(false);
    if (!driftLate.ok) expect(driftLate.errorCode).toBe("ATTEMPT_STALE");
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

    // 前提变更（R15-PG-09）：原用例用 grantFromContext({...}, 99) 伪造签发号 99，而该号不在
    // a2_drafter_authority_issuance 中；锁内 revalidateGrantInTx（pg/authority-port.ts:29）先以
    // "签发不存在" fail-closed，tryInsertActiveAttempt 返回 ok:false，于是 :268 的
    // expect(ins.ok).toBe(true) 先炸，真正要验的"抛错→回滚"根本没被执行。
    // 现在改用 authorization 端口真实签发（会落一行 issuance），锁内复检通过、插入成功，
    // 随后的 throw 才真正穿透事务边界，回滚才被验到。这比原用例更强：原用例连插入都没成功。
    const grantR = await authority.check({
      userId: row.userId,
      saveId: row.saveId,
      workflowId: wf,
      drafterCharacterId: row.drafterCharacterId,
      drafterAppointmentId: row.drafterAppointmentId,
      orgRevision: row.orgRevision,
      node: "draft_edict",
      contentRevision: row.contentRevision,
    });
    expect(grantR.ok).toBe(true);
    if (!grantR.ok) return;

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
          bindAtomicAuthority(grantR.grant, bound),
        );
        expect(ins.ok).toBe(true);
        // 事务内确实已写入（未回滚前同一事务可见），证明回滚不是"从未插入"。
        expect(await tx.getActiveAttempt()).not.toBeNull();
        throw new Error("abort-pg-tx");
      }),
    ).rejects.toThrow("abort-pg-tx");
    expect(await store.getAttempt("att-roll")).toBeNull();
    expect(await store.getActiveAttempt(wf)).toBeNull();
    // workflow 行未被本次事务改动（回滚后仍是种子值）。
    const wfAfter = await store.getWorkflow(wf);
    expect(wfAfter?.contentRevision).toBe(3);
    expect(wfAfter?.status).toBe("awaiting_drafter");
  });

  it("R15-PG-10 awaiting_seal 不可执行", async () => {
    const wf = "f6000000-0000-4000-8000-000000000010";
    await seedA2DrafterWorkflow(sql, baseRow({ workflowId: wf, status: "awaiting_seal", contentRevision: 6 }));
    const row = await store.getWorkflow(wf);
    expect(row && isP2DrafterExecutionEligible(row)).toBe(false);
  });

  it("R15-PG-11 多连接：持锁期间 bump revision，送审读到一致快照", async () => {
    const wf = "f6000000-0000-4000-8000-000000000011";
    await seedA2DrafterWorkflow(sql, baseRow({ workflowId: wf, edictBody: "锁" }));

    // 前提变更（R15-PG-11）：原用例假设"别人持 FOR UPDATE 期间的 bump 会被拒绝/丢失"，从而
    // 期望随后送审失败。实际 PostgreSQL 在 READ COMMITTED 下是**串行化**而非丢失写：bump 会阻塞
    // 到 holder 提交，然后重新求值 WHERE（content_revision 仍为 3）并成功提交；随后
    // submitEdictForReview 的 assertScope 读到 rev 4，锁内 CAS 也一致，送审本就应当成功。
    // 现在断言的是真正被保证的语义：阻塞有界、阻塞到 holder 释放为止（未丢写）、revision 连贯、
    // 送审在 rev 4 之上推进到 rev 5 且正文未被覆盖。这比原用例更强：它同时验证了写不丢失与
    // 后续读到的快照自洽（原用例只断言"失败"，从未验证 bump 的结果落到哪里）。
    const holdMs = 300;
    const bumpDelayMs = 40;
    const sql2 = await pgSideConn();

    const holdStartedAt = Date.now();
    const hold = holdWorkflowRowLock(sql2, wf, holdMs);
    await new Promise((r) => setTimeout(r, bumpDelayMs));

    // 这条 UPDATE 必须先被 holder 的 FOR UPDATE 挡住，直到 holder 提交才生效。
    const bumpStartedAt = Date.now();
    const bumpApplied = await bumpWorkflowRevisionCasFail(sql, wf, 3, { contentRevision: 4 });
    const bumpElapsedMs = Date.now() - bumpStartedAt;
    await hold;
    const holdElapsedMs = Date.now() - holdStartedAt;
    await sql2.end({ timeout: 1 });

    // 断言全部放在第二个连接关闭之后，失败时不会泄漏连接池。
    expect(holdElapsedMs).toBeGreaterThanOrEqual(holdMs);

    // 串行化而非丢失：CAS 命中并写入成功。
    expect(bumpApplied).toBe(true);
    // 阻塞有界：确实等到了 holder 释放之后才完成（不是立即失败，也不是永久挂住）。
    expect(bumpElapsedMs).toBeGreaterThanOrEqual(holdMs - bumpDelayMs - 50);
    expect(bumpElapsedMs).toBeLessThan(holdMs + 5000);

    const afterBump = await store.getWorkflow(wf);
    expect(afterBump?.contentRevision).toBe(4);
    expect(afterBump?.status).toBe("awaiting_drafter");

    // 送审读到连贯的 rev 4 快照，并在其上推进 —— 不丢写、不覆盖正文。
    const r = await submitEdictForReview({ store, authority }, scope, wf);
    expect(r.ok).toBe(true);
    if (r.ok) {
      expect(r.value.status).toBe("awaiting_review");
      expect(r.value.contentRevision).toBe(5);
      expect(r.value.edictBody).toBe("锁");
    }
    const final = await store.getWorkflow(wf);
    expect(final?.status).toBe("awaiting_review");
    expect(final?.contentRevision).toBe(5);
    expect(final?.edictBody).toBe("锁");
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

    await seedA2DrafterWorkflow(
      sql,
      baseRow({ workflowId: wf, status: "awaiting_drafter", contentRevision: 3, edictBody: "旧拟旨人正文" }),
    );
    const re = await reassignDrafter(deps, scope, wf, {
      drafterCharacterId: "c2",
      drafterAppointmentId: null,
      orgRevision: 11,
    });
    expect(re.ok).toBe(true);
    if (re.ok) {
      expect(re.value.drafterAppointmentId).toBeNull();
      expect(re.value.edictBody).toBeNull();
    }
  });
});
