import { getSave } from "@/engine-client/saves";
import { apiUser, fail, idempotencyKey } from "@/lib/api";
import { meetingFail, meetingResult } from "@/lib/meeting/http";
import { sendMeetingPlayerMessage } from "@/lib/meeting/service";
import { isUuid } from "@/lib/workflow/draft";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * POST /api/saves/:id/meetings/:meetingId/messages
 *
 * 发送会议皇上发言（SPEC §4.13 / 委员会裁决 2026-11-06）。
 * - 必须带 Idempotency-Key
 * - body: { text: string, respondentIds?: string[], expectedVersion?: number }
 */
export async function POST(
  request: Request,
  { params }: { params: Promise<{ id: string; meetingId: string }> },
): Promise<Response> {
  const auth = await apiUser();
  if ("response" in auth) return auth.response;

  const key = idempotencyKey(request);
  if (!key) return fail(2, "缺少或非法的 Idempotency-Key", 400);

  const { id, meetingId } = await params;
  if (!isUuid(id) || !isUuid(meetingId)) {
    return fail(1, "会议不存在", 404);
  }

  if (!(await getSave(auth.user.id, id))) {
    return fail(1, "存档不存在", 404);
  }

  let body: { text?: unknown; respondentIds?: unknown; expectedVersion?: unknown } = {};
  try {
    const raw = await request.text();
    if (!raw.trim()) {
      return fail(2, "请求体不能为空", 400);
    }
    body = JSON.parse(raw) as typeof body;
  } catch {
    return fail(2, "请求体不是合法 JSON", 400);
  }

  if (!body || typeof body !== "object" || Array.isArray(body)) {
    return fail(2, "请求体格式错误", 400);
  }

  try {
    const result = await sendMeetingPlayerMessage({
      saveId: id,
      meetingId,
      userId: auth.user.id,
      text: body.text,
      respondentIds: body.respondentIds,
      expectedVersion: body.expectedVersion,
      idempotencyKey: key,
    });
    return meetingResult(result);
  } catch (error) {
    return meetingFail(error);
  }
}
