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
import { encodeStateDeltaV2Manifest } from "./directory";
import { selectEnginePathsForTransport } from "../transport-delta";
import {
  assertStateDeltaV2MetadataWithinLimit,
  assertHttpJsonBodyWithinLimit,
  STATE_DELTA_V2_LIMITS,
  StateDeltaV2Error,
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
  now?: Date;
  monotonicDeadlineMs?: number;
  monotonicNow?: () => number;
  clockNow?: () => Date;
}

async function readSessionDeadline(db: Db, userId: string, sessionId: string): Promise<Date> {
  const [row] = await db.select({ expiresAt: stateDeltaV2Session.expiresAt }).from(stateDeltaV2Session).where(and(
    eq(stateDeltaV2Session.id, sessionId), eq(stateDeltaV2Session.userId, userId),
  ));
  if (!row) throw await missingSessionError(db, userId, sessionId);
  return row.expiresAt;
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

async function boundLockWait(tx: Tx, input: { monotonicDeadlineMs?: number; monotonicNow?: () => number; now?: Date; clockNow?: () => Date }, absoluteDeadlineAt?: Date): Promise<void> {
  const monotonicRemaining = input.monotonicDeadlineMs === undefined
    ? Number.POSITIVE_INFINITY
    : input.monotonicDeadlineMs - (input.monotonicNow?.() ?? performance.now());
  const wallRemaining = absoluteDeadlineAt === undefined
    ? Number.POSITIVE_INFINITY
    : absoluteDeadlineAt.getTime() - wallNow(input).getTime();
  const remaining = Math.min(monotonicRemaining, wallRemaining);
  if (!Number.isFinite(remaining)) return;
  if (remaining <= 0) {
    assertDeadline(input);
    if (wallRemaining <= 0) throw new StateDeltaV2Error("SESSION_EXPIRED", "绝对 TTL 已到，拒绝等待锁");
  }
  await tx.execute(sql`select set_config('lock_timeout', ${`${Math.max(1, Math.floor(remaining))}ms`}, true)`);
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
  const paths = Object.keys(files).sort((a, b) => Buffer.compare(Buffer.from(a), Buffer.from(b)));
  const parts: Buffer[] = [];
  const count = Buffer.alloc(4);
  count.writeUInt32BE(paths.length);
  parts.push(Buffer.from("XCHAO_V2"), count);
  for (const path of paths) {
    const pathBytes = Buffer.from(path, "utf8");
    const pathLength = Buffer.alloc(4);
    pathLength.writeUInt32BE(pathBytes.length);
    const dataLength = Buffer.alloc(8);
    dataLength.writeBigUInt64BE(BigInt(files[path]!.length));
    parts.push(pathLength, pathBytes, dataLength, files[path]!);
  }
  const encoded = Buffer.concat(parts);
  if (encoded.length > STATE_DELTA_V2_LIMITS.logicalBytesPerDirectionInclusive) {
    throw new StateDeltaV2Error("LIMIT_EXCEEDED", "封存输入打包后超过单方向 64 MiB 上限");
  }
  return encoded;
}

function validateMetadata(metadata: Record<string, unknown>): void {
  assertStateDeltaV2MetadataWithinLimit(metadata);
}

async function lockQuota(tx: Tx) {
  await tx.insert(stateDeltaV2Quota).values({ id: 1 }).onConflictDoNothing();
  const [quota] = await tx.select().from(stateDeltaV2Quota).where(eq(stateDeltaV2Quota.id, 1)).for("update");
  if (!quota) throw new Error("state_delta_v2 配额行不存在");
  return quota;
}

async function cleanExpiredLocked(
  tx: Tx,
  quota: typeof stateDeltaV2Quota.$inferSelect,
  now: Date,
  batchLimit: number,
): Promise<StateDeltaV2CleanupResult> {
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
  options: { now?: Date; batchLimit?: number } = {},
): Promise<StateDeltaV2CleanupResult> {
  const now = options.now ?? new Date();
  const batchLimit = Math.max(1, Math.min(options.batchLimit ?? SWEEP_BATCH_LIMIT, SWEEP_BATCH_LIMIT));
  return db.transaction(async (tx) => {
    const quota = await lockQuota(tx);
    return cleanExpiredLocked(tx, quota, now, batchLimit);
  });
}

/** 建立会话时同事务预留 128 MiB 与一行；同键重放不续期、不另开代次。 */
export async function createStateDeltaV2Session(
  db: Db,
  input: CreateStateDeltaV2SessionInput,
): Promise<CreateStateDeltaV2SessionResult> {
  validateMetadata(input.metadata);
  assertDeadline(input);
  const now = input.now ?? new Date();
  const expiresAt = new Date(now.getTime() + STATE_DELTA_V2_LIMITS.absoluteTtlMs);
  const normalizedMetadata = JSON.parse(stableJson(input.metadata)) as Record<string, unknown>;

  return db.transaction(async (tx) => {
    await boundLockWait(tx, input, expiresAt);
    const quotaBeforeSweep = await lockQuota(tx);
    assertDeadline(input);
    await cleanExpiredLocked(tx, quotaBeforeSweep, now, SWEEP_BATCH_LIMIT);
    const [quota] = await tx.select().from(stateDeltaV2Quota).where(eq(stateDeltaV2Quota.id, 1)).for("update");
    if (!quota) throw new Error("state_delta_v2 配额行不存在");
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
    const archiveEntries = await listDirEntries(tx, input.saveId);
    const selectedPaths = selectEnginePathsForTransport(archiveEntries.map((entry) => entry.path)).pathsToSend
      .sort((a, b) => Buffer.compare(Buffer.from(a), Buffer.from(b)));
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
    assertStillBeforeDeadline(input, expiresAt, wallNow(input));

    const [existing] = await tx.select().from(stateDeltaV2Session).where(and(
      eq(stateDeltaV2Session.userId, input.userId),
      eq(stateDeltaV2Session.saveId, input.saveId),
      eq(stateDeltaV2Session.requestKey, input.requestKey),
    )).for("update");
    if (existing) {
      if (existing.expiresAt <= now) throw new StateDeltaV2Error("SESSION_EXPIRED", "幂等键对应会话已过期");
      if (
        existing.artifactId !== input.artifactId ||
        existing.sealedVersion !== input.sealedVersion ||
        existing.inputManifestSha256 !== inputManifestSha256 ||
        existing.fullDirectorySha256 !== fullDirectorySha256 ||
        stableJson(existing.metadata) !== stableJson(normalizedMetadata)
      ) throw new StateDeltaV2Error("IDEMPOTENCY_CONFLICT", "同幂等键对应的封存声明不同");
      return { created: false, session: existing };
    }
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
    const activeCounts = await tx.select({
      global: sql<number>`count(*)::int`,
      user: sql<number>`count(*) filter (where ${stateDeltaV2Session.userId} = ${input.userId})::int`,
    }).from(stateDeltaV2Session).where(sql`${stateDeltaV2Session.status} in ('prepared','running','staged')`);
    if ((activeCounts[0]?.user ?? 0) >= 1 || (activeCounts[0]?.global ?? 0) >= 2) {
      throw new StateDeltaV2Error("CAPACITY_BUSY", "活跃会话达到单用户 1 个或全局 2 个上限");
    }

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
      createdAt: now,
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
      createdAt: now,
    })).map((chunk) => ({ ...chunk, sha256: sha256Hex(chunk.body) }));
    await tx.insert(stateDeltaV2Chunk).values(inputChunks);
    await tx.update(stateDeltaV2Session).set({ logicalBytes: packedInput.length }).where(eq(stateDeltaV2Session.id, session.id));
    await tx.update(stateDeltaV2Quota).set({
      reservedBytes: quota.reservedBytes + STATE_DELTA_V2_LIMITS.reserveBytesPerSession,
      rowCount: quota.rowCount + 1,
      updatedAt: now,
    }).where(eq(stateDeltaV2Quota.id, 1));
    assertStillBeforeDeadline(input, expiresAt, wallNow(input));
    return { created: true, session };
  });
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
  const now = input.now ?? new Date();
  const absoluteDeadlineAt = await readSessionDeadline(db, input.userId, input.sessionId);

  return db.transaction(async (tx) => {
    await boundLockWait(tx, input, absoluteDeadlineAt);
    const [session] = await tx.select().from(stateDeltaV2Session).where(and(
      eq(stateDeltaV2Session.id, input.sessionId),
      eq(stateDeltaV2Session.userId, input.userId),
    )).for("update");
    if (!session) throw await missingSessionError(tx, input.userId, input.sessionId);
    assertStillBeforeDeadline(input, session.expiresAt, wallNow(input));
    if (session.expiresAt <= now) throw new StateDeltaV2Error("SESSION_EXPIRED", "暂存会话已过期");
    if (session.generation !== input.generation) throw new StateDeltaV2Error("GENERATION_CONFLICT", "分片属于已失效代次");
    if (session.status !== "prepared" && session.status !== "running" && session.status !== "staged") {
      throw new StateDeltaV2Error("SESSION_STATE_CONFLICT", "当前会话状态不接受分片");
    }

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

    await tx.insert(stateDeltaV2Chunk).values({
      sessionId: input.sessionId,
      generation: input.generation,
      direction: input.direction,
      chunkIndex: input.index,
      body: input.body,
      byteLength: input.body.byteLength,
      sha256: input.sha256,
      createdAt: now,
    });
    await tx.update(stateDeltaV2Session).set({
      logicalBytes: session.logicalBytes + input.body.byteLength,
      updatedAt: now,
    }).where(eq(stateDeltaV2Session.id, input.sessionId));
    assertStillBeforeDeadline(input, session.expiresAt, wallNow(input));
    return { inserted: true };
  });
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
    monotonicDeadlineMs?: number;
    monotonicNow?: () => number;
  },
): Promise<{ inserted: boolean; fileCount: number }> {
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
  const now = input.now ?? new Date();
  const absoluteDeadlineAt = await readSessionDeadline(db, input.userId, input.sessionId);
  return db.transaction(async (tx) => {
    await boundLockWait(tx, input, absoluteDeadlineAt);
    const [session] = await tx.select().from(stateDeltaV2Session).where(and(
      eq(stateDeltaV2Session.id, input.sessionId),
      eq(stateDeltaV2Session.userId, input.userId),
    )).for("update");
    if (!session) throw await missingSessionError(tx, input.userId, input.sessionId);
    assertStillBeforeDeadline(input, session.expiresAt, wallNow(input));
    if (session.expiresAt <= now) throw new StateDeltaV2Error("SESSION_EXPIRED", "暂存会话已过期");
    if (session.generation !== input.generation) throw new StateDeltaV2Error("GENERATION_CONFLICT", "文件清单属于已失效代次");
    if (session.status !== "prepared" && session.status !== "running" && session.status !== "staged") {
      throw new StateDeltaV2Error("SESSION_STATE_CONFLICT", "当前会话状态不接受文件清单");
    }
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
      await tx.update(stateDeltaV2Session).set({ status: "staged", updatedAt: now })
        .where(eq(stateDeltaV2Session.id, input.sessionId));
    }
    assertStillBeforeDeadline(input, session.expiresAt, wallNow(input));
    return { inserted: true, fileCount: entries.length };
  });
}

/** 仅可从可重试失败显式进入第二代；封存输入与绝对 TTL 永不改变。 */
export async function advanceStateDeltaV2Generation(
  db: Db,
  input: { userId: string; sessionId: string; expectedGeneration: number; now?: Date; monotonicDeadlineMs?: number; monotonicNow?: () => number },
): Promise<number> {
  const now = input.now ?? new Date();
  const absoluteDeadlineAt = await readSessionDeadline(db, input.userId, input.sessionId);
  return db.transaction(async (tx) => {
    await boundLockWait(tx, input, absoluteDeadlineAt);
    await lockQuota(tx);
    const [session] = await tx.select().from(stateDeltaV2Session).where(and(
      eq(stateDeltaV2Session.id, input.sessionId),
      eq(stateDeltaV2Session.userId, input.userId),
    )).for("update");
    if (!session) throw await missingSessionError(tx, input.userId, input.sessionId);
    assertStillBeforeDeadline(input, session.expiresAt, wallNow(input));
    if (session.expiresAt <= now) throw new StateDeltaV2Error("SESSION_EXPIRED", "暂存会话已过期");
    if (session.generation !== input.expectedGeneration) throw new StateDeltaV2Error("GENERATION_CONFLICT", "会话代次已经变化");
    if (session.status !== "failed" || !session.retryable || session.attemptCount >= 2) {
      throw new StateDeltaV2Error("SESSION_STATE_CONFLICT", "仅可重试失败允许显式进入第二代");
    }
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
      attemptCount: session.attemptCount + 1, logicalBytes: Number(inputBytes[0]?.bytes ?? 0), updatedAt: now })
      .where(eq(stateDeltaV2Session.id, session.id));
    assertStillBeforeDeadline(input, session.expiresAt, wallNow(input));
    return generation;
  });
}

/** 只将调用方明确报告的可重试失败标记为失败；完成态和冲突态不能进入重试。 */
export async function markStateDeltaV2AttemptFailed(
  db: Db,
  input: { userId: string; sessionId: string; generation: number; retryable: boolean; now?: Date; monotonicDeadlineMs?: number; monotonicNow?: () => number },
): Promise<void> {
  const now = input.now ?? new Date();
  const absoluteDeadlineAt = await readSessionDeadline(db, input.userId, input.sessionId);
  await db.transaction(async (tx) => {
    await boundLockWait(tx, input, absoluteDeadlineAt);
    await lockQuota(tx);
    const [session] = await tx.select().from(stateDeltaV2Session).where(and(
      eq(stateDeltaV2Session.id, input.sessionId), eq(stateDeltaV2Session.userId, input.userId),
    )).for("update");
    if (!session) throw await missingSessionError(tx, input.userId, input.sessionId);
    assertStillBeforeDeadline(input, session.expiresAt, wallNow(input));
    if (session.generation !== input.generation) throw new StateDeltaV2Error("GENERATION_CONFLICT", "仅当前代次可标记失败");
    if (!(["prepared", "running", "staged"] as string[]).includes(session.status)) {
      throw new StateDeltaV2Error("SESSION_STATE_CONFLICT", "当前会话状态不能标记失败");
    }
    await tx.update(stateDeltaV2Session).set({
      status: "failed",
      retryable: input.retryable && session.attemptCount < 2,
      updatedAt: now,
    }).where(eq(stateDeltaV2Session.id, session.id));
    assertStillBeforeDeadline(input, session.expiresAt, wallNow(input));
  });
}

/** 在同一事务中核验封存档、版本、两份目录字节和结果正文，再原子提交只读终态。 */
export async function completeReadOnlyStateDeltaV2Session(
  db: Db,
  input: CompleteReadOnlyStateDeltaV2Input,
): Promise<typeof stateDeltaV2Session.$inferSelect> {
  const now = input.now ?? new Date();
  const [meta] = await db.select({ saveId: stateDeltaV2Session.saveId, expiresAt: stateDeltaV2Session.expiresAt }).from(stateDeltaV2Session).where(and(
    eq(stateDeltaV2Session.id, input.sessionId), eq(stateDeltaV2Session.userId, input.userId),
  ));
  if (!meta) throw await missingSessionError(db, input.userId, input.sessionId);

  const outcome = await db.transaction(async (tx) => {
    await boundLockWait(tx, input, meta.expiresAt);
    const quota = await lockQuota(tx);
    const [saveRow] = await tx.select({ version: save.version }).from(save).where(and(
      eq(save.id, meta.saveId), eq(save.userId, input.userId),
    )).for("update");
    const [session] = await tx.select().from(stateDeltaV2Session).where(and(
      eq(stateDeltaV2Session.id, input.sessionId), eq(stateDeltaV2Session.userId, input.userId),
    )).for("update");
    if (!session) throw await missingSessionError(tx, input.userId, input.sessionId);
    assertStillBeforeDeadline(input, session.expiresAt, wallNow(input));
    if (session.generation !== input.expectedGeneration) throw new StateDeltaV2Error("GENERATION_CONFLICT", "finalize 代次与当前代次不符");
    if (session.status !== "staged") throw new StateDeltaV2Error("SESSION_STATE_CONFLICT", "只允许 staged 会话 finalize");

    const conflict = !saveRow || String(saveRow.version) !== session.sealedVersion;
    if (!conflict) {
      const archiveEntries = await listDirEntries(tx, session.saveId);
      const fullDigest = sha256Hex(encodeStateDeltaV2Manifest(archiveEntries.map((entry) => ({
        path: entry.path, byteLength: entry.size, sha256: entry.sha256,
      }))));
      if (fullDigest !== session.fullDirectorySha256) {
        throw new StateDeltaV2Error("SESSION_STATE_CONFLICT", "存档目录与会话封存证据不符");
      }
      const inputManifest = await tx.select().from(stateDeltaV2File).where(and(
        eq(stateDeltaV2File.sessionId, session.id), eq(stateDeltaV2File.generation, 1), eq(stateDeltaV2File.direction, "input"),
      )).orderBy(stateDeltaV2File.manifestIndex);
      const inputDigest = sha256Hex(encodeStateDeltaV2Manifest(inputManifest.map((entry) => ({
        path: entry.path, byteLength: entry.byteLength, sha256: entry.sha256,
      }))));
      if (inputDigest !== session.inputManifestSha256) throw new StateDeltaV2Error("SHA_MISMATCH", "持久封存输入清单摘要不符");
      const selectedPaths = inputManifest.map((entry) => entry.path);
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
      const outputManifest = await tx.select().from(stateDeltaV2File).where(and(
        eq(stateDeltaV2File.sessionId, session.id), eq(stateDeltaV2File.generation, input.expectedGeneration), eq(stateDeltaV2File.direction, "output"),
      )).orderBy(stateDeltaV2File.manifestIndex);
      const stagedDigest = sha256Hex(encodeStateDeltaV2Manifest(outputManifest.map((entry) => ({
        path: entry.path, byteLength: entry.byteLength, sha256: entry.sha256,
      }))));
      if (stagedDigest !== sha256Hex(encodeStateDeltaV2Manifest(outputEntries))) throw new StateDeltaV2Error("SHA_MISMATCH", "实际输出字节与持久输出清单不符");
      const outputChunks = await tx.select().from(stateDeltaV2Chunk).where(and(
        eq(stateDeltaV2Chunk.sessionId, session.id), eq(stateDeltaV2Chunk.generation, input.expectedGeneration), eq(stateDeltaV2Chunk.direction, "output"),
      )).orderBy(stateDeltaV2Chunk.chunkIndex);
      if (outputChunks.length === 0 || outputChunks.some((chunk, index) => chunk.chunkIndex !== index || sha256Hex(chunk.body) !== chunk.sha256) ||
        !Buffer.concat(outputChunks.map((chunk) => Buffer.from(chunk.body))).equals(encodeSealedInput(input.outputFiles))) {
        throw new StateDeltaV2Error("SHA_MISMATCH", "持久输出分片与实际输出目录字节不符");
      }
    }
    const summary = conflict ? null : {
      protocol: "state_delta_v2", capability: "state_delta_v2.status_read",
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
    await tx.update(stateDeltaV2Session).set({
      status: conflict ? "conflict" : "completed", resultSummary: summary,
      retryable: false, reservedBytes: settledBytes, logicalBytes: settledBytes, updatedAt: now,
    }).where(eq(stateDeltaV2Session.id, session.id));
    if (conflict) {
      await tx.delete(stateDeltaV2Chunk).where(eq(stateDeltaV2Chunk.sessionId, session.id));
      await tx.delete(stateDeltaV2File).where(eq(stateDeltaV2File.sessionId, session.id));
    }
    await tx.update(stateDeltaV2Quota).set({ reservedBytes: nextQuotaBytes, updatedAt: now }).where(eq(stateDeltaV2Quota.id, 1));
    assertStillBeforeDeadline(input, session.expiresAt, wallNow(input));
    return { conflict, id: session.id };
  });
  if (outcome.conflict) throw new StateDeltaV2Error("SESSION_STATE_CONFLICT", "finalize 时存档版本已变化，拒绝 completed");
  const [completed] = await db.select().from(stateDeltaV2Session).where(eq(stateDeltaV2Session.id, outcome.id));
  if (!completed) throw await missingSessionError(db, input.userId, input.sessionId);
  return completed;
}

/** 当前用户读取会话状态；跨租户查询统一返回 404，避免泄露会话存在性。 */
export async function readStateDeltaV2Session(
  db: Db,
  input: { userId: string; sessionId: string; now?: Date },
): Promise<typeof stateDeltaV2Session.$inferSelect> {
  const [session] = await db.select().from(stateDeltaV2Session).where(and(
    eq(stateDeltaV2Session.id, input.sessionId),
    eq(stateDeltaV2Session.userId, input.userId),
  ));
  if (session) {
    if (session.expiresAt <= (input.now ?? new Date())) throw new StateDeltaV2Error("SESSION_EXPIRED", "暂存会话已过期");
    return session;
  }
  throw await missingSessionError(db, input.userId, input.sessionId);
}

/** 墓碑保留期内相同租户与幂等键被拒绝重放。 */
export async function assertStateDeltaV2IdempotencyKeyAvailable(
  db: Db,
  input: { userId: string; saveId: string; requestKey: string },
): Promise<void> {
  const [row] = await db.select({ id: stateDeltaV2Tombstone.id }).from(stateDeltaV2Tombstone).where(and(
    eq(stateDeltaV2Tombstone.userId, input.userId),
    eq(stateDeltaV2Tombstone.saveId, input.saveId),
    eq(stateDeltaV2Tombstone.requestKey, input.requestKey),
  ));
  if (row) throw new StateDeltaV2Error("TOMBSTONE_REPLAY", "幂等键仍在墓碑保留期内");
}
