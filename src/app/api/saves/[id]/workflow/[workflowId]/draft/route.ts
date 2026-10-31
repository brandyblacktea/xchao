import { getSave } from "@/engine-client/saves";
import { getDb } from "@/db";
import { IdempotencyConflict, IdempotencyPending, scopedIdempotencyKey, withIdempotencyTx } from "@/engine-client/run";
import { apiUser, fail, idempotencyKey, ok, payloadFingerprint } from "@/lib/api";
import { failFromError } from "@/lib/api-error";
import { updateWorkflowDraft, WorkflowError } from "@/lib/workflow/draft";

/**
 * PATCH /api/saves/:id/workflow/:workflowId/draft
 * 修改草稿并首次/重新送审（T07 切片一 · 契约 §2.3）。
 * revision CAS 校验；不写世界、不加 save.version、不写 save_file。
 */
export async function PATCH(
  request: Request,
  { params }: { params: Promise<{ id: string; workflowId: string }> },
): Promise<Response> {
  const auth = await apiUser();
  if ("response" in auth) return auth.response;

  const key = idempotencyKey(request);
  if (!key) return fail(2, "缺少或非法的 Idempotency-Key", 400);

  const { id, workflowId } = await params;
  const saveRow = await getSave(auth.user.id, id);
  if (!saveRow) return fail(1, "存档不存在", 404);

  let body: {
    expectedRevision?: unknown;
    title?: unknown;
    oracleText?: unknown;
    actionPayload?: unknown;
  };
  try {
    body = (await request.json()) as typeof body;
  } catch {
    return fail(2, "请求体必须为合法 JSON", 400);
  }

  if (typeof body.expectedRevision !== "number" || !Number.isInteger(body.expectedRevision)) {
    return fail(2, "缺少有效 expectedRevision 参数", 400);
  }

  const title = typeof body.title === "string" ? body.title : undefined;
  const oracleText = typeof body.oracleText === "string" ? body.oracleText : undefined;
  const actionPayload = body.actionPayload && typeof body.actionPayload === "object"
    ? (body.actionPayload as Record<string, unknown>)
    : undefined;

  const scopedKey = scopedIdempotencyKey("workflow", auth.user.id, id, key);
  const fp = payloadFingerprint({
    workflowId,
    expectedRevision: body.expectedRevision,
    title: title ?? null,
    oracleText: oracleText ?? null,
    actionPayload: actionPayload ?? null,
  });

  try {
    const { replayed, value } = await getDb().transaction(async (tx) =>
      withIdempotencyTx(
        tx,
        scopedKey,
        auth.user.id,
        async () =>
          updateWorkflowDraft(tx, {
            saveId: id,
            userId: auth.user.id,
            workflowId,
            expectedRevision: body.expectedRevision as number,
            title,
            oracleText,
            actionPayload,
          }),
        fp,
        key,
      ),
    );

    return ok({ ...value, replayed });
  } catch (err) {
    if (err instanceof WorkflowError) {
      return fail(err.code, err.message, err.status);
    }
    if (err instanceof IdempotencyConflict) return fail(409, err.message, 409);
    if (err instanceof IdempotencyPending) return fail(3, err.message, 409);
    return failFromError(err, { code: 1, area: "PATCH /api/saves/:id/workflow/:workflowId/draft" });
  }
}
