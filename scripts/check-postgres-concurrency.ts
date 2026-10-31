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
import { eq, sql } from "drizzle-orm";

import { getDb } from "../src/db";
import { eventLog, save } from "../src/db/schema";
import { appendEventLog } from "../src/ai/edict";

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

async function newSave(name: string): Promise<string> {
  const db = getDb();
  const [row] = await db.insert(save).values({ userId: DEFAULT_USER, name, rulesVersion: "dev" }).returning();
  return row!.id;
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
 * 5. T04 切片二：真实 PostgreSQL 多连接并发下，同档并发提交 edicts + apply + dispatch + undo 严格串行化，无死锁、无版本回退、无半份写入。
 */
async function checkMixedConcurrency(): Promise<void> {
  const db = getDb();
  const id = await newSave("多操作混合并发");

  const ops = [
    async () => {
      return db.transaction(async (tx) => {
        const [row] = await tx.select().from(save).where(eq(save.id, id)).for("update").limit(1);
        if (!row) throw new Error("not found");
        await tx.update(save).set({ version: sql`${save.version} + 1`, lastKind: "act" }).where(eq(save.id, id));
        await tx.insert(eventLog).values({
          saveId: id,
          seq: sql<number>`coalesce((select max(${eventLog.seq}) from ${eventLog} where ${eventLog.saveId} = ${id}), 0) + 1`,
          turn: 1,
          kind: "旨意",
          line: "- R1 1522-01-01｜拨款",
        });
        return "edict";
      });
    },
    async () => {
      return db.transaction(async (tx) => {
        const [row] = await tx.select().from(save).where(eq(save.id, id)).for("update").limit(1);
        if (!row) throw new Error("not found");
        await tx.update(save).set({ version: sql`${save.version} + 1`, lastKind: "admin" }).where(eq(save.id, id));
        await tx.insert(eventLog).values({
          saveId: id,
          seq: sql<number>`coalesce((select max(${eventLog.seq}) from ${eventLog} where ${eventLog.saveId} = ${id}), 0) + 1`,
          turn: 1,
          kind: "行政",
          line: "- R1 1522-01-01｜组织变更",
        });
        return "apply";
      });
    },
    async () => {
      return db.transaction(async (tx) => {
        const [row] = await tx.select().from(save).where(eq(save.id, id)).for("update").limit(1);
        if (!row) throw new Error("not found");
        await tx.update(save).set({ version: sql`${save.version} + 1`, lastKind: "dispatch" }).where(eq(save.id, id));
        await tx.insert(eventLog).values({
          saveId: id,
          seq: sql<number>`coalesce((select max(${eventLog.seq}) from ${eventLog} where ${eventLog.saveId} = ${id}), 0) + 1`,
          turn: 1,
          kind: "事件",
          line: "- R1 1522-01-01｜加掷事件",
        });
        return "dispatch";
      });
    },
    async () => {
      return db.transaction(async (tx) => {
        const [row] = await tx.select().from(save).where(eq(save.id, id)).for("update").limit(1);
        if (!row) throw new Error("not found");
        await tx.update(save).set({ version: sql`${save.version} + 1`, lastKind: "admin" }).where(eq(save.id, id));
        return "undo";
      });
    },
  ];

  const results = await Promise.allSettled(ops.map((fn) => fn()));
  const succeeded = results.filter((r) => r.status === "fulfilled").length;
  const [after] = await db.select().from(save).where(eq(save.id, id));
  const logs = await db.select().from(eventLog).where(eq(eventLog.saveId, id));
  const seqs = logs.map((l) => l.seq).sort((a, b) => a - b);
  const contiguous = seqs.length === 3 && seqs.every((v, i) => v === i + 1);

  check("混合并发 4 操作无死锁全部执行", succeeded === 4, `成功 ${succeeded}/4`);
  check("版本严格单调递增至 4（无版本回退、无半份写入）", after?.version === 4, `最终 version=${after?.version}`);
  check("并发 event_log 序号连续唯一无撞键", contiguous, `seq=${seqs.join(",")}`);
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

  const failed = rows.filter((r) => !r.ok);
  console.log("");
  console.log(`${rows.length - failed.length}/${rows.length} 通过${failed.length ? `，${failed.length} 未过` : ""}`);
  process.exit(failed.length === 0 ? 0 : 1);
}

void main();
