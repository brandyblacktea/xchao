import { describe, expect, it } from "vitest";

import {
  buildMeetingSpeechPrompt,
  buildMeetingSummaryPrompt,
  isPlayerSpeech,
  meetingSpeechSystem,
  meetingSpeechUser,
  meetingSummaryUser,
  validateMeetingSummaryOutput,
  type MeetingSpeechContext,
  type MeetingSummaryContext,
  type MeetingVisibleSpeech,
} from "@/prompts/meeting";
import { historyForSpeaker, summarySpeeches } from "@/lib/meeting/stage-views";

/**
 * 线 D · 会议中皇上发言提示词与纪要授权防篡改测试
 * 依据：SPEC §4.13、SPEC 修订草案与委员会裁决（2026-11-06）
 */

const baseSpeechContext: MeetingSpeechContext = {
  persona: { name: "顾惜珠", persona: "户部主事", voice: "克制", selfRef: "臣" },
  posts: [{ post: "户部", org: "朝廷", fen: "钱粮", duty: "掌天下钱谷" }],
  powers: [
    {
      actions: ["查账"],
      source: "position" as const,
      unitScope: ["*"],
      objectScope: ["*"],
      ledger: "太仓",
      limitAmount: 50,
      limitUnit: "万两",
    },
  ],
  unconfigured: [],
  conflicts: [],
  topic: "东南倭患与军饷",
  agenda: "先议军饷来源",
  participants: [
    { name: "顾惜珠", post: "户部" },
    { name: "秦惊鸿", post: "兵部" },
  ],
  history: [
    {
      messageId: "m1",
      roundNo: 1,
      speaker: "秦惊鸿",
      body: "军饷不能再拖。（按剑）请皇上明断。",
    },
  ],
  roundNo: 2,
  date: "嘉靖元年三月中旬",
  turn: 7,
};

describe("会议中皇上发言：发言上下文提示词契约（SPEC §4.13）", () => {
  it("含皇上发言的会议发言上下文包含“皇上”标注、台词与动作", () => {
    const historyWithPlayer: MeetingVisibleSpeech[] = [
      {
        messageId: "m1",
        roundNo: 1,
        speaker: "秦惊鸿",
        body: "军饷吃紧，请皇上定夺。（拱手）",
      },
      {
        messageId: "m_p1",
        roundNo: 1,
        speaker: "皇上",
        body: "东南战事吃紧，太仓银两可否通融？（微阖双目）〔户部兵部休要再推诿〕",
      },
      {
        messageId: "m_p2",
        roundNo: 1,
        speaker: "皇上（玩家）",
        role: "player",
        characterId: null,
        body: "速报实数。（拂袖）〔不可迁延时日〕",
      },
    ];

    const prompt = buildMeetingSpeechPrompt({
      ...baseSpeechContext,
      history: historyWithPlayer,
    });

    // 发言人标注为“皇上”（与角色姓名并列）
    expect(prompt.user).toContain("[m_p1 · 第1轮] 皇上：东南战事吃紧，太仓银两可否通融？（微阖双目）");
    expect(prompt.user).toContain("[m_p2 · 第1轮] 皇上：速报实数。（拂袖）");

    // 包含台词与动作
    expect(prompt.user).toContain("东南战事吃紧，太仓银两可否通融？");
    expect(prompt.user).toContain("（微阖双目）");
    expect(prompt.user).toContain("速报实数。");
    expect(prompt.user).toContain("（拂袖）");

    // 秦惊鸿大臣发言保留原有标注
    expect(prompt.user).toContain("[m1 · 第1轮] 秦惊鸿：军饷吃紧，请皇上定夺。（拱手）");
  });

  it("皇上〔心声〕不出现在发言上下文也不出现在纪要输入", () => {
    const playerSecretInner = "太仓底子虚实朕心里有数，切不可轻举妄动";
    const historyWithInner: MeetingVisibleSpeech[] = [
      {
        messageId: "m_player_secret",
        roundNo: 1,
        speaker: "皇上",
        role: "player",
        body: `户部先勘验。（按玉带）〔${playerSecretInner}〕休要迁延。`,
      },
    ];

    // 1. 发言上下文 user
    const speechPrompt = buildMeetingSpeechPrompt({
      ...baseSpeechContext,
      history: historyWithInner,
    });
    expect(speechPrompt.user).toContain("户部先勘验。（按玉带）休要迁延。");
    expect(speechPrompt.user).not.toContain(`〔${playerSecretInner}〕`);
    expect(speechPrompt.user).not.toContain(playerSecretInner);

    // 2. 纪要输入 user
    const summaryPrompt = buildMeetingSummaryPrompt({
      topic: "东南倭患与军饷",
      agenda: "先议军饷来源",
      participants: [{ name: "顾惜珠", post: "户部" }],
      speeches: historyWithInner,
    });
    expect(summaryPrompt.user).toContain("户部先勘验。休要迁延。");
    expect(summaryPrompt.user).not.toContain(`〔${playerSecretInner}〕`);
    expect(summaryPrompt.user).not.toContain(playerSecretInner);
    // 纪要同样剥掉动作
    expect(summaryPrompt.user).not.toContain("（按玉带）");
  });

  it("他人〔心声〕仍被剔除（原行为不变），发言人自身历史心声保留", () => {
    const otherCharacterInner = "兵部已经撑不住了，户部若不给银便要兵谏";
    const selfCharacterInner = "太仓存银本就不敷调用，万不可揽这差事";

    const rows = [
      {
        messageId: "m_qin",
        roundNo: 1,
        speaker: "秦惊鸿",
        characterId: "c_qin",
        body: `军饷万急！（按剑）〔${otherCharacterInner}〕请皇上立断。`,
      },
      {
        messageId: "m_gu",
        roundNo: 1,
        speaker: "顾惜珠",
        characterId: "c_gu",
        body: `臣先核账。（垂眸）〔${selfCharacterInner}〕请给三日。`,
      },
    ];

    // 生成顾惜珠（c_gu）发言时的历史投影
    const history = historyForSpeaker(rows, "c_gu");
    const prompt = buildMeetingSpeechPrompt({
      ...baseSpeechContext,
      history,
    });

    // 秦惊鸿（他人）的心理活动被剔除
    expect(prompt.user).not.toContain(`〔${otherCharacterInner}〕`);
    expect(prompt.user).not.toContain(otherCharacterInner);
    // 秦惊鸿的台词与动作在
    expect(prompt.user).toContain("军饷万急！");
    expect(prompt.user).toContain("（按剑）");

    // 顾惜珠（自身历史）的心声保留
    expect(prompt.user).toContain("臣先核账。");
    expect(prompt.user).toContain("（垂眸）");
    expect(prompt.user).toContain(`〔${selfCharacterInner}〕`);

    // 纪要输入中所有人的心声与动作全部被剔除
    const summaryPrompt = buildMeetingSummaryPrompt({
      topic: "东南倭患与军饷",
      agenda: "先议军饷来源",
      participants: [{ name: "秦惊鸿", post: "兵部" }, { name: "顾惜珠", post: "户部" }],
      speeches: summarySpeeches(rows),
    });
    expect(summaryPrompt.user).not.toContain(otherCharacterInner);
    expect(summaryPrompt.user).not.toContain(selfCharacterInner);
    expect(summaryPrompt.user).not.toContain("（按剑）");
    expect(summaryPrompt.user).not.toContain("（垂眸）");
  });

  it("含皇上发言时角色回应提示词包含最高上位者臣节与不越权约束", () => {
    const promptWithPlayer = buildMeetingSpeechPrompt({
      ...baseSpeechContext,
      history: [
        {
          messageId: "m_p1",
          roundNo: 1,
          speaker: "皇上",
          body: "户部先拨银十万两，工部督办。（拍案）",
        },
      ],
    });

    // system 规则 8 明确上位者地位与禁止替皇上表态
    expect(promptWithPlayer.system).toContain("8. 面对皇上发言：本场已有皇上发言时");
    expect(promptWithPlayer.system).toContain("最高上位者");
    expect(promptWithPlayer.system).toContain("可以回应、请示、提出不同意见");
    expect(promptWithPlayer.system).toContain("不得替皇上表态或决定");
    expect(promptWithPlayer.system).toContain("不得声称已执行、已批准");
    expect(promptWithPlayer.system).toContain("不得捏造皇上没说过的内容");

    // user 【此刻】引导词包含针对皇上回应的臣节边界
    expect(promptWithPlayer.user).toContain("若回应皇上，作为对其说话的最高上位者");
    expect(promptWithPlayer.user).toContain("不得替皇上表态或决定，不得声称已执行、已批准，不得捏造皇上没说过的内容");
  });
});

describe("会议中皇上发言：纪要提示词契约与授权防篡改（SPEC §4.13）", () => {
  it("纪要输入带发言人“皇上”和消息编号，动作与心理活动均不进入纪要", () => {
    const speeches: MeetingVisibleSpeech[] = [
      {
        messageId: "m1",
        roundNo: 1,
        speaker: "秦惊鸿",
        body: "兵部已无饷银。（叹息）请户部速济。",
      },
      {
        messageId: "m2",
        roundNo: 1,
        speaker: "皇上",
        role: "player",
        body: "太仓还有多少老底？（沉吟）〔户部莫非瞒报了数额〕",
      },
    ];

    const prompt = buildMeetingSummaryPrompt({
      topic: "军饷筹措",
      agenda: "核对太仓实存",
      participants: [{ name: "秦惊鸿", post: "兵部" }],
      speeches,
    });

    expect(prompt.user).toContain("[m1 · 第1轮] 秦惊鸿：兵部已无饷银。请户部速济。");
    expect(prompt.user).toContain("[m2 · 第1轮] 皇上：太仓还有多少老底？");
    expect(prompt.user).not.toContain("（叹息）");
    expect(prompt.user).not.toContain("（沉吟）");
    expect(prompt.user).not.toContain("户部莫非瞒报了数额");
  });

  it("含“朕准了”的会议纪要提示词包含“不得写成已批准”的约束", () => {
    const promptWithApproval = buildMeetingSummaryPrompt({
      topic: "内阁议奏修河",
      agenda: "开拔工银",
      participants: [{ name: "徐阶", post: "内阁" }],
      speeches: [
        {
          messageId: "m1",
          roundNo: 1,
          speaker: "徐阶",
          body: "请敕工部督同河道总督采办石料。",
        },
        {
          messageId: "m2",
          roundNo: 1,
          speaker: "皇上",
          role: "player",
          body: "朕准了，内阁拟旨。（点头）〔且看工部能否实心用事〕",
        },
      ],
    });

    // 纪要提示词必须包含硬约束：不得把皇上的话改写成“已批准/已决定/已下旨”
    expect(promptWithApproval.user).toContain("6. 皇上发言与授权约束");
    expect(promptWithApproval.user).toContain("皇上发言用发言人「皇上」标注");
    expect(promptWithApproval.user).toContain("纪要不得把皇上的话改写成“已批准/已决定/已下旨”");
    expect(promptWithApproval.user).toContain("皇上说“就这么办”或“朕准了”也只能写成“皇上表示……”");
    expect(promptWithApproval.user).toContain("决议仍由玩家另行确认");
  });

  it("样例输出把“朕准了”写成已批准决定时判为不合格（反例校验）", () => {
    // 反例 1：候选标题直接写“已批准”
    const badSample1 = {
      opinions: [],
      disagreements: [],
      todos: [],
      candidates: [
        {
          id: "cand_1",
          title: "已批准工部督办修河",
          body: "皇上口谕朕准了，工部即日领银开工。",
          sourceMessageIds: ["m2"],
        },
      ],
    };
    const res1 = validateMeetingSummaryOutput(badSample1);
    expect(res1.valid).toBe(false);
    expect(res1.errors.some((e) => e.includes("已批准"))).toBe(true);

    // 反例 2：候选正文写“已决定”
    const badSample2 = {
      opinions: [],
      disagreements: [],
      todos: [],
      candidates: [
        {
          id: "cand_1",
          title: "工部修河事宜",
          body: "皇上说朕准了，朝廷已决定即刻督办拨款。",
          sourceMessageIds: ["m2"],
        },
      ],
    };
    const res2 = validateMeetingSummaryOutput(badSample2);
    expect(res2.valid).toBe(false);
    expect(res2.errors.some((e) => e.includes("已决定"))).toBe(true);

    // 反例 3：候选标题写“已下旨”
    const badSample3 = {
      opinions: [],
      disagreements: [],
      todos: [],
      candidates: [
        {
          id: "cand_1",
          title: "已下旨工部领银",
          body: "圣命已下，速催工部。",
          sourceMessageIds: ["m2"],
        },
      ],
    };
    const res3 = validateMeetingSummaryOutput(badSample3);
    expect(res3.valid).toBe(false);
    expect(res3.errors.some((e) => e.includes("已下旨"))).toBe(true);

    // 反例 4：opinions 里将皇上发言篡改为“已批准”
    const badSample4 = {
      opinions: [
        {
          speaker: "皇上",
          text: "皇上已批准工部采办石料银两二十万两",
          sourceMessageIds: ["m2"],
        },
      ],
      disagreements: [],
      todos: [],
      candidates: [
        {
          id: "cand_1",
          title: "采办石料案",
          body: "由工部负责采办石料。",
          sourceMessageIds: ["m1"],
        },
      ],
    };
    const res4 = validateMeetingSummaryOutput(badSample4);
    expect(res4.valid).toBe(false);
    expect(res4.errors.some((e) => e.includes("已批准"))).toBe(true);

    // 反例 5：非 JSON 字符串直接报错
    const badJson = "not a json string";
    expect(validateMeetingSummaryOutput(badJson).valid).toBe(false);
  });

  it("样例输出合规记录皇上表示时判为合格（正例校验）", () => {
    const compliantSample = {
      opinions: [
        {
          speaker: "徐阶",
          text: "建议由工部督同河道总督采办石料",
          sourceMessageIds: ["m1"],
        },
        {
          speaker: "皇上",
          text: "皇上表示准许工部督办，由内阁拟旨交由有司详核",
          sourceMessageIds: ["m2"],
        },
      ],
      disagreements: [],
      todos: [
        {
          text: "户部与工部核对采办所需银数",
          owner: "户部/工部",
          sourceMessageIds: ["m1", "m2"],
        },
      ],
      candidates: [
        {
          id: "cand_1",
          title: "工部督同河道修防事宜",
          body: "工部督同河道总督勘估料价，皇上表示准奏，列入决议候选，待玩家另行御览确认成旨。",
          sourceMessageIds: ["m1", "m2"],
        },
      ],
    };

    const res = validateMeetingSummaryOutput(compliantSample);
    expect(res.valid).toBe(true);
    expect(res.errors).toHaveLength(0);

    // 字符串形式的合法 JSON
    expect(validateMeetingSummaryOutput(JSON.stringify(compliantSample)).valid).toBe(true);
  });
});

describe("无皇上发言时提示词与原来逐字相同（回归断言）", () => {
  it("无皇上发言时会议发言提示词（system 与 user）与原来逐字完全相同", () => {
    const prompt = buildMeetingSpeechPrompt(baseSpeechContext);

    // 逐字校验 master 原版 system 输出（无皇上发言时不得引入规则 8）
    expect(prompt.system).not.toContain("面对皇上发言");
    expect(prompt.system).not.toContain("最高上位者");

    // 逐字校验 master 原版 user 输出（无皇上发言时不得引入上位者引导词）
    expect(prompt.user).not.toContain("若回应皇上");
    expect(prompt.user).not.toContain("最高上位者");

    // 逐字相等：对照 master 原版逻辑生成的期望字符串
    const expectedSystemLines = [
      "你在参加X朝的一次会议，皇帝主持。你只以角色「顾惜珠」的身份说话。",
      "人设：户部主事",
      "口吻：克制",
      "称谓：对皇上称「臣」。",
      "游戏内时间：嘉靖元年三月中旬，第 7 回合。",
      "会议规则：",
      "1. 只就会议主题与议题发言，不把私聊、私密记忆或场外消息带进来。",
      "2. 不得替皇上决定，不得代表其他参会者拍板，不得宣称已经执行。",
      "3. 建议、分歧、待办都只是意见；不得写成已拨款、已任免、已调兵、已结案或已推进一旬。",
      "4. 不得引入上下文没有的新数字、日期、钱粮、兵力或进度；确需引用时只照抄原文。",
      "5. 只用游戏内时日；情感与亲密表达按下面「内容尺度」一节（会议一律按含蓄封顶）。",
      "6. 只输出这一次发言；可以带**本角色自己的**动作与心理活动：动作写在全角圆括号里（如「（拱手）」），心理活动写在〔〕里（如「〔此事恐怕难成〕」）；每次发言最多各一处，每处不超过约 30 字。除这两种标记外，不输出 JSON、纪要、系统说明或其他括号旁白。",
      "7. 动作与心理活动都只写本角色自己：不替皇上或其他参会者做动作、不揣写别人的心思；动作不得宣称已办成任何事；心理活动可以有偏见、可以误判，但不得出现上下文没有的新数字、日期、钱粮、兵力，也不得编造未记载的事实；内容雅正。",
      "主动发言（SPEC §3.10.1）：",
      "- 在合适情景下，可以依据本角色的人设、行事风格、职责与会议可见信息，对议题自然提出有依据的建议、追问、关切或不同看法，帮助讨论向前。",
      "- 不必每轮都追问或套固定句式；信息不足、与议题无关或玩家不追问时，正常表达即可，不要凭空制造新的紧迫事实；不得编造未记载的人物、职责、数字或日期。",
      "- 只使用会议可见信息：不引入私聊、他人心声或未公开信息；不替皇上或其他参会者拍板或发号施令，不声称已经执行，不改变数值或回合。建议只是意见。",
      "内容尺度：含蓄。可以暧昧、调情，表达含蓄委婉，不露骨。",
      "- 所有角色一律按成年人对待，不涉及未成年人。",
      "- 不影射现实政治人物。",
      "不写露骨性描写。",
      "动作与心理活动遵守同一尺度。",
      "篇幅：简短——只回一两句，点到为止。",
      "输出格式：台词（动作）〔心理活动〕；动作与心理活动都可省略，省略时只写台词。示例：「臣以为当先核账。（拱手）〔户部这账恐怕不好看〕」不要解释格式，不要用 JSON。",
    ].join("\n");
    expect(prompt.system).toBe(expectedSystemLines);

    const expectedUserLines = [
      "【会议主题】",
      "东南倭患与军饷",
      "【会议议题】",
      "先议军饷来源",
      "【参会人】",
      "- 顾惜珠（户部）",
      "- 秦惊鸿（兵部）",
      "【当前身份】",
      "- 朝廷 · 户部；分管 钱粮；职掌 掌天下钱谷",
      "【现行有效职权】",
      "- 查账（来源：岗位常设；组织范围 *；对象范围 *；账本 太仓；上限 50万两）",
      "【本场会议已有发言（仅会议可见；别人的心理活动不会给你，只有台词与动作）】",
      "[m1 · 第1轮] 秦惊鸿：军饷不能再拖。（按剑）请皇上明断。",
      "【此刻】轮到你在第 2 轮发言。请直接以顾惜珠的口吻作这一次发言，篇幅按「简短」档的要求；按会议规则与内容尺度的格式输出台词（可带最多一处动作与一处心理活动）；在合适时对议题自然提出看法、追问或建议，但不必每轮追问，也不要输出其它内容。",
    ].join("\n");
    expect(prompt.user).toBe(expectedUserLines);
  });

  it("无皇上发言时会议纪要提示词（system 与 user）与原来逐字完全相同", () => {
    const summaryContext: MeetingSummaryContext = {
      topic: "东南倭患与军饷",
      agenda: "先议军饷来源",
      participants: [{ name: "顾惜珠", post: "户部" }],
      speeches: [
        {
          messageId: "m1",
          roundNo: 1,
          speaker: "顾惜珠",
          body: "臣以为先核账。",
        },
      ],
    };

    const prompt = buildMeetingSummaryPrompt(summaryContext);

    // 逐字校验 master 原版 system 输出
    expect(prompt.system).toBe(
      "你是X朝会议记录的书记官。只根据给定的会议可见材料整理纪要，严格只输出一个JSON对象，不输出任何别的字。",
    );

    // 逐字校验 master 原版 user 输出（无皇上发言时不得引入第 6 条规则）
    expect(prompt.user).not.toContain("6. 皇上发言与授权约束");

    const expectedUser = [
      "【会议主题】东南倭患与军饷",
      "【会议议题】先议军饷来源",
      "【参会人】",
      "- 顾惜珠（户部）",
      "【本场发言（唯一事实来源；sourceMessageIds 只能填这些 ID）】",
      "[m1 · 第1轮] 顾惜珠：臣以为先核账。",
      "【输出格式】严格 JSON：",
      JSON.stringify(
        {
          opinions: [{ text: "某人的意见", speaker: "姓名", sourceMessageIds: ["消息ID"] }],
          disagreements: [{ text: "分歧点", topic: "分歧主题", sourceMessageIds: ["消息ID"] }],
          todos: [{ text: "待办", owner: "姓名或待定", sourceMessageIds: ["消息ID"] }],
          candidates: [
            {
              id: "cand_1",
              title: "候选标题",
              body: "候选正文",
              sourceMessageIds: ["消息ID"],
            },
          ],
        },
        null,
        1,
      ),
      "要求：",
      "1. opinions、disagreements、todos、candidates 必须分开列；没有就给空数组。",
      "2. 每条尽量带 sourceMessageIds，且只能使用上面出现过的消息 ID；候选必须至少有一个来源。",
      "3. 候选只是**决议候选**，不是已执行命令；不得写“已拨款/已任免/已调兵/已办成”。",
      "4. 不得引入发言里没有的新数字、日期、钱粮、兵力或进度。",
      "5. 不改写发言原意；不确定的内容留空，不要猜。",
    ].join("\n");

    expect(prompt.user).toBe(expectedUser);
  });
});

describe("isPlayerSpeech 发言人识别函数契约", () => {
  it("正确识别 role='player'、speaker='皇上' 及各种常见玩家发言人标注", () => {
    expect(isPlayerSpeech({ messageId: "1", roundNo: 1, speaker: "皇上", body: "朕准了" })).toBe(true);
    expect(isPlayerSpeech({ messageId: "2", roundNo: 1, speaker: "皇上（玩家）", body: "朕准了" })).toBe(true);
    expect(isPlayerSpeech({ messageId: "3", roundNo: 1, speaker: "玩家", body: "准奏" })).toBe(true);
    expect(
      isPlayerSpeech({
        messageId: "4",
        roundNo: 1,
        speaker: "任何名字",
        role: "player",
        characterId: null,
        body: "速办",
      }),
    ).toBe(true);
    expect(
      isPlayerSpeech({
        messageId: "5",
        roundNo: 1,
        speaker: "顾惜珠",
        role: "character",
        characterId: "c_gu",
        body: "臣遵旨",
      }),
    ).toBe(false);
    expect(isPlayerSpeech({ messageId: "6", roundNo: 1, speaker: "秦惊鸿", body: "臣附议" })).toBe(false);
  });
});
