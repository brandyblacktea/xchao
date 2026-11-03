import { describe, expect, it } from "vitest";

import {
  assessProactiveContactBeforeDelivery,
  gateProactiveContactBeforeModel,
  normalizeProactiveContactMessageText,
  parseAndNormalizeProactiveContactModelOutput,
} from "@/lib/proactive-contact/validate";

/** 对话外主动联系：服务端校验 helpers（不接 runTask/DB/调度/UI）。 */

const validSource = {
  kind: "public_event" as const,
  sourceRef: "event:42",
  text: "户部奏：浙江水患，灾民待赈，请拨银救济。",
  turn: 42,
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
};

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

describe("assessProactiveContactBeforeDelivery", () => {
  it("门禁 ready 且模型声明发送 → deliver；模型 skip 或门禁 skip → 不投递", () => {
    const send = { shouldContact: true, message: "臣请问赈银可否先拨？" };
    expect(assessProactiveContactBeforeDelivery(baseInput, send)).toEqual({
      kind: "deliver",
      message: send.message,
    });

    expect(
      assessProactiveContactBeforeDelivery(baseInput, { shouldContact: false, message: "" }),
    ).toEqual({ kind: "decline", reason: "model_declined" });

    expect(
      assessProactiveContactBeforeDelivery(
        { ...baseInput, player: { ...baseInput.player, allowsContact: false } },
        send,
      ),
    ).toEqual({ kind: "skip", reason: "player_disabled" });

    expect(
      assessProactiveContactBeforeDelivery(baseInput, { shouldContact: true, message: "   " }),
    ).toEqual({ kind: "decline", reason: "model_declined" });
  });
});
