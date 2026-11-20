import { randomUUID } from "node:crypto";

import { and, eq, inArray, lte, sql } from "drizzle-orm";

import type { Db } from "@/db";
import type { Tx } from "../dir";
import {
  stateDeltaV2Chunk,
  stateDeltaV2File,
  stateDeltaV2Quota,
  stateDeltaV2Session,
  stateDeltaV2Tombstone,
} from "@/db/schema";
import { save } from "@/db/schema";
import {
  assertStateDeltaV2MetadataWithinLimit,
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

function assertDeadline(input: { monotonicDeadlineMs?: number; monotonicNow?: () => number }): void {
  if (input.monotonicDeadlineMs === undefined) return;
  const now = input.monotonicNow?.() ?? performance.now();
  if (now >= input.monotonicDeadlineMs) {
    throw new StateDeltaV2Error("ATTEMPT_DEADLINE", "单调截止已到，拒绝继续暂存");
  }
}

function stableJson(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(stableJson).join(",")}]`;
  const record = value as Record<string, unknown>;
  return `{${Object.keys(record).sort().map((key) => `${JSON.stringify(key)}:${stableJson(record[key])}`).join(",")}}`;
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
    const quotaBeforeSweep = await lockQuota(tx);
    await cleanExpiredLocked(tx, quotaBeforeSweep, now, SWEEP_BATCH_LIMIT);
    const [quota] = await tx.select().from(stateDeltaV2Quota).where(eq(stateDeltaV2Quota.id, 1)).for("update");
    if (!quota) throw new Error("state_delta_v2 配额行不存在");
    const [ownedSave] = await tx.select({ id: save.id }).from(save).where(and(
      eq(save.id, input.saveId),
      eq(save.userId, input.userId),
    ));
    if (!ownedSave) throw new StateDeltaV2Error("FORBIDDEN", "存档不存在或不属于当前用户");

    const [existing] = await tx.select().from(stateDeltaV2Session).where(and(
      eq(stateDeltaV2Session.userId, input.userId),
      eq(stateDeltaV2Session.saveId, input.saveId),
      eq(stateDeltaV2Session.requestKey, input.requestKey),
    )).for("update");
    if (existing) {
      if (
        existing.artifactId !== input.artifactId ||
        existing.sealedVersion !== input.sealedVersion ||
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
      reservedBytes: STATE_DELTA_V2_LIMITS.reserveBytesPerSession,
      logicalBytes: 0,
      createdAt: now,
      expiresAt,
    }).returning();
    if (!session) throw new Error("创建 state_delta_v2 暂存会话失败");
    await tx.update(stateDeltaV2Quota).set({
      reservedBytes: quota.reservedBytes + STATE_DELTA_V2_LIMITS.reserveBytesPerSession,
      rowCount: quota.rowCount + 1,
      updatedAt: now,
    }).where(eq(stateDeltaV2Quota.id, 1));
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

  return db.transaction(async (tx) => {
    const [session] = await tx.select().from(stateDeltaV2Session).where(and(
      eq(stateDeltaV2Session.id, input.sessionId),
      eq(stateDeltaV2Session.userId, input.userId),
    )).for("update");
    if (!session) throw new StateDeltaV2Error("FORBIDDEN", "会话不存在或不属于当前用户");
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
  return db.transaction(async (tx) => {
    const [session] = await tx.select().from(stateDeltaV2Session).where(and(
      eq(stateDeltaV2Session.id, input.sessionId),
      eq(stateDeltaV2Session.userId, input.userId),
    )).for("update");
    if (!session) throw new StateDeltaV2Error("FORBIDDEN", "会话不存在或不属于当前用户");
    if (session.expiresAt <= now) throw new StateDeltaV2Error("SESSION_EXPIRED", "暂存会话已过期");
    if (session.generation !== input.generation) throw new StateDeltaV2Error("GENERATION_CONFLICT", "文件清单属于已失效代次");
    const existing = await tx.select().from(stateDeltaV2File).where(and(
      eq(stateDeltaV2File.sessionId, input.sessionId),
      eq(stateDeltaV2File.generation, input.generation),
      eq(stateDeltaV2File.direction, input.direction),
    )).orderBy(stateDeltaV2File.manifestIndex);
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
    return { inserted: true, fileCount: entries.length };
  });
}

/** 新一代重试会删去旧代正文，但保留原绝对 TTL 和 128 MiB 预留。 */
export async function advanceStateDeltaV2Generation(
  db: Db,
  input: { userId: string; sessionId: string; expectedGeneration: number; now?: Date },
): Promise<number> {
  const now = input.now ?? new Date();
  return db.transaction(async (tx) => {
    const [session] = await tx.select().from(stateDeltaV2Session).where(and(
      eq(stateDeltaV2Session.id, input.sessionId),
      eq(stateDeltaV2Session.userId, input.userId),
    )).for("update");
    if (!session) throw new StateDeltaV2Error("FORBIDDEN", "会话不存在或不属于当前用户");
    if (session.expiresAt <= now) throw new StateDeltaV2Error("SESSION_EXPIRED", "暂存会话已过期");
    if (session.generation !== input.expectedGeneration) throw new StateDeltaV2Error("GENERATION_CONFLICT", "会话代次已经变化");
    const generation = session.generation + 1;
    await tx.delete(stateDeltaV2Chunk).where(and(
      eq(stateDeltaV2Chunk.sessionId, session.id),
      eq(stateDeltaV2Chunk.generation, session.generation),
    ));
    await tx.delete(stateDeltaV2File).where(and(
      eq(stateDeltaV2File.sessionId, session.id),
      eq(stateDeltaV2File.generation, session.generation),
    ));
    await tx.update(stateDeltaV2Session).set({ generation, status: "prepared", logicalBytes: 0, updatedAt: now })
      .where(eq(stateDeltaV2Session.id, session.id));
    return generation;
  });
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
  const [tombstone] = await db.select({ id: stateDeltaV2Tombstone.id })
    .from(stateDeltaV2Tombstone)
    .where(and(
      eq(stateDeltaV2Tombstone.id, input.sessionId),
      eq(stateDeltaV2Tombstone.userId, input.userId),
    ));
  if (tombstone) throw new StateDeltaV2Error("SESSION_EXPIRED", "会话已到期并转入墓碑");
  throw new StateDeltaV2Error("FORBIDDEN", "会话不存在或不属于当前用户");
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
