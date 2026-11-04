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
  normalizeProactiveContactInput,
  parseProactiveContactOutput,
  prepareProactiveContact,
  proactiveContactOutputSchema,
  type ProactiveContactInput,
  type ProactiveContactOutput,
  type ProactiveContactTrustedScope,
  type ProactiveContactTrustedVersions,
  type ProactiveIdentity,
  type ProactivePlayerContext,
  type ProactiveSourceSnapshot,
} from "@/prompts/proactive-contact";

export type {
  ProactiveContactGateResult,
  ProactiveContactInput,
  ProactiveContactOutput,
  ProactiveContactSkipReason,
} from "@/prompts/proactive-contact";
export {
  ProactiveContactInputError,
  ProactiveContactOutputError,
  ProactiveContactSkippedError,
  PROACTIVE_MESSAGE_MAX,
};

/** 调用前 fail-closed 门禁（与 `prepareProactiveContact` 相同，供服务端显式引用）。 */
export function gateProactiveContactBeforeModel(
  input: ProactiveContactInput,
): import("@/prompts/proactive-contact").ProactiveContactGateResult {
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

declare const trustedProactiveContactModelOutputBrand: unique symbol;

/**
 * 仅能通过 `trustProactiveContactModelOutput` / `sealTrustedProactiveContactModelOutput` 获得；
 * 投递 helper 在运行时仍复验 schema，防止 TS 断言绕过。
 */
export type TrustedProactiveContactModelOutput = ProactiveContactOutput & {
  readonly [trustedProactiveContactModelOutputBrand]: true;
};

function fingerprintScope(scope: ProactiveContactTrustedScope): string {
  return JSON.stringify({
    userId: scope.userId,
    saveId: scope.saveId,
    characterId: scope.characterId,
  });
}

function fingerprintTrustedVersions(versions: ProactiveContactTrustedVersions): string {
  return JSON.stringify({
    sourceAuthRevision: versions.sourceAuthRevision,
    playerGateRevision: versions.playerGateRevision,
  });
}

function fingerprintSource(source: ProactiveSourceSnapshot | null | undefined): string {
  if (!source) return "source:null";
  return JSON.stringify({
    kind: source.kind,
    sourceRef: source.sourceRef,
    text: source.text,
    turn: source.turn ?? null,
    status: source.status,
  });
}

function fingerprintIdentity(identity: ProactiveIdentity): string {
  const posts = [...identity.posts]
    .map((post) => ({
      org: post.org ?? null,
      post: post.post,
      duty: post.duty ?? null,
    }))
    .sort((a, b) => `${a.post}\0${a.org ?? ""}`.localeCompare(`${b.post}\0${b.org ?? ""}`));
  return JSON.stringify({
    name: identity.name,
    persona: identity.persona ?? null,
    conduct: identity.conduct ?? null,
    posts,
    scale: identity.scale ?? null,
    scaleNote: identity.scaleNote ?? null,
  });
}

function fingerprintPlayerGate(player: ProactivePlayerContext): string {
  const allowedContext = [...(player.allowedContext ?? [])]
    .map((item) => ({ label: item.label ?? null, text: item.text }))
    .sort((a, b) => `${a.text}\0${a.label ?? ""}`.localeCompare(`${b.text}\0${b.label ?? ""}`));
  return JSON.stringify({
    allowsContact: player.allowsContact,
    preferenceNote: player.preferenceNote ?? null,
    allowedContext,
  });
}

/**
 * 模型调用开始时绑定：可信 scope、单调授权版本、来源快照、角色身份、玩家开关/允许上下文。
 * 投递前必须与当前服务端状态一致，否则禁止投递（含跨档/跨角色、ABA 恢复、有效来源 A→B 切换、撤销、在途变更）。
 */
export interface ProactiveContactGenerationBinding {
  scopeFingerprint: string;
  trustedVersionsFingerprint: string;
  sourceFingerprint: string;
  identityFingerprint: string;
  playerGateFingerprint: string;
}

export function captureProactiveContactGenerationBinding(input: ProactiveContactInput): ProactiveContactGenerationBinding {
  const normalized = normalizeProactiveContactInput(input);
  return {
    scopeFingerprint: fingerprintScope(normalized.trustedScope),
    trustedVersionsFingerprint: fingerprintTrustedVersions(normalized.trustedVersions),
    sourceFingerprint: fingerprintSource(normalized.source),
    identityFingerprint: fingerprintIdentity(normalized.identity),
    playerGateFingerprint: fingerprintPlayerGate(normalized.player),
  };
}

function trustedVersionsNotStale(
  bound: ProactiveContactGenerationBinding,
  current: ProactiveContactTrustedVersions,
): boolean {
  const boundVersions = JSON.parse(bound.trustedVersionsFingerprint) as ProactiveContactTrustedVersions;
  return (
    current.sourceAuthRevision >= boundVersions.sourceAuthRevision &&
    current.playerGateRevision >= boundVersions.playerGateRevision
  );
}

export function proactiveContactGenerationBindingMatches(
  bound: ProactiveContactGenerationBinding,
  currentInput: ProactiveContactInput,
): boolean {
  const normalized = normalizeProactiveContactInput(currentInput);
  if (!trustedVersionsNotStale(bound, normalized.trustedVersions)) return false;
  const current = captureProactiveContactGenerationBinding(normalized);
  return (
    bound.scopeFingerprint === current.scopeFingerprint &&
    bound.trustedVersionsFingerprint === current.trustedVersionsFingerprint &&
    bound.sourceFingerprint === current.sourceFingerprint &&
    bound.identityFingerprint === current.identityFingerprint &&
    bound.playerGateFingerprint === current.playerGateFingerprint
  );
}

/** 解析模型 JSON 并标记为投递链路可信（仍会在投递前复验）。 */
export function trustProactiveContactModelOutput(raw: unknown): TrustedProactiveContactModelOutput {
  return sealTrustedProactiveContactModelOutput(parseAndNormalizeProactiveContactModelOutput(raw));
}

/** 已走 parser 的结果密封为可信类型（供测试或服务内传递）。 */
export function sealTrustedProactiveContactModelOutput(parsed: ProactiveContactOutput): TrustedProactiveContactModelOutput {
  assertProactiveContactOutputValidForDelivery(parsed);
  return parsed as TrustedProactiveContactModelOutput;
}

function assertProactiveContactOutputValidForDelivery(output: ProactiveContactOutput): void {
  const parsed = proactiveContactOutputSchema.safeParse(output);
  if (!parsed.success) throw new ProactiveContactOutputError();
  const message = normalizeProactiveContactMessageText(parsed.data.message);
  if (parsed.data.shouldContact && message.length === 0) throw new ProactiveContactOutputError();
  if (!parsed.data.shouldContact && message.length > 0) throw new ProactiveContactOutputError();
  if (parsed.data.shouldContact && message.length > PROACTIVE_MESSAGE_MAX) throw new ProactiveContactOutputError();
}

function revalidateTrustedOutputForDelivery(
  modelOutput: TrustedProactiveContactModelOutput,
): ProactiveContactOutput | null {
  if (!isPlainObject(modelOutput)) return null;
  const parsed = proactiveContactOutputSchema.safeParse(modelOutput);
  if (!parsed.success) return null;
  const message = normalizeProactiveContactMessageText(parsed.data.message);
  if (parsed.data.shouldContact && message.length === 0) return null;
  if (!parsed.data.shouldContact && message.length > 0) return null;
  if (parsed.data.shouldContact && message.length > PROACTIVE_MESSAGE_MAX) return null;
  return {
    shouldContact: parsed.data.shouldContact,
    message: parsed.data.shouldContact ? message : "",
  };
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * 投递前重检：
 * 1) 当前输入过 fail-closed 门禁（撤销/冲突/玩家关闭等）；
 * 2) 当前输入指纹与生成时绑定一致（防跨 user/save/角色、版本回退、跨来源/身份/开关/content 漂移）；
 * 3) 模型输出在边界内复验（长度/空白/多余字段不可绕过）。
 */
export type ProactiveContactDeliverySkipReason =
  | import("@/prompts/proactive-contact").ProactiveContactSkipReason
  | "generation_context_changed";

export type ProactiveContactDeliveryAssessment =
  | { kind: "skip"; reason: ProactiveContactDeliverySkipReason }
  | { kind: "decline"; reason: "model_declined" | "invalid_model_output" }
  | { kind: "deliver"; message: string };

export function assessProactiveContactBeforeDelivery(
  currentInput: ProactiveContactInput,
  generationBinding: ProactiveContactGenerationBinding,
  modelOutput: TrustedProactiveContactModelOutput,
): ProactiveContactDeliveryAssessment {
  const normalizedInput = normalizeProactiveContactInput(currentInput);
  const gate = gateProactiveContactBeforeModel(normalizedInput);
  if (gate.kind === "skip") return gate;

  if (!proactiveContactGenerationBindingMatches(generationBinding, normalizedInput)) {
    return { kind: "skip", reason: "generation_context_changed" };
  }

  const validated = revalidateTrustedOutputForDelivery(modelOutput);
  if (!validated) return { kind: "decline", reason: "invalid_model_output" };
  if (!validated.shouldContact) return { kind: "decline", reason: "model_declined" };
  return { kind: "deliver", message: validated.message };
}
