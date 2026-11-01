import { apiUser, fail, ok } from "@/lib/api";
import { loadMemorialDetail, MemorialReadError } from "@/lib/memorials/data";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * GET /api/saves/:id/memorials/:mid —— 单件奏折只读详情（P1）。
 *
 * 只在当前 world 的 `active[]` 中找 `src=zou && id=mid`；已办结/已撤销的折不在
 * active 里，返回 404，不由这个接口补历史。跨用户/跨存档由 getSave 拦成 404。
 */
export async function GET(_request: Request, { params }: { params: Promise<{ id: string; mid: string }> }) {
  const auth = await apiUser();
  if ("response" in auth) return auth.response;

  const { id, mid } = await params;

  try {
    const data = await loadMemorialDetail(id, auth.user.id, mid);
    if (!data) return fail(1, "奏折不存在或已不在当前在办列表", 404);
    return ok(data);
  } catch (err) {
    if (err instanceof MemorialReadError) return fail(1, err.message, err.status);
    throw err;
  }
}
