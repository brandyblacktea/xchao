import { apiUser, fail, ok } from "@/lib/api";
import { loadMemorialList, MemorialReadError } from "@/lib/memorials/data";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * GET /api/saves/:id/memorials —— 朝堂奏折箱只读列表（P1）。
 *
 * 只读 `world.json` 的 `active[]` 中 `src=zou`；不跑引擎、不写库、不读 memorial 表。
 * `count` 是全部在办奏折，`pendingCount` 是其中 `待圣裁`，`queuedCount` 是
 * `world.auto.zq` 的顺延队列（没有 E 号，和奏折数分开）。
 *
 * 支持 `?status=待票拟|待批红|留中|待圣裁` 过滤 items；count 不受过滤影响。
 */
export async function GET(request: Request, { params }: { params: Promise<{ id: string }> }) {
  const auth = await apiUser();
  if ("response" in auth) return auth.response;

  const { id } = await params;
  const status = new URL(request.url).searchParams.get("status");

  try {
    const data = await loadMemorialList(id, auth.user.id, status);
    if (!data) return fail(1, "存档不存在", 404);
    return ok(data);
  } catch (err) {
    if (err instanceof MemorialReadError) return fail(1, err.message, err.status);
    throw err;
  }
}
