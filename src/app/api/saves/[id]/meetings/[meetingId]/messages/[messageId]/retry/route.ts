import { getSave } from "@/engine-client/saves";
import { withIdempotency } from "@/engine-client/run";
import { apiUser, fail, idempotencyKey, payloadFingerprint } from "@/lib/api";
import { meetingFail, meetingResult } from "@/lib/meeting/http";
import { retryMeetingSpeech } from "@/lib/meeting/service";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 60;

/**
 * POST /api/saves/:id/meetings/:meetingId/messages/:messageId/retry
 *
 * 只重试这一条失败发言，不重跑同轮已成功的人，也不新建轮次。
 */
export async function POST(
  request: Request,
  { params }: { params: Promise<{ id: string; meetingId: string; messageId: string }> },
): Promise<Response> {
  const auth = await apiUser();
  if ("response" in auth) return auth.response;
  const key = idempotencyKey(request);
  if (!key) return fail(2, "写接口必须带 Idempotency-Key", 400);
  const { id, meetingId, messageId } = await params;
  if (!(await getSave(auth.user.id, id))) return fail(1, "存档不存在", 404);

  try {
    const { replayed, value } = await withIdempotency(
      `meeting-retry:${meetingId}:${messageId}:${key}`,
      auth.user.id,
      () => retryMeetingSpeech({ meetingId, userId: auth.user.id, saveId: id, messageId }),
      undefined,
      payloadFingerprint({ meetingId, messageId }),
    );
    return meetingResult({ ...value, replayed });
  } catch (error) {
    return meetingFail(error);
  }
}
