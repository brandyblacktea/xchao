import { getSave } from "@/engine-client/saves";
import { apiUser, fail, ok } from "@/lib/api";
import { failFromError } from "@/lib/api-error";
import { isUuid } from "@/lib/workflow/draft";
import { listWorkflowDrafts, WorkflowReadError } from "@/lib/workflow/read";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * GET /api/saves/:id/workflow?conversationId=<uuid>
 *
 * C⑩ 新增的只读接口：返回某场单聊的治理草稿列表。
 * 只读、不写库；按 user_id + save_id 过滤；conversationId 非 UUID 回 400，
 * 跨用户/跨存档回 404（不泄露存在性）。
 */
export async function GET(
  request: Request,
  { params }: { params: Promise<{ id: string }> },
): Promise<Response> {
  const auth = await apiUser();
  if ("response" in auth) return auth.response;

  const { id } = await params;
  if (!isUuid(id)) return fail(1, "存档不存在", 404);
  if (!(await getSave(auth.user.id, id))) return fail(1, "存档不存在", 404);

  const url = new URL(request.url);
  const conversationId = url.searchParams.get("conversationId");
  if (!conversationId) return fail(2, "缺少 conversationId", 400);

  try {
    const drafts = await listWorkflowDrafts(id, auth.user.id, conversationId);
    return ok({ drafts });
  } catch (err) {
    if (err instanceof WorkflowReadError) return fail(err.code, err.message, err.status);
    return failFromError(err, { code: 1, area: "GET /api/saves/:id/workflow" });
  }
}
