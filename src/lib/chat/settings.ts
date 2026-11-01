/**
 * 对话设置（SPEC §4.9「对话设置」，产品方 2026-10-31 确认）。
 *
 * 每个账号一行，对本账号所有存档生效；单聊与会议都读这里。
 * 只影响对话的篇幅、带多少条历史、用词语气（温度），不改任何数值、
 * 不推进回合、不调模型（温度只是调用参数）。
 *
 * 另有单聊「导演提示」开关与触发间隔（SPEC §4.9 第 1、7 条）：
 * 默认开启、每满 8 轮触发一次（4–16 可调）。关掉开关时不触发、不调模型，
 * 并把该账号所有尚未使用的提示作废（`voidUnusedDirectorNotes`）。
 *
 * 没有记录时按默认值处理（适中 / 24 / 平衡 / 导演提示开 / 8 轮），
 * **读取不写库**：不在迁移里给所有用户插行，也不因为读一次设置就产生一行。
 */

import { eq, sql } from "drizzle-orm";

import { getDb, type Db } from "@/db";
import { userChatSetting } from "@/db/schema";

import { voidUnusedDirectorNotes } from "./director-note-store";
import {
  DIRECTOR_EVERY_N_DEFAULT,
  DIRECTOR_EVERY_N_MAX,
  DIRECTOR_EVERY_N_MIN,
} from "./director-trigger";

/** 篇幅三档。 */
export const CHAT_LENGTHS = ["简短", "适中", "详尽"] as const;
export type ChatLength = (typeof CHAT_LENGTHS)[number];

/** 每次对话带最近多少条消息。 */
export const CHAT_HISTORY_LIMIT_OPTIONS = [12, 24, 40] as const;
export type ChatHistoryLimit = (typeof CHAT_HISTORY_LIMIT_OPTIONS)[number];

/** 用词三档。 */
export const CHAT_TONES = ["稳重", "平衡", "多变"] as const;
export type ChatTone = (typeof CHAT_TONES)[number];

export {
  DIRECTOR_EVERY_N_DEFAULT,
  DIRECTOR_EVERY_N_MAX,
  DIRECTOR_EVERY_N_MIN,
};

/** 触发间隔的可选值（4–16 的整数），供设置页下拉与 API options 使用。 */
export const DIRECTOR_EVERY_N_OPTIONS: readonly number[] = Object.freeze(
  Array.from(
    { length: DIRECTOR_EVERY_N_MAX - DIRECTOR_EVERY_N_MIN + 1 },
    (_, index) => DIRECTOR_EVERY_N_MIN + index,
  ),
);

export interface ChatSettings {
  length: ChatLength;
  historyLimit: ChatHistoryLimit;
  tone: ChatTone;
  /** 导演提示开关；默认开（SPEC §4.9 第 7 条） */
  directorEnabled: boolean;
  /** 导演提示触发间隔（玩家轮数）；默认 8，合法 4–16（SPEC §4.9 第 1 条） */
  directorEveryN: number;
}

/** 未设置时的默认值（与 SPEC 一致：适中 / 24 / 平衡 / 导演提示开 / 8 轮）。 */
export const DEFAULT_CHAT_SETTINGS: Readonly<ChatSettings> = Object.freeze({
  length: "适中",
  historyLimit: 24,
  tone: "平衡",
  directorEnabled: true,
  directorEveryN: DIRECTOR_EVERY_N_DEFAULT,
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

/** 导演提示触发间隔是否合法：4–16 的整数（SPEC §4.9 第 1 条）。 */
export function isDirectorEveryN(value: unknown): value is number {
  return (
    typeof value === "number" &&
    Number.isInteger(value) &&
    value >= DIRECTOR_EVERY_N_MIN &&
    value <= DIRECTOR_EVERY_N_MAX
  );
}

/** 单条设置的校验；返回第一条中文错误，全部合法返回 null。 */
export function validateChatSettings(value: Partial<ChatSettings>): string | null {
  if (value.length !== undefined && !isChatLength(value.length)) return "篇幅只能是简短／适中／详尽";
  if (value.historyLimit !== undefined && !isChatHistoryLimit(value.historyLimit)) {
    return "记忆条数只能是 12／24／40";
  }
  if (value.tone !== undefined && !isChatTone(value.tone)) return "用词只能是稳重／平衡／多变";
  if (value.directorEnabled !== undefined && typeof value.directorEnabled !== "boolean") {
    return "导演提示开关只能是开或关";
  }
  if (value.directorEveryN !== undefined && !isDirectorEveryN(value.directorEveryN)) {
    return `导演提示触发间隔只能是 ${DIRECTOR_EVERY_N_MIN}–${DIRECTOR_EVERY_N_MAX} 的整数`;
  }
  return null;
}

/** 把一行数据库记录归一为 ChatSettings；坏值逐项回退默认（读取永远可用）。 */
function normalizeRow(row: {
  length: string;
  historyLimit: number;
  tone: string;
  directorEnabled: boolean;
  directorEveryN: number;
}): ChatSettings {
  return {
    length: isChatLength(row.length) ? row.length : DEFAULT_CHAT_SETTINGS.length,
    historyLimit: isChatHistoryLimit(row.historyLimit)
      ? row.historyLimit
      : DEFAULT_CHAT_SETTINGS.historyLimit,
    tone: isChatTone(row.tone) ? row.tone : DEFAULT_CHAT_SETTINGS.tone,
    directorEnabled:
      typeof row.directorEnabled === "boolean"
        ? row.directorEnabled
        : DEFAULT_CHAT_SETTINGS.directorEnabled,
    directorEveryN: isDirectorEveryN(row.directorEveryN)
      ? row.directorEveryN
      : DEFAULT_CHAT_SETTINGS.directorEveryN,
  };
}

/** 读当前账号的对话设置；没有记录时返回默认值（不写库）。 */
export async function loadChatSettings(db: Db, userId: string): Promise<ChatSettings> {
  const [row] = await db
    .select({
      length: userChatSetting.length,
      historyLimit: userChatSetting.historyLimit,
      tone: userChatSetting.tone,
      directorEnabled: userChatSetting.directorEnabled,
      directorEveryN: userChatSetting.directorEveryN,
    })
    .from(userChatSetting)
    .where(eq(userChatSetting.userId, userId))
    .limit(1);
  if (!row) return { ...DEFAULT_CHAT_SETTINGS };
  return normalizeRow(row);
}

/**
 * 保存当前账号的对话设置（upsert，一个账号一行）。
 *
 * 调用方（API）已做取值校验；这里再兜一次，避免绕过接口写坏。
 * 关闭「导演提示」后立即作废该账号所有尚未使用的提示（SPEC §4.9 第 7 条）：
 * 作废只改 `director_note.status`，不动任何对话与世界状态。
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
      directorEnabled: input.settings.directorEnabled,
      directorEveryN: input.settings.directorEveryN,
      updatedAt: sql`date_trunc('milliseconds', now())`,
    })
    .onConflictDoUpdate({
      target: userChatSetting.userId,
      set: {
        length: input.settings.length,
        historyLimit: input.settings.historyLimit,
        tone: input.settings.tone,
        directorEnabled: input.settings.directorEnabled,
        directorEveryN: input.settings.directorEveryN,
        updatedAt: sql`date_trunc('milliseconds', now())`,
      },
    })
    .returning();
  if (!input.settings.directorEnabled) {
    await voidUnusedDirectorNotes(db, input.userId);
  }
  return normalizeRow(row!);
}
