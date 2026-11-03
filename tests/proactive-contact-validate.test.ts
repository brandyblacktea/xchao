import { describe, expect, it } from "vitest";

import { PROACTIVE_MESSAGE_MAX } from "@/prompts/proactive-contact";
import {
  assessProactiveContactBeforeDelivery,
  captureProactiveContactGenerationBinding,
  gateProactiveContactBeforeModel,
  normalizeProactiveContactMessageText,
  parseAndNormalizeProactiveContactModelOutput,
  proactiveContactGenerationBindingMatches,
  sealTrustedProactiveContactModelOutput,
  trustProactiveContactModelOutput,
  type ProactiveContactGenerationBinding,
  type TrustedProactiveContactModelOutput,
} from "@/lib/proactive-contact/validate";

/** 对话外主动联系：服务端校验 helpers（不接 runTask/DB/调度/UI）。 */

const validSource = {
  kind: "public_event" as const,
  sourceRef: "event:42",
  text: "户部奏：浙江水患，灾民待赈，请拨银救济。",
  turn: 42,
  status: "valid" as const,
};

const alternateValidSource = {
  kind: "self_inbox" as const,
  sourceRef: "inbox:9",
  text: "兵部边关急报：北境有警，请速裁夺。",
  turn: 43,
  status: "valid" as const,
};

const baseInput = {
  mode: "proactive_contact" as const,
  identity: {
    name: "顾惜珠",
    persona: "谨慎寡言。",
    conduct: "凡事先请旨。",
    posts: [{ org: "户部", post: "主事", duty: "掌钱粮账目" }],
    scale: "含蓄",
    scaleNote: null,
  },
  source: validSource,
  player: {
    allowsContact: true,
    preferenceNote: null,
    allowedContext: [],
  },
  trustedScope: {
    userId: "10000000-0000-0000-0000-000000000001",
    saveId: "20000000-0000-0000-0000-000000000001",
    characterId: "c_gu_xizhu",
  },
  trustedVersions: {
    sourceAuthRevision: 3,
    playerGateRevision: 1,
  },
};

const alternateSaveScope = {
  ...baseInput.trustedScope,
  saveId: "30000000-0000-0000-0000-000000000099",
};

function bindingFor(input: typeof baseInput): ProactiveContactGenerationBinding {
  return captureProactiveContactGenerationBinding(input);
}

describe("normalizeProactiveContactMessageText", () => {
  it("纯空白规范化为空字符串；非空 trim 首尾空白", () => {
    expect(normalizeProactiveContactMessageText("   \n\t")).toBe("");
    expect(normalizeProactiveContactMessageText("  臣在。  ")).toBe("臣在。");
  });
});

describe("gateProactiveContactBeforeModel", () => {
  it("与 prompt 门禁一致：玩家关闭 → skip", () => {
    expect(
      gateProactiveContactBeforeModel({
        ...baseInput,
        player: { ...baseInput.player, allowsContact: false },
      }),
    ).toEqual({ kind: "skip", reason: "player_disabled" });
  });
});

describe("parseAndNormalizeProactiveContactModelOutput", () => {
  it("false + 空白 message 接受；true + 空白仍拒绝", () => {
    expect(
      parseAndNormalizeProactiveContactModelOutput(JSON.stringify({ shouldContact: false, message: "  " })),
    ).toEqual({ shouldContact: false, message: "" });
    expect(() =>
      parseAndNormalizeProactiveContactModelOutput(JSON.stringify({ shouldContact: true, message: "\t" })),
    ).toThrow();
  });
});

describe("trustProactiveContactModelOutput", () => {
  it("拒绝超长、空白发送、多余字段", () => {
    expect(() =>
      trustProactiveContactModelOutput(
        JSON.stringify({ shouldContact: true, message: "字".repeat(PROACTIVE_MESSAGE_MAX + 1) }),
      ),
    ).toThrow();
    expect(() => trustProactiveContactModelOutput(JSON.stringify({ shouldContact: true, message: "   " }))).toThrow();
    expect(() =>
      trustProactiveContactModelOutput(
        JSON.stringify({ shouldContact: true, message: "臣请问。", workflowId: "x" }),
      ),
    ).toThrow();
  });
});

describe("generation binding", () => {
  it("来源/身份/玩家开关变化会改变指纹", () => {
    const bound = bindingFor(baseInput);
    expect(proactiveContactGenerationBindingMatches(bound, baseInput)).toBe(true);
    expect(
      proactiveContactGenerationBindingMatches(bound, { ...baseInput, source: alternateValidSource }),
    ).toBe(false);
    expect(
      proactiveContactGenerationBindingMatches(bound, {
        ...baseInput,
        identity: { ...baseInput.identity, name: "另一名臣" },
      }),
    ).toBe(false);
    expect(
      proactiveContactGenerationBindingMatches(bound, {
        ...baseInput,
        player: { ...baseInput.player, allowsContact: false },
      }),
    ).toBe(false);
  });

  it("同正文不同存档 scope → 不匹配", () => {
    const bound = bindingFor(baseInput);
    expect(
      proactiveContactGenerationBindingMatches(bound, { ...baseInput, trustedScope: alternateSaveScope }),
    ).toBe(false);
  });

  it("单调版本递增后绑定失效；版本回退 fail-closed", () => {
    const bound = bindingFor(baseInput);
    expect(
      proactiveContactGenerationBindingMatches(bound, {
        ...baseInput,
        trustedVersions: { ...baseInput.trustedVersions, sourceAuthRevision: 4 },
      }),
    ).toBe(false);
    expect(
      proactiveContactGenerationBindingMatches(bound, {
        ...baseInput,
        trustedVersions: { ...baseInput.trustedVersions, sourceAuthRevision: 2 },
      }),
    ).toBe(false);
  });
});

describe("assessProactiveContactBeforeDelivery", () => {
  const sendMessage = "臣请问赈银可否先拨？";
  const trustedSend = trustProactiveContactModelOutput(
    JSON.stringify({ shouldContact: true, message: sendMessage }),
  );

  it("绑定一致、门禁 ready、模型声明发送 → deliver", () => {
    const binding = bindingFor(baseInput);
    expect(assessProactiveContactBeforeDelivery(baseInput, binding, trustedSend)).toEqual({
      kind: "deliver",
      message: sendMessage,
    });
  });

  it("模型 skip → decline", () => {
    const binding = bindingFor(baseInput);
    const declined = trustProactiveContactModelOutput(JSON.stringify({ shouldContact: false, message: "" }));
    expect(assessProactiveContactBeforeDelivery(baseInput, binding, declined)).toEqual({
      kind: "decline",
      reason: "model_declined",
    });
  });

  it("投递前玩家关闭 → skip（重跑门禁）", () => {
    const binding = bindingFor(baseInput);
    expect(
      assessProactiveContactBeforeDelivery(
        { ...baseInput, player: { ...baseInput.player, allowsContact: false } },
        binding,
        trustedSend,
      ),
    ).toEqual({ kind: "skip", reason: "player_disabled" });
  });

  it("投递前来源撤销 → skip", () => {
    const binding = bindingFor(baseInput);
    expect(
      assessProactiveContactBeforeDelivery(
        { ...baseInput, source: { ...validSource, status: "revoked" as const } },
        binding,
        trustedSend,
      ),
    ).toEqual({ kind: "skip", reason: "source_revoked" });
  });

  it("生成时来源 A、投递前换成有效来源 B → generation_context_changed", () => {
    const binding = bindingFor(baseInput);
    expect(
      assessProactiveContactBeforeDelivery({ ...baseInput, source: alternateValidSource }, binding, trustedSend),
    ).toEqual({ kind: "skip", reason: "generation_context_changed" });
  });

  it("生成绑定后来源正文漂移（在途 scope 变化）→ generation_context_changed", () => {
    const binding = bindingFor(baseInput);
    expect(
      assessProactiveContactBeforeDelivery(
        { ...baseInput, source: { ...validSource, text: "户部奏：浙江水患已平。" } },
        binding,
        trustedSend,
      ),
    ).toEqual({ kind: "skip", reason: "generation_context_changed" });
  });

  it("来源撤销后恢复（ABA）revision 递增 → generation_context_changed", () => {
    const binding = bindingFor(baseInput);
    expect(
      assessProactiveContactBeforeDelivery(
        {
          ...baseInput,
          source: validSource,
          trustedVersions: { ...baseInput.trustedVersions, sourceAuthRevision: 4 },
        },
        binding,
        trustedSend,
      ),
    ).toEqual({ kind: "skip", reason: "generation_context_changed" });
  });

  it("同正文不同存档 → generation_context_changed", () => {
    const binding = bindingFor(baseInput);
    expect(
      assessProactiveContactBeforeDelivery({ ...baseInput, trustedScope: alternateSaveScope }, binding, trustedSend),
    ).toEqual({ kind: "skip", reason: "generation_context_changed" });
  });

  it("501 字与 TypeScript 假对象不能绕过投递复验", () => {
    const binding = bindingFor(baseInput);
    const oversized = {
      shouldContact: true,
      message: "字".repeat(PROACTIVE_MESSAGE_MAX + 1),
    } as TrustedProactiveContactModelOutput;
    expect(assessProactiveContactBeforeDelivery(baseInput, binding, oversized)).toEqual({
      kind: "decline",
      reason: "invalid_model_output",
    });

    expect(() =>
      sealTrustedProactiveContactModelOutput({
        shouldContact: true,
        message: "字".repeat(PROACTIVE_MESSAGE_MAX + 1),
      }),
    ).toThrow();
  });

  it("空白 message 的 shouldContact=true → invalid_model_output", () => {
    const binding = bindingFor(baseInput);
    const blankSend = { shouldContact: true, message: "   " } as TrustedProactiveContactModelOutput;
    expect(assessProactiveContactBeforeDelivery(baseInput, binding, blankSend)).toEqual({
      kind: "decline",
      reason: "invalid_model_output",
    });
  });

  it("带多余字段的假输出 → invalid_model_output", () => {
    const binding = bindingFor(baseInput);
    const fake = {
      shouldContact: true,
      message: sendMessage,
      deliveryStatus: "sent",
    } as unknown as TrustedProactiveContactModelOutput;
    expect(assessProactiveContactBeforeDelivery(baseInput, binding, fake)).toEqual({
      kind: "decline",
      reason: "invalid_model_output",
    });
  });
});
