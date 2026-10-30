/**
 * 大归档的分片导出会话（审阅 R17-3）。
 *
 * 默认导出把 `archive-v1` 整包塞进一个 `Buffer` 返回；三张合法立绘就有约
 * 6.5 MB，超过平台单次响应上限。这里把整包**在一个 REPEATABLE READ 事务里**
 * 物化到 `export_session`，之后按 index 逐片返回：
 *
 * - 多片下载看到同一快照，不会拼出“半旧半新”的包；
 * - 每片有 offset/length/sha256，客户端可逐片校验、断点续传；
 * - 整包有 totalBytes/archiveSha256/worldSha256，组装后再校验一次；
 * - 片只读，不改变会话状态；取消/过期后返回 410。
 *
 * 这不是对象存储，也不改变归档内容格式：`archive-v1` 的 worldBytes/files/
 * portraits 原样保存，导出→导入仍逐字节可比。
 */

import { and, eq, lt, sql } from "drizzle-orm";

import { getDb, type Db } from "@/db";
import { exportSession } from "@/db/schema";
import { sha256, type Tx } from "@/engine-client/dir";
import { exportArchive, type Archive } from "@/lib/portrait/archive";

/** 默认片大小：1.5 MiB，二进制响应无 base64 膨胀，给代理/头部留足余量。 */
export const EXPORT_CHUNK_BYTES = 1.5 * 1024 * 1024;
export const MIN_EXPORT_CHUNK_BYTES = 64 * 1024;
export const MAX_EXPORT_CHUNK_BYTES = 2 * 1024 * 1024;
export const EXPORT_SESSION_TTL_MS = 60 * 60 * 1000;
export const MAX_EXPORT_ARCHIVE_BYTES = 64 * 1024 * 1024;

export class ExportSessionError extends Error {
  readonly code: number;
  readonly httpStatus: number;
  constructor(message: string, code = 2, httpStatus = 400) {
    super(message);
    this.name = "ExportSessionError";
    this.code = code;
    this.httpStatus = httpStatus;
  }
}

export interface ExportChunk {
  index: number;
  offset: number;
  length: number;
  sha256: string;
}

export interface ExportManifest {
  format: "archive-export-v1";
  archiveFormat: "archive-v1";
  sessionId: string;
  saveId: string;
  archiveSha256: string;
  worldSha256: string;
  totalBytes: number;
  chunkSize: number;
  chunkCount: number;
  chunks: ExportChunk[];
  expiresAt: string;
  chunkUrlTemplate: string;
  manifestUrl: string;
  warnings?: string[];
}

function chunkArchive(bytes: Buffer, chunkSize: number): ExportChunk[] {
  const out: ExportChunk[] = [];
  for (let offset = 0, index = 0; offset < bytes.length; offset += chunkSize, index += 1) {
    const part = bytes.subarray(offset, Math.min(offset + chunkSize, bytes.length));
    out.push({ index, offset, length: part.length, sha256: sha256(part) });
  }
  return out;
}

function clampChunkSize(input: number | undefined): number {
  const n = Number.isFinite(input) ? input! : EXPORT_CHUNK_BYTES;
  return Math.max(MIN_EXPORT_CHUNK_BYTES, Math.min(MAX_EXPORT_CHUNK_BYTES, Math.floor(n)));
}

/** 建导出会话：读同一快照、物化整包、返回 manifest。 */
export async function createExportSession(
  saveId: string,
  userId: string,
  requestedChunkSize?: number,
  db: Db = getDb(),
): Promise<ExportManifest> {
  const chunkSize = clampChunkSize(requestedChunkSize);

  // 惰性清理该用户过期的未完成会话（失败不影响本次导出）。
  try {
    await db
      .delete(exportSession)
      .where(and(
        eq(exportSession.userId, userId),
        lt(exportSession.expiresAt, new Date()),
        eq(exportSession.status, "ready"),
      ));
  } catch {
    // 清理是维护动作，不阻塞导出。
  }

  return db.transaction(async (tx) => {
    const archive = await exportArchive(saveId, userId, tx);
    const worldBytes = Buffer.from(archive.worldBytes, "base64");
    const payload = Buffer.from(JSON.stringify(archive), "utf8");
    if (payload.length > MAX_EXPORT_ARCHIVE_BYTES) {
      throw new ExportSessionError(
        `归档 ${(payload.length / 1024 / 1024).toFixed(1)} MB 超过服务端单档预算 `
        + `${MAX_EXPORT_ARCHIVE_BYTES / 1024 / 1024} MB；请先减少图片或联系维护者`,
        2,
        413,
      );
    }
    const chunks = chunkArchive(payload, chunkSize);
    const archiveSha256 = sha256(payload);
    const worldSha256 = sha256(worldBytes);
    const expiresAt = new Date(Date.now() + EXPORT_SESSION_TTL_MS);

    const [row] = await tx
      .insert(exportSession)
      .values({
        userId,
        saveId,
        status: "ready",
        archiveFormat: "archive-v1",
        payload,
        totalBytes: payload.length,
        chunkSize,
        chunkCount: chunks.length,
        archiveSha256,
        worldSha256,
        chunkHashes: chunks.map((c) => c.sha256),
        expiresAt,
      })
      .returning();
    if (!row) throw new ExportSessionError("建立导出会话失败", 1);

    return manifestOf({
      id: row.id,
      saveId: row.saveId,
      archiveSha256: row.archiveSha256,
      worldSha256: row.worldSha256,
      totalBytes: row.totalBytes,
      chunkSize: row.chunkSize,
      chunkCount: row.chunkCount,
      chunkHashes: row.chunkHashes as string[],
      expiresAt: row.expiresAt,
      warnings: archive.warnings,
    });
  }, { isolationLevel: "repeatable read" });
}

interface ManifestRow {
  id: string;
  saveId: string;
  archiveSha256: string;
  worldSha256: string;
  totalBytes: number;
  chunkSize: number;
  chunkCount: number;
  chunkHashes: string[];
  expiresAt: Date;
  warnings?: string[];
}

function manifestOf(row: ManifestRow): ExportManifest {
  const chunks: ExportChunk[] = [];
  let offset = 0;
  for (let index = 0; index < row.chunkCount; index += 1) {
    const length = Math.min(row.chunkSize, row.totalBytes - offset);
    chunks.push({ index, offset, length, sha256: row.chunkHashes[index] ?? "" });
    offset += length;
  }
  return {
    format: "archive-export-v1",
    archiveFormat: "archive-v1",
    sessionId: row.id,
    saveId: row.saveId,
    archiveSha256: row.archiveSha256,
    worldSha256: row.worldSha256,
    totalBytes: row.totalBytes,
    chunkSize: row.chunkSize,
    chunkCount: row.chunkCount,
    chunks,
    expiresAt: row.expiresAt.toISOString(),
    chunkUrlTemplate: `/api/saves/${row.saveId}/export/sessions/${row.id}/chunks/{index}`,
    manifestUrl: `/api/saves/${row.saveId}/export/sessions/${row.id}`,
    ...(row.warnings?.length ? { warnings: row.warnings } : {}),
  };
}

async function getRow(saveId: string, userId: string, sessionId: string, db: Db) {
  const [row] = await db
    .select()
    .from(exportSession)
    .where(and(
      eq(exportSession.id, sessionId),
      eq(exportSession.saveId, saveId),
      eq(exportSession.userId, userId),
    ))
    .limit(1);
  return row ?? null;
}

function assertUsable(row: NonNullable<Awaited<ReturnType<typeof getRow>>>): void {
  if (row.status === "cancelled") throw new ExportSessionError("导出会话已取消", 410, 410);
  if (row.status === "expired" || row.expiresAt.getTime() <= Date.now()) {
    throw new ExportSessionError("导出会话已过期，请重新导出", 410, 410);
  }
}

/** 取 manifest（客户端刷新后恢复下载）。 */
export async function getExportManifest(
  saveId: string,
  userId: string,
  sessionId: string,
  db: Db = getDb(),
): Promise<ExportManifest> {
  const row = await getRow(saveId, userId, sessionId, db);
  if (!row) throw new ExportSessionError("导出会话不存在", 404, 404);
  assertUsable(row);
  return manifestOf({ ...row, chunkHashes: row.chunkHashes as string[] });
}

/** 取一片原始字节。 */
export async function readExportChunk(
  saveId: string,
  userId: string,
  sessionId: string,
  index: number,
  db: Db = getDb(),
): Promise<{ bytes: Buffer; sha256: string; archiveSha256: string; index: number }> {
  const row = await getRow(saveId, userId, sessionId, db);
  if (!row) throw new ExportSessionError("导出会话不存在", 404, 404);
  assertUsable(row);
  if (!Number.isInteger(index) || index < 0 || index >= row.chunkCount) {
    throw new ExportSessionError("分片不存在", 404, 404);
  }
  const offset = index * row.chunkSize;
  const length = Math.min(row.chunkSize, row.totalBytes - offset);
  if (length <= 0) throw new ExportSessionError("分片不存在", 404, 404);
  const payload = Buffer.from(row.payload);
  const bytes = payload.subarray(offset, offset + length);
  const hashes = (row.chunkHashes as string[] | null) ?? [];
  return {
    bytes,
    sha256: hashes[index] ?? sha256(bytes),
    archiveSha256: row.archiveSha256,
    index,
  };
}

/** 取消导出会话；幂等。 */
export async function cancelExportSession(
  saveId: string,
  userId: string,
  sessionId: string,
  db: Db = getDb(),
): Promise<{ cancelled: boolean }> {
  const row = await getRow(saveId, userId, sessionId, db);
  if (!row) throw new ExportSessionError("导出会话不存在", 404, 404);
  if (row.status === "cancelled") return { cancelled: true };
  await db
    .update(exportSession)
    .set({ status: "cancelled", payload: Buffer.alloc(0), cancelledAt: sql`now()` })
    .where(eq(exportSession.id, sessionId));
  return { cancelled: true };
}

/** 测试/维护：某会话的完整字节（用于断言 world sha256 与往返一致）。 */
export async function readExportPayload(
  saveId: string,
  userId: string,
  sessionId: string,
  db: Db = getDb(),
): Promise<Buffer> {
  const row = await getRow(saveId, userId, sessionId, db);
  if (!row) throw new ExportSessionError("导出会话不存在", 404, 404);
  assertUsable(row);
  return Buffer.from(row.payload);
}

void (undefined as unknown as Tx);
void (undefined as unknown as Archive);
