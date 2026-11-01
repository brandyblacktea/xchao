/**
 * 传口谕提示词模板（T07 切片一 · 契约 §2.2）。
 *
 * 职责：
 * 负责根据皇帝对臣工的口谕或对话台词，提炼治理事项的拟办意图、草案标题与候选指令载荷。
 * 严格只输入纯台词（动作、心声已被剥离）与可选的圣意原文补充。
 */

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
