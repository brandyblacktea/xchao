import { getDb } from "@/db";
import { loadFiles } from "@/engine-client/dir";
import { getSave } from "@/engine-client/saves";
import { apiUser, fail, ok } from "@/lib/api";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * GET /api/saves/:id/month：月账（等价 `sim.py month`，**不跑引擎、不推进**）。
 *
 * 与 `state` 一个路子：直接读库里的 `world.json` 解析，不为了看一眼月账起一次子进程。
 * 字段名照引擎（中文键），免得两处各起一套名字。
 */
export async function GET(_request: Request, { params }: { params: Promise<{ id: string }> }) {
  const auth = await apiUser();
  if ("response" in auth) return auth.response;

  const { id } = await params;
  const row = await getSave(auth.user.id, id);
  if (!row) return fail(1, "存档不存在", 404);

  const dir = await loadFiles(getDb(), id, ["world.json"]);
  const raw = dir["world.json"];
  if (!raw) return fail(1, "该存档还没有 world.json", 404);

  const w = JSON.parse(raw.toString("utf8")) as Record<string, any>;
  const month: Record<string, unknown> = {
    本月累计: w["acc"] ?? null,
    上月月账: w["lastm"] ?? null,
    太仓: w["tc"],
    内帑: w["nt"],
  };
  // 引擎只在存档有总会时才加这一项（`sim.py:cmd_month`）
  if (w["zh"]) month["总会"] = w["zh"]["month"] ?? w["zh"];
  return ok(month);
}
