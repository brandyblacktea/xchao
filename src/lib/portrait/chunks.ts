/**
 * 归档导入的分片协议（审阅 R17-1）。
 *
 * ## 问题
 *
 * 归档是「world 原始字节 + 全部立绘字节」的**单个 JSON**。两张合法立绘
 * （各约 1.6 MB，都低于单张 3 MB 上限）导出的归档就有约 4.3 MB，超过导入入口
 * 4 MB 的上限 → HTTP 400。图库再大时，**导出响应**本身也会撞平台上限。
 *
 * 这不是「上限调大点」能解决的：平台（Vercel Functions）的请求/响应体上限是硬的
 * （4.5 MB）。加图只会更大，所以必须改传输方式，而不是改数字。
 *
 * ## 协议
 *
 * 分三步，每步都远小于平台上限：
 *
 * 1. `POST /api/saves/import` `{ phase: "begin", totalChunks, name }`
 *    → `{ importId }`（在 `import_batch` 建一行空壳）
 * 2. `POST /api/saves/import` `multipart`：`phase=chunk`、`importId`、`index`、`file`
 *    → `{ received: n, totalChunks }`（第 `index` 片追加到 payload）
 * 3. `POST /api/saves/import` `{ phase: "commit", importId }`
 *    → 与一次性导入相同的回执（`id`/`turn`/`portraits`/`unmapped`）
 *
 * ## 为什么分片能保证「完整恢复」
 *
 * 分片拼回的**就是原始归档字节**——不重打包、不重新序列化。所以：
 * - world 的 sha256 与导出时逐字节一致（既有契约没破）；
 * - 立绘字节、标签、人物关联、当前选择都走**同一条** `importArchive` 路径，
 *   与一次性导入的结果完全相同。
 *
 * 换句话说：分片只改「怎么传」，不改「传的是什么」。
 *
 * ## 顺序与完整性
 *
 * - 分片**必须按 index 顺序**到达。乱序会让 `payload` 拼错——那比拒绝更坏
 *   （拼错的字节仍然「能解析」，只是内容已经不是原文）。所以：
 *   - `index` 必须等于「已收到的片数」（严格顺序，缺一片就等，插不进乱序）；
 *   - 重复片被明确拒绝，不当成幂等。
 * - `commit` 时校验片数齐全，否则拒绝并保留已收分片（可以继续传）。
 * - 暂存有 TTL（`IMPORT_BATCH_TTL_MS`），过期行在下次 `begin` 时清掉，
 *   避免半截归档永久占库。
 */

import { and, eq, lt, sql } from "drizzle-orm";

import { getDb, type Db } from "@/db";
import { importBatch } from "@/db/schema";

/** 单片大小上限（字节）。取 2 MB：base64 后约 2.7 MB，加 multipart 开销仍远低于 4.5 MB。 */
export const MAX_CHUNK_BYTES = 2 * 1024 * 1024;

/** 一次导入的总分片数上限。防止有人用海量空片把库塞满。 */
export const MAX_CHUNKS = 128;

/**
 * 暂存行的存活时长。超时未 commit 的批次在下次 `begin` 时清掉。
 *
 * 为什么不更短：玩家可能分几次传（网络中断后继续）。一小时足够一个人把
 * 十几片传完，又不会让废弃的批次长期占着库。
 */
export const IMPORT_BATCH_TTL_MS = 60 * 60 * 1000;

export class ChunkError extends Error {
  readonly code: number;
  constructor(message: string, code = 2) {
    super(message);
    this.name = "ChunkError";
    this.code = code;
  }
}

export interface BeginResult {
  importId: string;
  totalChunks: number;
}

/** 开一个分片批次。 */
export async function beginImport(
  userId: string,
  totalChunks: number,
  name: string | null,
  db: Db = getDb(),
): Promise<BeginResult> {
  if (!Number.isInteger(totalChunks) || totalChunks < 1 || totalChunks > MAX_CHUNKS) {
    throw new ChunkError(`分片数须为 1–${MAX_CHUNKS} 的整数`);
  }
  // 顺手清过期批次（不额外开定时任务：这条请求本来就要写库）
  await db
    .delete(importBatch)
    .where(and(
      eq(importBatch.userId, userId),
      lt(importBatch.updatedAt, new Date(Date.now() - IMPORT_BATCH_TTL_MS)),
    ));

  const [row] = await db
    .insert(importBatch)
    .values({ userId, totalChunks, payload: Buffer.alloc(0), received: [], name })
    .returning();
  if (!row) throw new ChunkError("建立分片批次失败", 1);
  return { importId: row.id, totalChunks };
}

/**
 * 收一片。
 *
 * **严格按序**：`index` 必须等于已收到的片数。乱序会让 payload 拼错，
 * 而拼错的归档仍然「能解析」——那种错误比直接拒绝难查得多。
 */
export async function appendChunk(
  userId: string,
  importId: string,
  index: number,
  bytes: Buffer,
  db: Db = getDb(),
): Promise<{ received: number; totalChunks: number }> {
  if (bytes.length === 0) throw new ChunkError("分片是空的");
  if (bytes.length > MAX_CHUNK_BYTES) {
    throw new ChunkError(`单片太大（${(bytes.length / 1024 / 1024).toFixed(1)} MB，上限 ${MAX_CHUNK_BYTES / 1024 / 1024} MB）`);
  }

  return db.transaction(async (tx) => {
    // 行锁：并发传同一 index 时，第二个会等第一个提交后再判，从而看到 updated received
    const [row] = await tx
      .select()
      .from(importBatch)
      .where(and(eq(importBatch.id, importId), eq(importBatch.userId, userId)))
      .for("update")
      .limit(1);
    if (!row) throw new ChunkError("分片批次不存在（可能已过期）", 404);

    const received = (row.received as number[] | null) ?? [];
    if (received.includes(index)) {
      throw new ChunkError(`第 ${index} 片已经收过了；重复上传不当作幂等（可能传错批）`);
    }
    if (index !== received.length) {
      throw new ChunkError(`分片须按序上传：期望第 ${received.length} 片，收到第 ${index} 片`);
    }
    if (received.length >= row.totalChunks) {
      throw new ChunkError(`这个批次已收满 ${row.totalChunks} 片，请直接 commit`);
    }

    await tx
      .update(importBatch)
      .set({
        // 追加：分片边界由 index 决定，所以「按到达顺序拼接」就是正确顺序
        payload: sql`${importBatch.payload} || ${bytes}`,
        received: [...received, index],
        updatedAt: sql`now()`,
      })
      .where(eq(importBatch.id, importId));

    return { received: received.length + 1, totalChunks: row.totalChunks };
  });
}

/** 取回已经拼好的完整字节；`commit` 前校验片数齐全。 */
export async function assembleImport(
  userId: string,
  importId: string,
  db: Db = getDb(),
): Promise<{ bytes: Buffer; name: string | null }> {
  const [row] = await db
    .select()
    .from(importBatch)
    .where(and(eq(importBatch.id, importId), eq(importBatch.userId, userId)))
    .for("update")
    .limit(1);
  if (!row) throw new ChunkError("分片批次不存在（可能已过期）", 404);

  const received = (row.received as number[] | null) ?? [];
  if (received.length !== row.totalChunks) {
    throw new ChunkError(
      `分片不齐（已收 ${received.length}/${row.totalChunks} 片），请继续上传缺片后再 commit`,
    );
  }
  return { bytes: Buffer.from(row.payload), name: row.name };
}

/** 导入成功后清掉暂存行。 */
export async function dropImport(userId: string, importId: string, db: Db = getDb()): Promise<void> {
  await db
    .delete(importBatch)
    .where(and(eq(importBatch.id, importId), eq(importBatch.userId, userId)));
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
