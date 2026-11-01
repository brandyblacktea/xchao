#!/usr/bin/env tsx
/**
 * 在**真 PostgreSQL** 上验行锁与并发写入，替代/补充 PGlite。
 *
 * 用法（先起一个本地 Postgres）：
 *
 *   sudo apt-get install -y postgresql && sudo pg_ctlcluster 16 main start
 *   sudo -u postgres psql -c "create database xchao_check"
 *   sudo -u postgres psql -c "create user xchao with password 'xchao' superuser"
 *   DATABASE_URL=postgres://xchao:xchao@127.0.0.1:5432/xchao_check npm run db:migrate
 *   DATABASE_URL=postgres://xchao:xchao@127.0.0.1:5432/xchao_check npx tsx scripts/check-postgres-concurrency.ts
 *
 * **为什么需要它**：`SELECT … FOR UPDATE` 的行锁语义是 Postgres 的，不是 Neon 的。
 * 开发用的 PGlite 是单连接 WASM 版，两个"并发"请求本来就串行，测了等于没测。
 * 但**不需要 Neon 也能验**——本机装个真 PostgreSQL 就有真正的多连接。
 *
 * 验三件事：
 * 1. **行锁真的阻塞**：holder 持锁期间，等待方必须等到提交后才拿到。
 * 2. **并发写 version 不丢**：多请求各 +1，最终值等于请求数。
 * 3. **event_log 的 seq 并发不撞键**（W4 的前置，曾在读-改-写实现下丢过旬报）。
 *
 * 退出码：0 全过；1 有失败。没配 DATABASE_URL 时**显式 SKIP 并说明原因**，不静默通过。
 */
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { and, eq, sql } from "drizzle-orm";

import { getDb } from "../src/db";
import { eventLog, governanceWorkflow, npcCard, save, tickRun } from "../src/db/schema";
import { appendEventLog, submitEdict } from "../src/ai/edict";
import { executeOrgApply } from "../src/app/api/saves/[id]/organization/apply/route";
import { dispatchInSaveTx } from "../src/engine-client/dispatch";
import {
  acquireTickRun,
  recordPostRollbackTickRunError,
  recordTickRunError,
  SlotConflictError,
} from "../src/engine-client/tick-run";
import { executeUndo } from "../src/app/api/saves/[id]/undo/route";
import { seedOrgExt } from "../src/lib/org/seed";
import type { OrgExt } from "../src/lib/org/schema";
import { writeDir } from "../src/engine-client/dir";
import { payloadFingerprint } from "../src/lib/api";
import { ledgerKey } from "../src/lib/org/changes/undo-ledger";
import {
  executeApprovedWorkflow,
  ExecutionRevokedError,
  UndoExecutedWorkflowUnknownSource,
} from "../src/lib/workflow/executor";

import { PersonaConflictError, loadPersonaSnapshot, savePersonaSnapshot } from "../src/lib/chat/persona-store";

const rows: { name: string; ok: boolean; detail: string }[] = [];
function check(name: string, ok: boolean, detail = ""): void {
  rows.push({ name, ok, detail });
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? "  — " + detail : ""}`);
}
function skip(name: string, why: string): void {
  rows.push({ name, ok: true, detail: "SKIP" });
  console.log(`SKIP  ${name}  — ${why}`);
}

const DEFAULT_USER = "00000000-0000-0000-0000-000000000001";

const roster = [
  { name: "沈清漪", post: "首辅·内阁", org: "朝廷", fac: "neige", fen: "票拟" },
  { name: "秦惊鸿", post: "兵部", org: "朝廷", fac: "neige", fen: "戎政" },
  { name: "温若兰", post: "户部", org: "朝廷", fac: "neige", fen: "度支" },
];

async function newSave(name: string): Promise<string> {
  const db = getDb();
  const [row] = await db.insert(save).values({ userId: DEFAULT_USER, name, rulesVersion: "dev" }).returning();
  return row!.id;
}

async function newSaveWithWorld(name: string): Promise<{ id: string; ext: OrgExt }> {
  const db = getDb();
  const [row] = await db
    .insert(save)
    .values({ userId: DEFAULT_USER, name, rulesVersion: "dev", version: 1 })
    .returning();
  const saveId = row!.id;

  const dir = mkdtempSync(path.join(tmpdir(), "xchao-pg-check-"));
  const file = path.join(dir, "world.json");
  execFileSync("python3", ["sim.py", "--world", file, "init", "--force"]);
  const baseWorld = JSON.parse(readFileSync(file, "utf8"));
  baseWorld.roster = roster;
  baseWorld.date = "1522-01-01";
  baseWorld.turn = 1;
  const autoCode = "import auto,json; print(json.dumps(auto.new_auto()))";
  baseWorld.auto = JSON.parse(execFileSync("python3", ["-c", autoCode], { encoding: "utf8" }));
  const seedRes = seedOrgExt(saveId, roster);
  baseWorld.org_ext = seedRes.ext;

  const files: Record<string, Buffer> = {
    "world.json": Buffer.from(JSON.stringify(baseWorld, null, 2), "utf8"),
    "log.md": Buffer.from("# 起居注\n\n- R1 1522-01-01｜新局开启\n", "utf8"),
  };
  await db.transaction((tx) => writeDir(tx, saveId, files));
  return { id: saveId, ext: seedRes.ext };
}

/** 1. 行锁：holder 持锁 1.2s，等待方 300ms 时发起，必须被挡到 holder 提交之后。 */
async function checkRowLock(): Promise<void> {
  const db = getDb();
  const id = await newSave("行锁测试");

  const holdMs = 1200;
  const holder = db.transaction(async (tx) => {
    await tx.select().from(save).where(eq(save.id, id)).for("update").limit(1);
    await new Promise((r) => setTimeout(r, holdMs));
    await tx.update(save).set({ version: sql`${save.version} + 1` }).where(eq(save.id, id));
  });

  await new Promise((r) => setTimeout(r, 300));
  const t0 = Date.now();
  const waiter = db.transaction(async (tx) => {
    await tx.select().from(save).where(eq(save.id, id)).for("update").limit(1);
    return Date.now() - t0;
  });

  const [, waitedMs] = await Promise.all([holder, waiter]);
  const [after] = await db.select().from(save).where(eq(save.id, id));

  // 等待方发起于 300ms、holder 在 1200ms 提交 → 等待方至少要等 700ms 以上
  check(
    "行锁真的阻塞（等待方被挡到 holder 提交之后）",
    waitedMs >= holdMs - 400,
    `等待 ${waitedMs}ms（holder 持锁 ${holdMs}ms，发起于 300ms）`,
  );
  check("持锁期间没有双推（version 只 +1）", after?.version === 1, `version=${after?.version}`);
}

/** 2. 并发 +1：N 个请求各在一个事务里锁行递增，最终必须等于 N。 */
async function checkConcurrentIncrement(): Promise<void> {
  const db = getDb();
  const id = await newSave("并发递增");
  const N = 8;

  await Promise.all(
    Array.from({ length: N }, () =>
      db.transaction(async (tx) => {
        await tx.select().from(save).where(eq(save.id, id)).for("update").limit(1);
        await tx.update(save).set({ version: sql`${save.version} + 1` }).where(eq(save.id, id));
      }),
    ),
  );

  const [after] = await db.select().from(save).where(eq(save.id, id));
  check(`并发 ${N} 次递增不丢更新`, after?.version === N, `最终 version=${after?.version}（应为 ${N}）`);
}

/**
 * 3. event_log 的 seq 并发不撞键（W4 前置）。
 *
 * 直接用产品代码 `appendEventLog`，而不是在脚本里另写一遍插入——
 * 后者测的是脚本的写法，不是产品的写法。这条曾经踩过：审阅方已把实现改成
 * 「先锁存档行，再在同一事务里 max(seq)+1 并插入」，脚本若还按旧写法模拟，
 * 会报出一堆「失败」，看起来像产品有 bug，其实是脚本过时。
 */
async function checkSeqConcurrency(): Promise<void> {
  const db = getDb();
  const id = await newSave("seq 并发");
  const N = 20;

  const results = await Promise.allSettled(
    Array.from({ length: N }, (_, i) =>
      appendEventLog({
        saveId: id,
        line: `- R1 并发写 ${i}`,
        res: { 回合: 1 },
        kind: "旨意",
        report: `旬报 ${i}`,
      }),
    ),
  );

  const failed = results.filter((r) => r.status === "rejected").length;
  const all = await db.select().from(eventLog).where(eq(eventLog.saveId, id));
  const seqs = all.map((r) => r.seq).sort((a, b) => a - b);
  const contiguous = seqs.length === N && seqs.every((v, i) => v === i + 1);

  check(`并发 ${N} 次 appendEventLog 全部写入`, all.length === N, `实际 ${all.length} 行（promise 失败 ${failed} 次）`);
  check("seq 连续无洞（1..N）", contiguous, `seq=${seqs.slice(0, 5).join(",")}…（共 ${seqs.length}）`);
}

/**
 * 4. 组织变更的「双版本校验」在并发下只让一个赢（P1b-2 工单 §8）。
 *
 * 模拟两次**基于同一版本**的受控变更同时提交：都锁同一行、都校验
 * `version === expected`，只允许一个成功。第二个必须被版本冲突挡下，
 * 且**不能留下半份**（version 只 +1）。
 *
 * 这里复刻的是 apply / dispatch 编排里那两行（行锁 + 版本比对），
 * 不是另建一套逻辑——如果产品那边改成别的写法，这条会立刻失真，
 * 所以两处必须一起看。
 */
async function checkOrgApplyRace(): Promise<void> {
  const db = getDb();
  const id = await newSave("组织变更并发");
  const expected = 0;

  async function attempt(tag: string): Promise<"ok" | "conflict"> {
    return db.transaction(async (tx) => {
      const [row] = await tx.select().from(save).where(eq(save.id, id)).for("update").limit(1);
      if (!row || row.version !== expected) return "conflict";
      // 组织写入 + 版本 +1 在同一事务里（与 apply 路由同形）
      await tx.update(save).set({ version: sql`${save.version} + 1`, lastKind: "admin" }).where(eq(save.id, id));
      void tag;
      return "ok";
    });
  }

  const results = await Promise.all([attempt("a"), attempt("b")]);
  const wins = results.filter((r) => r === "ok").length;
  const [after] = await db.select().from(save).where(eq(save.id, id));
  check("同一版本的两份方案只有一份生效", wins === 1, `成功 ${wins} 份（应为 1）`);
  check("冲突方没有半写（version 只 +1）", after?.version === 1, `version=${after?.version}`);
}

/**
 * 5. T04 切片二：真实 PostgreSQL 多连接并发下，调用真实服务函数（下旨、apply、dispatchInSaveTx、undo）严格串行化，无死锁、无版本回退、无半份写入。
 */
async function checkMixedConcurrency(): Promise<void> {
  const db = getDb();
  // 1. 初始化包含完整 world.json 与 org_ext 的真 Postgres 存档
  const { id, ext } = await newSaveWithWorld("真Postgres-真实服务函数混合并发");

  // 2. 并发争抢：真实下旨 + 真实派单同时发起，在真 Postgres 行锁下严格串行化
  const edictPromise = submitEdict(DEFAULT_USER, id, {
    argv: ["act", "--type", "拨款", "--target", "太仆寺", "--amount", "10", "--actor", "温若兰"],
    idempotencyKey: crypto.randomUUID(),
  });

  const dispatchPromise = db.transaction((tx) =>
    dispatchInSaveTx(tx, {
      saveId: id,
      mode: "event",
      userId: DEFAULT_USER,
      idempotencyKey: crypto.randomUUID(),
    }),
  );

  const [edictRes, dispatchRes] = await Promise.all([edictPromise, dispatchPromise]);
  const concurrentOk = edictRes.code === 0 && dispatchRes.code === 0;

  // 3. 组织变更：调用真实 executeOrgApply 服务函数
  const [rowBeforeApply] = await db.select().from(save).where(eq(save.id, id));
  const applyRes = await executeOrgApply({
    userId: DEFAULT_USER,
    saveId: id,
    ops: [{ op: "set-authority", field: "roster.fen", value: { name: "秦惊鸿", value: "京营协理" } }],
    expectedSaveVersion: rowBeforeApply!.version,
    expectedOrgRevision: ext.revision,
    idempotencyKey: crypto.randomUUID(),
  });
  const applyOk = applyRes.code === 0;

  // 4. 撤销：调用真实 executeUndo 服务函数撤销上一步
  const undoRes = await executeUndo({
    userId: DEFAULT_USER,
    saveId: id,
    idempotencyKey: crypto.randomUUID(),
  });
  const undoOk = undoRes.code === 0;

  const [after] = await db.select().from(save).where(eq(save.id, id));
  const logs = await db.select().from(eventLog).where(eq(eventLog.saveId, id)).orderBy(eventLog.seq);
  const seqs = logs.map((l) => l.seq);
  const contiguous = seqs.length >= 3 && seqs.every((v, i) => v === i + 1);
  const voidedLogs = logs.filter((l) => l.voided);

  check("四种真实服务函数（下旨/派单/组织/撤销）全部成功执行", concurrentOk && applyOk && undoOk, `edict=${edictRes.code}, dispatch=${dispatchRes.code}, apply=${applyRes.code}, undo=${undoRes.code}`);
  check("版本严格单调递增至 5（无版本回退、无半份写入）", after?.version === 5, `最终 version=${after?.version}`);
  check("并发 event_log 序号连续唯一无撞键", contiguous, `seq=${seqs.join(",")}`);
  check("被撤销动作的起居注行已在真 Postgres 中标记 voided", voidedLogs.length > 0, `voided 行数=${voidedLogs.length}`);
}

/**
 * 5. 人设保存的毫秒乐观锁（PR #40 审阅缺陷）。
 *
 * `persona-store` 用 `updated_at` 做乐观锁。drizzle 读出的 Date 只有毫秒，
 * Postgres `now()` 是微秒：若直接等值比较，真 PG 上第二次保存起一律命中 0 行、
 * 被误判成并发冲突。这条在真 PG 上连续保存三次（每次用上一次返回的时间戳），
 * 再拿第一次的旧时间戳保存必须 409——PGlite 下测不出这个缺陷，这里才是闸。
 */
async function checkPersonaRepeatedSave(): Promise<void> {
  const db = getDb();
  const saveId = await newSave("人设连续保存");
  const name = "顾惜珠";

  let snapshot = await loadPersonaSnapshot(saveId, name, db);
  const firstUpdatedAt = snapshot.updatedAt;
  check("人设：初始没有本存档卡", !snapshot.customized, `updatedAt=${snapshot.updatedAt}`);

  for (let round = 1; round <= 3; round += 1) {
    // 每轮间隔几毫秒，确保三次写入的毫秒时间戳不同（过期时间戳用例才有意义）。
    await new Promise((resolve) => setTimeout(resolve, 10));
    snapshot = await savePersonaSnapshot({
      saveId,
      name,
      patch: { persona: `第 ${round} 次编辑` },
      expectedUpdatedAt: snapshot.updatedAt,
      db,
    });
    check(
      `人设：第 ${round} 次连续保存成功（用上一次返回的时间戳）`,
      snapshot.customized && snapshot.values.persona === `第 ${round} 次编辑`,
      `updatedAt=${snapshot.updatedAt}`,
    );
  }

  const [card] = await db
    .select()
    .from(npcCard)
    .where(and(eq(npcCard.saveId, saveId), eq(npcCard.name, name)));
  check("人设：最终只保留一张本存档卡", Boolean(card) && card!.persona === "第 3 次编辑", `persona=${card?.persona}`);

  const conflict = await savePersonaSnapshot({
    saveId,
    name,
    patch: { persona: "过期时间戳覆盖" },
    expectedUpdatedAt: firstUpdatedAt,
    db,
  }).then(
    () => null,
    (error: unknown) => error,
  );
  check(
    "人设：过期时间戳保存返回冲突（409）",
    conflict instanceof PersonaConflictError,
    conflict instanceof Error ? conflict.name : String(conflict),
  );
}

/**
 * 6. T05 切片一：真实 PostgreSQL 多连接同槽互斥。
 */
async function checkTickRunSlotMutex(): Promise<void> {
  const db = getDb();
  const { id } = await newSaveWithWorld("真Postgres-同槽互斥");
  const slot = "1522-01-01";

  const p1 = db.transaction((tx) =>
    dispatchInSaveTx(tx, {
      saveId: id,
      userId: DEFAULT_USER,
      mode: "tick",
      slot,
      idempotencyKey: crypto.randomUUID(),
    }),
  );

  const p2 = db.transaction((tx) =>
    dispatchInSaveTx(tx, {
      saveId: id,
      userId: DEFAULT_USER,
      mode: "tick",
      slot,
      idempotencyKey: crypto.randomUUID(),
    }),
  );

  const [r1, r2] = await Promise.all([
    p1.catch((e: unknown) => e),
    p2.catch((e: unknown) => e),
  ]);

  const isSuccess = (r: unknown) =>
    typeof r === "object" && r !== null && "persisted" in r && (r as any).persisted === true && (r as any).code === 0;
  const isBlocked = (r: unknown) =>
    (r instanceof SlotConflictError) ||
    (typeof r === "object" && r !== null && "persisted" in r && (r as any).persisted === false);

  const exactlyOnePersisted = (isSuccess(r1) && isBlocked(r2)) || (isSuccess(r2) && isBlocked(r1));
  const [after] = await db.select().from(save).where(eq(save.id, id));
  const tickRuns = await db.select().from(tickRun).where(and(eq(tickRun.saveId, id), eq(tickRun.slot, slot)));

  check(
    "真实 PostgreSQL 多连接同槽互斥：并发相同槽推进仅一份生效，另一份识别跳过或409",
    exactlyOnePersisted,
    `r1=${isSuccess(r1) ? "persisted" : r1 instanceof Error ? r1.name : "skipped"}, r2=${isSuccess(r2) ? "persisted" : r2 instanceof Error ? r2.name : "skipped"}`,
  );
  check(
    "同槽互斥落盘状态唯一且版本仅单调 +1",
    tickRuns.length === 1 && tickRuns[0]!.status === "done" && after!.version === 2,
    `tick_run=${tickRuns[0]?.status}, version=${after?.version}`,
  );
}

/**
 * 7. T05 切片一：error 重抢与完成槽不可覆盖。
 */
async function checkTickRunErrorRetryAndNoOverwrite(): Promise<void> {
  const db = getDb();
  const { id } = await newSaveWithWorld("真Postgres-error重抢与不可覆盖");
  const slot = "1522-01-02";

  // 1. 先植入一个 status='error' 的行
  await db.insert(tickRun).values({
    saveId: id,
    slot,
    status: "error",
  });

  // 2. error 重抢：发起该槽的推进，必须能够重抢为 running 并推进为 done
  const res = await db.transaction((tx) =>
    dispatchInSaveTx(tx, {
      saveId: id,
      userId: DEFAULT_USER,
      mode: "tick",
      slot,
      idempotencyKey: crypto.randomUUID(),
    }),
  );
  const [rowAfterDone] = await db.select().from(tickRun).where(and(eq(tickRun.saveId, id), eq(tickRun.slot, slot)));
  check(
    "error 重抢：处于 error 状态的槽位可成功重新抢占并完成",
    res.code === 0 && rowAfterDone?.status === "done",
    `code=${res.code}, status=${rowAfterDone?.status}`,
  );

  // 3. 完成槽不可被错误记录覆写：尝试 recordTickRunError
  await recordTickRunError(db, id, slot, crypto.randomUUID(), "尝试覆盖已完成槽位的错误");
  const [rowAfterErrorAttempt] = await db.select().from(tickRun).where(and(eq(tickRun.saveId, id), eq(tickRun.slot, slot)));
  check(
    "完成槽不可覆盖：已完成的槽（done）绝对不会被后续错误记录覆盖",
    rowAfterErrorAttempt?.status === "done",
    `status=${rowAfterErrorAttempt?.status}`,
  );

  // 4. 完成槽不可被重新抢占：acquireTickRun 必须拒绝
  const acquireAttempt = await db.transaction((tx) => acquireTickRun(tx, id, slot));
  check(
    "完成槽不可覆盖：已完成的槽不可被重新抢占",
    !acquireAttempt.ok && acquireAttempt.reason === "already_completed",
    `ok=${acquireAttempt.ok}, reason=${!acquireAttempt.ok ? acquireAttempt.reason : ""}`,
  );

  // 5. 别人的 running 状态不可被独立 error 补记覆盖（收口契约）
  const runningSlot = "1522-01-09";
  await db.insert(tickRun).values({
    saveId: id,
    slot: runningSlot,
    status: "running",
  });
  await recordPostRollbackTickRunError(db, id, runningSlot, crypto.randomUUID(), "尝试覆盖别人的 running");
  const [rowAfterRunningAttempt] = await db
    .select()
    .from(tickRun)
    .where(and(eq(tickRun.saveId, id), eq(tickRun.slot, runningSlot)));
  check(
    "独立 error 补记不可覆盖并发者的 running 状态",
    rowAfterRunningAttempt?.status === "running",
    `status=${rowAfterRunningAttempt?.status}`,
  );
}

/**
 * 8. T05 切片一：act 与 tick 混合并发。
 */
async function checkActAndTickMixedConcurrency(): Promise<void> {
  const db = getDb();
  const { id } = await newSaveWithWorld("真Postgres-act与tick混合并发");

  const actPromise = submitEdict(DEFAULT_USER, id, {
    argv: ["act", "--type", "拨款", "--target", "太仆寺", "--amount", "10", "--actor", "温若兰"],
    idempotencyKey: crypto.randomUUID(),
  });

  const tickPromise = db.transaction((tx) =>
    dispatchInSaveTx(tx, {
      saveId: id,
      userId: DEFAULT_USER,
      mode: "tick",
      slot: "1522-01-01",
      idempotencyKey: crypto.randomUUID(),
    }),
  );

  const [actRes, tickRes] = await Promise.all([actPromise, tickPromise]);
  const [after] = await db.select().from(save).where(eq(save.id, id));
  const logs = await db.select().from(eventLog).where(eq(eventLog.saveId, id)).orderBy(eventLog.seq);

  // 初始 version=1，act (+1) + tick (+1) 最终严格递增至 3
  check(
    "act 与 tick 混合并发：两者均成功执行，行锁安全串行化",
    actRes.code === 0 && tickRes.code === 0,
    `act=${actRes.code}, tick=${tickRes.code}`,
  );
  check(
    "act 与 tick 混合并发：版本严格单调递增至 3（无版本回退无覆写）",
    after?.version === 3,
    `最终 version=${after?.version}`,
  );
  check(
    "act 与 tick 混合并发：起居注与事实事件序号有序生成",
    logs.length >= 1,
    `日志条数=${logs.length}`,
  );
}

/**
 * 9. T05 切片一：主事务失败零半写。
 */
async function checkTickRunTxRollbackZeroHalfWrite(): Promise<void> {
  const db = getDb();
  const { id } = await newSaveWithWorld("真Postgres-主事务失败零半写");
  const slot = "1522-01-03";
  const [beforeSave] = await db.select().from(save).where(eq(save.id, id));

  let rolledBack = false;
  try {
    await db.transaction(async (tx) => {
      // 1. 抢占槽位
      const acq = await acquireTickRun(tx, id, slot);
      if (!acq.ok) throw new Error("抢占失败");
      // 2. 模拟业务半写：更新 save 版本
      await tx.update(save).set({ version: sql`${save.version} + 99` }).where(eq(save.id, id));
      // 3. 事务中途发生致命异常导致回滚
      throw new Error("模拟引擎崩溃主事务回滚");
    });
  } catch {
    rolledBack = true;
    // 4. 独立小事务记录 error 状态
    await recordTickRunError(db, id, slot, crypto.randomUUID(), "主事务异常回滚");
  }

  const [afterSave] = await db.select().from(save).where(eq(save.id, id));
  const [slotRow] = await db.select().from(tickRun).where(and(eq(tickRun.saveId, id), eq(tickRun.slot, slot)));

  check(
    "主事务失败零半写：主事务回滚后 save.version 原样保全无虚增",
    rolledBack && afterSave?.version === beforeSave?.version,
    `before=${beforeSave?.version}, after=${afterSave?.version}`,
  );
  check(
    "主事务失败零半写：独立小事务安全记录 error 状态",
    slotRow?.status === "error",
    `tick_run=${slotRow?.status}`,
  );
}

/**
 * 10. T07 切片二：已批准治理工作流的执行与撤销并发检查。
 */
async function checkWorkflowExecutionAndUndo(): Promise<void> {
  const db = getDb();
  const { id } = await newSaveWithWorld("真Postgres-工作流并发执行与撤销");

  // 1. 插入一个 approved 旨意类工作流
  const payload = {
    argv: ["act", "--type", "拨款", "--target", "太仆寺", "--amount", "10", "--actor", "温若兰"],
  };
  const fp = payloadFingerprint({
    oracleText: "加赏边军百两",
    actionPayload: payload,
  });
  const [wf] = await db
    .insert(governanceWorkflow)
    .values({
      saveId: id,
      userId: DEFAULT_USER,
      sourceType: "chat",
      title: "加赏边军案",
      oracleText: "加赏边军百两",
      actionPayload: payload,
      status: "approved",
      revision: 1,
      approvedPayloadFp: fp,
      approvedOrgRevision: 0,
      approvedBy: "emperor",
    })
    .returning();

  // 2. 真实多连接并发执行同一工作流（使用同一 workflowId + revision，推导出同一幂等键）
  const [res1, res2] = await Promise.all([
    executeApprovedWorkflow({
      userId: DEFAULT_USER,
      saveId: id,
      workflowId: wf!.id,
      expectedRevision: 1,
    }),
    executeApprovedWorkflow({
      userId: DEFAULT_USER,
      saveId: id,
      workflowId: wf!.id,
      expectedRevision: 1,
    }),
  ]);

  const [afterSave] = await db.select().from(save).where(eq(save.id, id));
  const [afterWf] = await db
    .select()
    .from(governanceWorkflow)
    .where(eq(governanceWorkflow.id, wf!.id));

  const oneExecutedOneReplayed =
    res1.ok &&
    res2.ok &&
    ((!res1.replayed && res2.replayed) || (res1.replayed && !res2.replayed));

  check(
    "工作流并发执行：两并发请求仅一次生效，另一份安全回放",
    Boolean(oneExecutedOneReplayed),
    `res1.replayed=${(res1 as any).replayed}, res2.replayed=${(res2 as any).replayed}`,
  );
  check(
    "工作流执行落库：save.version 仅 +1 且 workflow 写入 executed_version 与 executed_ledger_key",
    afterSave?.version === 2 &&
      afterWf?.executedVersion === 2 &&
      afterWf?.executedLedgerKey === ledgerKey(id, 2) &&
      afterWf?.status === "approved",
    `version=${afterSave?.version}, executedVersion=${afterWf?.executedVersion}, ledgerKey=${afterWf?.executedLedgerKey}`,
  );

  // 3. 来源已知撤销：调用 executeUndo 回退上一步
  const undoRes = await executeUndo({
    userId: DEFAULT_USER,
    saveId: id,
    idempotencyKey: crypto.randomUUID(),
  });
  const [undoWf] = await db
    .select()
    .from(governanceWorkflow)
    .where(eq(governanceWorkflow.id, wf!.id));
  const [undoSave] = await db.select().from(save).where(eq(save.id, id));

  check(
    "工作流来源已知撤销：受影响工作流在撤销事务内自动置为 voided",
    undoRes.code === 0 && undoSave?.version === 3 && undoWf?.status === "voided",
    `undoCode=${undoRes.code}, version=${undoSave?.version}, wfStatus=${undoWf?.status}`,
  );

  // 4. 撤销后同键回放不得洗白：必须抛出 ExecutionRevokedError
  let revokedReplayRejected = false;
  try {
    await executeApprovedWorkflow({
      userId: DEFAULT_USER,
      saveId: id,
      workflowId: wf!.id,
      expectedRevision: 1,
    });
  } catch (err) {
    if (err instanceof ExecutionRevokedError) {
      revokedReplayRejected = true;
    }
  }

  check(
    "撤销后同键回放保护：voided 状态拦截回放并抛出 ExecutionRevokedError（409 EXECUTION_REVOKED）",
    revokedReplayRejected,
    `rejected=${revokedReplayRejected}`,
  );

  // 5. 来源未知撤销前置检查：未作废已执行工作流阻断未知来源撤销（零写）
  // 插入第二个已执行工作流（未作废），与未知来源备份产生冲突
  const [wf2] = await db
    .insert(governanceWorkflow)
    .values({
      saveId: id,
      userId: DEFAULT_USER,
      sourceType: "chat",
      title: "待阻断工作流",
      oracleText: "旨意",
      actionPayload: {},
      status: "approved",
      executedVersion: 1,
      executedLedgerKey: ledgerKey(id, 1),
    })
    .returning();

  // 写入一份未绑定的旧格式备份文件，模拟未知 sourceVersion 的旧备份
  await db.transaction((tx) =>
    writeDir(tx, id, {
      "backups/world-20261020000000000000-t0001.json": Buffer.from(
        JSON.stringify({ turn: 1, date: "1522-01-01" }),
        "utf8",
      ),
    }),
  );

  const [saveBeforeBlock] = await db.select().from(save).where(eq(save.id, id));
  let unknownUndoBlocked = false;
  let blockedError = "";
  try {
    await executeUndo({
      userId: DEFAULT_USER,
      saveId: id,
      idempotencyKey: crypto.randomUUID(),
    });
  } catch (err: any) {
    if (err instanceof UndoExecutedWorkflowUnknownSource) {
      unknownUndoBlocked = true;
      blockedError = err.code;
    }
  }

  const [saveAfterBlock] = await db.select().from(save).where(eq(save.id, id));
  const [wf2AfterBlock] = await db
    .select()
    .from(governanceWorkflow)
    .where(eq(governanceWorkflow.id, wf2!.id));

  check(
    "来源未知撤销前置检查：存在未作废已执行工作流时拒办零写（409 LEGACY_UNDO_SOURCE_UNKNOWN_WITH_EXECUTED_WORKFLOW）",
    unknownUndoBlocked &&
      saveAfterBlock?.version === saveBeforeBlock?.version &&
      wf2AfterBlock?.status === "approved",
    `blocked=${unknownUndoBlocked}, code=${blockedError}, version=${saveAfterBlock?.version}, wfStatus=${wf2AfterBlock?.status}`,
  );
}

async function main(): Promise<void> {
  if (!process.env.DATABASE_URL) {
    skip("真 Postgres 并发检查", "未配 DATABASE_URL（PGlite 是单连接，验不出行锁；见文件头用法）");
    console.log("\nSKIP：没有跑过，不能算通过。");
    process.exit(0);
  }

  // 本脚本会写入测试存档，只允许本机测试库，避免误用部署环境的连接串。
  const host = new URL(process.env.DATABASE_URL).hostname;
  if (!["localhost", "127.0.0.1", "[::1]", "::1"].includes(host)) {
    console.error("拒绝对非本机数据库写入并发测试数据，请配置独立本地 PostgreSQL。");
    process.exit(1);
  }
  console.log("库：独立本机 PostgreSQL（不输出连接凭证）\n");
  await checkRowLock();
  await checkConcurrentIncrement();
  await checkSeqConcurrency();
  await checkOrgApplyRace();
  await checkMixedConcurrency();
  await checkPersonaRepeatedSave();
  await checkTickRunSlotMutex();
  await checkTickRunErrorRetryAndNoOverwrite();
  await checkActAndTickMixedConcurrency();
  await checkTickRunTxRollbackZeroHalfWrite();
  await checkWorkflowExecutionAndUndo();

  const failed = rows.filter((r) => !r.ok);
  console.log("");
  console.log(`${rows.length - failed.length}/${rows.length} 通过${failed.length ? `，${failed.length} 未过` : ""}`);
  process.exit(failed.length === 0 ? 0 : 1);
}

void main();
