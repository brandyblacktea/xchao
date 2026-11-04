/**
 * 真 PG 双连接受控屏障：用 pg_blocking_pids() 确认等待方已被 holder 挡住，
 * 不用固定 sleep 猜测交错时刻（与 check-t07-postgres-concurrency.ts 同源）。
 */
import type postgres from "postgres";

export interface Probe<T> {
  promise: Promise<T>;
  state: () => { done: boolean; error?: unknown; value?: T };
}

export function probe<T>(promise: Promise<T>): Probe<T> {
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

export interface ControlledHolder {
  pid: number;
  finish: () => Promise<void>;
}

export async function startHolder(
  holderSql: postgres.Sql,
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

  const done = holderSql.begin(async (tx) => {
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

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function errMessage(err: unknown): string {
  if (err instanceof Error) return `${err.name}: ${err.message}`;
  return String(err);
}

export async function waitUntilBlockedBy(
  observerSql: postgres.Sql,
  holderPid: number,
  label: string,
  early: Probe<unknown>,
  timeoutMs = 15000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const rs = (await observerSql`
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
        throw new Error(`调用在到达锁等待前已结束（${label}）：${errMessage(st.error)}`);
      }
      throw new Error(`调用在到达锁等待前已成功返回（${label}），屏障未成立`);
    }
    await sleep(20);
  }
  throw new Error(`受控屏障超时：${label}（${timeoutMs}ms 内未出现被 holder ${holderPid} 阻塞的后端）`);
}

/** 回填/legacy 与 oral 行锁相同的 holder 锁序（先 FOR UPDATE pending oral，再 xact 150015）。 */
export async function lockOralBackfillOrder(tx: postgres.TransactionSql): Promise<void> {
  await tx.unsafe(`
    select id from public.governance_workflow
    where source_root_id is null
      and (
        (source_mode = 'single_message' and source_message_id is not null)
        or (source_mode = 'summon' and conversation_id is not null and summon_no is not null)
      )
    for update
  `);
  const locked = await tx<{ ok: boolean }[]>`
    select pg_try_advisory_xact_lock(150015) as ok
  `;
  if (!locked[0]?.ok) {
    throw new Error("holder：全局 xact advisory 150015 已被占用");
  }
}
