import { PERSONA_LIMITS } from "@/lib/chat/persona-fields";

/**
 * 「一句话生成个性与行事风格」的提示词（SPEC §4.9，D⑥ 工单）。
 *
 * 输入只有三样：人物姓名/身份、玩家的一句话描述、当前两段草稿（仅作参考）。
 * 输出是**人设草稿**，不是游戏执行命令：只允许 persona 与 conduct 两个键，
 * 不写数值、任免、授权、世界状态，也不把其他人物私聊或世界文件拼进来。
 */

export interface PersonaGeneratePost {
  org: string;
  post: string;
  fen?: string | null;
  duty?: string | null;
}

export interface PersonaGenerateContext {
  name: string;
  posts?: PersonaGeneratePost[];
  /** 当前两段草稿；只作参考，模型可以改写 */
  existing?: { persona?: string | null; conduct?: string | null };
  /** 玩家一句话描述（已 trim，1–500 字） */
  brief: string;
}

export const PERSONA_GENERATE_SYS =
  "你是X朝的人物设定助手。只根据玩家给的一句描述和人物身份，写出个性与行事风格两段草稿；"
  + "严格只输出一个JSON对象，不输出任何别的字。";

/** user：人物身份 + 一句话描述 + 当前草稿（仅参考）。 */
export function personaGenerateUser(ctx: PersonaGenerateContext): string {
  const lines: string[] = ["【人物】", `姓名：${ctx.name}`];
  if (ctx.posts && ctx.posts.length > 0) {
    for (const post of ctx.posts) {
      const parts = [`${post.org} · ${post.post}`];
      if (post.fen) parts.push(`分管 ${post.fen}`);
      if (post.duty) parts.push(`职掌 ${post.duty}`);
      lines.push(`现任：${parts.join("；")}`);
    }
  } else {
    lines.push("现任：（未提供）");
  }

  const persona = ctx.existing?.persona?.trim() ?? "";
  const conduct = ctx.existing?.conduct?.trim() ?? "";
  if (persona || conduct) {
    lines.push("【当前草稿（仅供参考，可改写）】");
    lines.push(`个性：${persona || "（空）"}`);
    lines.push(`行事风格：${conduct || "（空）"}`);
  }

  lines.push("【一句话描述】", ctx.brief.trim());
  lines.push(
    "【输出要求】",
    "严格输出一个JSON对象，只有 persona 与 conduct 两个键，两个值都是非空字符串：",
    `- persona：角色的性情、好恶、心结，适合填入「个性」；不超过 ${PERSONA_LIMITS.persona} 字。`,
    `- conduct：角色办事、进言、表态的倾向，适合填入「行事风格」；不超过 ${PERSONA_LIMITS.conduct} 字。`,
    "不得增加其他键，也不得把 voice、selfRef、示例对话、尺度等其它字段写进来。",
    "只依据玩家描述与人物身份写作；不要编造上下文没有的具体数字、日期、钱粮、兵力、任免、"
      + "他人姓名或未记载的关系事实；不要写游戏命令、数值效果或世界状态。",
    "用浅古风、适合角色扮演的两段文字，不要解释，不要 Markdown 代码块。",
    '输出格式：{"persona":"……","conduct":"……"}',
  );
  return lines.join("\n");
}

export function buildPersonaGeneratePrompt(ctx: PersonaGenerateContext): { system: string; user: string } {
  return { system: PERSONA_GENERATE_SYS, user: personaGenerateUser(ctx) };
}
