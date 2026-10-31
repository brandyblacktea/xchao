import { and, asc, desc, eq, gt, sql } from "drizzle-orm";

import { getDb } from "@/db";
import { eventLog } from "@/db/schema";
import { getSave } from "@/engine-client/saves";
import { apiUser, fail } from "@/lib/api";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
/** 长连接：给足时间（旬报生成可能花掉十几秒）。 */
export const maxDuration = 60;

/**
 * GET /api/saves/:id/stream?after=<seq>：SSE（SPEC §4.3「旬报流式输出」、§4.4）。
 *
 * **结算不走 SSE。** 下旨是 POST /edicts，同步在事务里完成；旬报是**结算之后**才生成的，
 * 生成失败也不回滚结算（§5.10 末条）。所以 SSE 的职责只有一个：把「已经落库的旬报」
 * 按序推给浏览器，而不是让 SSE 去推动游戏。
 *
 * 写端在哪：`submitEdict` 结算完会把带 `report` 的索引行写进 `event_log`。
 * 本路由**轮询 `event_log` 的新行**（`seq > after`）并推出去——这就是「写端确实产出
 * 事件」的那一半：事件源是数据库里真实存在的行，不是凭空造的占位。
 *
 * 为什么用轮询而不是内存广播：Vercel 是无状态函数，多个实例之间没有共享内存，
 * 一条 SSE 连接与生成旬报的请求**很可能不在同一个实例**上。库是唯一共同的真相。
 *
 * 事件：
 *   event: hello   data: {saveId, after, version}
 *   event: report  data: {seq, turn, text, src, rejected, logLine}
 *   event: done    data: {lastSeq}          —— 本轮已推完，可以关连接
 *   : ping                                   —— 15s 一次心跳
 *
 * 资源：心跳定时器、轮询定时器、`request.signal` 监听器在**关流时一并清掉**；
 * 客户端断开（关标签页）即刻停，不靠超时。最多连 45s 后主动收尾（比 maxDuration 短一点，
 * 好让 `done` 能发出去而不是被平台掐断）。
 */
const POLL_MS = 1200;
const MAX_LIFE_MS = 45_000;

export async function GET(request: Request, { params }: { params: Promise<{ id: string }> }) {
  const auth = await apiUser();
  if ("response" in auth) return auth.response;

  const { id } = await params;
  const row = await getSave(auth.user.id, id);
  if (!row) return fail(1, "存档不存在", 404);

  // 从哪一条之后开始推。
  // - 客户端带了 `after`（上次看到的 seq）：从那儿接着推；
  // - 没带：从**当前最新**开始，只推之后新产生的行。
  //   （不能默认 0：那样一连上就把整个朝代的旬报全部重放一遍，
  //    面板会先刷出一堆旧旬报，看起来像"又下了一次旨"。）
  const url = new URL(request.url);
  const db = getDb();
  const [latest] = await db
    .select({ seq: eventLog.seq })
    .from(eventLog)
    .where(eq(eventLog.saveId, id))
    .orderBy(desc(eventLog.seq))
    .limit(1);
  const newest = latest?.seq ?? 0;
  const afterParam = url.searchParams.get("after");
  // 注意 `Number("")` 是 0——空串必须当成"没带"，否则 `?after=` 会把整个朝代的旬报重放一遍
  const afterNum = afterParam !== null && afterParam.trim() !== "" ? Number(afterParam) : Number.NaN;
  let cursor = Number.isFinite(afterNum) && afterNum >= 0 ? afterNum : newest;

  const encoder = new TextEncoder();
  let closed = false;
  let beat: ReturnType<typeof setInterval> | undefined;
  let poll: ReturnType<typeof setInterval> | undefined;
  let life: ReturnType<typeof setTimeout> | undefined;

  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      const write = (chunk: string): boolean => {
        if (closed) return false;
        try {
          controller.enqueue(encoder.encode(chunk));
          return true;
        } catch {
          cleanup();
          return false;
        }
      };
      const send = (event: string, data: unknown): boolean =>
        write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);

      /** 关流并清掉所有定时器与监听器——断线、正常结束、异常都走这里。 */
      const cleanup = (): void => {
        if (closed) return;
        closed = true;
        if (beat) clearInterval(beat);
        if (poll) clearInterval(poll);
        if (life) clearTimeout(life);
        request.signal.removeEventListener("abort", cleanup);
        try {
          controller.close();
        } catch {
          /* 已关闭 */
        }
      };

      request.signal.addEventListener("abort", cleanup);

      if (!send("hello", { saveId: id, after: cursor, version: row.version })) return;

      // 心跳：防中间层掐断长连接
      beat = setInterval(() => write(": ping\n\n"), 15_000);

      // 轮询新行：写端把旬报写进 event_log，这里读出来推给客户端
      poll = setInterval(() => {
        void (async () => {
          if (closed) return;
          try {
            // 只取推送需要的列：游标过滤下推到 SQL，且不把 `res` 结算 JSON 整段拖出来，
            // 只取「是否非空」的布尔（它足够决定这行值不值得推）。
            const fresh = await db
              .select({
                seq: eventLog.seq,
                turn: eventLog.turn,
                report: eventLog.report,
                reportSrc: eventLog.reportSrc,
                line: eventLog.line,
                hasRes: sql<boolean>`(${eventLog.res} is not null)`,
              })
              .from(eventLog)
              .where(and(eq(eventLog.saveId, id), gt(eventLog.seq, cursor)))
              .orderBy(asc(eventLog.seq));
            for (const r of fresh) {
              // 只有带旬报或结算的行才值得推；参数改动之类推一条空的没意义
              if (!r.report && !r.hasRes) continue;
              const ok = send("report", {
                seq: r.seq,
                turn: r.turn,
                text: r.report ?? "",
                src: r.reportSrc ?? "none",
                logLine: r.line,
              });
              if (!ok) return;
              cursor = r.seq;
            }
            if (fresh.length > 0 && fresh.every((r) => r.report !== null)) {
              // 拿到旬报就算这一轮推完了；客户端可以关连接
              send("done", { lastSeq: cursor });
              cleanup();
            }
          } catch {
            // 查询失败不该把连接打断，下一轮再试
          }
        })();
      }, POLL_MS);

      // 上限收尾：主动发 done 再关，好过被平台硬掐（客户端会以为断线）
      life = setTimeout(() => {
        send("done", { lastSeq: cursor, timedOut: true });
        cleanup();
      }, MAX_LIFE_MS);
    },
    cancel() {
      // 客户端主动断开（关标签页、切页）
      if (beat) clearInterval(beat);
      if (poll) clearInterval(poll);
      if (life) clearTimeout(life);
      closed = true;
    },
  });

  return new Response(stream, {
    headers: {
      "content-type": "text/event-stream; charset=utf-8",
      "cache-control": "no-cache, no-transform",
      connection: "keep-alive",
      "x-accel-buffering": "no",
    },
  });
}
