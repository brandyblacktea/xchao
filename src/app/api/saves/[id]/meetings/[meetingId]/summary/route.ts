import { getSave } from "@/engine-client/saves";
import { withIdempotency } from "@/engine-client/run";
import { apiUser, fail, idempotencyKey, payloadFingerprint } from "@/lib/api";
import { meetingFail, meetingResult } from "@/lib/meeting/http";
import { generateMeetingSummary } from "@/lib/meeting/service";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 60;

/**
 * POST /api/saves/:id/meetings/:meetingId/summary
 *
 * 玩家触发生成纪要。走 `runTask("meeting_summary")`；未配模型返回设置入口。
 * 纪要来源固定为生成时的已完成发言，意见/分歧/待办/候选分开保存。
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

  try {
    const { replayed, value } = await withIdempotency(
      `meeting-summary:${meetingId}:${key}`,
      auth.user.id,
      () => generateMeetingSummary({ meetingId, userId: auth.user.id, saveId: id }),
      undefined,
      payloadFingerprint({ meetingId }),
    );
    return meetingResult({ ...value, replayed });
  } catch (error) {
    return meetingFail(error);
  }
}
