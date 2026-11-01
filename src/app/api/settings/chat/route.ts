import { z } from "zod";

import { getDb } from "@/db";
import { apiUser, fail, ok } from "@/lib/api";
import { failFromError } from "@/lib/api-error";
import {
  CHAT_HISTORY_LIMIT_OPTIONS,
  CHAT_LENGTHS,
  CHAT_TONES,
  DIRECTOR_EVERY_N_MAX,
  DIRECTOR_EVERY_N_MIN,
  DIRECTOR_EVERY_N_OPTIONS,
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
 *
 * PUT 的所有字段都是可选的：只传三字段的旧客户端仍然可用，服务端先读当前
 * 设置再合并保存；「导演提示」两字段（directorEnabled / directorEveryN）
 * 见 SPEC §4.9 第 1、7 条。关闭开关时保存后作废该账号未使用的提示
 * （在 `saveChatSettings` 内完成）。
 */

const DIRECTOR_EVERY_N_MESSAGE = `导演提示触发间隔只能是 ${DIRECTOR_EVERY_N_MIN}–${DIRECTOR_EVERY_N_MAX} 的整数`;

const putBodySchema = z.strictObject({
  length: z.enum(CHAT_LENGTHS, { message: "篇幅只能是简短／适中／详尽" }).optional(),
  historyLimit: z
    .union([z.literal(12), z.literal(24), z.literal(40)], {
      message: "记忆条数只能是 12／24／40",
    })
    .optional(),
  tone: z.enum(CHAT_TONES, { message: "用词只能是稳重／平衡／多变" }).optional(),
  directorEnabled: z.boolean({ message: "导演提示开关只能是开或关" }).optional(),
  directorEveryN: z
    .int({ message: DIRECTOR_EVERY_N_MESSAGE })
    .min(DIRECTOR_EVERY_N_MIN, { message: DIRECTOR_EVERY_N_MESSAGE })
    .max(DIRECTOR_EVERY_N_MAX, { message: DIRECTOR_EVERY_N_MESSAGE })
    .optional(),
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
      /** 导演提示触发间隔可选值（4–16 的整数） */
      everyN: [...DIRECTOR_EVERY_N_OPTIONS],
      everyNRange: { min: DIRECTOR_EVERY_N_MIN, max: DIRECTOR_EVERY_N_MAX },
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
    const db = getDb();
    // 字段可选：先读当前值，再把本次提交的字段合并进去（旧客户端只传三字段）。
    const current = await loadChatSettings(db, auth.user.id);
    const merged: ChatSettings = {
      length: parsed.data.length ?? current.length,
      historyLimit: parsed.data.historyLimit ?? current.historyLimit,
      tone: parsed.data.tone ?? current.tone,
      directorEnabled: parsed.data.directorEnabled ?? current.directorEnabled,
      directorEveryN: parsed.data.directorEveryN ?? current.directorEveryN,
    };
    const settings = await saveChatSettings({ userId: auth.user.id, settings: merged, db });
    return ok(serialize(settings));
  } catch (error) {
    return failFromError(error, { code: 1, status: 500, area: "PUT /api/settings/chat" });
  }
}
