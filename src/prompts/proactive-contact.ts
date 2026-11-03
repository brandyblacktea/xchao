/**
 * 对话外「情景主动联系」的独立提示词提案（SPEC §3.10.1 第二部分，T07-P2/D 提案）。
 *
 * **状态：提案，未接服务、未注册 taskKey、未上线。** 架构方案见
 * `spec/方案_对话外情景主动联系_2026-11-01.md`（方案不等于已实现）；#68 的对话内
 * 主动段（`initiative.ts`）也不能替代本文件。
 *
 * 调用前先走 `prepareProactiveContact` 的 fail-closed 门禁；只生成一条
 * “是否联系/联系什么”的文本候选；不建会话、不写 message、不投递、
 * 不调度、不改 workflow/世界/数值/回合。是否触发、频率、投递、模型行、开关与
 * 调度均由产品/主理后续裁决，本文件不写死。
 *
 * 输入边界：只接收**未来由服务端按 user/save/角色可见性筛选后**的本角色来源快照、
 * 身份与玩家允许的上下文。分类标签/schema/提示词本身不能证明内容真实获准；
 * 服务端过滤是未来接入门槛。其他角色私聊/心声、会议私密材料、导演旁白、
 * 未授权记忆不在输入契约里，运行时也会拒绝未知字段。
 */

import { z } from "zod";

import { SCALE_HARD_LINES, scaleLines } from "./content-scale";

export const PROACTIVE_MESSAGE_MAX = 500;

export class ProactiveContactInputError extends Error {
  readonly reason = "invalid_input";
  constructor(message = "主动联系输入结构不合法，未调用模型") {
    super(message);
    this.name = "ProactiveContactInputError";
  }
}

export type ProactiveSourceStatus = "valid" | "revoked" | "conflicting" | "missing";

export interface ProactiveSourceSnapshot {
  /** 只允许服务端已确认可见的公开事件/本角色收件/职责内待办 */
  kind: "public_event" | "self_inbox" | "own_todo";
  /** 服务端来源引用；非空仅是结构前提，未来服务端仍须验证真实性、归属、可见性与最新状态 */
  sourceRef: string;
  /** 服务端筛选后的快照文本；撤销/冲突/缺失时不渲染其内容 */
  text: string;
  turn?: number | null;
  status: ProactiveSourceStatus;
}

export interface ProactiveIdentity {
  name: string;
  persona?: string | null;
  conduct?: string | null;
  posts: Array<{ org?: string | null; post: string; duty?: string | null }>;
  /** 该角色的内容尺度（庄重/含蓄/亲密/自定义，空按含蓄） */
  scale?: string | null;
  scaleNote?: string | null;
}

export interface ProactivePlayerContext {
  /** 服务端/玩家设置给出的当前是否允许主动联系；false 时必须 skip */
  allowsContact: boolean;
  /** 玩家允许的偏好说明（如“最近不想谈某事”），不是私聊原文 */
  preferenceNote?: string | null;
  /** 仅服务端已确认可由该角色/玩家共享的上下文 */
  allowedContext?: Array<{ label?: string | null; text: string }>;
}

/**
 * 服务端在同一事务内鉴权后的租户/存档/角色 scope。
 * 不得由客户端自报当作权限；未来真实接线须在调用前与投递前重验。
 */
export interface ProactiveContactTrustedScope {
  userId: string;
  saveId: string;
  /** 角色稳定键（如 characterId 或 legacy 兼容键） */
  characterId: string;
}

/**
 * 来源授权与玩家开关的单调版本（epoch/revision）。
 * 撤销、重签、关闭再打开须递增；投递绑定必须与生成时一致，且不得低于绑定值。
 */
export interface ProactiveContactTrustedVersions {
  sourceAuthRevision: number;
  playerGateRevision: number;
}

export interface ProactiveContactInput {
  mode: "proactive_contact";
  identity: ProactiveIdentity;
  /** 来源缺失时为 null/undefined；撤销/冲突由服务端标记 */
  source?: ProactiveSourceSnapshot | null;
  player: ProactivePlayerContext;
  /** 服务端可信 scope；同正文不同 user/save/角色须区分 */
  trustedScope: ProactiveContactTrustedScope;
  /** 服务端单调版本；ABA 恢复后 revision 变化须 fail-closed */
  trustedVersions: ProactiveContactTrustedVersions;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function assertKnownKeys(value: Record<string, unknown>, allowed: readonly string[], path: string): void {
  for (const key of Object.keys(value)) {
    if (!allowed.includes(key)) throw new ProactiveContactInputError(`${path} 含未知字段`);
  }
}

function asString(value: unknown, path: string): string {
  if (typeof value !== "string") throw new ProactiveContactInputError(`${path} 必须为字符串`);
  return value;
}

function asNonEmptyString(value: unknown, path: string): string {
  const text = asString(value, path).trim();
  if (text.length === 0) throw new ProactiveContactInputError(`${path} 不能为空`);
  return text;
}

function asNonNegativeInt(value: unknown, path: string): number {
  if (typeof value !== "number" || !Number.isInteger(value) || value < 0) {
    throw new ProactiveContactInputError(`${path} 必须为非负整数`);
  }
  return value;
}

function optionalString(value: unknown, path: string): string | null {
  if (value === null || value === undefined) return null;
  if (typeof value !== "string") throw new ProactiveContactInputError(`${path} 必须为字符串或 null`);
  return value;
}

function normalizeSource(raw: unknown): ProactiveSourceSnapshot | null {
  if (raw === null || raw === undefined) return null;
  if (!isPlainObject(raw)) throw new ProactiveContactInputError("source 必须为对象或 null");
  assertKnownKeys(raw, ["kind", "sourceRef", "text", "turn", "status"], "source");
  const kind = raw.kind;
  if (kind !== "public_event" && kind !== "self_inbox" && kind !== "own_todo") {
    throw new ProactiveContactInputError("source.kind 不合法");
  }
  const status = raw.status;
  if (status !== "valid" && status !== "revoked" && status !== "conflicting" && status !== "missing") {
    throw new ProactiveContactInputError("source.status 不合法");
  }
  const turn = raw.turn ?? null;
  if (turn !== null && typeof turn !== "number") {
    throw new ProactiveContactInputError("source.turn 必须为数字或 null");
  }
  return {
    kind,
    sourceRef: asString(raw.sourceRef, "source.sourceRef"),
    text: asString(raw.text, "source.text"),
    turn,
    status,
  };
}

function normalizeIdentity(raw: unknown): ProactiveIdentity {
  if (!isPlainObject(raw)) throw new ProactiveContactInputError("identity 必须为对象");
  assertKnownKeys(raw, ["name", "persona", "conduct", "posts", "scale", "scaleNote"], "identity");
  if (!Array.isArray(raw.posts)) throw new ProactiveContactInputError("identity.posts 必须为数组");
  const posts = raw.posts.map((item, index) => {
    const path = `identity.posts[${index}]`;
    if (!isPlainObject(item)) throw new ProactiveContactInputError(`${path} 必须为对象`);
    assertKnownKeys(item, ["org", "post", "duty"], path);
    return {
      org: optionalString(item.org, `${path}.org`),
      post: asString(item.post, `${path}.post`),
      duty: optionalString(item.duty, `${path}.duty`),
    };
  });
  return {
    name: asString(raw.name, "identity.name"),
    persona: optionalString(raw.persona, "identity.persona"),
    conduct: optionalString(raw.conduct, "identity.conduct"),
    posts,
    scale: optionalString(raw.scale, "identity.scale"),
    scaleNote: optionalString(raw.scaleNote, "identity.scaleNote"),
  };
}

function normalizeTrustedScope(raw: unknown): ProactiveContactTrustedScope {
  if (!isPlainObject(raw)) throw new ProactiveContactInputError("trustedScope 必须为对象");
  assertKnownKeys(raw, ["userId", "saveId", "characterId"], "trustedScope");
  return {
    userId: asNonEmptyString(raw.userId, "trustedScope.userId"),
    saveId: asNonEmptyString(raw.saveId, "trustedScope.saveId"),
    characterId: asNonEmptyString(raw.characterId, "trustedScope.characterId"),
  };
}

function normalizeTrustedVersions(raw: unknown): ProactiveContactTrustedVersions {
  if (!isPlainObject(raw)) throw new ProactiveContactInputError("trustedVersions 必须为对象");
  assertKnownKeys(raw, ["sourceAuthRevision", "playerGateRevision"], "trustedVersions");
  return {
    sourceAuthRevision: asNonNegativeInt(raw.sourceAuthRevision, "trustedVersions.sourceAuthRevision"),
    playerGateRevision: asNonNegativeInt(raw.playerGateRevision, "trustedVersions.playerGateRevision"),
  };
}

function normalizePlayer(raw: unknown): ProactivePlayerContext {
  if (!isPlainObject(raw)) throw new ProactiveContactInputError("player 必须为对象");
  assertKnownKeys(raw, ["allowsContact", "preferenceNote", "allowedContext"], "player");
  if (typeof raw.allowsContact !== "boolean") {
    throw new ProactiveContactInputError("player.allowsContact 必须为布尔值");
  }
  const allowed = raw.allowedContext;
  if (allowed !== undefined && !Array.isArray(allowed)) {
    throw new ProactiveContactInputError("player.allowedContext 必须为数组");
  }
  const allowedContext = (allowed ?? []).map((item, index) => {
    const path = `player.allowedContext[${index}]`;
    if (!isPlainObject(item)) throw new ProactiveContactInputError(`${path} 必须为对象`);
    assertKnownKeys(item, ["label", "text"], path);
    return { label: optionalString(item.label, `${path}.label`), text: asString(item.text, `${path}.text`) };
  });
  return {
    allowsContact: raw.allowsContact,
    preferenceNote: optionalString(raw.preferenceNote, "player.preferenceNote"),
    allowedContext,
  };
}

function normalizeInput(raw: unknown): ProactiveContactInput {
  if (!isPlainObject(raw)) throw new ProactiveContactInputError("主动联系输入必须为对象");
  assertKnownKeys(raw, ["mode", "identity", "source", "player", "trustedScope", "trustedVersions"], "input");
  if (raw.mode !== "proactive_contact") throw new ProactiveContactInputError("mode 必须为 proactive_contact");
  return {
    mode: raw.mode,
    identity: normalizeIdentity(raw.identity),
    source: normalizeSource(raw.source),
    player: normalizePlayer(raw.player),
    trustedScope: normalizeTrustedScope(raw.trustedScope),
    trustedVersions: normalizeTrustedVersions(raw.trustedVersions),
  };
}

/** 服务端门禁/指纹用：与 prompt 构造相同的输入规范化（fail-closed）。 */
export function normalizeProactiveContactInput(raw: unknown): ProactiveContactInput {
  return normalizeInput(raw);
}

export const PROACTIVE_CONTACT_SYS =
  "你是X朝的一个角色。服务端会把该角色有权看到的一份来源快照、身份与玩家允许的上下文交给你。"
  + "只有当这份可见来源有效、足够且玩家允许时，你才可以主动给皇上写一条自然、简短的联系消息；否则必须保持安静。"
  + "你不能替皇上决定、发号施令、声称已经执行、创建旨意/提案、推进回合、修改世界或数值，也不能编造人名、数字、日期、职责或事件。"
  + "只输出一个合法 JSON 对象，不输出解释、Markdown 代码块或任何多余字符。";

function postsText(identity: ProactiveIdentity): string {
  if (identity.posts.length === 0) return "- 当前没有在任岗位（不要自行补写身份或职责）";
  return identity.posts
    .map((post) => {
      const parts = [post.org?.trim(), post.post?.trim()].filter(Boolean);
      const duty = post.duty?.trim() ? `；职掌 ${post.duty.trim()}` : "";
      return `- ${parts.join(" · ") || "未命名岗位"}${duty}`;
    })
    .join("\n");
}

function sourceSection(source: ProactiveSourceSnapshot | null): string[] {
  if (!source) return ["来源状态：缺失（不可据此编造联系理由）"];
  if (source.status !== "valid") {
    return [
      `来源状态：${source.status === "revoked" ? "已撤销" : source.status === "conflicting" ? "与当前状态冲突" : "缺失"}（不可据此联系）`,
      "来源原文：不渲染（非有效来源）",
    ];
  }
  return [
    "来源状态：服务端已筛选为可见且有效",
    `来源类型：${source.kind}`,
    `来源引用：${source.sourceRef}`,
    ...(source.turn !== null && source.turn !== undefined ? [`来源回合：第 ${source.turn} 回合`] : []),
    "来源快照：",
    source.text.trim() || "（来源为空）",
  ];
}

function renderProactiveContactUser(normalized: ProactiveContactInput): string {
  const identity = normalized.identity;
  const source = normalized.source;
  const player = normalized.player;
  const lines: string[] = [
    "【角色身份】",
    `姓名：${identity.name.trim() || "（未提供）"}`,
    `个性：${identity.persona?.trim() || "（未提供；不要自行补写身世）"}`,
    `行事风格：${identity.conduct?.trim() || "（未提供）"}`,
    "当前任职职掌：",
    postsText(identity),
    ...scaleLines(identity.scale ?? null, identity.scaleNote ?? null),
    "【唯一可见来源快照（服务端筛选；分类标签不是授权证明）】",
    ...sourceSection(source ?? null),
    "【玩家允许的上下文（只有这些可由角色/玩家共享；不得再推断或读取其他材料）】",
  ];

  const allowed = player.allowedContext ?? [];
  if (allowed.length === 0) {
    lines.push("（没有额外允许的上下文；不要补充来源之外的内容）");
  } else {
    for (const item of allowed) lines.push(`- [${item.label?.trim() || "上下文"}] ${item.text}`);
  }
  if (player.preferenceNote?.trim()) lines.push(`玩家偏好：${player.preferenceNote.trim()}`);

  lines.push(
    "【是否联系】",
    "1. 以下任一情况必须输出 shouldContact=false、message 为空字符串：来源缺失、来源已撤销、来源与当前状态冲突、来源不足以支持一条有依据的联系、玩家当前不允许主动联系。不要编造理由，也不要假装已经联系过。",
    "2. 只有来源有效、足够且玩家允许时才可以 shouldContact=true；message 只能依据上述来源、角色身份和允许上下文，写一条自然、简短的消息。",
    "3. 可以自然提出建议、表达关切或追问，但只是角色的话：不替皇上决定、不发号施令、不声称已经执行、不创建旨意/提案、不推进回合、不改变世界或数值。",
    "4. 不得编造来源没有的人名、数字、日期、职责、事件、数字金额或进度；不得引用其他角色私聊、他人心声、会议私密材料、导演旁白、未授权记忆或任何未列出的上下文。",
    "5. 分类标签只是服务端筛选结果的形状说明，不是“内容已授权”的证明；不要据标签扩展可见范围。",
    "6. 不讨论默认开关、频率、投递样式、模型行或调度；这些由产品/主理裁决，不是你的决定。",
    "【输出格式】严格 JSON（只有这些键）：",
    JSON.stringify(
      {
        shouldContact: "boolean：是否发送一条主动联系消息",
        message: `字符串：要发的消息；shouldContact=false 时必须为空字符串；≤${PROACTIVE_MESSAGE_MAX} 字`,
      },
      null,
      2,
    ),
    "【硬性要求】",
    "1. 只输出 JSON，键只能是 shouldContact/message；不得输出收件人、投递状态、已读、workflow、routeMode、actionPayload 等字段。",
    "2. shouldContact=true 时 message 必须非空；shouldContact=false 时 message 必须为空字符串。",
    "3. 消息是角色写给皇上的话，不是系统通知、不是事实公报，也不得声称已经发出或已经联系。",
  );
  return lines.join("\n");
}

/**
 * 调用前 fail-closed 门禁：先校验输入结构，再按玩家开关、来源状态与空正文决定
 * 是否构造 prompt。skip 分支不渲染、不构造任何供模型调用的 prompt。
 *
 * 注意：这只是本模块的纯门禁。未来服务接入仍必须取**最新服务端**来源/权限/开关
 * 状态，在调用前和投递前重新执行门禁；调用前 skip → 零调用；调用中状态变化 →
 * 重检 skip、禁止写回与投递，已发生调用与费用如实记录（取消/追回不本模块承诺）。
 * 不能把本提示词或模型自报 shouldContact 当作授权。非空 sourceRef 只是结构前提，
 * 真实性/归属/可见性须服务端验证。来源相关性、频率等产品参数不在本门禁里裁决。
 */
export type ProactiveContactSkipReason =
  | "player_disabled"
  | "source_missing"
  | "source_revoked"
  | "source_conflicting"
  | "source_empty"
  | "source_ref_empty";

export type ProactiveContactGateResult =
  | { kind: "skip"; reason: ProactiveContactSkipReason }
  | { kind: "ready"; prompt: { system: string; user: string } };

export class ProactiveContactSkippedError extends Error {
  constructor(public readonly reason: ProactiveContactSkipReason) {
    super("当前不应生成主动联系，本次跳过");
    this.name = "ProactiveContactSkippedError";
  }
}

export function prepareProactiveContact(input: ProactiveContactInput): ProactiveContactGateResult {
  const normalized = normalizeInput(input);
  // 1) 玩家关闭：确定性 skip，不进入来源渲染/模型路径。
  if (!normalized.player.allowsContact) return { kind: "skip", reason: "player_disabled" };
  const source = normalized.source;
  // 2) 来源缺失/撤销/冲突：确定性 skip，不渲染来源原文。
  if (!source) return { kind: "skip", reason: "source_missing" };
  if (source.status === "missing") return { kind: "skip", reason: "source_missing" };
  if (source.status === "revoked") return { kind: "skip", reason: "source_revoked" };
  if (source.status === "conflicting") return { kind: "skip", reason: "source_conflicting" };
  // 3) 有效来源但正文为空：不把空来源当联系理由。
  if (source.text.trim().length === 0) return { kind: "skip", reason: "source_empty" };
  // 4) 有效来源且正文非空，但来源引用纯空白：无法稳定回查/去重，不构造 prompt。
  if (source.sourceRef.trim().length === 0) return { kind: "skip", reason: "source_ref_empty" };
  return { kind: "ready", prompt: { system: PROACTIVE_CONTACT_SYS, user: renderProactiveContactUser(normalized) } };
}

export function buildProactiveContactPrompt(input: ProactiveContactInput): { system: string; user: string } {
  const result = prepareProactiveContact(input);
  if (result.kind === "skip") throw new ProactiveContactSkippedError(result.reason);
  return result.prompt;
}

/** 输出只校验结构与长度；是否真的适合联系、事实/授权是否正确，不由解析器保证。 */
export const proactiveContactOutputSchema = z
  .object({
    shouldContact: z.boolean(),
    message: z.string().max(PROACTIVE_MESSAGE_MAX),
  })
  .strict()
  .superRefine((value, ctx) => {
    const message = value.message.trim();
    if (value.shouldContact && message.length === 0) {
      ctx.addIssue({ code: "custom", path: ["message"], message: "shouldContact=true 时消息不能为空" });
    }
    if (!value.shouldContact && message.length > 0) {
      ctx.addIssue({ code: "custom", path: ["message"], message: "shouldContact=false 时消息必须为空" });
    }
  });

export type ProactiveContactOutput = z.infer<typeof proactiveContactOutputSchema>;

export class ProactiveContactOutputError extends Error {
  readonly reason = "invalid_output";
  constructor(message = "模型返回的主动联系结果格式不合法，本次不发送") {
    super(message);
    this.name = "ProactiveContactOutputError";
  }
}

function parseJson(raw: unknown): unknown {
  if (typeof raw !== "string") throw new ProactiveContactOutputError();
  let text = raw.trim();
  if (text.startsWith("```")) {
    text = text.replace(/^```[a-z]*\n?/i, "").replace(/\n?```$/i, "").trim();
  }
  try {
    return JSON.parse(text) as unknown;
  } catch {
    throw new ProactiveContactOutputError();
  }
}

function normalizeOutputMessage(message: string): string {
  const trimmed = message.trim();
  return trimmed.length === 0 ? "" : trimmed;
}

/** A 未来可直接使用；失败只给安全提示，不泄露模型原文。空白 message 先规范化为 `""`。 */
export function parseProactiveContactOutput(raw: unknown): ProactiveContactOutput {
  const payload = parseJson(raw);
  const normalized =
    isPlainObject(payload) && typeof payload.message === "string"
      ? { ...payload, message: normalizeOutputMessage(payload.message) }
      : payload;
  const parsed = proactiveContactOutputSchema.safeParse(normalized);
  if (!parsed.success) throw new ProactiveContactOutputError();
  return parsed.data;
}

// 保证两条底线随本文件一起可被检查（真正渲染在 scaleLines 内）。
export const PROACTIVE_SAFETY_LINES = SCALE_HARD_LINES;
