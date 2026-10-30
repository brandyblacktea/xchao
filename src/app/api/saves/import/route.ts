import { apiUser, fail, ok } from "@/lib/api";
import { failFromError } from "@/lib/api-error";
import { rulesVersion } from "@/engine-client/saves";
import {
  ChunkError,
  MAX_ARCHIVE_BYTES,
  MAX_CHUNK_BYTES,
  appendChunk,
  beginImport,
  cancelImport,
  commitImport,
  getImportStatus,
} from "@/lib/portrait/chunks";
import { importBytesOnce } from "@/lib/portrait/import";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * POST /api/saves/import：导入存档。
 *
 * | 形态 | 请求 | 用途 |
 * |---|---|---|
 * | 一份 `world.json` | multipart，只有 `file` | 旧格式，继续支持 |
 * | 一次性完整归档 | multipart，`file` 是 `archive-v1` | 归档 ≤ 3.5 MiB |
 * | 分片（开批） | JSON `{ phase:"begin", totalChunks, totalBytes, archiveSha256, chunkHashes, name? }` | 大归档 |
 * | 分片（传片） | multipart + `phase=chunk` `importId` `index` `sha256` `file` | 每片 ≤ 2 MiB |
 * | 分片（查询） | GET `?importId=…` | 断点续传 |
 * | 分片（收尾） | JSON `{ phase:"commit", importId }` | 单事务建档 |
 * | 分片（取消） | JSON `{ phase:"cancel", importId }` | 放弃，不建档 |
 *
 * 分片拼回的是**原始归档字节**，所以 world 的 sha256、立绘字节、标签、
 * 人物关联与当前选择全部与一次性导入一致——分片只改传输方式。
 *
 * commit 的“完成权 + 正式建档 + 持久回执”在同一个事务里（审阅 R17-4）。
 */

/** 一次性请求的体积上限。取 3.5 MiB：平台 4.5 MiB 减去 multipart 开销与表单字段。 */
const MAX_SINGLE_BYTES = 3.5 * 1024 * 1024;

function toInt(value: unknown): number | null {
  if (value == null || value === "") return null;
  const n = typeof value === "number" ? value : Number(String(value));
  return Number.isInteger(n) ? n : null;
}

function toHashes(value: unknown): string[] | null {
  if (value == null) return null;
  if (!Array.isArray(value)) return null;
  return value.map((v) => String(v));
}

export async function POST(request: Request) {
  const auth = await apiUser();
  if ("response" in auth) return auth.response;

  const url = new URL(request.url);
  const queryPhase = url.searchParams.get("phase");
  const contentType = request.headers.get("content-type") ?? "";

  try {
    // ── 分片：begin / commit / cancel 是 JSON；chunk 是 multipart ──
    if (!contentType.includes("multipart/form-data")) {
      let body: Record<string, unknown>;
      try {
        body = (await request.json()) as Record<string, unknown>;
      } catch {
        return fail(2, "请用 multipart/form-data 上传存档文件，或 JSON 传分片指令", 400);
      }
      const phase = String(body.phase ?? queryPhase ?? "");

      if (phase === "begin") {
        const totalChunks = toInt(body.totalChunks);
        if (totalChunks === null) return fail(2, "begin 须给 totalChunks（整数）", 400);
        const name = typeof body.name === "string" && body.name ? body.name : null;
        const out = await beginImport(auth.user.id, totalChunks, name, {
          totalBytes: toInt(body.totalBytes),
          archiveSha256: typeof body.archiveSha256 === "string" ? body.archiveSha256 : null,
          chunkHashes: toHashes(body.chunkHashes),
        });
        return ok({ ...out, maxChunkBytes: MAX_CHUNK_BYTES, maxArchiveBytes: MAX_ARCHIVE_BYTES });
      }

      if (phase === "commit") {
        const importId = String(body.importId ?? "");
        if (!importId) return fail(2, "commit 须给 importId", 400);
        const imported = await commitImport(auth.user.id, importId, await rulesVersion());
        return ok({
          ...imported,
          roundtripOk: true,
          warnings: imported.warnings ?? [],
        });
      }

      if (phase === "cancel") {
        const importId = String(body.importId ?? "");
        if (!importId) return fail(2, "cancel 须给 importId", 400);
        const out = await cancelImport(auth.user.id, importId);
        return ok(out);
      }

      return fail(2, `不认识的 phase：${phase || "(空)"}（只认 begin / commit / cancel）`, 400);
    }

    // ── multipart：传片 或 一次性文件 ──
    let form: FormData;
    try {
      form = await request.formData();
    } catch {
      return fail(2, "请用 multipart/form-data 上传存档文件", 400);
    }

    const bodyPhase = String(form.get("phase") ?? queryPhase ?? "");
    if (bodyPhase === "chunk") {
      const importId = String(form.get("importId") ?? "");
      const index = toInt(form.get("index"));
      const file = form.get("file");
      const declared = form.get("sha256");
      if (!importId) return fail(2, "传片须给 importId", 400);
      if (index === null) return fail(2, "传片须给 index（整数，从 0 开始）", 400);
      if (!(file instanceof File)) return fail(2, "传片须给 file", 400);
      const bytes = Buffer.from(await file.arrayBuffer());
      const out = await appendChunk(
        auth.user.id,
        importId,
        index,
        bytes,
        typeof declared === "string" && declared ? declared : null,
      );
      return ok(out);
    }

    const file = form.get("file");
    if (!(file instanceof File)) return fail(2, "缺少 file 字段", 400);
    if (file.size > MAX_SINGLE_BYTES) {
      return fail(
        2,
        `存档文件 ${(file.size / 1024 / 1024).toFixed(1)} MB 超过一次性导入上限 `
        + `${(MAX_SINGLE_BYTES / 1024 / 1024).toFixed(1)} MB。请改用分片导入：`
        + "先 phase=begin 拿 importId，再按 index 逐片 phase=chunk，最后 phase=commit。",
        413,
      );
    }

    const name = String(form.get("name") ?? "") || file.name.replace(/\.(json)$/i, "") || "导入档";
    const bytes = Buffer.from(await file.arrayBuffer());
    const imported = await importBytesOnce({
      userId: auth.user.id,
      name,
      bytes,
      rulesVersion: await rulesVersion(),
    });
    return ok({
      ...imported,
      roundtripOk: true,
      warnings: imported.warnings ?? [],
    });
  } catch (err) {
    if (err instanceof ChunkError) return fail(err.code, err.message, err.httpStatus);
    return failFromError(err, { code: 1, area: "POST /api/saves/import" });
  }
}

/** GET /api/saves/import?importId=…：查分片进度/已提交回执。 */
export async function GET(request: Request) {
  const auth = await apiUser();
  if ("response" in auth) return auth.response;

  const importId = new URL(request.url).searchParams.get("importId") ?? "";
  if (!importId) return fail(2, "须给 importId", 400);

  try {
    const status = await getImportStatus(auth.user.id, importId);
    return ok(status);
  } catch (err) {
    if (err instanceof ChunkError) return fail(err.code, err.message, err.httpStatus);
    return failFromError(err, { code: 1, area: "GET /api/saves/import" });
  }
}
