import { createHash } from "node:crypto";

import { and, eq, sql } from "drizzle-orm";

import { getDb, type Db } from "@/db";
import { idempotency, save } from "@/db/schema";

import { orgWriteBlocked } from "@/lib/org/write-guard";
import { redeliverEngineEvents, type RedeliveryKind } from "@/lib/org/redeliver";

import { callEngine, type EngineResult } from "./client";
import { dirToPayload, loadDir, payloadToDir, sha256, writeDir, type Tx } from "./dir";

/**
 * 结算编排：**行锁 → 取档 → 跑引擎 → 落库**，全程一个事务。
 *
 * 为什么必须靠 Postgres 行锁：引擎里 `.auto.lock` 用的是 `fcntl`（`auto.py:127`），
 * 而每次请求都是独立临时目录、独立进程，那个文件锁**没有跨请求意义**。
 * 真正的串行化只能是 `SELECT … FROM save WHERE id=$1 FOR UPDATE`（SPEC §5.10）。
 *
 * 为什么整段包在一个事务里：报错要回滚到「没跑过」的状态（SPEC §5.3.3 末条）。
 * 事务里含着一次函数调用（几百毫秒到几秒），对单人游戏可以接受；
 * 代价是并发请求排队而不是双推，这正是要的效果。
 */

export type EngineKind = "act" | "open" | "tick" | "book" | "admin" | "import";

export interface RunOptions {
  saveId: string;
  argv: string[];
  kind: EngineKind;
  /** 乐观锁：客户端带上读到的 version，不匹配就是 409（防止基于旧状态的重复提交） */
  expectedVersion?: number;
  timeout?: number;
}

export interface RunOutcome {
  code: number;
  stdout: string;
  stderr: string;
  ms: number;
  /** 落库后的新版本号；未落库时等于原版本 */
  version: number;
  /** 是否真的写库了 */
  persisted: boolean;
  /** 引擎在报错路径上改动了存档（不该发生，出现即引擎 bug，日志要能看见） */
  dirtyOnError?: boolean;
}

/** 只有 0（成功）与 5（已推进、世外待票拟）会写档；其余退出码一律不落库。 */
const PERSIST_CODES = new Set([0, 5]);

export async function runInSave(opts: RunOptions): Promise<RunOutcome> {
  const db = getDb();
  return db.transaction(async (tx) => {
    // 1) 行锁：同档请求在这里排队，不会双推
    const [row] = await tx.select().from(save).where(eq(save.id, opts.saveId)).for("update").limit(1);
    if (!row) throw new Error("存档不存在：" + opts.saveId);
    if (opts.expectedVersion !== undefined && row.version !== opts.expectedVersion) {
      const err = new Error(`版本不匹配：库中 ${row.version}，请求 ${opts.expectedVersion}`);
      err.name = "VersionConflict";
      throw err;
    }

    // 2) 取整份目录
    const before = await loadDir(tx, opts.saveId);
    const payload = dirToPayload(trimForTransport(before));
    const hasOrgExt = worldHasOrgExt(before["world.json"]);
    const redeliveryKind: RedeliveryKind | null = hasOrgExt && ["act", "open", "tick"].includes(opts.argv[0] ?? "")
      ? (opts.argv[0] as RedeliveryKind)
      : null;
    // tick 的普通文本没有逐旬 res；启用组织扩展时才强制 --json 取结算。
    const argv = redeliveryKind === "tick" && !opts.argv.includes("--json")
      ? [...opts.argv, "--json"]
      : opts.argv;

    // 3) 跑引擎（网络/子进程调用；锁仍握着，这就是串行化）
    const result: EngineResult = await callEngine({
      argv,
      files: payload,
      timeout: opts.timeout,
    });

    // 4) 落库：仅成功码，且引擎确实交回了目录
    const persisted = PERSIST_CODES.has(result.code) && result.files !== null;
    let dirtyOnError = false;

    if (persisted) {
      const after = mergeBackups(before, payloadToDir(result.files!));
      // 启用组织扩展的 act/open/tick：引擎按旧职务名写的收件行撤回，按 org_ext 重投。
      // 无扩展时这个函数不碰目录（字节不变）。
      if (redeliveryKind) {
        await redeliverEngineEvents({ before, after, stdout: result.stdout, kind: redeliveryKind });
      }
      // `undo` 是唯一的“回退”入口：它把最近一次备份原样恢复（那份备份由受控
      // 流程写入，org_ext/roster 本身一致）。其余引擎写入仍须过只读闸。
      const isUndo = opts.argv[0] === "undo";
      if (!isUndo && orgWriteBlocked(before["world.json"], after["world.json"])) {
        return { code: 3, stdout: JSON.stringify({ 错误: "组织扩展处于只读阶段，任职/职权变更须通过后续受控流程" }),
          stderr: "", ms: result.ms, version: row.version, persisted: false };
      }
      await writeDir(tx, opts.saveId, after);
      const autoOn = worldAutoOn(after["world.json"]);
      await tx
        .update(save)
        .set({
          version: sql`${save.version} + 1`,
          lastKind: opts.kind,
          autoOn,
          updatedAt: sql`now()`,
        })
        .where(eq(save.id, opts.saveId));
    } else if (result.files) {
      // 报错却改了档：记下来（不影响返回，落库仍然不做）
      dirtyOnError = digestChanged(before, payloadToDir(result.files));
    }

    return {
      code: result.code,
      stdout: result.stdout,
      stderr: result.stderr,
      ms: result.ms,
      version: persisted ? row.version + 1 : row.version,
      persisted,
      dirtyOnError,
    };
  });
}

/**
 * 传输裁剪：库里是**整目录**，但请求体只带引擎真正会读的东西。
 *
 * 为什么要裁：`Store.backup()` 每写一次都会把 `abm_state.npz` 一并拷进 `backups/`
 * （`sim.py:266`）。ABM 开着时单份 npz 约 700KB、备份留 10 份，整目录就有 7MB 上下，
 * base64 之后必然超过 Vercel 函数 4.5MB 的请求体上限。npz 本身已是压缩格式，再 gzip 也没用。
 *
 * 裁的规则不是白名单，而是从目录里推出来的：**`backups/` 只带最新一对**。
 * 依据是 `cmd_undo` 只读 `st.backups()[-1]`（`sim.py:1035`）——撤销一步只需要最新那份；
 * 撤第二步时，上一份早已在库里，下一次请求自然又成了「最新」。
 * 库里始终是完整目录，`/snapshots` 也照旧列全部。
 *
 * **媒体文件（`portraits/`）一律不送**（审阅 F2）：
 * 引擎（`sim.py` 等十个文件）从不读图，图片进请求体只是白白占额度。三张 600×900
 * 的普通 PNG 就能让 gzip 后的请求体到 4.89MB，超过 Vercel Functions 的 4.5MB 上限——
 * 那会让「上传过几套形象」影响之后每一次下旨与推进。
 *
 * 不送 ≠ 丢：`mergeBackups` 会把没送出去的媒体原样合回库里的目录，
 * 所以撤销、导出、页面读取都还能拿到完整的图。这条由
 * `tests/portrait-transport.test.ts` 守着。
 */
const BACKUP_PREFIX = "backups/";

/** 媒体前缀：这些是**存进 `save_file` 但不是引擎输入**的东西。 */
const MEDIA_PREFIXES = ["portraits/"] as const;

/** 这个路径是媒体（不进引擎载荷）吗。 */
export function isMediaPath(path: string): boolean {
  return MEDIA_PREFIXES.some((p) => path.startsWith(p));
}

export function trimForTransport(dir: Record<string, Buffer>): Record<string, Buffer> {
  const out: Record<string, Buffer> = {};
  for (const [path, buf] of Object.entries(dir)) {
    if (path.startsWith(BACKUP_PREFIX)) continue;
    // 引擎不读媒体；送过去只会把请求体撑爆（见上面注释）
    if (isMediaPath(path)) continue;
    out[path] = buf;
  }
  for (const path of sentBackupPaths(dir)) out[path] = dir[path]!;
  return out;
}

/**
 * 把函数回传的目录合回库里的整目录。
 *
 * `backups/` 之外的路径以函数回传为准（引擎写什么就是什么，多出来的删掉）；
 * **没送出去**的备份原样保留——否则撤第二步时会把历史备份删光。
 * 送出去的那份若被 `undo` 删了，就是真删（不能补回来，否则撤销无效）。
 * 最后按 `sim.py:268` 的规矩只留 10 份最新的。
 */
export function mergeBackups(before: Record<string, Buffer>, after: Record<string, Buffer>): Record<string, Buffer> {
  const merged: Record<string, Buffer> = { ...after };
  const sent = sentBackupPaths(before);

  for (const [path, buf] of Object.entries(before)) {
    // 没送出去的备份原样保留（否则撤第二步时会把历史备份删光）
    // 没送出去的**媒体**也原样保留（引擎从不读图，它回传的目录里当然没有图）
    if (!path.startsWith(BACKUP_PREFIX) && !isMediaPath(path)) continue;
    if (sent.has(path)) continue; // 送出去的以引擎回传为准（含被 undo 删掉）
    merged[path] = buf;
  }

  // 只留 10 份最新（与引擎自己的轮转口径一致：按文件名排序即按时间先后）
  const jsons = Object.keys(merged)
    .filter((p) => p.startsWith(BACKUP_PREFIX) && p.endsWith(".json"))
    .sort();
  for (const stale of jsons.slice(0, Math.max(0, jsons.length - 10))) {
    delete merged[stale];
    delete merged[stale.replace(/\.json$/, ".npz")];
  }
  return merged;
}

/** 送出去的那一对（json + 同名 npz）。裁剪与合并必须用同一套规则。 */
export function sentBackupPaths(dir: Record<string, Buffer>): Set<string> {
  const out = new Set<string>();
  const newestJson = Object.keys(dir)
    .filter((p) => p.startsWith(BACKUP_PREFIX) && p.endsWith(".json"))
    .sort()
    .at(-1);
  if (!newestJson) return out;
  out.add(newestJson);
  const npz = newestJson.replace(/\.json$/, ".npz");
  if (dir[npz]) out.add(npz);
  return out;
}

function worldHasOrgExt(raw: Buffer | undefined): boolean {
  if (!raw) return false;
  try {
    const w = JSON.parse(raw.toString("utf8")) as { org_ext?: unknown };
    return w.org_ext !== undefined && w.org_ext !== null;
  } catch {
    return false;
  }
}

function worldAutoOn(raw: Buffer | undefined): boolean {
  if (!raw) return false;
  try {
    const w = JSON.parse(raw.toString("utf8")) as { auto?: unknown };
    return Boolean(w.auto);
  } catch {
    return false;
  }
}

function digestChanged(before: Record<string, Buffer>, after: Record<string, Buffer>): boolean {
  const paths = new Set([...Object.keys(before), ...Object.keys(after)]);
  for (const path of paths) {
    const a = before[path];
    const b = after[path];
    if (!a || !b) return true;
    if (a.length !== b.length || sha256(a) !== sha256(b)) return true;
  }
  return false;
}

// ── 幂等 ────────────────────────────────────────────────────────
// 写接口都带 `Idempotency-Key`：同一个 key 重复提交，返回首次结果，不重复推进。

export class IdempotencyPending extends Error {
  constructor() {
    super("同一 Idempotency-Key 的请求正在处理中，请稍后重试");
    this.name = "IdempotencyPending";
  }
}

const PENDING_TTL_MS = 120_000;

export async function withIdempotency<T>(
  key: string | null,
  userId: string,
  fn: () => Promise<T>,
  db: Db = getDb(),
  /**
   * 载荷指纹（可选）。给了就要求「同键同载荷」：同一个键换一份载荷必须拒绝，
   * 而不是把上一次的结果当成这次的结果回放——那会让玩家以为新方案生效了
   * （P1b-2 工单 §8：「同一键改载荷拒绝」）。
   */
  fingerprint?: string,
): Promise<{ replayed: boolean; value: T }> {
  if (!key) return { replayed: false, value: await fn() };

  const record = { pending: true, ...(fingerprint ? { fp: fingerprint } : {}) };
  const claimed = await db
    .insert(idempotency)
    .values({ key, userId, response: record as never })
    .onConflictDoNothing()
    .returning();

  if (claimed.length === 0) {
    const [existing] = await db
      .select()
      .from(idempotency)
      .where(and(eq(idempotency.key, key), eq(idempotency.userId, userId)))
      .limit(1);
    if (!existing) return { replayed: false, value: await fn() };

    const body = existing.response as { pending?: boolean; fp?: string } | null;
    if (fingerprint && body?.fp && body.fp !== fingerprint) {
      throw new IdempotencyConflict(
        "同一 Idempotency-Key 提交了不同载荷；请换一个键（旧结果不会被新载荷覆盖）",
      );
    }
    if (body?.pending) {
      const age = Date.now() - new Date(existing.createdAt).getTime();
      if (age < PENDING_TTL_MS) throw new IdempotencyPending();
      // 上一次没跑完就断了：接管这个 key
      await db.delete(idempotency).where(and(eq(idempotency.key, key), eq(idempotency.userId, userId)));
      return withIdempotency(key, userId, fn, db, fingerprint);
    }
    return { replayed: true, value: existing.response as T };
  }

  const value = await fn();
  await db
    .update(idempotency)
    // 指纹要跟着结果一起存：否则重放时就无从判断「载荷是不是同一份」
    .set({ response: { ...(value as object), ...(fingerprint ? { fp: fingerprint } : {}) } as never })
    .where(and(eq(idempotency.key, key), eq(idempotency.userId, userId)));
  return { replayed: false, value };
}

/**
 * 按「操作域 + 用户 + 存档 + 原始 key」派生幂等键（审阅 F05）。
 *
 * 底层表仍按 key 主键查；如果拿原始 key 直接写，两个存档用同一个 key 就会
 * 互相回放。作用域化之后，同档同键才是同一个动作，跨档/跨用户自然隔离。
 */
export function scopedIdempotencyKey(
  domain: "apply" | "dispatch",
  userId: string,
  saveId: string,
  rawKey: string,
): string {
  const digest = createHash("sha256")
    .update(JSON.stringify(["xchao-org-idem-v1", domain, userId, saveId, rawKey]))
    .digest("hex");
  return `org:${domain}:${digest}`;
}

/**
 * 同事务幂等：领取记录、执行、写回结果都在调用方给的 `tx` 里。
 *
 * 为什么必须同事务：进程在「动作已写、幂等结果未写」之间崩溃时，整段回滚，
 * 不会留下 pending，也不能出现「已执行一半」。并发同键请求在
 * `INSERT … ON CONFLICT DO NOTHING` 上排队，等前者提交后读到完成结果。
 */
export async function withIdempotencyTx<T>(
  tx: Tx,
  key: string,
  userId: string,
  fn: () => Promise<T>,
  fingerprint?: string,
): Promise<{ replayed: boolean; value: T }> {
  const record = { pending: true, ...(fingerprint ? { fp: fingerprint } : {}) };
  const claimed = await tx
    .insert(idempotency)
    .values({ key, userId, response: record as never })
    .onConflictDoNothing()
    .returning();

  if (claimed.length === 0) {
    const [existing] = await tx
      .select()
      .from(idempotency)
      .where(and(eq(idempotency.key, key), eq(idempotency.userId, userId)))
      .for("update")
      .limit(1);
    if (!existing) {
      throw new IdempotencyConflict("同一幂等键的归属校验失败；未执行本次动作");
    }
    const body = existing.response as { pending?: boolean; fp?: string } | null;
    if (fingerprint && body?.fp && body.fp !== fingerprint) {
      throw new IdempotencyConflict(
        "同一 Idempotency-Key 提交了不同载荷；请换一个键（旧结果不会被新载荷覆盖）",
      );
    }
    if (body?.pending) {
      const age = Date.now() - new Date(existing.createdAt).getTime();
      if (age < PENDING_TTL_MS) throw new IdempotencyPending();
      // 旧版本/异常残留的 pending：同一事务里接管。新代码正常不会再留下它。
      await tx.delete(idempotency).where(and(eq(idempotency.key, key), eq(idempotency.userId, userId)));
      const again = await tx
        .insert(idempotency)
        .values({ key, userId, response: record as never })
        .onConflictDoNothing()
        .returning();
      if (again.length === 0) throw new IdempotencyConflict("同一幂等键正被另一请求接管，请稍后重试");
    } else {
      return { replayed: true, value: existing.response as T };
    }
  }

  const value = await fn();
  await tx
    .update(idempotency)
    .set({ response: { ...(value as object), ...(fingerprint ? { fp: fingerprint } : {}) } as never })
    .where(and(eq(idempotency.key, key), eq(idempotency.userId, userId)));
  return { replayed: false, value };
}

/** 同一幂等键配了不同载荷（工单 §8）：拒绝，不覆盖原结果。 */
export class IdempotencyConflict extends Error {
  constructor(message: string) {
    super(message);
    this.name = "IdempotencyConflict";
  }
}
