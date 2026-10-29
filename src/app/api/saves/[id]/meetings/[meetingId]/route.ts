import { getSave } from "@/engine-client/saves";
import { apiUser, fail } from "@/lib/api";
import { meetingFail, meetingResult } from "@/lib/meeting/http";
import { loadMeetingView } from "@/lib/meeting/service";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/** GET /api/saves/:id/meetings/:meetingId —— 会议详情（刷新恢复游标）。 */
export async function GET(
  _request: Request,
  { params }: { params: Promise<{ id: string; meetingId: string }> },
): Promise<Response> {
  const auth = await apiUser();
  if ("response" in auth) return auth.response;
  const { id, meetingId } = await params;
  if (!(await getSave(auth.user.id, id))) return fail(1, "存档不存在", 404);
  try {
    const view = await loadMeetingView(meetingId, auth.user.id, id);
    if (!view || view.meeting.saveId !== id) return fail(1, "找不到该会议", 404);
    return meetingResult(view);
  } catch (error) {
    return meetingFail(error);
  }
}
