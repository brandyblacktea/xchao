/**
 * 传口谕提示词模板（T07 切片一 · 契约 §2.2）。
 *
 * 职责：
 * 负责根据皇帝对臣工的口谕或对话台词，提炼治理事项的拟办意图、草案标题与候选指令载荷。
 * 严格只输入纯台词（动作、心声已被剥离）与可选的圣意原文补充。
 */

import { speechOnly } from "@/lib/chat/stage-directions";

export interface StoryInterpretInput {
  speechText: string;
  oracleTextOverride?: string | null;
}

export const STORY_INTERPRET_SYS =
  "你是X朝翰林院拟旨官（内阁中书舍人）。负责根据皇帝对臣工的口谕或对话台词，提炼治理事项的拟办意图、草案标题与候选指令载荷。必须严格输出且只输出一个合法的 JSON 对象，不输出任何多余字符、解释或 Markdown 代码块标记。";

export function storyInterpretUser(input: StoryInterpretInput): string {
  const lines: string[] = [
    `【口谕台词（唯一对话事实来源）】${input.speechText}`,
  ];
  if (input.oracleTextOverride && input.oracleTextOverride.trim()) {
    lines.push(`【圣意原文/补充说明】${input.oracleTextOverride.trim()}`);
  }
  lines.push(
    "【输出格式】严格 JSON 格式：",
    JSON.stringify(
      {
        title: "草案标题（15字以内简明概括，如：查勘河工银两谕、整饬京营兵备奏办等）",
        detectedIntentType: "oral_edict 或其他业务意图类别（如：appointment, censure, tax, border 等）",
        actionPayload: {
          summary: "治理事项具体内容摘要或执行要点",
          target: "涉及的角色、部门或地区（若无则填 null）",
          details: "拟办具体建议或条款",
          proposal: {
            kind: "edict_act（仅当台词明确要求拨款/赏赐/查案时填 'edict_act'；否则整个 proposal 填 null）",
            type: "拨款/赏赐/查案（只能是这三类之一；无法确定则填 null）",
            target: "执行对象：人名或机构（必须台词中明确出现；否则填 null，不得推断）",
            amount: "银两数额：JSON 数字或纯数字字符串（必须台词中明确出现；否则填 null，不得推断）",
            amount_unit: "金额单位：只能是 '两' 或 '万两'（必须与 amount 同时给出；台词未说明单位或单位有歧义时填 null，不得推断）",
            actor: "主办大臣姓名（仅当台词明确点名经办人时填；否则填 null，不得推断）",
            note: "备注（没有则填 null）",
          },
        },
      },
      null,
      2,
    ),
    "【要求】",
    "1. 必须输出合法 JSON 对象，包含 title（字符串）、detectedIntentType（字符串）和 actionPayload（对象）。",
    "2. 标题（title）务必精炼通达，概括圣意要点。",
    "3. 意图类型（detectedIntentType）若无明确其它特定归属，请使用 'oral_edict'。",
    "4. 绝不凭空捏造未提及的银两、粮草或虚构人物；不确定的参数留空或在 summary 中简要说明。",
    "5. actionPayload.proposal 是供服务端确定性构建可执行命令的结构化提案：kind 首期只能是 'edict_act' 或 null；type 只能是 拨款/赏赐/查案 之一或 null；target、amount、amount_unit、actor 只填台词中已明确出现的信息。",
    "6. **台词没有出现的金额、人物、机构一律填 null，绝不推断、绝不猜测、绝不补默认值**（例如不得默认内帑/太仓，不得凭常识补人物或金额）；若无法确定动作类型与参数，整个 proposal 填 null。",
    "7. 金额必须同时给出 amount 与 amount_unit：amount_unit 只能是 '两' 或 '万两'。台词只说「赏银」「拨款」而没带单位、或单位有歧义（如只说「万」）时，amount_unit 填 null，**不得把「赏银」自行推断为万两**；服务端会要求玩家补单位，不猜。",
    "8. actor 只在台词明确点名经办大臣时填姓名；主语是皇帝本人或未点名经办人时一律填 null，不得推断。拨款、查案的 actor 由服务端要求必填；赏赐可以缺省（缺省时由引擎按出处默认，不得自行补人名）。",
  );
  return lines.join("\n");
}

export function buildStoryInterpretPrompt(input: StoryInterpretInput): {
  system: string;
  user: string;
} {
  return { system: STORY_INTERPRET_SYS, user: storyInterpretUser(input) };
}

/*
 * T07 第三切片 P1：整段召见成谕（SPEC §4.9 / 决策_传口谕召见成谕与拟旨状态）。
 *
 * 本文件只提供提示词；取消息、去重、落库、走 workflow 的生产逻辑由 A 实现。
 * 触发策略沿用 T11 7.3 裁决：只在玩家点「传口谕」显式入口时调用，
 * 普通聊天、导演旁白、会议材料都不进入本 prompt。
 */

/** 单条模式（与现方案 A 兼容） / 整段召见模式。 */
export type StoryInterpretMode = "single_message" | "summon";

export interface StoryInterpretTurn {
  /** 玩家或角色；顺序即召见内的发生顺序 */
  role: "player" | "character";
  /** 角色发言的显示名；玩家发言忽略（统一显示为「皇上」） */
  speaker?: string | null;
  /** 原始消息正文；提示词会再执行 speechOnly，动作/心声不会进入模型输入 */
  body: string;
}

export interface SummonStoryInterpretInput {
  mode: "summon";
  /** 同一 conversation + summonNo 下的已完成消息，按时间顺序 */
  turns: StoryInterpretTurn[];
}

/**
 * 整段召见的 system。与单条 system 分开，避免把「一条台词」的语义
 * 误用于多轮摘要；输出 schema 由 `src/lib/workflow/story-interpret-schema.ts` 校验。
 */
export const STORY_INTERPRET_SUMMON_SYS =
  "你是X朝翰林院拟旨官（内阁中书舍人）。现在拿到的是同一场召见（同一 summonNo）内、按时间顺序排列的多轮皇上与臣工台词，"
  + "其中动作与心理活动已被剔除。请结合这些台词归纳出皇上本场真正要办的『要办之事』，并给出治理草稿候选。"
  + "你只输出一个合法 JSON 对象，不输出解释、Markdown 代码块或任何多余字符。";

/** 把一条召见消息压成「说话人：纯台词」；动作/心声由 speechOnly 去掉。 */
function formatSummonTurn(turn: StoryInterpretTurn): string {
  const speech = speechOnly(typeof turn.body === "string" ? turn.body : "").trim();
  const label = turn.role === "player" ? "皇上" : (turn.speaker?.trim() || "角色");
  return `${label}：${speech}`;
}

/** 整段召见的 user：多轮台词 + 严格输出 schema + fail closed 规则。 */
export function summonStoryInterpretUser(input: SummonStoryInterpretInput): string {
  const turns = Array.isArray(input.turns) ? input.turns : [];
  const formatted = turns
    .map((turn) => formatSummonTurn(turn))
    .filter((line) => !line.endsWith("："));
  const lines: string[] = [
    "【整段召见（同一 summonNo，时间顺序；只含台词，动作/心声不参与抽取）】",
    formatted.length > 0 ? formatted.join("\n") : "（本段没有可抽取的台词）",
    "【任务】",
    "1. 从整段召见中归纳皇上本场要办的具体事项；`oracleText` 应让读者看懂『办什么、办谁、办多少』，而不是只复述某一句短话。",
    "2. 只有台词里明确出现、且能归入具体交办的内容才可写入；不得把「遵旨」「去办」「知道了」等空泛回应当成交办。",
    "3. 如果没有可辨认的具体交办：输出 `sufficient: false`，`title`/`oracleText` 为空字符串，`actionPayload` 为 null，不创建草稿。不要为了凑一条而虚构事项。",
    "4. 只使用上面这一整段召见的台词；不使用其他召见段、其他会话、会议材料、导演旁白、角色心声或动作。",
    "【输出格式】严格 JSON（只有这些键）：",
    JSON.stringify(
      {
        sufficient: "boolean：是否有可辨认的具体交办；false 时 title/oracleText 为空串、actionPayload 为 null",
        title: "字符串：草案标题，15 字以内；sufficient=false 时为空串",
        oracleText: "字符串：归纳后的口谕/交办要点；sufficient=false 时为空串",
        intentType: "字符串：业务意图类别，缺省用 'oral_edict'（如 appointment/censure/tax/border/relief 等）",
        actionPayload: {
          summary: "交办事项摘要",
          target: "涉及角色、部门或地区；未明确写 null",
          details: "拟办具体建议或条款",
          proposal: {
            kind: "edict_act 或 null（仅台词明确要求拨款/赏赐/查案时填 edict_act）",
            type: "拨款/赏赐/查案 之一或 null",
            target: "台词明确出现的人名/机构；否则 null",
            amount: "台词明确出现的金额（JSON 数字或纯数字字符串）；否则 null",
            amount_unit: "只能是 '两' 或 '万两'；否则 null",
            actor: "台词明确点名的经办人；否则 null",
            note: "备注；没有则 null",
          },
        },
      },
      null,
      2,
    ),
    "【硬性要求】",
    "1. `sufficient` 必须是布尔值；`sufficient=true` 时 `title` 非空且不超过 80 字、`oracleText` 非空且不超过 1000 字、`actionPayload` 必须是对象。",
    "2. `sufficient=false` 时 `actionPayload` 必须是 null；此时服务端不会建草稿，这是正确的 fail closed。",
    "3. 不得补造未出现的金额、人物、机构、日期、职责或事件；台词没写清的单位/参数只填 null，不猜默认值。",
    "4. 建议只是意见，不替皇上决定、不声称已执行、不改任何数值或回合；正式动作仍由服务端校验与审批。",
    "5. 严格输出 JSON 对象；不要输出 Markdown 代码块、解释、注释或额外键。",
  ];
  return lines.join("\n");
}

export function buildSummonStoryInterpretPrompt(input: SummonStoryInterpretInput): {
  system: string;
  user: string;
} {
  return { system: STORY_INTERPRET_SUMMON_SYS, user: summonStoryInterpretUser(input) };
}

/** 单条模式的显式别名：行为与 `buildStoryInterpretPrompt` 完全一致，便于 A 按 mode 分派。 */
export function buildSingleMessageStoryInterpretPrompt(input: StoryInterpretInput): {
  system: string;
  user: string;
} {
  return buildStoryInterpretPrompt(input);
}


/** 按 mode 分派的统一入口：A 只传 mode 即可，不用自己分支。 */
export type StoryInterpretPromptInput =
  | ({ mode: "single_message" } & StoryInterpretInput)
  | SummonStoryInterpretInput;

export function buildStoryInterpretPromptForMode(input: StoryInterpretPromptInput): {
  system: string;
  user: string;
} {
  return input.mode === "summon"
    ? buildSummonStoryInterpretPrompt(input)
    : buildSingleMessageStoryInterpretPrompt(input);
}
