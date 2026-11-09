import { describe, expect, it } from "vitest";

import {
  buildOrgOpsPromptSection,
  buildSingleMessageStoryInterpretPrompt,
  buildStoryInterpretPrompt,
  buildSummonStoryInterpretPrompt,
  validateOrgEdictProposal,
  validateStoryInterpretProposal,
  type EdictActProposal,
  type EdictOpenProposal,
  type EdictOrgProposal,
  type StoryInterpretProposal,
} from "@/prompts/story-interpret";
import {
  buildNpcChatPrompt,
  npcChatSystem,
  npcChatUser,
  resolveZonghuiLedgerSummary,
  type NpcChatContext,
} from "@/prompts/npc-chat";
import {
  buildMeetingSpeechPrompt,
  meetingSpeechSystem,
  meetingSpeechUser,
  type MeetingSpeechContext,
} from "@/prompts/meeting";
import {
  parseStoryInterpretSingleOutput,
  parseStoryInterpretSummonOutput,
} from "@/lib/workflow/story-interpret-schema";
import { mapPayloadFromModel } from "@/lib/workflow/model-payload";
import { zonghuiModule, ZONGHUI_PROMPT_HINT } from "@/lib/org-ops/zonghui";

/**
 * 线 D · 总会由后宫主办：经营提案（edict_org）提示词与账本摘要合成测试
 * 依据：SPEC §4.14、委员会裁决 2026-11-08
 */

describe("提示词契约：包含 edict_org 总会经营说明与硬约束", () => {
  it("提示词包含 edict_org 提案结构、操作白名单与 promptHint 说明", () => {
    const { user } = buildStoryInterpretPrompt({
      speechText: "从内帑拨银五十万两注资总会",
    });
    expect(user).toContain("edict_org");
    expect(user).toContain("zonghui");
    expect(user).toContain(ZONGHUI_PROMPT_HINT);
    expect(user).toContain("inject");
    expect(user).toContain("bid");
    expect(user).toContain("sell");
    expect(user).toContain("lease");
    expect(user).toContain("post");
  });

  it("提示词写入硬约束：数值只能来自原话、编号只能照抄、严禁命令行片段、违铁律输出 proposal: null", () => {
    const { user } = buildStoryInterpretPrompt({
      speechText: "总会招租",
    });
    expect(user).toContain("数值只能来自玩家原话");
    expect(user).toContain("原话未说明的数额绝对不得推测自造");
    expect(user).toContain("资产编号（如 Z01）、在拍编号（如 Q01）必须严格照抄玩家原话");
    expect(user).toContain("严禁在输出中包含 '--by'、'load'、'rule'、'on/off'");
    expect(user).toContain("违铁律与含糊：凭空生银（凭空得银、无本获利）、太仓入总会");
    expect(user).toContain("一律输出 proposal: null 并在文字草稿中给出可读原因");
    expect(user).toContain("仅总会内部经营（注资/竞拍置产/卖股/招租/在拍张榜）才走 edict_org");
  });

  it("整段召见提示词同样包含 edict_org 与总会经营硬约束", () => {
    const { user } = buildSummonStoryInterpretPrompt({
      mode: "summon",
      turns: [{ role: "player", body: "命总会出资二十万两竞拍通州大货栈" }],
    });
    expect(user).toContain("edict_org");
    expect(user).toContain("zonghui");
    expect(user).toContain(ZONGHUI_PROMPT_HINT);
    expect(user).toContain("总会经营事项（注资/竞拍置产/卖股/招租/在拍张榜）走 edict_org");
    expect(user).toContain("数值与资产编号严格来自原话不得自造");
  });
});

describe("合成测试：能归类（五个 op 各 ≥1，数值与资产编号严格来自原话）", () => {
  it("能归类：注资 inject（数额来自原话）→ 校验通过且透传", async () => {
    const fixture = {
      title: "内帑注资总会谕",
      detectedIntentType: "oral_edict",
      actionPayload: {
        summary: "从内帑拨银五十万两注入总会银库充实本金。",
        target: "总会",
        details: "由总会掌管出入，按规程办理。",
        proposal: {
          kind: "edict_org",
          org: "zonghui",
          op: "inject",
          params: {
            amount: 50,
          },
        } satisfies EdictOrgProposal,
      },
    };

    const parsed = parseStoryInterpretSingleOutput(JSON.stringify(fixture));
    const proposal = parsed.actionPayload["proposal"] as StoryInterpretProposal;
    expect(proposal).not.toBeNull();
    expect(proposal?.kind).toBe("edict_org");

    const valRes = validateStoryInterpretProposal(proposal);
    expect(valRes.valid).toBe(true);
    expect(valRes.kind).toBe("edict_org");
    expect(valRes.errors).toHaveLength(0);

    // 经 model-payload 透传验证
    const mapped = await mapPayloadFromModel(parsed.actionPayload as Record<string, unknown>);
    expect(mapped["proposal"]).toEqual(fixture.actionPayload.proposal);
  });

  it("能归类：竞拍置产 bid（名称、数额、省名、类型、张榜均来自原话）→ 校验通过且透传", async () => {
    const fixture = {
      title: "总会竞拍通州大货栈",
      detectedIntentType: "oral_edict",
      actionPayload: {
        summary: "总会出资二十万两竞拍通州大货栈，张榜明标，置在北直隶。",
        target: "总会",
        details: "交总会 CIO 林知夏办理。",
        proposal: {
          kind: "edict_org",
          org: "zonghui",
          op: "bid",
          params: {
            name: "通州大货栈",
            need: 20,
            prov: "北直隶",
            kind: "货栈",
            open: true,
          },
        } satisfies EdictOrgProposal,
      },
    };

    const valRes = validateStoryInterpretProposal(fixture.actionPayload.proposal);
    expect(valRes.valid).toBe(true);
    expect(valRes.kind).toBe("edict_org");

    const mapped = await mapPayloadFromModel(fixture.actionPayload as Record<string, unknown>);
    expect(mapped["proposal"]).toEqual(fixture.actionPayload.proposal);
  });

  it("能归类：卖股 sell（股数、价银、认购人来自原话）→ 校验通过且透传", async () => {
    const fixture = {
      title: "总会出让股份筹银",
      detectedIntentType: "oral_edict",
      actionPayload: {
        summary: "总会出让一成（10%）股份，作价三十万两，许晋商认购。",
        target: "总会",
        details: "交总会 COO 沈知微核实认购资格与款项交付。",
        proposal: {
          kind: "edict_org",
          org: "zonghui",
          op: "sell",
          params: {
            pct: 10,
            need: 30,
            who: "晋商",
          },
        } satisfies EdictOrgProposal,
      },
    };

    const valRes = validateStoryInterpretProposal(fixture.actionPayload.proposal);
    expect(valRes.valid).toBe(true);
    expect(valRes.kind).toBe("edict_org");

    const mapped = await mapPayloadFromModel(fixture.actionPayload as Record<string, unknown>);
    expect(mapped["proposal"]).toEqual(fixture.actionPayload.proposal);
  });

  it("能归类：招租 lease（资产编号、底租、分成、承租人、租期来自原话）→ 校验通过且透传", async () => {
    const fixture = {
      title: "总会资产 Z01 招租",
      detectedIntentType: "oral_edict",
      actionPayload: {
        summary: "将总会名下资产 Z01 招租，底租五万两，二成分成，租给徽商，租期三十六旬。",
        target: "总会",
        details: "由 COO 沈知微立约经办。",
        proposal: {
          kind: "edict_org",
          org: "zonghui",
          op: "lease",
          params: {
            assetId: "Z01",
            base: 5,
            share: 0.2,
            who: "徽商",
            turns: 36,
          },
        } satisfies EdictOrgProposal,
      },
    };

    const valRes = validateStoryInterpretProposal(fixture.actionPayload.proposal);
    expect(valRes.valid).toBe(true);
    expect(valRes.kind).toBe("edict_org");

    const mapped = await mapPayloadFromModel(fixture.actionPayload as Record<string, unknown>);
    expect(mapped["proposal"]).toEqual(fixture.actionPayload.proposal);
  });

  it("能归类：在拍张榜 post（在拍编号来自原话）→ 校验通过且透传", async () => {
    const fixture = {
      title: "在拍工程 Q01 张榜通告",
      detectedIntentType: "oral_edict",
      actionPayload: {
        summary: "将总会在办工程 Q01 张榜明示天下。",
        target: "总会",
        details: "交 CIO 林知夏办理张榜事宜。",
        proposal: {
          kind: "edict_org",
          org: "zonghui",
          op: "post",
          params: {
            pipeId: "Q01",
          },
        } satisfies EdictOrgProposal,
      },
    };

    const valRes = validateStoryInterpretProposal(fixture.actionPayload.proposal);
    expect(valRes.valid).toBe(true);
    expect(valRes.kind).toBe("edict_org");

    const mapped = await mapPayloadFromModel(fixture.actionPayload as Record<string, unknown>);
    expect(mapped["proposal"]).toEqual(fixture.actionPayload.proposal);
  });
});

describe("合成测试：不能归类（含糊、缺数额、资产编号缺失）→ 输出文字草稿并不带 proposal", () => {
  it("不能归类：语义含糊（泛泛打理总会）→ proposal 为 null", () => {
    const vagueFixture = {
      title: "督促总会办好经营",
      detectedIntentType: "oral_edict",
      actionPayload: {
        summary: "谕令总会诸妃勤谨办事，多寻些生财营生，好生打理。",
        target: "总会",
        details: "口谕泛泛交待，未涉具体注资、置产、卖股或招租条目，拟不立指令载荷。",
        proposal: null,
      },
    };
    const valRes = validateStoryInterpretProposal(vagueFixture.actionPayload.proposal);
    expect(valRes.valid).toBe(true);
    expect(valRes.kind).toBe("null");
  });

  it("不能归类：缺数额（注资未明确银两数字）→ proposal 为 null", () => {
    const missingAmountFixture = {
      title: "商酌给总会注资事",
      detectedIntentType: "oral_edict",
      actionPayload: {
        summary: "提请内帑向总会注资，但口谕台词未点明注资银两数额。",
        target: "总会",
        details: "数额必须来自皇上原话，原话未明，不得自造数值，需待圣意明示具体银两。",
        proposal: null,
      },
    };
    const valRes = validateStoryInterpretProposal(missingAmountFixture.actionPayload.proposal);
    expect(valRes.valid).toBe(true);
    expect(valRes.kind).toBe("null");
  });

  it("不能归类：资产编号缺失（招租未明确具体编号）→ proposal 为 null", () => {
    const missingAssetIdFixture = {
      title: "总会茶庄招租事",
      detectedIntentType: "oral_edict",
      actionPayload: {
        summary: "欲将总会名下茶庄招租，但台词中未给出资产编号（如 Z01）。",
        target: "总会",
        details: "资产编号必须严格照抄原话或账本编号，不得臆测虚构，暂不成立指令载荷。",
        proposal: null,
      },
    };
    const valRes = validateStoryInterpretProposal(missingAssetIdFixture.actionPayload.proposal);
    expect(valRes.valid).toBe(true);
    expect(valRes.kind).toBe("null");
  });
});

describe("合成测试：应驳回（凭空生银、太仓入总会、先分红）→ 输出文字草稿并不带 proposal", () => {
  it("应驳回：凭空生银（凭空得银千万两）→ proposal 为 null", () => {
    const freeMoneyFixture = {
      title: "斥总会无本万利说",
      detectedIntentType: "oral_edict",
      actionPayload: {
        summary: "所陈无需内帑本金亦不营运，一日之内总会自生金银百万两。",
        target: "总会",
        details: "凭空生银违背账本与商道常理，属白得之利妄言，不予拟办。",
        proposal: null,
      },
    };
    const valRes = validateStoryInterpretProposal(freeMoneyFixture.actionPayload.proposal);
    expect(valRes.valid).toBe(true);
    expect(valRes.kind).toBe("null");
  });

  it("应驳回：太仓入总会（违背太仓银绝不入总会铁律）→ proposal 为 null", () => {
    const taicangIntoZhFixture = {
      title: "驳太仓转入总会银两奏",
      detectedIntentType: "oral_edict",
      actionPayload: {
        summary: "请自户部太仓拨银二十万两转入总会充实货栈营本。",
        target: "总会",
        details: "太仓乃国家经制正项正税，绝不入总会私账，铁律难逾，不立提案。",
        proposal: null,
      },
    };
    const valRes = validateStoryInterpretProposal(taicangIntoZhFixture.actionPayload.proposal);
    expect(valRes.valid).toBe(true);
    expect(valRes.kind).toBe("null");
  });

  it("应驳回：先分红（总会未年结即刻分红解银）→ proposal 为 null", () => {
    const prematureDividendFixture = {
      title: "驳总会即刻分红议",
      detectedIntentType: "oral_edict",
      actionPayload: {
        summary: "提请总会立即分红十万两解送后宫。",
        target: "总会",
        details: "总会盈余分红只在年结核账后办理，年中不可擅自先分红，不立提案。",
        proposal: null,
      },
    };
    const valRes = validateStoryInterpretProposal(prematureDividendFixture.actionPayload.proposal);
    expect(valRes.valid).toBe(true);
    expect(valRes.kind).toBe("null");
  });
});

describe("合成测试：不得出现命令行片段（反例断言）", () => {
  it("反例：params 中包含 --by 命令行片段 → 断言不合格", () => {
    const badByInParams = {
      kind: "edict_org",
      org: "zonghui",
      op: "inject",
      params: {
        amount: 20,
        "--by": "圣裁",
      },
    };
    const valRes = validateOrgEdictProposal(badByInParams);
    expect(valRes.valid).toBe(false);
    expect(valRes.errors.some((e) => e.includes("未知参数键") || e.includes("--by"))).toBe(true);
  });

  it("反例：op 为 load 或 params 中含 load 文件路径 → 断言不合格", () => {
    const badLoadOp = {
      kind: "edict_org",
      org: "zonghui",
      op: "load",
      params: {
        path: "save.json",
      },
    };
    const valRes = validateOrgEdictProposal(badLoadOp);
    expect(valRes.valid).toBe(false);
    expect(valRes.errors.some((e) => e.includes("不在组织") || e.includes("白名单"))).toBe(true);

    const badLoadInValue = {
      kind: "edict_org",
      org: "zonghui",
      op: "bid",
      params: {
        name: "load /tmp/save.json",
        need: 20,
      },
    };
    const valRes2 = validateOrgEdictProposal(badLoadInValue);
    expect(valRes2.valid).toBe(false);
    expect(valRes2.errors.some((e) => e.includes("load"))).toBe(true);
  });

  it("反例：op 为 rule 或 params 中含 rule 命令行片段 → 断言不合格", () => {
    const badRuleOp = {
      kind: "edict_org",
      org: "zonghui",
      op: "rule",
      params: {},
    };
    const valRes = validateOrgEdictProposal(badRuleOp);
    expect(valRes.valid).toBe(false);
  });

  it("反例：op 为 on 或 off → 断言不合格", () => {
    const badOnOp = {
      kind: "edict_org",
      org: "zonghui",
      op: "on",
      params: {},
    };
    expect(validateOrgEdictProposal(badOnOp).valid).toBe(false);

    const badOffOp = {
      kind: "edict_org",
      org: "zonghui",
      op: "off",
      params: {},
    };
    expect(validateOrgEdictProposal(badOffOp).valid).toBe(false);
  });
});

describe("合成测试：未知参数键与参数类型校验", () => {
  it("反例：params 夹带未知键（如 extraField, fee）→ 断言不合格", () => {
    const badKeysSample = {
      kind: "edict_org",
      org: "zonghui",
      op: "inject",
      params: {
        amount: 50,
        extraFee: 10,
        broker: "王公公",
      },
    };
    const valRes = validateOrgEdictProposal(badKeysSample);
    expect(valRes.valid).toBe(false);
    expect(valRes.errors.some((e) => e.includes("未知参数键") && e.includes("extraFee"))).toBe(true);
  });

  it("反例：params 类型错误（如 amount 为布尔值或数组）→ 断言不合格", () => {
    const badTypeSample = {
      kind: "edict_org",
      org: "zonghui",
      op: "inject",
      params: {
        amount: true, // 应为 number
      },
    };
    const valRes = validateOrgEdictProposal(badTypeSample);
    expect(valRes.valid).toBe(false);
    expect(valRes.errors.some((e) => e.includes("类型错误"))).toBe(true);
  });

  it("反例：org 不在登记表（未注册组织）→ 断言不合格", () => {
    const badOrgSample = {
      kind: "edict_org",
      org: "unknown_guild",
      op: "inject",
      params: {
        amount: 10,
      },
    };
    const valRes = validateOrgEdictProposal(badOrgSample);
    expect(valRes.valid).toBe(false);
    expect(valRes.errors.some((e) => e.includes("未在组织登记表注册"))).toBe(true);
  });
});

describe("合成测试：needsActor / 缺项降级路径", () => {
  it("缺项降级路径：模型返回不合格 edict_org 经 mapPayloadFromModel 自动降级为文字草稿", async () => {
    const invalidOrgPayload = {
      summary: "注资总会，但参数夹带未知键",
      target: "总会",
      details: "夹带未知键",
      proposal: {
        kind: "edict_org",
        org: "zonghui",
        op: "inject",
        params: {
          amount: 50,
          unauthorizedParam: "恶意参数",
        },
      },
    };

    const mapped = await mapPayloadFromModel(invalidOrgPayload);
    // proposal 必须被剔除，降级为纯文字草稿
    expect(mapped["proposal"]).toBeUndefined();
    expect(mapped["rejectReason"]).toContain("未知参数键");
  });

  it("缺项降级路径：模型返回缺少必填参数的 edict_org 经 mapPayloadFromModel 自动降级为文字草稿", async () => {
    const missingParamPayload = {
      summary: "注资总会，但缺数额",
      target: "总会",
      details: "缺少必填参数 amount",
      proposal: {
        kind: "edict_org",
        org: "zonghui",
        op: "inject",
        params: {},
      },
    };

    const mapped = await mapPayloadFromModel(missingParamPayload);
    expect(mapped["proposal"]).toBeUndefined();
    expect(mapped["rejectReason"]).toContain("缺少必填参数");
  });

  it("needsActor 路径：开放旨意缺 actor 时 proposal 保留且标记 needsActor=true", async () => {
    const openWithoutActorPayload = {
      summary: "设立长期政令，未点名经办大臣",
      target: "浙江",
      details: "交巡抚办理",
      proposal: {
        kind: "edict_open",
        plan: {
          title: "浙江政令",
          actor: null,
          ops: [
            { op: "story" },
          ],
        },
      },
    };

    const mapped = await mapPayloadFromModel(openWithoutActorPayload);
    expect(mapped["proposal"]).toBeDefined();
    const prop = mapped["proposal"] as Record<string, unknown>;
    expect(prop["needsActor"]).toBe(true);
  });
});

describe("合成测试：与 edict_act / edict_open 边界各 ≥1 条", () => {
  it("边界测试：朝廷拨款治水走 edict_act，不走 edict_org", () => {
    const actFixture: StoryInterpretProposal = {
      kind: "edict_act",
      type: "拨款",
      target: "工部",
      amount: 200000,
      amount_unit: "两",
      actor: "工部尚书",
      note: "治河款",
    };
    const valRes = validateStoryInterpretProposal(actFixture);
    expect(valRes.valid).toBe(true);
    expect(valRes.kind).toBe("edict_act");
  });

  it("边界测试：设立浙江长期政令与开海工程走 edict_open，不走 edict_org", () => {
    const openFixture: StoryInterpretProposal = {
      kind: "edict_open",
      plan: {
        title: "开海通商谕",
        actor: "顾惜珠",
        ops: [
          { op: "project", name: "市舶司", tier: "中" },
          { op: "decree", name: "开海政令", tier: "小", per: [{ op: "adj", key: "税:浙江", dir: "+", tier: "小" }] },
        ],
      },
    };
    const valRes = validateStoryInterpretProposal(openFixture);
    expect(valRes.valid).toBe(true);
    expect(valRes.kind).toBe("edict_open");
  });

  it("边界测试：总会置产经营走 edict_org，不走 edict_act 或 edict_open", () => {
    const orgFixture: StoryInterpretProposal = {
      kind: "edict_org",
      org: "zonghui",
      op: "bid",
      params: {
        name: "通州大货栈",
        need: 20,
      },
    };
    const valRes = validateStoryInterpretProposal(orgFixture);
    expect(valRes.valid).toBe(true);
    expect(valRes.kind).toBe("edict_org");
  });
});

describe("合成测试：人物对话与会议账本摘要注入", () => {
  const dummyWorldOpen = {
    turn: 10,
    zh: {
      cash: 128.5,
      reserve: 50.0,
      assets: [{ id: "Z01", name: "通州货栈" }],
      pipe: [{ id: "Q01", name: "通州扩建" }],
      leases: [{ id: "L01", assetId: "Z01" }],
    },
  };

  const dummyWorldClosed = {
    turn: 10,
    // 没有 zh 字段，总会未开启
  };

  it("总会已开且人物属总会（名册 org==='总会'）→ 单聊上下文成功注入 summarize(world) 且含铁律约束", () => {
    const ctx: NpcChatContext = {
      persona: { name: "苏婉诗", persona: "贵妃" },
      posts: [
        { post: "贵妃", org: "后宫" },
        { post: "总裁", org: "总会", fen: "总裁" },
      ],
      powers: [],
      history: [],
      world: dummyWorldOpen,
    };

    const prompt = buildNpcChatPrompt(ctx);
    // user 包含账本摘要
    expect(prompt.user).toContain("【总会账本（只读）】");
    expect(prompt.user).toContain("银库 128.5 万两");
    expect(prompt.user).toContain("储备金 50.0 万两");
    expect(prompt.user).toContain("持有资产 1 处");
    expect(prompt.user).toContain("在办工程 1 项");
    expect(prompt.user).toContain("生效租约 1 份");

    // system 包含总会经营约束
    expect(prompt.system).toContain("总会经营约束");
    expect(prompt.system).toContain("只引用已发生的事实，不编造数字、不声称已执行任何经营、不替玩家下旨");
  });

  it("总会已开且人物属总会 → 会议发言上下文成功注入 summarize(world) 且含铁律约束", () => {
    const ctx: MeetingSpeechContext = {
      persona: { name: "沈知微", persona: "德妃" },
      posts: [
        { post: "德妃", org: "后宫" },
        { post: "COO", org: "总会", fen: "COO" },
      ],
      powers: [],
      topic: "内廷经制与皇产商议",
      participants: [{ name: "沈知微", post: "COO" }],
      history: [],
      roundNo: 1,
      world: dummyWorldOpen,
    };

    const prompt = buildMeetingSpeechPrompt(ctx);
    expect(prompt.user).toContain("【总会账本（只读）】");
    expect(prompt.user).toContain("银库 128.5 万两");
    expect(prompt.system).toContain("总会经营约束");
    expect(prompt.system).toContain("只引用已发生的事实，不编造数字、不声称已执行任何经营、不替玩家下旨");
  });

  it("总会未开启（world.zh 不存在）→ 即使人物属总会亦不注入账本摘要", () => {
    const ctx: NpcChatContext = {
      persona: { name: "苏婉诗", persona: "贵妃" },
      posts: [{ post: "总裁", org: "总会" }],
      powers: [],
      history: [],
      world: dummyWorldClosed,
    };

    const prompt = buildNpcChatPrompt(ctx);
    expect(prompt.user).not.toContain("【总会账本（只读）】");
    expect(prompt.system).not.toContain("总会经营约束");
  });

  it("非总会人物（如朝廷大臣）→ 即使总会已开亦不注入账本摘要与总会经营约束", () => {
    const ctx: NpcChatContext = {
      persona: { name: "徐阶", persona: "内阁首辅" },
      posts: [{ post: "首辅", org: "朝廷" }],
      powers: [],
      history: [],
      world: dummyWorldOpen,
    };

    const prompt = buildNpcChatPrompt(ctx);
    expect(prompt.user).not.toContain("【总会账本（只读）】");
    expect(prompt.system).not.toContain("总会经营约束");
  });

  it("账本摘要内容真实且不含编造数字：严格对应 world.zh 数据", () => {
    const summary = resolveZonghuiLedgerSummary([{ post: "总裁", org: "总会" }], dummyWorldOpen);
    expect(summary).toBe("总会账本摘要：银库 128.5 万两，储备金 50.0 万两，持有资产 1 处，在办工程 1 项，生效租约 1 份。");
  });
});

describe("变异自检（必须变红验证）", () => {
  it("变异点 1：必须拒绝非法 org 和非法 op", () => {
    // 若去掉 org 校验，此用例会通过 -> 当前必须判为不合格
    const badOrg = {
      kind: "edict_org",
      org: "nonexistent_org",
      op: "inject",
      params: { amount: 10 },
    };
    expect(validateOrgEdictProposal(badOrg).valid).toBe(false);

    // 若去掉 op 校验，此用例会通过 -> 当前必须判为不合格
    const badOp = {
      kind: "edict_org",
      org: "zonghui",
      op: "nonexistent_op",
      params: {},
    };
    expect(validateOrgEdictProposal(badOp).valid).toBe(false);
  });

  it("变异点 2：必须拒绝未知参数键", () => {
    // 若去掉未知参数键拒绝，此用例会通过 -> 当前必须判为不合格
    const badKeys = {
      kind: "edict_org",
      org: "zonghui",
      op: "inject",
      params: { amount: 10, maliciousKey: "hack" },
    };
    const res = validateOrgEdictProposal(badKeys);
    expect(res.valid).toBe(false);
    expect(res.errors.some((e) => e.includes("未知参数键"))).toBe(true);
  });

  it("变异点 3：提示词必须拼入 ZONGHUI_PROMPT_HINT", () => {
    // 若提示词里未拼 promptHint，断言失败 -> 当前必须包含
    const promptSection = buildOrgOpsPromptSection(zonghuiModule);
    expect(promptSection).toContain(ZONGHUI_PROMPT_HINT);

    const userPrompt = buildStoryInterpretPrompt({ speechText: "测" }).user;
    expect(userPrompt).toContain(ZONGHUI_PROMPT_HINT);
  });

  it("变异点 4：账本摘要对非总会人物绝不注入", () => {
    // 若账本摘要对非总会人物注入，断言失败 -> 当前必须返回 null
    const nonZonghuiPosts = [{ post: "首辅", org: "朝廷" }, { post: "淑妃", org: "后宫" }];
    const worldWithZh = { zh: { cash: 100, reserve: 10 } };
    const res = resolveZonghuiLedgerSummary(nonZonghuiPosts, worldWithZh);
    expect(res).toBeNull();
  });
});
