import { getSave } from "@/engine-client/saves";
import { withIdempotency } from "@/engine-client/run";
import { apiUser, fail, idempotencyKey, payloadFingerprint } from "@/lib/api";
import { meetingFail, meetingResult } from "@/lib/meeting/http";
import { generateNextSpeech } from "@/lib/meeting/service";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 60;

/**
 * POST /api/saves/:id/meetings/:meetingId/rounds/:roundNo/next
 *
 * 生成当前游标指向的那一位发言。服务端先推进游标并落 pending，再在锁外调模型；
 * 刷新后游标已持久化，不会重放已完成的人。
 */
export async function POST(
  request: Request,
  { params }: { params: Promise<{ id: string; meetingId: string; roundNo: string }> },
): Promise<Response> {
  const auth = await apiUser();
  if ("response" in auth) return auth.response;
  const key = idempotencyKey(request);
  if (!key) return fail(2, "写接口必须带 Idempotency-Key", 400);
  const { id, meetingId, roundNo } = await params;
  if (!(await getSave(auth.user.id, id))) return fail(1, "存档不存在", 404);
  const round = Number(roundNo);
  if (!Number.isInteger(round) || round < 1) return fail(2, "roundNo 必须是正整数", 400);

  let body: { speakerId?: unknown } = {};
  const raw = await request.text();
  if (raw.trim()) {
    try {
      body = JSON.parse(raw) as typeof body;
    } catch {
      return fail(2, "请求体不是合法 JSON", 400);
    }
  }

  try {
    const { replayed, value } = await withIdempotency(
      `meeting-next:${meetingId}:${round}:${key}`,
      auth.user.id,
      () => generateNextSpeech({
        meetingId,
        userId: auth.user.id,
        saveId: id,
        roundNo: round,
        speakerId: body.speakerId,
      }),
      undefined,
      payloadFingerprint({ meetingId, roundNo: round, speakerId: body.speakerId ?? null }),
    );
    return meetingResult({ ...value, replayed });
  } catch (error) {
    return meetingFail(error);
  }
}
