import { getDb } from "@/db";
import { eventLog } from "@/db/schema";
import { loadDir } from "@/engine-client/dir";
import { getSave } from "@/engine-client/saves";
import { apiUser, fail, ok } from "@/lib/api";
import { and, asc, eq } from "drizzle-orm";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * GET /api/saves/:id/annals：起居注（SPEC §4.8）。
 *
 * 权威来源是 `log.md` 原文——`event_log` 表只是它的索引，两者可能不一致
 * （历史档导入时 `res` 为空）。所以这里**以 log.md 的行序与文本为准**，
 * 用 `event_log` 补 `res`（完整结算 JSON）与 `kind`。
 *
 * 筛选：`kind`（旨意/空旬/人事/参数/撤销）、`q`（搜正文）、`from`/`to`（回合）。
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

  const dir = await loadDir(getDb(), id);
  const log = dir["log.md"]?.toString("utf8") ?? "";
  const lines = log.split("\n").filter((l) => l.trim().length > 0 && !l.startsWith("#"));

  const db = getDb();
  const indexed = await db
    .select()
    .from(eventLog)
    .where(and(eq(eventLog.saveId, id)))
    .orderBy(asc(eventLog.seq));
  const bySeq = new Map(indexed.map((r) => [r.seq, r]));

  const items = lines.map((line, i) => {
    const rec = bySeq.get(i + 1);
    const turnMatch = /R(\d+)/.exec(line);
    return {
      seq: i + 1,
      turn: turnMatch ? Number(turnMatch[1]) : (rec?.turn ?? null),
      line,
      kind: rec?.kind ?? inferKind(line),
      res: rec?.res ?? null,
    };
  });

  const filtered = items.filter((it) => {
    if (kind && it.kind !== kind) return false;
    if (q && !it.line.includes(q)) return false;
    if (Number.isFinite(from) && from > 0 && (it.turn ?? 0) < from) return false;
    if (Number.isFinite(to) && to > 0 && (it.turn ?? 0) > to) return false;
    return true;
  });

  // 导出：Markdown 与 JSON（§4.8）。format=md 时原样交回 log.md 片段。
  const format = url.searchParams.get("format");
  if (format === "md") {
    const body = "# X朝 模拟 · 起居注\n\n" + filtered.map((it) => it.line).join("\n") + "\n";
    return new Response(body, {
      headers: {
        "content-type": "text/markdown; charset=utf-8",
        "content-disposition": `attachment; filename="annals-${id}.md"`,
        "cache-control": "no-store",
      },
    });
  }
  if (format === "json") {
    return new Response(JSON.stringify(filtered, null, 1), {
      headers: {
        "content-type": "application/json; charset=utf-8",
        "content-disposition": `attachment; filename="annals-${id}.json"`,
        "cache-control": "no-store",
      },
    });
  }

  return ok({ total: items.length, items: filtered });
}

/** 没有索引行时，从正文猜一个类别（只为筛选器可用，不作权威）。 */
function inferKind(line: string): string {
  if (line.includes("撤销")) return "撤销";
  if (/参数|改自|set /.test(line)) return "参数";
  if (/人事|接任|任免/.test(line)) return "人事";
  if (/空旬|时辰已到|无事/.test(line)) return "空旬";
  return "旨意";
}
