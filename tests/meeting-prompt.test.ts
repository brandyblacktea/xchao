import { describe, expect, it } from "vitest";

import { buildMeetingSpeechPrompt, buildMeetingSummaryPrompt } from "@/prompts/meeting";

/** 会议发言/纪要提示词：只带会议可见材料，不把私聊或已执行结果写进去。 */
const speech = {
  persona: { name: "顾惜珠", persona: "户部主事", voice: "克制", selfRef: "臣" },
  posts: [{ post: "户部", org: "朝廷", fen: "钱粮", duty: "掌天下钱谷" }],
  powers: [{
    actions: ["查账"],
    source: "position" as const,
    unitScope: ["*"],
    objectScope: ["*"],
    ledger: "太仓",
    limitAmount: 50,
    limitUnit: "万两",
  }],
  unconfigured: [],
  conflicts: [],
  topic: "东南倭患与军饷",
  agenda: "先议军饷来源",
  participants: [{ name: "顾惜珠", post: "户部" }, { name: "秦惊鸿", post: "兵部" }],
  history: [{
    messageId: "m1",
    roundNo: 1,
    speaker: "秦惊鸿",
    body: "军饷不能再拖。",
  }],
  roundNo: 2,
  date: "嘉靖元年三月中旬",
  turn: 7,
};

describe("会议发言提示词", () => {
  it("带主题、议题、参会人、当前职权与本场历史", () => {
    const prompt = buildMeetingSpeechPrompt(speech);
    expect(prompt.system).toContain("顾惜珠");
    expect(prompt.user).toContain("东南倭患与军饷");
    expect(prompt.user).toContain("先议军饷来源");
    expect(prompt.user).toContain("秦惊鸿");
    expect(prompt.user).toContain("查账");
    expect(prompt.user).toContain("[m1 · 第1轮] 秦惊鸿：军饷不能再拖。");
    expect(prompt.user).toContain("第 2 轮");
  });

  it("发言提示词带「行事」且位于「口吻」之后；行事为空时不输出", () => {
    const withConduct = buildMeetingSpeechPrompt({
      ...speech,
      persona: { ...speech.persona, conduct: "守成，凡事请旨" },
    });
    expect(withConduct.system).toContain("行事：守成，凡事请旨");
    expect(withConduct.system.indexOf("口吻：")).toBeLessThan(withConduct.system.indexOf("行事："));
    expect(buildMeetingSpeechPrompt(speech).system).not.toContain("行事：");
  });

  it("明确只含会议可见材料，不把私聊带入，也不写死模型 ID", () => {
    const prompt = buildMeetingSpeechPrompt(speech);
    expect(prompt.system).toContain("不把私聊");
    expect(prompt.system).toContain("不得宣称已经执行");
    expect(prompt.system).not.toMatch(/gpt|deepseek|claude|gemini/i);
  });
});

describe("会议纪要提示词", () => {
  it("要求严格 JSON、四类分开、候选必须带来源，并禁止写成已执行", () => {
    const prompt = buildMeetingSummaryPrompt({
      topic: "东南倭患与军饷",
      agenda: "先议军饷来源",
      participants: [{ name: "顾惜珠", post: "户部" }],
      speeches: [{ messageId: "m1", roundNo: 1, speaker: "顾惜珠", body: "臣以为先核账。" }],
    });
    expect(prompt.system).toContain("只输出一个JSON对象");
    expect(prompt.user).toContain("opinions");
    expect(prompt.user).toContain("disagreements");
    expect(prompt.user).toContain("todos");
    expect(prompt.user).toContain("candidates");
    expect(prompt.user).toContain("m1");
    expect(prompt.user).toContain("不是已执行命令");
  });
});
