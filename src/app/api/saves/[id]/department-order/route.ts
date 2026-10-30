import { IdempotencyConflict, IdempotencyPending, withIdempotency } from "@/engine-client/run";
import { getSave } from "@/engine-client/saves";
import { apiUser, fail, idempotencyKey, ok, payloadFingerprint } from "@/lib/api";
import { failFromError } from "@/lib/api-error";
import {
  OrderVersionConflict,
  loadDepartmentOrders,
  normalizeDepartmentIds,
  saveDepartmentOrder,
} from "@/lib/org/order-store";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * GET  /api/saves/:id/department-order —— 当前用户/存档的部门展示顺序。
 * PUT  /api/saves/:id/department-order —— 保存某一父级下的部门顺序。
 *
 * 只动 `department_order`，不改 world/org_ext/save.version，不调引擎。
 * PUT 必须带 Idempotency-Key；版本冲突 409。
 */
export async function GET(
  _request: Request,
  { params }: { params: Promise<{ id: string }> },
): Promise<Response> {
  const auth = await apiUser();
  if ("response" in auth) return auth.response;
  const { id } = await params;
  if (!(await getSave(auth.user.id, id))) return fail(1, "存档不存在", 404);
  try {
    return ok({ orders: await loadDepartmentOrders(id, auth.user.id) });
  } catch (error) {
    return failFromError(error, { code: 1, area: "GET /api/saves/:id/department-order" });
  }
}

export async function PUT(
  request: Request,
  { params }: { params: Promise<{ id: string }> },
): Promise<Response> {
  const auth = await apiUser();
  if ("response" in auth) return auth.response;
  const key = idempotencyKey(request);
  if (!key) return fail(2, "写接口必须带 Idempotency-Key", 400);
  const { id } = await params;
  if (!(await getSave(auth.user.id, id))) return fail(1, "存档不存在", 404);

  let body: { parentKey?: unknown; departmentIds?: unknown; expectedVersion?: unknown };
  try {
    body = (await request.json()) as typeof body;
  } catch {
    return fail(2, "请求体不是合法 JSON", 400);
  }
  if (typeof body.parentKey !== "string" || !body.parentKey.trim()) {
    return fail(2, "parentKey 必须是非空字符串", 400);
  }
  const departmentIds = normalizeDepartmentIds(body.departmentIds);
  if (!departmentIds) return fail(2, "departmentIds 必须是字符串数组", 400);
  if (!Number.isInteger(body.expectedVersion) || (body.expectedVersion as number) < 0) {
    return fail(2, "expectedVersion 必须是非负整数", 400);
  }

  try {
    const { replayed, value } = await withIdempotency(
      `dept-order:${id}:${body.parentKey.trim()}:${key}`,
      auth.user.id,
      () => saveDepartmentOrder({
        saveId: id,
        userId: auth.user.id,
        parentKey: body.parentKey as string,
        departmentIds,
        expectedVersion: body.expectedVersion as number,
      }),
      undefined,
      payloadFingerprint({
        saveId: id,
        parentKey: body.parentKey,
        departmentIds,
        expectedVersion: body.expectedVersion,
      }),
    );
    return ok({ ...value, replayed });
  } catch (error) {
    if (error instanceof OrderVersionConflict) return fail(3, error.message, 409);
    if (error instanceof IdempotencyConflict) return fail(409, error.message, 409);
    if (error instanceof IdempotencyPending) return fail(3, error.message, 409);
    return failFromError(error, { code: 1, area: "PUT /api/saves/:id/department-order" });
  }
}
