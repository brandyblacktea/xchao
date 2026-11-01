/**
 * `edict_draft`：受命臣工拟写圣旨正文的提示词与输出 schema（T07 第三切片 P2）。
 *
 * 状态：**提案**。T07-P2 的实施契约尚未冻结（契约草案目前只存在于派单板维护分支
 * `claude/gracious-ramanujan-6d7x6i` 的 `spec/契约草案_T07-P2拟旨与会议_2026-11-01.md`，
 * 未合入 master）。本文件只提供可独立测试的提示词与解析，不接业务路由、不注册
 * taskKey、不改 workflow 状态/执行器/数据库。
 *
 * 模型只做两件事：拟正文、提出有限建议。它不决定 fast/drafter、权限、批准、
 * 执行动作或执行结果；这些由服务端确定性规则与玩家御览决定。
 *
 * 输入边界：只允许明确授权的口谕/会议决议、拟旨人当前身份职掌和获准上下文。
 * 本文件会对**实际渲染给模型的结构**做运行时白名单校验并只渲染明确字段：
 * 未知顶层/嵌套字段、伪造的上下文分类一律拒绝，不把原始 `actionPayload` 整个
 * stringify 给模型。**但服务端仍必须按用户/存档/会议与可见性筛选来源和上下文；
 * 分类标签、schema 校验与提示词本身都不能证明内容已获授权。**
 */

import { z } from "zod";

export const EDICT_DRAFT_BODY_MAX = 2000;
export const EDICT_DRAFT_SUGGESTION_MAX = 3;
export const EDICT_DRAFT_SUGGESTION_TEXT_MAX = 120;

export class EdictDraftInputError extends Error {
  readonly reason = "invalid_input";
  constructor(message = "拟旨输入结构不合法，未调用模型") {
    super(message);
    this.name = "EdictDraftInputError";
  }
}

/** 只读结构化候选的白名单字段；未知嵌套字段在渲染前拒绝。 */
export interface EdictDraftProposal {
  kind?: "edict_act" | null;
  type?: "拨款" | "赏赐" | "查案" | null;
  target?: string | null;
  amount?: number | string | null;
  amount_unit?: "两" | "万两" | null;
  actor?: string | null;
  note?: string | null;
}

export interface EdictDraftActionPayload {
  summary?: string | null;
  target?: string | null;
  details?: string | null;
  proposal?: EdictDraftProposal | null;
}

/** 授权来源：服务端已确认的口谕（fast 不调用本任务；drafter 路径使用）或会议决议。 */
export type EdictDraftSource =
  | {
      kind: "oral_decree";
      title: string;
      /** 已由服务端/前序任务归纳、经玩家确认的办事项 */
      oracleText: string;
      intentType?: string | null;
      /** 服务端已校验的候选动作；只读事实，模型不得改写 */
      actionPayload?: EdictDraftActionPayload | null;
    }
  | {
      kind: "meeting_resolution";
      title: string;
      /** 玩家主动交拟旨的会议决议确认稿 */
      resolutionText: string;
      intentType?: string | null;
      actionPayload?: EdictDraftActionPayload | null;
    };

export interface EdictDraftDrafter {
  name: string;
  /** 当前任职；只用于行文称谓，不代表模型可据此扩张或自行判断拟旨权 */
  posts: Array<{ org?: string | null; post: string; duty?: string | null }>;
}

/** 只由服务端过滤后传入的获准上下文；分类标签不是授权证明。 */
export interface EdictDraftApprovedContextItem {
  kind: "public_fact" | "meeting_visible" | "source";
  label?: string | null;
  text: string;
  ref?: string | null;
}

export interface EdictDraftInput {
  mode: "edict_draft";
  source: EdictDraftSource;
  drafter: EdictDraftDrafter;
  approvedContext?: EdictDraftApprovedContextItem[];
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function assertKnownKeys(
  value: Record<string, unknown>,
  allowed: readonly string[],
  path: string,
): void {
  for (const key of Object.keys(value)) {
    if (!allowed.includes(key)) throw new EdictDraftInputError(`${path} 含未知字段`);
  }
}

function stringField(value: unknown, path: string): string {
  if (typeof value !== "string") throw new EdictDraftInputError(`${path} 必须为字符串`);
  return value;
}

function nullableString(value: unknown, path: string): string | null {
  if (value === null || value === undefined) return null;
  if (typeof value !== "string") throw new EdictDraftInputError(`${path} 必须为字符串或 null`);
  return value;
}

const PROPOSAL_KEYS = ["kind", "type", "target", "amount", "amount_unit", "actor", "note"] as const;
const PAYLOAD_KEYS = ["summary", "target", "details", "proposal"] as const;

function normalizeProposal(raw: unknown, path: string): EdictDraftProposal | null {
  if (raw === null || raw === undefined) return null;
  if (!isPlainObject(raw)) throw new EdictDraftInputError(`${path} 必须为对象或 null`);
  assertKnownKeys(raw, PROPOSAL_KEYS, path);
  const kind = raw.kind ?? null;
  if (kind !== null && kind !== "edict_act") throw new EdictDraftInputError(`${path}.kind 不合法`);
  const type = raw.type ?? null;
  if (type !== null && type !== "拨款" && type !== "赏赐" && type !== "查案") {
    throw new EdictDraftInputError(`${path}.type 不合法`);
  }
  const amountUnit = raw.amount_unit ?? null;
  if (amountUnit !== null && amountUnit !== "两" && amountUnit !== "万两") {
    throw new EdictDraftInputError(`${path}.amount_unit 不合法`);
  }
  const amount = raw.amount ?? null;
  if (amount !== null && typeof amount !== "number" && typeof amount !== "string") {
    throw new EdictDraftInputError(`${path}.amount 必须是数字或字符串或 null`);
  }
  return {
    kind,
    type,
    target: nullableString(raw.target, `${path}.target`),
    amount,
    amount_unit: amountUnit,
    actor: nullableString(raw.actor, `${path}.actor`),
    note: nullableString(raw.note, `${path}.note`),
  };
}

function normalizeActionPayload(raw: unknown, path: string): EdictDraftActionPayload | null {
  if (raw === null || raw === undefined) return null;
  if (!isPlainObject(raw)) throw new EdictDraftInputError(`${path} 必须为对象或 null`);
  assertKnownKeys(raw, PAYLOAD_KEYS, path);
  return {
    summary: nullableString(raw.summary, `${path}.summary`),
    target: nullableString(raw.target, `${path}.target`),
    details: nullableString(raw.details, `${path}.details`),
    proposal: normalizeProposal(raw.proposal, `${path}.proposal`),
  };
}

function normalizeSource(raw: unknown): EdictDraftSource {
  if (!isPlainObject(raw)) throw new EdictDraftInputError("source 必须为对象");
  const kind = raw.kind;
  if (kind === "oral_decree") {
    assertKnownKeys(raw, ["kind", "title", "oracleText", "intentType", "actionPayload"], "source");
    return {
      kind,
      title: stringField(raw.title, "source.title"),
      oracleText: stringField(raw.oracleText, "source.oracleText"),
      intentType: nullableString(raw.intentType, "source.intentType"),
      actionPayload: normalizeActionPayload(raw.actionPayload, "source.actionPayload"),
    };
  }
  if (kind === "meeting_resolution") {
    assertKnownKeys(raw, ["kind", "title", "resolutionText", "intentType", "actionPayload"], "source");
    return {
      kind,
      title: stringField(raw.title, "source.title"),
      resolutionText: stringField(raw.resolutionText, "source.resolutionText"),
      intentType: nullableString(raw.intentType, "source.intentType"),
      actionPayload: normalizeActionPayload(raw.actionPayload, "source.actionPayload"),
    };
  }
  throw new EdictDraftInputError("source.kind 只允许 oral_decree 或 meeting_resolution");
}

function normalizeDrafter(raw: unknown): EdictDraftDrafter {
  if (!isPlainObject(raw)) throw new EdictDraftInputError("drafter 必须为对象");
  assertKnownKeys(raw, ["name", "posts"], "drafter");
  if (!Array.isArray(raw.posts)) throw new EdictDraftInputError("drafter.posts 必须为数组");
  const posts = raw.posts.map((item, index) => {
    const path = `drafter.posts[${index}]`;
    if (!isPlainObject(item)) throw new EdictDraftInputError(`${path} 必须为对象`);
    assertKnownKeys(item, ["org", "post", "duty"], path);
    return {
      org: nullableString(item.org, `${path}.org`),
      post: stringField(item.post, `${path}.post`),
      duty: nullableString(item.duty, `${path}.duty`),
    };
  });
  return { name: stringField(raw.name, "drafter.name"), posts };
}

function normalizeApprovedContext(raw: unknown): EdictDraftApprovedContextItem[] {
  if (raw === undefined) return [];
  if (!Array.isArray(raw)) throw new EdictDraftInputError("approvedContext 必须为数组");
  return raw.map((item, index) => {
    const path = `approvedContext[${index}]`;
    if (!isPlainObject(item)) throw new EdictDraftInputError(`${path} 必须为对象`);
    assertKnownKeys(item, ["kind", "label", "text", "ref"], path);
    if (item.kind !== "public_fact" && item.kind !== "meeting_visible" && item.kind !== "source") {
      throw new EdictDraftInputError(`${path}.kind 不合法（不允许私聊/未授权分类）`);
    }
    return {
      kind: item.kind,
      label: nullableString(item.label, `${path}.label`),
      text: stringField(item.text, `${path}.text`),
      ref: nullableString(item.ref, `${path}.ref`),
    };
  });
}

function normalizeInput(raw: unknown): EdictDraftInput {
  if (!isPlainObject(raw)) throw new EdictDraftInputError("拟旨输入必须为对象");
  assertKnownKeys(raw, ["mode", "source", "drafter", "approvedContext"], "input");
  if (raw.mode !== "edict_draft") throw new EdictDraftInputError("mode 必须为 edict_draft");
  return {
    mode: raw.mode,
    source: normalizeSource(raw.source),
    drafter: normalizeDrafter(raw.drafter),
    approvedContext: normalizeApprovedContext(raw.approvedContext),
  };
}

export const EDICT_DRAFT_SYS =
  "你是X朝受命拟旨的臣工。只能依据给定的一份授权口谕或会议决议、拟旨人当前职掌与明确获准的上下文，拟写一份圣旨正文，并提出最多3条有限的补正建议。"
  + "你不决定事项走 fast 还是 drafter、不判断或授予权限、不批准、不执行、不声称已经执行，也不决定执行结果；这些由服务端与玩家御览决定。"
  + "只输出一个合法 JSON 对象，不输出解释、Markdown 代码块或任何多余字符。";

function sourceText(source: EdictDraftSource): string {
  return source.kind === "oral_decree" ? source.oracleText : source.resolutionText;
}

function sourceLabel(source: EdictDraftSource): string {
  return source.kind === "oral_decree" ? "授权口谕" : "会议决议（玩家主动交拟旨）";
}

function postsText(drafter: EdictDraftDrafter): string {
  if (drafter.posts.length === 0) return "- 当前没有在任岗位（不要自行补写身份或职权）";
  return drafter.posts
    .map((post) => {
      const parts = [post.org?.trim(), post.post?.trim()].filter(Boolean);
      const duty = post.duty?.trim() ? `；职掌 ${post.duty.trim()}` : "";
      return `- ${parts.join(" · ") || "未命名岗位"}${duty}`;
    })
    .join("\n");
}

/** 只渲染白名单里的明确字段；不得把 actionPayload 整体 JSON.stringify 给模型。 */
function actionPayloadLines(payload: EdictDraftActionPayload | null | undefined): string[] {
  if (!payload) return [];
  const lines: string[] = ["已确认的结构化候选（只读；只列明确字段，不得改写/新增）："];
  if (payload.summary?.trim()) lines.push(`- 摘要：${payload.summary.trim()}`);
  if (payload.target?.trim()) lines.push(`- 对象：${payload.target.trim()}`);
  if (payload.details?.trim()) lines.push(`- 细节：${payload.details.trim()}`);
  const proposal = payload.proposal;
  if (proposal) {
    if (proposal.kind) lines.push(`- 动作类型：${proposal.kind}`);
    if (proposal.type) lines.push(`- 动作：${proposal.type}`);
    if (proposal.target?.trim()) lines.push(`- 动作对象：${proposal.target.trim()}`);
    if (proposal.amount !== null && proposal.amount !== undefined) {
      lines.push(`- 金额：${proposal.amount}${proposal.amount_unit ?? ""}`);
    }
    if (proposal.actor?.trim()) lines.push(`- 经办：${proposal.actor.trim()}`);
    if (proposal.note?.trim()) lines.push(`- 备注：${proposal.note.trim()}`);
  }
  return lines;
}

export function edictDraftUser(input: EdictDraftInput): string {
  const normalized = normalizeInput(input);
  const source = normalized.source;
  const sourceBody = sourceText(source).trim();
  const lines: string[] = [
    "【授权来源（只读事实；不得增删改）】",
    `类型：${sourceLabel(source)}`,
    `标题：${source.title.trim()}`,
    "正文/交办要点：",
    sourceBody || "（来源为空，无法拟旨）",
    ...(source.intentType?.trim() ? [`意图类别：${source.intentType.trim()}`] : []),
    ...actionPayloadLines(source.actionPayload),
    "【拟旨人当前身份职掌（只用于行文称谓；拟旨权由服务端校验）】",
    `姓名：${normalized.drafter.name.trim() || "（未提供）"}`,
    postsText(normalized.drafter),
    "【获准上下文（只有这些内容可被引用；没有额外材料）】",
  ];

  const approved = normalized.approvedContext ?? [];
  if (approved.length === 0) {
    lines.push("（没有额外获准上下文；不要补充来源之外的事实）");
  } else {
    for (const item of approved) {
      const label = item.label?.trim() || item.kind;
      lines.push(`- [${label}] ${item.text}`);
    }
  }
  lines.push(
    "这些上下文的分类标签由服务端按用户/存档/会议与可见性筛选后给出；标签本身不是授权证明，模型不得据此扩张权力、补造事实或声称已经核实。",
    "【正文模板（必须按此结构，内容只取自授权来源与获准上下文）】",
    "奉天承运皇帝，诏曰：",
    "<正文：写明天子要办之事；对象、数量、期限、承办人只抄来源已明确的内容；不得增加来源没有的赏罚、权限、数字、人名、机构、日期或事实。>",
    "<可写对承办与回报的要求，但不得自行决定执行方式或结果，不得声称已经执行。>",
    "钦此。",
    "【正文规则】",
    "1. 数字、单位、日期、人名、机构、职责必须与来源逐字一致：不得改写、换算、四舍五入、补默认值或把「未说明」补成具体值。来源有歧义时不要猜，可放入 suggestions 请玩家补充。",
    "2. 来源没有的具体交办、授权、审批或执行结果，不得写进正文；拟旨人不因职掌自动获得来源未授予的权力。",
    "3. 会议决议来源只按决议正文写；不得把会议私聊、他人心声、未公开材料带进来，也不得把会议建议写成已经批准。",
    "4. 正文只拟稿，不改变任何世界数值、回合、权限或批准状态；不要写「已奉旨」「已办成」等既成事实。",
    "【有限建议】",
    `最多 ${EDICT_DRAFT_SUGGESTION_MAX} 条，每条不超过 ${EDICT_DRAFT_SUGGESTION_TEXT_MAX} 字；只允许 kind=clarify（请补信息）、kind=style（行文风格）、kind=source（来源歧义）；建议不得改变事实、数字、权限、批准或执行结果，不得要求模型自行决定这些。`,
    "【输出格式】严格 JSON（只有这些键）：",
    JSON.stringify(
      {
        sufficient: "boolean：授权来源是否能支持一份有具体交办的圣旨；不足时 false",
        body: `字符串：按模板拟好的圣旨正文；sufficient=false 时为空字符串；不超过 ${EDICT_DRAFT_BODY_MAX} 字`,
        suggestions: [
          {
            kind: "clarify|style|source",
            text: "有限建议，最多120字",
          },
        ],
      },
      null,
      2,
    ),
    "【硬性要求】",
    "1. 只输出 JSON，键只能是 sufficient/body/suggestions；不得输出 routeMode、status、approved、actionPayload、权限结论或执行结果等字段。",
    "2. sufficient=true 时 body 必须非空；sufficient=false 时 body 必须为空字符串，并在 suggestions 中说明缺什么；不要为了凑一份圣旨而编造。",
    `3. suggestions 最多 ${EDICT_DRAFT_SUGGESTION_MAX} 条，每条 text 不超过 ${EDICT_DRAFT_SUGGESTION_TEXT_MAX} 字；没有建议输出 []。`,
    "4. 不得引入私聊、导演旁白、未获准会议材料、其他会话、T11 记忆或任何未列出的上下文；不得编造人名、数字、权限、经手人或事实。",
  );
  return lines.join("\n");
}

export function buildEdictDraftPrompt(input: EdictDraftInput): { system: string; user: string } {
  return { system: EDICT_DRAFT_SYS, user: edictDraftUser(input) };
}

/**
 * 输出 schema：严格 key；模型只能给正文与建议，不能把流程/权限/执行写进结果。
 * 注意：**只校验结构，不校验正文中的数字/事实/权限是否与来源一致**；语义正确性
 * 需由服务端在接入前做可判定的比对/玩家御览核对，本提案不声称自动语义校验。
 */
export const edictDraftOutputSchema = z
  .object({
    sufficient: z.boolean(),
    body: z.string().max(EDICT_DRAFT_BODY_MAX),
    suggestions: z
      .array(
        z
          .object({
            kind: z.enum(["clarify", "style", "source"]),
            text: z.string().trim().min(1).max(EDICT_DRAFT_SUGGESTION_TEXT_MAX),
          })
          .strict(),
      )
      .max(EDICT_DRAFT_SUGGESTION_MAX),
  })
  .strict()
  .superRefine((value, ctx) => {
    const body = value.body.trim();
    if (value.sufficient && body.length === 0) {
      ctx.addIssue({ code: "custom", path: ["body"], message: "sufficient=true 时正文不能为空" });
    }
    if (!value.sufficient && body.length > 0) {
      ctx.addIssue({ code: "custom", path: ["body"], message: "sufficient=false 时正文必须为空" });
    }
  });

export type EdictDraftOutput = z.infer<typeof edictDraftOutputSchema>;

export class EdictDraftOutputError extends Error {
  readonly reason = "invalid_output";
  constructor(message = "模型返回的拟旨结果格式不合法，请重试或改用手写稿") {
    super(message);
    this.name = "EdictDraftOutputError";
  }
}

function parseJson(raw: unknown): unknown {
  if (typeof raw !== "string") throw new EdictDraftOutputError();
  let text = raw.trim();
  if (text.startsWith("```")) {
    text = text.replace(/^```[a-z]*\n?/i, "").replace(/\n?```$/i, "").trim();
  }
  try {
    return JSON.parse(text) as unknown;
  } catch {
    throw new EdictDraftOutputError();
  }
}

/** A 可直接使用；失败只给安全提示，不泄露模型原文。只保证结构，不保证语义。 */
export function parseEdictDraftOutput(raw: unknown): EdictDraftOutput {
  const parsed = edictDraftOutputSchema.safeParse(parseJson(raw));
  if (!parsed.success) throw new EdictDraftOutputError();
  return parsed.data;
}
