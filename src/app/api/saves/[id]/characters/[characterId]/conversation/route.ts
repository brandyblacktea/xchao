import { apiUser, fail } from "@/lib/api";
import { chatFail, chatResult } from "@/lib/chat/http";
import { getOrCreateConversation } from "@/lib/chat/service";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * GET／POST /api/saves/:id/characters/:characterId/conversation
 *
 * 取该存档该人物的单聊会话与消息；没有就建一个。
 *
 * `characterId` 接受稳定人物 ID，也接受旧姓名（与现有
 * `/characters/[characterId]` 接口一致）。会话唯一的键由服务层归一：
 * 启用组织扩展用人物的稳定 ID，旧档用 `legacy:<姓名>`。
 *
 * GET 在这里是**幂等取或建**，不会改存档、不会推进回合；只可能新增一行会话。
 */
async function handle(
  _request: Request,
  { params }: { params: Promise<{ id: string; characterId: string }> },
): Promise<Response> {
  const auth = await apiUser();
  if ("response" in auth) return auth.response;

  const { id, characterId } = await params;
  try {
    const data = await getOrCreateConversation(id, auth.user.id, characterId);
    if (!data) return fail(1, "找不到该人物或存档", 404);
    return chatResult(data);
  } catch (error) {
    return chatFail(error);
  }
}

export async function GET(
  request: Request,
  context: { params: Promise<{ id: string; characterId: string }> },
): Promise<Response> {
  return handle(request, context);
}

export async function POST(
  request: Request,
  context: { params: Promise<{ id: string; characterId: string }> },
): Promise<Response> {
  return handle(request, context);
}
