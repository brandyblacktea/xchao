import { and, eq, or } from "drizzle-orm";
import { idempotency } from "@/db/schema";
import { getSave } from "@/engine-client/saves";
import { getDb } from "@/db";
import { IdempotencyConflict, IdempotencyPending, scopedIdempotencyKey, withIdempotencyTx } from "@/engine-client/run";
import { apiUser, fail, idempotencyKey, ok, payloadFingerprint } from "@/lib/api";
import { failFromError } from "@/lib/api-error";
import { PAYLOAD_CONFIRMATION_TOKEN_MAX_LENGTH } from "@/lib/workflow/confirmation";
import { getWorkflowDraft, isUuid, reviewWorkflowDraft, WorkflowError } from "@/lib/workflow/draft";
import { assertLegacyWorkflowRouteOnIdempotencyReplay } from "@/lib/workflow/legacy-route-guard";
import { checkPlan, OpenError } from "@/ai/open-parse";
import { loadFiles } from "@/engine-client/dir";
import { buildExecutablePayload } from "@/lib/workflow/payload";

/**
 * POST /api/saves/:id/workflow/:workflowId/review
 * 御览或驳回草稿（T07 切片一 · 契约 §2.4）。
 * revision CAS 校验；不写世界、不加 save.version、不写 save_file。
 *
 * R10：`action=approve` 必须携带 `confirmationToken`（来自 `.../payload/confirm`）；
 * 缺失/非法一律 400 且状态、revision、批准快照不变。`action=reject` 不需要令牌。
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
    confirmationToken?: unknown;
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

  // R10：approve 的确认令牌只做形态上限校验；缺失/过期/不符由 reviewWorkflowDraft
  // 在构建载荷之后统一返回 400 + CONFIRMATION_*（保证「构建失败优先」的既有语义）。
  // reject 不需要令牌：即使客户端带了旧令牌也忽略，不因令牌形态挡掉驳回。
  let confirmationToken: string | undefined;
  if (body.action === "approve" && body.confirmationToken !== undefined) {
    if (
      typeof body.confirmationToken !== "string" ||
      body.confirmationToken.trim().length === 0 ||
      body.confirmationToken.length > PAYLOAD_CONFIRMATION_TOKEN_MAX_LENGTH
    ) {
      return fail(
        2,
        `confirmationToken 必须为非空字符串且长度不超过 ${PAYLOAD_CONFIRMATION_TOKEN_MAX_LENGTH}`,
        400,
        { errorCode: "CONFIRMATION_INVALID" },
      );
    }
    confirmationToken = body.confirmationToken;
  }

  const scopedKey = scopedIdempotencyKey("workflow", auth.user.id, id, key);
  const fp = payloadFingerprint({
    workflowId,
    expectedRevision: body.expectedRevision,
    action: body.action,
  });

  // 门禁：open 开放旨意在批准前必须保证 checkPlan 成功（在事务和行锁之外调用）。
  // 同键重放时跳过校验，保证重放直接返回第一次的结果（不因世界变化导致校验失败而阻断回放）。
  if (body.action === "approve") {
    const [existingIdem] = await getDb()
      .select({ response: idempotency.response })
      .from(idempotency)
      .where(
        and(
          or(eq(idempotency.key, scopedKey), eq(idempotency.key, key)),
          eq(idempotency.userId, auth.user.id),
        ),
      )
      .limit(1);

    const isReplay = existingIdem && !(existingIdem.response as any)?.pending;
    if (!isReplay) {
      const draft = await getWorkflowDraft(getDb(), id, auth.user.id, workflowId);
      if (draft) {
        const files = await loadFiles(getDb(), id, ["world.json"]);
        let world: any = {};
        if (files["world.json"]) {
          try {
            world = JSON.parse(files["world.json"].toString("utf8"));
          } catch {
            world = {};
          }
        }
        const built = buildExecutablePayload(draft.actionPayload, undefined, { world });
        if (built.ok && Array.isArray(built.actionPayload.argv) && built.actionPayload.argv[0] === "open") {
          const planRaw =
            (built.actionPayload.proposal as any)?.plan ??
            (built.actionPayload.argv[2] ? JSON.parse(built.actionPayload.argv[2]) : null);
          const edictText = draft.oracleText || (typeof built.actionPayload.note === "string" ? built.actionPayload.note : "");
          try {
            await checkPlan(edictText, planRaw, world);
          } catch (err: any) {
            const reason = err instanceof OpenError ? err.message : (err instanceof Error ? err.message : String(err));
            return fail(2, `开放旨意校验未通过：${reason}`, 400, {
              errorCode: "PAYLOAD_INVALID",
              reason,
            });
          }
        }
      }
    }
  }

  try {
    const { replayed, value } = await getDb().transaction(async (tx) => {
      const outcome = await withIdempotencyTx(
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
            confirmationToken,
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
    return failFromError(err, { code: 1, area: "POST /api/saves/:id/workflow/:workflowId/review" });
  }
}
