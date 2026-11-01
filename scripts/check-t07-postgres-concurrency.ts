#!/usr/bin/env tsx
/**
 * T07 第二切片 R6：真实 PostgreSQL **受控屏障**并发验证。
 *
 * 与既有 `scripts/check-postgres-concurrency.ts` 的区别：那个脚本用 sleep 等「大概阻塞了」，
 * 本脚本用 `pg_blocking_pids()` 轮询到「等待方的后端确实被 holder 后端挡住」才继续，
 * 是一个可控屏障——不会因为机器快慢出现「屏障没到就放锁」的假通过。
 *
 * 四个场景（均调用**公开服务函数**，不依赖 executor/draft 的私有实现）：
 *
 * A. execute 锁外预读后阻塞在 save 行锁；期间用真实 `updateWorkflowDraft` +
 *    `reviewWorkflowDraft`（R10 确认令牌）把工作流改到 r3 并重新批准；释放锁后 execute 必须抛
 *    `RevisionConflictError`，且 save.version / world / event_log / 备份 / executed_version
 *    零变化，执行幂等键无残留行。
 * B. 同样阻塞期间直接用 SQL 把工作流切成 `org_change` + `ops`（revision 仍为 1，
 *    模拟绕过版本 CAS 的写入）；释放后 execute 必须在锁内类型核对处拒绝
 *    （`RevisionConflictError` 且信息含「类型」），世界零写、executed_version 为空。
 * B2. apply 类的 R4 唯一未覆盖分支：同样阻塞期间直接 SQL 把 `actionPayload.actor`
 *    换成另一经手人并重算 approved_payload_fp（revision 仍为 1）；释放后 execute
 *    必须在锁内「有效经手人」核对处拒绝（`RevisionConflictError` 含「有效经手人」），
 *    引擎零调用、世界零写、executed_version 为空。
 * C. `updateWorkflowDraft`（PATCH）与并发 voided：holder 锁 workflow 行，PATCH 的
 *    UPDATE 等到屏障；holder 置 voided 提交后，PATCH 必须抛 `InvalidStateError`，
 *    voided / revision / executedVersion / title 保持，save / save_file 零变化。
 * D. `withdrawWorkflowDraft` 与并发 voided：同上。
 *
 * 用法（只允许本机隔离库）：
 *
 *   DATABASE_URL=postgres://xx@127.0.0.1:5432/xchao_t07_r6 npx tsx scripts/check-t07-postgres-concurrency.ts
 *
 * 连接布局：业务函数走 `getDb()`（drizzle postgres-js，pool max 3）；
 * holder/observer 各用一条**独立 raw 连接**（application_name 分别 t07-holder /
 * t07-observer），不占业务池，避免 pool 耗尽把屏障自己堵死。
 *
 * 退出码：0 全过；1 有失败；没配 DATABASE_URL 时显式 SKIP 并说明「没有跑过，不算通过」。
 */
import { eq } from "drizzle-orm";
import postgres from "postgres";

import { getDb } from "../src/db";
import {
  appUser,
  eventLog,
  governanceWorkflow,
  idempotency,
  save as saveTable,
} from "../src/db/schema";
import { listDirEntries, sha256, writeDir } from "../src/engine-client/dir";
import { scopedIdempotencyKey } from "../src/engine-client/run";
import { payloadFingerprint } from "../src/lib/api";
import { ledgerKey } from "../src/lib/org/changes/undo-ledger";
import {
  InvalidStateError,
  RevisionConflictError,
  reviewWorkflowDraft,
  updateWorkflowDraft,
  withdrawWorkflowDraft,
} from "../src/lib/workflow/draft";
import { issuePayloadConfirmation } from "../src/lib/workflow/confirmation";
import { executeApprovedWorkflow } from "../src/lib/workflow/executor";
import { buildExecutablePayload } from "../src/lib/workflow/payload";

const rows: { name: string; ok: boolean; detail: string }[] = [];
function check(name: string, ok: boolean, detail = ""): void {
  rows.push({ name, ok, detail });
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? "  — " + detail : ""}`);
}
function skip(name: string, why: string): void {
  rows.push({ name, ok: true, detail: "SKIP" });
  console.log(`SKIP  ${name}  — ${why}`);
}

// ── 环境闸 ───────────────────────────────────────────────────────────
const url = process.env.DATABASE_URL ?? "";
if (!url) {
  skip("T07 真实 PostgreSQL 受控屏障并发检查", "未配 DATABASE_URL（本机隔离库；见文件头用法）");
  console.log("\nSKIP：没有跑过，不能算通过。");
  process.exit(0);
}
const LOCAL_HOSTS = ["localhost", "127.0.0.1", "[::1]", "::1"];
const host = new URL(url).hostname;
if (!LOCAL_HOSTS.includes(host)) {
  console.error("FAIL  拒绝对非本机数据库写入受控屏障并发测试数据（请用独立本地 PostgreSQL）。");
  process.exit(1);
}

const DEFAULT_USER = "00000000-0000-0000-0000-000000000001";
const HOLDER_APP = "t07-holder";
const OBSERVER_APP = "t07-observer";

const roster = [
  { name: "沈清漪", post: "首辅·内阁", org: "朝廷", fac: "neige", fen: "票拟" },
  { name: "秦惊鸿", post: "兵部", org: "朝廷", fac: "neige", fen: "戎政" },
  { name: "温若兰", post: "户部", org: "朝廷", fac: "neige", fen: "度支" },
];

const db = getDb();
const holder = postgres(url, { max: 1, prepare: false, connection: { application_name: HOLDER_APP } });
const observer = postgres(url, {
  max: 1,
  prepare: false,
  connection: { application_name: OBSERVER_APP },
  onnotice: () => {},
});

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function errMessage(err: unknown): string {
  if (err instanceof Error) return `${err.name}: ${err.message}`;
  return String(err);
}

/** 版本冲突：优先认 RevisionConflictError，再兜住同名/等价 409 冲突。 */
function isRevisionConflict(err: unknown): boolean {
  if (err instanceof RevisionConflictError) return true;
  return (
    typeof err === "object" &&
    err !== null &&
    (err as { name?: unknown }).name === "RevisionConflictError"
  );
}

/** 状态机冲突：InvalidStateError（例如 voided 后不允许改草稿/撤回）。 */
function isInvalidState(err: unknown): boolean {
  if (err instanceof InvalidStateError) return true;
  return (
    typeof err === "object" &&
    err !== null &&
    (err as { name?: unknown }).name === "InvalidStateError"
  );
}

// ── 种子与观测辅助 ───────────────────────────────────────────────────
/** 确保默认用户存在（迁移脚本可能重建过 schema）。 */
async function ensureDefaultUser(): Promise<void> {
  await db
    .insert(appUser)
    .values({
      id: DEFAULT_USER,
      email: "emperor@xchao.local",
      displayName: "皇帝",
      role: "admin",
      allowed: true,
    })
    .onConflictDoNothing();
}

/** 建一个 version=1 的存档，并用产品写盘函数写最小 world.json / log.md。 */
async function newSaveWithWorld(name: string): Promise<string> {
  const [row] = await db
    .insert(saveTable)
    .values({ userId: DEFAULT_USER, name, rulesVersion: "dev", version: 1 })
    .returning();
  const saveId = row!.id;
  const world = {
    turn: 1,
    date: "1522-01-01",
    seed: 20261031,
    roster,
    active: false,
  };
  const files: Record<string, Buffer> = {
    "world.json": Buffer.from(JSON.stringify(world, null, 2), "utf8"),
    "log.md": Buffer.from("# 起居注\n\n- R1 1522-01-01｜R6 受控屏障并发用例\n", "utf8"),
  };
  await db.transaction((tx) => writeDir(tx, saveId, files));
  return saveId;
}

interface DirSnapshot {
  count: number;
  digest: string;
  worldSha: string;
  backups: string[];
}

/** 目录整体快照：全路径 + sha256 的摘要，任何半写都会变。 */
async function snapshotDir(saveId: string): Promise<DirSnapshot> {
  const entries = await listDirEntries(db, saveId);
  const sorted = [...entries].sort((a, b) => a.path.localeCompare(b.path));
  const digest = sha256(
    Buffer.from(sorted.map((e) => `${e.path}:${e.sha256}`).join("\n"), "utf8"),
  );
  const world = sorted.find((e) => e.path === "world.json");
  return {
    count: sorted.length,
    digest,
    worldSha: world?.sha256 ?? "",
    backups: sorted.filter((e) => e.path.startsWith("backups/")).map((e) => e.path),
  };
}

async function saveVersion(saveId: string): Promise<number> {
  const [row] = await db
    .select({ version: saveTable.version })
    .from(saveTable)
    .where(eq(saveTable.id, saveId));
  return row?.version ?? -1;
}

async function eventCount(saveId: string): Promise<number> {
  const list = await db.select({ id: eventLog.id }).from(eventLog).where(eq(eventLog.saveId, saveId));
  return list.length;
}

async function workflowRow(workflowId: string) {
  const [row] = await db
    .select()
    .from(governanceWorkflow)
    .where(eq(governanceWorkflow.id, workflowId));
  if (!row) throw new Error(`工作流 ${workflowId} 不存在`);
  return row;
}

async function idempotencyCount(key: string): Promise<number> {
  const list = await db.select({ key: idempotency.key }).from(idempotency).where(eq(idempotency.key, key));
  return list.length;
}

interface Budget {
  version: number;
  dir: DirSnapshot;
  events: number;
  wf: Awaited<ReturnType<typeof workflowRow>>;
}

async function snapshotBudget(saveId: string, workflowId: string): Promise<Budget> {
  return {
    version: await saveVersion(saveId),
    dir: await snapshotDir(saveId),
    events: await eventCount(saveId),
    wf: await workflowRow(workflowId),
  };
}

// ── 受控屏障 ─────────────────────────────────────────────────────────
interface Probe<T> {
  promise: Promise<T>;
  state: () => { done: boolean; error?: unknown; value?: T };
}

/** 给 promise 挂上早停探针（顺便消化 rejection，避免 unhandled）。 */
function probe<T>(promise: Promise<T>): Probe<T> {
  const state: { done: boolean; error?: unknown; value?: T } = { done: false };
  void promise.then(
    (value) => {
      state.done = true;
      state.value = value;
    },
    (error: unknown) => {
      state.done = true;
      state.error = error;
    },
  );
  return { promise, state: () => state };
}

interface ControlledHolder {
  pid: number;
  /** 主线程确认屏障已到后：执行 holder 侧收尾 SQL（可选）并提交，释放锁。 */
  finish: () => Promise<void>;
}

/**
 * 起一个持锁的 holder 事务；`lock(tx)` 里写 FOR UPDATE。
 * 事务内先取自身 backend pid，锁住后通过 `ready` 通知主线程。
 */
async function startHolder(
  lock: (tx: postgres.TransactionSql) => Promise<unknown>,
  onRelease?: (tx: postgres.TransactionSql) => Promise<unknown>,
): Promise<ControlledHolder> {
  let pid = 0;
  let signalReady!: () => void;
  const ready = new Promise<void>((resolve) => {
    signalReady = resolve;
  });
  let signalFinish!: () => void;
  const finishGate = new Promise<void>((resolve) => {
    signalFinish = resolve;
  });

  const done = holder.begin(async (tx) => {
    const rs = (await tx`select pg_backend_pid() as pid`) as unknown as { pid: number }[];
    pid = Number(rs[0]!.pid);
    await lock(tx);
    signalReady();
    await finishGate;
    if (onRelease) await onRelease(tx);
  });

  await ready;
  return {
    pid,
    finish: async () => {
      signalFinish();
      await done;
    },
  };
}

/**
 * 受控屏障：轮询 `pg_stat_activity`，直到存在一个**被 holder 后端阻塞**的后端。
 * 用 `pg_blocking_pids()` 精确判定「是不是被这个 holder 挡住的」，而不是数锁等待总数。
 * 如果业务 promise 在到达阻塞前就结束了（成功或失败），直接报错——避免屏障空等。
 */
async function waitUntilBlockedBy(
  holderPid: number,
  label: string,
  early: Probe<unknown>,
  timeoutMs = 15000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const rs = (await observer`
      select count(*)::int as n
      from pg_stat_activity
      where datname = current_database()
        and pid <> pg_backend_pid()
        and ${holderPid}::int = any(pg_blocking_pids(pid))
    `) as unknown as { n: number }[];
    if (Number(rs[0]!.n) > 0) return;

    const st = early.state();
    if (st.done) {
      if (st.error !== undefined) {
        throw new Error(`服务调用在到达锁等待前已结束（${label}）：${errMessage(st.error)}`);
      }
      throw new Error(`服务调用在到达锁等待前已成功返回（${label}），屏障未成立`);
    }
    await sleep(20);
  }
  throw new Error(`受控屏障超时：${label}（${timeoutMs}ms 内没有出现被 holder ${holderPid} 阻塞的后端）`);
}

// ── 工作流种子 ───────────────────────────────────────────────────────
const EDICT_PAYLOAD = {
  argv: ["act", "--type", "赏赐", "--target", "边军", "--amount", "100"],
};

async function insertApprovedWorkflow(
  saveId: string,
  title: string,
  oracleText: string,
  actionPayload: Record<string, unknown>,
): Promise<string> {
  const fp = payloadFingerprint({ oracleText, actionPayload });
  const [row] = await db
    .insert(governanceWorkflow)
    .values({
      saveId,
      userId: DEFAULT_USER,
      sourceType: "chat",
      intentType: "oral_edict",
      title,
      oracleText,
      actionPayload,
      status: "approved",
      revision: 1,
      approvedPayloadFp: fp,
      approvedOrgRevision: 0,
      approvedBy: "emperor",
    })
    .returning();
  return row!.id;
}

async function insertAwaitingWorkflow(
  saveId: string,
  title: string,
  revision: number,
  executedVersion: number | null,
): Promise<string> {
  const [row] = await db
    .insert(governanceWorkflow)
    .values({
      saveId,
      userId: DEFAULT_USER,
      sourceType: "chat",
      intentType: "oral_edict",
      title,
      oracleText: "加赏边军百两",
      actionPayload: EDICT_PAYLOAD,
      status: "awaiting_review",
      revision,
      executedVersion,
      executedLedgerKey: executedVersion != null ? ledgerKey(saveId, executedVersion) : null,
    })
    .returning();
  return row!.id;
}

// ── 场景 A：execute 预读后等 save 锁，期间「修改 + 重新批准」────────────
/**
 * 与任务卡文字的一处必要偏离（已在交付简报里说明）：
 * 任务卡 A 要求在 **approved** 行上直接调 `updateWorkflowDraft`。但第一切片契约 §2.3
 * 与既有测试明确：只有 `draft` / `awaiting_review` 可改，`approved` 调 PATCH 是 409
 * 「不允许修改草稿」——products 里不存在「编辑已批准工作流」的公开路径。
 *
 * 所以本场景改成等价、可执行的构造：以 `awaiting_review r1` 起手 →
 * execute 带着 `expectedRevision: 1` 在锁外预读 r1 后阻塞在 save 行锁 →
 * 阻塞期间用**真实** `updateWorkflowDraft`（r1→r2）+ `reviewWorkflowDraft`
 * （r2→r3 approved）完成「修改 + 重新批准」→ 释放锁后 execute 必须在锁内
 * 发现 revision 已到 r3 而拒绝。断言与任务卡完全一致（r1→r3）。
 */
async function scenarioA(): Promise<void> {
  const saveId = await newSaveWithWorld("R6-A execute 预读后等 save 锁");
  const workflowId = await insertAwaitingWorkflow(saveId, "加赏边军案", 1, null);
  const before = await snapshotBudget(saveId, workflowId);

  let controlled: ControlledHolder | null = null;
  let execPromise: Probe<unknown> | null = null;
  try {
    // ① holder：BEGIN; SELECT save FOR UPDATE
    controlled = await startHolder(
      (tx) => tx`select id from save where id = ${saveId} for update`,
    );

    // ② 启动执行（锁外预读 r1 后，事务内 ② 取 save 行锁会阻塞）
    execPromise = probe(
      executeApprovedWorkflow({
        userId: DEFAULT_USER,
        saveId,
        workflowId,
        expectedRevision: 1,
      }),
    );
    await waitUntilBlockedBy(controlled.pid, "execute 等待 save 行锁", execPromise);
    check(
      "A 屏障：execute 的真实事务已阻塞在被 holder 持有的 save 行锁上",
      true,
      `holder backend pid=${controlled.pid}`,
    );

    // ③ 阻塞期间：真实服务函数修改草稿并重新批准（r1 → r2 → r3）
    const edited = await db.transaction((tx) =>
      updateWorkflowDraft(tx, {
        saveId,
        userId: DEFAULT_USER,
        workflowId,
        expectedRevision: 1,
        title: "改后方案",
      }),
    );
    // R10：批准必须携带与当前 revision/载荷绑定的确认令牌。
    const builtForApproval = buildExecutablePayload(edited.actionPayload);
    if (!builtForApproval.ok) {
      throw new Error(
        `A 场景：修改后的载荷不可执行（${builtForApproval.errorCode}）：${builtForApproval.message}`,
      );
    }
    const approval = issuePayloadConfirmation({
      userId: DEFAULT_USER,
      saveId,
      workflowId,
      revision: edited.revision,
      oracleText: edited.oracleText,
      actionPayload: builtForApproval.actionPayload,
    });
    const reapproved = await db.transaction((tx) =>
      reviewWorkflowDraft(tx, {
        saveId,
        userId: DEFAULT_USER,
        workflowId,
        expectedRevision: 2,
        action: "approve",
        approvedBy: "emperor",
        confirmationToken: approval.token,
      }),
    );
    check(
      "A 期间：真实 updateWorkflowDraft + reviewWorkflowDraft 把工作流改到 r3 并重新批准",
      edited.revision === 2 &&
        reapproved.revision === 3 &&
        reapproved.status === "approved" &&
        reapproved.title === "改后方案",
      `edit r=${edited.revision}, approve r=${reapproved.revision}, status=${reapproved.status}`,
    );

    // ④ 释放 save 行锁，等执行事务醒来
    await controlled.finish();
    controlled = null;

    const outcome = await execPromise.promise.then(
      (value) => ({ ok: true as const, value }),
      (error: unknown) => ({ ok: false as const, error }),
    );
    check(
      "A execute 在锁内发现 revision 已变，抛出版本冲突（RevisionConflictError / 409）",
      !outcome.ok && isRevisionConflict(outcome.error),
      outcome.ok ? "execute 竟然成功返回" : errMessage(outcome.error),
    );

    const after = await snapshotBudget(saveId, workflowId);
    check(
      "A save.version 未被这次执行推进（零写）",
      after.version === before.version,
      `before=${before.version}, after=${after.version}`,
    );
    check(
      "A 世界（save_file 全目录）零写入",
      after.dir.digest === before.dir.digest && after.dir.count === before.dir.count,
      `before=${before.dir.count} 文件/${before.dir.digest.slice(0, 12)}…, after=${after.dir.count} 文件/${after.dir.digest.slice(0, 12)}…`,
    );
    check(
      "A world.json 内容 sha 不变",
      before.dir.worldSha.length > 0 && after.dir.worldSha === before.dir.worldSha,
      `sha=${after.dir.worldSha.slice(0, 16)}…`,
    );
    check(
      "A event_log 与备份清单零变化",
      after.events === before.events &&
        after.dir.backups.join(",") === before.dir.backups.join(","),
      `events ${before.events}→${after.events}, backups=${after.dir.backups.length}`,
    );
    check(
      "A workflow 最终 revision=3 / status=approved / title 改后方案 / executedVersion 为空",
      after.wf.revision === 3 &&
        after.wf.status === "approved" &&
        after.wf.title === "改后方案" &&
        after.wf.approvedPayloadFp != null &&
        after.wf.executedVersion == null &&
        after.wf.executedLedgerKey == null,
      `r=${after.wf.revision}, status=${after.wf.status}, title=${after.wf.title}, executedVersion=${String(after.wf.executedVersion)}`,
    );
    const execKey = scopedIdempotencyKey("edicts", DEFAULT_USER, saveId, `wf:${workflowId}:r1`);
    check(
      "A 冲突回滚后执行幂等键无残留行（pending 一并回滚）",
      (await idempotencyCount(execKey)) === 0,
      `key=${execKey.slice(0, 28)}…`,
    );
  } finally {
    if (controlled) await controlled.finish();
    if (execPromise) await execPromise.promise.catch(() => {});
  }
}

// ── 场景 B：阻塞期间异类型切换（revision 不变）────────────────────────
async function scenarioB(): Promise<void> {
  const saveId = await newSaveWithWorld("R6-B 阻塞期间异类型切换");
  const workflowId = await insertApprovedWorkflow(saveId, "加赏边军案", "加赏边军百两", EDICT_PAYLOAD);
  const before = await snapshotBudget(saveId, workflowId);

  let controlled: ControlledHolder | null = null;
  let execPromise: Probe<unknown> | null = null;
  try {
    controlled = await startHolder(
      (tx) => tx`select id from save where id = ${saveId} for update`,
    );
    execPromise = probe(
      executeApprovedWorkflow({
        userId: DEFAULT_USER,
        saveId,
        workflowId,
        expectedRevision: 1,
      }),
    );
    await waitUntilBlockedBy(controlled.pid, "execute 等待 save 行锁", execPromise);
    check(
      "B 屏障：execute 的真实事务已阻塞在被 holder 持有的 save 行锁上",
      true,
      `holder backend pid=${controlled.pid}`,
    );

    // 阻塞期间直接 SQL 改类型（模拟绕过版本 CAS 的写入）：intent_type 改 org_change +
    // ops 载荷，并重算 approved_payload_fp，但 revision 保持 1。
    const orgPayload = { ops: [{ op: "enable-org-ext" }] };
    const newFp = payloadFingerprint({ oracleText: before.wf.oracleText, actionPayload: orgPayload });
    const updated = await db
      .update(governanceWorkflow)
      .set({
        intentType: "org_change",
        actionPayload: orgPayload,
        approvedPayloadFp: newFp,
      })
      .where(eq(governanceWorkflow.id, workflowId))
      .returning();
    check(
      "B 期间：类型被改成 org_change + ops，revision 仍保持 1（绕过版本 CAS 的写入）",
      updated.length === 1 && updated[0]!.revision === 1,
      `rows=${updated.length}, revision=${updated[0]?.revision}`,
    );

    await controlled.finish();
    controlled = null;

    const outcome = await execPromise.promise.then(
      (value) => ({ ok: true as const, value }),
      (error: unknown) => ({ ok: false as const, error }),
    );
    check(
      "B execute 在锁内类型核对处拒绝（RevisionConflictError，错误信息含「类型」）",
      !outcome.ok && isRevisionConflict(outcome.error) && errMessage(outcome.error).includes("类型"),
      outcome.ok ? "execute 竟然成功返回" : errMessage(outcome.error),
    );

    const after = await snapshotBudget(saveId, workflowId);
    check(
      "B 世界（save_file 全目录）零写入，save.version 不变",
      after.dir.digest === before.dir.digest &&
        after.dir.count === before.dir.count &&
        after.version === before.version,
      `version ${before.version}→${after.version}, dir ${before.dir.count}→${after.dir.count}`,
    );
    check(
      "B event_log 与备份清单零变化",
      after.events === before.events &&
        after.dir.backups.join(",") === before.dir.backups.join(","),
      `events ${before.events}→${after.events}, backups=${after.dir.backups.length}`,
    );
    check(
      "B workflow 保持 revision=1 / status=approved / executedVersion 为空",
      after.wf.revision === 1 &&
        after.wf.status === "approved" &&
        after.wf.executedVersion == null &&
        after.wf.executedLedgerKey == null,
      `r=${after.wf.revision}, status=${after.wf.status}, executedVersion=${String(after.wf.executedVersion)}`,
    );
    const edictKey = scopedIdempotencyKey("edicts", DEFAULT_USER, saveId, `wf:${workflowId}:r1`);
    const applyKey = scopedIdempotencyKey("apply", DEFAULT_USER, saveId, `wf:${workflowId}:r1`);
    check(
      "B 执行幂等键无残留行（edicts 域与 apply 域都为空）",
      (await idempotencyCount(edictKey)) === 0 && (await idempotencyCount(applyKey)) === 0,
      `edicts=${await idempotencyCount(edictKey)}, apply=${await idempotencyCount(applyKey)}`,
    );
  } finally {
    if (controlled) await controlled.finish();
    if (execPromise) await execPromise.promise.catch(() => {});
  }
}

/**
 * 场景 B2（R4 缺口）：apply 类执行在锁外预读后等 save 锁，期间直接 SQL 把
 * `actionPayload.actor` 换成另一个经手人并重算 approved_payload_fp，revision 保持 1。
 * 释放锁后 execute 必须在锁内「有效经手人」核对处拒绝——否则同一 workflowId+revision
 * 会被甲、乙两个经手人分别执行（R4 裁决：不同有效 actor 必须 409 且零写）。
 *
 * 为什么直接 SQL：产品里没有「改已批准载荷」的公开入口，本场景模拟的是绕过版本 CAS
 * 的写入（与 R2 的威胁模型一致：锁内必须自校验，不能信任锁外预读）。
 */
async function scenarioB2(): Promise<void> {
  const saveId = await newSaveWithWorld("R6-B2 阻塞期间有效经手人切换");
  const originalActor = "温若兰";
  const swappedActor = "沈清漪";
  const applyPayload: Record<string, unknown> = {
    ops: [{ op: "enable-org-ext" }],
    actor: originalActor,
  };
  const workflowId = await insertApprovedWorkflow(saveId, "启用工部外委", "着启用工部外委", applyPayload);
  const before = await snapshotBudget(saveId, workflowId);

  let controlled: ControlledHolder | null = null;
  let execPromise: Probe<unknown> | null = null;
  try {
    controlled = await startHolder(
      (tx) => tx`select id from save where id = ${saveId} for update`,
    );
    execPromise = probe(
      executeApprovedWorkflow({
        userId: DEFAULT_USER,
        saveId,
        workflowId,
        expectedRevision: 1,
      }),
    );
    await waitUntilBlockedBy(controlled.pid, "execute 等待 save 行锁", execPromise);
    check(
      "B2 屏障：apply 类 execute 的真实事务已阻塞在被 holder 持有的 save 行锁上",
      true,
      `holder backend pid=${controlled.pid}`,
    );

    // 阻塞期间换经手人并重算批准指纹；revision 故意保持 1（绕过版本 CAS）
    const swappedPayload: Record<string, unknown> = { ops: [{ op: "enable-org-ext" }], actor: swappedActor };
    const newFp = payloadFingerprint({
      oracleText: before.wf.oracleText,
      actionPayload: swappedPayload,
    });
    const updated = await db
      .update(governanceWorkflow)
      .set({ actionPayload: swappedPayload, approvedPayloadFp: newFp })
      .where(eq(governanceWorkflow.id, workflowId))
      .returning();
    check(
      "B2 期间：有效经手人从「温若兰」改为「沈清漪」且 revision 仍为 1",
      updated.length === 1 &&
        updated[0]!.revision === 1 &&
        (updated[0]!.actionPayload as Record<string, unknown>).actor === swappedActor,
      `rows=${updated.length}, revision=${updated[0]?.revision}, actor=${(updated[0]?.actionPayload as Record<string, unknown> | undefined)?.actor}`,
    );

    await controlled.finish();
    controlled = null;

    const outcome = await execPromise.promise.then(
      (value) => ({ ok: true as const, value }),
      (error: unknown) => ({ ok: false as const, error }),
    );
    check(
      "B2 execute 在锁内「有效经手人」核对处拒绝（RevisionConflictError，信息含「有效经手人」）",
      !outcome.ok && isRevisionConflict(outcome.error) && errMessage(outcome.error).includes("有效经手人"),
      outcome.ok ? "execute 竟然成功返回" : errMessage(outcome.error),
    );

    const after = await snapshotBudget(saveId, workflowId);
    check(
      "B2 引擎零调用 / 世界零写：save.version、save_file 全目录、event_log、备份清单均不变",
      after.version === before.version &&
        after.dir.digest === before.dir.digest &&
        after.dir.count === before.dir.count &&
        after.events === before.events &&
        after.dir.backups.join(",") === before.dir.backups.join(","),
      `version ${before.version}→${after.version}, dir ${before.dir.count}→${after.dir.count}, events ${before.events}→${after.events}`,
    );
    check(
      "B2 workflow 保持 revision=1 / status=approved / executedVersion 为空",
      after.wf.revision === 1 &&
        after.wf.status === "approved" &&
        after.wf.executedVersion == null &&
        after.wf.executedLedgerKey == null,
      `r=${after.wf.revision}, status=${after.wf.status}, executedVersion=${String(after.wf.executedVersion)}`,
    );
    const applyKey = scopedIdempotencyKey("apply", DEFAULT_USER, saveId, `wf:${workflowId}:r1`);
    check(
      "B2 执行幂等键无残留行（apply 域）",
      (await idempotencyCount(applyKey)) === 0,
      `apply=${await idempotencyCount(applyKey)}`,
    );
  } finally {
    if (controlled) await controlled.finish();
    if (execPromise) await execPromise.promise.catch(() => {});
  }
}

/**
 * 场景 C/D 的共同骨架：holder 锁 workflow 行；业务 PATCH/withdraw 读后 UPDATE 阻塞；
 * 屏障后 holder 把该行置 voided 并提交；业务调用必须 InvalidStateError 且零半写。
 */
async function scenarioPatchVsVoided(
  label: "C" | "D",
  call: (saveId: string, workflowId: string, expectedRevision: number) => Promise<unknown>,
  expectMessage: string,
  actionName: string,
): Promise<void> {
  const saveId = await newSaveWithWorld(`R6-${label} ${actionName} vs 并发 voided`);
  const revision = 2;
  const executedVersion = 5;
  const workflowId = await insertAwaitingWorkflow(saveId, "原方案", revision, executedVersion);
  const before = await snapshotBudget(saveId, workflowId);

  let controlled: ControlledHolder | null = null;
  let patchPromise: Probe<unknown> | null = null;
  try {
    // holder：锁住 workflow 行；释放时先把该行置 voided 再提交。
    controlled = await startHolder(
      (tx) => tx`select id from governance_workflow where id = ${workflowId} for update`,
      (tx) =>
        tx`update governance_workflow set status = 'voided', updated_at = now() where id = ${workflowId}`,
    );

    patchPromise = probe(call(saveId, workflowId, revision));
    await waitUntilBlockedBy(
      controlled.pid,
      `${actionName} 的 UPDATE 等待 workflow 行锁`,
      patchPromise,
    );
    check(
      `${label} 屏障：${actionName} 的真实事务已阻塞在被 holder 持有的 workflow 行锁上`,
      true,
      `holder backend pid=${controlled.pid}`,
    );

    // holder 置 voided 并提交 → 业务事务醒来后必须识别状态已变
    await controlled.finish();
    controlled = null;

    const outcome = await patchPromise.promise.then(
      (value) => ({ ok: true as const, value }),
      (error: unknown) => ({ ok: false as const, error }),
    );
    check(
      `${label} ${actionName} 在 voided 后必须抛 InvalidStateError（409 ${expectMessage}）`,
      !outcome.ok && isInvalidState(outcome.error) && errMessage(outcome.error).includes(expectMessage),
      outcome.ok ? `${actionName} 竟然成功返回` : errMessage(outcome.error),
    );

    const after = await snapshotBudget(saveId, workflowId);
    check(
      `${label} 最终 status=voided / revision=${revision} / executedVersion=${executedVersion} / title 原值`,
      after.wf.status === "voided" &&
        after.wf.revision === revision &&
        after.wf.executedVersion === executedVersion &&
        after.wf.title === "原方案" &&
        after.wf.executedLedgerKey === before.wf.executedLedgerKey,
      `status=${after.wf.status}, r=${after.wf.revision}, executedVersion=${String(after.wf.executedVersion)}, title=${after.wf.title}`,
    );
    check(
      `${label} 无半写：save_file 全目录 / event_log / save.version 零变化`,
      after.dir.digest === before.dir.digest &&
        after.dir.count === before.dir.count &&
        after.events === before.events &&
        after.version === before.version,
      `dir ${before.dir.count}→${after.dir.count}, events ${before.events}→${after.events}, version ${before.version}→${after.version}`,
    );
  } finally {
    if (controlled) await controlled.finish();
    if (patchPromise) await patchPromise.promise.catch(() => {});
  }
}

async function scenarioC(): Promise<void> {
  await scenarioPatchVsVoided(
    "C",
    (saveId, workflowId, expectedRevision) =>
      db.transaction((tx) =>
        updateWorkflowDraft(tx, {
          saveId,
          userId: DEFAULT_USER,
          workflowId,
          expectedRevision,
          title: "并发修改",
        }),
      ),
    "不允许修改草稿",
    "updateWorkflowDraft（PATCH）",
  );
}

async function scenarioD(): Promise<void> {
  await scenarioPatchVsVoided(
    "D",
    (saveId, workflowId, expectedRevision) =>
      db.transaction((tx) =>
        withdrawWorkflowDraft(tx, {
          saveId,
          userId: DEFAULT_USER,
          workflowId,
          expectedRevision,
        }),
      ),
    "不允许撤回",
    "withdrawWorkflowDraft（撤回）",
  );
}

// ── 入口 ─────────────────────────────────────────────────────────────
async function main(): Promise<void> {
  console.log("库：独立本机 PostgreSQL（不输出连接凭证）\n");
  await ensureDefaultUser();

  const scenarios: [string, () => Promise<void>][] = [
    ["A", scenarioA],
    ["B", scenarioB],
    ["B2", scenarioB2],
    ["C", scenarioC],
    ["D", scenarioD],
  ];
  for (const [name, run] of scenarios) {
    console.log(`\n— 场景 ${name} —`);
    try {
      await run();
    } catch (err) {
      check(`场景 ${name} 未抛意外异常`, false, errMessage(err));
    }
  }
}

let thrown: unknown = null;
try {
  await main();
} catch (err) {
  thrown = err;
  check("受控屏障并发检查未抛意外异常", false, errMessage(err));
} finally {
  await Promise.all([holder.end({ timeout: 10 }), observer.end({ timeout: 10 })]);
}

const failed = rows.filter((r) => !r.ok);
console.log("");
console.log(`${rows.length - failed.length}/${rows.length} 通过${failed.length ? `，${failed.length} 未过` : ""}`);
if (thrown) console.error(thrown instanceof Error ? thrown.stack ?? thrown.message : String(thrown));
process.exit(failed.length === 0 ? 0 : 1);
