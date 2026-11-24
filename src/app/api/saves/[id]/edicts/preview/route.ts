import { getSave } from "@/engine-client/saves";
import { previewEdict } from "@/ai/edict";
import { apiUser, fail, ok } from "@/lib/api";
import { failFromError } from "@/lib/api-error";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 60;

/**
 * POST /api/saves/:id/edicts/preview：解析预览（SPEC §4.3 第 1 步）。
 *
 * **不写档、不推进。** 本地正则 → 未命中走 `parse` → 校验 → 给出可编辑的结构化字段。
 * 预览是只读操作，故不要求 `Idempotency-Key`（那是写接口的规矩，§5.5）。
 */
export async function POST(request: Request, { params }: { params: Promise<{ id: string }> }) {
  const auth = await apiUser();
  if ("response" in auth) return auth.response;

  const { id } = await params;
  const row = await getSave(auth.user.id, id);
  if (!row) return fail(1, "存档不存在", 404);

  let body: { text?: string };
  try {
    body = (await request.json()) as { text?: string };
  } catch {
    return fail(2, "请求体不是合法 JSON", 400);
  }
  const text = (body.text ?? "").trim();
  if (!text) return fail(2, "缺少旨意原文", 400);
  if (text.length > 500) return fail(2, "旨意原文过长（上限 500 字）", 400);

  try {
    return ok(await previewEdict(auth.user.id, id, text));
  } catch (err) {
    return failFromError(err, { code: 1, area: "POST /api/saves/:id/edicts/preview" });
  }
}
