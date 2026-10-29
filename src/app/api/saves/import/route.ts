import { apiUser, fail, ok } from "@/lib/api";
import { importWorld, rulesVersion } from "@/engine-client/saves";
import { importArchive, isArchive } from "@/lib/portrait/archive";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * POST /api/saves/import：导入存档。
 *
 * 两种输入，自动识别：
 *
 * 1. **一份 `world.json`**（旧格式，继续支持）：**字节原样入库**——解析后重新序列化
 *    一定会丢 int/float 的区别（`400` 变 `400.0`），往返 sha256 就再也对不上了。
 * 2. **完整归档**（`format: "archive-v1"`，`export?format=archive` 的产物）：
 *    world + 立绘字节 + 立绘元数据一起恢复（审阅 F3）。不识别这个格式的话，
 *    「导出再导入」会丢整个图库与当前选择。
 *
 * 归档里若有**新档没有的人物**，不静默丢：回执里带 `unmapped` 列出来。
 */
export async function POST(request: Request) {
  const auth = await apiUser();
  if ("response" in auth) return auth.response;

  let form: FormData;
  try {
    form = await request.formData();
  } catch {
    return fail(2, "请用 multipart/form-data 上传存档文件", 400);
  }

  const file = form.get("file");
  if (!(file instanceof File)) return fail(2, "缺少 file 字段", 400);
  // 归档带图片，体积比纯 world.json 大；上限与平台请求体一致（4.5MB → 取 4MB）
  if (file.size > 4 * 1024 * 1024) return fail(2, "存档文件超过 4MB，请分批导入形象", 400);

  const name = String(form.get("name") ?? "") || file.name.replace(/\.(json)$/i, "") || "导入档";

  try {
    const bytes = Buffer.from(await file.arrayBuffer());
    const parsed = JSON.parse(bytes.toString("utf8")) as unknown;

    if (isArchive(parsed)) {
      const result = await importArchive(auth.user.id, name, bytes, rulesVersion);
      return ok({
        ...result,
        roundtripOk: true,
        format: "archive",
        warnings: result.unmapped.length
          ? [`${result.unmapped.length} 套形象找不到对应人物，未导入（见 unmapped）`]
          : [],
      });
    }

    // 旧格式：一个字节都不改地走原来的路径
    const result = await importWorld(auth.user.id, name, bytes);
    return ok({ ...result, roundtripOk: true, format: "world", warnings: [] });
  } catch (err) {
    return fail(1, err instanceof Error ? err.message : String(err));
  }
}
