import { readCharacter } from "@/lib/org/load";
import {
  PortraitError,
  assertSaveOwner,
  deletePortrait,
  listPortraits,
  loadPortraitLibrary,
  selectPortrait,
  uploadPortrait,
} from "@/lib/portrait/store";
import { apiUser, fail, ok } from "@/lib/api";
import { failFromError } from "@/lib/api-error";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * /api/saves/:id/portraits —— 立绘管理（SPEC §3.9、R15）。
 *
 * GET  ?character=<稳定ID或姓名>   某个人的形象库（含「为什么没有图」）
 * GET  （不带 character）           整份存档的全部形象（界面分组用）
 * POST multipart/form-data          上传一套形象
 *     字段：character、outfit、expression、state、select、file
 * POST application/json             { op: "select" | "delete" | "suggest", ... }
 *
 * 纪律：
 * - 所有读写都按 `save.user_id` 校验归属（`store.ts` 里统一做）；
 * - **比例在入口挡**（2:3），不合规的图不进库；
 * - 图片字节进 `save_file`，与 world.json 同一套 blob 机制。
 */
export async function GET(request: Request, { params }: { params: Promise<{ id: string }> }) {
  const auth = await apiUser();
  if ("response" in auth) return auth.response;
  const { id } = await params;

  const url = new URL(request.url);
  const character = (url.searchParams.get("character") ?? "").trim();

  try {
    if (character) {
      const library = await loadPortraitLibrary(id, auth.user.id, character);
      return ok({ library });
    }
    return ok({ portraits: await listPortraits(id, auth.user.id) });
  } catch (err) {
    if (err instanceof PortraitError) return fail(err.code, err.message, err.code === 404 ? 404 : 200);
    return failFromError(err, { code: 1, area: "GET /api/saves/:id/portraits" });
  }
}

/**
 * 允许的上传体积上限。
 *
 * 平台（Vercel Functions）请求体上限 4.5 MB。这里取 4 MB：留出 multipart 边界与
 * 表单字段的余量，也保证「声明能收」与「真实平台能收」是同一个数——
 * 本地没有那层限制，靠本地测得出来不等于线上收得下（审阅 F2 的教训）。
 */
const MAX_UPLOAD_BYTES = 4 * 1024 * 1024;

export async function POST(request: Request, { params }: { params: Promise<{ id: string }> }) {
  const auth = await apiUser();
  if ("response" in auth) return auth.response;
  const { id } = await params;

  const contentType = request.headers.get("content-type") ?? "";

  try {
    // ── 上传：multipart ──
    if (contentType.includes("multipart/form-data")) {
      const length = Number(request.headers.get("content-length") ?? "0");
      if (length > MAX_UPLOAD_BYTES) {
        return fail(2, `上传体积过大（${(length / 1024 / 1024).toFixed(1)} MB）`, 400);
      }
      const form = await request.formData();
      const file = form.get("file");
      if (!(file instanceof File)) return fail(2, "没有收到图片文件（字段名应为 file）", 400);
      if (file.size === 0) return fail(2, "图片是空的", 400);
      const characterKey = String(form.get("character") ?? "").trim();
      if (!characterKey) return fail(2, "须给 character（稳定 ID 或姓名）", 400);

      // **先验归属，再看人物。** 顺序不能反：先查人物会让别的用户通过
      // 「有这个人 / 没这个人」的差别反推出你存档里有哪些人。
      try {
        await assertSaveOwner(id, auth.user.id);
      } catch {
        return fail(1, "存档不存在", 404);
      }
      const found = await readCharacter(id, auth.user.id, characterKey);
      if (!found) return fail(2, `这份存档里没有「${characterKey}」`, 400);

      const bytes = Buffer.from(await file.arrayBuffer());
      const saved = await uploadPortrait({
        saveId: id,
        userId: auth.user.id,
        characterKey,
        bytes,
        outfit: String(form.get("outfit") ?? "") || undefined,
        expression: String(form.get("expression") ?? "") || undefined,
        state: String(form.get("state") ?? "") || undefined,
        // 默认设为当前形象（玩家传图通常就是要用它）
        select: form.get("select") !== "false",
      });
      return ok({ portrait: saved });
    }

    // ── 选/删/建议：JSON ──
    let body: { op?: unknown; character?: unknown; portraitId?: unknown; outfit?: unknown; expression?: unknown; state?: unknown };
    try {
      body = (await request.json()) as typeof body;
    } catch {
      return fail(2, "请求体不是合法 JSON", 400);
    }
    const op = typeof body.op === "string" ? body.op : "";
    const character = typeof body.character === "string" ? body.character.trim() : "";
    const portraitId = typeof body.portraitId === "string" ? body.portraitId.trim() : "";

    if (op === "select") {
      if (!character || !portraitId) return fail(2, "select 须给 character 与 portraitId", 400);
      const library = await selectPortrait(id, auth.user.id, character, portraitId);
      return ok({ library });
    }
    if (op === "delete") {
      if (!portraitId) return fail(2, "delete 须给 portraitId", 400);
      return ok(await deletePortrait(id, auth.user.id, portraitId));
    }
    if (op === "suggest") {
      // AI 建议切换：只从已有图库选，manual 优先不覆盖
      if (!character) return fail(2, "suggest 须给 character", 400);
      const { suggestPortraitSwitch } = await import("@/lib/portrait/store");
      const result = await suggestPortraitSwitch(id, auth.user.id, character, {
        outfit: typeof body.outfit === "string" ? body.outfit : undefined,
        expression: typeof body.expression === "string" ? body.expression : undefined,
        state: typeof body.state === "string" ? body.state : undefined,
      });
      return ok(result);
    }
    return fail(2, `不认识的 op：${op || "(空)"}（只认 select / delete / suggest）`, 400);
  } catch (err) {
    if (err instanceof PortraitError) return fail(err.code, err.message, err.code === 404 ? 404 : err.code === 2 ? 400 : 200);
    return failFromError(err, { code: 1, area: "POST /api/saves/:id/portraits" });
  }
}
