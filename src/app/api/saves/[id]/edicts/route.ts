import { getSave } from "@/engine-client/saves";
import { IdempotencyPending, withIdempotency } from "@/engine-client/run";
import { codeMessage, fieldsToArgv, previewEdict, submitEdict } from "@/ai/edict";
import { apiUser, fail, idempotencyKey, ok } from "@/lib/api";
import { failFromError, PlayerFacingError } from "@/lib/api-error";
import { makeReadOnlyVersionGateResponse, ReadOnlyVersionGateError } from "@/lib/versioning/gate";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * POST /api/saves/:id/edicts：下旨（推进一旬）。
 *
 * 三种入参，优先用**结构化**的那份（工单 §1.3「编辑后以结构化动作提交，不再调模型」）：
 * 1. `argv`    —— 已定好的完整 argv（面板编辑后提交，或本地快路径的结果）；
 * 2. `fields`  —— 面板上的结构化字段，服务端按固定顺序拼 argv；
 * 3. `text`    —— 原话；服务端再走一遍解析（快路径 → 模型），等价于先预览再提交。
 *
 * 原旨一律记入 `note`：编辑过也要留，否则起居注看不出皇上说了什么。
 */
export async function POST(request: Request, { params }: { params: Promise<{ id: string }> }) {
  const auth = await apiUser();
  if ("response" in auth) return auth.response;

  const { id } = await params;
  const row = await getSave(auth.user.id, id);
  if (!row) return fail(1, "存档不存在", 404);

  const key = idempotencyKey(request);
  if (!key) return fail(2, "写接口必须带 Idempotency-Key", 400);

  let body: {
    text?: string;
    argv?: string[];
    fields?: Record<string, string>;
    route?: string;
    action?: Record<string, unknown>;
  };
  try {
    body = (await request.json()) as typeof body;
  } catch {
    return fail(2, "请求体不是合法 JSON", 400);
  }

  let argv: string[];
  try {
    argv = await resolveArgv(auth.user.id, id, body);
  } catch (err) {
    return failFromError(err, { code: 2, status: 400, area: "POST /api/saves/:id/edicts（解析）" });
  }
  if (argv.length === 0) return fail(2, "缺少可执行的命令", 400);

  try {
    const { replayed, value } = await withIdempotency(key, auth.user.id, () =>
      submitEdict(auth.user.id, id, { argv, note: body.text }),
    );
    const payload = { ...value, replayed, message: codeMessage(value.code) };
    if (value.code === 0 || value.code === 5) return ok(payload, value.code);
    return fail(value.code, payload.message, 200);
  } catch (err) {
    if (err instanceof ReadOnlyVersionGateError) return makeReadOnlyVersionGateResponse(err);
    if (err instanceof IdempotencyPending) return fail(3, err.message, 409);
    if (err instanceof Error && err.name === "VersionConflict") return fail(3, err.message, 409);
    return failFromError(err, { code: 1, area: "POST /api/saves/:id/edicts" });
  }
}

async function resolveArgv(
  userId: string,
  saveId: string,
  body: {
    text?: string;
    argv?: string[];
    fields?: Record<string, string>;
    route?: string;
    action?: Record<string, unknown>;
  },
): Promise<string[]> {
  if (Array.isArray(body.argv) && body.argv.length > 0) {
    if (!body.argv.every((x) => typeof x === "string")) throw new PlayerFacingError("argv 必须是字符串数组");
    if (body.argv.some((x) => x === "--world" || x.startsWith("--world="))) {
      throw new PlayerFacingError("--world 由服务端指定，调用方不要传");
    }
    return body.argv;
  }
  // 结构化字段：必须知道 route，否则人事的位置参数会被当成 act 的旗标
  if (body.fields && typeof body.fields === "object") {
    return fieldsToArgv(body.fields, body.route ?? "act");
  }
  if (body.action && typeof body.action === "object") {
    // 兼容 W1 的 `action` 形状（camelCase 字段）
    const a = body.action as Record<string, unknown>;
    const fields: Record<string, string> = {};
    for (const [k, v] of Object.entries(a)) {
      if (v === undefined || v === null || v === "") continue;
      fields[k] = String(v);
    }
    return fieldsToArgv(fields, body.route ?? "act");
  }
  const text = (body.text ?? "").trim();
  if (!text) return [];
  const preview = await previewEdict(userId, saveId, text);
  if (!preview.argv) {
    throw new PlayerFacingError(preview.rejectReason ?? "未能解析成可执行的命令，请改用手填结构");
  }
  return preview.argv;
}
