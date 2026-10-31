import { asc, eq } from "drizzle-orm";

import { getDb } from "@/db";
import { eventLog } from "@/db/schema";
import { loadFiles } from "@/engine-client/dir";
import { getSave } from "@/engine-client/saves";
import { apiUser, fail, ok } from "@/lib/api";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * GET /api/saves/:id/annals：起居注（SPEC §4.8）。
 *
 * 权威来源是 `log.md` 原文——`event_log` 表只是它的索引，可能比它**少行**
 * （历史档导入、以及撤销：`sim.py:cmd_undo` 自己往 log.md 追加一行「↩ 撤销」，
 * 却不经过我们的写索引那一步）。
 *
 * **所以不能按行号配索引。** 原先的做法是「log 第 i 行 ↔ event_log 第 i 行」，
 * 两次下旨 → 撤销 → 再下旨这样走一遍就错位了：撤销那行没有索引行，于是
 * 第 4 行（新旨意）被配上了第 3 条索引（上一道旨意），结算 JSON、旬报、展开、
 * 导出全部串到别人的账上。单看代码很像对，只有走过撤销才露。
 *
 * 现在的配法：**按行文匹配**。索引行与 log 行各自按追加顺序排列，用两个游标
 * 顺次找「下一条与当前索引行完全相同的 log 行」；找到就配，找不到就说明这条索引
 * 对应的行已不在 log 里（不该发生，但不必崩），跳过该索引行。重复行按先后消费，
 * 不会互相顶替。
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

export interface AnnalsItem {
  seq: number;
  turn: number | null;
  line: string;
  kind: string;
  res: unknown;
  edictText?: string | null;
  report?: string | null;
  reportSrc?: string | null;
  /** 该行是否被后来的撤销作废（撤销会回退世界，但 log 行留作记录） */
  voided?: boolean;
}

type LogRow = {
  seq: number;
  turn: number;
  kind: string;
  line: string;
  res: unknown;
  edictText: string | null;
  report: string | null;
  reportSrc: string | null;
  voided: boolean;
};

/**
 * 把（有序的）索引行配到（有序的）log 行上，**按行文**，不按行号。
 *
 * 两个游标扫一遍即 O(n)。log 里没有索引的那些行（撤销行、历史导入行）各自成一条，
 * 结算 JSON 为 null——**宁可空着，也不能张冠李戴**。
 */
export function pairByText(lines: string[], rows: LogRow[]): AnnalsItem[] {
  const out: AnnalsItem[] = [];
  let cursor = 0;

  for (const line of lines) {
    const seq = out.length + 1;
    const rec = rows[cursor];
    // 只有「当前游标这条索引」正好等于这行时才认；不等就说明这行没有索引
    if (rec && rec.line === line) {
      out.push({
        seq,
        turn: rec.turn,
        line,
        kind: rec.kind,
        res: rec.res,
        edictText: rec.edictText,
        report: rec.report,
        reportSrc: rec.reportSrc,
        voided: rec.voided,
      });
      cursor += 1;
      continue;
    }
    out.push({
      seq,
      turn: turnOf(line),
      line,
      kind: inferKind(line),
      res: null,
      report: null,
      reportSrc: null,
    });
  }
  return out;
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

function turnOf(line: string): number | null {
  const m = /R(\d+)/.exec(line);
  if (m) return Number(m[1]);
  // 撤销行形如「- ↩ 撤销：第2回合 → 回到第1回合（…）」——记回到的那一回合
  const back = /回到第(\d+)回合/.exec(line);
  return back ? Number(back[1]) : null;
}

/** 没有索引行时，从正文猜一个类别（只为筛选器可用，不作权威）。 */
export function inferKind(line: string): string {
  if (line.includes("撤销")) return "撤销";
  if (/参数|改自|set /.test(line)) return "参数";
  if (/人事|接任|任免/.test(line)) return "人事";
  if (/空旬|时辰已到|无事/.test(line)) return "空旬";
  return "旨意";
}
