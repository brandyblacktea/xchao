import { getSave } from "@/engine-client/saves";
import { IdempotencyConflict, IdempotencyPending, LegacyUndoKeyConflict } from "@/engine-client/run";
import { UndoSourceUnknown } from "@/lib/org/changes/undo-ledger";
import { apiUser, fail, idempotencyKey, ok } from "@/lib/api";
import { failFromError } from "@/lib/api-error";
import { makeReadOnlyVersionGateResponse, ReadOnlyVersionGateError } from "@/lib/versioning/gate";
import { UndoExecutedWorkflowUnknownSource } from "@/lib/workflow/executor";
import { executeUndo } from "@/lib/undo/service";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * POST /api/saves/:id/undo：收回成命。
 *
 * 撤销的语义与事务边界在 `@/lib/undo/service`；这里只做鉴权、幂等键校验
 * 与「服务层异常 → 响应」的映射。
 *
 * `force` 只有管理员能带：自动推进开着时，最近一步是空旬的话引擎会以 3 拒办
 * （「天时已过，空旬不可收回」），`--force` 才连空旬一并撤回（SPEC §7.2）。
 */
export async function POST(request: Request, { params }: { params: Promise<{ id: string }> }) {
  const auth = await apiUser();
  if ("response" in auth) return auth.response;

  const { id } = await params;
  const row = await getSave(auth.user.id, id);
  if (!row) return fail(1, "存档不存在", 404);

  const key = idempotencyKey(request);
  if (!key) return fail(2, "写接口必须带 Idempotency-Key", 400);

  let body: { force?: boolean } = {};
  try {
    body = (await request.json().catch(() => ({}))) as { force?: boolean };
  } catch {
    body = {};
  }

  try {
    const value = await executeUndo({
      userId: auth.user.id,
      userRole: auth.user.role,
      saveId: id,
      idempotencyKey: key,
      force: body.force,
    });
    if (value.code === 0) return ok(value, 0);
    return fail(value.code, (value.stdout || value.stderr).trim().split("\n")[0] ?? "", 200);
  } catch (err) {
    if (err instanceof UndoExecutedWorkflowUnknownSource) {
      return fail(3, err.message, 409, { errorCode: err.code });
    }
    if (err instanceof ReadOnlyVersionGateError) return makeReadOnlyVersionGateResponse(err);
    if (err instanceof UndoSourceUnknown) return fail(3, err.message, 200);
    if (err instanceof LegacyUndoKeyConflict) return fail(3, err.message, 409);
    if (err instanceof IdempotencyConflict) return fail(409, err.message, 409);
    if (err instanceof IdempotencyPending) return fail(3, err.message, 409);
    if (err instanceof Error && err.name === "VersionConflict") return fail(3, err.message, 409);
    return failFromError(err, { code: 1, area: "POST /api/saves/:id/undo" });
  }
}
