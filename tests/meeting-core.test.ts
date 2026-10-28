import { describe, expect, it } from "vitest";

import {
  buildRoundQueue,
  dedupeKeys,
  isMeetingTerminal,
  parseMeetingSummary,
  roundStatusAfterGeneration,
} from "@/lib/meeting/core";

/**
 * P2-2 会议的纯逻辑。
 * 只验证名单去重、轮次队列、状态与纪要来源校验；**不涉及任何掷骰/概率**。
 */

describe("参会人与轮次队列", () => {
  it("稳定人物键去重且保留首次顺序", () => {
    expect(dedupeKeys(["c_a", "c_b", "c_a", " ", "c_c"])).toEqual(["c_a", "c_b", "c_c"]);
  });

  it("不传点名时全体 joined 依次发言", () => {
    const built = buildRoundQueue([
      { characterId: "c_a" },
      { characterId: "c_b" },
      { characterId: "c_c", status: "left" },
    ]);
    expect(built.queue).toEqual(["c_a", "c_b"]);
    expect(built.unknown).toEqual([]);
    expect(built.notJoined).toEqual([]);
  });

  it("点名重复只算一次，未知/已离开的人被拒绝", () => {
    const built = buildRoundQueue(
      [{ characterId: "c_a" }, { characterId: "c_b" }, { characterId: "c_c", status: "left" }],
      ["c_b", "c_b", "c_c", "c_x"],
    );
    expect(built.queue).toEqual(["c_b"]);
    expect(built.unknown).toEqual(["c_x"]);
    expect(built.notJoined).toEqual(["c_c"]);
  });

  it("游标走完才完成；有失败则轮次标失败", () => {
    expect(roundStatusAfterGeneration({ cursor: 1, queueLength: 3, anyFailed: false })).toBe("running");
    expect(roundStatusAfterGeneration({ cursor: 3, queueLength: 3, anyFailed: false })).toBe("done");
    expect(roundStatusAfterGeneration({ cursor: 3, queueLength: 3, anyFailed: true })).toBe("failed");
  });

  it("结束/取消后不能再续开", () => {
    expect(isMeetingTerminal("ended")).toBe(true);
    expect(isMeetingTerminal("canceled")).toBe(true);
    expect(isMeetingTerminal("active")).toBe(false);
    expect(isMeetingTerminal("paused")).toBe(false);
  });
});

describe("纪要 JSON 与来源", () => {
  const raw = JSON.stringify({
    opinions: [{ text: "应先查账", speaker: "顾惜珠", sourceMessageIds: ["m1"] }],
    disagreements: [{ text: "军饷不可再拖", topic: "军饷", sourceMessageIds: ["m2"] }],
    todos: [{ text: "核太仓", owner: "顾惜珠", sourceMessageIds: ["m1", "m2"] }],
    candidates: [{
      id: "cand_1",
      title: "先核账再拨饷",
      body: "命户部核账后另议拨饷。",
      sourceMessageIds: ["m1", "m2"],
    }],
  });

  it("意见/分歧/待办/候选分开解析，候选来源可追溯", () => {
    const parsed = parseMeetingSummary(raw, ["m1", "m2"]);
    expect(parsed.opinions).toHaveLength(1);
    expect(parsed.disagreements).toHaveLength(1);
    expect(parsed.todos).toHaveLength(1);
    expect(parsed.candidates[0]).toMatchObject({
      id: "cand_1",
      sourceMessageIds: ["m1", "m2"],
    });
  });

  it("候选没有有效来源时拒绝，不能生成无出处草稿", () => {
    const noSource = JSON.stringify({
      opinions: [], disagreements: [], todos: [],
      candidates: [{ id: "c1", title: "无来源", body: "…", sourceMessageIds: ["missing"] }],
    });
    expect(() => parseMeetingSummary(noSource, ["m1"])).toThrow(/没有可追溯的来源发言/);
  });

  it("非 JSON 或结构不合格明确报错", () => {
    expect(() => parseMeetingSummary("只有文字", ["m1"])).toThrow(/没有 JSON 对象/);
    expect(() => parseMeetingSummary('{"opinions": "x"}', ["m1"])).toThrow(/结构不合格/);
  });
});
