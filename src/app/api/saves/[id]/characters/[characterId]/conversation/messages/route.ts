import { apiUser, fail, idempotencyKey } from "@/lib/api";
import { chatFail, chatResult } from "@/lib/chat/http";
import { sendPlayerMessage } from "@/lib/chat/service";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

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
    return chatResult(data);
  } catch (error) {
    return chatFail(error);
  }
}
