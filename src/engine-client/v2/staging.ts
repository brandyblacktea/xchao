import { randomUUID } from "node:crypto";

import { and, eq, inArray, lte, sql } from "drizzle-orm";

import type { Db } from "@/db";
import type { Tx } from "../dir";
import type { DirMap } from "../dir";
import {
  stateDeltaV2Chunk,
  stateDeltaV2File,
  stateDeltaV2Quota,
  stateDeltaV2Session,
  stateDeltaV2Tombstone,
} from "@/db/schema";
import { save } from "@/db/schema";
import { listDirEntries, loadFiles } from "../dir";
import { encodeStateDeltaV2Manifest, encodeStateDeltaV2SealedPayload } from "./directory";
import { selectEnginePathsForTransport } from "../transport-delta";
import { VERSION_BINDING_PATH } from "./binding";
import {
  readActiveVersionBindingProvenanceForShare,
  type VersionBindingProvenanceRow,
} from "./provenance";
import {
  assertStateDeltaV2MetadataWithinLimit,
  assertHttpJsonBodyWithinLimit,
  STATE_DELTA_V2_LIMITS,
  STATE_DELTA_V2_PROTOCOL,
  STATE_DELTA_V2_STATUS_CAPABILITY,
  StateDeltaV2Error,
  type StateDeltaV2ErrorCode,
  sha256Hex,
} from "./protocol";

const SWEEP_BATCH_LIMIT = 16;

export interface CreateStateDeltaV2SessionInput {
  userId: string;
  saveId: string;
  requestKey: string;
  artifactId: string;
  sealedVersion: string;
  metadata: Record<string, unknown>;
  /** 单调截止仅约束当前同步链；绝对 TTL 另按固定 300 秒持久化。 */
  monotonicDeadlineMs?: number;
  monotonicNow?: () => number;
  clockNow?: () => Date;
  now?: Date;
}

export interface CreateStateDeltaV2SessionResult {
  created: boolean;
  session: typeof stateDeltaV2Session.$inferSelect;
}

export interface WriteStateDeltaV2ChunkInput {
  userId: string;
  sessionId: string;
  generation: number;
  direction: "input" | "output";
  index: number;
  body: Buffer;
  sha256: string;
  now?: Date;
  monotonicDeadlineMs?: number;
  monotonicNow?: () => number;
  clockNow?: () => Date;
}

export interface StateDeltaV2CleanupResult {
  sessionsExpired: number;
  tombstonesRemoved: number;
  bytesReleased: number;
  rowsReleased: number;
}

export interface StateDeltaV2FileManifestEntry {
  path: string;
  byteLength: number;
  sha256: string;
}

export interface CompleteReadOnlyStateDeltaV2Input {
  userId: string;
  sessionId: string;
  expectedGeneration: number;
  statusStdout: string;
  actualInputFiles: DirMap;
  outputFiles: DirMap;
  /** 可选锁内复查钩子：在 quota → save → session → provenance 锁内重查版本绑定字节、持久授权与能力。 */
  verifyBindingInLock?: (ctx: {
    saveId: string;
    userId: string;
    saveVersion: number;
    bindingBytes: Buffer | null;
    provenanceRow: VersionBindingProvenanceRow | null;
    session: typeof stateDeltaV2Session.$inferSelect;
  }) =>
    | { ok: true }
    | {
        ok: false;
        code: "SESSION_STATE_CONFLICT" | "INVALID_BINDING" | "CAPABILITY_UNSUPPORTED";
        reason: string;
      };
  now?: Date;
  monotonicDeadlineMs?: number;
  monotonicNow?: () => number;
  clockNow?: () => Date;
}

async function readSessionDeadline(
  db: Db,
  input: {
    userId: string;
    sessionId: string;
    now?: Date;
    clockNow?: () => Date;
    monotonicDeadlineMs?: number;
    monotonicNow?: () => number;
  },
): Promise<Date> {
  assertDeadline(input);
  return runBoundedTransaction(db, input, async (tx, refreshWaitLimit) => {
    await refreshWaitLimit();
    const [row] = await tx.select({ expiresAt: stateDeltaV2Session.expiresAt }).from(stateDeltaV2Session).where(and(
      eq(stateDeltaV2Session.id, input.sessionId), eq(stateDeltaV2Session.userId, input.userId),
    ));
    assertDeadline(input);
    if (!row) {
      await refreshWaitLimit();
      throw await missingSessionError(tx, input.userId, input.sessionId);
    }
    return row.expiresAt;
  });
}

async function missingSessionError(db: Db | Tx, userId: string, sessionId: string): Promise<StateDeltaV2Error> {
  const [tombstone] = await db.select({ id: stateDeltaV2Tombstone.id }).from(stateDeltaV2Tombstone).where(and(
    eq(stateDeltaV2Tombstone.id, sessionId), eq(stateDeltaV2Tombstone.userId, userId),
  ));
  if (tombstone) return new StateDeltaV2Error("SESSION_EXPIRED", "会话已到期并转入墓碑");
  return new StateDeltaV2Error("FORBIDDEN", "会话不存在或不属于当前用户");
}

function assertDeadline(input: { monotonicDeadlineMs?: number; monotonicNow?: () => number }): void {
  if (input.monotonicDeadlineMs === undefined) return;
  const now = input.monotonicNow?.() ?? performance.now();
  if (now >= input.monotonicDeadlineMs) {
    throw new StateDeltaV2Error("ATTEMPT_DEADLINE", "单调截止已到，拒绝继续暂存");
  }
}

function extractPgErrorCode(error: unknown): string | null {
  let current: unknown = error;
  for (let depth = 0; depth < 6 && current && typeof current === "object"; depth += 1) {
    const rec = current as { code?: unknown; cause?: unknown };
    if (typeof rec.code === "string" && rec.code.length > 0) {
      return rec.code;
    }
    current = rec.cause;
  }
  return null;
}

type BoundedLockTimeoutSource = "monotonic" | "absolute";

async function boundLockWait(
  tx: Tx,
  input: { monotonicDeadlineMs?: number; monotonicNow?: () => number; now?: Date; clockNow?: () => Date },
  absoluteDeadlineAt?: Date,
): Promise<BoundedLockTimeoutSource | null> {
  const monotonicRemaining = input.monotonicDeadlineMs === undefined
    ? Number.POSITIVE_INFINITY
    : input.monotonicDeadlineMs - (input.monotonicNow?.() ?? performance.now());
  const wallRemaining = absoluteDeadlineAt === undefined
    ? Number.POSITIVE_INFINITY
    : absoluteDeadlineAt.getTime() - wallNow(input).getTime();
  const remaining = Math.min(monotonicRemaining, wallRemaining);
  if (!Number.isFinite(remaining)) return null;
  if (remaining <= 0) {
    assertDeadline(input);
    if (wallRemaining <= 0) throw new StateDeltaV2Error("SESSION_EXPIRED", "绝对 TTL 已到，拒绝等待锁");
  }
  const timeoutMs = Math.max(1, Math.floor(remaining));
  await tx.execute(
    sql`select set_config('lock_timeout', ${`${timeoutMs}ms`}, true), set_config('statement_timeout', ${`${timeoutMs}ms`}, true)`,
  );
  return monotonicRemaining <= wallRemaining ? "monotonic" : "absolute";
}

/** 在单一短事务内沿同一绝对截止动态刷新 PG lock_timeout / statement_timeout，并在 55P03/57014 时按截止回滚并映射明确错误码。 */
async function runBoundedTransaction<T>(
  db: Db,
  input: { monotonicDeadlineMs?: number; monotonicNow?: () => number; now?: Date; clockNow?: () => Date },
  fn: (tx: Tx, refreshWaitLimit: (absoluteDeadlineAt?: Date) => Promise<void>) => Promise<T>,
  defaultAbsoluteDeadlineAt?: Date,
): Promise<T> {
  let lastBoundSource: BoundedLockTimeoutSource | null = null;
  let lastAbsoluteDeadlineAt: Date | undefined = defaultAbsoluteDeadlineAt;
  try {
    return await db.transaction(async (tx) => {
      const refreshWaitLimit = async (absoluteDeadlineAt = lastAbsoluteDeadlineAt): Promise<void> => {
        if (absoluteDeadlineAt !== undefined) {
          lastAbsoluteDeadlineAt = absoluteDeadlineAt;
        }
        const source = await boundLockWait(tx, input, absoluteDeadlineAt);
        if (source) lastBoundSource = source;
      };
      await refreshWaitLimit(defaultAbsoluteDeadlineAt);
      return await fn(tx, refreshWaitLimit);
    });
  } catch (error) {
    if (error instanceof StateDeltaV2Error) throw error;
    const pgCode = extractPgErrorCode(error);
    if ((pgCode === "55P03" || pgCode === "57014") && lastBoundSource !== null) {
      assertDeadline(input);
      if (lastAbsoluteDeadlineAt && wallNow(input).getTime() >= lastAbsoluteDeadlineAt.getTime()) {
        throw new StateDeltaV2Error("SESSION_EXPIRED", "绝对 TTL 已到，PG 等待已中止");
      }
      if (lastBoundSource === "absolute") {
        throw new StateDeltaV2Error("SESSION_EXPIRED", "绝对 TTL 等待超时，PG 事务已回滚");
      }
      throw new StateDeltaV2Error("ATTEMPT_DEADLINE", "PG 锁/语句累计等待达到绝对单调截止，事务已回滚");
    }
    throw error;
  }
}

function wallNow(input: { now?: Date; clockNow?: () => Date }): Date {
  return input.clockNow?.() ?? input.now ?? new Date();
}

function assertStillBeforeDeadline(input: { monotonicDeadlineMs?: number; monotonicNow?: () => number }, expiresAt: Date, now: Date): void {
  assertDeadline(input);
  if (expiresAt.getTime() <= now.getTime()) throw new StateDeltaV2Error("SESSION_EXPIRED", "绝对 TTL 已到，拒绝写入");
}

function stableJson(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(stableJson).join(",")}]`;
  const record = value as Record<string, unknown>;
  return `{${Object.keys(record).sort().map((key) => `${JSON.stringify(key)}:${stableJson(record[key])}`).join(",")}}`;
}

function encodeSealedInput(files: Record<string, Buffer>): Buffer {
  return encodeStateDeltaV2SealedPayload(files);
}

function validateMetadata(metadata: Record<string, unknown>): void {
  assertStateDeltaV2MetadataWithinLimit(metadata);
}

async function lockQuota(tx: Tx, refreshWaitLimit?: () => Promise<void>) {
  await tx.insert(stateDeltaV2Quota).values({ id: 1 }).onConflictDoNothing();
  if (refreshWaitLimit) await refreshWaitLimit();
  const [quota] = await tx.select().from(stateDeltaV2Quota).where(eq(stateDeltaV2Quota.id, 1)).for("update");
  if (!quota) throw new Error("state_delta_v2 配额行不存在");
  return quota;
}

async function cleanExpiredLocked(
  tx: Tx,
  quota: typeof stateDeltaV2Quota.$inferSelect,
  now: Date,
  batchLimit: number,
  refreshWaitLimit?: () => Promise<void>,
): Promise<StateDeltaV2CleanupResult> {
  if (refreshWaitLimit) await refreshWaitLimit();
  const expired = await tx
    .select()
    .from(stateDeltaV2Session)
    .where(lte(stateDeltaV2Session.expiresAt, now))
    .orderBy(stateDeltaV2Session.expiresAt)
    .limit(batchLimit)
    .for("update");

  let bytesReleased = 0;
  for (const row of expired) {
    await tx.insert(stateDeltaV2Tombstone).values({
      id: row.id,
      userId: row.userId,
      saveId: row.saveId,
      requestKey: row.requestKey,
      generation: row.generation,
      expiredAt: now,
      retainUntil: new Date(now.getTime() + STATE_DELTA_V2_LIMITS.tombstoneRetentionMs),
    });
    await tx.delete(stateDeltaV2Session).where(eq(stateDeltaV2Session.id, row.id));
    bytesReleased += row.reservedBytes;
  }

  if (refreshWaitLimit) await refreshWaitLimit();
  const tombstones = await tx
    .select({ id: stateDeltaV2Tombstone.id })
    .from(stateDeltaV2Tombstone)
    .where(lte(stateDeltaV2Tombstone.retainUntil, now))
    .orderBy(stateDeltaV2Tombstone.retainUntil)
    .limit(Math.max(0, batchLimit - expired.length))
    .for("update");
  if (tombstones.length > 0) {
    await tx.delete(stateDeltaV2Tombstone).where(inArray(stateDeltaV2Tombstone.id, tombstones.map((row) => row.id)));
  }

  const rowsReleased = tombstones.length;
  if (expired.length > 0 || rowsReleased > 0) {
    await tx.update(stateDeltaV2Quota).set({
      reservedBytes: Math.max(0, quota.reservedBytes - bytesReleased),
      rowCount: Math.max(0, quota.rowCount - rowsReleased),
      updatedAt: now,
    }).where(eq(stateDeltaV2Quota.id, 1));
  }
  return { sessionsExpired: expired.length, tombstonesRemoved: rowsReleased, bytesReleased, rowsReleased };
}

/** 对过期会话转墓碑并有界清理已过 24 小时的墓碑。 */
export async function cleanExpiredStateDeltaV2Staging(
  db: Db,
  options: {
    now?: Date;
    clockNow?: () => Date;
    batchLimit?: number;
    monotonicDeadlineMs?: number;
    monotonicNow?: () => number;
  } = {},
): Promise<StateDeltaV2CleanupResult> {
  assertDeadline(options);
  const now = options.now ?? options.clockNow?.() ?? new Date();
  const batchLimit = Math.max(1, Math.min(options.batchLimit ?? SWEEP_BATCH_LIMIT, SWEEP_BATCH_LIMIT));
  return runBoundedTransaction(db, options, async (tx, refreshWaitLimit) => {
    const quota = await lockQuota(tx, refreshWaitLimit);
    return cleanExpiredLocked(tx, quota, now, batchLimit, refreshWaitLimit);
  });
}

/** 建立会话时同事务预留 128 MiB 与一行；同键重放不续期、不另开代次。 */
export async function createStateDeltaV2Session(
  db: Db,
  input: CreateStateDeltaV2SessionInput,
): Promise<CreateStateDeltaV2SessionResult> {
  validateMetadata(input.metadata);
  assertDeadline(input);
  const startNow = wallNow(input);
  const initialExpiresAt = new Date(startNow.getTime() + STATE_DELTA_V2_LIMITS.absoluteTtlMs);
  const normalizedMetadata = JSON.parse(stableJson(input.metadata)) as Record<string, unknown>;

  return runBoundedTransaction(db, input, async (tx, refreshWaitLimit) => {
    const quotaBeforeSweep = await lockQuota(tx, refreshWaitLimit);
    assertDeadline(input);
    const sweepNow = wallNow(input);
    await cleanExpiredLocked(tx, quotaBeforeSweep, sweepNow, SWEEP_BATCH_LIMIT, refreshWaitLimit);
    await refreshWaitLimit();
    const [quota] = await tx.select().from(stateDeltaV2Quota).where(eq(stateDeltaV2Quota.id, 1)).for("update");
    if (!quota) throw new Error("state_delta_v2 配额行不存在");
    await refreshWaitLimit();
    const [ownedSave] = await tx.select({ id: save.id, version: save.version }).from(save).where(and(
      eq(save.id, input.saveId),
      eq(save.userId, input.userId),
    )).for("update");
    if (!ownedSave) throw new StateDeltaV2Error("FORBIDDEN", "存档不存在或不属于当前用户");
    if (String(ownedSave.version) !== input.sealedVersion) {
      throw new StateDeltaV2Error("SESSION_STATE_CONFLICT", "传入封存版本与当前存档版本不符");
    }
    assertDeadline(input);

    // 封存依据只从当前事务中的真实存档索引与字节生成；调用方不能自报目录摘要。
    await refreshWaitLimit();
    const archiveEntries = await listDirEntries(tx, input.saveId);
    const selectedPaths = selectEnginePathsForTransport(archiveEntries.map((entry) => entry.path)).pathsToSend
      .sort((a, b) => Buffer.compare(Buffer.from(a), Buffer.from(b)));
    await refreshWaitLimit();
    const selectedFiles = await loadFiles(tx, input.saveId, selectedPaths);
    const selectedManifest = selectedPaths.map((path) => {
      const expected = archiveEntries.find((entry) => entry.path === path);
      const content = selectedFiles[path];
      if (!expected || !content || expected.size !== content.byteLength || expected.sha256 !== sha256Hex(content)) {
        throw new StateDeltaV2Error("SHA_MISMATCH", `封存期间存档索引与实际字节不符：${path}`);
      }
      return { path, byteLength: content.byteLength, sha256: sha256Hex(content) };
    });
    const packedInput = encodeSealedInput(selectedFiles);
    const inputChunkCount = Math.max(1, Math.ceil(packedInput.length / STATE_DELTA_V2_LIMITS.chunkBytesInclusive));
    if (inputChunkCount > STATE_DELTA_V2_LIMITS.chunksPerDirectionInclusive) {
      throw new StateDeltaV2Error("LIMIT_EXCEEDED", "封存输入打包分片数超过 43");
    }
    const inputManifestSha256 = sha256Hex(encodeStateDeltaV2Manifest(selectedManifest));
    const fullDirectorySha256 = sha256Hex(encodeStateDeltaV2Manifest(archiveEntries.map((entry) => ({
      path: entry.path, byteLength: entry.size, sha256: entry.sha256,
    }))));
    assertDeadline(input);

    await refreshWaitLimit();
    const [existing] = await tx.select().from(stateDeltaV2Session).where(and(
      eq(stateDeltaV2Session.userId, input.userId),
      eq(stateDeltaV2Session.saveId, input.saveId),
      eq(stateDeltaV2Session.requestKey, input.requestKey),
    )).for("update");
    assertDeadline(input);
    if (existing) {
      if (existing.expiresAt <= wallNow(input)) throw new StateDeltaV2Error("SESSION_EXPIRED", "幂等键对应会话已过期");
      if (
        existing.artifactId !== input.artifactId ||
        existing.sealedVersion !== input.sealedVersion ||
        existing.inputManifestSha256 !== inputManifestSha256 ||
        existing.fullDirectorySha256 !== fullDirectorySha256 ||
        stableJson(existing.metadata) !== stableJson(normalizedMetadata)
      ) throw new StateDeltaV2Error("IDEMPOTENCY_CONFLICT", "同幂等键对应的封存声明不同");
      return { created: false, session: existing };
    }
    await refreshWaitLimit();
    const [tombstone] = await tx.select({ id: stateDeltaV2Tombstone.id })
      .from(stateDeltaV2Tombstone)
      .where(and(
        eq(stateDeltaV2Tombstone.userId, input.userId),
        eq(stateDeltaV2Tombstone.saveId, input.saveId),
        eq(stateDeltaV2Tombstone.requestKey, input.requestKey),
      ));
    if (tombstone) throw new StateDeltaV2Error("TOMBSTONE_REPLAY", "幂等键仍在墓碑保留期内");

    const usedBytes = quota.reservedBytes;
    const rowCount = quota.rowCount;
    if (
      usedBytes + STATE_DELTA_V2_LIMITS.reserveBytesPerSession > STATE_DELTA_V2_LIMITS.stagingBytesGlobalInclusive ||
      rowCount + 1 > STATE_DELTA_V2_LIMITS.rowsIncludingTombstonesInclusive
    ) throw new StateDeltaV2Error("CAPACITY_BUSY", "暂存配额或会话/墓碑行数已满");
    await refreshWaitLimit();
    const activeCounts = await tx.select({
      global: sql<number>`count(*)::int`,
      user: sql<number>`count(*) filter (where ${stateDeltaV2Session.userId} = ${input.userId})::int`,
    }).from(stateDeltaV2Session).where(sql`${stateDeltaV2Session.status} in ('prepared','running','staged')`);
    if ((activeCounts[0]?.user ?? 0) >= 1 || (activeCounts[0]?.global ?? 0) >= 2) {
      throw new StateDeltaV2Error("CAPACITY_BUSY", "活跃会话达到单用户 1 个或全局 2 个上限");
    }

    const createNow = wallNow(input);
    const expiresAt = new Date(createNow.getTime() + STATE_DELTA_V2_LIMITS.absoluteTtlMs);
    await refreshWaitLimit(expiresAt);
    const [session] = await tx.insert(stateDeltaV2Session).values({
      id: randomUUID(),
      userId: input.userId,
      saveId: input.saveId,
      requestKey: input.requestKey,
      generation: 1,
      status: "prepared",
      artifactId: input.artifactId,
      sealedVersion: input.sealedVersion,
      metadata: normalizedMetadata,
      inputManifestSha256,
      fullDirectorySha256,
      reservedBytes: STATE_DELTA_V2_LIMITS.reserveBytesPerSession,
      logicalBytes: 0,
      createdAt: createNow,
      expiresAt,
    }).returning();
    if (!session) throw new Error("创建 state_delta_v2 暂存会话失败");
    if (selectedManifest.length > 0) {
      await tx.insert(stateDeltaV2File).values(selectedManifest.map((entry, manifestIndex) => ({
        sessionId: session.id,
        generation: 1,
        direction: "input" as const,
        manifestIndex,
        ...entry,
      })));
    }
    const inputChunks = Array.from({ length: inputChunkCount }, (_, index) => ({
      sessionId: session.id,
      generation: 1,
      direction: "input" as const,
      chunkIndex: index,
      body: packedInput.subarray(index * STATE_DELTA_V2_LIMITS.chunkBytesInclusive,
        Math.min(packedInput.length, (index + 1) * STATE_DELTA_V2_LIMITS.chunkBytesInclusive)),
      byteLength: Math.min(STATE_DELTA_V2_LIMITS.chunkBytesInclusive,
        packedInput.length - index * STATE_DELTA_V2_LIMITS.chunkBytesInclusive),
      sha256: "",
      createdAt: createNow,
    })).map((chunk) => ({ ...chunk, sha256: sha256Hex(chunk.body) }));
    await tx.insert(stateDeltaV2Chunk).values(inputChunks);
    await tx.update(stateDeltaV2Session).set({ logicalBytes: packedInput.length }).where(eq(stateDeltaV2Session.id, session.id));
    await tx.update(stateDeltaV2Quota).set({
      reservedBytes: quota.reservedBytes + STATE_DELTA_V2_LIMITS.reserveBytesPerSession,
      rowCount: quota.rowCount + 1,
      updatedAt: createNow,
    }).where(eq(stateDeltaV2Quota.id, 1));
    assertStillBeforeDeadline(input, expiresAt, wallNow(input));
    return { created: true, session };
  }, initialExpiresAt);
}

/** 写片锁定所属会话并校验 user、TTL、代次、索引、长度与 SHA-256。 */
export async function writeStateDeltaV2Chunk(db: Db, input: WriteStateDeltaV2ChunkInput): Promise<{ inserted: boolean }> {
  assertDeadline(input);
  if (!Number.isInteger(input.index) || input.index < 0 || input.index >= STATE_DELTA_V2_LIMITS.chunksPerDirectionInclusive) {
    throw new StateDeltaV2Error("LIMIT_EXCEEDED", "分片索引超过方向上限");
  }
  if (input.body.byteLength > STATE_DELTA_V2_LIMITS.chunkBytesInclusive) {
    throw new StateDeltaV2Error("LIMIT_EXCEEDED", "单片正文超限");
  }
  if (sha256Hex(input.body) !== input.sha256) throw new StateDeltaV2Error("SHA_MISMATCH", "单片 SHA-256 不符");
  const absoluteDeadlineAt = await readSessionDeadline(db, input);
  assertDeadline(input);

  return runBoundedTransaction(db, input, async (tx, refreshWaitLimit) => {
    const [session] = await tx.select().from(stateDeltaV2Session).where(and(
      eq(stateDeltaV2Session.id, input.sessionId),
      eq(stateDeltaV2Session.userId, input.userId),
    )).for("update");
    if (!session) {
      await refreshWaitLimit(absoluteDeadlineAt);
      throw await missingSessionError(tx, input.userId, input.sessionId);
    }
    const currentNow = wallNow(input);
    assertStillBeforeDeadline(input, session.expiresAt, currentNow);
    if (session.generation !== input.generation) throw new StateDeltaV2Error("GENERATION_CONFLICT", "分片属于已失效代次");
    if (session.status !== "prepared" && session.status !== "running" && session.status !== "staged") {
      throw new StateDeltaV2Error("SESSION_STATE_CONFLICT", "当前会话状态不接受分片");
    }

    await refreshWaitLimit(session.expiresAt);
    const [existing] = await tx.select().from(stateDeltaV2Chunk).where(and(
      eq(stateDeltaV2Chunk.sessionId, input.sessionId),
      eq(stateDeltaV2Chunk.generation, input.generation),
      eq(stateDeltaV2Chunk.direction, input.direction),
      eq(stateDeltaV2Chunk.chunkIndex, input.index),
    ));
    if (existing) {
      if (existing.sha256 !== input.sha256 || existing.byteLength !== input.body.byteLength || !Buffer.from(existing.body).equals(input.body)) {
        throw new StateDeltaV2Error("SHA_MISMATCH", "相同分片索引对应不同字节");
      }
      return { inserted: false };
    }
    if (session.status === "staged") {
      throw new StateDeltaV2Error("SESSION_STATE_CONFLICT", "已封存代次不接受新的输出分片");
    }
    if (input.direction === "input") {
      throw new StateDeltaV2Error("SESSION_STATE_CONFLICT", "输入分片在会话封存事务中已固定，不接受后续替换或追加");
    }

    await refreshWaitLimit(session.expiresAt);
    const directionRows = await tx.select({
      chunks: sql<number>`count(*)::int`,
      bytes: sql<number>`coalesce(sum(${stateDeltaV2Chunk.byteLength}), 0)::bigint`,
    }).from(stateDeltaV2Chunk).where(and(
      eq(stateDeltaV2Chunk.sessionId, input.sessionId),
      eq(stateDeltaV2Chunk.generation, input.generation),
      eq(stateDeltaV2Chunk.direction, input.direction),
    ));
    const directionChunkCount = Number(directionRows[0]?.chunks ?? 0);
    const directionBytes = Number(directionRows[0]?.bytes ?? 0);
    if (
      directionChunkCount + 1 > STATE_DELTA_V2_LIMITS.chunksPerDirectionInclusive ||
      directionBytes + input.body.byteLength > STATE_DELTA_V2_LIMITS.logicalBytesPerDirectionInclusive ||
      session.logicalBytes + input.body.byteLength > STATE_DELTA_V2_LIMITS.logicalBytesPerSessionInclusive
    ) throw new StateDeltaV2Error("LIMIT_EXCEEDED", "方向或会话暂存总量超限");

    const writeNow = wallNow(input);
    await refreshWaitLimit(session.expiresAt);
    await tx.insert(stateDeltaV2Chunk).values({
      sessionId: input.sessionId,
      generation: input.generation,
      direction: input.direction,
      chunkIndex: input.index,
      body: input.body,
      byteLength: input.body.byteLength,
      sha256: input.sha256,
      createdAt: writeNow,
    });
    await tx.update(stateDeltaV2Session).set({
      logicalBytes: session.logicalBytes + input.body.byteLength,
      updatedAt: writeNow,
    }).where(eq(stateDeltaV2Session.id, input.sessionId));
    assertStillBeforeDeadline(input, session.expiresAt, wallNow(input));
    return { inserted: true };
  }, absoluteDeadlineAt);
}

/** 文件清单与正文分片分表存储，避免大目录元数据挤入会话行。 */
export async function writeStateDeltaV2FileManifest(
  db: Db,
  input: {
    userId: string;
    sessionId: string;
    generation: number;
    direction: "input" | "output";
    entries: readonly StateDeltaV2FileManifestEntry[];
    now?: Date;
    clockNow?: () => Date;
    monotonicDeadlineMs?: number;
    monotonicNow?: () => number;
  },
): Promise<{ inserted: boolean; fileCount: number }> {
  assertDeadline(input);
  if (input.entries.length > STATE_DELTA_V2_LIMITS.filesPerDirectionInclusive) {
    throw new StateDeltaV2Error("LIMIT_EXCEEDED", "单方向文件数超过 4096");
  }
  const seen = new Set<string>();
  const entries = [...input.entries].sort((a, b) => Buffer.compare(Buffer.from(a.path), Buffer.from(b.path)));
  const manifestBytes = entries.reduce((sum, entry) => sum + entry.byteLength, 0);
  if (!Number.isSafeInteger(manifestBytes) || manifestBytes > STATE_DELTA_V2_LIMITS.logicalBytesPerDirectionInclusive) {
    throw new StateDeltaV2Error("LIMIT_EXCEEDED", "文件清单所述目录逻辑正文超限");
  }
  for (const entry of entries) {
    if (
      !entry.path || entry.path.startsWith("/") || entry.path.includes("\\") ||
      entry.path.split("/").some((part) => part === ".." || part === "") ||
      entry.path.includes("\u0000") || Buffer.byteLength(entry.path, "utf8") > 4_096 ||
      !Number.isSafeInteger(entry.byteLength) || entry.byteLength < 0 ||
      !/^[a-f0-9]{64}$/.test(entry.sha256) || seen.has(entry.path)
    ) throw new StateDeltaV2Error("INVALID_REQUEST", "文件清单路径、长度或摘要无效");
    seen.add(entry.path);
  }
  const absoluteDeadlineAt = await readSessionDeadline(db, input);
  assertDeadline(input);
  return runBoundedTransaction(db, input, async (tx, refreshWaitLimit) => {
    const [session] = await tx.select().from(stateDeltaV2Session).where(and(
      eq(stateDeltaV2Session.id, input.sessionId),
      eq(stateDeltaV2Session.userId, input.userId),
    )).for("update");
    if (!session) {
      await refreshWaitLimit(absoluteDeadlineAt);
      throw await missingSessionError(tx, input.userId, input.sessionId);
    }
    assertStillBeforeDeadline(input, session.expiresAt, wallNow(input));
    if (session.generation !== input.generation) throw new StateDeltaV2Error("GENERATION_CONFLICT", "文件清单属于已失效代次");
    if (session.status !== "prepared" && session.status !== "running" && session.status !== "staged") {
      throw new StateDeltaV2Error("SESSION_STATE_CONFLICT", "当前会话状态不接受文件清单");
    }
    await refreshWaitLimit(session.expiresAt);
    const existing = await tx.select().from(stateDeltaV2File).where(and(
      eq(stateDeltaV2File.sessionId, input.sessionId),
      eq(stateDeltaV2File.generation, input.generation),
      eq(stateDeltaV2File.direction, input.direction),
    )).orderBy(stateDeltaV2File.manifestIndex);
    if (input.direction === "input") {
      const same = existing.length === entries.length && existing.every((row, index) => {
        const entry = entries[index];
        return entry !== undefined && row.path === entry.path && row.byteLength === entry.byteLength && row.sha256 === entry.sha256;
      });
      if (!same) throw new StateDeltaV2Error("SHA_MISMATCH", "同代文件清单重复提交但内容不同");
      return { inserted: false, fileCount: existing.length };
    }
    if (session.status === "staged") {
      const same = existing.length === entries.length && existing.every((row, index) => {
        const entry = entries[index];
        return entry !== undefined && row.path === entry.path && row.byteLength === entry.byteLength && row.sha256 === entry.sha256;
      });
      if (!same) throw new StateDeltaV2Error("SESSION_STATE_CONFLICT", "已封存代次只接受内容完全一致的清单重试");
      return { inserted: false, fileCount: existing.length };
    }
    if (existing.length > 0) {
      const same = existing.length === entries.length && existing.every((row, index) => {
        const entry = entries[index];
        return entry !== undefined && row.path === entry.path && row.byteLength === entry.byteLength && row.sha256 === entry.sha256;
      });
      if (!same) throw new StateDeltaV2Error("SHA_MISMATCH", "同代文件清单重复提交但内容不同");
      return { inserted: false, fileCount: existing.length };
    }
    await refreshWaitLimit(session.expiresAt);
    if (entries.length > 0) {
      await tx.insert(stateDeltaV2File).values(entries.map((entry, manifestIndex) => ({
        sessionId: input.sessionId,
        generation: input.generation,
        direction: input.direction,
        manifestIndex,
        path: entry.path,
        byteLength: entry.byteLength,
        sha256: entry.sha256,
      })));
    }
    if (input.direction === "output") {
      await tx.update(stateDeltaV2Session).set({ status: "staged", updatedAt: wallNow(input) })
        .where(eq(stateDeltaV2Session.id, input.sessionId));
    }
    assertStillBeforeDeadline(input, session.expiresAt, wallNow(input));
    return { inserted: true, fileCount: entries.length };
  }, absoluteDeadlineAt);
}

/** 仅可从可重试失败显式进入第二代；封存输入与绝对 TTL 永不改变。 */
export async function advanceStateDeltaV2Generation(
  db: Db,
  input: {
    userId: string;
    sessionId: string;
    expectedGeneration: number;
    now?: Date;
    clockNow?: () => Date;
    monotonicDeadlineMs?: number;
    monotonicNow?: () => number;
  },
): Promise<number> {
  assertDeadline(input);
  const absoluteDeadlineAt = await readSessionDeadline(db, input);
  assertDeadline(input);
  return runBoundedTransaction(db, input, async (tx, refreshWaitLimit) => {
    await lockQuota(tx, refreshWaitLimit);
    await refreshWaitLimit(absoluteDeadlineAt);
    const [session] = await tx.select().from(stateDeltaV2Session).where(and(
      eq(stateDeltaV2Session.id, input.sessionId),
      eq(stateDeltaV2Session.userId, input.userId),
    )).for("update");
    if (!session) {
      await refreshWaitLimit(absoluteDeadlineAt);
      throw await missingSessionError(tx, input.userId, input.sessionId);
    }
    assertStillBeforeDeadline(input, session.expiresAt, wallNow(input));
    if (session.generation !== input.expectedGeneration) throw new StateDeltaV2Error("GENERATION_CONFLICT", "会话代次已经变化");
    if (session.status !== "failed" || !session.retryable || session.attemptCount >= 2) {
      throw new StateDeltaV2Error("SESSION_STATE_CONFLICT", "仅可重试失败允许显式进入第二代");
    }
    await refreshWaitLimit(session.expiresAt);
    const activeCounts = await tx.select({
      global: sql<number>`count(*)::int`,
      user: sql<number>`count(*) filter (where ${stateDeltaV2Session.userId} = ${input.userId})::int`,
    }).from(stateDeltaV2Session).where(and(
      sql`${stateDeltaV2Session.status} in ('prepared','running','staged')`,
      sql`${stateDeltaV2Session.id} <> ${session.id}`,
    ));
    if ((activeCounts[0]?.global ?? 0) >= 2 || (activeCounts[0]?.user ?? 0) >= 1) {
      throw new StateDeltaV2Error("CAPACITY_BUSY", "活跃会话达到单用户 1 个或全局 2 个上限");
    }
    const generation = session.generation + 1;
    if (generation > 2) throw new StateDeltaV2Error("SESSION_STATE_CONFLICT", "总尝试次数不得超过 2");
    await refreshWaitLimit(session.expiresAt);
    await tx.delete(stateDeltaV2Chunk).where(and(
      eq(stateDeltaV2Chunk.sessionId, session.id),
      eq(stateDeltaV2Chunk.generation, session.generation),
      eq(stateDeltaV2Chunk.direction, "output"),
    ));
    await tx.delete(stateDeltaV2File).where(and(
      eq(stateDeltaV2File.sessionId, session.id),
      eq(stateDeltaV2File.generation, session.generation),
      eq(stateDeltaV2File.direction, "output"),
    ));
    const inputBytes = await tx.select({ bytes: sql<number>`coalesce(sum(${stateDeltaV2Chunk.byteLength}), 0)::bigint` })
      .from(stateDeltaV2Chunk).where(and(
        eq(stateDeltaV2Chunk.sessionId, session.id),
        eq(stateDeltaV2Chunk.direction, "input"),
      ));
    await tx.update(stateDeltaV2Session).set({ generation, status: "prepared", retryable: false,
      attemptCount: session.attemptCount + 1, logicalBytes: Number(inputBytes[0]?.bytes ?? 0), updatedAt: wallNow(input) })
      .where(eq(stateDeltaV2Session.id, session.id));
    assertStillBeforeDeadline(input, session.expiresAt, wallNow(input));
    return generation;
  }, absoluteDeadlineAt);
}

/** 只将调用方明确报告的可重试失败标记为失败；完成态和冲突态不能进入重试。 */
export async function markStateDeltaV2AttemptFailed(
  db: Db,
  input: {
    userId: string;
    sessionId: string;
    generation: number;
    retryable: boolean;
    now?: Date;
    clockNow?: () => Date;
    monotonicDeadlineMs?: number;
    monotonicNow?: () => number;
  },
): Promise<void> {
  assertDeadline(input);
  const absoluteDeadlineAt = await readSessionDeadline(db, input);
  assertDeadline(input);
  await runBoundedTransaction(db, input, async (tx, refreshWaitLimit) => {
    await lockQuota(tx, refreshWaitLimit);
    await refreshWaitLimit(absoluteDeadlineAt);
    const [session] = await tx.select().from(stateDeltaV2Session).where(and(
      eq(stateDeltaV2Session.id, input.sessionId), eq(stateDeltaV2Session.userId, input.userId),
    )).for("update");
    if (!session) {
      await refreshWaitLimit(absoluteDeadlineAt);
      throw await missingSessionError(tx, input.userId, input.sessionId);
    }
    assertStillBeforeDeadline(input, session.expiresAt, wallNow(input));
    if (session.generation !== input.generation) throw new StateDeltaV2Error("GENERATION_CONFLICT", "仅当前代次可标记失败");
    if (!(["prepared", "running", "staged"] as string[]).includes(session.status)) {
      throw new StateDeltaV2Error("SESSION_STATE_CONFLICT", "当前会话状态不能标记失败");
    }
    await refreshWaitLimit(session.expiresAt);
    await tx.update(stateDeltaV2Session).set({
      status: "failed",
      retryable: input.retryable && session.attemptCount < 2,
      updatedAt: wallNow(input),
    }).where(eq(stateDeltaV2Session.id, session.id));
    assertStillBeforeDeadline(input, session.expiresAt, wallNow(input));
  }, absoluteDeadlineAt);
}

/** 在同一事务中核验封存档、版本、两份目录字节和结果正文，再原子提交只读终态。 */
export async function completeReadOnlyStateDeltaV2Session(
  db: Db,
  input: CompleteReadOnlyStateDeltaV2Input,
): Promise<typeof stateDeltaV2Session.$inferSelect> {
  assertDeadline(input);
  const meta = await runBoundedTransaction(db, input, async (tx, refreshWaitLimit) => {
    await refreshWaitLimit();
    const [row] = await tx.select({ saveId: stateDeltaV2Session.saveId, expiresAt: stateDeltaV2Session.expiresAt }).from(stateDeltaV2Session).where(and(
      eq(stateDeltaV2Session.id, input.sessionId), eq(stateDeltaV2Session.userId, input.userId),
    ));
    assertDeadline(input);
    if (!row) {
      await refreshWaitLimit();
      throw await missingSessionError(tx, input.userId, input.sessionId);
    }
    return row;
  });
  assertDeadline(input);

  const outcome = await runBoundedTransaction(db, input, async (tx, refreshWaitLimit) => {
    const quota = await lockQuota(tx, refreshWaitLimit);
    await refreshWaitLimit(meta.expiresAt);
    const [saveRow] = await tx.select({ version: save.version }).from(save).where(and(
      eq(save.id, meta.saveId), eq(save.userId, input.userId), eq(save.archived, false),
    )).for("update");
    await refreshWaitLimit(meta.expiresAt);
    const [session] = await tx.select().from(stateDeltaV2Session).where(and(
      eq(stateDeltaV2Session.id, input.sessionId), eq(stateDeltaV2Session.userId, input.userId),
    )).for("update");
    if (!session) {
      await refreshWaitLimit(meta.expiresAt);
      throw await missingSessionError(tx, input.userId, input.sessionId);
    }
    assertStillBeforeDeadline(input, session.expiresAt, wallNow(input));
    if (session.generation !== input.expectedGeneration) throw new StateDeltaV2Error("GENERATION_CONFLICT", "finalize 代次与当前代次不符");
    if (session.status !== "staged") throw new StateDeltaV2Error("SESSION_STATE_CONFLICT", "只允许 staged 会话 finalize");

    let conflict = !saveRow || String(saveRow.version) !== session.sealedVersion;
    let conflictCode: StateDeltaV2ErrorCode = "SESSION_STATE_CONFLICT";
    let conflictReason = "finalize 时存档版本已变化或已归档，拒绝 completed";
    if (!conflict && input.verifyBindingInLock) {
      await refreshWaitLimit(session.expiresAt);
      const bindingMap = await loadFiles(tx, session.saveId, [VERSION_BINDING_PATH]);
      const bindingBytes = bindingMap[VERSION_BINDING_PATH] ?? null;
      await refreshWaitLimit(session.expiresAt);
      const provenanceRow = await readActiveVersionBindingProvenanceForShare(tx, {
        userId: input.userId,
        saveId: session.saveId,
      });
      const bindingCheck = input.verifyBindingInLock({
        saveId: session.saveId,
        userId: input.userId,
        saveVersion: saveRow!.version,
        bindingBytes,
        provenanceRow,
        session,
      });
      if (!bindingCheck.ok) {
        conflict = true;
        conflictCode = bindingCheck.code;
        conflictReason = bindingCheck.reason;
      }
    }
    if (!conflict) {
      await refreshWaitLimit(session.expiresAt);
      const archiveEntries = await listDirEntries(tx, session.saveId);
      const fullDigest = sha256Hex(encodeStateDeltaV2Manifest(archiveEntries.map((entry) => ({
        path: entry.path, byteLength: entry.size, sha256: entry.sha256,
      }))));
      if (fullDigest !== session.fullDirectorySha256) {
        if (input.verifyBindingInLock) {
          conflict = true;
          conflictCode = "SESSION_STATE_CONFLICT";
          conflictReason = "存档目录与会话封存证据不符";
        } else {
          throw new StateDeltaV2Error("SESSION_STATE_CONFLICT", "存档目录与会话封存证据不符");
        }
      }
    }
    if (!conflict) {
      await refreshWaitLimit(session.expiresAt);
      const inputManifest = await tx.select().from(stateDeltaV2File).where(and(
        eq(stateDeltaV2File.sessionId, session.id), eq(stateDeltaV2File.generation, 1), eq(stateDeltaV2File.direction, "input"),
      )).orderBy(stateDeltaV2File.manifestIndex);
      const inputDigest = sha256Hex(encodeStateDeltaV2Manifest(inputManifest.map((entry) => ({
        path: entry.path, byteLength: entry.byteLength, sha256: entry.sha256,
      }))));
      if (inputDigest !== session.inputManifestSha256) throw new StateDeltaV2Error("SHA_MISMATCH", "持久封存输入清单摘要不符");
      const selectedPaths = inputManifest.map((entry) => entry.path);
      await refreshWaitLimit(session.expiresAt);
      const actualArchiveFiles = await loadFiles(tx, session.saveId, selectedPaths);
      if (Object.keys(input.actualInputFiles).length !== selectedPaths.length) throw new StateDeltaV2Error("SHA_MISMATCH", "实际加载输入路径与封存清单不符");
      for (const entry of inputManifest) {
        const actual = actualArchiveFiles[entry.path];
        const loaded = input.actualInputFiles[entry.path];
        if (!actual || !loaded || actual.length !== entry.byteLength || sha256Hex(actual) !== entry.sha256 ||
          loaded.length !== actual.length || !loaded.equals(actual)) {
          throw new StateDeltaV2Error("SHA_MISMATCH", `实际加载输入字节与存档封存不符：${entry.path}`);
        }
      }
      await refreshWaitLimit(session.expiresAt);
      const inputChunks = await tx.select().from(stateDeltaV2Chunk).where(and(
        eq(stateDeltaV2Chunk.sessionId, session.id), eq(stateDeltaV2Chunk.generation, 1), eq(stateDeltaV2Chunk.direction, "input"),
      )).orderBy(stateDeltaV2Chunk.chunkIndex);
      if (inputChunks.length === 0 || inputChunks.some((chunk, index) => chunk.chunkIndex !== index || sha256Hex(chunk.body) !== chunk.sha256)) {
        throw new StateDeltaV2Error("MISSING_CHUNK", "持久封存输入分片缺失或摘要不符");
      }
      const sealedInputBytes = Buffer.concat(inputChunks.map((chunk) => Buffer.from(chunk.body)));
      if (!sealedInputBytes.equals(encodeSealedInput(actualArchiveFiles))) {
        throw new StateDeltaV2Error("SHA_MISMATCH", "持久输入分片与本会话封存的存档字节不符");
      }
      const outputEntries = Object.keys(input.outputFiles).map((path) => ({
        path, byteLength: input.outputFiles[path]!.length, sha256: sha256Hex(input.outputFiles[path]!),
      }));
      const outputPaths = Object.keys(input.outputFiles).sort((a, b) => Buffer.compare(Buffer.from(a), Buffer.from(b)));
      if (outputPaths.length !== selectedPaths.length || outputPaths.some((path, index) => path !== selectedPaths[index])) {
        throw new StateDeltaV2Error("SHA_MISMATCH", "只读 status 输出路径与本次传输选集不一致");
      }
      for (const entry of inputManifest) {
        const actual = actualArchiveFiles[entry.path];
        const output = input.outputFiles[entry.path];
        if (!actual || !output || output.length !== actual.length || !output.equals(actual)) {
          throw new StateDeltaV2Error("SHA_MISMATCH", `只读 status 输出字节与本次传输选集不一致：${entry.path}`);
        }
      }
      await refreshWaitLimit(session.expiresAt);
      const outputManifest = await tx.select().from(stateDeltaV2File).where(and(
        eq(stateDeltaV2File.sessionId, session.id), eq(stateDeltaV2File.generation, input.expectedGeneration), eq(stateDeltaV2File.direction, "output"),
      )).orderBy(stateDeltaV2File.manifestIndex);
      const stagedDigest = sha256Hex(encodeStateDeltaV2Manifest(outputManifest.map((entry) => ({
        path: entry.path, byteLength: entry.byteLength, sha256: entry.sha256,
      }))));
      if (stagedDigest !== sha256Hex(encodeStateDeltaV2Manifest(outputEntries))) throw new StateDeltaV2Error("SHA_MISMATCH", "实际输出字节与持久输出清单不符");
      await refreshWaitLimit(session.expiresAt);
      const outputChunks = await tx.select().from(stateDeltaV2Chunk).where(and(
        eq(stateDeltaV2Chunk.sessionId, session.id), eq(stateDeltaV2Chunk.generation, input.expectedGeneration), eq(stateDeltaV2Chunk.direction, "output"),
      )).orderBy(stateDeltaV2Chunk.chunkIndex);
      if (outputChunks.length === 0 || outputChunks.some((chunk, index) => chunk.chunkIndex !== index || sha256Hex(chunk.body) !== chunk.sha256) ||
        !Buffer.concat(outputChunks.map((chunk) => Buffer.from(chunk.body))).equals(encodeSealedInput(input.outputFiles))) {
        throw new StateDeltaV2Error("SHA_MISMATCH", "持久输出分片与实际输出目录字节不符");
      }
    }
    const summary = conflict ? null : {
      protocol: STATE_DELTA_V2_PROTOCOL, capability: STATE_DELTA_V2_STATUS_CAPABILITY,
      sealedVersion: session.sealedVersion, artifactId: session.artifactId,
      inputManifestSha256: session.inputManifestSha256,
      fullDirectorySha256: session.fullDirectorySha256,
      outputManifestSha256: sha256Hex(encodeStateDeltaV2Manifest(Object.keys(input.outputFiles).map((path) => ({
        path, byteLength: input.outputFiles[path]!.length, sha256: sha256Hex(input.outputFiles[path]!),
      })))),
      outputSha256: sha256Hex(encodeSealedInput(input.outputFiles)),
      stdout: input.statusStdout,
    };
    const summaryBytes = summary ? assertHttpJsonBodyWithinLimit(summary) : 0;
    const settledBytes = conflict ? 0 : session.logicalBytes + summaryBytes;
    if (settledBytes > STATE_DELTA_V2_LIMITS.reserveBytesPerSession) throw new StateDeltaV2Error("LIMIT_EXCEEDED", "含 stdout 的会话实际暂存字节超过 128 MiB");
    const nextQuotaBytes = Math.max(0, quota.reservedBytes - session.reservedBytes + settledBytes);
    if (nextQuotaBytes > STATE_DELTA_V2_LIMITS.stagingBytesGlobalInclusive) throw new StateDeltaV2Error("CAPACITY_BUSY", "最终计量超出全局暂存额度");
    const commitNow = wallNow(input);
    assertStillBeforeDeadline(input, session.expiresAt, commitNow);
    await refreshWaitLimit(session.expiresAt);
    const [updatedSession] = await tx.update(stateDeltaV2Session).set({
      status: conflict ? "conflict" : "completed", resultSummary: summary,
      retryable: false, reservedBytes: settledBytes, logicalBytes: settledBytes, updatedAt: commitNow,
    }).where(eq(stateDeltaV2Session.id, session.id)).returning();
    if (!updatedSession) throw new Error("更新 state_delta_v2 完成终态失败");
    if (conflict) {
      await tx.delete(stateDeltaV2Chunk).where(eq(stateDeltaV2Chunk.sessionId, session.id));
      await tx.delete(stateDeltaV2File).where(eq(stateDeltaV2File.sessionId, session.id));
    }
    await tx.update(stateDeltaV2Quota).set({ reservedBytes: nextQuotaBytes, updatedAt: commitNow }).where(eq(stateDeltaV2Quota.id, 1));
    assertStillBeforeDeadline(input, session.expiresAt, wallNow(input));
    return { conflict, conflictCode, conflictReason, session: updatedSession };
  }, meta.expiresAt);
  if (outcome.conflict) throw new StateDeltaV2Error(outcome.conflictCode, outcome.conflictReason);
  return outcome.session;
}

/** 当前用户读取会话状态；在有界事务中读取原会话后重查当前时钟判定绝对过期，跨租户查询统一返回 404。 */
export async function readStateDeltaV2Session(
  db: Db,
  input: {
    userId: string;
    sessionId: string;
    now?: Date;
    clockNow?: () => Date;
    monotonicDeadlineMs?: number;
    monotonicNow?: () => number;
  },
): Promise<typeof stateDeltaV2Session.$inferSelect> {
  assertDeadline(input);
  return runBoundedTransaction(db, input, async (tx, refreshWaitLimit) => {
    await refreshWaitLimit();
    const [session] = await tx.select().from(stateDeltaV2Session).where(and(
      eq(stateDeltaV2Session.id, input.sessionId),
      eq(stateDeltaV2Session.userId, input.userId),
    ));
    assertDeadline(input);
    if (session) {
      if (session.expiresAt <= wallNow(input)) throw new StateDeltaV2Error("SESSION_EXPIRED", "暂存会话已过期");
      return session;
    }
    await refreshWaitLimit();
    throw await missingSessionError(tx, input.userId, input.sessionId);
  });
}

/** 墓碑保留期内相同租户与幂等键被拒绝重放。 */
export async function assertStateDeltaV2IdempotencyKeyAvailable(
  db: Db,
  input: {
    userId: string;
    saveId: string;
    requestKey: string;
    monotonicDeadlineMs?: number;
    monotonicNow?: () => number;
  },
): Promise<void> {
  assertDeadline(input);
  await runBoundedTransaction(db, input, async (tx, refreshWaitLimit) => {
    await refreshWaitLimit();
    const [row] = await tx.select({ id: stateDeltaV2Tombstone.id }).from(stateDeltaV2Tombstone).where(and(
      eq(stateDeltaV2Tombstone.userId, input.userId),
      eq(stateDeltaV2Tombstone.saveId, input.saveId),
      eq(stateDeltaV2Tombstone.requestKey, input.requestKey),
    ));
    assertDeadline(input);
    if (row) throw new StateDeltaV2Error("TOMBSTONE_REPLAY", "幂等键仍在墓碑保留期内");
  });
}

export interface PrepareReadOnlyStatusSessionInput {
  userId: string;
  saveId: string;
  requestKey: string;
  /** 锁内同步校验真实版本绑定、持久来源与双侧能力（禁止网络或子进程等待）。 */
  verifyBindingAndCapabilities: (ctx: {
    saveId: string;
    userId: string;
    saveVersion: number;
    bindingBytes: Buffer | null;
    provenanceRow: VersionBindingProvenanceRow | null;
  }) => {
    artifactId: string;
    artifactDir: string;
    bindingSha256: string;
  };
  /** true 时在同一个短事务中直接将新会话/prepared 会话抢占为 running，保证同键并发仅一个赢家启动宿主。 */
  claimImmediately?: boolean;
  monotonicDeadlineMs?: number;
  monotonicNow?: () => number;
  clockNow?: () => Date;
  now?: Date;
}

export interface PrepareReadOnlyStatusSessionResult {
  created: boolean;
  claimed: boolean;
  session: typeof stateDeltaV2Session.$inferSelect;
  artifactDir: string;
  bindingSha256: string;
}

/**
 * 网页只读 status 编排专用单短事务准备原语：
 * 沿用 quota → save FOR UPDATE → session FOR UPDATE → provenance FOR SHARE 锁顺序，在同一短事务内完成归属核对、
 * 软归档拦截、真实版本绑定与双侧能力校验、目录封存、配额预留及当代执行权原子抢占。
 */
export async function prepareReadOnlyStatusSession(
  db: Db,
  input: PrepareReadOnlyStatusSessionInput,
): Promise<PrepareReadOnlyStatusSessionResult> {
  assertDeadline(input);
  const claimImmediately = input.claimImmediately ?? true;

  return runBoundedTransaction(db, input, async (tx, refreshWaitLimit) => {
    const quotaBeforeSweep = await lockQuota(tx, refreshWaitLimit);
    assertDeadline(input);
    const sweepNow = wallNow(input);
    await refreshWaitLimit();
    await cleanExpiredLocked(tx, quotaBeforeSweep, sweepNow, SWEEP_BATCH_LIMIT, refreshWaitLimit);
    await refreshWaitLimit();
    const [quota] = await tx.select().from(stateDeltaV2Quota).where(eq(stateDeltaV2Quota.id, 1)).for("update");
    if (!quota) throw new Error("state_delta_v2 配额行不存在");

    await refreshWaitLimit();
    const [ownedSave] = await tx.select({ id: save.id, version: save.version }).from(save).where(and(
      eq(save.id, input.saveId),
      eq(save.userId, input.userId),
      eq(save.archived, false),
    )).for("update");
    if (!ownedSave) throw new StateDeltaV2Error("FORBIDDEN", "存档不存在、已归档或不属于当前用户");
    assertDeadline(input);

    await refreshWaitLimit();
    const [existing] = await tx.select().from(stateDeltaV2Session).where(and(
      eq(stateDeltaV2Session.userId, input.userId),
      eq(stateDeltaV2Session.saveId, input.saveId),
      eq(stateDeltaV2Session.requestKey, input.requestKey),
    )).for("update");
    assertDeadline(input);
    if (existing) {
      // R3b：等锁完成后读取到原会话时重查当前实时时钟，已跨过绝对 TTL 的完成态/活跃态一律拒绝。
      if (existing.expiresAt <= wallNow(input)) {
        throw new StateDeltaV2Error("SESSION_EXPIRED", "幂等键对应会话已过期");
      }
      const existingMeta =
        existing.metadata && typeof existing.metadata === "object" && !Array.isArray(existing.metadata)
          ? (existing.metadata as Record<string, unknown>)
          : null;
      if (
        !existingMeta ||
        existingMeta.protocol !== STATE_DELTA_V2_PROTOCOL ||
        existingMeta.capability !== STATE_DELTA_V2_STATUS_CAPABILITY ||
        existingMeta.action !== "status"
      ) {
        throw new StateDeltaV2Error("IDEMPOTENCY_CONFLICT", "同幂等键不属于只读 status 原协议会话");
      }
      if (existing.status === "completed") {
        // R3：已完成且未过期的原会话按当前所有权与原协议边界直接复取，不依赖当前宿主、绑定或能力。
        return {
          created: false,
          claimed: false,
          session: existing,
          artifactDir: "",
          bindingSha256: typeof existingMeta.bindingSha256 === "string" ? existingMeta.bindingSha256 : "",
        };
      }
      if (existing.status === "prepared" && claimImmediately) {
        // 真正启动新执行前，仍须严格执行 R1 绑定/可信来源/双侧能力核验。
        await refreshWaitLimit(existing.expiresAt);
        const bindingMap = await loadFiles(tx, input.saveId, [VERSION_BINDING_PATH]);
        const bindingBytes = bindingMap[VERSION_BINDING_PATH] ?? null;
        await refreshWaitLimit(existing.expiresAt);
        const provenanceRow = await readActiveVersionBindingProvenanceForShare(tx, {
          userId: input.userId,
          saveId: input.saveId,
        });
        const verified = input.verifyBindingAndCapabilities({
          saveId: ownedSave.id,
          userId: input.userId,
          saveVersion: ownedSave.version,
          bindingBytes,
          provenanceRow,
        });
        assertDeadline(input);
        const metadata = {
          action: "status",
          bindingSha256: verified.bindingSha256,
          capability: STATE_DELTA_V2_STATUS_CAPABILITY,
          protocol: STATE_DELTA_V2_PROTOCOL,
        };
        validateMetadata(metadata);
        const normalizedMetadata = JSON.parse(stableJson(metadata)) as Record<string, unknown>;
        if (
          existing.artifactId !== verified.artifactId ||
          existing.sealedVersion !== String(ownedSave.version) ||
          stableJson(existing.metadata) !== stableJson(normalizedMetadata)
        ) {
          throw new StateDeltaV2Error("IDEMPOTENCY_CONFLICT", "同幂等键对应的封存声明已变化");
        }
        const claimNow = wallNow(input);
        assertStillBeforeDeadline(input, existing.expiresAt, claimNow);
        await refreshWaitLimit(existing.expiresAt);
        const [claimedRow] = await tx.update(stateDeltaV2Session).set({
          status: "running",
          updatedAt: claimNow,
        }).where(eq(stateDeltaV2Session.id, existing.id)).returning();
        if (!claimedRow) throw new Error("更新 state_delta_v2 会话执行权失败");
        assertStillBeforeDeadline(input, claimedRow.expiresAt, wallNow(input));
        return {
          created: false,
          claimed: true,
          session: claimedRow,
          artifactDir: verified.artifactDir,
          bindingSha256: verified.bindingSha256,
        };
      }
      // running / staged / failed / conflict 或不自动抢占的 prepared 均不得启动第二个宿主。
      return {
        created: false,
        claimed: false,
        session: existing,
        artifactDir: "",
        bindingSha256: typeof existingMeta.bindingSha256 === "string" ? existingMeta.bindingSha256 : "",
      };
    }

    await refreshWaitLimit();
    const [tombstone] = await tx.select({ id: stateDeltaV2Tombstone.id })
      .from(stateDeltaV2Tombstone)
      .where(and(
        eq(stateDeltaV2Tombstone.userId, input.userId),
        eq(stateDeltaV2Tombstone.saveId, input.saveId),
        eq(stateDeltaV2Tombstone.requestKey, input.requestKey),
      ));
    if (tombstone) throw new StateDeltaV2Error("TOMBSTONE_REPLAY", "幂等键仍在墓碑保留期内");

    // R1：新建执行在预留配额与建会话前，必须通过版本绑定完整性、可信来源验证器与双侧能力门槛。
    await refreshWaitLimit();
    const bindingMap = await loadFiles(tx, input.saveId, [VERSION_BINDING_PATH]);
    const bindingBytes = bindingMap[VERSION_BINDING_PATH] ?? null;
    await refreshWaitLimit();
    const provenanceRow = await readActiveVersionBindingProvenanceForShare(tx, {
      userId: input.userId,
      saveId: input.saveId,
    });
    const verified = input.verifyBindingAndCapabilities({
      saveId: ownedSave.id,
      userId: input.userId,
      saveVersion: ownedSave.version,
      bindingBytes,
      provenanceRow,
    });
    assertDeadline(input);

    const metadata = {
      action: "status",
      bindingSha256: verified.bindingSha256,
      capability: STATE_DELTA_V2_STATUS_CAPABILITY,
      protocol: STATE_DELTA_V2_PROTOCOL,
    };
    validateMetadata(metadata);
    const normalizedMetadata = JSON.parse(stableJson(metadata)) as Record<string, unknown>;

    if (
      quota.reservedBytes + STATE_DELTA_V2_LIMITS.reserveBytesPerSession > STATE_DELTA_V2_LIMITS.stagingBytesGlobalInclusive ||
      quota.rowCount + 1 > STATE_DELTA_V2_LIMITS.rowsIncludingTombstonesInclusive
    ) {
      throw new StateDeltaV2Error("CAPACITY_BUSY", "暂存配额或会话/墓碑行数已满");
    }
    await refreshWaitLimit();
    const activeCounts = await tx.select({
      global: sql<number>`count(*)::int`,
      user: sql<number>`count(*) filter (where ${stateDeltaV2Session.userId} = ${input.userId})::int`,
    }).from(stateDeltaV2Session).where(sql`${stateDeltaV2Session.status} in ('prepared','running','staged')`);
    if ((activeCounts[0]?.user ?? 0) >= 1 || (activeCounts[0]?.global ?? 0) >= 2) {
      throw new StateDeltaV2Error("CAPACITY_BUSY", "活跃会话达到单用户 1 个或全局 2 个上限");
    }

    await refreshWaitLimit();
    const archiveEntries = await listDirEntries(tx, input.saveId);
    const selectedPaths = selectEnginePathsForTransport(archiveEntries.map((entry) => entry.path)).pathsToSend
      .sort((a, b) => Buffer.compare(Buffer.from(a), Buffer.from(b)));
    await refreshWaitLimit();
    const selectedFiles = await loadFiles(tx, input.saveId, selectedPaths);
    const selectedManifest = selectedPaths.map((filePath) => {
      const expected = archiveEntries.find((entry) => entry.path === filePath);
      const content = selectedFiles[filePath];
      if (!expected || !content || expected.size !== content.byteLength || expected.sha256 !== sha256Hex(content)) {
        throw new StateDeltaV2Error("SHA_MISMATCH", `封存期间存档索引与实际字节不符：${filePath}`);
      }
      return { path: filePath, byteLength: content.byteLength, sha256: sha256Hex(content) };
    });
    const packedInput = encodeSealedInput(selectedFiles);
    const inputChunkCount = Math.max(1, Math.ceil(packedInput.length / STATE_DELTA_V2_LIMITS.chunkBytesInclusive));
    if (inputChunkCount > STATE_DELTA_V2_LIMITS.chunksPerDirectionInclusive) {
      throw new StateDeltaV2Error("LIMIT_EXCEEDED", "封存输入打包分片数超过 43");
    }
    const inputManifestSha256 = sha256Hex(encodeStateDeltaV2Manifest(selectedManifest));
    const fullDirectorySha256 = sha256Hex(encodeStateDeltaV2Manifest(archiveEntries.map((entry) => ({
      path: entry.path, byteLength: entry.size, sha256: entry.sha256,
    }))));
    assertDeadline(input);

    const createNow = wallNow(input);
    const expiresAt = new Date(createNow.getTime() + STATE_DELTA_V2_LIMITS.absoluteTtlMs);
    await refreshWaitLimit(expiresAt);

    const [session] = await tx.insert(stateDeltaV2Session).values({
      id: randomUUID(),
      userId: input.userId,
      saveId: input.saveId,
      requestKey: input.requestKey,
      generation: 1,
      status: claimImmediately ? "running" : "prepared",
      artifactId: verified.artifactId,
      sealedVersion: String(ownedSave.version),
      metadata: normalizedMetadata,
      inputManifestSha256,
      fullDirectorySha256,
      reservedBytes: STATE_DELTA_V2_LIMITS.reserveBytesPerSession,
      logicalBytes: packedInput.length,
      createdAt: createNow,
      updatedAt: createNow,
      expiresAt,
    }).returning();
    if (!session) throw new Error("创建 state_delta_v2 只读 status 会话失败");

    if (selectedManifest.length > 0) {
      await tx.insert(stateDeltaV2File).values(selectedManifest.map((entry, manifestIndex) => ({
        sessionId: session.id,
        generation: 1,
        direction: "input" as const,
        manifestIndex,
        ...entry,
      })));
    }
    const inputChunks = Array.from({ length: inputChunkCount }, (_, index) => {
      const body = packedInput.subarray(
        index * STATE_DELTA_V2_LIMITS.chunkBytesInclusive,
        Math.min(packedInput.length, (index + 1) * STATE_DELTA_V2_LIMITS.chunkBytesInclusive),
      );
      return {
        sessionId: session.id,
        generation: 1,
        direction: "input" as const,
        chunkIndex: index,
        body,
        byteLength: body.length,
        sha256: sha256Hex(body),
        createdAt: createNow,
      };
    });
    await tx.insert(stateDeltaV2Chunk).values(inputChunks);
    await tx.update(stateDeltaV2Quota).set({
      reservedBytes: quota.reservedBytes + STATE_DELTA_V2_LIMITS.reserveBytesPerSession,
      rowCount: quota.rowCount + 1,
      updatedAt: createNow,
    }).where(eq(stateDeltaV2Quota.id, 1));
    assertStillBeforeDeadline(input, expiresAt, wallNow(input));

    return {
      created: true,
      claimed: claimImmediately,
      session,
      artifactDir: verified.artifactDir,
      bindingSha256: verified.bindingSha256,
    };
  });
}

/**
 * 在短 PG 事务中原子认领指定代次的执行权（prepared → running）。
 * 仅锁定会话行，不持存档行锁；若该代次已处于 running/staged/completed/failed/conflict，返回 claimed=false。
 */
export async function claimStateDeltaV2Execution(
  db: Db,
  input: {
    userId: string;
    sessionId: string;
    expectedGeneration: number;
    now?: Date;
    monotonicDeadlineMs?: number;
    monotonicNow?: () => number;
    clockNow?: () => Date;
  },
): Promise<{ claimed: boolean; session: typeof stateDeltaV2Session.$inferSelect }> {
  assertDeadline(input);
  const absoluteDeadlineAt = await readSessionDeadline(db, input);
  assertDeadline(input);

  return runBoundedTransaction(db, input, async (tx, refreshWaitLimit) => {
    const [session] = await tx.select().from(stateDeltaV2Session).where(and(
      eq(stateDeltaV2Session.id, input.sessionId),
      eq(stateDeltaV2Session.userId, input.userId),
    )).for("update");
    if (!session) {
      await refreshWaitLimit(absoluteDeadlineAt);
      throw await missingSessionError(tx, input.userId, input.sessionId);
    }
    const currentNow = wallNow(input);
    assertStillBeforeDeadline(input, session.expiresAt, currentNow);
    if (session.generation !== input.expectedGeneration) {
      throw new StateDeltaV2Error("GENERATION_CONFLICT", "认领执行权时会话代次已变化");
    }
    if (session.status !== "prepared") {
      return { claimed: false, session };
    }
    await refreshWaitLimit(session.expiresAt);
    const [updated] = await tx.update(stateDeltaV2Session).set({
      status: "running",
      updatedAt: wallNow(input),
    }).where(eq(stateDeltaV2Session.id, session.id)).returning();
    if (!updated) throw new Error("更新 state_delta_v2 执行状态失败");
    assertStillBeforeDeadline(input, updated.expiresAt, wallNow(input));
    return { claimed: true, session: updated };
  }, absoluteDeadlineAt);
}

export interface StateDeltaV2PersistedInputPayload {
  session: typeof stateDeltaV2Session.$inferSelect;
  manifest: StateDeltaV2FileManifestEntry[];
  chunks: {
    index: number;
    byteLength: number;
    sha256: string;
    body: Buffer;
  }[];
}

/** 按当前用户并在同一单调绝对截止下读取会话已封存并持久化的输入清单与输入分片（不持存档锁）。 */
export async function readStateDeltaV2InputPayload(
  db: Db,
  input: {
    userId: string;
    sessionId: string;
    now?: Date;
    clockNow?: () => Date;
    monotonicDeadlineMs?: number;
    monotonicNow?: () => number;
  },
): Promise<StateDeltaV2PersistedInputPayload> {
  assertDeadline(input);
  return runBoundedTransaction(db, input, async (tx, refreshWaitLimit) => {
    await refreshWaitLimit();
    const [session] = await tx.select().from(stateDeltaV2Session).where(and(
      eq(stateDeltaV2Session.id, input.sessionId),
      eq(stateDeltaV2Session.userId, input.userId),
    ));
    if (!session) {
      await refreshWaitLimit();
      throw await missingSessionError(tx, input.userId, input.sessionId);
    }
    assertStillBeforeDeadline(input, session.expiresAt, wallNow(input));

    await refreshWaitLimit(session.expiresAt);
    const manifestRows = await tx.select().from(stateDeltaV2File).where(and(
      eq(stateDeltaV2File.sessionId, session.id),
      eq(stateDeltaV2File.generation, 1),
      eq(stateDeltaV2File.direction, "input"),
    )).orderBy(stateDeltaV2File.manifestIndex);
    assertStillBeforeDeadline(input, session.expiresAt, wallNow(input));

    await refreshWaitLimit(session.expiresAt);
    const chunkRows = await tx.select().from(stateDeltaV2Chunk).where(and(
      eq(stateDeltaV2Chunk.sessionId, session.id),
      eq(stateDeltaV2Chunk.generation, 1),
      eq(stateDeltaV2Chunk.direction, "input"),
    )).orderBy(stateDeltaV2Chunk.chunkIndex);
    assertStillBeforeDeadline(input, session.expiresAt, wallNow(input));

    if (chunkRows.length === 0) {
      throw new StateDeltaV2Error("MISSING_CHUNK", "持久封存输入分片缺失");
    }
    const chunks = chunkRows.map((row, expectedIndex) => {
      const body = Buffer.from(row.body);
      if (row.chunkIndex !== expectedIndex) {
        throw new StateDeltaV2Error("MISSING_CHUNK", "持久封存输入分片索引不连续");
      }
      if (body.byteLength !== row.byteLength) {
        throw new StateDeltaV2Error("LENGTH_MISMATCH", "持久封存输入分片长度不符");
      }
      if (sha256Hex(body) !== row.sha256) {
        throw new StateDeltaV2Error("SHA_MISMATCH", "持久封存输入分片摘要不符");
      }
      return {
        index: row.chunkIndex,
        byteLength: row.byteLength,
        sha256: row.sha256,
        body,
      };
    });

    const manifest = manifestRows.map((row) => ({
      path: row.path,
      byteLength: row.byteLength,
      sha256: row.sha256,
    }));
    const digest = sha256Hex(encodeStateDeltaV2Manifest(manifest));
    if (digest !== session.inputManifestSha256) {
      throw new StateDeltaV2Error("SHA_MISMATCH", "持久封存输入清单摘要与会话记录不符");
    }

    return { session, manifest, chunks };
  });
}

export interface RetryAndClaimReadOnlyStatusSessionInput {
  userId: string;
  sessionId: string;
  expectedGeneration: number;
  /** 锁内同步复查版本绑定完整性、持久来源与双侧能力（禁止网络或子进程等待）。 */
  verifyBindingAndCapabilities: (ctx: {
    saveId: string;
    userId: string;
    saveVersion: number;
    bindingBytes: Buffer | null;
    provenanceRow: VersionBindingProvenanceRow | null;
    session: typeof stateDeltaV2Session.$inferSelect;
  }) => {
    artifactId: string;
    artifactDir: string;
    bindingSha256: string;
  };
  now?: Date;
  clockNow?: () => Date;
  monotonicDeadlineMs?: number;
  monotonicNow?: () => number;
}

export interface RetryAndClaimReadOnlyStatusSessionResult {
  session: typeof stateDeltaV2Session.$inferSelect;
  artifactDir: string;
  bindingSha256: string;
}

/**
 * R2：显式换代并原子认领执行权（单一短事务，沿用 quota → save FOR UPDATE → session FOR UPDATE → provenance FOR SHARE 锁顺序）。
 * 在改写代次或清理旧输出前，先锁内重查归属、未软归档、当前版本、绑定原始字节、持久可信来源、制品树与双侧能力；
 * 任一不通过即事务回滚，原代次与状态保持不变，宿主零启动。
 */
export async function retryAndClaimReadOnlyStatusSession(
  db: Db,
  input: RetryAndClaimReadOnlyStatusSessionInput,
): Promise<RetryAndClaimReadOnlyStatusSessionResult> {
  assertDeadline(input);
  const meta = await runBoundedTransaction(db, input, async (tx, refreshWaitLimit) => {
    await refreshWaitLimit();
    const [row] = await tx
      .select({ saveId: stateDeltaV2Session.saveId, expiresAt: stateDeltaV2Session.expiresAt })
      .from(stateDeltaV2Session)
      .where(and(eq(stateDeltaV2Session.id, input.sessionId), eq(stateDeltaV2Session.userId, input.userId)));
    assertDeadline(input);
    if (!row) {
      await refreshWaitLimit();
      throw await missingSessionError(tx, input.userId, input.sessionId);
    }
    return row;
  });
  assertDeadline(input);

  return runBoundedTransaction(db, input, async (tx, refreshWaitLimit) => {
    await lockQuota(tx, refreshWaitLimit);
    await refreshWaitLimit(meta.expiresAt);
    const [ownedSave] = await tx
      .select({ id: save.id, version: save.version })
      .from(save)
      .where(and(eq(save.id, meta.saveId), eq(save.userId, input.userId), eq(save.archived, false)))
      .for("update");
    if (!ownedSave) throw new StateDeltaV2Error("FORBIDDEN", "存档不存在、已归档或不属于当前用户");

    await refreshWaitLimit(meta.expiresAt);
    const [session] = await tx
      .select()
      .from(stateDeltaV2Session)
      .where(and(eq(stateDeltaV2Session.id, input.sessionId), eq(stateDeltaV2Session.userId, input.userId)))
      .for("update");
    if (!session) {
      await refreshWaitLimit(meta.expiresAt);
      throw await missingSessionError(tx, input.userId, input.sessionId);
    }

    assertStillBeforeDeadline(input, session.expiresAt, wallNow(input));
    if (session.generation !== input.expectedGeneration) {
      throw new StateDeltaV2Error("GENERATION_CONFLICT", "会话代次已经变化");
    }
    if (session.status !== "failed" || !session.retryable || session.attemptCount >= 2) {
      throw new StateDeltaV2Error("SESSION_STATE_CONFLICT", "仅可重试失败允许显式进入第二代");
    }
    if (String(ownedSave.version) !== session.sealedVersion) {
      throw new StateDeltaV2Error("SESSION_STATE_CONFLICT", "重试前存档版本已变化，拒绝换代");
    }

    const expectedBindingSha256 =
      session.metadata && typeof session.metadata === "object" && !Array.isArray(session.metadata)
        ? (session.metadata as Record<string, unknown>).bindingSha256
        : null;
    await refreshWaitLimit(session.expiresAt);
    const bindingMap = await loadFiles(tx, session.saveId, [VERSION_BINDING_PATH]);
    const bindingBytes = bindingMap[VERSION_BINDING_PATH] ?? null;
    if (
      typeof expectedBindingSha256 !== "string" ||
      !bindingBytes ||
      sha256Hex(bindingBytes) !== expectedBindingSha256
    ) {
      throw new StateDeltaV2Error("SESSION_STATE_CONFLICT", "重试前版本绑定字节已变化，拒绝换代");
    }

    await refreshWaitLimit(session.expiresAt);
    const provenanceRow = await readActiveVersionBindingProvenanceForShare(tx, {
      userId: input.userId,
      saveId: session.saveId,
    });
    const verified = input.verifyBindingAndCapabilities({
      saveId: ownedSave.id,
      userId: input.userId,
      saveVersion: ownedSave.version,
      bindingBytes,
      provenanceRow,
      session,
    });
    if (verified.artifactId !== session.artifactId) {
      throw new StateDeltaV2Error("SESSION_STATE_CONFLICT", "重试前绑定制品标识与会话封存不一致");
    }
    assertDeadline(input);

    await refreshWaitLimit(session.expiresAt);
    const activeCounts = await tx
      .select({
        global: sql<number>`count(*)::int`,
        user: sql<number>`count(*) filter (where ${stateDeltaV2Session.userId} = ${input.userId})::int`,
      })
      .from(stateDeltaV2Session)
      .where(
        and(
          sql`${stateDeltaV2Session.status} in ('prepared','running','staged')`,
          sql`${stateDeltaV2Session.id} <> ${session.id}`,
        ),
      );
    if ((activeCounts[0]?.global ?? 0) >= 2 || (activeCounts[0]?.user ?? 0) >= 1) {
      throw new StateDeltaV2Error("CAPACITY_BUSY", "活跃会话达到单用户 1 个或全局 2 个上限");
    }

    const nextGeneration = session.generation + 1;
    if (nextGeneration > 2) {
      throw new StateDeltaV2Error("SESSION_STATE_CONFLICT", "总尝试次数不得超过 2");
    }

    await refreshWaitLimit(session.expiresAt);
    await tx.delete(stateDeltaV2Chunk).where(and(
      eq(stateDeltaV2Chunk.sessionId, session.id),
      eq(stateDeltaV2Chunk.generation, session.generation),
      eq(stateDeltaV2Chunk.direction, "output"),
    ));
    await tx.delete(stateDeltaV2File).where(and(
      eq(stateDeltaV2File.sessionId, session.id),
      eq(stateDeltaV2File.generation, session.generation),
      eq(stateDeltaV2File.direction, "output"),
    ));
    const inputBytes = await tx
      .select({ bytes: sql<number>`coalesce(sum(${stateDeltaV2Chunk.byteLength}), 0)::bigint` })
      .from(stateDeltaV2Chunk)
      .where(and(
        eq(stateDeltaV2Chunk.sessionId, session.id),
        eq(stateDeltaV2Chunk.direction, "input"),
      ));

    const claimNow = wallNow(input);
    assertStillBeforeDeadline(input, session.expiresAt, claimNow);
    await refreshWaitLimit(session.expiresAt);
    const [claimed] = await tx
      .update(stateDeltaV2Session)
      .set({
        generation: nextGeneration,
        status: "running",
        retryable: false,
        attemptCount: session.attemptCount + 1,
        logicalBytes: Number(inputBytes[0]?.bytes ?? 0),
        updatedAt: claimNow,
      })
      .where(eq(stateDeltaV2Session.id, session.id))
      .returning();
    if (!claimed) throw new Error("更新 state_delta_v2 重试代次与执行权失败");
    assertStillBeforeDeadline(input, claimed.expiresAt, wallNow(input));

    return {
      session: claimed,
      artifactDir: verified.artifactDir,
      bindingSha256: verified.bindingSha256,
    };
  }, meta.expiresAt);
}
