import { apiUser, fail } from "@/lib/api";
import { failFromError } from "@/lib/api-error";
import { getSave } from "@/engine-client/saves";
import { ExportSessionError, readExportChunk } from "@/lib/portrait/export-session";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/** GET：返回第 index 片原始字节；不重新序列化。 */
export async function GET(
  _request: Request,
  { params }: { params: Promise<{ id: string; sessionId: string; index: string }> },
) {
  const auth = await apiUser();
  if ("response" in auth) return auth.response;
  const { id, sessionId, index } = await params;
  const row = await getSave(auth.user.id, id);
  if (!row) return fail(1, "存档不存在", 404);

  const parsed = Number(index);
  if (!Number.isInteger(parsed)) return fail(2, "分片 index 须为整数", 400);

  try {
    const chunk = await readExportChunk(id, auth.user.id, sessionId, parsed);
    return new Response(new Uint8Array(chunk.bytes), {
      headers: {
        "content-type": "application/octet-stream",
        "content-length": String(chunk.bytes.length),
        "x-chunk-index": String(chunk.index),
        "x-chunk-sha256": chunk.sha256,
        "x-archive-sha256": chunk.archiveSha256,
        "cache-control": "no-store",
      },
    });
  } catch (err) {
    if (err instanceof ExportSessionError) return fail(err.code, err.message, err.httpStatus);
    return failFromError(err, { code: 1, area: "GET /api/saves/:id/export/sessions/:sessionId/chunks/:index" });
  }
}
