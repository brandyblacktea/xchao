import { fetchEngineMeta } from "@/ai/meta";
import { getDb } from "@/db";
import { loadDir } from "@/engine-client/dir";
import { getSave } from "@/engine-client/saves";
import { previewPlan } from "@/lib/org/changes/enable";
import { classifyOp, type ChangeOp } from "@/lib/org/changes/classify";
import { apiUser, fail, ok } from "@/lib/api";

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

  let body: { ops?: unknown };
  try {
    body = (await request.json()) as { ops?: unknown };
  } catch {
    return fail(2, "请求体不是合法 JSON", 400);
  }
  if (!Array.isArray(body.ops)) return fail(2, "ops 必须是数组", 400);

  // 逐条校验形状。**不接受任意 argv/shell/整份 world/任意 JSON 路径**（工单 §4）。
  const ops: ChangeOp[] = [];
  for (const raw of body.ops) {
    if (!raw || typeof raw !== "object" || typeof (raw as { op?: unknown }).op !== "string") {
      return fail(2, "每条操作必须是带 op 字符串的对象", 400);
    }
    const op = raw as ChangeOp;
    try {
      classifyOp(op); // 未知 op 在这里抛
    } catch (err) {
      return fail(2, err instanceof Error ? err.message : String(err), 400);
    }
    ops.push(op);
  }

  const dir = await loadDir(getDb(), id);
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
    const result = previewPlan(world, id, ops, row.version, (name) => facets.get(name), meta.rosterDefaults);
    return ok(result);
  } catch (err) {
    return fail(1, err instanceof Error ? err.message : String(err));
  }
}
