import { z } from "zod";

import { getDb } from "@/db";
import { apiUser, fail, ok } from "@/lib/api";
import { failFromError } from "@/lib/api-error";
import {
  CHAT_HISTORY_LIMIT_OPTIONS,
  CHAT_LENGTHS,
  CHAT_TONES,
  DEFAULT_CHAT_SETTINGS,
  TONE_TEMPERATURE,
  loadChatSettings,
  saveChatSettings,
  type ChatSettings,
} from "@/lib/chat/settings";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * GET／PUT /api/settings/chat
 *
 * 对话设置（SPEC §4.9）：对本账号所有存档生效。所有读写只按当前用户的
 * `user_id` 过滤（CLAUDE.md 第 4 条）；未设置时 GET 返回默认值，不插行。
 * 非法取值一律 400。
 */

const putBodySchema = z.strictObject({
  length: z.enum(CHAT_LENGTHS, { message: "篇幅只能是简短／适中／详尽" }),
  historyLimit: z.union([z.literal(12), z.literal(24), z.literal(40)], {
    message: "记忆条数只能是 12／24／40",
  }),
  tone: z.enum(CHAT_TONES, { message: "用词只能是稳重／平衡／多变" }),
});

function serialize(settings: ChatSettings) {
  return {
    ...settings,
    defaults: { ...DEFAULT_CHAT_SETTINGS },
    /** 用词档对应的温度；界面可以直接展示，模型调用也用它 */
    toneTemperature: { ...TONE_TEMPERATURE },
    options: {
      lengths: [...CHAT_LENGTHS],
      historyLimits: [...CHAT_HISTORY_LIMIT_OPTIONS],
      tones: [...CHAT_TONES],
    },
  };
}

export async function GET(): Promise<Response> {
  try {
    const auth = await apiUser();
    if ("response" in auth) return auth.response;
    const settings = await loadChatSettings(getDb(), auth.user.id);
    return ok(serialize(settings));
  } catch (error) {
    return failFromError(error, { code: 1, status: 500, area: "GET /api/settings/chat" });
  }
}

export async function PUT(request: Request): Promise<Response> {
  try {
    const auth = await apiUser();
    if ("response" in auth) return auth.response;
    const raw = await request.json().catch(() => null);
    if (raw === null || typeof raw !== "object") return fail(2, "请求体须为 JSON 对象", 400);
    const parsed = putBodySchema.safeParse(raw);
    if (!parsed.success) return fail(2, parsed.error.issues[0]?.message ?? "对话设置不合法", 400);
    const settings = await saveChatSettings({ userId: auth.user.id, settings: parsed.data as ChatSettings });
    return ok(serialize(settings));
  } catch (error) {
    return failFromError(error, { code: 1, status: 500, area: "PUT /api/settings/chat" });
  }
}
