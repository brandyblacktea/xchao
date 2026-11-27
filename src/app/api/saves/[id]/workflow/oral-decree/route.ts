import { getSave } from "@/engine-client/saves";
import { getDb } from "@/db";
import { IdempotencyConflict, IdempotencyPending, scopedIdempotencyKey, withIdempotency } from "@/engine-client/run";
import { apiUser, fail, idempotencyKey, ok, payloadFingerprint } from "@/lib/api";
import { failFromError } from "@/lib/api-error";
import { createOralDecreeDraft, isUuid, WORKFLOW_LIMITS, WorkflowError } from "@/lib/workflow/draft";
import { createSummonOralDecreeDraft } from "@/lib/workflow/summon-draft";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 60;

type OralDecreeMode = "single_message" | "summon";

/**
 * POST /api/saves/:id/workflow/oral-decree
 * 传口谕生成治理草稿（T07 切片一 · 契约 §2.2；第三切片 P1 增整段召见）。
 *
 * - `mode: "single_message"`（缺省）：旧路径，只取 `sourceMessageId` 这一条气泡；
 * - `mode: "summon"`：按会话当前 summonNo 取整段召见的已完成消息，交模型归纳。
 *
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
    mode?: unknown;
    conversationId?: unknown;
    characterId?: unknown;
    sourceMessageId?: unknown;
    intentType?: unknown;
    oracleTextOverride?: unknown;
    expectedSummonNo?: unknown;
  };
  try {
    body = (await request.json()) as typeof body;
  } catch {
    return fail(2, "请求体必须为合法 JSON", 400);
  }

  // 0. mode 只认两个值；缺省沿用单条旧路径（旧客户端不传 mode 不受影响）
  if (body.mode !== undefined && body.mode !== "single_message" && body.mode !== "summon") {
    return fail(2, "mode 必须为 single_message 或 summon", 400);
  }
  const mode: OralDecreeMode = body.mode === "summon" ? "summon" : "single_message";

  // 1. 公共字段：会话与角色必填
  if (typeof body.conversationId !== "string" || !isUuid(body.conversationId)) {
    return fail(2, "conversationId 必须为合法 UUID", 400);
  }
  if (typeof body.characterId !== "string" || !body.characterId.trim()) {
    return fail(2, "characterId 不能为空", 400);
  }

  // 2. 单条模式沿用旧校验：sourceMessageId 必填，oracleTextOverride 上限校验
  if (mode === "single_message") {
    if (typeof body.sourceMessageId !== "string" || !isUuid(body.sourceMessageId)) {
      return fail(2, "sourceMessageId 必须为合法 UUID", 400);
    }
    if (body.oracleTextOverride !== undefined) {
      if (typeof body.oracleTextOverride !== "string" || !body.oracleTextOverride.trim()) {
        return fail(2, "oracleTextOverride 不能为空", 400);
      }
      if (body.oracleTextOverride.trim().length > WORKFLOW_LIMITS.ORACLE_TEXT_MAX) {
        return fail(2, `oracleTextOverride 长度不能超过 ${WORKFLOW_LIMITS.ORACLE_TEXT_MAX} 字`, 400);
      }
    }
  } else {
    // 整段召见的正文只来自模型归纳，不接受单条原文覆盖（避免绕过召见上下文）。
    if (body.oracleTextOverride !== undefined) {
      return fail(2, "summon 模式不支持 oracleTextOverride", 400);
    }
    if (
      body.expectedSummonNo !== undefined &&
      (typeof body.expectedSummonNo !== "number" ||
        !Number.isInteger(body.expectedSummonNo) ||
        body.expectedSummonNo < 1)
    ) {
      return fail(2, "expectedSummonNo 必须为正整数", 400);
    }
  }

  const intentType = typeof body.intentType === "string" ? body.intentType : undefined;
  const oracleTextOverride = typeof body.oracleTextOverride === "string" ? body.oracleTextOverride : undefined;
  const expectedSummonNo =
    mode === "summon" && typeof body.expectedSummonNo === "number" ? body.expectedSummonNo : undefined;

  const scopedKey = scopedIdempotencyKey("workflow", auth.user.id, id, key);
  // 幂等指纹必须纳入 mode：同键在单条与整段之间切换会被拒，而不是回放另一路径的结果。
  const fp = payloadFingerprint({
    mode,
    saveId: id,
    conversationId: body.conversationId,
    characterId: body.characterId,
    sourceMessageId: mode === "single_message" ? body.sourceMessageId : null,
    intentType: intentType ?? null,
    oracleTextOverride: mode === "single_message" ? oracleTextOverride ?? null : null,
    expectedSummonNo: expectedSummonNo ?? null,
  });

  try {
    const { replayed, value } = await withIdempotency(
      scopedKey,
      auth.user.id,
      async () => {
        if (mode === "summon") {
          return createSummonOralDecreeDraft(getDb(), {
            saveId: id,
            userId: auth.user.id,
            conversationId: body.conversationId as string,
            characterId: body.characterId as string,
            intentType,
            expectedSummonNo,
          });
        }
        return createOralDecreeDraft(getDb(), {
          saveId: id,
          userId: auth.user.id,
          conversationId: body.conversationId as string,
          characterId: body.characterId as string,
          sourceMessageId: body.sourceMessageId as string,
          intentType,
          oracleTextOverride,
        });
      },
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
