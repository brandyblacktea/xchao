import { getDb } from "@/db";
import { loadDir } from "@/engine-client/dir";
import { getSave } from "@/engine-client/saves";
import { exportArchive } from "@/lib/portrait/archive";
import { sha256 } from "@/engine-client/dir";
import { apiUser, fail } from "@/lib/api";
import { failFromError } from "@/lib/api-error";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * 一次性响应的安全阈值。平台约 4.5 MB；这里取 3.5 MiB，给小档保留旧的
 * “一个文件下载”体验。超过阈值不返回截断文件，而是返回一个小体积协议指针，
 * 由客户端走 `POST /export/sessions` 分片下载（审阅 R17-3）。
 */
const ONE_SHOT_MAX_BYTES = 3.5 * 1024 * 1024;

/**
 * GET /api/saves/:id/export
 *
 * 两种格式：
 *
 * - `format=archive`（**默认**）：完整归档——world 原始字节 + 立绘字节 + 立绘元数据
 *   （审阅 F3）。立绘字节在 `save_file`、标签与当前选择在 `portrait` 表，只导出
 *   world.json 会让「导出再导入」丢掉整个图库。
 *   归档里的 world 存的是**原始字节**（base64），所以「导入 → 导出」的 sha256
 *   仍然可比——这条既有契约没有因为加了图库而破。
 * - `format=world`：只吐 `world.json` 的字节（旧行为）。给「只想看/备份世界」的
 *   场合用，不包含图库。
 *
 * 默认改成 archive 是刻意的：审阅的复现用的就是**默认导出 + `importWorld`**，
 * 而用户点「导出」时预期拿到的是**这份存档的全部**，不是只有一半。
 */
export async function GET(request: Request, { params }: { params: Promise<{ id: string }> }) {
  const auth = await apiUser();
  if ("response" in auth) return auth.response;

  const { id } = await params;
  const row = await getSave(auth.user.id, id);
  if (!row) return fail(1, "存档不存在", 404);

  const url = new URL(request.url);
  const format = url.searchParams.get("format") === "world" ? "world" : "archive";

  if (format === "archive") {
    try {
      const archive = await exportArchive(id, auth.user.id);
      const body = Buffer.from(JSON.stringify(archive), "utf8");
      if (body.length > ONE_SHOT_MAX_BYTES) {
        // 大档：不返回超平台载荷的单缓冲；新客户端直接 POST /export/sessions。
        return fail(2, `归档 ${(body.length / 1024 / 1024).toFixed(1)} MB 超过一次性导出上限，请使用分片导出`, 413, {
          format: "archive-export-v1",
          beginUrl: `/api/saves/${id}/export/sessions`,
          totalBytes: body.length,
          archiveSha256: sha256(body),
          worldSha256: sha256(Buffer.from(archive.worldBytes, "base64")),
        });
      }
      const filename = encodeURIComponent(`${row.name}-${row.id.slice(0, 8)}.xchao.json`);
      return new Response(new Uint8Array(body), {
        headers: {
          "content-type": "application/json; charset=utf-8",
          "content-disposition": `attachment; filename*=UTF-8''${filename}`,
          "content-length": String(body.length),
          "cache-control": "no-store",
        },
      });
    } catch (err) {
      return failFromError(err, { code: 1, area: "GET /api/saves/:id/export" });
    }
  }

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
