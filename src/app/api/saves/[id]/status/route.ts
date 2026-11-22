import { handleLocalV2StatusPost } from "@/engine-client/v2/local-route-runtime";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 60;

/** POST /api/saves/:id/status：本机隔离环境专用的 V2 只读 status 执行与同键复读候选入口。 */
export async function POST(
  request: Request,
  context: { params: Promise<{ id: string }> },
): Promise<Response> {
  const { id } = await context.params;
  return handleLocalV2StatusPost(request, id);
}
