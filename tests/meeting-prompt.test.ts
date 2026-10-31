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

/**
 * 会议按对话设置降一档篇幅、按含蓄封顶尺度（SPEC §4.9）。
 */
describe("会议篇幅：比单聊低一档", () => {
  it("详尽→适中、适中→简短、简短不变，默认（未设置）按简短的档位文字", async () => {
    const { LENGTH_DIRECTIVES } = await import("@/prompts/npc-chat");
    const cases = [
      ["详尽", "适中"],
      ["适中", "简短"],
      ["简短", "简短"],
    ] as const;
    for (const [input, expected] of cases) {
      const prompt = buildMeetingSpeechPrompt({ ...speech, length: input });
      expect(prompt.system).toContain(LENGTH_DIRECTIVES[expected]);
      if (input !== expected) expect(prompt.system).not.toContain(LENGTH_DIRECTIVES[input]);
      expect(prompt.user).toContain(`篇幅按「${expected}」档的要求`);
    }
    const fallback = buildMeetingSpeechPrompt(speech);
    expect(fallback.system).toContain(LENGTH_DIRECTIVES["简短"]);
  });
});

describe("会议尺度：含蓄封顶", () => {
  it("亲密与自定义都降为含蓄，自定义描述不出现", () => {
    const note = "私下可以亲昵。";
    const intimate = buildMeetingSpeechPrompt({
      ...speech,
      persona: { ...speech.persona, scale: "亲密" },
    });
    expect(intimate.system).toContain("内容尺度：含蓄");
    expect(intimate.system).not.toContain("内容尺度：亲密");
    expect(intimate.system).toContain("所有角色一律按成年人对待，不涉及未成年人");

    const custom = buildMeetingSpeechPrompt({
      ...speech,
      persona: { ...speech.persona, scale: "自定义", scaleNote: note },
    });
    expect(custom.system).toContain("内容尺度：含蓄");
    expect(custom.system).not.toContain(note);
    expect(custom.system).not.toContain("【尺度说明】");
  });

  it("庄重照旧，两条底线始终存在", () => {
    const reverent = buildMeetingSpeechPrompt({
      ...speech,
      persona: { ...speech.persona, scale: "庄重" },
    });
    expect(reverent.system).toContain("内容尺度：庄重");
    expect(reverent.system).toContain("只谈公事与礼节，不涉私情，不调情");
    expect(reverent.system).toContain("不影射现实政治人物");
    expect(reverent.system).toContain("动作与心理活动遵守同一尺度");
  });
});
