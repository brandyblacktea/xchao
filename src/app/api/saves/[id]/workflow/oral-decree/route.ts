import { getSave } from "@/engine-client/saves";
import { getDb } from "@/db";
import { IdempotencyConflict, IdempotencyPending, scopedIdempotencyKey, withIdempotency } from "@/engine-client/run";
import { apiUser, fail, idempotencyKey, ok, payloadFingerprint } from "@/lib/api";
import { failFromError } from "@/lib/api-error";
import { createOralDecreeDraft, isUuid, WORKFLOW_LIMITS, WorkflowError } from "@/lib/workflow/draft";

/**
 * POST /api/saves/:id/workflow/oral-decree
 * 传口谕生成治理草稿（T07 切片一 · 契约 §2.2）。
 * 同步调用 story_interpret，在锁外执行，不写世界、不加 save.version、不写 save_file。
 */
export async function POST(
  request: Request,
  { params }: { params: Promise<{ id: string }> },
): Promise<Response> {
  const auth = await apiUser();
  if ("response" in auth) return auth.response;

  const key = idempotencyKey(request);
  if (!key) return fail(2, "缺少或非法的 Idempotency-Key", 400);

  const { id } = await params;
  if (!isUuid(id)) return fail(1, "存档不存在", 404);

  const saveRow = await getSave(auth.user.id, id);
  if (!saveRow) return fail(1, "存档不存在", 404);

  let body: {
    conversationId?: unknown;
    characterId?: unknown;
    sourceMessageId?: unknown;
    intentType?: unknown;
    oracleTextOverride?: unknown;
  };
  try {
    body = (await request.json()) as typeof body;
  } catch {
    return fail(2, "请求体必须为合法 JSON", 400);
  }

  // R2: 请求体字段 UUID 格式校验，非法回 400，不让数据库抛异常变 500
  if (typeof body.conversationId !== "string" || !isUuid(body.conversationId)) {
    return fail(2, "conversationId 必须为合法 UUID", 400);
  }
  if (typeof body.sourceMessageId !== "string" || !isUuid(body.sourceMessageId)) {
    return fail(2, "sourceMessageId 必须为合法 UUID", 400);
  }
  if (typeof body.characterId !== "string" || !body.characterId.trim()) {
    return fail(2, "characterId 不能为空", 400);
  }

  // R1: oracleTextOverride 上限校验（≤1000字，不截断）
  if (body.oracleTextOverride !== undefined) {
    if (typeof body.oracleTextOverride !== "string" || !body.oracleTextOverride.trim()) {
      return fail(2, "oracleTextOverride 不能为空", 400);
    }
    if (body.oracleTextOverride.trim().length > WORKFLOW_LIMITS.ORACLE_TEXT_MAX) {
      return fail(2, `oracleTextOverride 长度不能超过 ${WORKFLOW_LIMITS.ORACLE_TEXT_MAX} 字`, 400);
    }
  }

  const intentType = typeof body.intentType === "string" ? body.intentType : undefined;
  const oracleTextOverride = typeof body.oracleTextOverride === "string" ? body.oracleTextOverride : undefined;

  const scopedKey = scopedIdempotencyKey("workflow", auth.user.id, id, key);
  const fp = payloadFingerprint({
    saveId: id,
    conversationId: body.conversationId,
    characterId: body.characterId,
    sourceMessageId: body.sourceMessageId,
    intentType: intentType ?? null,
    oracleTextOverride: oracleTextOverride ?? null,
  });

  try {
    const { replayed, value } = await withIdempotency(
      scopedKey,
      auth.user.id,
      async () =>
        createOralDecreeDraft(getDb(), {
          saveId: id,
          userId: auth.user.id,
          conversationId: body.conversationId as string,
          characterId: body.characterId as string,
          sourceMessageId: body.sourceMessageId as string,
          intentType,
          oracleTextOverride,
        }),
      getDb(),
      fp,
    );

    return ok({ ...value, replayed });
  } catch (err) {
    if (err instanceof WorkflowError) {
      return fail(err.code, err.message, err.status, err.details);
    }
    if (err instanceof IdempotencyConflict) return fail(409, err.message, 409);
    if (err instanceof IdempotencyPending) return fail(3, err.message, 409);
    return failFromError(err, { code: 1, area: "POST /api/saves/:id/workflow/oral-decree" });
  }
}
