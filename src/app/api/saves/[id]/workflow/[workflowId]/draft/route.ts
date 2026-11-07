import { getSave } from "@/engine-client/saves";
import { getDb } from "@/db";
import { IdempotencyConflict, IdempotencyPending, scopedIdempotencyKey, withIdempotencyTx } from "@/engine-client/run";
import { apiUser, fail, idempotencyKey, ok, payloadFingerprint } from "@/lib/api";
import { failFromError } from "@/lib/api-error";
import { isPlainObject, isUuid, updateWorkflowDraft, WORKFLOW_LIMITS, WorkflowError } from "@/lib/workflow/draft";
import { assertLegacyWorkflowRouteOnIdempotencyReplay } from "@/lib/workflow/legacy-route-guard";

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
  // R2: 路径参数非法 UUID 直接回 404，不让数据库类型转换错误变成 500
  if (!isUuid(id)) return fail(1, "存档不存在", 404);
  if (!isUuid(workflowId)) return fail(1, "工作流草稿不存在", 404);

  const saveRow = await getSave(auth.user.id, id);
  if (!saveRow) return fail(1, "存档不存在", 404);

  let body: {
    expectedRevision?: unknown;
    title?: unknown;
    oracleText?: unknown;
    actionPayload?: unknown;
    proposal?: unknown;
    openActor?: unknown;
  };
  try {
    body = (await request.json()) as typeof body;
  } catch {
    return fail(2, "请求体必须为合法 JSON", 400);
  }

  if (typeof body.expectedRevision !== "number" || !Number.isInteger(body.expectedRevision)) {
    return fail(2, "缺少有效 expectedRevision 参数", 400);
  }

  // R1: title 校验（≤80字，超限回400不截断）
  let title: string | undefined;
  if (body.title !== undefined) {
    if (typeof body.title !== "string" || !body.title.trim()) {
      return fail(2, "title 不能为空", 400);
    }
    const trimmedTitle = body.title.trim();
    if (trimmedTitle.length > WORKFLOW_LIMITS.TITLE_MAX) {
      return fail(2, `title 长度不能超过 ${WORKFLOW_LIMITS.TITLE_MAX} 字`, 400);
    }
    title = trimmedTitle;
  }

  // R1: oracleText 校验（≤1000字，超限回400不截断）
  let oracleText: string | undefined;
  if (body.oracleText !== undefined) {
    if (typeof body.oracleText !== "string" || !body.oracleText.trim()) {
      return fail(2, "oracleText 不能为空", 400);
    }
    const trimmedText = body.oracleText.trim();
    if (trimmedText.length > WORKFLOW_LIMITS.ORACLE_TEXT_MAX) {
      return fail(2, `oracleText 长度不能超过 ${WORKFLOW_LIMITS.ORACLE_TEXT_MAX} 字`, 400);
    }
    oracleText = trimmedText;
  }

  // R1 & R3: actionPayload 必须为纯对象（非 null、非数组）且序列化≤8KB
  let actionPayload: Record<string, unknown> | undefined;
  if (body.actionPayload !== undefined) {
    if (!isPlainObject(body.actionPayload)) {
      return fail(2, "actionPayload 必须为纯对象（非 null、非数组）", 400);
    }
    let serialized: string;
    try {
      serialized = JSON.stringify(body.actionPayload);
    } catch {
      return fail(2, "actionPayload 无法序列化", 400);
    }
    if (serialized.length > WORKFLOW_LIMITS.ACTION_PAYLOAD_MAX_BYTES) {
      return fail(2, `actionPayload 序列化后不能超过 ${WORKFLOW_LIMITS.ACTION_PAYLOAD_MAX_BYTES} 字节`, 400);
    }
    actionPayload = body.actionPayload;
  }

  // R5：proposal 与 actionPayload 二选一（同时传 400）；proposal 只接受纯对象或 null。
  let proposal: unknown;
  if (body.proposal !== undefined) {
    if (body.proposal !== null && !isPlainObject(body.proposal)) {
      return fail(2, "proposal 必须为纯对象或 null", 400);
    }
    proposal = body.proposal;
  }

  // A16：openActor 校验（trim 非空、≤40字、不以 "-" 开头）
  let openActor: string | undefined;
  if (body.openActor !== undefined) {
    if (typeof body.openActor !== "string" || !body.openActor.trim()) {
      return fail(2, "openActor 不能为空", 400);
    }
    const trimmedActor = body.openActor.trim();
    if (trimmedActor.length > 40) {
      return fail(2, "openActor 长度不能超过 40 字", 400);
    }
    if (trimmedActor.startsWith("-")) {
      return fail(2, 'openActor 不得以 "-" 开头', 400);
    }
    openActor = trimmedActor;
  }

  // 互斥检查：actionPayload / proposal / openActor 三者至多提供一个
  if (actionPayload !== undefined && proposal !== undefined) {
    return fail(2, "actionPayload 与 proposal 不能同时提供，请二选一", 400);
  }
  if (openActor !== undefined && proposal !== undefined) {
    return fail(2, "openActor 与 proposal 不能同时提供，请二选一", 400);
  }
  if (openActor !== undefined && actionPayload !== undefined) {
    return fail(2, "openActor 与 actionPayload 不能同时提供，请二选一", 400);
  }

  const scopedKey = scopedIdempotencyKey("workflow", auth.user.id, id, key);
  const fp = payloadFingerprint({
    workflowId,
    expectedRevision: body.expectedRevision,
    title: title ?? null,
    oracleText: oracleText ?? null,
    actionPayload: actionPayload ?? null,
    // proposal 缺省与显式 null 语义不同（null = 明确清空），指纹要能区分。
    proposalProvided: body.proposal !== undefined,
    proposal: proposal ?? null,
    openActorProvided: body.openActor !== undefined,
    openActor: openActor ?? null,
  });

  try {
    const { replayed, value } = await getDb().transaction(async (tx) => {
      const outcome = await withIdempotencyTx(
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
            proposal,
            openActor,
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
    return failFromError(err, { code: 1, area: "PATCH /api/saves/:id/workflow/:workflowId/draft" });
  }
}
