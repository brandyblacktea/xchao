/**
 * 对话外「情景主动联系」的独立提示词提案（SPEC §3.10.1 第二部分，T07-P2/D 提案）。
 *
 * **状态：提案，未接服务、未注册 taskKey、未上线。** 架构方案见
 * `spec/方案_对话外情景主动联系_2026-11-01.md`（方案不等于已实现）；#68 的对话内
 * 主动段（`initiative.ts`）也不能替代本文件。
 *
 * 只生成一条“是否联系/联系什么”的文本候选；不建会话、不写 message、不投递、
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
  /** 服务端来源引用；仅用于服务端回查，不是授权证明 */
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

export interface ProactiveContactInput {
  mode: "proactive_contact";
  identity: ProactiveIdentity;
  /** 来源缺失时为 null/undefined；撤销/冲突由服务端标记 */
  source?: ProactiveSourceSnapshot | null;
  player: ProactivePlayerContext;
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
  assertKnownKeys(raw, ["mode", "identity", "source", "player"], "input");
  if (raw.mode !== "proactive_contact") throw new ProactiveContactInputError("mode 必须为 proactive_contact");
  return {
    mode: raw.mode,
    identity: normalizeIdentity(raw.identity),
    source: normalizeSource(raw.source),
    player: normalizePlayer(raw.player),
  };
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

export function proactiveContactUser(input: ProactiveContactInput): string {
  const normalized = normalizeInput(input);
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

export function buildProactiveContactPrompt(input: ProactiveContactInput): { system: string; user: string } {
  return { system: PROACTIVE_CONTACT_SYS, user: proactiveContactUser(input) };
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

/** A 未来可直接使用；失败只给安全提示，不泄露模型原文。 */
export function parseProactiveContactOutput(raw: unknown): ProactiveContactOutput {
  const parsed = proactiveContactOutputSchema.safeParse(parseJson(raw));
  if (!parsed.success) throw new ProactiveContactOutputError();
  return parsed.data;
}

// 保证两条底线随本文件一起可被检查（真正渲染在 scaleLines 内）。
export const PROACTIVE_SAFETY_LINES = SCALE_HARD_LINES;
