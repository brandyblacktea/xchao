import { after } from "next/server";

import { apiUser } from "@/lib/api";
import { generateDirectorNoteAfterReply } from "@/lib/chat/director-service";
import { chatFail, chatResult } from "@/lib/chat/http";
import { retryFailedReply } from "@/lib/chat/service";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * 给 `after()` 里生成导演提示留够时长（SPEC §4.9 第 6 条：回复结束后异步生成、
 * 不阻塞发言）。平台默认函数时长可能不够 after 里的模型调用跑完，表现为提示
 * 时有时无；这里显式放宽到 60 秒。
 */
export const maxDuration = 60;

/**
 * POST /api/saves/:id/characters/:characterId/conversation/messages/:messageId/retry
 *
 * 只重试这一条失败的角色回复：
 * - 不插入新的玩家消息，因此不占新一轮、不推进游戏回合；
 * - 已成功（done）的回复重复点重试不会再调模型；
 * - 正在生成（pending）返回 409，避免同一回复并发两次。
 */
export async function POST(
  _request: Request,
  { params }: { params: Promise<{ id: string; characterId: string; messageId: string }> },
): Promise<Response> {
  const auth = await apiUser();
  if ("response" in auth) return auth.response;

  const { id, characterId, messageId } = await params;
  try {
    const data = await retryFailedReply({
      saveId: id,
      userId: auth.user.id,
      key: characterId,
      messageId,
    });
    // 只有真的重试成功（done）才排队生成；already-done 不再触发（避免重复生成）。
    // 用 Next `after()` 在响应之后执行，失败在回调内吞掉，不影响这次重试。
    if (data.retry.status === "done") {
      after(async () => {
        try {
          await generateDirectorNoteAfterReply({
            conversationId: data.conversation.id,
            saveId: data.conversation.saveId,
            userId: auth.user.id,
            replyMessageId: data.retry.replyMessageId,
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
