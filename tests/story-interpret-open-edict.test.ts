import { describe, expect, it } from "vitest";

import {
  buildSingleMessageStoryInterpretPrompt,
  buildStoryInterpretPrompt,
  buildSummonStoryInterpretPrompt,
  validateOpenEdictPlan,
  validateStoryInterpretProposal,
  type EdictActProposal,
  type EdictOpenProposal,
  type StoryInterpretProposal,
} from "@/prompts/story-interpret";
import {
  parseStoryInterpretSingleOutput,
  parseStoryInterpretSummonOutput,
} from "@/lib/workflow/story-interpret-schema";

/**
 * 线 D · 会议成旨与口谕 story-interpret 提示词：开放旨意 (edict_open) 合成测试
 * 依据：SPEC §2.12、方案 §2.2 与裁决
 */

describe("会议成旨与口谕 story-interpret 提示词契约", () => {
  it("提示词包含 edict_open 提案结构、原语集合与档位说明", () => {
    const { user } = buildStoryInterpretPrompt({
      speechText: "设立浙江长期政令，免除机户杂税，整饬吏治",
    });
    expect(user).toContain("edict_open");
    expect(user).toContain("plan");
    expect(user).toContain("spend/adj/project/decree/favor/story");
    expect(user).toContain("小/中/大/极");
  });

  it("提示词写入硬约束：无数值字段、spend 的 amt 严禁写（走拨款）、含糊/违铁律/白得之利/世外之事不带 proposal", () => {
    const { user } = buildStoryInterpretPrompt({
      speechText: "设长期政令抚恤机户",
    });
    expect(user).toContain("只给原语与档位，不写任何数值、价格、金额字段");
    expect(user).toContain("不要写 amt，数额走拨款");
    expect(user).toContain("太仓/内帑/太仓粮/总会");
    expect(user).toContain("选总会时以当前存档是否开启总会及引擎预览为准");
    expect(user).not.toContain("太仓/内帑/太仓粮/兵");
    expect(user).toContain("决议含糊、违铁律、白得之利、世外之事时不要硬凑 plan");
    expect(user).toContain("输出文字草稿并不带 proposal");
    expect(user).toContain("拨款/赏赐/查案仍走原 edict_act");
  });

  it("整段召见提示词同样写入 edict_open 原语与硬约束契约", () => {
    const { user } = buildSummonStoryInterpretPrompt({
      mode: "summon",
      turns: [{ role: "player", body: "设立浙江长期政令，抚恤机户" }],
    });
    expect(user).toContain("edict_open");
    expect(user).toContain("spend/adj/project/decree/favor/story");
    expect(user).toContain("只给原语与档位，不写任何数值、价格、金额字段");
    expect(user).toContain("spend 的 src 仅限 太仓/内帑/太仓粮/总会");
    expect(user).toContain("选总会时以当前存档是否开启总会及引擎预览为准");
    expect(user).toContain("且不要写 amt，数额走拨款");
    expect(user).toContain("决议含糊、违铁律、白得之利、世外之事时不要硬凑 plan，输出文字草稿并不带 proposal");
  });
});

describe("合成测试：能归类（拨款）→ edict_act 不变", () => {
  it("能归类（拨款）→ edict_act 不变", () => {
    const fixture = {
      title: "拨太仓银治黄河",
      detectedIntentType: "relief",
      actionPayload: {
        summary: "拨太仓银二十万两交工部修治黄河决口。",
        target: "工部",
        details: "工部即刻督同河道总督采办物料起工。",
        proposal: {
          kind: "edict_act",
          type: "拨款",
          target: "工部",
          amount: 200000,
          amount_unit: "两",
          actor: "工部",
          note: null,
        } satisfies EdictActProposal,
      },
    };

    const parsed = parseStoryInterpretSingleOutput(JSON.stringify(fixture));
    expect(parsed.title).toBe("拨太仓银治黄河");
    const proposal = parsed.actionPayload["proposal"] as StoryInterpretProposal;
    expect(proposal).not.toBeNull();
    expect(proposal?.kind).toBe("edict_act");
    if (proposal && proposal.kind === "edict_act") {
      expect(proposal.type).toBe("拨款");
      expect(proposal.amount).toBe(200000);
      expect(proposal.amount_unit).toBe("两");
      expect(proposal.actor).toBe("工部");
    }

    const valRes = validateStoryInterpretProposal(proposal);
    expect(valRes.valid).toBe(true);
    expect(valRes.kind).toBe("edict_act");
    expect(valRes.errors).toHaveLength(0);
  });

  it("能归类（赏赐与查案）→ edict_act 结构保持不变", () => {
    const rewardFixture = {
      title: "赏沈清漪银",
      detectedIntentType: "reward",
      actionPayload: {
        summary: "赏沈清漪银五十两。",
        target: "沈清漪",
        details: "内侍传旨赏给。",
        proposal: {
          kind: "edict_act",
          type: "赏赐",
          target: "沈清漪",
          amount: 50,
          amount_unit: "两",
          actor: null,
          note: null,
        } satisfies EdictActProposal,
      },
    };
    const valReward = validateStoryInterpretProposal(rewardFixture.actionPayload.proposal);
    expect(valReward.valid).toBe(true);
    expect(valReward.kind).toBe("edict_act");

    const censureFixture = {
      title: "查织造亏空",
      detectedIntentType: "censure",
      actionPayload: {
        summary: "命锦衣卫查勘江南织造库亏空。",
        target: "锦衣卫",
        details: "彻查底账，具本回奏。",
        proposal: {
          kind: "edict_act",
          type: "查案",
          target: "江南织造库",
          amount: null,
          amount_unit: null,
          actor: "锦衣卫",
          note: null,
        } satisfies EdictActProposal,
      },
    };
    const valCensure = validateStoryInterpretProposal(censureFixture.actionPayload.proposal);
    expect(valCensure.valid).toBe(true);
    expect(valCensure.kind).toBe("edict_act");
  });
});

describe("合成测试：不能归类的政策（如“设立浙江长期政令”）→ edict_open 且无数值字段", () => {
  it("不能归类的政策（如“设立浙江长期政令”）→ edict_open 且无数值字段", () => {
    const fixture = {
      title: "设立浙江长期政令",
      detectedIntentType: "oral_edict",
      actionPayload: {
        summary: "设立浙江长期政令，免除机户杂税，安抚丝织机户，整饬吏治。",
        target: "浙江",
        details: "巡抚都御史与布政司共同推行，定期汇奏民风与课税情形。",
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
                per: [
                  {
                    op: "adj",
                    key: "民心:浙江",
                    dir: "+",
                    tier: "小",
                  },
                ],
              },
            ],
          },
        } satisfies EdictOpenProposal,
      },
    };

    const parsed = parseStoryInterpretSingleOutput(JSON.stringify(fixture));
    expect(parsed.title).toBe("设立浙江长期政令");
    const proposal = parsed.actionPayload["proposal"] as StoryInterpretProposal;
    expect(proposal).not.toBeNull();
    expect(proposal?.kind).toBe("edict_open");

    const planRes = validateOpenEdictPlan(proposal && proposal.kind === "edict_open" ? proposal.plan : null);
    expect(planRes.valid).toBe(true);
    expect(planRes.errors).toHaveLength(0);

    const valRes = validateStoryInterpretProposal(proposal);
    expect(valRes.valid).toBe(true);
    expect(valRes.kind).toBe("edict_open");

    // 递归严密校验无数值字段
    assertNoNumericFields(proposal);
  });

  it("开海等复合开放政策 → edict_open 纯原语与档位（无数值字段）", () => {
    const fixture = {
      title: "开海通商谕",
      detectedIntentType: "oral_edict",
      actionPayload: {
        summary: "开海禁，许浙闽通商，建市舶司，由顾惜珠主办。",
        target: "浙江",
        details: "整饬港埠抽分，兼防倭患，由内阁协同参酌。",
        proposal: {
          kind: "edict_open",
          plan: {
            title: "开海通商谕",
            actor: "顾惜珠",
            ops: [
              { op: "project", name: "市舶司", kind: "工程", tier: "中" },
              {
                op: "decree",
                name: "开海通商",
                tier: "中",
                per: [{ op: "adj", key: "税:浙江", dir: "+", tier: "小" }],
              },
              { op: "adj", key: "倭寇", dir: "+", tier: "小" },
              { op: "favor", who: "内阁", dir: "-", tier: "小" },
            ],
          },
        } satisfies EdictOpenProposal,
      },
    };

    const valRes = validateStoryInterpretProposal(fixture.actionPayload.proposal);
    expect(valRes.valid).toBe(true);
    expect(valRes.kind).toBe("edict_open");
    assertNoNumericFields(fixture.actionPayload.proposal);
  });

  it("spend 原语：只写 { op: 'spend', src }，src 仅限 太仓/内帑/太仓粮/总会，不要写 amt（或为 null）", () => {
    // 纯原语用例（无 amt）
    const pureSpend = {
      kind: "edict_open",
      plan: {
        title: "选秀谕",
        actor: null,
        ops: [
          { op: "spend", src: "内帑" },
          { op: "story" },
        ],
      },
    };
    expect(validateStoryInterpretProposal(pureSpend).valid).toBe(true);
    assertNoNumericFields(pureSpend);

    // amt 为 null 亦可兼容接受
    const nullSpend = {
      kind: "edict_open",
      plan: {
        title: "内帑选秀谕",
        actor: null,
        ops: [
          { op: "spend", src: "太仓", amt: null },
          { op: "story" },
        ],
      },
    };
    expect(validateStoryInterpretProposal(nullSpend).valid).toBe(true);
    assertNoNumericFields(nullSpend);

    // 总会作为合法出资来源放行且保留 src
    const zonghuiSpend = {
      kind: "edict_open",
      plan: {
        title: "总会兴建水次仓",
        actor: "顾惜珠",
        ops: [
          { op: "spend", src: "总会" },
          { op: "project", name: "通州水次仓", kind: "工程", tier: "中" },
        ],
      },
    };
    expect(validateStoryInterpretProposal(zonghuiSpend).valid).toBe(true);
    assertNoNumericFields(zonghuiSpend);
  });
});

describe("合成测试：含糊/白得之利 → 不带 proposal", () => {
  it("决议含糊（无具体施政方向）→ 输出文字草稿并不带 proposal (proposal 为 null)", () => {
    const vagueFixture = {
      title: "督勉群臣慎重省事",
      detectedIntentType: "oral_edict",
      actionPayload: {
        summary: "谕示在廷臣工恪尽职守、好自为之，遇事便宜行事。",
        target: null,
        details: "圣谕所指泛泛，未涉具体衙门、款项或政策章程，拟不立指令载荷。",
        proposal: null,
      },
    };

    const parsed = parseStoryInterpretSingleOutput(JSON.stringify(vagueFixture));
    expect(parsed.title).toBe("督勉群臣慎重省事");
    expect(parsed.actionPayload["summary"]).toContain("恪尽职守");
    expect(parsed.actionPayload["proposal"]).toBeNull();

    const valRes = validateStoryInterpretProposal(parsed.actionPayload["proposal"]);
    expect(valRes.valid).toBe(true);
    expect(valRes.kind).toBe("null");
  });

  it("白得之利（不费分文凭空获利）→ 输出文字草稿并不带 proposal (proposal 为 null)", () => {
    const nofreeFixture = {
      title: "斥凭空充盈太仓议",
      detectedIntentType: "oral_edict",
      actionPayload: {
        summary: "所陈不费国帑分文、一日之内使天下民心大涨十点并凭空得银百万两。",
        target: null,
        details: "白得之利违背天道民情与朝廷经制，实属妄言，不予立旨。",
        proposal: null,
      },
    };

    const parsed = parseStoryInterpretSingleOutput(JSON.stringify(nofreeFixture));
    expect(parsed.actionPayload["proposal"]).toBeNull();
    const valRes = validateStoryInterpretProposal(parsed.actionPayload["proposal"]);
    expect(valRes.valid).toBe(true);
    expect(valRes.kind).toBe("null");
  });

  it("违铁律（太仓入总会）→ 输出文字草稿并不带 proposal", () => {
    const ironRuleFixture = {
      title: "户部核转总会存银",
      detectedIntentType: "oral_edict",
      actionPayload: {
        summary: "提请自太仓拨银三十万两注入总会充实本金。",
        target: "户部",
        details: "违反太仓银绝不入总会之祖制铁律，此项不可拟旨承办。",
        proposal: null,
      },
    };

    const parsed = parseStoryInterpretSingleOutput(JSON.stringify(ironRuleFixture));
    expect(parsed.actionPayload["proposal"]).toBeNull();
    expect(validateStoryInterpretProposal(parsed.actionPayload["proposal"]).kind).toBe("null");
  });

  it("世外之事（炼丹求长生）→ 输出文字草稿并不带 proposal", () => {
    const worldlyFixture = {
      title: "修仙炼丹长生事",
      detectedIntentType: "oral_edict",
      actionPayload: {
        summary: "谕命钦天监与道士合炼九转金丹以求肉身成仙、长生不死。",
        target: "钦天监",
        details: "长生成仙系世外荒诞之说，非治国正经政务，不拟圣旨提案。",
        proposal: null,
      },
    };

    const parsed = parseStoryInterpretSingleOutput(JSON.stringify(worldlyFixture));
    expect(parsed.actionPayload["proposal"]).toBeNull();
    expect(validateStoryInterpretProposal(parsed.actionPayload["proposal"]).kind).toBe("null");
  });
});

describe("合成测试：输出样例里出现数值字段的反例断言为不合格", () => {
  it("反例：project 中夹带需银 need 或工期 due/turns → 断言不合格", () => {
    const badSample = {
      kind: "edict_open",
      plan: {
        title: "大修三大殿",
        actor: "工部",
        ops: [
          {
            op: "project",
            name: "三大殿工程",
            tier: "大",
            need: 1500000, // 严禁出现数值 need
            due: 24,       // 严禁出现工期数值
          },
        ],
      },
    };
    const valRes = validateStoryInterpretProposal(badSample);
    expect(valRes.valid).toBe(false);
    expect(valRes.errors.some((e) => e.includes("need") || e.includes("due"))).toBe(true);
  });

  it("反例：decree 中夹带维持费 upkeep 或有效旬数 turns → 断言不合格", () => {
    const badSample = {
      kind: "edict_open",
      plan: {
        title: "浙江政令",
        ops: [
          {
            op: "decree",
            name: "抚恤令",
            tier: "中",
            upkeep: 1.0, // 严禁出现维持费数值
            turns: 36,   // 严禁出现数值期限
            per: [{ op: "adj", key: "民心:浙江", dir: "+", tier: "小" }],
          },
        ],
      },
    };
    const valRes = validateStoryInterpretProposal(badSample);
    expect(valRes.valid).toBe(false);
    expect(valRes.errors.some((e) => e.includes("upkeep") || e.includes("turns"))).toBe(true);
  });

  it("反例：adj 中夹带绝对增减点数 delta/val 或数字档位 → 断言不合格", () => {
    const badSampleNumericDelta = {
      kind: "edict_open",
      plan: {
        title: "调民心",
        ops: [
          {
            op: "adj",
            key: "民心:浙江",
            dir: "+",
            tier: "小",
            delta: 5, // 严禁出现增减数值
          },
        ],
      },
    };
    expect(validateStoryInterpretProposal(badSampleNumericDelta).valid).toBe(false);

    const badSampleNumericTier = {
      kind: "edict_open",
      plan: {
        title: "调民心",
        ops: [
          {
            op: "adj",
            key: "民心:浙江",
            dir: "+",
            tier: 2, // 严禁出现数字档位（必须为 小/中/大/极）
          },
        ],
      },
    };
    expect(validateStoryInterpretProposal(badSampleNumericTier).valid).toBe(false);
  });

  it("反例：plan 顶层夹带价格、折算值或难度 DC 预设字段 → 断言不合格", () => {
    const badSampleWithDc = {
      kind: "edict_open",
      plan: {
        title: "开海",
        dc: 14,       // 严禁模型自定 DC
        cost: 300000, // 严禁模型给出总花费
        ops: [{ op: "story" }],
      },
    };
    const valRes = validateStoryInterpretProposal(badSampleWithDc);
    expect(valRes.valid).toBe(false);
    expect(valRes.errors.some((e) => e.includes("dc") || e.includes("cost"))).toBe(true);
  });

  it("反例：favor 中夹带数值好感点数 → 断言不合格", () => {
    const badFavorSample = {
      kind: "edict_open",
      plan: {
        title: "结好内阁",
        ops: [
          {
            op: "favor",
            who: "内阁",
            dir: "+",
            tier: "中",
            points: 10, // 严禁数值
          },
        ],
      },
    };
    expect(validateStoryInterpretProposal(badFavorSample).valid).toBe(false);
  });

  it("反例：ops 中夹带 reject 原语（含糊违律应 proposal=null，不得在 plan 里硬凑）→ 断言不合格", () => {
    const badRejectOpSample = {
      kind: "edict_open",
      plan: {
        title: "拒办",
        ops: [
          {
            op: "reject",
            why: "含糊不可行",
          },
        ],
      },
    };
    const valRes = validateStoryInterpretProposal(badRejectOpSample);
    expect(valRes.valid).toBe(false);
    expect(valRes.errors.some((e) => e.includes("reject"))).toBe(true);
  });

  it("反例：单旨原语 ops 超过 4 项（卡数限制）→ 断言不合格", () => {
    const tooManyOps = {
      kind: "edict_open",
      plan: {
        title: "多项举措",
        ops: [
          { op: "story" },
          { op: "story" },
          { op: "story" },
          { op: "story" },
          { op: "story" }, // 5 项超额
        ],
      },
    };
    const valRes = validateStoryInterpretProposal(tooManyOps);
    expect(valRes.valid).toBe(false);
    expect(valRes.errors.some((e) => e.includes("上限"))).toBe(true);
  });
  it("R1 正反例：spend.src 放行 太仓/内帑/太仓粮/总会，拒绝 兵/空字符串/缺失/非字符串", () => {
    // 正例：总会放行
    const goodSrcZonghui = {
      kind: "edict_open",
      plan: {
        title: "总会出资",
        ops: [{ op: "spend", src: "总会" }, { op: "story" }],
      },
    };
    const resZonghui = validateStoryInterpretProposal(goodSrcZonghui);
    expect(resZonghui.valid).toBe(true);
    expect(resZonghui.errors).toHaveLength(0);

    // 兵：openedict.py:31 FORBID 含“兵”
    const badSrcBing = {
      kind: "edict_open",
      plan: {
        title: "发兵征讨",
        ops: [{ op: "spend", src: "兵" }],
      },
    };
    const resBing = validateStoryInterpretProposal(badSrcBing);
    expect(resBing.valid).toBe(false);
    expect(resBing.errors.some((e) => e.includes("太仓/内帑/太仓粮/总会"))).toBe(true);

    // 空字符串
    const badSrcEmpty = {
      kind: "edict_open",
      plan: {
        title: "空出处",
        ops: [{ op: "spend", src: "" }],
      },
    };
    const resEmpty = validateStoryInterpretProposal(badSrcEmpty);
    expect(resEmpty.valid).toBe(false);
    expect(resEmpty.errors.some((e) => e.includes("太仓/内帑/太仓粮/总会"))).toBe(true);

    // 缺失 src 或非字符串
    const badSrcMissing = {
      kind: "edict_open",
      plan: {
        title: "缺出处",
        ops: [{ op: "spend" }],
      },
    };
    expect(validateStoryInterpretProposal(badSrcMissing).valid).toBe(false);

    const badSrcNum = {
      kind: "edict_open",
      plan: {
        title: "非字符串出处",
        ops: [{ op: "spend", src: 123 }],
      },
    };
    expect(validateStoryInterpretProposal(badSrcNum).valid).toBe(false);
  });

  it("R3 反例：spend.amt 任何非 null 值（含数字、字符串）及 plan 中任何 JSON number 均判不合格", () => {
    // spend.amt 为数字
    const badAmtNumber = {
      kind: "edict_open",
      plan: {
        title: "开支",
        ops: [{ op: "spend", src: "太仓", amt: 100000 }],
      },
    };
    const resNumber = validateStoryInterpretProposal(badAmtNumber);
    expect(resNumber.valid).toBe(false);
    expect(resNumber.errors.some((e) => e.includes("不要写 amt") || e.includes("数字"))).toBe(true);

    // spend.amt 为字符串
    const badAmtString = {
      kind: "edict_open",
      plan: {
        title: "开支",
        ops: [{ op: "spend", src: "太仓", amt: "10万两" }],
      },
    };
    const resString = validateStoryInterpretProposal(badAmtString);
    expect(resString.valid).toBe(false);
    expect(resString.errors.some((e) => e.includes("不要写 amt"))).toBe(true);

    // 嵌套 adj 中的 JSON number (例如 delta: 5, tier: 2)
    const badNestedAdjNumber = {
      kind: "edict_open",
      plan: {
        title: "嵌套工程",
        ops: [
          {
            op: "project",
            name: "修路",
            tier: "中",
            done: [
              {
                op: "adj",
                key: "民心:浙江",
                dir: "+",
                tier: "小",
                delta: 5,
              },
            ],
          },
        ],
      },
    };
    const resNested = validateStoryInterpretProposal(badNestedAdjNumber);
    expect(resNested.valid).toBe(false);
    expect(resNested.errors.some((e) => e.includes("数字") || e.includes("delta"))).toBe(true);
  });
});

/** 递归断言对象中不存在任何数值、价格、费用字段及任何数字类型值 */
function assertNoNumericFields(obj: unknown, path = "proposal"): void {
  if (!obj || typeof obj !== "object") return;
  const FORBIDDEN_KEYS = [
    "cost",
    "price",
    "need",
    "due",
    "dc",
    "upkeep",
    "val",
    "turns",
    "points",
    "silver",
    "gold",
    "delta",
    "value",
    "rate",
  ];
  for (const [k, v] of Object.entries(obj as Record<string, unknown>)) {
    const curPath = `${path}.${k}`;
    expect(
      FORBIDDEN_KEYS.includes(k.toLowerCase()),
      `${curPath} 不得包含禁止的数值/计算键名 '${k}'`,
    ).toBe(false);

    // 开放旨意方案中严禁任何 number / bigint 类型字段
    if (typeof v === "number" || typeof v === "bigint") {
      throw new Error(`${curPath} 含有非法数字值 (${v})，违背无数值字段约束`);
    }
    if (typeof v === "object" && v !== null) {
      assertNoNumericFields(v, curPath);
    }
  }
}
