import { fail, apiUser, idempotencyKey } from "@/lib/api";

/** T07-P2：会议 decree 在 matter_line 方案批准前固定禁用（方案 §7.0）。 */
export async function POST(
  request: Request,
  _ctx: { params: Promise<{ id: string; meetingId: string; resolutionId: string }> },
): Promise<Response> {
  const auth = await apiUser();
  if ("response" in auth) return auth.response;
  if (!idempotencyKey(request)) {
    return fail(400, "缺少 Idempotency-Key", 400);
  }
  return fail(503, "MEETING_DECREE_DISABLED", 503, {
    errorCode: "MEETING_DECREE_DISABLED",
    message: "会议转 workflow 尚未通过主理复审，服务端禁用且零写",
  });
}
