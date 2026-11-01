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
  );
  return lines.join("\n");
}

export function buildStoryInterpretPrompt(input: StoryInterpretInput): {
  system: string;
  user: string;
} {
  return { system: STORY_INTERPRET_SYS, user: storyInterpretUser(input) };
}
