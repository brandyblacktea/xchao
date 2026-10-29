import { apiUser, fail } from "@/lib/api";
import { chatFail, chatResult } from "@/lib/chat/http";
import { startNewSummon } from "@/lib/chat/service";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * POST /api/saves/:id/characters/:characterId/conversation/summon
 *
 * 显式「再次召见」：同一会话内召见段 +1。
 *
 * 每次召见最多 6 轮（SPEC §4.9）；满 6 轮后玩家必须显式走这里，不能自动续聊。
 * `expectedSummonNo` 用来防止双击把召见段多加一次。
 */
export async function POST(
  request: Request,
  { params }: { params: Promise<{ id: string; characterId: string }> },
): Promise<Response> {
  const auth = await apiUser();
  if ("response" in auth) return auth.response;

  let body: { expectedSummonNo?: unknown } = {};
  const raw = await request.text();
  if (raw.trim()) {
    try {
      body = JSON.parse(raw) as typeof body;
    } catch {
      return fail(2, "请求体不是合法 JSON", 400);
    }
  }
  if (
    body.expectedSummonNo !== undefined
    && (!Number.isInteger(body.expectedSummonNo) || (body.expectedSummonNo as number) < 1)
  ) {
    return fail(2, "expectedSummonNo 必须是正整数", 400);
  }

  const { id, characterId } = await params;
  try {
    const data = await startNewSummon({
      saveId: id,
      userId: auth.user.id,
      key: characterId,
      expectedSummonNo: body.expectedSummonNo as number | undefined,
    });
    return chatResult(data);
  } catch (error) {
    return chatFail(error);
  }
}
