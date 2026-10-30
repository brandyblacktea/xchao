import { apiUser, fail, ok } from "@/lib/api";
import { failFromError } from "@/lib/api-error";
import { getSave } from "@/engine-client/saves";
import { createExportSession, ExportSessionError } from "@/lib/portrait/export-session";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/** POST /api/saves/:id/export/sessions：建分片导出会话。 */
export async function POST(request: Request, { params }: { params: Promise<{ id: string }> }) {
  const auth = await apiUser();
  if ("response" in auth) return auth.response;

  const { id } = await params;
  const row = await getSave(auth.user.id, id);
  if (!row) return fail(1, "存档不存在", 404);

  let chunkSize: number | undefined;
  try {
    const body = (await request.json().catch(() => ({}))) as { chunkSize?: unknown };
    if (typeof body.chunkSize === "number") chunkSize = body.chunkSize;
  } catch {
    chunkSize = undefined;
  }

  try {
    const manifest = await createExportSession(id, auth.user.id, chunkSize);
    return ok(manifest);
  } catch (err) {
    if (err instanceof ExportSessionError) return fail(err.code, err.message, err.httpStatus);
    return failFromError(err, { code: 1, area: "POST /api/saves/:id/export/sessions" });
  }
}
