import { apiUser } from "@/lib/api";
import { chatFail, chatResult } from "@/lib/chat/http";
import { retryFailedReply } from "@/lib/chat/service";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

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
    return chatResult(data);
  } catch (error) {
    return chatFail(error);
  }
}
