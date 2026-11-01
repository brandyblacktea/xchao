import { getSave } from "@/engine-client/saves";
import { getDb } from "@/db";
import { IdempotencyConflict, IdempotencyPending, scopedIdempotencyKey, withIdempotencyTx } from "@/engine-client/run";
import { apiUser, fail, idempotencyKey, ok, payloadFingerprint } from "@/lib/api";
import { failFromError } from "@/lib/api-error";
import { isUuid, reviewWorkflowDraft, WorkflowError } from "@/lib/workflow/draft";

/**
 * POST /api/saves/:id/workflow/:workflowId/review
 * 御览或驳回草稿（T07 切片一 · 契约 §2.4）。
 * revision CAS 校验；不写世界、不加 save.version、不写 save_file。
 */
export async function POST(
  request: Request,
  { params }: { params: Promise<{ id: string; workflowId: string }> },
): Promise<Response> {
  const auth = await apiUser();
  if ("response" in auth) return auth.response;

  const key = idempotencyKey(request);
  if (!key) return fail(2, "缺少或非法的 Idempotency-Key", 400);

  const { id, workflowId } = await params;
  // R2: 路径参数非法 UUID 直接回 404，不让数据库类型转换错误变成 500
  if (!isUuid(id)) return fail(1, "存档不存在", 404);
  if (!isUuid(workflowId)) return fail(1, "工作流草稿不存在", 404);

  const saveRow = await getSave(auth.user.id, id);
  if (!saveRow) return fail(1, "存档不存在", 404);

  let body: {
    expectedRevision?: unknown;
    action?: unknown;
  };
  try {
    body = (await request.json()) as typeof body;
  } catch {
    return fail(2, "请求体必须为合法 JSON", 400);
  }

  if (typeof body.expectedRevision !== "number" || !Number.isInteger(body.expectedRevision)) {
    return fail(2, "缺少有效 expectedRevision 参数", 400);
  }

  if (body.action !== "approve" && body.action !== "reject") {
    return fail(2, "action 参数必须为 'approve' 或 'reject'", 400);
  }

  const scopedKey = scopedIdempotencyKey("workflow", auth.user.id, id, key);
  const fp = payloadFingerprint({
    workflowId,
    expectedRevision: body.expectedRevision,
    action: body.action,
  });

  try {
    const { replayed, value } = await getDb().transaction(async (tx) =>
      withIdempotencyTx(
        tx,
        scopedKey,
        auth.user.id,
        async () =>
          reviewWorkflowDraft(tx, {
            saveId: id,
            userId: auth.user.id,
            workflowId,
            expectedRevision: body.expectedRevision as number,
            action: body.action as "approve" | "reject",
            approvedBy: auth.user.role === "admin" ? "admin" : "emperor",
          }),
        fp,
        key,
      ),
    );

    return ok({ ...value, replayed });
  } catch (err) {
    if (err instanceof WorkflowError) {
      return fail(err.code, err.message, err.status, err.details);
    }
    if (err instanceof IdempotencyConflict) return fail(409, err.message, 409);
    if (err instanceof IdempotencyPending) return fail(3, err.message, 409);
    return failFromError(err, { code: 1, area: "POST /api/saves/:id/workflow/:workflowId/review" });
  }
}
