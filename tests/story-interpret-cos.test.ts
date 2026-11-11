import { describe, expect, it } from "vitest";

import { zonghuiModule } from "@/lib/org-ops/zonghui";
import { mapPayloadFromModel } from "@/lib/workflow/model-payload";
import { buildExecutablePayload } from "@/lib/workflow/payload";
import { parseStoryInterpretSingleOutput } from "@/lib/workflow/story-interpret-schema";
import {
  buildOrgOpsPromptSection,
  buildStoryInterpretPrompt,
  buildSummonStoryInterpretPrompt,
  type EdictOrgProposal,
} from "@/prompts/story-interpret";
import { projectStoryInterpretContext } from "@/prompts/story-interpret-context";

const world = {
  zh: { cash: 87654.3, stakes: [{ co: "C01", pct: 37, cost: 99999.9 }] },
  cos: { list: [
    { id: "C01", name: "福盛粮行", val: 76543.2, scale: 65432.1, status: "在营" },
    { id: "C02", name: "通州货栈", val: 54321.9, hist: [{ profit: 43210.8 }] },
  ] },
};
const context = projectStoryInterpretContext(world);
const duplicateContext = projectStoryInterpretContext({ cos: { list: [
  { id: "C03", name: "同兴商号" }, { id: "C04", name: "同兴商号" },
] } });

/** 固定模型回包只验证提示词契约与接缝，不把合成样例称为真实模型识别率。 */
function parseFixture(speech: string, proposal: EdictOrgProposal | null) {
  return parseStoryInterpretSingleOutput(JSON.stringify({
    title: "商号经营口谕",
    detectedIntentType: "oral_edict",
    actionPayload: { summary: speech, target: "总会", details: "待御览核对", proposal },
  }));
}

describe("商号提示词与最小上下文契约", () => {
  it("仅投影编号名称并保留同名记录，不给估值或持股数字", () => {
    expect(context).toEqual({ cos: { list: [
      { id: "C01", name: "福盛粮行" }, { id: "C02", name: "通州货栈" },
    ] } });
    expect(duplicateContext.cos?.list).toHaveLength(2);
    const { user } = buildStoryInterpretPrompt({ speechText: "商号近况如何", context });
    expect(user).toContain(JSON.stringify(context.cos!.list));
    for (const forbidden of ['"val":', '"scale":', '"stakes":', '"hist":', "87654.3", "76543.2", "65432.1", "54321.9", "43210.8", "99999.9"]) {
      expect(user).not.toContain(forbidden);
    }
  });

  it("单条与整段召见的操作表、输出格式、硬约束均由登记表生成", () => {
    const expectedOps = zonghuiModule.ops.map((op) => op.key);
    expect(expectedOps).toEqual(expect.arrayContaining(["co_invest", "co_divest"]));
    const section = buildOrgOpsPromptSection(zonghuiModule, context);
    for (const op of ["co_invest", "co_divest"]) {
      expect(section).toContain(`- ${op}（`);
    }
    expect(section).toContain("coId（商号编号，string，必填");
    expect(section).toContain("pct（投资股数，number，必填");
    expect(section).toContain("pct（撤资股数，number，必填");
    const prompts = [
      buildStoryInterpretPrompt({ speechText: "命总会入股福盛粮行一成", context }),
      buildSummonStoryInterpretPrompt({ mode: "summon", context, turns: [
        { role: "player", body: "命总会入股福盛粮行一成" },
        { role: "character", body: "臣建议撤资通州货栈五成" },
      ] }),
    ];
    for (const { user } of prompts) {
      expect(user).toContain(section);
      expect(user).toContain(`操作类型：${expectedOps.join("/")} 之一`);
      expect(user).toContain(`op 仅限 ${expectedOps.join("/")}`);
      expect(user).toContain("只有玩家明确下令入股或撤资");
      expect(user).toContain("没说股数时输出 proposal: null，不得补默认值");
      expect(user).toContain("不得从臣工建议、持股、估值或其他上下文补造股数");
      expect(user).toContain("股数越界由服务端校验拒绝");
      expect(user).toContain(JSON.stringify(context.cos!.list));
    }
  });

  it.each([undefined, {}, { cos: null }, { cos: false }])("未开启或缺上下文时不放商号表且明确禁用两个操作：%j", (closedWorld) => {
    const closedContext = projectStoryInterpretContext(closedWorld);
    for (const { user } of [
      buildStoryInterpretPrompt({ speechText: "总会入股福盛粮行10%", context: closedContext }),
      buildSummonStoryInterpretPrompt({ mode: "summon", turns: [], context: closedContext }),
      buildStoryInterpretPrompt({ speechText: "总会入股福盛粮行10%" }),
    ]) {
      expect(user).not.toContain("【当前存档商号名称对应表");
      expect(user).not.toContain("- co_invest（");
      expect(user).not.toContain("- co_divest（");
      expect(user).toContain("禁止输出 co_invest、co_divest");
      expect(user).toContain("操作类型：inject/bid/sell/lease/post 之一");
    }
  });
});

describe("合成回包：明确入股与撤资可透传并由服务端构建", () => {
  it.each([
    { name: "明确入股百分之十", speech: "命总会入股福盛粮行百分之十", op: "co_invest", coId: "C01", pct: 10, verb: "invest" },
    { name: "明确入股一成", speech: "命总会入股通州货栈一成", op: "co_invest", coId: "C02", pct: 10, verb: "invest" },
    { name: "明确撤资五股", speech: "命总会从福盛粮行撤资5%", op: "co_divest", coId: "C01", pct: 5, verb: "divest" },
    { name: "明确撤资零点一股", speech: "命总会从通州货栈撤资0.1%", op: "co_divest", coId: "C02", pct: 0.1, verb: "divest" },
  ])("$name", async ({ speech, op, coId, pct, verb }) => {
    const prompt = buildStoryInterpretPrompt({ speechText: speech, context });
    expect(prompt.user).toContain(`【口谕台词（唯一对话事实来源）】${speech}`);
    expect(prompt.user).toContain(JSON.stringify(context.cos!.list));
    const proposal = { kind: "edict_org", org: "zonghui", op, params: { coId, pct } } satisfies EdictOrgProposal;
    const parsed = parseFixture(speech, proposal);
    const mapped = await mapPayloadFromModel(parsed.actionPayload);
    expect(mapped.proposal).toEqual(proposal);
    const built = buildExecutablePayload(mapped, undefined, { world });
    expect(built.ok).toBe(true);
    if (built.ok) expect(built.actionPayload.argv).toEqual([
      "zh", "co", verb, coId, String(pct), "--by", "圣裁（网页口谕）",
    ]);
  });
});

describe("合成回包：不能识别时保留文字且提案为空", () => {
  it.each([
    { name: "只是打听入股", speech: "入股福盛粮行10%划算吗？", rule: "只是打听、闲聊、假设、征询建议或说得含糊" },
    { name: "只是打听撤资", speech: "撤资通州货栈5%会怎样？", rule: "只是打听、闲聊、假设、征询建议或说得含糊" },
    { name: "闲聊提及股数", speech: "福盛粮行有人入股10%，真有意思", rule: "只是打听、闲聊、假设、征询建议或说得含糊" },
    { name: "入股说得含糊", speech: "挑一家商号入点股吧", rule: "明确说出哪家商号及多少股" },
    { name: "撤资说得含糊", speech: "那家商号的股份你看着撤一些", rule: "明确说出哪家商号及多少股" },
    { name: "入股缺少股数", speech: "命总会入股福盛粮行", rule: "没说股数时输出 proposal: null，不得补默认值" },
    { name: "撤资缺少股数", speech: "命总会从通州货栈撤资", rule: "没说股数时输出 proposal: null，不得补默认值" },
    { name: "撤资全部不得补股数", speech: "命总会从福盛粮行全部撤资", rule: "「撤资全部」「入些股」也不得换算成自造数字" },
    { name: "入股名称对不上", speech: "命总会入股不存在商号10%", rule: "名称对不上、或对上多家时，不得猜测" },
    { name: "撤资近似名称不得猜", speech: "命总会从福胜粮行撤资5%", rule: "不得凭简称、近似名称或常识任选一家" },
    { name: "入股同名多家", speech: "命总会入股同兴商号10%", rule: "名称对不上、或对上多家时，不得猜测", ctx: duplicateContext },
    { name: "撤资同名多家", speech: "命总会从同兴商号撤资5%", rule: "名称对不上、或对上多家时，不得猜测", ctx: duplicateContext },
    { name: "未开启不得入股", speech: "命总会入股福盛粮行10%", rule: "禁止输出 co_invest、co_divest", ctx: { cos: null } },
    { name: "未开启不得撤资", speech: "命总会从福盛粮行撤资5%", rule: "禁止输出 co_invest、co_divest", ctx: { cos: null } },
  ])("$name", async ({ speech, rule, ctx }) => {
    const prompt = buildStoryInterpretPrompt({ speechText: speech, context: ctx ?? context });
    expect(prompt.user).toContain(rule);
    const mapped = await mapPayloadFromModel(parseFixture(speech, null).actionPayload);
    expect(mapped.proposal).toBeNull();
    expect(buildExecutablePayload(mapped, undefined, { world }).ok).toBe(false);
  });
});

describe("合成回包：股数越界由现有服务端白名单拒绝", () => {
  it.each([
    { name: "入股低于下限", op: "co_invest", pct: 0.5, range: "1–49" },
    { name: "入股高于上限", op: "co_invest", pct: 50, range: "1–49" },
    { name: "撤资低于下限", op: "co_divest", pct: 0.01, range: "0.1–100" },
    { name: "撤资高于上限", op: "co_divest", pct: 101, range: "0.1–100" },
  ])("$name", async ({ op, pct, range }) => {
    const proposal = { kind: "edict_org", org: "zonghui", op, params: { coId: "C01", pct } } satisfies EdictOrgProposal;
    const parsed = parseFixture(`命总会${op === "co_invest" ? "入股" : "撤资"}福盛粮行${pct}%`, proposal);
    const mapped = await mapPayloadFromModel(parsed.actionPayload);
    expect(mapped.proposal).toEqual(proposal);
    const built = buildExecutablePayload(mapped, undefined, { world });
    expect(built.ok).toBe(false);
    if (!built.ok) {
      expect(built.errorCode).toBe("PAYLOAD_INVALID");
      expect(built.message).toContain(`股数（%）须在 ${range} 之间`);
    }
  });
});
