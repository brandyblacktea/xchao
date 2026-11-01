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

/**
 * 会议情景主动性（SPEC §3.10.1）：鼓励合适时提出有依据的看法/追问/建议，
 * 但只使用会议可见信息、不替任何人拍板、不强制每轮追问。
 */
describe("会议情景主动性（SPEC §3.10.1）", () => {
  it("system 写入主动发言段，并保持会议可见信息边界", () => {
    const prompt = buildMeetingSpeechPrompt(speech);
    expect(prompt.system).toContain("主动发言（SPEC §3.10.1）");
    expect(prompt.system).toContain("有依据的建议、追问、关切或不同看法");
    expect(prompt.system).toContain("只使用会议可见信息");
    expect(prompt.system).toContain("不引入私聊、他人心声或未公开信息");
    expect(prompt.system).toContain("不替皇上或其他参会者拍板或发号施令");
    expect(prompt.system).toContain("不声称已经执行");
    expect(prompt.system).toContain("不改变数值或回合");
    expect(prompt.system).toContain("不得编造未记载的人物、职责、数字或日期");
    // 原有会议规则仍在，且没有新增固定追问句式。
    expect(prompt.system).toContain("只就会议主题与议题发言，不把私聊、私密记忆或场外消息带进来");
    expect(prompt.system).not.toContain("每轮都必须追问");
  });

  it("最终指令允许合适时提出看法，但不必每轮追问", () => {
    const user = buildMeetingSpeechPrompt(speech).user;
    expect(user).toContain("在合适时对议题自然提出看法、追问或建议");
    expect(user).toContain("不必每轮追问");
  });

  it("会议分歧情景：已有不同意见在可见发言里，提示词照实带入且不越权", () => {
    const divergent = buildMeetingSpeechPrompt({
      ...speech,
      history: [
        { messageId: "m1", roundNo: 1, speaker: "秦惊鸿", body: "臣以为应先调兵。" },
        { messageId: "m2", roundNo: 1, speaker: "沈清漪", body: "臣以为不可，先核账。" },
      ],
    });
    expect(divergent.user).toContain("秦惊鸿：臣以为应先调兵。");
    expect(divergent.user).toContain("沈清漪：臣以为不可，先核账。");
    expect(divergent.system).toContain("建议只是意见");
    expect(divergent.system).toContain("不替皇上或其他参会者拍板或发号施令");
    expect(divergent.system).not.toContain("导演提示");
  });

  it("信息不足/低职权时仍只表达意见，不因主动而虚构事实", () => {
    const sparse = buildMeetingSpeechPrompt({
      ...speech,
      posts: [],
      powers: [],
      history: [],
    });
    expect(sparse.user).toContain("当前没有在任岗位");
    expect(sparse.user).toContain("没有给出已确认可用的授权");
    expect(sparse.system).toContain("建议只是意见");
    expect(sparse.system).toContain("不声称已经执行");
    expect(sparse.system).toContain("不要凭空制造新的紧迫事实");
  });
});
