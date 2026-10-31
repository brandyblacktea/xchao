import { describe, expect, it } from "vitest";

import {
  hasInnerVoice,
  parseStageDirections,
  speechOnly,
  stageSegmentsToText,
  stripInnerVoice,
  type StageSegment,
} from "@/lib/chat/stage-directions";

/**
 * 单聊回复的动作/心理活动解析（SPEC §4.9）。
 *
 * 覆盖：多段、连续标记、未闭合、空段、原文顺序、半角不误判；
 * 共同硬断言是「拼回去与原文逐字一致」——不吞字、不重排。
 */

function kinds(segments: StageSegment[]): string[] {
  return segments.map((segment) => segment.kind);
}

describe("parseStageDirections：台词 / 动作 / 心理活动", () => {
  it("多段：台词、动作、心理活动、台词按原文顺序拆开", () => {
    const body = "臣遵旨。（躬身一揖）〔北边的事恐怕没那么简单〕臣这就去查。";
    const segments = parseStageDirections(body);
    expect(kinds(segments)).toEqual(["speech", "action", "inner", "speech"]);
    expect(segments[0]!.text).toBe("臣遵旨。");
    expect(segments[1]!.text).toBe("躬身一揖");
    expect(segments[2]!.text).toBe("北边的事恐怕没那么简单");
    expect(segments[3]!.text).toBe("臣这就去查。");
  });

  it("连续标记：紧挨着的动作/心理活动各成一段，顺序不变", () => {
    const segments = parseStageDirections("（甲）（乙）〔丙〕〔丁〕");
    expect(kinds(segments)).toEqual(["action", "action", "inner", "inner"]);
    expect(segments.map((s) => s.text)).toEqual(["甲", "乙", "丙", "丁"]);
  });

  it("只有标记没有台词：也能拆出动作/心理活动", () => {
    const segments = parseStageDirections("〔他心里一紧〕（垂手不语）");
    expect(kinds(segments)).toEqual(["inner", "action"]);
  });

  it("未闭合标记保留原文：不吞字、不把后半句当动作", () => {
    const action = parseStageDirections("臣遵旨。（躬身一揖");
    expect(action).toEqual([{ kind: "speech", text: "臣遵旨。（躬身一揖" }]);

    const inner = parseStageDirections("（躬身）〔此事恐");
    expect(kinds(inner)).toEqual(["action", "speech"]);
    expect(inner[1]!.text).toBe("〔此事恐");
  });

  it("空段按台词原文保留：不吞掉空括号", () => {
    const segments = parseStageDirections("臣遵旨。（）〔〕");
    expect(segments).toEqual([{ kind: "speech", text: "臣遵旨。（）〔〕" }]);
  });

  it("半角括号与其他符号不识别，按普通台词原样保留", () => {
    const body = "臣遵旨。(躬身)【旁白】「引文」";
    expect(parseStageDirections(body)).toEqual([{ kind: "speech", text: body }]);
  });

  it("没有标记时是单一台词段，空串是空数组", () => {
    expect(parseStageDirections("臣遵旨。")).toEqual([{ kind: "speech", text: "臣遵旨。" }]);
    expect(parseStageDirections("")).toEqual([]);
  });

  it("原文顺序：三段交错拼回去与原文逐字一致", () => {
    const body = "先说话。（动作一）再说一句。〔心里想着〕最后一句。";
    const segments = parseStageDirections(body);
    expect(kinds(segments)).toEqual(["speech", "action", "speech", "inner", "speech"]);
    expect(stageSegmentsToText(segments)).toBe(body);
  });

  it("hasInnerVoice：能判断是否含心理活动（用于界面开关守卫）", () => {
    expect(hasInnerVoice(parseStageDirections("臣遵旨。（躬身）"))).toBe(false);
    expect(hasInnerVoice(parseStageDirections("臣遵旨。〔他有些不安〕"))).toBe(true);
  });
});

describe("会议投影：去心理活动 / 只留台词", () => {
  it("三种都有：去心理活动保留台词与动作，只留台词保留台词", () => {
    const body = "臣以为当先核账。（拱手）〔户部这账恐怕不好看〕请皇上定夺。";
    expect(stripInnerVoice(body)).toBe("臣以为当先核账。（拱手）请皇上定夺。");
    expect(speechOnly(body)).toBe("臣以为当先核账。请皇上定夺。");
  });

  it("多处标记与连续标记：按出现位置全部去掉，剩余部分与原文逐字对应", () => {
    const body = "前（甲）〔乙〕中（丙）〔丁〕后";
    expect(stripInnerVoice(body)).toBe("前（甲）中（丙）后");
    expect(speechOnly(body)).toBe("前中后");
    // 去掉的是心理活动/动作片段本身，其余字符一个不少、顺序不变。
    expect(body.startsWith(stripInnerVoice(body).slice(0, 2))).toBe(true);
  });

  it("只有台词/只有标记/空串：结果为空或原文", () => {
    expect(stripInnerVoice("只有台词。")).toBe("只有台词。");
    expect(speechOnly("只有台词。")).toBe("只有台词。");
    expect(stripInnerVoice("（动作）")).toBe("（动作）");
    expect(speechOnly("（动作）")).toBe("");
    expect(stripInnerVoice("")).toBe("");
    expect(speechOnly("")).toBe("");
  });

  it("不成对的标记按台词原文保留（不吞字）", () => {
    const unclosed = "臣遵旨。（躬身一揖";
    expect(stripInnerVoice(unclosed)).toBe(unclosed);
    expect(speechOnly(unclosed)).toBe(unclosed);

    const half = "前（动作后〔心理";
    expect(stripInnerVoice(half)).toBe(half);
    expect(speechOnly(half)).toBe(half);
  });

  it("嵌套与空标记：不误删、不吞字，结果与解析纪律一致", () => {
    // 嵌套按「第一个开符号到第一个闭符号」识别为一个动作段，其余尾部仍是台词；
    // 去心理活动不改变原文，只留台词则只留两段台词。
    const nested = "前（外（内）后";
    expect(stripInnerVoice(nested)).toBe(nested);
    expect(speechOnly(nested)).toBe("前后");

    const empty = "前（）〔〕后";
    expect(stripInnerVoice(empty)).toBe(empty);
    expect(speechOnly(empty)).toBe(empty);
  });

  it("半角括号不参与识别：原样保留", () => {
    const body = "臣遵旨。(躬身)";
    expect(stripInnerVoice(body)).toBe(body);
    expect(speechOnly(body)).toBe(body);
  });
});
