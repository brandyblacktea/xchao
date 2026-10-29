import { apiUser, fail, ok } from "@/lib/api";
import { importWorld, rulesVersion } from "@/engine-client/saves";
import { importArchive, isArchive } from "@/lib/portrait/archive";
import {
  ChunkError,
  MAX_CHUNK_BYTES,
  appendChunk,
  assembleImport,
  beginImport,
  dropImport,
} from "@/lib/portrait/chunks";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * POST /api/saves/import：导入存档。**四种形态**，按内容自动识别。
 *
 * | 形态 | 请求 | 用途 |
 * |---|---|---|
 * | 一份 `world.json` | multipart，只有 `file` | 旧格式，继续支持 |
 * | 一次性完整归档 | multipart，`file` 是 `archive-v1` | 归档小于入口上限时 |
 * | 分片（开批） | JSON `{ phase: "begin", totalChunks, name? }` | 归档超过入口上限时 |
 * | 分片（传片） | multipart + `phase=chunk` `importId` `index` `file` | 每片 ≤ 2 MB |
 * | 分片（收尾） | JSON `{ phase: "commit", importId }` | 拼回原始字节再导入 |
 *
 * ## 为什么必须有分片
 *
 * 归档是「world + 全部立绘」的单个 JSON。两张合法立绘（各约 1.6 MB，都低于
 * 单张上限）就有 4.3 MB，超过导入入口 4 MB —— 而平台（Vercel Functions）的
 * 请求体上限 4.5 MB 是硬的，**加图只会更大**。所以这里不是把上限调大，
 * 而是让大归档能分多次传。
 *
 * 分片拼回的是**原始归档字节**，所以 world 的 sha256、立绘字节、标签、
 * 人物关联与当前选择全部与一次性导入一致——分片只改传输方式。
 *
 * 旧格式（纯 `world.json`）与一次性归档的行为一个字节都没改。
 */

/** 一次性请求的体积上限。取 4 MB：平台 4.5 MB 减去 multipart 开销与表单字段。 */
const MAX_SINGLE_BYTES = 4 * 1024 * 1024;

function toInt(value: unknown): number | null {
  const n = typeof value === "number" ? value : Number(String(value ?? ""));
  return Number.isInteger(n) ? n : null;
}

export async function POST(request: Request) {
  const auth = await apiUser();
  if ("response" in auth) return auth.response;

  const url = new URL(request.url);
  const queryPhase = url.searchParams.get("phase");
  const contentType = request.headers.get("content-type") ?? "";

  try {
    // ── 分片：begin / commit 是 JSON；chunk 是 multipart ──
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
        const out = await beginImport(auth.user.id, totalChunks, name);
        return ok({ ...out, maxChunkBytes: MAX_CHUNK_BYTES });
      }

      if (phase === "commit") {
        const importId = String(body.importId ?? "");
        if (!importId) return fail(2, "commit 须给 importId", 400);
        const { bytes, name } = await assembleImport(auth.user.id, importId);
        const imported = await runImport(auth.user.id, name ?? "导入档", bytes);
        // 导入成功才清暂存：失败时保留已收分片，玩家可以重试 commit
        await dropImport(auth.user.id, importId);
        return ok({ ...imported, replayed: false });
      }

      return fail(2, `不认识的 phase：${phase || "(空)"}（只认 begin / commit）`, 400);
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
      if (!importId) return fail(2, "传片须给 importId", 400);
      if (index === null) return fail(2, "传片须给 index（整数，从 0 开始）", 400);
      if (!(file instanceof File)) return fail(2, "传片须给 file", 400);
      const bytes = Buffer.from(await file.arrayBuffer());
      const out = await appendChunk(auth.user.id, importId, index, bytes);
      return ok(out);
    }

    const file = form.get("file");
    if (!(file instanceof File)) return fail(2, "缺少 file 字段", 400);
    if (file.size > MAX_SINGLE_BYTES) {
      // 明确指路：不是「文件太大请压缩」，而是「分成多片传」
      return fail(
        2,
        `存档文件 ${(file.size / 1024 / 1024).toFixed(1)} MB 超过一次性导入上限 `
        + `${MAX_SINGLE_BYTES / 1024 / 1024} MB。请改用分片导入：`
        + "先 phase=begin 拿 importId，再按 index 逐片 phase=chunk，最后 phase=commit。",
        400,
      );
    }

    const name = String(form.get("name") ?? "") || file.name.replace(/\.(json)$/i, "") || "导入档";
    const bytes = Buffer.from(await file.arrayBuffer());
    const imported = await runImport(auth.user.id, name, bytes);
    return ok({ ...imported, roundtripOk: true, replayed: false });
  } catch (err) {
    if (err instanceof ChunkError) return fail(err.code, err.message, err.code === 404 ? 404 : 400);
    return fail(1, err instanceof Error ? err.message : String(err));
  }
}

/**
 * 真正的导入：归档走 `importArchive`（带媒体与元数据），纯 world.json 走旧路径。
 *
 * 两条路都**原样存 world 字节**，所以「往返 sha256 一致」不受影响。
 */
async function runImport(userId: string, name: string, bytes: Buffer) {
  const parsed = JSON.parse(bytes.toString("utf8")) as unknown;

  if (isArchive(parsed)) {
    const result = await importArchive(userId, name, bytes, rulesVersion);
    return {
      ...result,
      format: "archive",
      roundtripOk: true,
      warnings: result.unmapped.length
        ? [`${result.unmapped.length} 套形象找不到对应人物，未导入（见 unmapped）`]
        : [],
    };
  }

  // 旧格式：一个字节都不改地走原来的路径
  const result = await importWorld(userId, name, bytes);
  return { ...result, format: "world", warnings: [] };
}
