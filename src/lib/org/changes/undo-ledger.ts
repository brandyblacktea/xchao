/**
 * 操作台账与备份来源：把「哪一次写」和「它被撤销了」**持久**关联起来（审阅 A-1/A-2）。
 *
 * ## 为什么不能再按 save.version 猜
 *
 * 引擎 `undo` 的语义是「取 `backups()[-1]` 恢复 world，再删掉这份备份」。
 * 它不知道 Node 侧的 `save.version`。第一次 undo 自己也会让 `save.version +1`，
 * 但**不生成备份**；第二次 undo 若仍按「撤销前版本」找台账，找到的是第一次 undo，
 * 而引擎实际恢复的是更早的备份——A-2 就是这样让 A 的旧回执残留有效。
 *
 * 所以台账分两层：
 * 1. `ledger:<saveId>:<versionAfter>`：每次业务落库一笔，记录动作与前后摘要；
 * 2. `ledger-backup:<saveId>:<backupPath>`：把「这次落库生成的备份文件」和
 *    `versionAfter` 绑定。撤销前先看引擎将消费哪份备份，再反查它由哪次写入生成。
 *
 * 两层都写既有 `idempotency.response` jsonb，**不新增表、不占迁移编号**。
 * 已 voided 的记录不允许被 upsert 复活；撤销只按备份来源标作废，不看当前世界摘要。
 */

import { and, eq, inArray, like } from "drizzle-orm";

import { eventLog, idempotency } from "@/db/schema";
import { sha256, type DirDelta, type DirEntry, type DirMap, type Tx } from "@/engine-client/dir";

import { worldDigest } from "./receipt";

/** 业务台账键前缀。与真实幂等键分开，避免两类记录互相命中。 */
const PREFIX = "ledger:";
/** 备份→操作绑定键前缀。与业务台账分开，`listActions` 不会扫到它。 */
const BACKUP_PREFIX = "ledger-backup:";
/** 引擎备份目录（相对存档根）。 */
export const BACKUPS_DIR = "backups/";

/** 一条业务台账记录（存进 `idempotency.response`）。 */
export interface ActionRecord {
  saveId: string;
  /** 这次写之后的存档版本（台账主键） */
  versionAfter: number;
  /** 这是什么动作（`act` / `open` / `tick` / `dispatch` / `apply` / `undo` …） */
  actionKind: string;
  /** 触发它的幂等键（作用域化之后的），便于把台账与回执对上 */
  idempotencyKey?: string | null;
  /** 动作前后的世界摘要与回合，保留作辅助证据与历史展示 */
  preDigest: string;
  postDigest: string;
  turnBefore: number;
  turnAfter: number;
  /** 本次落库新生成（或内容变化）的备份相对路径 */
  backupPaths?: string[];
  /** 撤销动作：被撤操作的版本（仅 `actionKind === "undo"` 使用） */
  undoOfVersion?: number | null;
  /** 撤销动作：实际恢复的备份路径（仅审计用） */
  restoredFrom?: string | null;
  /** 是否已被撤销 */
  voided: boolean;
  /** 被撤销的时间（ISO） */
  voidedAt?: string;
  /** 被哪一次撤销动作作废（撤销自身的版本号） */
  voidedByVersion?: number;
  /** 关联的起居注序号列表（T04 统一事实索引，支持一次推进多旬记录多行） */
  eventLogSeqs?: number[];
  /** 关联的起居注序号（T04 统一事实索引；兼容旧数据单个值） */
  eventLogSeq?: number | null;
  /** 本次动作绑定的规则制品标识（T03/T04 审计追踪） */
  artifactId?: string | null;
  /** 升级/改写前的规则制品标识（旧制品→新制品） */
  upgradeFromArtifactId?: string | null;
  /** 升级/改写的制品绑定改写详情（可选审计追踪） */
  bindingUpgrade?: {
    fromArtifactId: string;
    toArtifactId: string;
    priorDeclaredRef?: string | null;
  } | null;
}

/** 备份 → 生成它的那次落库。只增不改；旧路径重复写入保持第一次。 */
export interface BackupRecord {
  saveId: string;
  backupPath: string;
  versionAfter: number;
  actionKind: string;
  createdAt?: string;
}

/** 台账行的主键：按存档 + 版本定位，天然唯一且有序。 */
export function ledgerKey(saveId: string, versionAfter: number): string {
  return `${PREFIX}${saveId}:${versionAfter}`;
}

/** 备份绑定的主键：按存档 + 备份相对路径定位。 */
export function backupLedgerKey(saveId: string, backupPath: string): string {
  return `${BACKUP_PREFIX}${saveId}:${backupPath}`;
}

/**
 * 记一笔「这次写发生了」。
 *
 * 必须在**写世界同一个事务**里调用：崩溃时台账与世界一起回滚，不留半份。
 * `onConflictDoNothing` 是刻意的：同一版本已被标 voided 时，重复记录不能把它复活。
 */
export async function recordAction(
  tx: Tx,
  userId: string,
  record: Omit<ActionRecord, "voided">,
): Promise<void> {
  const seqs = record.eventLogSeqs ?? (typeof record.eventLogSeq === "number" ? [record.eventLogSeq] : []);
  const body: ActionRecord = {
    ...record,
    eventLogSeqs: seqs,
    eventLogSeq: record.eventLogSeq ?? (seqs.length > 0 ? seqs[0] : null),
    voided: false,
  };
  await tx
    .insert(idempotency)
    .values({
      key: ledgerKey(record.saveId, record.versionAfter),
      userId,
      response: body as never,
    })
    .onConflictDoNothing();
}

/**
 * 更新已存在的台账记录（例如在同事务内补记 eventLogSeqs、eventLogSeq 或 artifactId）。
 */
export async function updateActionRecord(
  tx: Tx,
  saveId: string,
  versionAfter: number,
  patch: Partial<ActionRecord>,
): Promise<void> {
  const key = ledgerKey(saveId, versionAfter);
  const rows = await tx.select().from(idempotency).where(eq(idempotency.key, key)).limit(1);
  if (rows[0]) {
    const existing = rows[0].response as ActionRecord;
    const seqs = patch.eventLogSeqs ?? (typeof patch.eventLogSeq === "number" ? [patch.eventLogSeq] : existing.eventLogSeqs);
    const updated: ActionRecord = {
      ...existing,
      ...patch,
      ...(seqs !== undefined ? { eventLogSeqs: seqs, eventLogSeq: patch.eventLogSeq ?? (seqs.length > 0 ? seqs[0] : null) } : {}),
    };
    await tx
      .update(idempotency)
      .set({ response: updated as never })
      .where(eq(idempotency.key, key));
  }
}

/**
 * 把「备份文件 → 这次落库」持久绑定。
 *
 * 同一路径重复写保持第一次（备份名含微秒，正常不会复用）；不做 upsert。
 */
export async function recordBackupLinks(
  tx: Tx,
  userId: string,
  saveId: string,
  versionAfter: number,
  backupPaths: readonly string[],
  actionKind: string,
): Promise<void> {
  for (const backupPath of backupPaths) {
    const body: BackupRecord = { saveId, backupPath, versionAfter, actionKind };
    await tx
      .insert(idempotency)
      .values({
        key: backupLedgerKey(saveId, backupPath),
        userId,
        response: body as never,
      })
      .onConflictDoNothing();
  }
}

/** 读一条备份绑定。不存在返回 null（旧备份没有绑定，走摘要兼容路径）。 */
export async function readBackupLink(
  db: { select: Tx["select"] } | Tx,
  saveId: string,
  backupPath: string,
  userId?: string,
): Promise<BackupRecord | null> {
  const where = userId
    ? and(eq(idempotency.key, backupLedgerKey(saveId, backupPath)), eq(idempotency.userId, userId))
    : eq(idempotency.key, backupLedgerKey(saveId, backupPath));
  const rows = await db.select().from(idempotency).where(where).limit(1);
  const body = rows[0]?.response as BackupRecord | null;
  if (!body || typeof body.versionAfter !== "number" || body.backupPath !== backupPath) return null;
  return body;
}

/** 删除已不存在的备份的绑定（轮转或被 undo 消费）。残留行本身无害，但及时清更干净。 */
export async function deleteBackupLinks(tx: Tx, saveId: string, backupPaths: readonly string[]): Promise<void> {
  for (const backupPath of backupPaths) {
    await tx.delete(idempotency).where(eq(idempotency.key, backupLedgerKey(saveId, backupPath)));
  }
}

/**
 * 把「这次恢复来源」及其后所有未作废的**业务**动作标为 voided。
 *
 * 撤销审计行（`actionKind === "undo"`）不参与：它不是业务回执，也不生成备份。
 * @param sourceVersion 被恢复备份所属操作的 `versionAfter`
 * @param undoVersion 撤销动作落库后的版本
 * @returns 实际标作废的条数（0 表示没有可标记录——旧档）
 */
export async function markRestoredFrom(
  tx: Tx,
  saveId: string,
  sourceVersion: number,
  undoVersion: number,
  userId?: string,
): Promise<number> {
  const where = userId
    ? and(like(idempotency.key, `${PREFIX}${saveId}:%`), eq(idempotency.userId, userId))
    : like(idempotency.key, `${PREFIX}${saveId}:%`);
  const rows = await tx.select().from(idempotency).where(where);
  let marked = 0;
  const voidedSeqs: number[] = [];
  for (const row of rows) {
    const body = row.response as Partial<ActionRecord> | null;
    if (!body || typeof body.versionAfter !== "number") continue;
    if (body.actionKind === "undo") continue;
    if (body.versionAfter < sourceVersion) continue;
    if (body.voided) continue;
    if (Array.isArray(body.eventLogSeqs)) {
      for (const s of body.eventLogSeqs) {
        if (typeof s === "number") voidedSeqs.push(s);
      }
    } else if (typeof body.eventLogSeq === "number") {
      voidedSeqs.push(body.eventLogSeq);
    }
    const next: ActionRecord = {
      ...(body as ActionRecord),
      voided: true,
      voidedAt: new Date().toISOString(),
      voidedByVersion: undoVersion,
    };
    await tx.update(idempotency).set({ response: next as never }).where(eq(idempotency.key, row.key));
    marked += 1;
  }

  // 同事务作废被撤动作的起居注行（修 D-08）：作废边界以台账实际恢复的备份为准，不按回合
  if (voidedSeqs.length > 0) {
    await tx
      .update(eventLog)
      .set({ voided: true })
      .where(
        and(
          eq(eventLog.saveId, saveId),
          inArray(eventLog.seq, voidedSeqs),
          eq(eventLog.voided, false),
        ),
      );
  }

  return marked;
}

/**
 * 旧记录兼容：按「被恢复备份的实际内容」找来源。
 *
 * 备份是某次操作开始前的 world，所以它的规范化摘要等于那次操作的 `preDigest`。
 * 取 `versionAfter <= 撤销前版本` 中最大的一条；找不到返回 null。
 * 这不是“拿当前世界摘要猜”，而是拿实际要恢复的那份备份找它的生成者。
 */
export async function findActionByBackupDigest(
  tx: Tx,
  saveId: string,
  backupDigest: string,
  maxVersion: number,
  userId?: string,
): Promise<ActionRecord | null> {
  const where = userId
    ? and(like(idempotency.key, `${PREFIX}${saveId}:%`), eq(idempotency.userId, userId))
    : like(idempotency.key, `${PREFIX}${saveId}:%`);
  const rows = await tx.select().from(idempotency).where(where);
  let best: ActionRecord | null = null;
  for (const row of rows) {
    const body = row.response as Partial<ActionRecord> | null;
    if (!body || typeof body.versionAfter !== "number") continue;
    if (body.actionKind === "undo") continue;
    if (body.versionAfter > maxVersion) continue;
    if (body.preDigest !== backupDigest) continue;
    if (!best || body.versionAfter > best.versionAfter) best = body as ActionRecord;
  }
  return best;
}

/** 是否还有未作废的业务台账。用于“有台账却无法定位来源时拒绝撤销”。 */
export async function hasLiveBusinessActions(tx: Tx, saveId: string, userId?: string): Promise<boolean> {
  const where = userId
    ? and(like(idempotency.key, `${PREFIX}${saveId}:%`), eq(idempotency.userId, userId))
    : like(idempotency.key, `${PREFIX}${saveId}:%`);
  const rows = await tx.select().from(idempotency).where(where);
  return rows.some((row) => {
    const body = row.response as Partial<ActionRecord> | null;
    return Boolean(body && typeof body.versionAfter === "number" && body.actionKind !== "undo" && !body.voided);
  });
}

/** 读一条台账（回放时用）。不存在返回 null ——旧回执没有台账，走原有辅助判据。 */
export async function readAction(
  db: { select: Tx["select"] } | Tx,
  saveId: string,
  versionAfter: number,
  userId?: string,
): Promise<ActionRecord | null> {
  const where = userId
    ? and(eq(idempotency.key, ledgerKey(saveId, versionAfter)), eq(idempotency.userId, userId))
    : eq(idempotency.key, ledgerKey(saveId, versionAfter));
  const rows = await db.select().from(idempotency).where(where).limit(1);
  const body = rows[0]?.response as ActionRecord | null;
  if (!body || typeof body.versionAfter !== "number") return null;
  return body;
}

/** 某存档的全部业务台账（按版本升序）。供排查与「最后一次是否已撤」这类判断用。 */
export async function listActions(db: { select: Tx["select"] } | Tx, saveId: string): Promise<ActionRecord[]> {
  const rows = await db
    .select()
    .from(idempotency)
    .where(like(idempotency.key, `${PREFIX}${saveId}:%`))
    .orderBy(idempotency.key);
  return rows
    .map((r) => r.response as ActionRecord | null)
    .filter((r): r is ActionRecord => Boolean(r && typeof r.versionAfter === "number"));
}

/**
 * 与 `sim.py:Store.backups()` 相同的排序键。
 *
 * 旧命名 `world-<回合>-<时间>-<微秒>.json` 不能按普通字典序排；新命名
 * `world-<时间><微秒>-t<回合>.json` 才按首段排。两种都支持，避免“送给引擎的备份”
 * 与“引擎实际消费的备份”不是同一份。
 */
export function backupSortKey(path: string): string {
  const base = path.split("/").pop() ?? path;
  const body = base.startsWith("world-") && base.endsWith(".json") ? base.slice(6, -5) : base;
  const parts = body.split("-");
  if (parts.length === 3 && parts[0]!.length === 4) {
    const micro = Number.parseInt(parts[2] || "0", 10);
    const tail = Number.isFinite(micro) ? String(micro).padStart(6, "0") : (parts[2] ?? "0");
    return `${parts[1] ?? ""}${tail}\u0000${base}`;
  }
  return `${parts[0] ?? base}\u0000${base}`;
}

/** 引擎 `cmd_undo` 将要消费的最新备份（相对路径）。没有备份返回 null。 */
export function latestBackupPath(dir: Record<string, Buffer>): string | null {
  const paths = Object.keys(dir).filter((p) => p.startsWith(BACKUPS_DIR) && p.endsWith(".json"));
  if (paths.length === 0) return null;
  paths.sort((a, b) => backupSortKey(a).localeCompare(backupSortKey(b)));
  return paths.at(-1) ?? null;
}

function isDirDelta(value: unknown): value is DirDelta {
  return (
    typeof value === "object"
    && value !== null
    && "upserts" in value
    && typeof (value as { upserts: unknown }).upserts === "object"
    && !Buffer.isBuffer((value as { upserts: unknown }).upserts)
  );
}

/** 本次落库新生成或内容变化的备份（相对路径）。支持全量 DirMap 或增量 DirDelta / DirEntry[]。 */
export function changedBackupPaths(
  before: Record<string, Buffer> | DirEntry[],
  after: Record<string, Buffer> | DirDelta,
): string[] {
  const upserts: DirMap = isDirDelta(after) ? after.upserts : after;
  const beforeMap = Array.isArray(before)
    ? new Map(before.map((e) => [e.path, e]))
    : null;
  const beforeDir = Array.isArray(before) ? null : before;

  const out: string[] = [];
  for (const path of Object.keys(upserts)) {
    if (!path.startsWith(BACKUPS_DIR) || !path.endsWith(".json")) continue;
    const next = upserts[path]!;
    if (beforeDir) {
      const prev = beforeDir[path];
      if (!prev || !prev.equals(next)) out.push(path);
    } else if (beforeMap) {
      const entry = beforeMap.get(path);
      if (!entry || entry.sha256 !== sha256(next)) out.push(path);
    }
  }
  return out.sort((a, b) => backupSortKey(a).localeCompare(backupSortKey(b)));
}

/** 本次落库后消失的备份（轮转或 undo 消费）。支持全量 DirMap 或增量 DirDelta / DirEntry[]。 */
export function removedBackupPaths(
  before: Record<string, Buffer> | DirEntry[],
  after: Record<string, Buffer> | DirDelta,
): string[] {
  if (isDirDelta(after) && Array.isArray(after.deletes)) {
    return after.deletes
      .filter((path) => path.startsWith(BACKUPS_DIR) && path.endsWith(".json"))
      .sort((a, b) => backupSortKey(a).localeCompare(backupSortKey(b)));
  }
  const afterDir: DirMap = isDirDelta(after) ? after.upserts : after;
  const beforePaths = Array.isArray(before)
    ? before.map((e) => e.path)
    : Object.keys(before);
  return beforePaths
    .filter((path) => path.startsWith(BACKUPS_DIR) && path.endsWith(".json") && !(path in afterDir))
    .sort((a, b) => backupSortKey(a).localeCompare(backupSortKey(b)));
}

/** 备份里的 world 摘要；读不出返回 null。 */
export function backupWorldDigest(raw: Buffer | undefined): string | null {
  if (!raw) return null;
  try {
    return worldDigest(JSON.parse(raw.toString("utf8")) as Record<string, unknown>);
  } catch {
    return null;
  }
}

/** 找不到恢复来源但存在活台账：撤销前拒办，避免“撤了却记不上账”。 */
export class UndoSourceUnknown extends Error {
  constructor(message: string) {
    super(message);
    this.name = "UndoSourceUnknown";
  }
}
