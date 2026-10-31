import { apiUser, fail, ok } from "@/lib/api";
import { failFromError } from "@/lib/api-error";
import { getSave } from "@/engine-client/saves";
import {
  ExportSessionError,
  cancelExportSession,
  getExportManifest,
} from "@/lib/portrait/export-session";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/** GET：取 manifest（刷新/续传）。 */
export async function GET(
  _request: Request,
  { params }: { params: Promise<{ id: string; sessionId: string }> },
) {
  const auth = await apiUser();
  if ("response" in auth) return auth.response;
  const { id, sessionId } = await params;
  const row = await getSave(auth.user.id, id);
  if (!row) return fail(1, "存档不存在", 404);
  try {
    return ok(await getExportManifest(id, auth.user.id, sessionId));
  } catch (err) {
    if (err instanceof ExportSessionError) return fail(err.code, err.message, err.httpStatus);
    return failFromError(err, { code: 1, area: "GET /api/saves/:id/export/sessions/:sessionId" });
  }
}

/** DELETE：取消会话并清空 payload；幂等。 */
export async function DELETE(
  _request: Request,
  { params }: { params: Promise<{ id: string; sessionId: string }> },
) {
  const auth = await apiUser();
  if ("response" in auth) return auth.response;
  const { id, sessionId } = await params;
  const row = await getSave(auth.user.id, id);
  if (!row) return fail(1, "存档不存在", 404);
  try {
    return ok(await cancelExportSession(id, auth.user.id, sessionId));
  } catch (err) {
    if (err instanceof ExportSessionError) return fail(err.code, err.message, err.httpStatus);
    return failFromError(err, { code: 1, area: "DELETE /api/saves/:id/export/sessions/:sessionId" });
  }
}
