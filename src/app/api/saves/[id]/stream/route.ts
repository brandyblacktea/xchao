import { and, asc, desc, eq, gt, sql } from "drizzle-orm";

import { hasRoute } from "@/ai/runTask";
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
 * 写端在哪：`submitEdict` 结算完会把带 `report` 的索引行写进 `event_log`（阶段二模板兜底），
 * 若配置了 `report` 模型路由，阶段三在锁外润色后会原行更新为 `report_src = 'model'`。
 * 本路由**轮询 `event_log` 的新行**（`seq > after`）并推出去，并在可能发生阶段三润色时
 * 继续监听该 `seq` 的 `template → model` 升级，避免提前 `done` 关流错过模型旬报。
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
 * 资源：心跳定时器、轮询定时器、`request.signal` 监听器在**关流（含 cancel）时一并清掉**；
 * 单连接轮询加 `inFlight` 互斥锁防止慢查询重叠打满连接池；最多连 45s 后主动收尾。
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
  // 若已配置 report 模型路由，阶段二落库的 template 旬报随后可能被阶段三升级为 model 旬报
  const expectModelUpgrade = await hasRoute("report");

  const encoder = new TextEncoder();
  let closed = false;
  let polling = false;
  let pendingUpgrade: { seq: number; report: string | null } | null = null;
  let beat: ReturnType<typeof setInterval> | undefined;
  let poll: ReturnType<typeof setInterval> | undefined;
  let life: ReturnType<typeof setTimeout> | undefined;
  let closeStream: ((closeController: boolean) => void) | null = null;

  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      const cleanup = (closeController = true): void => {
        if (closed) return;
        closed = true;
        if (beat) clearInterval(beat);
        if (poll) clearInterval(poll);
        if (life) clearTimeout(life);
        request.signal.removeEventListener("abort", onAbort);
        if (closeController) {
          try {
            controller.close();
          } catch {
            /* 已关闭 */
          }
        }
      };
      const onAbort = (): void => cleanup(true);
      closeStream = cleanup;

      const write = (chunk: string): boolean => {
        if (closed) return false;
        try {
          controller.enqueue(encoder.encode(chunk));
          return true;
        } catch {
          cleanup(true);
          return false;
        }
      };
      const send = (event: string, data: unknown): boolean =>
        write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);

      request.signal.addEventListener("abort", onAbort);
      if (request.signal.aborted) {
        cleanup(true);
        return;
      }

      if (!send("hello", { saveId: id, after: cursor, version: row.version })) return;

      // 心跳：防中间层掐断长连接
      beat = setInterval(() => write(": ping\n\n"), 15_000);

      // 轮询新行：写端把旬报写进 event_log，这里读出来推给客户端（inFlight 互斥防止慢查重叠）
      poll = setInterval(() => {
        if (closed || polling) return;
        polling = true;
        void (async () => {
          try {
            // 1. 若上一轮已推出阶段二模板旬报，继续检查该 seq 是否已被阶段三升级为模型旬报
            if (pendingUpgrade !== null) {
              const [upgraded] = await db
                .select({
                  seq: eventLog.seq,
                  turn: eventLog.turn,
                  report: eventLog.report,
                  reportSrc: eventLog.reportSrc,
                  line: eventLog.line,
                })
                .from(eventLog)
                .where(and(eq(eventLog.saveId, id), eq(eventLog.seq, pendingUpgrade.seq)))
                .limit(1);
              if (
                upgraded &&
                (upgraded.reportSrc === "model" || upgraded.report !== pendingUpgrade.report)
              ) {
                const ok = send("report", {
                  seq: upgraded.seq,
                  turn: upgraded.turn,
                  text: upgraded.report ?? "",
                  src: upgraded.reportSrc ?? "model",
                  logLine: upgraded.line,
                });
                if (!ok) return;
                pendingUpgrade = null;
                send("done", { lastSeq: cursor });
                cleanup(true);
                return;
              }
            }

            // 2. 只取推送需要的列：游标过滤下推到 SQL，不拉整段 `res` 结算 JSON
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

            let lastTemplate: { seq: number; report: string | null } | null = null;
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
              if (r.report !== null && r.reportSrc === "template") {
                lastTemplate = { seq: r.seq, report: r.report };
              }
            }

            if (fresh.length > 0 && fresh.every((r) => r.report !== null)) {
              if (expectModelUpgrade && lastTemplate !== null) {
                // 已配置模型路由：先推模板旬报供即时展示，但保留流等待阶段三润色成 model 旬报
                pendingUpgrade = lastTemplate;
              } else {
                // 拿到最终旬报即可收尾关流
                send("done", { lastSeq: cursor });
                cleanup(true);
              }
            }
          } catch {
            // 查询失败不该把连接打断，下一轮再试
          } finally {
            polling = false;
          }
        })();
      }, POLL_MS);

      // 上限收尾：主动发 done 再关，好过被平台硬掐（客户端会以为断线）
      life = setTimeout(() => {
        send("done", { lastSeq: cursor, timedOut: true });
        cleanup(true);
      }, MAX_LIFE_MS);
    },
    cancel() {
      // 客户端主动断开（关标签页、切页）：与 abort 共用清理逻辑，一并移除 signal 监听器
      if (closeStream) {
        closeStream(false);
      } else {
        if (beat) clearInterval(beat);
        if (poll) clearInterval(poll);
        if (life) clearTimeout(life);
        closed = true;
      }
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
