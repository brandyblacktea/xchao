import { getDb } from "@/db";
import { apiUser, fail, ok } from "@/lib/api";
import { failFromError, PlayerFacingError } from "@/lib/api-error";
import { computeCatchUpPlan, executeCatchUp } from "@/lib/cron/catch-up";

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * GET /api/saves/:id/catch-up：只读计算补算计划。
 * 不调引擎、不写库、不领锁。
 */
export async function GET(
  request: Request,
  { params }: { params: Promise<{ id: string }> },
) {
  const auth = await apiUser();
  if ("response" in auth) return auth.response;

  const { id } = await params;
  if (!UUID_RE.test(id)) {
    return fail(1, "存档不存在", 404);
  }

  try {
    const plan = await computeCatchUpPlan(getDb(), id, auth.user.id);
    return ok({
      pendingSlots: plan.pendingSlots,
      pendingXun: plan.pendingXun,
      capped: plan.capped,
      abandonedSlots: plan.abandonedSlots,
      fromDate: plan.fromDate,
      toDate: plan.toDate,
      skipEdictMayReduce: true,
      undoBlockedAfter: true,
    });
  } catch (err: any) {
    if (err instanceof PlayerFacingError) {
      const status = err.message.includes("不存在") ? 404 : 409;
      return fail(3, err.message, status);
    }
    return failFromError(err, { code: 1, status: 500, area: "GET /api/saves/:id/catch-up" });
  }
}

/**
 * POST /api/saves/:id/catch-up：执行补算。
 * 每个 slot 独立事务、各自加版本、各自记录 tick_run。
 * 不调任何 AI 模型。
 */
export async function POST(
  request: Request,
  { params }: { params: Promise<{ id: string }> },
) {
  const auth = await apiUser();
  if ("response" in auth) return auth.response;

  const { id } = await params;
  if (!UUID_RE.test(id)) {
    return fail(1, "存档不存在", 404);
  }

  let options: { totalBudgetMs?: number; perSlotBudgetMs?: number } | undefined;
  if (request.headers.get("content-type")?.includes("application/json")) {
    try {
      const body = await request.json();
      if (body && typeof body === "object") {
        options = {
          totalBudgetMs: typeof body.totalBudgetMs === "number" ? body.totalBudgetMs : undefined,
          perSlotBudgetMs: typeof body.perSlotBudgetMs === "number" ? body.perSlotBudgetMs : undefined,
        };
      }
    } catch {
      // 忽略非合法 JSON，按默认预算执行
    }
  }

  try {
    const result = await executeCatchUp(getDb(), id, auth.user.id, options);
    return ok({
      done: result.done,
      advancedSlots: result.advancedSlots,
      advancedXun: result.advancedXun,
      remainingSlots: result.remainingSlots,
      remainingXun: result.remainingXun,
      currentDate: result.currentDate,
      turn: result.turn,
    });
  } catch (err: any) {
    if (err instanceof PlayerFacingError) {
      const status = err.message.includes("不存在") ? 404 : 409;
      return fail(3, err.message, status);
    }
    return failFromError(err, { code: 1, status: 500, area: "POST /api/saves/:id/catch-up" });
  }
}
