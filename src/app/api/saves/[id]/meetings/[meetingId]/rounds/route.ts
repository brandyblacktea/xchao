import { getSave } from "@/engine-client/saves";
import { withIdempotency } from "@/engine-client/run";
import { apiUser, fail, idempotencyKey, payloadFingerprint } from "@/lib/api";
import { meetingFail, meetingResult } from "@/lib/meeting/http";
import { startMeetingRound } from "@/lib/meeting/service";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * POST /api/saves/:id/meetings/:meetingId/rounds
 *
 * 开启一轮。body `{ speakerIds?, expectedVersion? }`：
 * - 不传 speakerIds：全体仍 joined 的参会人依次发言；
 * - 传 speakerIds：按点名顺序（重复只算一次），用于「点名下一位」。
 *
 * 响应里的 `startedRound.maxCalls` 是本轮最多模型调用次数，界面须在开始前提示。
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

  let body: { speakerIds?: unknown; expectedVersion?: unknown } = {};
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
      `meeting-round:${meetingId}:${key}`,
      auth.user.id,
      () => startMeetingRound({
        meetingId,
        userId: auth.user.id,
        saveId: id,
        speakerIds: body.speakerIds,
        expectedVersion: body.expectedVersion,
      }),
      undefined,
      payloadFingerprint({ meetingId, speakerIds: body.speakerIds ?? null, expectedVersion: body.expectedVersion ?? null }),
    );
    return meetingResult({ ...value, replayed });
  } catch (error) {
    return meetingFail(error);
  }
}
