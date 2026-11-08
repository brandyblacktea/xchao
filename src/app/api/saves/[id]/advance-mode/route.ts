import { getDb } from "@/db";
import { apiUser, fail, idempotencyKey, ok, payloadFingerprint } from "@/lib/api";
import { failFromError, PlayerFacingError } from "@/lib/api-error";
import {
  IdempotencyConflict,
  IdempotencyPending,
  scopedIdempotencyKey,
  withIdempotencyTx,
} from "@/engine-client/run";
import {
  getAdvanceModeView,
  updateAdvanceModeTx,
  type AdvanceMode,
  type AdvancePreset,
  type UpdateAdvanceModeInput,
} from "@/lib/cron/advance-mode";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const ALLOWED_MODES = new Set<AdvanceMode>(["off", "lazy", "background"]);
const ALLOWED_PRESETS = new Set<AdvancePreset>(["daily", "每天 1 旬", "每天 3 旬", "隔天 1 旬"]);

/**
 * GET /api/saves/:id/advance-mode：读取存档推进方式与节律视图。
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
    const view = await getAdvanceModeView(id, auth.user.id);
    if (!view) {
      return fail(1, "存档不存在", 404);
    }

    return ok(view);
  } catch (err) {
    return failFromError(err, { code: 1, status: 500, area: "GET /api/saves/:id/advance-mode" });
  }
}

/**
 * PUT /api/saves/:id/advance-mode：修改存档推进方式与节律（走幂等与存档锁）。
 */
export async function PUT(
  request: Request,
  { params }: { params: Promise<{ id: string }> },
) {
  const auth = await apiUser();
  if ("response" in auth) return auth.response;

  const { id } = await params;
  if (!UUID_RE.test(id)) {
    return fail(1, "存档不存在", 404);
  }

  const key = idempotencyKey(request);
  if (!key) {
    return fail(2, "写接口必须带 Idempotency-Key", 400);
  }

  let body: UpdateAdvanceModeInput;
  try {
    body = (await request.json()) as UpdateAdvanceModeInput;
  } catch {
    return fail(2, "请求体不是合法 JSON", 400);
  }

  if (!body || typeof body !== "object") {
    return fail(2, "请求体必须为对象", 400);
  }

  if (!ALLOWED_MODES.has(body.mode)) {
    return fail(2, `非法推进方式 "${body.mode}"（仅允许 off, lazy, background）`, 400);
  }

  if (body.preset !== undefined && !ALLOWED_PRESETS.has(body.preset)) {
    return fail(2, `非法预设 "${body.preset}"（仅允许 daily, 每天 1 旬, 每天 3 旬, 隔天 1 旬）`, 400);
  }

  const scopedKey = scopedIdempotencyKey("advance-mode", auth.user.id, id, key);
  const fingerprint = payloadFingerprint({ id, body });

  try {
    const { replayed, value } = await getDb().transaction(async (tx) =>
      withIdempotencyTx(
        tx,
        scopedKey,
        auth.user.id,
        () => updateAdvanceModeTx(tx, id, auth.user.id, body),
        fingerprint,
        key,
      ),
    );

    return ok({
      ok: true,
      replayed,
      ...value,
    });
  } catch (err: any) {
    if (err instanceof IdempotencyPending) {
      return fail(9, "并发请求处理中，请稍后重试", 409);
    }
    if (err instanceof IdempotencyConflict) {
      return fail(8, "同名幂等键已用于不同入参", 409);
    }
    if (err?.name === "VersionConflict") {
      return fail(3, err.message, 409);
    }
    if (err instanceof PlayerFacingError) {
      const is409 = (err as any).status === 409 || err.message.includes("覆盖原有节律");
      return fail(is409 ? 3 : 2, err.message, is409 ? 409 : 400);
    }
    return failFromError(err, { code: 1, status: 500, area: "PUT /api/saves/:id/advance-mode" });
  }
}
