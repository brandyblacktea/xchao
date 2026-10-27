import { apiUser, fail, ok } from "@/lib/api";
import { importWorld } from "@/engine-client/saves";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * POST /api/saves/import：导入 world.json。
 *
 * 只收 `world.json` 本体（zip 打包留给 W2/W3）。**字节原样入库**——解析后重新序列化
 * 一定会丢 int/float 的区别（`400` 变 `400.0`），往返 sha256 就再也对不上了。
 */
export async function POST(request: Request) {
  const auth = await apiUser();
  if ("response" in auth) return auth.response;

  let form: FormData;
  try {
    form = await request.formData();
  } catch {
    return fail(2, "请用 multipart/form-data 上传 world.json", 400);
  }

  const file = form.get("file");
  if (!(file instanceof File)) return fail(2, "缺少 file 字段", 400);
  if (file.size > 8 * 1024 * 1024) return fail(2, "world.json 超过 8MB，不像是存档", 400);

  const name = String(form.get("name") ?? "") || file.name.replace(/\.json$/i, "") || "导入档";

  try {
    const bytes = Buffer.from(await file.arrayBuffer());
    const result = await importWorld(auth.user.id, name, bytes);
    return ok({ ...result, roundtripOk: true, warnings: [] });
  } catch (err) {
    return fail(1, err instanceof Error ? err.message : String(err));
  }
}
