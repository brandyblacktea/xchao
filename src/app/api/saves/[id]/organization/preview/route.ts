import { fetchEngineMeta } from "@/ai/meta";
import { getDb } from "@/db";
import { loadFiles } from "@/engine-client/dir";
import { getSave } from "@/engine-client/saves";
import { previewPlan } from "@/lib/org/changes/enable";
import type { ChangeOp } from "@/lib/org/changes/classify";
import { ChangeValidationError, parseOrThrow, previewRequestSchema, validateChangeOps } from "@/lib/org/changes/validate";
import { readOrgExt } from "@/lib/org/schema";
import { apiUser, fail, ok } from "@/lib/api";
import { failFromError } from "@/lib/api-error";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * POST /api/saves/:id/organization/preview —— 核对方案（P1b-2 工单 §4）。
 *
 * **不写档、不掷骰、不推进**。只返回标准化差异、规则分类、影响范围、交接缺项
 * 与当前 save/org 版本，供玩家确认后再 apply。
 *
 * 这一层同时是「防绕过」的第一道闸：方案里的每条 op 都过 `classifyOp`，
 * 未知操作直接 2；未定规则的操作会在 `blockers` 里明确列出。
 */
export async function POST(request: Request, { params }: { params: Promise<{ id: string }> }) {
  const auth = await apiUser();
  if ("response" in auth) return auth.response;

  const { id } = await params;
  const row = await getSave(auth.user.id, id);
  if (!row) return fail(1, "存档不存在", 404);

  let parsed: unknown;
  try {
    parsed = await request.json();
  } catch {
    return fail(2, "请求体不是合法 JSON", 400);
  }
  let ops: ChangeOp[];
  try {
    // 严格形状：未知 op/字段/夹带的判定结果一律 400，不进入核对。
    ops = parseOrThrow(previewRequestSchema, parsed).ops;
  } catch (err) {
    if (err instanceof ChangeValidationError) return fail(2, err.message, 400);
    throw err;
  }

  const dir = await loadFiles(getDb(), id, ["world.json"]);
  const raw = dir["world.json"];
  if (!raw) return fail(1, "该存档还没有 world.json", 404);
  const world = JSON.parse(raw.toString("utf8")) as Record<string, any>;

  // 派系来源：派系参与数值判定，投影时必须有
  const meta = await fetchEngineMeta();
  const facets = new Map<string, string>(Object.entries(meta.rosterFacs ?? {}));
  for (const r of (world["roster"] as { name: string; fac?: string }[] | undefined) ?? []) {
    if (r.fac) facets.set(r.name, r.fac);
  }

  try {
    // 值/范围/引用校验与 apply 同源；核对阶段就拦住越界参数与不存在的引用。
    validateChangeOps(ops, { ext: readOrgExt(world), world, meta, turn: Number(world["turn"] ?? 0) });
    const result = previewPlan(world, id, ops, row.version, (name) => facets.get(name), meta.rosterDefaults);
    return ok(result);
  } catch (err) {
    if (err instanceof ChangeValidationError) return fail(2, err.message, 400);
    return failFromError(err, { code: 1, area: "POST /api/saves/:id/organization/preview" });
  }
}
