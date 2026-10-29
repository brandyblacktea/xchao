import { getSave } from "@/engine-client/saves";
import { apiUser, fail, idempotencyKey, ok, payloadFingerprint } from "@/lib/api";
import { withIdempotency } from "@/engine-client/run";
import { meetingFail, meetingResult } from "@/lib/meeting/http";
import { createMeeting, listMeetings } from "@/lib/meeting/service";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/** GET /api/saves/:id/meetings —— 当前存档的会议历史。 */
export async function GET(
  _request: Request,
  { params }: { params: Promise<{ id: string }> },
): Promise<Response> {
  const auth = await apiUser();
  if ("response" in auth) return auth.response;
  const { id } = await params;
  if (!(await getSave(auth.user.id, id))) return fail(1, "存档不存在", 404);
  try {
    return ok(await listMeetings(id, auth.user.id));
  } catch (error) {
    return meetingFail(error);
  }
}

/**
 * POST /api/saves/:id/meetings —— 召开会议。
 *
 * body: `{ topic, agenda?, participantIds: string[] }`
 * 参会人按稳定人物 ID 去重；兼任多部门的人只入会一次，并保存本次任职快照。
 */
export async function POST(
  request: Request,
  { params }: { params: Promise<{ id: string }> },
): Promise<Response> {
  const auth = await apiUser();
  if ("response" in auth) return auth.response;
  const key = idempotencyKey(request);
  if (!key) return fail(2, "写接口必须带 Idempotency-Key", 400);
  const { id } = await params;
  if (!(await getSave(auth.user.id, id))) return fail(1, "存档不存在", 404);

  let body: { topic?: unknown; agenda?: unknown; participantIds?: unknown };
  try {
    body = (await request.json()) as typeof body;
  } catch {
    return fail(2, "请求体不是合法 JSON", 400);
  }
  const participantIds = Array.isArray(body.participantIds)
    ? body.participantIds.filter((x): x is string => typeof x === "string")
    : [];
  try {
    const { replayed, value } = await withIdempotency(
      `meeting-create:${id}:${key}`,
      auth.user.id,
      () => createMeeting({
        saveId: id,
        userId: auth.user.id,
        topic: body.topic,
        agenda: body.agenda,
        participantIds,
      }),
      undefined,
      payloadFingerprint({
        saveId: id,
        topic: body.topic,
        agenda: body.agenda ?? null,
        participantIds,
      }),
    );
    return meetingResult({ ...value, replayed });
  } catch (error) {
    return meetingFail(error);
  }
}
