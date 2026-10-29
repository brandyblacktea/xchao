import { describe, expect, it } from "vitest";

import {
  CHAT_TEXT_MAX_LENGTH,
  SUMMON_ROUND_LIMIT,
  characterConversationKey,
  chatDraftStorageKey,
  isRoundLimitReached,
  nextRoundNo,
  normalizeChatText,
  roundState,
  sameRequestPayload,
  updateChatEntry,
} from "@/lib/chat/core";

/**
 * P2-1 单聊的纯逻辑。
 *
 * 这里刻意**没有**任何「每日 20 轮」常量或断言：
 * SPEC §4.9 说它仍是待确认草案，本期不实现每日上限。
 */

describe("每次召见 6 轮", () => {
  it("前 6 轮可以发送，第 6 轮之后必须再次召见", () => {
    expect(SUMMON_ROUND_LIMIT).toBe(6);
    for (let used = 0; used < 6; used += 1) {
      const state = roundState(1, used);
      expect(state.canSend).toBe(true);
      expect(state.mustSummonAgain).toBe(false);
      expect(state.limit).toBe(6);
    }
    const reached = roundState(1, 6);
    expect(reached.canSend).toBe(false);
    expect(reached.mustSummonAgain).toBe(true);
    expect(isRoundLimitReached(5)).toBe(false);
    expect(isRoundLimitReached(6)).toBe(true);
  });

  it("轮号从 1 开始，满 6 后仍然只给出下一轮号", () => {
    expect(nextRoundNo(0)).toBe(1);
    expect(nextRoundNo(5)).toBe(6);
    expect(nextRoundNo(6)).toBe(7);
  });

  it("召见段号与已用轮数原样带回，非法值回落到安全默认", () => {
    expect(roundState(3, 2)).toEqual({
      summonNo: 3,
      used: 2,
      limit: 6,
      canSend: true,
      mustSummonAgain: false,
    });
    expect(roundState(0, -1).summonNo).toBe(1);
    expect(roundState(0, -1).used).toBe(0);
  });
});

describe("同一人物只有一个会话键", () => {
  it("有稳定 ID 时，姓名怎么变都还是同一个键", () => {
    const a = characterConversationKey({ characterId: "c_123", name: "顾惜珠" });
    const b = characterConversationKey({ characterId: "c_123", name: "顾惜珠（改名）" });
    expect(a).toBe("c_123");
    expect(b).toBe("c_123");
  });

  it("旧档没有稳定 ID 时用 legacy 前缀，避免与真 ID 撞车", () => {
    const key = characterConversationKey({ characterId: null, name: "顾惜珠" });
    expect(key).toBe("legacy:顾惜珠");
    expect(key.startsWith("legacy:")).toBe(true);
  });
});

describe("玩家输入规范化", () => {
  it("去首尾空白，空串与超长拒绝", () => {
    expect(normalizeChatText("  臣在  ")).toBe("臣在");
    expect(normalizeChatText("   ")).toBeNull();
    expect(normalizeChatText(1)).toBeNull();
    expect(normalizeChatText("字".repeat(CHAT_TEXT_MAX_LENGTH + 1))).toBeNull();
  });
});

describe("同键载荷", () => {
  it("同指纹才算同载荷；旧数据没有指纹时按同载荷处理", () => {
    expect(sameRequestPayload("abc", "abc")).toBe(true);
    expect(sameRequestPayload("abc", "abd")).toBe(false);
    expect(sameRequestPayload(null, "abd")).toBe(true);
  });
});

describe("草稿与晚到回复按会话隔离", () => {
  it("草稿键按存档与人物分开", () => {
    expect(chatDraftStorageKey("save-1", "c_a")).toBe("xchao-chat-draft:save-1:c_a");
    expect(chatDraftStorageKey("save-1", "c_b")).not.toBe(chatDraftStorageKey("save-1", "c_a"));
    expect(chatDraftStorageKey("save-2", "c_a")).not.toBe(chatDraftStorageKey("save-1", "c_a"));
  });

  it("晚到回复只写原会话，当前会话不受影响", () => {
    const before = { A: { messages: ["旧"] }, B: { messages: ["乙"] } };
    const after = updateChatEntry(before, "A", (current) => ({ messages: [...(current?.messages ?? []), "晚到回复"] }));
    expect(after.A!.messages).toEqual(["旧", "晚到回复"]);
    expect(after.B).toEqual({ messages: ["乙"] });
    expect(before.A.messages).toEqual(["旧"]);
  });
});
