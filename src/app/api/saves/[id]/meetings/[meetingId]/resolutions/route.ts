import { getSave } from "@/engine-client/saves";
import { withIdempotency } from "@/engine-client/run";
import { apiUser, fail, idempotencyKey, payloadFingerprint } from "@/lib/api";
import { meetingFail, meetingResult } from "@/lib/meeting/http";
import { createResolutionDraft } from "@/lib/meeting/service";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * POST /api/saves/:id/meetings/:meetingId/resolutions
 *
 * body `{ candidateId, body? }`：把纪要候选确认为决议草稿。
 * 状态固定 `pending`（待办理，尚未执行）；不掷骰、不调引擎、不扣款、不推进。
 * 同一会议同一候选重复确认返回已有草稿，不重复创建。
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

  let body: { candidateId?: unknown; body?: unknown };
  try {
    body = (await request.json()) as typeof body;
  } catch {
    return fail(2, "请求体不是合法 JSON", 400);
  }
  try {
    const { replayed, value } = await withIdempotency(
      `meeting-resolution:${meetingId}:${key}`,
      auth.user.id,
      () => createResolutionDraft({
        meetingId,
        userId: auth.user.id,
        saveId: id,
        candidateId: body.candidateId,
        body: body.body,
      }),
      undefined,
      payloadFingerprint({ meetingId, candidateId: body.candidateId, body: body.body ?? null }),
    );
    return meetingResult({ ...value, replayed });
  } catch (error) {
    return meetingFail(error);
  }
}
