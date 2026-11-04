import { getSave } from "@/engine-client/saves";
import { getDb } from "@/db";
import { IdempotencyConflict, IdempotencyPending, scopedIdempotencyKey, withIdempotencyTx } from "@/engine-client/run";
import { apiUser, fail, idempotencyKey, ok, payloadFingerprint } from "@/lib/api";
import { failFromError } from "@/lib/api-error";
import { isUuid, withdrawWorkflowDraft, WorkflowError } from "@/lib/workflow/draft";
import { assertLegacyWorkflowRouteOnIdempotencyReplay } from "@/lib/workflow/legacy-route-guard";

/**
 * POST /api/saves/:id/workflow/:workflowId/withdraw
 * 撤回草稿（T07 切片一 · 契约 §2.4）。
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
  };
  try {
    body = (await request.json()) as typeof body;
  } catch {
    return fail(2, "请求体必须为合法 JSON", 400);
  }

  if (typeof body.expectedRevision !== "number" || !Number.isInteger(body.expectedRevision)) {
    return fail(2, "缺少有效 expectedRevision 参数", 400);
  }

  const scopedKey = scopedIdempotencyKey("workflow", auth.user.id, id, key);
  const fp = payloadFingerprint({
    workflowId,
    expectedRevision: body.expectedRevision,
  });

  try {
    const { replayed, value } = await getDb().transaction(async (tx) => {
      const outcome = await withIdempotencyTx(
        tx,
        scopedKey,
        auth.user.id,
        async () =>
          withdrawWorkflowDraft(tx, {
            saveId: id,
            userId: auth.user.id,
            workflowId,
            expectedRevision: body.expectedRevision as number,
          }),
        fp,
        key,
      );
      if (outcome.replayed) {
        await assertLegacyWorkflowRouteOnIdempotencyReplay(tx, {
          saveId: id,
          userId: auth.user.id,
          workflowId,
        });
      }
      return outcome;
    });

    return ok({ ...value, replayed });
  } catch (err) {
    if (err instanceof WorkflowError) {
      return fail(err.code, err.message, err.status, err.details);
    }
    if (err instanceof IdempotencyConflict) return fail(409, err.message, 409);
    if (err instanceof IdempotencyPending) return fail(3, err.message, 409);
    return failFromError(err, { code: 1, area: "POST /api/saves/:id/workflow/:workflowId/withdraw" });
  }
}
