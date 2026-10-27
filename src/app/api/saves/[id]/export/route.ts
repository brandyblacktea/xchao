import { getDb } from "@/db";
import { loadDir } from "@/engine-client/dir";
import { getSave } from "@/engine-client/saves";
import { apiUser, fail } from "@/lib/api";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * GET /api/saves/:id/export?format=json
 *
 * 直接把库里那份 `world.json` 的字节吐出去，**不解析、不重新序列化**。
 * 这是「导入 → 导出 sha256 一致」唯一的实现方式：一旦过一遍 JSON.parse/stringify，
 * int/float 的区别、键序、分隔符都可能变。
 */
export async function GET(request: Request, { params }: { params: Promise<{ id: string }> }) {
  const auth = await apiUser();
  if ("response" in auth) return auth.response;

  const { id } = await params;
  const row = await getSave(auth.user.id, id);
  if (!row) return fail(1, "存档不存在", 404);

  const dir = await loadDir(getDb(), id);
  const world = dir["world.json"];
  if (!world) return fail(1, "该存档还没有 world.json", 404);

  const filename = encodeURIComponent(`${row.name}-${row.id.slice(0, 8)}.json`);
  return new Response(new Uint8Array(world), {
    headers: {
      "content-type": "application/json; charset=utf-8",
      "content-disposition": `attachment; filename*=UTF-8''${filename}`,
      "content-length": String(world.length),
      "cache-control": "no-store",
    },
  });
}
