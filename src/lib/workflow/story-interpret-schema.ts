/**
 * `story_interpret` 模型输出的严格 schema（T07 第三切片 P1）。
 *
 * 目的：提示词与解析共用一份契约，A 线可以直接 import `parseStoryInterpretSummonOutput`
 * 消费整段召见结果，不必再手写 JSON 字段判断；单条模式保留旧字段形状以兼容方案 A。
 *
 * 安全边界：模型是外部输入，所有字段都校验；失败抛 `StoryInterpretOutputError`，
 * 只给安全提示，不把模型原文/服务商信息带进错误消息。
 */

import { z } from "zod";

/** 与 workflow 现有上限保持一致；超限整条拒绝，不截断。 */
export const STORY_INTERPRET_TITLE_MAX = 80;
export const STORY_INTERPRET_ORACLE_TEXT_MAX = 1000;
export const STORY_INTERPRET_ACTION_PAYLOAD_MAX_BYTES = 8192;

const actionPayloadSchema = z.record(z.string(), z.unknown()).superRefine((payload, ctx) => {
  let serialized: string;
  try {
    serialized = JSON.stringify(payload);
  } catch {
    ctx.addIssue({ code: "custom", message: "actionPayload 无法序列化" });
    return;
  }
  if (serialized.length > STORY_INTERPRET_ACTION_PAYLOAD_MAX_BYTES) {
    ctx.addIssue({ code: "custom", message: "actionPayload 超过大小上限" });
  }
});

/** 整段召见（summon）输出契约。 */
export const storyInterpretSummonOutputSchema = z
  .object({
    sufficient: z.boolean(),
    title: z.string().trim().max(STORY_INTERPRET_TITLE_MAX),
    oracleText: z.string().trim().max(STORY_INTERPRET_ORACLE_TEXT_MAX),
    intentType: z.string().trim().min(1),
    actionPayload: actionPayloadSchema.nullable(),
  })
  .superRefine((value, ctx) => {
    if (value.sufficient) {
      if (value.title.length === 0) {
        ctx.addIssue({ code: "custom", path: ["title"], message: "sufficient=true 时 title 不能为空" });
      }
      if (value.oracleText.length === 0) {
        ctx.addIssue({ code: "custom", path: ["oracleText"], message: "sufficient=true 时 oracleText 不能为空" });
      }
      if (value.actionPayload === null) {
        ctx.addIssue({ code: "custom", path: ["actionPayload"], message: "sufficient=true 时 actionPayload 不能为 null" });
      }
    } else if (value.actionPayload !== null) {
      ctx.addIssue({ code: "custom", path: ["actionPayload"], message: "sufficient=false 时 actionPayload 必须为 null" });
    }
  });

export type SummonStoryInterpretOutput = z.infer<typeof storyInterpretSummonOutputSchema>;

/** 单条模式（方案 A 兼容）：保留现有 `detectedIntentType` 字段，不要求 sufficient。 */
export const storyInterpretSingleOutputSchema = z.object({
  title: z.string().trim().min(1).max(STORY_INTERPRET_TITLE_MAX),
  detectedIntentType: z.string().trim().min(1).optional(),
  actionPayload: actionPayloadSchema,
});

export type SingleMessageStoryInterpretOutput = z.infer<typeof storyInterpretSingleOutputSchema>;

export class StoryInterpretOutputError extends Error {
  readonly reason = "invalid_output";
  constructor(message = "模型返回的传口谕结果格式不合法，请重试") {
    super(message);
    this.name = "StoryInterpretOutputError";
  }
}

/** 去掉模型偶尔包裹的 Markdown 代码块；解析失败给安全错误，不泄露原始响应。 */
function parseJsonObject(raw: unknown): unknown {
  if (typeof raw !== "string") throw new StoryInterpretOutputError();
  let text = raw.trim();
  if (text.startsWith("```")) {
    text = text.replace(/^```[a-z]*\n?/i, "").replace(/\n?```$/i, "").trim();
  }
  try {
    return JSON.parse(text) as unknown;
  } catch {
    throw new StoryInterpretOutputError();
  }
}

export function parseStoryInterpretSummonOutput(raw: unknown): SummonStoryInterpretOutput {
  const parsed = storyInterpretSummonOutputSchema.safeParse(parseJsonObject(raw));
  if (!parsed.success) throw new StoryInterpretOutputError();
  return parsed.data;
}

export function parseStoryInterpretSingleOutput(raw: unknown): SingleMessageStoryInterpretOutput {
  const parsed = storyInterpretSingleOutputSchema.safeParse(parseJsonObject(raw));
  if (!parsed.success) throw new StoryInterpretOutputError();
  return parsed.data;
}
