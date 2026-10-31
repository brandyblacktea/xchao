/**
 * 单聊「导演提示」的触发判定与输出校验（SPEC §4.9「导演提示」第 1–3 条）。
 *
 * 纯函数，不查库、不调模型：
 * - 同一场单聊每满 N 轮（默认 8，范围 4–16）触发一次；
 * - 或最近连续三轮玩家的话都不足 8 字（视为停滞）立即触发；
 * - 已有未使用提示 / 开关关闭 / 会议场景 → 一律不触发。
 *
 * 注意：这是**触发时机**的纯判定；「最多一条未用提示」的最终保证由数据库
 * 部分唯一索引 + 原子取用兜底（由线 A 的迁移与服务实现，本任务不写）。
 */

import { DIRECTOR_NOTE_MAX } from "@/prompts/director";

export { DIRECTOR_NOTE_MAX };

export const DIRECTOR_EVERY_N_DEFAULT = 8;
export const DIRECTOR_EVERY_N_MIN = 4;
export const DIRECTOR_EVERY_N_MAX = 16;
/** 连续几轮玩家回复不足 8 字算停滞。 */
export const DIRECTOR_STAGNATION_ROUNDS = 3;
/** 玩家消息「不足 8 字」的阈值（严格小于 8，不含空消息）。 */
export const DIRECTOR_SHORT_MESSAGE_CHARS = 8;

export interface DirectorTriggerInput {
  /**
   * 上一次导演触发之后的**玩家轮数**（即上一轮提示产生/用完之后已经过了几轮玩家消息；
   * 尚未触发过时按本场已发生的玩家轮数计）。负数按 0 处理。
   *
   * 停滞分支要求它 >= 3：最近三条短消息必须全部发生在「上一次触发之后」，
   * 否则刚触发完的一轮会拿旧的短消息立刻再次触发、之后每轮都触发。
   */
  turnsSinceLast: number;
  /** 最近玩家消息的长度（按时间顺序，至少含最后三条） */
  recentPlayerLengths: number[];
  /** 对话设置里的「导演提示」开关（默认开） */
  enabled: boolean;
  /** 每 N 轮触发；缺省 8，非法值回退 8，合法范围 4–16 */
  everyN?: number;
  /** 当前场单聊是否已有未使用的提示 */
  hasUnusedNote: boolean;
  /** 场景；缺省单聊。会议一律不触发（SPEC §4.9 第 1 条） */
  scene?: "direct" | "meeting";
}

/** 把设置里的 N 规范化：非整数或超出 4–16 时回退默认 8。 */
export function normalizeEveryN(everyN: number | undefined): number {
  if (
    typeof everyN === "number" &&
    Number.isInteger(everyN) &&
    everyN >= DIRECTOR_EVERY_N_MIN &&
    everyN <= DIRECTOR_EVERY_N_MAX
  ) {
    return everyN;
  }
  return DIRECTOR_EVERY_N_DEFAULT;
}

/** 是否触发一次导演提示（会议/关闭/已有未用提示时一律 false）。 */
export function shouldRunDirector(input: DirectorTriggerInput): boolean {
  if (input.scene === "meeting") return false;
  if (!input.enabled) return false;
  if (input.hasUnusedNote) return false;

  const everyN = normalizeEveryN(input.everyN);
  const turnsSinceLast = Number.isFinite(input.turnsSinceLast)
    ? Math.max(0, Math.floor(input.turnsSinceLast))
    : 0;
  if (turnsSinceLast >= everyN) return true;

  const lengths = Array.isArray(input.recentPlayerLengths)
    ? input.recentPlayerLengths.filter((value): value is number => Number.isFinite(value))
    : [];
  const lastThree = lengths.slice(-DIRECTOR_STAGNATION_ROUNDS);
  return (
    turnsSinceLast >= DIRECTOR_STAGNATION_ROUNDS &&
    lastThree.length === DIRECTOR_STAGNATION_ROUNDS &&
    lastThree.every((length) => length < DIRECTOR_SHORT_MESSAGE_CHARS)
  );
}

/**
 * 校验模型返回的 note：非字符串、空白、超过 120 字一律丢弃（返回 null），
 * **不截断**。合法时返回 trim 后的文本（空字符串在生成侧视为「本次不出提示」）。
 */
export function validateDirectorNote(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const note = raw.trim();
  if (note.length === 0) return null;
  if (note.length > DIRECTOR_NOTE_MAX) return null;
  return note;
}
