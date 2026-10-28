import { getSave } from "@/engine-client/saves";
import { apiUser, fail } from "@/lib/api";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * GET /api/saves/:id/stream：SSE（SPEC §4.3、§4.4「旬报流式输出」）。
 *
 * **传输无关**：结算本身是普通 POST（`/edicts`），这里只负责把「结算之后才生成的东西」
 * ——旬报、回奏——推给浏览器。工单 §1.3 要求旬报走 SSE，但**不让 SSE 承担结算**：
 * 结算放事务里同步完成，失败即回滚；旬报失败只是没旬报，不回滚结算（§5.10 末条）。
 *
 * 事件形状：
 *   event: hello   data: {saveId}
 *   event: report  data: {turn, text, src, rejected?}
 *   event: done    data: {turn}
 *
 * 心跳：每 15s 一条注释行，防中间层掐断长连接。
 * 客户端断开即停（`request.signal`）；服务端不做轮询。
 */
export async function GET(request: Request, { params }: { params: Promise<{ id: string }> }) {
  const auth = await apiUser();
  if ("response" in auth) return auth.response;

  const { id } = await params;
  const row = await getSave(auth.user.id, id);
  if (!row) return fail(1, "存档不存在", 404);

  const url = new URL(request.url);
  const sinceVersion = Number(url.searchParams.get("sinceVersion") ?? row.version);
  const encoder = new TextEncoder();

  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      const send = (event: string, data: unknown): void => {
        controller.enqueue(encoder.encode(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`));
      };

      send("hello", { saveId: id, version: sinceVersion });

      // 心跳
      const beat = setInterval(() => {
        try {
          controller.enqueue(encoder.encode(": ping\n\n"));
        } catch {
          clearInterval(beat);
        }
      }, 15_000);

      // 客户端断开：停心跳并关流
      const close = (): void => {
        clearInterval(beat);
        try {
          controller.close();
        } catch {
          /* 已关闭 */
        }
      };
      request.signal.addEventListener("abort", close);

      // 本期（W3）只推「已生成、待播」的内容。W4 的回奏与 tick 结果从这里扩展：
      // 由写端在生成后调用同一个 send，而不是在这里轮询数据库。
      // 现阶段没有待播内容，发一条 done 让客户端不必干等。
      send("done", { version: sinceVersion });
    },
  });

  return new Response(stream, {
    headers: {
      "content-type": "text/event-stream; charset=utf-8",
      "cache-control": "no-cache, no-transform",
      connection: "keep-alive",
      // 关掉 Nginx 一类反代的缓冲，否则 SSE 会被攒着不发
      "x-accel-buffering": "no",
    },
  });
}
