/**
 * 单聊回复里的「动作」与「心理活动」解析（SPEC §4.9，2026-10-31 产品方确认）。
 *
 * 约定的固定符号：
 * - 动作：全角圆括号 `（躬身一揖）`；
 * - 心理活动：`〔陛下这话怕是冲着严阁老去的〕`。
 *
 * 解析纪律（对应条文第 2 条末句「无法识别的符号按普通台词原样显示，不吞字」）：
 * 1. 只认全角 `（）` 与 `〔〕`；半角括号、其他标记都是台词原文；
 * 2. **不完整**（只有开符号没有闭符号）的标记连同其后的原文一起按台词保留；
 * 3. **空标记**（`（）`/`〔〕`）不吞掉，按台词原文保留；
 * 4. 多段、连续标记按原文出现顺序切分；
 * 5. 纯函数、不执行任何内容、不改写原文——拼回去（给动作/心理补回符号）与输入逐字一致。
 */

export type StageSegmentKind = "speech" | "action" | "inner";

export interface StageSegment {
  kind: StageSegmentKind;
  /** 原文切片；speech 段保留原样，动作/心理段是括号内的文字（不含符号本身）。 */
  text: string;
}

const OPENERS: Record<string, { close: string; kind: Exclude<StageSegmentKind, "speech"> }> = {
  "（": { close: "）", kind: "action" },
  "〔": { close: "〕", kind: "inner" },
};

/**
 * 把一条角色回复拆成「台词 / 动作 / 心理活动」片段，保持原文顺序。
 *
 * 没有标记时返回单个 speech 段（空串返回空数组）。
 */
export function parseStageDirections(body: string): StageSegment[] {
  if (typeof body !== "string" || body.length === 0) return [];

  const out: StageSegment[] = [];
  let index = 0;
  /** 当前 speech 段起点；遇到合法标记时把 `[speechStart, index)` 切成一段。 */
  let speechStart = 0;

  const flushSpeech = (end: number): void => {
    if (end > speechStart) out.push({ kind: "speech", text: body.slice(speechStart, end) });
  };

  while (index < body.length) {
    const marker = OPENERS[body[index]!];
    if (!marker) {
      index += 1;
      continue;
    }
    // indexOf 找不到闭符号 = 不完整标记：不在这里切，整段（含开符号）留给 speech。
    const closeIndex = body.indexOf(marker.close, index + 1);
    if (closeIndex < 0) break;

    const text = body.slice(index + 1, closeIndex);
    if (text.trim().length === 0) {
      // 空标记按台词原文保留：不切段，继续扫描后面的内容。
      index = closeIndex + 1;
      continue;
    }

    flushSpeech(index);
    out.push({ kind: marker.kind, text });
    index = closeIndex + 1;
    speechStart = index;
  }

  flushSpeech(body.length);
  return out;
}

/** 这条回复里是否有可显示的心理活动（给界面/测试做守卫用）。 */
export function hasInnerVoice(segments: StageSegment[]): boolean {
  return segments.some((segment) => segment.kind === "inner");
}

/** 把片段拼回原文（只用于测试/调试：给动作与心理补回符号）。 */
export function stageSegmentsToText(segments: StageSegment[]): string {
  return segments
    .map((segment) => {
      if (segment.kind === "action") return `（${segment.text}）`;
      if (segment.kind === "inner") return `〔${segment.text}〕`;
      return segment.text;
    })
    .join("");
}

/**
 * 去掉心理活动，保留台词与动作（会议中「别人」的发言要这样喂给模型，SPEC §4.9 会议款）。
 *
 * 动作是众人看得见的举止，可以留；心理活动是私密的，不能给别的参会者看。
 * 只重建解析得出的片段，未闭合/空标记等识别不了的符号仍按台词原样保留，不吞字。
 */
export function stripInnerVoice(body: string): string {
  return parseStageDirections(body)
    .filter((segment) => segment.kind !== "inner")
    .map((segment) => (segment.kind === "action" ? `（${segment.text}）` : segment.text))
    .join("");
}

/**
 * 只保留台词（会议纪要与角色记忆用，SPEC §4.9 会议款）。
 *
 * 动作与心理活动都不进入纪要/记忆；其余识别不了的符号按台词原样保留，不吞字。
 */
export function speechOnly(body: string): string {
  return parseStageDirections(body)
    .filter((segment) => segment.kind === "speech")
    .map((segment) => segment.text)
    .join("");
}
