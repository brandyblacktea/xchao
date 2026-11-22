/**
 * 归档分片导入协议（审阅 R17-1 / R17-4）。
 *
 * ## 为什么必须分片
 *
 * 归档是「world 原始字节 + 全部立绘字节」的单个 JSON。两张合法立绘
 * （各约 1.6 MB，都低于单张上限）就有 4.3 MB，超过导入入口 4 MB —— 而平台
 * （Vercel Functions）的请求体上限 4.5 MB 是硬的。加图只会更大，所以必须改
 * 传输方式，而不是改数字。
 *
 * ## 协议
 *
 * 1. `begin` 建批次，记录 totalChunks / totalBytes / archiveSha256 / 每片 hash；
 * 2. `chunk` 按 index 上传，服务端逐片校验 hash、追加 payload；
 * 3. `commit` 在**一个事务**里锁批次、校验整包、正式建档、写完成回执；
 * 4. `cancel` 放弃；`status` 查询进度。
 *
 * ## 一次性边界（R17-4）
 *
 * `commit` 的事务同时持有批次行锁和正式建档。两个并发 commit 只有一个能进入
 * 建档分支；另一个等锁后看到 `status='committed'`，直接返回同一 `result`。
 * 成功后**不删除批次行**：payload 清空，但 `result` 与 `committed_save_id`
 * 保留，所以响应丢失后的重试不会建出第二档。清理失败也只影响存储，不影响回执。
 */

import { and, eq, lt, sql } from "drizzle-orm";

import { getDb, type Db } from "@/db";
import { importBatch } from "@/db/schema";
import { sha256, type Tx } from "@/engine-client/dir";
import { importBytesInTx, type ImportBytesResult } from "@/lib/portrait/import";

/** 单片大小上限（字节）。取 2 MB：multipart 原始 bytes + 边界仍远低于 4.5 MB。 */
export const MAX_CHUNK_BYTES = 2 * 1024 * 1024;

/** 一次导入的总分片数上限。 */
export const MAX_CHUNKS = 128;

/** 服务端单归档预算；超过明确拒绝，不把函数内存打爆。 */
export const MAX_ARCHIVE_BYTES = 64 * 1024 * 1024;

/** 暂存行存活时长；超时未 commit 的批次在下次 begin 时清掉。 */
export const IMPORT_BATCH_TTL_MS = 60 * 60 * 1000;

export class ChunkError extends Error {
  readonly code: number;
  readonly httpStatus: number;
  constructor(message: string, code = 2, httpStatus?: number) {
    super(message);
    this.name = "ChunkError";
    this.code = code;
    this.httpStatus = httpStatus ?? (code === 404 ? 404 : code === 410 ? 410 : code === 409 ? 409 : 400);
  }
}

export interface BeginOptions {
  totalBytes?: number | null;
  archiveSha256?: string | null;
  chunkHashes?: string[] | null;
}

export interface BeginResult {
  importId: string;
  totalChunks: number;
  status: "open";
}

/** 开一个分片批次。 */
export async function beginImport(
  userId: string,
  totalChunks: number,
  name: string | null,
  options: BeginOptions = {},
  db: Db = getDb(),
): Promise<BeginResult> {
  if (!Number.isInteger(totalChunks) || totalChunks < 1 || totalChunks > MAX_CHUNKS) {
    throw new ChunkError(`分片数须为 1–${MAX_CHUNKS} 的整数`);
  }
  if (options.totalBytes != null) {
    if (!Number.isInteger(options.totalBytes) || options.totalBytes < 0 || options.totalBytes > MAX_ARCHIVE_BYTES) {
      throw new ChunkError(`归档总长须为 0–${MAX_ARCHIVE_BYTES} 的整数`);
    }
  }
  if (options.archiveSha256 != null && !/^[0-9a-f]{64}$/i.test(options.archiveSha256)) {
    throw new ChunkError("archiveSha256 须为 64 位十六进制");
  }
  if (options.chunkHashes != null) {
    if (options.chunkHashes.length !== totalChunks) throw new ChunkError("chunkHashes 数量须等于 totalChunks");
    for (const h of options.chunkHashes) {
      if (!/^[0-9a-f]{64}$/i.test(h)) throw new ChunkError("chunkHashes 里有非法 sha256");
    }
  }

  // 顺手清过期未完成批次（不额外开定时任务：这条请求本来就要写库）。
  await db
    .delete(importBatch)
    .where(and(
      eq(importBatch.userId, userId),
      lt(importBatch.updatedAt, new Date(Date.now() - IMPORT_BATCH_TTL_MS)),
      sql`${importBatch.status} <> 'committed'`,
    ));

  const [row] = await db
    .insert(importBatch)
    .values({
      userId,
      totalChunks,
      payload: Buffer.alloc(0),
      received: [],
      name,
      status: "open",
      totalBytes: options.totalBytes ?? null,
      archiveSha256: options.archiveSha256 ?? null,
      chunkHashes: options.chunkHashes ?? [],
    })
    .returning();
  if (!row) throw new ChunkError("建立分片批次失败", 1);
  return { importId: row.id, totalChunks, status: "open" };
}

interface BatchRow {
  id: string;
  userId: string;
  name: string | null;
  status: string;
  totalChunks: number;
  totalBytes: number | null;
  archiveSha256: string | null;
  payload: Buffer;
  received: number[];
  chunkHashes: string[];
  result: ImportBytesResult | null;
}

interface BatchMetaRow {
  id: string;
  userId: string;
  name: string | null;
  status: string;
  totalChunks: number;
  totalBytes: number | null;
  archiveSha256: string | null;
  payloadLength: number;
  received: number[];
  chunkHashes: string[];
  result: ImportBytesResult | null;
}

/** 仅锁批次元数据与 payload 字节长度（不拖回最高 64 MB 的累计 payload）。 */
async function lockBatchMeta(tx: Tx, userId: string, importId: string): Promise<BatchMetaRow> {
  const [row] = await tx
    .select({
      id: importBatch.id,
      userId: importBatch.userId,
      name: importBatch.name,
      status: importBatch.status,
      totalChunks: importBatch.totalChunks,
      totalBytes: importBatch.totalBytes,
      archiveSha256: importBatch.archiveSha256,
      payloadLength: sql<number>`octet_length(${importBatch.payload})::int`,
      received: importBatch.received,
      chunkHashes: importBatch.chunkHashes,
      result: importBatch.result,
    })
    .from(importBatch)
    .where(and(eq(importBatch.id, importId), eq(importBatch.userId, userId)))
    .for("update")
    .limit(1);
  if (!row) throw new ChunkError("分片批次不存在（可能已过期）", 404);
  return {
    id: row.id,
    userId: row.userId,
    name: row.name,
    status: row.status,
    totalChunks: row.totalChunks,
    totalBytes: row.totalBytes,
    archiveSha256: row.archiveSha256,
    payloadLength: Number(row.payloadLength ?? 0),
    received: (row.received as number[] | null) ?? [],
    chunkHashes: (row.chunkHashes as string[] | null) ?? [],
    result: (row.result as ImportBytesResult | null) ?? null,
  };
}

/** 仅 commit 建档时调用：锁批次并读取完整 payload。 */
async function lockBatchWithPayload(tx: Tx, userId: string, importId: string): Promise<BatchRow> {
  const [row] = await tx
    .select()
    .from(importBatch)
    .where(and(eq(importBatch.id, importId), eq(importBatch.userId, userId)))
    .for("update")
    .limit(1);
  if (!row) throw new ChunkError("分片批次不存在（可能已过期）", 404);
  return {
    id: row.id,
    userId: row.userId,
    name: row.name,
    status: row.status,
    totalChunks: row.totalChunks,
    totalBytes: row.totalBytes,
    archiveSha256: row.archiveSha256,
    payload: Buffer.from(row.payload),
    received: (row.received as number[] | null) ?? [],
    chunkHashes: (row.chunkHashes as string[] | null) ?? [],
    result: (row.result as ImportBytesResult | null) ?? null,
  };
}

/**
 * 收一片。
 *
 * **严格按序**：`index` 必须等于已收到的片数。乱序会让 payload 拼错，而拼错的
 * 归档仍然「能解析」——那种错误比直接拒绝难查得多。
 *
 * **同片重试幂等**：已收到同一 index 且 sha256 相同 → 返回成功，不重复追加。
 * 这样「服务端已写入、客户端没收到响应」的重传不会失败。
 */
export async function appendChunk(
  userId: string,
  importId: string,
  index: number,
  bytes: Buffer,
  declaredSha256?: string | null,
  db: Db = getDb(),
): Promise<{ received: number; totalChunks: number; replayed: boolean }> {
  if (bytes.length === 0) throw new ChunkError("分片是空的");
  if (bytes.length > MAX_CHUNK_BYTES) {
    throw new ChunkError(`单片太大（${(bytes.length / 1024 / 1024).toFixed(1)} MB，上限 ${MAX_CHUNK_BYTES / 1024 / 1024} MB）`);
  }
  const actual = sha256(bytes);
  if (declaredSha256 && declaredSha256.toLowerCase() !== actual) {
    throw new ChunkError("分片 sha256 与服务端计算不符，拒绝写入");
  }

  return db.transaction(async (tx) => {
    const row = await lockBatchMeta(tx, userId, importId);
    if (row.status === "committed") throw new ChunkError("批次已提交，不能再收片", 409);
    if (row.status === "cancelled" || row.status === "expired") {
      throw new ChunkError("批次已取消或过期", 410);
    }
    if (row.status !== "open" && row.status !== "ready") {
      throw new ChunkError(`批次状态 ${row.status} 不能收片`, 409);
    }

    const received = [...row.received];
    if (received.includes(index)) {
      const oldHash = row.chunkHashes[index];
      if (oldHash && oldHash === actual) {
        return { received: received.length, totalChunks: row.totalChunks, replayed: true };
      }
      throw new ChunkError(`第 ${index} 片已经收过了，但 hash 不同；重复上传不当作新片`, 409);
    }
    if (index !== received.length) {
      throw new ChunkError(`分片须按序上传：期望第 ${received.length} 片，收到第 ${index} 片`);
    }
    if (received.length >= row.totalChunks) {
      throw new ChunkError(`这个批次已收满 ${row.totalChunks} 片，请直接 commit`);
    }
    if (row.payloadLength + bytes.length > MAX_ARCHIVE_BYTES) {
      throw new ChunkError(`归档超过服务端预算 ${MAX_ARCHIVE_BYTES} 字节，拒绝继续追加`, 413, 413);
    }

    const chunkHashes = [...row.chunkHashes];
    chunkHashes[index] = actual;
    const nextReceived = [...received, index];
    await tx
      .update(importBatch)
      .set({
        payload: sql`${importBatch.payload} || ${bytes}`,
        received: nextReceived,
        chunkHashes,
        status: nextReceived.length === row.totalChunks ? "ready" : "open",
        updatedAt: sql`now()`,
      })
      .where(and(eq(importBatch.id, importId), eq(importBatch.userId, userId)));

    return {
      received: nextReceived.length,
      totalChunks: row.totalChunks,
      replayed: false,
    };
  });
}

export interface ImportStatus {
  status: "open" | "ready" | "committed" | "cancelled" | "expired";
  received: number[];
  totalChunks: number;
  committed?: ImportBytesResult;
}

/** 查询批次状态（客户端重连先查这个，再决定续传/重试 commit；不拉回 payload）。 */
export async function getImportStatus(
  userId: string,
  importId: string,
  db: Db = getDb(),
): Promise<ImportStatus> {
  const [row] = await db
    .select({
      status: importBatch.status,
      received: importBatch.received,
      totalChunks: importBatch.totalChunks,
      result: importBatch.result,
    })
    .from(importBatch)
    .where(and(eq(importBatch.id, importId), eq(importBatch.userId, userId)))
    .limit(1);
  if (!row) throw new ChunkError("分片批次不存在（可能已过期）", 404);
  const status = row.status as ImportStatus["status"];
  return {
    status,
    received: (row.received as number[] | null) ?? [],
    totalChunks: row.totalChunks,
    ...(status === "committed" && row.result ? { committed: row.result as ImportBytesResult } : {}),
  };
}

/**
 * 提交：**单事务一次性边界**。
 *
 * 锁批次 → 校验 → 建档/写媒体/写立绘 → 写 committed 回执；全部在同一个 tx。
 * 成功后 payload 清空、行保留，所以重试返回同一结果。
 */
export async function commitImport(
  userId: string,
  importId: string,
  rulesVersion: string,
  db: Db = getDb(),
): Promise<ImportBytesResult & { replayed: boolean }> {
  return db.transaction(async (tx) => {
    const row = await lockBatchWithPayload(tx, userId, importId);

    if (row.status === "committed") {
      if (!row.result) throw new ChunkError("批次已提交但缺少持久回执，拒绝重复建档", 1);
      return { ...row.result, replayed: true };
    }
    if (row.status === "cancelled") throw new ChunkError("批次已取消", 410);
    if (row.status === "expired") throw new ChunkError("批次已过期", 410);

    const received = row.received;
    if (received.length !== row.totalChunks || received.some((v, i) => v !== i)) {
      throw new ChunkError(
        `分片不齐（已收 ${received.length}/${row.totalChunks} 片），请继续上传缺片后再 commit`,
      );
    }
    const bytes = row.payload;
    if (bytes.length > MAX_ARCHIVE_BYTES) {
      throw new ChunkError(`归档超过服务端预算 ${MAX_ARCHIVE_BYTES} 字节`, 413, 413);
    }
    if (row.totalBytes != null && bytes.length !== row.totalBytes) {
      throw new ChunkError(`整包长度不符：声明 ${row.totalBytes}，实际 ${bytes.length}`);
    }
    if (row.archiveSha256 && sha256(bytes) !== row.archiveSha256) {
      throw new ChunkError("整包 sha256 与清单不符，拒绝建档");
    }

    const imported = await importBytesInTx(tx, {
      userId,
      name: row.name ?? "导入档",
      bytes,
      rulesVersion,
    });

    await tx
      .update(importBatch)
      .set({
        status: "committed",
        result: imported,
        committedSaveId: imported.id,
        archiveSha256: row.archiveSha256 ?? sha256(bytes),
        payload: Buffer.alloc(0),
        committedAt: new Date(),
        lastError: null,
        updatedAt: sql`now()`,
      })
      .where(and(eq(importBatch.id, importId), eq(importBatch.userId, userId)));

    return { ...imported, replayed: false };
  });
}

/** 取消未提交批次；已提交的批次不取消，返回原回执。 */
export async function cancelImport(
  userId: string,
  importId: string,
  db: Db = getDb(),
): Promise<{ status: "cancelled" | "committed"; result?: ImportBytesResult }> {
  return db.transaction(async (tx) => {
    const row = await lockBatchMeta(tx, userId, importId);
    if (row.status === "committed") {
      return { status: "committed" as const, ...(row.result ? { result: row.result } : {}) };
    }
    await tx
      .update(importBatch)
      .set({ status: "cancelled", payload: Buffer.alloc(0), updatedAt: sql`now()` })
      .where(and(eq(importBatch.id, importId), eq(importBatch.userId, userId)));
    return { status: "cancelled" as const };
  });
}

/** 清理一个未提交批次（不影响 committed 回执）。 */
export async function dropImport(userId: string, importId: string, db: Db = getDb()): Promise<void> {
  await db
    .delete(importBatch)
    .where(and(
      eq(importBatch.id, importId),
      eq(importBatch.userId, userId),
      sql`${importBatch.status} <> 'committed'`,
    ));
}

/** 客户端用：把一份归档切成若干片（与服务端的片上限定一致）。 */
export function splitArchive(bytes: Buffer, chunkSize = MAX_CHUNK_BYTES): Buffer[] {
  if (bytes.length === 0) throw new ChunkError("归档是空的");
  const size = Math.max(1, Math.min(chunkSize, MAX_CHUNK_BYTES));
  const out: Buffer[] = [];
  for (let i = 0; i < bytes.length; i += size) out.push(bytes.subarray(i, Math.min(i + size, bytes.length)));
  if (out.length > MAX_CHUNKS) {
    throw new ChunkError(`这个归档需要 ${out.length} 片，超过上限 ${MAX_CHUNKS}；请减少单张图体积`);
  }
  return out;
}
