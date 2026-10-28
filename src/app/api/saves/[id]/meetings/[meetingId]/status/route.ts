import { getSave } from "@/engine-client/saves";
import { withIdempotency } from "@/engine-client/run";
import { apiUser, fail, idempotencyKey, payloadFingerprint } from "@/lib/api";
import { meetingFail, meetingResult } from "@/lib/meeting/http";
import { updateMeetingStatus } from "@/lib/meeting/service";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * POST /api/saves/:id/meetings/:meetingId/status
 *
 * body `{ status: "active"|"paused"|"ended"|"canceled", expectedVersion? }`
 * 暂停/恢复/结束/取消。结束后晚到的模型响应由服务层丢弃。
 */
export async function POST(
  request: Request,
  { params }: { params: Promise<{ id: string; meetingId: string }> },
): Promise<Response> {
  const auth = await apiUser();
  if ("response" in auth) return auth.response;
  const key = idempotencyKey(request);
  if (!key) return fail(2, "写接口必须带 Idempotency-Key", 400);
  const { id, meetingId } = await params;
  if (!(await getSave(auth.user.id, id))) return fail(1, "存档不存在", 404);

  let body: { status?: unknown; expectedVersion?: unknown };
  try {
    body = (await request.json()) as typeof body;
  } catch {
    return fail(2, "请求体不是合法 JSON", 400);
  }
  try {
    const { replayed, value } = await withIdempotency(
      `meeting-status:${meetingId}:${key}`,
      auth.user.id,
      () => updateMeetingStatus({
        meetingId,
        userId: auth.user.id,
        saveId: id,
        status: body.status,
        expectedVersion: body.expectedVersion,
      }),
      undefined,
      payloadFingerprint({ meetingId, status: body.status, expectedVersion: body.expectedVersion ?? null }),
    );
    return meetingResult({ ...value, replayed });
  } catch (error) {
    return meetingFail(error);
  }
}
