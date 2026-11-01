import { after } from "next/server";

import { apiUser, fail, idempotencyKey } from "@/lib/api";
import { generateDirectorNoteAfterReply } from "@/lib/chat/director-service";
import { chatFail, chatResult } from "@/lib/chat/http";
import { sendPlayerMessage } from "@/lib/chat/service";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * 给 `after()` 里生成导演提示留够时长（SPEC §4.9 第 6 条：回复结束后异步生成、
 * 不阻塞发言）。平台默认函数时长可能不够 after 里的模型调用跑完，表现为提示
 * 时有时无；这里显式放宽到 60 秒。
 */
export const maxDuration = 60;

/**
 * POST /api/saves/:id/characters/:characterId/conversation/messages
 *
 * 发送一条玩家消息。必须带 `Idempotency-Key`：
 * - 同键同正文：回放已有消息与回复，不重复占轮次、不重复调模型；
 * - 同键不同正文：409，不覆盖旧消息。
 *
 * 模型调用不在存档行锁内；本接口不修改 `save.version`、`world.json`，
 * 也不调用 Python 引擎。
 */
export async function POST(
  request: Request,
  { params }: { params: Promise<{ id: string; characterId: string }> },
): Promise<Response> {
  const auth = await apiUser();
  if ("response" in auth) return auth.response;

  const key = idempotencyKey(request);
  if (!key) return fail(2, "写接口必须带 Idempotency-Key", 400);

  let body: { text?: unknown };
  try {
    body = (await request.json()) as typeof body;
  } catch {
    return fail(2, "请求体不是合法 JSON", 400);
  }

  const { id, characterId } = await params;
  try {
    const data = await sendPlayerMessage({
      saveId: id,
      userId: auth.user.id,
      key: characterId,
      text: typeof body.text === "string" ? body.text : "",
      idempotencyKey: key,
    });
    // 回复成功后**用 Next `after()`** 在响应之后生成导演提示（不是不等待的
    // fire-and-forget Promise：函数返回后进程可能被冻结，提示会时有时无）。
    // 失败在回调内吞掉，只影响本轮旁白，不影响这次回复。
    // 同键回放（replayed）没有产生新回复，不重复排队：避免给旧轮次补生成提示。
    if (data.send.status === "done" && !data.send.replayed) {
      after(async () => {
        try {
          await generateDirectorNoteAfterReply({
            conversationId: data.conversation.id,
            saveId: data.conversation.saveId,
            userId: auth.user.id,
            replyMessageId: data.send.replyMessageId,
          });
        } catch {
          // 导演提示生成失败：跳过本轮，不重试、不抛给请求。
        }
      });
    }
    return chatResult(data);
  } catch (error) {
    return chatFail(error);
  }
}
