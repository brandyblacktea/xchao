import { describe, expect, it } from "vitest";

import {
  STORY_INTERPRET_SUMMON_SYS,
  buildSingleMessageStoryInterpretPrompt,
  buildStoryInterpretPrompt,
  buildStoryInterpretPromptForMode,
  buildSummonStoryInterpretPrompt,
  type StoryInterpretTurn,
} from "@/prompts/story-interpret";
import {
  STORY_INTERPRET_ACTION_PAYLOAD_MAX_BYTES,
  STORY_INTERPRET_ORACLE_TEXT_MAX,
  STORY_INTERPRET_TITLE_MAX,
  StoryInterpretOutputError,
  parseStoryInterpretSingleOutput,
  parseStoryInterpretSummonOutput,
} from "@/lib/workflow/story-interpret-schema";

/** T07 第三切片 P1：整段召见成谕的提示词契约与可解析 schema。 */

const fullSummon: StoryInterpretTurn[] = [
  { role: "player", body: "朕想拨银十万两赈济浙江。" },
  {
    role: "character",
    speaker: "沈清漪",
    body: "臣领旨。（躬身一揖）〔这差事怕是难办〕",
  },
  { role: "player", body: "着户部会同浙江巡抚查明灾情，务必把钱用在灾民身上。" },
  { role: "character", speaker: "沈清漪", body: "臣遵旨。" },
];

const shortReplies: StoryInterpretTurn[] = [
  { role: "player", body: "这事就交给你了。" },
  { role: "character", speaker: "沈清漪", body: "臣遵旨，这就去办。" },
];

const sufficientFixture = {
  sufficient: true,
  title: "赈济浙江灾民",
  oracleText: "拨银十万两赈济浙江灾民，着户部会同浙江巡抚查明灾情，将银两用于灾民。",
  intentType: "relief",
  actionPayload: {
    summary: "拨银十万两赈济浙江，并查明灾情。",
    target: "浙江",
    details: "户部会同浙江巡抚办理，银两专用于灾民。",
    proposal: {
      kind: "edict_act",
      type: "拨款",
      target: "浙江",
      amount: 100000,
      amount_unit: "两",
      actor: "户部",
      note: null,
    },
  },
};

const insufficientFixture = {
  sufficient: false,
  title: "",
  oracleText: "",
  intentType: "oral_edict",
  actionPayload: null,
};

describe("整段召见提示词", () => {
  it("输入按时间顺序带玩家与角色多轮台词", () => {
    const { system, user } = buildSummonStoryInterpretPrompt({ mode: "summon", turns: fullSummon });
    expect(system).toBe(STORY_INTERPRET_SUMMON_SYS);
    const playerAt = user.indexOf("皇上：朕想拨银十万两赈济浙江。");
    const charAt = user.indexOf("沈清漪：臣领旨。");
    const laterAt = user.indexOf("皇上：着户部会同浙江巡抚查明灾情");
    expect(playerAt).toBeGreaterThanOrEqual(0);
    expect(charAt).toBeGreaterThan(playerAt);
    expect(laterAt).toBeGreaterThan(charAt);
  });

  it("动作与心声不进入抽取输入", () => {
    const { user } = buildSummonStoryInterpretPrompt({ mode: "summon", turns: fullSummon });
    expect(user).not.toContain("躬身一揖");
    expect(user).not.toContain("这差事怕是难办");
    expect(user).toContain("臣领旨。");
  });

  it("输出契约包含 sufficient/title/oracleText/intentType/actionPayload 与 fail closed 规则", () => {
    const { user } = buildSummonStoryInterpretPrompt({ mode: "summon", turns: shortReplies });
    expect(user).toContain('"sufficient"');
    expect(user).toContain('"title"');
    expect(user).toContain('"oracleText"');
    expect(user).toContain('"intentType"');
    expect(user).toContain('"actionPayload"');
    expect(user).toContain("没有可辨认的具体交办");
    expect(user).toContain("sufficient: false");
    expect(user).toContain("不创建草稿");
    expect(user).toContain("严格 JSON");
    expect(user).toContain('"details": "拟办具体建议或条款"');
    expect(user).toContain("只使用上面这一整段召见");
    expect(user).toContain("导演旁白");
  });

  it("召见成谕输出示例保留 actionPayload.details 字段（R2 契约断言）", () => {
    const { user } = buildSummonStoryInterpretPrompt({ mode: "summon", turns: shortReplies });
    expect(user).toContain('"details": "拟办具体建议或条款"');
  });

  it("不接入普通聊天、会议材料或导演提示作为输入", () => {
    const { user } = buildSummonStoryInterpretPrompt({
      mode: "summon",
      turns: fullSummon,
      // 故意塞入不属于输入契约的字段：提示词只能读 turns，不能把它带进去。
      directorNote: "导演私货不应进入抽取",
      meetingMaterial: "会议私货不应进入抽取",
      otherChat: "其他会话私货不应进入抽取",
    } as never);
    expect(user).toContain("不使用其他召见段、其他会话、会议材料、导演旁白");
    expect(user).not.toContain("导演私货");
    expect(user).not.toContain("会议私货");
    expect(user).not.toContain("其他会话私货");
    expect(user).not.toContain("npc_chat");
  });

  it("整段都是动作/心声时明确无可抽取台词，交给服务端 fail closed", () => {
    const { user } = buildSummonStoryInterpretPrompt({
      mode: "summon",
      turns: [{ role: "character", speaker: "沈清漪", body: "（躬身）〔不敢多言〕" }],
    });
    expect(user).toContain("（本段没有可抽取的台词）");
    expect(user).toContain("sufficient: false");
  });
});

describe("单条 mode 与现方案 A 兼容", () => {
  it("buildSingleMessageStoryInterpretPrompt 与旧 buildStoryInterpretPrompt 逐字一致", () => {
    const oldPrompt = buildStoryInterpretPrompt({ speechText: "赏沈清漪银五十两" });
    const single = buildSingleMessageStoryInterpretPrompt({ speechText: "赏沈清漪银五十两" });
    expect(single).toEqual(oldPrompt);
    expect(single.user).toContain("detectedIntentType");
    expect(single.user).not.toContain('"sufficient"');

    // mode 分派：single_message 与 summon 各自走对应 prompt。
    expect(
      buildStoryInterpretPromptForMode({ mode: "single_message", speechText: "赏沈清漪银五十两" }),
    ).toEqual(single);
    expect(
      buildStoryInterpretPromptForMode({ mode: "summon", turns: fullSummon }).user,
    ).toContain("【整段召见");
  });
});

describe("schema：A 可直接解析", () => {
  it("多轮赈济成谕 fixture 可通过严格 schema", () => {
    const parsed = parseStoryInterpretSummonOutput(JSON.stringify(sufficientFixture));
    expect(parsed.sufficient).toBe(true);
    expect(parsed.title).toBe("赈济浙江灾民");
    expect(parsed.oracleText).toContain("拨银十万两");
    expect(parsed.intentType).toBe("relief");
    expect(parsed.actionPayload).toMatchObject({ target: "浙江" });
  });

  it("仅「去办」的 fixture 解析为 sufficient=false、无载荷，服务端不建草稿", () => {
    const parsed = parseStoryInterpretSummonOutput(JSON.stringify(insufficientFixture));
    expect(parsed.sufficient).toBe(false);
    expect(parsed.title).toBe("");
    expect(parsed.oracleText).toBe("");
    expect(parsed.actionPayload).toBeNull();
  });

  it("接受模型偶发包裹的 Markdown 代码块", () => {
    const wrapped = "```json\n" + JSON.stringify(sufficientFixture) + "\n```";
    expect(parseStoryInterpretSummonOutput(wrapped).sufficient).toBe(true);
  });

  it("非法 JSON / 缺字段 / sufficient=true 但无载荷均拒绝", () => {
    expect(() => parseStoryInterpretSummonOutput("not json")).toThrow(StoryInterpretOutputError);
    expect(() => parseStoryInterpretSummonOutput(JSON.stringify({ ...sufficientFixture, actionPayload: null }))).toThrow(
      StoryInterpretOutputError,
    );
    expect(() => parseStoryInterpretSummonOutput(JSON.stringify({ ...sufficientFixture, title: " " }))).toThrow(
      StoryInterpretOutputError,
    );
    expect(() => parseStoryInterpretSummonOutput(JSON.stringify({ ...sufficientFixture, sufficient: "true" }))).toThrow(
      StoryInterpretOutputError,
    );
  });

  it("sufficient=false 时 actionPayload 必须为 null", () => {
    expect(() =>
      parseStoryInterpretSummonOutput(
        JSON.stringify({ ...insufficientFixture, actionPayload: { summary: "不应存在" } }),
      ),
    ).toThrow(StoryInterpretOutputError);
  });

  it("标题/口谕原文超上限一律拒绝，不截断", () => {
    expect(() =>
      parseStoryInterpretSummonOutput(
        JSON.stringify({ ...sufficientFixture, title: "题".repeat(STORY_INTERPRET_TITLE_MAX + 1) }),
      ),
    ).toThrow(StoryInterpretOutputError);
    expect(() =>
      parseStoryInterpretSummonOutput(
        JSON.stringify({ ...sufficientFixture, oracleText: "字".repeat(STORY_INTERPRET_ORACLE_TEXT_MAX + 1) }),
      ),
    ).toThrow(StoryInterpretOutputError);
  });

  it("actionPayload 超大小上限拒绝；数组不是合法候选对象", () => {
    expect(() =>
      parseStoryInterpretSummonOutput(
        JSON.stringify({
          ...sufficientFixture,
          actionPayload: { summary: "x".repeat(STORY_INTERPRET_ACTION_PAYLOAD_MAX_BYTES + 1) },
        }),
      ),
    ).toThrow(StoryInterpretOutputError);
    expect(() =>
      parseStoryInterpretSummonOutput(JSON.stringify({ ...sufficientFixture, actionPayload: [] })),
    ).toThrow(StoryInterpretOutputError);
  });

  it("单条输出仍可按旧 schema 解析（detectedIntentType 兼容）", () => {
    const parsed = parseStoryInterpretSingleOutput(
      JSON.stringify({
        title: "赏沈清漪银",
        detectedIntentType: "reward",
        actionPayload: { summary: "赏银五十两", proposal: null },
      }),
    );
    expect(parsed.detectedIntentType).toBe("reward");
    expect(parsed.title).toBe("赏沈清漪银");
  });

  it("单条与召见输出均可解析包含 edict_open 提案的合法载荷", () => {
    const openFixture = {
      title: "设立浙江长期政令",
      detectedIntentType: "oral_edict",
      actionPayload: {
        summary: "免除机户杂税",
        target: "浙江",
        details: "巡抚都御史与布政司共同推行",
        proposal: {
          kind: "edict_open",
          plan: {
            title: "设立浙江长期政令",
            actor: null,
            ops: [
              {
                op: "decree",
                name: "浙江机户抚恤政令",
                tier: "中",
                per: [{ op: "adj", key: "民心:浙江", dir: "+", tier: "小" }],
              },
            ],
          },
        },
      },
    };

    const singleParsed = parseStoryInterpretSingleOutput(JSON.stringify(openFixture));
    expect(singleParsed.title).toBe("设立浙江长期政令");
    expect(singleParsed.actionPayload["proposal"]).toMatchObject({ kind: "edict_open" });

    const summonFixture = {
      sufficient: true,
      title: "设立浙江长期政令",
      oracleText: "设立浙江长期政令，免除机户杂税",
      intentType: "policy",
      actionPayload: openFixture.actionPayload,
    };
    const summonParsed = parseStoryInterpretSummonOutput(JSON.stringify(summonFixture));
    expect(summonParsed.sufficient).toBe(true);
    expect(summonParsed.actionPayload?.["proposal"]).toMatchObject({ kind: "edict_open" });
  });
});

