/**
 * 角色单聊的纯逻辑（P2-1）。
 *
 * 这里不查库、不调模型，只放能在单测里直接验证的规则：
 * - 一次召见的轮数上限与「再次召见」判定；
 * - 会话稳定键（同一人物兼任多部门仍同一个会话）；
 * - 玩家消息的规范化与长度上限；
 * - 幂等载荷指纹的比较。
 *
 * **每日上限不在本期实现。** SPEC §4.9 的「每日 20 轮」仍是待确认草案，
 * 所以这里没有 `DAILY_LIMIT` 之类的常量，也不拿一个猜的数值充数。
 */

/** 每次召见最多 6 轮（SPEC §4.9）。 */
export const SUMMON_ROUND_LIMIT = 6;

/** 一条玩家消息的长度上限。只限制输入，不改变对话语义。 */
export const CHAT_TEXT_MAX_LENGTH = 4000;

/** 提示词里带最近多少条消息（玩家与角色都算）。 */
export const CHAT_HISTORY_LIMIT = 12;

export interface RoundState {
  summonNo: number;
  used: number;
  limit: number;
  canSend: boolean;
  mustSummonAgain: boolean;
}

/**
 * 当前召见段的轮数状态。
 *
 * `used` 是**已提交的玩家消息数**（含生成中/失败的那条）。失败的只是一条回复，
 * 重试那条回复不会再插玩家消息，所以不会多算一轮；玩家若重新发一条，就是新一轮。
 */
export function roundState(summonNo: number, used: number): RoundState {
  const safeUsed = Number.isFinite(used) && used > 0 ? Math.floor(used) : 0;
  const reached = safeUsed >= SUMMON_ROUND_LIMIT;
  return {
    summonNo: Number.isFinite(summonNo) && summonNo > 0 ? Math.floor(summonNo) : 1,
    used: safeUsed,
    limit: SUMMON_ROUND_LIMIT,
    canSend: !reached,
    mustSummonAgain: reached,
  };
}

/** 是否需要玩家先点「再次召见」。 */
export function isRoundLimitReached(used: number): boolean {
  return roundState(1, used).mustSummonAgain;
}

/** 本段下一轮的轮号（1-based）。 */
export function nextRoundNo(used: number): number {
  return Math.max(0, Math.floor(used)) + 1;
}

/**
 * 人物在会话表里的稳定键。
 *
 * 启用组织扩展的存档有稳定人物 ID；旧档没有，只能用姓名做兼容键。
 * `legacy:` 前缀让兼容键**不会与真正的稳定 ID 撞车**，也方便将来迁移时识别。
 */
export function characterConversationKey(character: {
  characterId?: string | null;
  name: string;
}): string {
  const stable = character.characterId?.trim();
  if (stable) return stable;
  return `legacy:${character.name.trim()}`;
}

/** 规范化玩家输入：去首尾空白；空串与超长都拒绝。 */
export function normalizeChatText(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const text = raw.trim();
  if (!text || text.length > CHAT_TEXT_MAX_LENGTH) return null;
  return text;
}

/**
 * 同键载荷是否一致。
 *
 * 旧数据没有指纹时返回 `true`（按同载荷处理），避免升级后把历史消息全部判成冲突。
 */
export function sameRequestPayload(
  previous: string | null | undefined,
  current: string,
): boolean {
  if (!previous) return true;
  return previous === current;
}

/**
 * 会话草稿的 storage 键：按存档 + 会话稳定键分开。
 * 切换人物时只读写对应键，不会把 A 的草稿写进 B。
 */
export function chatDraftStorageKey(saveId: string, characterKey: string): string {
  return `xchao-chat-draft:${saveId}:${characterKey}`;
}

/**
 * 只更新指定会话的缓存项。
 *
 * 晚到的模型回复用它写回**发起请求的会话键**；当前选中的若是另一个人，
 * 那份 state 不受影响。这是「不串话」的纯逻辑核心。
 */
export function updateChatEntry<T>(
  entries: Record<string, T>,
  key: string,
  update: (current: T | undefined) => T,
): Record<string, T> {
  return { ...entries, [key]: update(entries[key]) };
}
