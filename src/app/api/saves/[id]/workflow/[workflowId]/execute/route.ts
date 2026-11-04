import { getSave } from "@/engine-client/saves";
import { IdempotencyConflict, IdempotencyPending } from "@/engine-client/run";
import { apiUser, fail, ok } from "@/lib/api";
import { failFromError, PlayerFacingError } from "@/lib/api-error";
import {
  isUuid,
  RevisionConflictError,
  WorkflowNotFoundError,
  WorkflowValidationError,
} from "@/lib/workflow/draft";
import {
  executeApprovedWorkflow,
  ExecutionNotPersisted,
  ExecutionRevokedError,
  InvalidWorkflowStateError,
} from "@/lib/workflow/executor";
import { RouteProtocolError } from "@/lib/workflow/legacy-route-guard";
import { makeReadOnlyVersionGateResponse, ReadOnlyVersionGateError } from "@/lib/versioning/gate";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * POST /api/saves/:id/workflow/:workflowId/execute
 * 执行已批准的治理工作流（T07 第二切片契约）。
 */
export async function POST(
  request: Request,
  { params }: { params: Promise<{ id: string; workflowId: string }> },
): Promise<Response> {
  const auth = await apiUser();
  if ("response" in auth) return auth.response;

  const { id, workflowId } = await params;
  // 路径参数非法 UUID 直接回 404
  if (!isUuid(id)) return fail(1, "存档不存在", 404);
  if (!isUuid(workflowId)) return fail(1, "工作流草稿不存在", 404);

  const saveRow = await getSave(auth.user.id, id);
  if (!saveRow) return fail(1, "存档不存在", 404);

  let body: { expectedRevision?: unknown; actor?: unknown } = {};
  try {
    body = (await request.json().catch(() => ({}))) as typeof body;
  } catch {
    body = {};
  }

  if (
    body.expectedRevision !== undefined &&
    (typeof body.expectedRevision !== "number" || !Number.isInteger(body.expectedRevision))
  ) {
    return fail(2, "expectedRevision 参数必须为整数", 400);
  }

  // R4：actor 仅允许字符串；trim 后为空视为「未提供」，不再 400（由执行器按默认经手人归一）
  if (body.actor !== undefined && typeof body.actor !== "string") {
    return fail(2, "actor 参数必须为字符串", 400);
  }
  const requestActor =
    typeof body.actor === "string" && body.actor.trim().length > 0
      ? body.actor.trim()
      : undefined;

  try {
    const result = await executeApprovedWorkflow({
      userId: auth.user.id,
      userRole: auth.user.role,
      saveId: id,
      workflowId,
      expectedRevision: body.expectedRevision as number | undefined,
      actor: requestActor,
    });

    if (!result.ok) {
      return fail(2, result.message, 409, {
        errorCode: result.errorCode,
        status: result.status,
      });
    }

    return ok(result);
  } catch (err) {
    if (err instanceof WorkflowNotFoundError) return fail(1, err.message, 404);
    if (err instanceof RevisionConflictError) return fail(409, err.message, 409);
    if (err instanceof InvalidWorkflowStateError) return fail(2, err.message, 409, { errorCode: err.errorCode });
    if (err instanceof RouteProtocolError) {
      return fail(409, err.message, 409, { errorCode: err.routeErrorCode });
    }
    if (err instanceof ExecutionRevokedError) return fail(3, err.message, 409, { errorCode: err.errorCode });
    if (err instanceof ExecutionNotPersisted) return fail(4, err.message, 409, { errorCode: err.errorCode, engineCode: err.engineCode });
    if (err instanceof PlayerFacingError) return fail(2, err.message, 400);
    if (err instanceof WorkflowValidationError) return fail(2, err.message, 400);
    if (err instanceof IdempotencyConflict) return fail(409, err.message, 409);
    if (err instanceof IdempotencyPending) return fail(3, err.message, 409);
    if (err instanceof ReadOnlyVersionGateError) return makeReadOnlyVersionGateResponse(err);
    return failFromError(err, { code: 1, area: "POST /api/saves/:id/workflow/:workflowId/execute" });
  }
}
