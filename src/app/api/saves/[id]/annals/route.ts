import { asc, eq } from "drizzle-orm";

import { getDb } from "@/db";
import { eventLog } from "@/db/schema";
import { loadFiles } from "@/engine-client/dir";
import { getSave } from "@/engine-client/saves";
import { apiUser, fail, ok } from "@/lib/api";
import { pairByText } from "@/lib/annals/pairing";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * GET /api/saves/:id/annals：起居注（SPEC §4.8）。
 *
 * 配对规则（按行文、不按行号，以及为什么必须这样）在 `@/lib/annals/pairing`；
 * 这里只做鉴权、取档、筛选与两种导出格式。
 *
 * 筛选：`kind`、`q`（搜正文）、`from`/`to`（回合）。导出：`format=md|json`。
 */
export async function GET(request: Request, { params }: { params: Promise<{ id: string }> }) {
  const auth = await apiUser();
  if ("response" in auth) return auth.response;

  const { id } = await params;
  const row = await getSave(auth.user.id, id);
  if (!row) return fail(1, "存档不存在", 404);

  const url = new URL(request.url);
  const kind = url.searchParams.get("kind") ?? "";
  const q = (url.searchParams.get("q") ?? "").trim();
  const from = Number(url.searchParams.get("from") ?? "");
  const to = Number(url.searchParams.get("to") ?? "");

  const db = getDb();
  const dir = await loadFiles(db, id, ["log.md"]);
  const log = dir["log.md"]?.toString("utf8") ?? "";
  const lines = log.split("\n").filter((l) => l.trim().length > 0 && !l.startsWith("#"));

  const indexed = await db
    .select()
    .from(eventLog)
    .where(eq(eventLog.saveId, id))
    .orderBy(asc(eventLog.seq));

  const items = pairByText(lines, indexed);

  const filtered = items.filter((it) => {
    if (kind && it.kind !== kind) return false;
    if (q && !it.line.includes(q)) return false;
    if (Number.isFinite(from) && from > 0 && (it.turn ?? 0) < from) return false;
    if (Number.isFinite(to) && to > 0 && (it.turn ?? 0) > to) return false;
    return true;
  });

  const format = url.searchParams.get("format");
  if (format === "md") {
    const body = "# X朝 模拟 · 起居注\n\n" + filtered.map((it) => it.line).join("\n") + "\n";
    return attachment(body, "text/markdown; charset=utf-8", `annals-${id}.md`);
  }
  if (format === "json") {
    return attachment(JSON.stringify(filtered, null, 1), "application/json; charset=utf-8", `annals-${id}.json`);
  }

  return ok({ total: items.length, items: filtered });
}

function attachment(body: string, contentType: string, filename: string): Response {
  return new Response(body, {
    headers: {
      "content-type": contentType,
      "content-disposition": `attachment; filename="${filename}"`,
      "cache-control": "no-store",
    },
  });
}
