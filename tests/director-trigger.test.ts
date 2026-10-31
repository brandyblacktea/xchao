import { describe, expect, it } from "vitest";

import {
  DIRECTOR_EVERY_N_DEFAULT,
  DIRECTOR_NOTE_MAX,
  type DirectorTriggerInput,
  normalizeEveryN,
  shouldRunDirector,
  validateDirectorNote,
} from "@/lib/chat/director-trigger";

/** D⑦：导演提示触发判定与输出校验（SPEC §4.9 第 1–3 条）。 */

function input(overrides: Partial<DirectorTriggerInput> = {}): DirectorTriggerInput {
  return {
    turnsSinceLast: 0,
    recentPlayerLengths: [],
    enabled: true,
    hasUnusedNote: false,
    ...overrides,
  };
}

describe("shouldRunDirector：每 N 轮", () => {
  it("未满 N 轮不触发，满 N 轮触发；默认 N=8", () => {
    expect(DIRECTOR_EVERY_N_DEFAULT).toBe(8);
    expect(shouldRunDirector(input({ turnsSinceLast: 7 }))).toBe(false);
    expect(shouldRunDirector(input({ turnsSinceLast: 8 }))).toBe(true);
  });

  it("设置范围 4–16 生效：4 与 16 是边界，3/17 回退默认 8", () => {
    expect(shouldRunDirector(input({ turnsSinceLast: 3, everyN: 4 }))).toBe(false);
    expect(shouldRunDirector(input({ turnsSinceLast: 4, everyN: 4 }))).toBe(true);
    expect(shouldRunDirector(input({ turnsSinceLast: 15, everyN: 16 }))).toBe(false);
    expect(shouldRunDirector(input({ turnsSinceLast: 16, everyN: 16 }))).toBe(true);

    expect(normalizeEveryN(3)).toBe(8);
    expect(normalizeEveryN(17)).toBe(8);
    expect(shouldRunDirector(input({ turnsSinceLast: 7, everyN: 3 }))).toBe(false);
    expect(shouldRunDirector(input({ turnsSinceLast: 8, everyN: 17 }))).toBe(true);
  });

  it("负数或非法 turnsSinceLast 按 0 处理，不会触发", () => {
    expect(shouldRunDirector(input({ turnsSinceLast: -5 }))).toBe(false);
    expect(shouldRunDirector(input({ turnsSinceLast: Number.NaN }))).toBe(false);
  });
});

describe("shouldRunDirector：连续三轮玩家回复不足 8 字", () => {
  it("最近三轮都短且已过满 3 轮 → 触发；任一轮达到 8 字 → 不触发", () => {
    expect(shouldRunDirector(input({ turnsSinceLast: 3, recentPlayerLengths: [100, 7, 7, 7] }))).toBe(true);
    expect(shouldRunDirector(input({ turnsSinceLast: 3, recentPlayerLengths: [100, 7, 7, 8] }))).toBe(false);
    expect(shouldRunDirector(input({ turnsSinceLast: 3, recentPlayerLengths: [1, 2, 3] }))).toBe(true);
  });

  it("停滞分支要求三条短消息都在上一次触发之后：turnsSinceLast 0/1/2 不触发，满 3 才触发", () => {
    const shortThree = [7, 7, 7];
    for (const turnsSinceLast of [0, 1, 2]) {
      expect(
        shouldRunDirector(input({ turnsSinceLast, recentPlayerLengths: shortThree })),
        `turnsSinceLast=${turnsSinceLast} 时不应触发停滞`,
      ).toBe(false);
    }
    expect(shouldRunDirector(input({ turnsSinceLast: 3, recentPlayerLengths: shortThree }))).toBe(true);
  });

  it("不足三轮的短消息不触发停滞", () => {
    expect(shouldRunDirector(input({ turnsSinceLast: 2, recentPlayerLengths: [] }))).toBe(false);
    expect(shouldRunDirector(input({ turnsSinceLast: 2, recentPlayerLengths: [3, 3] }))).toBe(false);
  });
});

describe("shouldRunDirector：关闭 / 已有未用提示 / 会议", () => {
  it("开关关闭一律不触发（即使满 N 轮或停滞）", () => {
    expect(shouldRunDirector(input({ enabled: false, turnsSinceLast: 100 }))).toBe(false);
    expect(shouldRunDirector(input({ enabled: false, turnsSinceLast: 3, recentPlayerLengths: [1, 1, 1] }))).toBe(false);
  });

  it("已有未使用提示一律不触发", () => {
    expect(shouldRunDirector(input({ hasUnusedNote: true, turnsSinceLast: 100 }))).toBe(false);
    expect(shouldRunDirector(input({ hasUnusedNote: true, turnsSinceLast: 3, recentPlayerLengths: [1, 1, 1] }))).toBe(false);
  });

  it("会议场景一律不触发", () => {
    expect(shouldRunDirector(input({ scene: "meeting", turnsSinceLast: 100 }))).toBe(false);
    expect(shouldRunDirector(input({ scene: "meeting", turnsSinceLast: 3, recentPlayerLengths: [1, 1, 1] }))).toBe(false);
    expect(shouldRunDirector(input({ scene: "meeting", everyN: 4, turnsSinceLast: 100 }))).toBe(false);
  });
});

describe("validateDirectorNote：超长丢弃不截断", () => {
  it("非字符串、空白、空串一律丢弃", () => {
    expect(validateDirectorNote(undefined)).toBeNull();
    expect(validateDirectorNote(null)).toBeNull();
    expect(validateDirectorNote(123)).toBeNull();
    expect(validateDirectorNote({ note: "x" })).toBeNull();
    expect(validateDirectorNote("   ")).toBeNull();
    expect(validateDirectorNote("\n\t")).toBeNull();
  });

  it("恰好 120 字保留（trim），121 字丢弃且不截断", () => {
    const exactly = "字".repeat(DIRECTOR_NOTE_MAX);
    expect(validateDirectorNote(exactly)).toBe(exactly);

    const tooLong = "字".repeat(DIRECTOR_NOTE_MAX + 1);
    const result = validateDirectorNote(tooLong);
    expect(result).toBeNull();
    expect(result).not.toBe(tooLong.slice(0, DIRECTOR_NOTE_MAX));
  });

  it("合法 note 去掉首尾空白后返回", () => {
    expect(validateDirectorNote("  下一句可以问问户部的账。  ")).toBe("下一句可以问问户部的账。");
  });
});
