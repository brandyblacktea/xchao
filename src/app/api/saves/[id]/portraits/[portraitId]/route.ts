import { PortraitError, readPortraitBytes } from "@/lib/portrait/store";
import { apiUser, fail } from "@/lib/api";
import { failFromError } from "@/lib/api-error";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * GET /api/saves/:id/portraits/:portraitId —— 立绘图片字节。
 *
 * 为什么单独一条路由：图片要在 `<img src>` 里直接用，不能塞进 JSON（base64 会
 * 放大 33%，且无法被浏览器缓存）。
 *
 * **访问沿用业务鉴权**（SPEC §3.9 末条「文件访问沿用业务鉴权」）：
 * 先校验当前用户拥有这份存档，再按 `save_id + portraitId` 取字节。
 * 只凭 portraitId 拿不到别人的图——那是可枚举的 UUID，不能当授权凭证。
 */
export async function GET(
  _request: Request,
  { params }: { params: Promise<{ id: string; portraitId: string }> },
) {
  const auth = await apiUser();
  if ("response" in auth) return auth.response;
  const { id, portraitId } = await params;

  try {
    const { bytes, row } = await readPortraitBytes(id, auth.user.id, portraitId);
    const ext = row.path.split(".").pop()?.toLowerCase();
    const type = ext === "png" ? "image/png" : ext === "jpg" || ext === "jpeg" ? "image/jpeg" : "image/webp";
    return new Response(new Uint8Array(bytes), {
      headers: {
        "content-type": type,
        "content-length": String(bytes.length),
        // 私有缓存：同一个人反复看同一张图不该每次都走服务端；但绝不进共享缓存
        "cache-control": "private, max-age=3600",
        // 图片是用户内容，禁止浏览器猜类型
        "x-content-type-options": "nosniff",
      },
    });
  } catch (err) {
    if (err instanceof PortraitError) return fail(err.code, err.message, err.code === 404 ? 404 : 200);
    return failFromError(err, { code: 1, area: "GET /api/saves/:id/portraits/:portraitId" });
  }
}
