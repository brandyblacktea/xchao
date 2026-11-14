import { isEventArchivePath } from "./event-archive";
import { createHash } from "node:crypto";

import { and, eq, sql } from "drizzle-orm";

import { getDb, type Db } from "@/db";
import { idempotency, save } from "@/db/schema";

import {
  backupSortKey,
  backupWorldDigest,
  changedBackupPaths,
  deleteBackupLinks,
  findActionByBackupDigest,
  hasLiveBusinessActions,
  latestBackupPath,
  markRestoredFrom,
  recordAction,
  recordBackupLinks,
  removedBackupPaths,
  UndoSourceUnknown,
  readBackupLink,
} from "@/lib/org/changes/undo-ledger";
import { worldDigest, buildReceipt, type ActionReceipt } from "@/lib/org/changes/receipt";
import { orgWriteBlocked, type OrgWritePermission } from "@/lib/org/write-guard";
import { redeliverEngineEvents, type RedeliveryKind } from "@/lib/org/redeliver";
import { AUTO_FIXED_BY } from "./argv-whitelist";

import { callEngine, type EngineResult } from "./client";
import {
  dirToPayload,
  listDirEntries,
  loadDir,
  loadFiles,
  payloadToDir,
  sha256,
  writeDir,
  writeDirDelta,
  type Tx,
} from "./dir";
import { computeDirDelta, loadEngineTransportFiles, selectEnginePathsForTransport } from "./transport-delta";
import { assertReadOnlyVersionGate, readVersionBindingFromDir } from "@/lib/versioning/gate";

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

export interface UndoPreflightContext {
  saveId: string;
  userId: string;
  currentVersion: number;          // 锁内的 save.version
  restorePath: string | null;      // 本次 undo 将消费的最新备份；null = 无备份
  sourceVersion: number | null;    // resolveUndoSource 的解析结果；null = 未知
}

export interface RunOptions {
  saveId: string;
  /** 所属用户；给了就与 saveId 一起过滤（写接口必须带）。 */
  userId?: string;
  argv: string[];
  kind: EngineKind;
  /** 乐观锁：客户端带上读到的 version，不匹配就是 409（防止基于旧状态的重复提交） */
  expectedVersion?: number;
  timeout?: number;
  /** 显式指定运行的规则制品（默认从存档 system/version_binding.json 或当前基准解析） */
  artifactId?: string;
  /** 触发本次运行的幂等键（用于写入操作台账） */
  idempotencyKey?: string | null;
  /** 组织写闸门显式许可（仅 advance-mode 首次开启 auto 时传 "auto_first_enable"） */
  orgWritePermission?: OrgWritePermission;
  /** 仅撤销使用：resolveUndoSource 之后、callEngine 之前，在 save 锁内调用 */
  undoPreflight?: (ctx: UndoPreflightContext) => Promise<void>;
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
  /** 动作前后的世界证据（用于幂等回放失效判定） */
  receipt?: ActionReceipt | null;
  /** 台账版本号（与持久台账关联） */
  ledgerVersion?: number;
  /** 本次执行绑定的规则制品标识（T03/T04） */
  artifactId?: string;
  /** 本次执行生成的最新起居注行（供 submitEdict 避免重复全量读库） */
  logLine?: string | null;
  /** 仅撤销且持久化时返回：本次撤销消费的备份所对应的台账版本 */
  restoredSourceVersion?: number | null;
}

/** 只有 0（成功）与 5（已推进、世外待票拟）会写档；其余退出码一律不落库。 */
const PERSIST_CODES = new Set([0, 5]);

export async function runInSave(opts: RunOptions, existingTx?: Tx): Promise<RunOutcome> {
  if (existingTx) return runInSaveTx(existingTx, opts);
  const db = getDb();
  return db.transaction((tx) => runInSaveTx(tx, opts));
}

/**
 * 同事务版本：调用方已开事务（撤销路由的幂等记录必须与世界/台账一起提交）。
 *
 * 顺序仍是「行锁 → 取档 → 跑引擎 → 落库」；区别只是事务由调用方持有。
 */
export async function runInSaveTx(tx: Tx, opts: RunOptions): Promise<RunOutcome> {
    // 1) 行锁：同档请求在这里排队，不会双推
    const owner = opts.userId
      ? and(eq(save.id, opts.saveId), eq(save.userId, opts.userId))
      : eq(save.id, opts.saveId);
    const [row] = await tx.select().from(save).where(owner).for("update").limit(1);
    if (!row) throw new Error("存档不存在：" + opts.saveId);
    if (opts.expectedVersion !== undefined && row.version !== opts.expectedVersion) {
      const err = new Error(`版本不匹配：库中 ${row.version}，请求 ${opts.expectedVersion}`);
      err.name = "VersionConflict";
      throw err;
    }

    // 2) 轻量元数据发现 + 按需加载（方案 §2.2 / §3.2）
    const isUndo = opts.argv[0] === "undo";
    const transport = await loadEngineTransportFiles(tx, opts.saveId, {
      kind: opts.kind,
      isUndo,
      artifactId: opts.artifactId,
    });
    const { existingEntries, pathsToSend, latestBackup, loadedFiles, artifactId, payload } = transport;

    // **引擎 undo 前**先确定它要消费哪份备份、这份备份由哪次落库生成。
    // 此时备份还在库里；调用之后引擎会删掉它。
    const undoSource = isUndo
      ? await resolveUndoSource(tx, opts.saveId, row.userId, loadedFiles, row.version)
      : null;

    if (isUndo && opts.undoPreflight) {
      await opts.undoPreflight({
        saveId: opts.saveId,
        userId: row.userId,
        currentVersion: row.version,
        restorePath: undoSource?.restorePath ?? null,
        sourceVersion: undoSource?.sourceVersion ?? null,
      });
    }
    const hasOrgExt = worldHasOrgExt(loadedFiles["world.json"]);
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
      artifactId,
    });

    // 4) 落库：仅成功码，且引擎确实交回了目录
    const persisted = PERSIST_CODES.has(result.code) && result.files !== null;
    let dirtyOnError = false;
    let receipt: ActionReceipt | null = null;
    let logLine: string | null = null;

    if (persisted) {
      const returnedFiles = payloadToDir(result.files!);
      // 启用组织扩展的 act/open/tick：引擎按旧职务名写的收件行撤回，按 org_ext 重投。
      // 无扩展时这个函数不碰目录（字节不变）。
      if (redeliveryKind) {
        await redeliverEngineEvents({ before: loadedFiles, after: returnedFiles, stdout: result.stdout, kind: redeliveryKind });
      }
      // `undo` 是唯一的“回退”入口：它把最近一次备份原样恢复（那份备份由受控
      // 流程写入，org_ext/roster 本身一致）。其余引擎写入仍须过只读闸。
      // 组织写闸门：仅当显式传入许可且命令恰好等于 ["auto", "on", "--by", AUTO_FIXED_BY] 时才生效许可
      const effectiveOrgPermission: OrgWritePermission | undefined =
        opts.orgWritePermission === "auto_first_enable" &&
        opts.argv.length === 4 &&
        opts.argv[0] === "auto" &&
        opts.argv[1] === "on" &&
        opts.argv[2] === "--by" &&
        opts.argv[3] === AUTO_FIXED_BY
          ? "auto_first_enable"
          : undefined;

      if (!isUndo && orgWriteBlocked(loadedFiles["world.json"], returnedFiles["world.json"], effectiveOrgPermission)) {
        return { code: 3, stdout: JSON.stringify({ 错误: "组织扩展处于只读阶段，任职/职权变更须通过后续受控流程" }),
          stderr: "", ms: result.ms, version: row.version, persisted: false };
      }
      const delta = computeDirDelta({
        existingEntries,
        sentPaths: pathsToSend,
        returnedFiles,
        isUndo,
        latestBackup,
      });
      await writeDirDelta(tx, opts.saveId, delta);
      const autoOn = worldAutoOn(returnedFiles["world.json"]);
      const newVersion = row.version + 1;
      await tx
        .update(save)
        .set({
          version: sql`${save.version} + 1`,
          lastKind: opts.kind,
          autoOn,
          updatedAt: sql`now()`,
        })
        .where(eq(save.id, opts.saveId));

      const afterWorld = JSON.parse(returnedFiles["world.json"]!.toString("utf8")) as Record<string, any>;
      const beforeWorld = loadedFiles["world.json"]
        ? (JSON.parse(loadedFiles["world.json"]!.toString("utf8")) as Record<string, any>)
        : null;
      const createdBackups = changedBackupPaths(existingEntries, delta);
      const removedBackups = removedBackupPaths(existingEntries, delta);

      // ── 操作台账（审阅 A-1/A-2）──
      // 撤销按「实际恢复的备份来源」定位，不按撤销前 save.version 猜。
      if (isUndo) {
        if (undoSource?.sourceVersion != null) {
          await markRestoredFrom(tx, opts.saveId, undoSource.sourceVersion, newVersion, row.userId);
        }
        // 撤销自身也记审计行，但 actionKind="undo" 不参与业务回执与后续作废范围。
        await recordAction(tx, row.userId, {
          saveId: opts.saveId,
          versionAfter: newVersion,
          actionKind: "undo",
          idempotencyKey: null,
          preDigest: worldDigest(beforeWorld),
          postDigest: worldDigest(afterWorld),
          turnBefore: Number(beforeWorld?.["turn"] ?? 0),
          turnAfter: Number(afterWorld["turn"] ?? 0),
          backupPaths: [],
          undoOfVersion: undoSource?.sourceVersion ?? null,
          restoredFrom: undoSource?.restorePath ?? null,
          artifactId: artifactId ?? null,
        });
      } else {
        await recordAction(tx, row.userId, {
          saveId: opts.saveId,
          versionAfter: newVersion,
          actionKind: opts.kind,
          idempotencyKey: opts.idempotencyKey ?? null,
          preDigest: worldDigest(beforeWorld),
          postDigest: worldDigest(afterWorld),
          turnBefore: Number(beforeWorld?.["turn"] ?? 0),
          turnAfter: Number(afterWorld["turn"] ?? 0),
          backupPaths: createdBackups,
          artifactId: artifactId ?? null,
        });
        await recordBackupLinks(tx, row.userId, opts.saveId, newVersion, createdBackups, opts.kind);
      }
      // 轮转或被 undo 消费掉的备份，绑定也一起清掉（同一事务）。
      await deleteBackupLinks(tx, opts.saveId, removedBackups);

      receipt = buildReceipt({
        worldBefore: beforeWorld,
        worldAfter: afterWorld,
        turnBefore: Number(beforeWorld?.["turn"] ?? 0),
        turnAfter: Number(afterWorld["turn"] ?? 0),
      });

      const logBuf = returnedFiles["log.md"] ?? loadedFiles["log.md"];
      if (logBuf) {
        const lines = logBuf.toString("utf8").split("\n").map((l) => l.trim()).filter(Boolean);
        logLine = lines.at(-1) ?? null;
      }
    } else if (result.files) {
      // 报错却改了档：记下来（不影响返回，落库仍然不做）
      dirtyOnError = digestChanged(loadedFiles, payloadToDir(result.files));
    }

    return {
      code: result.code,
      stdout: result.stdout,
      stderr: result.stderr,
      ms: result.ms,
      version: persisted ? row.version + 1 : row.version,
      persisted,
      dirtyOnError,
      receipt,
      ledgerVersion: persisted ? row.version + 1 : undefined,
      artifactId: artifactId ?? undefined,
      logLine,
      restoredSourceVersion: isUndo && persisted ? (undoSource?.sourceVersion ?? null) : undefined,
    };
}

/**
 * 撤销前解析「实际恢复来源」：
 * 1. 引擎顺序的最新备份 → `ledger-backup:` 绑定；
 * 2. 旧备份没有绑定时，用**备份自身的 world 摘要**匹配动作的 `preDigest`；
 * 3. 还有活台账却仍无法定位 → 引擎调用前拒办，绝不执行一笔记不上账的撤销；
 * 4. 完全没有台账的旧档 → 按旧行为放行，不标任何记录。
 */
export async function resolveUndoSource(
  tx: Tx,
  saveId: string,
  userId: string,
  before: Record<string, Buffer>,
  currentVersion: number,
): Promise<{ restorePath: string | null; sourceVersion: number | null }> {
  const restorePath = latestBackupPath(before);
  if (!restorePath) return { restorePath: null, sourceVersion: null };

  const link = await readBackupLink(tx, saveId, restorePath, userId);
  if (link) return { restorePath, sourceVersion: link.versionAfter };

  const digest = backupWorldDigest(before[restorePath]);
  if (digest) {
    const match = await findActionByBackupDigest(tx, saveId, digest, currentVersion, userId);
    if (match) return { restorePath, sourceVersion: match.versionAfter };
  }

  if (await hasLiveBusinessActions(tx, saveId, userId)) {
    throw new UndoSourceUnknown(
      `无法把最新备份 ${restorePath} 关联到操作台账；本次未撤销，世界、备份与台账均未改动`,
    );
  }
  return { restorePath, sourceVersion: null };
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

/** 非引擎文件前缀：这些是**存进 `save_file` 但不是引擎输入**的东西（立绘 portraits/、升级恢复 upgrades/、系统绑定 system/）。 */
export const NON_ENGINE_PREFIXES = ["portraits/", "upgrades/", "system/"] as const;

/** 这个路径是非引擎输入（不进发往引擎的载荷）吗。 */
export function isNonEnginePath(path: string): boolean {
  return NON_ENGINE_PREFIXES.some((p) => path.startsWith(p));
}

/** 媒体前缀（保留供旧单测与外部引用兼容）：这个路径是媒体吗。 */
export function isMediaPath(path: string): boolean {
  return path.startsWith("portraits/");
}

export function trimForTransport(dir: Record<string, Buffer>): Record<string, Buffer> {
  const out: Record<string, Buffer> = {};
  for (const [path, buf] of Object.entries(dir)) {
    if (path.startsWith(BACKUP_PREFIX)) continue;
    // 凡 isNonEnginePath 为真的路径不进入发往引擎的 files 载荷
    if (isNonEnginePath(path)) continue;
    if (isEventArchivePath(path)) continue;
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
 * 没送出去的非引擎文件（isNonEnginePath 为真）原样合回，writeDir 不得删掉它们。
 * 最后按 `sim.py:268` 的规矩只留 10 份最新的。
 */
export function mergeBackups(before: Record<string, Buffer>, after: Record<string, Buffer>): Record<string, Buffer> {
  const merged: Record<string, Buffer> = { ...after };
  const sent = sentBackupPaths(before);

  for (const [path, buf] of Object.entries(before)) {
    // 没送出去的备份原样保留（否则撤第二步时会把历史备份删光）
    // before 中所有 isNonEnginePath 为真的条目原样合回，writeDir 不得删掉它们
    if (!path.startsWith(BACKUP_PREFIX) && !isNonEnginePath(path)) continue;
    if (sent.has(path)) continue; // 送出去的以引擎回传为准（含被 undo 删掉）
    merged[path] = buf;
  }

  // 只留 10 份最新（与引擎自己的轮转口径一致：按文件名排序即按时间先后）
  const jsons = Object.keys(merged)
    .filter((p) => p.startsWith(BACKUP_PREFIX) && p.endsWith(".json"))
    .sort((a, b) => latestBackupSort(a, b));
  for (const stale of jsons.slice(0, Math.max(0, jsons.length - 10))) {
    delete merged[stale];
    delete merged[stale.replace(/\.json$/, ".npz")];
  }
  return merged;
}

/** 按引擎备份排序比较两个相对路径（旧/新命名都支持）。 */
export function latestBackupSort(a: string, b: string): number {
  return backupSortKey(a).localeCompare(backupSortKey(b));
}

/** 送出去的那一对（json + 同名 npz）。裁剪与合并必须用同一套规则。 */
export function sentBackupPaths(dir: Record<string, Buffer>): Set<string> {
  const out = new Set<string>();
  const newestJson = latestBackupPath(dir);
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

  try {
    const value = await fn();
    await db
      .update(idempotency)
      // 指纹要跟着结果一起存：否则重放时就无从判断「载荷是不是同一份」
      .set({ response: { ...(value as object), ...(fingerprint ? { fp: fingerprint } : {}) } as never })
      .where(and(eq(idempotency.key, key), eq(idempotency.userId, userId)));
    return { replayed: false, value };
  } catch (err) {
    if (claimed.length > 0) {
      await db
        .delete(idempotency)
        .where(and(eq(idempotency.key, key), eq(idempotency.userId, userId)))
        .catch(() => {});
    }
    throw err;
  }
}

/**
 * 幂等作用域操作域。
 */
export type IdempotencyDomain =
  | "edicts"
  | "apply"
  | "dispatch"
  | "undo"
  | "save-create"
  | "import"
  | "dept-order"
  | "meeting"
  | "drafts"
  | "workflow"
  | "advance-mode"
  | "org-cos-open";

/**
 * 按「操作域 + 用户 + 存档 + 原始 key」派生幂等键（审阅 F05 · T04 §3.2）。
 *
 * 底层表仍按 key 主键查；如果拿原始 key 直接写，两个存档用同一个 key 就会
 * 互相回放。作用域化之后，同档同键才是同一个动作，跨档/跨用户自然隔离。
 */
export function scopedIdempotencyKey(
  domain: IdempotencyDomain,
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
  rawKey?: string,
): Promise<{ replayed: boolean; value: T }> {
  const record = { pending: true, ...(fingerprint ? { fp: fingerprint } : {}) };
  const claimed = await tx
    .insert(idempotency)
    .values({ key, userId, response: record as never })
    .onConflictDoNothing()
    .returning();

  if (claimed.length > 0) {
    // 键格式切换过渡窗口处理（Transition Window · T04 §3.2）：
    // 若 scopedKey 是首次领取，兜底检查一次旧裸键 rawKey 是否已在旧版本完成。
    if (rawKey && rawKey !== key) {
      const [legacy] = await tx
        .select()
        .from(idempotency)
        .where(and(eq(idempotency.key, rawKey), eq(idempotency.userId, userId)))
        .for("update")
        .limit(1);
      if (legacy) {
        const body = legacy.response as { pending?: boolean; fp?: string } | null;
        if (fingerprint && body?.fp && body.fp !== fingerprint) {
          throw new IdempotencyConflict(
            "同一 Idempotency-Key 提交了不同载荷；请换一个键（旧结果不会被新载荷覆盖）",
          );
        }
        if (body?.pending) {
          const age = Date.now() - new Date(legacy.createdAt).getTime();
          if (age < PENDING_TTL_MS) throw new IdempotencyPending();
        } else {
          // 命中旧裸键已完成记录：先删掉刚才占位的 scopedKey 行，直接按旧回执回放！
          await tx.delete(idempotency).where(and(eq(idempotency.key, key), eq(idempotency.userId, userId)));
          return { replayed: true, value: legacy.response as T };
        }
      }
    }
  } else {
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

/**
 * 旧版 undo 的原始键记录（A-3）与跨版本发布交错边界（A-4）。
 *
 * 旧生产入口用 `withIdempotency(rawKey, userId, …)`：先把**原始键**写进
 * `idempotency`（pending），再在另一个事务里跑 undo，最后把结果写回同一行。
 * 新版 undo 用 scoped 键（`org:undo:<hash>`），与旧键不同主键，升级窗口里同一个
 * 原始键会落到两个键空间——只读预检（A-3）能挡住「旧键已存在」的重试，却挡不住
 * 「旧请求停在 raw 键插入之前、新版先完成、旧请求随后继续」的交错（A-4）。
 *
 * 因此新版在同一个事务里**先占据 raw 键**（写入 pending 镜像行），旧版本二进制
 * 随后恢复时，它自己的 `INSERT … ON CONFLICT DO NOTHING` 会落在这条镜像行上：
 * - 新版已提交 → 旧入口读到完成结果，直接回放，不再执行 undo；
 * - 新版未提交 → 旧入口的 INSERT 在唯一索引上等待，等不到「两边都执行」；
 * - 旧入口先插入 → 新版看到同一用户的 pending/旧记录，明确 409，不再执行。
 *
 * 这样 raw 主键（全局唯一）就是新旧入口共同的一次性边界，不再依赖对不存在的行做
 * `SELECT … FOR UPDATE`（那锁不住还没插入的行）。
 *
 * 所有读取都按 `user_id` 过滤（CLAUDE 硬性规则 4）：如果 raw 主键恰好被**其他用户**
 * 的旧记录占用，本条请求不读、不阻断、不回放、不泄露，只走自己的 scoped 键路径。
 * 代价是「两个不同用户在同一时刻使用同一个原始 key」的交错窗口无法由新版单方面消除
 * （旧二进制只认自己 userId 的行）；原始 key 由客户端按请求生成，正常不跨用户复用。
 */
export type LegacyUndoKeyKind =
  | "pending"
  | "undo-unbound"
  | "other-entry"
  | "key-reused"
  | "state-inconsistent";

/** 镜像行在 response 里记下它属于哪个 scoped undo 键；旧记录没有这个字段。 */
const LEGACY_UNDO_ALIAS = "legacyUndoOf";

export interface LegacyUndoKeyBlocker {
  kind: LegacyUndoKeyKind;
  message: string;
}

export interface LegacyUndoBoundaryClaim {
  /** true：本事务成功占据 raw 键，提交前须用 completeLegacyUndoBoundary 写回结果。 */
  claimed: boolean;
  /** 非空：本用户的旧记录/其他请求占用该键，调用方应 409 且不执行。 */
  blocker: LegacyUndoKeyBlocker | null;
}

/** 旧 undo response 的形状：stdout/stderr 字符串 + version/persisted/code。 */
export function looksLikeLegacyUndoResult(value: unknown): boolean {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const body = value as Record<string, unknown>;
  return (
    typeof body.stdout === "string"
    && typeof body.stderr === "string"
    && typeof body.version === "number"
    && typeof body.persisted === "boolean"
    && typeof body.code === "number"
  );
}

/**
 * A-4 共享边界：在同一事务里尝试占据 raw 键，并判定本用户是否已有旧记录。
 *
 * 顺序很重要：**必须先 INSERT**（唯一索引锁把新旧入口串行化），再按 userId 读取。
 * 只 SELECT 旧键无法锁住「还不存在的行」，挡不住 A-4 的交错。
 *
 * 隔离级别前提：本判定依赖 **READ COMMITTED**（Postgres 默认，也是本仓库连接池的
 * 默认值）：INSERT 在唯一索引上等待对方提交后，随后的 SELECT 语句能看到对方刚提交
 * 的行。若将来把事务改成 REPEATABLE READ / SERIALIZABLE，这里必须改成用
 * `ON CONFLICT DO UPDATE` 或显式加锁，否则会回退到「查不到 → 执行」的双撤路径。
 */
export async function claimLegacyUndoBoundary(
  tx: Tx,
  userId: string,
  rawKey: string,
  scopedKey: string,
): Promise<LegacyUndoBoundaryClaim> {
  if (await tryClaimRawRow(tx, userId, rawKey, scopedKey)) {
    return { claimed: true, blocker: null };
  }

  let row = await readOwnRawRow(tx, userId, rawKey);
  if (!row) {
    // F1：旧版本二进制对「陈旧 pending」的 120s TTL 接管是
    // `DELETE rawKey` 提交后立刻「递归 INSERT 新的 pending」。如果本请求的第一次
    // INSERT 已经判定与那条陈旧行冲突、而 SELECT 恰好落在 DELETE 之后，就会读到
    // 「本用户没有行」——这时必须重试一次 INSERT：
    //   - 旧版递归 INSERT 还没发出 → 重试抢到行（claimed=true），旧版随后命中镜像；
    //   - 旧版递归 INSERT 未提交 → 重试在唯一索引上等它提交，然后读到本用户 pending；
    //   - 已提交 → 直接读到本用户 pending。
    // 旧版接管每个 key 每 120s 至多一次，且 DELETE 之后只有一次递归 INSERT，
    // 所以这一次重试就能把该间隙封死，不会无限循环。
    if (await tryClaimRawRow(tx, userId, rawKey, scopedKey)) {
      return { claimed: true, blocker: null };
    }
    row = await readOwnRawRow(tx, userId, rawKey);
    // 仍无本用户行：唯一可能是 raw 主键被**其他用户**的行占用。A-5 要求不读、
    // 不阻断、不回放、不泄露，只走本用户自己的 scoped 键路径。
    if (!row) return { claimed: false, blocker: null };
  }

  return { claimed: false, blocker: await classifyExistingRawRow(tx, userId, rawKey, scopedKey, row) };
}

/** 尝试在 raw 主键上插入 pending 镜像行；返回是否占据成功。 */
async function tryClaimRawRow(tx: Tx, userId: string, rawKey: string, scopedKey: string): Promise<boolean> {
  const claimed = await tx
    .insert(idempotency)
    .values({
      key: rawKey,
      userId,
      response: { pending: true, [LEGACY_UNDO_ALIAS]: scopedKey } as never,
    })
    .onConflictDoNothing()
    .returning();
  return claimed.length > 0;
}

/** 只读取**当前用户**名下的 raw 行；其他用户的记录不读。 */
async function readOwnRawRow(tx: Tx, userId: string, rawKey: string) {
  const [row] = await tx
    .select()
    .from(idempotency)
    .where(and(eq(idempotency.key, rawKey), eq(idempotency.userId, userId)))
    .for("update")
    .limit(1);
  return row ?? null;
}

/** 对本用户已存在的 raw 行分类：镜像回放 / A-3 旧记录 409 / 同键跨存档 409。 */
async function classifyExistingRawRow(
  tx: Tx,
  userId: string,
  rawKey: string,
  scopedKey: string,
  row: typeof idempotency.$inferSelect,
): Promise<LegacyUndoKeyBlocker | null> {
  const body = (row.response ?? null) as Record<string, unknown> | null;
  const alias = body?.[LEGACY_UNDO_ALIAS];

  if (alias === scopedKey) {
    // 本请求自己的镜像（重试/并发同键）：交给 scoped 幂等判定回放或拒办。
    if (body?.pending === true) return null;
    const [scoped] = await tx
      .select({ key: idempotency.key })
      .from(idempotency)
      .where(and(eq(idempotency.key, scopedKey), eq(idempotency.userId, userId)))
      .limit(1);
    if (!scoped) {
      return {
        kind: "state-inconsistent",
        message:
          "该 Idempotency-Key 的撤销已执行但 scoped 幂等记录缺失；为避免重复撤销，本次未执行。"
          + "世界、备份和版本均未改动。系统不会自动换键重做。",
      };
    }
    return null;
  }

  if (typeof alias === "string") {
    return {
      kind: "key-reused",
      message:
        "该 Idempotency-Key 已用于本用户的另一笔撤销请求；本次撤销未执行，世界、备份和版本均未改动。"
        + "系统不会自动换键重做。",
    };
  }

  if (body && body.pending === true) {
    return {
      kind: "pending",
      message:
        "检测到旧版撤销请求仍在处理或已中断；无法确认它是否已经生效。"
        + "本次撤销未执行，世界、备份和版本均未改动。请刷新页面核对当前回执与版本后再决定。"
        + "系统不会自动接管或换键重做。",
    };
  }

  if (looksLikeLegacyUndoResult(body)) {
    return {
      kind: "undo-unbound",
      message:
        "检测到旧版 undo 的幂等记录，但旧记录没有存档标识，无法确认它属于本档；"
        + "为避免重复撤销，本次未执行。世界、备份和版本均未改动。"
        + "系统不会自动换键重做，请先核对当前回执与版本。",
    };
  }

  return {
    kind: "other-entry",
    message:
      "该 Idempotency-Key 属于旧版其他操作，不能作为本档撤销回执；本次撤销未执行，"
      + "世界、备份和版本均未改动。系统不会自动换键重做。",
  };
}

/** 新版撤销提交前，把完成结果写回 raw 镜像行；旧版本二进制回放时读到它就不再执行。 */
export async function completeLegacyUndoBoundary(
  tx: Tx,
  userId: string,
  rawKey: string,
  scopedKey: string,
  value: unknown,
): Promise<void> {
  const updated = await tx
    .update(idempotency)
    .set({ response: { ...(value as object), [LEGACY_UNDO_ALIAS]: scopedKey } as never })
    .where(and(eq(idempotency.key, rawKey), eq(idempotency.userId, userId)))
    .returning();
  // 本事务自己 INSERT 的行不可能被别人删/改（未提交前不可见）；0 行说明前提被破坏，
  // 必须整事务回滚，否则会留下 committed pending 镜像，旧二进制 120s 后会 TTL 接管再撤一次。
  if (updated.length !== 1) {
    throw new IdempotencyConflict("撤销的 raw 幂等镜像写回失败；本次事务已回滚，世界与备份未改动");
  }
}

/** 旧原始键被安全拒绝：路由按 409 明确返回，不执行引擎。 */
export class LegacyUndoKeyConflict extends Error {
  constructor(
    public readonly kind: LegacyUndoKeyKind,
    message: string,
  ) {
    super(message);
    this.name = "LegacyUndoKeyConflict";
  }
}

/** 同一幂等键配了不同载荷（工单 §8）：拒绝，不覆盖原结果。 */
export class IdempotencyConflict extends Error {
  constructor(message: string) {
    super(message);
    this.name = "IdempotencyConflict";
  }
}
