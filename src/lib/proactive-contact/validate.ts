/**
 * 对话外主动联系：服务端校验与模型输出规范化（D⑧ #85 契约接入层）。
 *
 * 纯函数，不查库、不调模型、不写 message。A 在调用前/投递前应使用本模块，
 * 而不是只依赖提示词或模型自报 shouldContact。
 */

import {
  PROACTIVE_MESSAGE_MAX,
  ProactiveContactInputError,
  ProactiveContactOutputError,
  ProactiveContactSkippedError,
  buildProactiveContactPrompt,
  parseProactiveContactOutput,
  prepareProactiveContact,
  type ProactiveContactGateResult,
  type ProactiveContactInput,
  type ProactiveContactOutput,
  type ProactiveContactSkipReason,
} from "@/prompts/proactive-contact";

export type {
  ProactiveContactGateResult,
  ProactiveContactInput,
  ProactiveContactOutput,
  ProactiveContactSkipReason,
};
export {
  ProactiveContactInputError,
  ProactiveContactOutputError,
  ProactiveContactSkippedError,
  PROACTIVE_MESSAGE_MAX,
};

/** 调用前 fail-closed 门禁（与 `prepareProactiveContact` 相同，供服务端显式引用）。 */
export function gateProactiveContactBeforeModel(input: ProactiveContactInput): ProactiveContactGateResult {
  return prepareProactiveContact(input);
}

/** 仅在校验通过后构造 prompt；skip 时抛 `ProactiveContactSkippedError`。 */
export function buildProactiveContactPromptForModel(input: ProactiveContactInput): { system: string; user: string } {
  return buildProactiveContactPrompt(input);
}

/**
 * 模型 `message` 字段：trim 后纯空白视为空字符串。
 * 与契约「shouldContact=false 时 message 必须为空字符串」对齐，避免模型只输出空格导致误拒或误投递。
 */
export function normalizeProactiveContactMessageText(message: string): string {
  const trimmed = message.trim();
  return trimmed.length === 0 ? "" : trimmed;
}

/**
 * 解析并校验模型 JSON：空白 message 先规范化为 `""`，再执行结构门禁。
 * 失败只抛 `ProactiveContactOutputError`（安全提示，不含模型原文）。
 */
export function parseAndNormalizeProactiveContactModelOutput(raw: unknown): ProactiveContactOutput {
  return parseProactiveContactOutput(raw);
}

/**
 * 投递前重检：调用前门禁仍 ready，且模型输出声明发送且消息非空。
 * 不能把解析成功当成投递授权；来源/开关变化后必须 skip。
 */
export type ProactiveContactDeliveryAssessment =
  | { kind: "skip"; reason: ProactiveContactSkipReason }
  | { kind: "decline"; reason: "model_declined" }
  | { kind: "deliver"; message: string };

export function assessProactiveContactBeforeDelivery(
  input: ProactiveContactInput,
  modelOutput: ProactiveContactOutput,
): ProactiveContactDeliveryAssessment {
  const gate = gateProactiveContactBeforeModel(input);
  if (gate.kind === "skip") return gate;
  if (!modelOutput.shouldContact) return { kind: "decline", reason: "model_declined" };
  const message = normalizeProactiveContactMessageText(modelOutput.message);
  if (message.length === 0) return { kind: "decline", reason: "model_declined" };
  return { kind: "deliver", message };
}
