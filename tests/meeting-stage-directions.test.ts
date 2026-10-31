import { describe, expect, it } from "vitest";

import { buildMeetingSpeechPrompt, buildMeetingSummaryPrompt } from "@/prompts/meeting";
import { historyForSpeaker, summarySpeeches } from "@/lib/meeting/stage-views";

/**
 * 会议的「动作与心理活动」（SPEC §4.9 会议款，2026-10-31 产品方追加）。
 *
 * 两条隐私规矩：
 * 1. 生成某位参会者发言时，别人的心理活动不进提示词；自己的历史心理活动保留；
 * 2. 纪要输入只含台词，动作与心理活动都不进。
 */

const participantB = {
  persona: { name: "顾惜珠", persona: "户部主事", voice: "克制", selfRef: "臣" },
  posts: [{ post: "户部", org: "朝廷", fen: "钱粮", duty: "掌天下钱谷" }],
  powers: [],
  participants: [{ name: "秦惊鸿", post: "兵部" }, { name: "顾惜珠", post: "户部" }],
  topic: "东南倭患与军饷",
  agenda: "先议军饷来源",
  roundNo: 2,
  date: "嘉靖元年三月中旬",
  turn: 7,
};

const rows = [
  {
    messageId: "m1",
    roundNo: 1,
    speaker: "秦惊鸿",
    characterId: "c_qin",
    body: "军饷不能再拖。（按剑）〔兵部已经撑不住了〕请皇上速断。",
  },
  {
    messageId: "m2",
    roundNo: 1,
    speaker: "顾惜珠",
    characterId: "c_gu",
    body: "臣先核账。（垂眸）〔太仓的账恐怕不够〕请皇上给三日。",
  },
];

describe("会议发言提示词：心声私密", () => {
  it("生成 B 的发言时，A 的台词与动作在、A 的心理活动原文不在；B 自己上一条的心理活动仍在", () => {
    const history = historyForSpeaker(rows, "c_gu");
    const prompt = buildMeetingSpeechPrompt({ ...participantB, history });

    // A 的可见部分（台词 + 动作）保留
    expect(prompt.user).toContain("军饷不能再拖。");
    expect(prompt.user).toContain("（按剑）");
    // A 的心理活动不能出现（原文与括号内文字都不行）
    expect(prompt.user).not.toContain("〔兵部已经撑不住了〕");
    expect(prompt.user).not.toContain("兵部已经撑不住了");
    // B 自己的历史发言原样保留（包括心理活动）
    expect(prompt.user).toContain("臣先核账。");
    expect(prompt.user).toContain("（垂眸）");
    expect(prompt.user).toContain("〔太仓的账恐怕不够〕");
  });

  it("提示词明确写出会议动作/心理活动的格式与约束", () => {
    const history = historyForSpeaker(rows, "c_gu");
    const prompt = buildMeetingSpeechPrompt({ ...participantB, history });
    expect(prompt.system).toContain("动作写在全角圆括号里");
    expect(prompt.system).toContain("心理活动写在〔〕里");
    expect(prompt.system).toContain("每次发言最多各一处");
    expect(prompt.system).toContain("不超过约 30 字");
    expect(prompt.system).toContain("不替皇上或其他参会者做动作");
    expect(prompt.system).toContain("不揣写别人的心思");
    expect(prompt.system).toContain("不得宣称已办成任何事");
    expect(prompt.system).toContain("输出格式：台词（动作）〔心理活动〕");
    expect(prompt.user).toContain("别人的心理活动不会给你");
    expect(prompt.user).not.toContain("只输出台词");
  });
});

describe("纪要输入：只看台词", () => {
  it("喂给书记官的发言不含任何动作与心理活动原文", () => {
    const speeches = summarySpeeches(rows);
    const prompt = buildMeetingSummaryPrompt({
      topic: "东南倭患与军饷",
      agenda: "先议军饷来源",
      participants: [{ name: "秦惊鸿", post: "兵部" }, { name: "顾惜珠", post: "户部" }],
      speeches,
    });
    expect(prompt.user).toContain("军饷不能再拖。");
    expect(prompt.user).toContain("臣先核账。");
    expect(prompt.user).not.toContain("（按剑）");
    expect(prompt.user).not.toContain("（垂眸）");
    expect(prompt.user).not.toContain("〔兵部已经撑不住了〕");
    expect(prompt.user).not.toContain("〔太仓的账恐怕不够〕");
    expect(prompt.user).not.toContain("兵部已经撑不住了");
    expect(prompt.user).not.toContain("太仓的账恐怕不够");
  });

  it("即使调用方直接传原文，纪要提示词也兜底剥掉动作与心理活动", () => {
    const prompt = buildMeetingSummaryPrompt({
      topic: "东南倭患与军饷",
      agenda: null,
      participants: [{ name: "秦惊鸿", post: "兵部" }],
      speeches: [rows[0]!],
    });
    expect(prompt.user).toContain("军饷不能再拖。");
    expect(prompt.user).not.toContain("（按剑）");
    expect(prompt.user).not.toContain("〔兵部已经撑不住了〕");
  });
});
