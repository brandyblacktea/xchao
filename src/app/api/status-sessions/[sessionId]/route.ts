import { handleLocalV2StatusSessionGet } from "@/engine-client/v2/local-route-runtime";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 60;

/** GET /api/status-sessions/:sessionId：本机隔离环境专用的 V2 只读 status 会话状态与结果复读入口。 */
export async function GET(
  request: Request,
  context: { params: Promise<{ sessionId: string }> },
): Promise<Response> {
  const { sessionId } = await context.params;
  return handleLocalV2StatusSessionGet(request, sessionId);
}
