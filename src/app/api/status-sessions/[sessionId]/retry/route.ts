import { handleLocalV2StatusSessionRetry } from "@/engine-client/v2/local-route-runtime";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 60;

/** POST /api/status-sessions/:sessionId/retry：本机隔离环境专用的 V2 只读 status 显式换代重试入口。 */
export async function POST(
  request: Request,
  context: { params: Promise<{ sessionId: string }> },
): Promise<Response> {
  const { sessionId } = await context.params;
  return handleLocalV2StatusSessionRetry(request, sessionId);
}
