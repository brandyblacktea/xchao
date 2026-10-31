import { describe, expect, it } from "vitest";

import {
  hasInnerVoice,
  parseStageDirections,
  stageSegmentsToText,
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
