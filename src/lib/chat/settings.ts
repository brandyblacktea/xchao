/**
 * 对话设置（SPEC §4.9「对话设置」，产品方 2026-10-31 确认）。
 *
 * 每个账号一行，对本账号所有存档生效；单聊与会议都读这里。
 * 只影响对话的篇幅、带多少条历史、用词语气（温度），不改任何数值、
 * 不推进回合、不调模型（温度只是调用参数）。
 *
 * 没有记录时按默认值处理（适中 / 24 / 平衡），**读取不写库**：
 * 不在迁移里给所有用户插行，也不因为读一次设置就产生一行。
 */

import { eq, sql } from "drizzle-orm";

import { getDb, type Db } from "@/db";
import { userChatSetting } from "@/db/schema";

/** 篇幅三档。 */
export const CHAT_LENGTHS = ["简短", "适中", "详尽"] as const;
export type ChatLength = (typeof CHAT_LENGTHS)[number];

/** 每次对话带最近多少条消息。 */
export const CHAT_HISTORY_LIMIT_OPTIONS = [12, 24, 40] as const;
export type ChatHistoryLimit = (typeof CHAT_HISTORY_LIMIT_OPTIONS)[number];

/** 用词三档。 */
export const CHAT_TONES = ["稳重", "平衡", "多变"] as const;
export type ChatTone = (typeof CHAT_TONES)[number];

export interface ChatSettings {
  length: ChatLength;
  historyLimit: ChatHistoryLimit;
  tone: ChatTone;
}

/** 未设置时的默认值（与 SPEC 一致：适中 / 24 / 平衡）。 */
export const DEFAULT_CHAT_SETTINGS: Readonly<ChatSettings> = Object.freeze({
  length: "适中",
  historyLimit: 24,
  tone: "平衡",
});

/** 用词档 → 调用模型的温度（只用于对话发言，纪要/解析等任务不动）。 */
export const TONE_TEMPERATURE: Readonly<Record<ChatTone, number>> = Object.freeze({
  稳重: 0.5,
  平衡: 0.7,
  多变: 0.9,
});

export function isChatLength(value: unknown): value is ChatLength {
  return typeof value === "string" && (CHAT_LENGTHS as readonly string[]).includes(value);
}

export function isChatHistoryLimit(value: unknown): value is ChatHistoryLimit {
  return typeof value === "number" && (CHAT_HISTORY_LIMIT_OPTIONS as readonly number[]).includes(value);
}

export function isChatTone(value: unknown): value is ChatTone {
  return typeof value === "string" && (CHAT_TONES as readonly string[]).includes(value);
}

/** 单条设置的校验；返回第一条中文错误，全部合法返回 null。 */
export function validateChatSettings(value: Partial<ChatSettings>): string | null {
  if (value.length !== undefined && !isChatLength(value.length)) return "篇幅只能是简短／适中／详尽";
  if (value.historyLimit !== undefined && !isChatHistoryLimit(value.historyLimit)) {
    return "记忆条数只能是 12／24／40";
  }
  if (value.tone !== undefined && !isChatTone(value.tone)) return "用词只能是稳重／平衡／多变";
  return null;
}

/** 读当前账号的对话设置；没有记录时返回默认值（不写库）。 */
export async function loadChatSettings(db: Db, userId: string): Promise<ChatSettings> {
  const [row] = await db
    .select({
      length: userChatSetting.length,
      historyLimit: userChatSetting.historyLimit,
      tone: userChatSetting.tone,
    })
    .from(userChatSetting)
    .where(eq(userChatSetting.userId, userId))
    .limit(1);
  if (!row) return { ...DEFAULT_CHAT_SETTINGS };
  return {
    length: isChatLength(row.length) ? row.length : DEFAULT_CHAT_SETTINGS.length,
    historyLimit: isChatHistoryLimit(row.historyLimit)
      ? row.historyLimit
      : DEFAULT_CHAT_SETTINGS.historyLimit,
    tone: isChatTone(row.tone) ? row.tone : DEFAULT_CHAT_SETTINGS.tone,
  };
}

/**
 * 保存当前账号的对话设置（upsert，一个账号一行）。
 *
 * 调用方（API）已做取值校验；这里再兜一次，避免绕过接口写坏。
 */
export async function saveChatSettings(input: {
  userId: string;
  settings: ChatSettings;
  db?: Db;
}): Promise<ChatSettings> {
  const invalid = validateChatSettings(input.settings);
  if (invalid) throw new Error(invalid);
  const db = input.db ?? getDb();
  const [row] = await db
    .insert(userChatSetting)
    .values({
      userId: input.userId,
      length: input.settings.length,
      historyLimit: input.settings.historyLimit,
      tone: input.settings.tone,
      updatedAt: sql`date_trunc('milliseconds', now())`,
    })
    .onConflictDoUpdate({
      target: userChatSetting.userId,
      set: {
        length: input.settings.length,
        historyLimit: input.settings.historyLimit,
        tone: input.settings.tone,
        updatedAt: sql`date_trunc('milliseconds', now())`,
      },
    })
    .returning();
  return {
    length: isChatLength(row!.length) ? row!.length : DEFAULT_CHAT_SETTINGS.length,
    historyLimit: isChatHistoryLimit(row!.historyLimit)
      ? row!.historyLimit
      : DEFAULT_CHAT_SETTINGS.historyLimit,
    tone: isChatTone(row!.tone) ? row!.tone : DEFAULT_CHAT_SETTINGS.tone,
  };
}
