/**
 * 单聊「导演提示」的提示词与注入段落（SPEC §4.9「导演提示」第 2–3 条）。
 *
 * 导演提示是**叙事侧的旁白参考**，不是事实、不是皇上旨意、不改任何数值：
 * - 生成输入只有：角色人设摘要、最近约 16 条对话（去掉心声〔〕）、该角色内容尺度；
 * - 严格 JSON 输出 `{"note": "..."}`，note 最多约 120 字，可为空；
 * - 生成后只在**下一轮** npc_chat 的 system 里注入一次；不进 message 表、
 *   不进传口谕/§3.10/会议纪要/T11 记忆摘要等任何意图识别输入。
 */

import { stripInnerVoice } from "@/lib/chat/stage-directions";

import { scaleLines, SCALE_HARD_LINES } from "./content-scale";

/** 导演提示的长度上限（SPEC §4.9：约 120 字；超出整条丢弃，不截断）。 */
export const DIRECTOR_NOTE_MAX = 120;

/** 导演提示生成任务的 system（只输出一个 JSON 对象）。 */
export const DIRECTOR_SYS =
  "你是X朝单聊的导演，只写一条给角色下一轮接话时参考的旁白提示；"
  + "不是角色台词，不是事实，不是皇上旨意；严格只输出一个JSON对象，不输出任何别的字。";

export interface DirectorPersonaSummary {
  name: string;
  persona?: string | null;
  conduct?: string | null;
}

export interface DirectorHistoryItem {
  /** 显示名：玩家为「皇上」，角色为姓名 */
  speaker: string;
  body: string;
}

export interface DirectorPromptContext {
  persona: DirectorPersonaSummary;
  /** 该角色的内容尺度（庄重/含蓄/亲密/自定义，空=含蓄） */
  scale?: string | null;
  scaleNote?: string | null;
  /** 最近对话；本函数只取最后约 16 条，并去掉心声〔〕 */
  history: DirectorHistoryItem[];
}

export const DIRECTOR_HISTORY_LIMIT = 16;

/** user：人设摘要 + 内容尺度 + 最近对话 + 导演任务与护栏。 */
export function directorUser(ctx: DirectorPromptContext): string {
  const p = ctx.persona;
  const lines: string[] = ["【角色人设摘要】", `姓名：${p.name}`];
  if (p.persona?.trim()) lines.push(`个性：${p.persona.trim()}`);
  if (p.conduct?.trim()) lines.push(`行事风格：${p.conduct.trim()}`);

  lines.push("【内容尺度】", ...scaleLines(ctx.scale, ctx.scaleNote));

  lines.push("【最近对话（已去掉心声〔〕）】");
  const recent = ctx.history.slice(-DIRECTOR_HISTORY_LIMIT);
  if (recent.length === 0) {
    lines.push("（尚无对话）");
  } else {
    for (const item of recent) {
      // 心声是私密的，不进入导演的观察材料；动作与台词保留。
      lines.push(`${item.speaker}：${stripInnerVoice(item.body)}`);
    }
  }

  lines.push(
    "【导演任务】",
    `只写一条给角色「${p.name}」下一轮接话时参考的旁白提示：描述其此刻的处境、心思，或接下来可能想对皇上说的话题，帮助对话有起伏、不总在原地打转。`,
    "不必强行生成；没有必要时输出空字符串。",
    "【护栏】",
    "1. 导演提示不是事实：不得宣称任何朝政事实（拨款、任免、调兵、灾情、战事、进度）。",
    "2. 不得引入上下文没有的数字、日期、钱粮、兵力。",
    "3. 不得替皇上做决定。",
    "4. 不得安排角色去「办成」某事；不改任何数值、不推进回合、不触发口谕与提案（§3.10 只看台词与玩家的话）。",
    `5. 内容尺度沿用该角色设置，并写死两条底线：${SCALE_HARD_LINES[0]}${SCALE_HARD_LINES[1]}`,
    "【输出】",
    `严格 JSON：{"note":"一两句话，最多约 ${DIRECTOR_NOTE_MAX} 字，可为空"}`,
    "只有 note 一个键；不要 Markdown 代码块、不要解释、不要输出别的键。",
  );
  return lines.join("\n");
}

export function buildDirectorPrompt(ctx: DirectorPromptContext): { system: string; user: string } {
  return { system: DIRECTOR_SYS, user: directorUser(ctx) };
}

/**
 * 放入 npc_chat system 的导演提示段落（SPEC §4.9 第 3 条）。
 *
 * 位置：在对话铁律与内容尺度之后、输出格式之前；明确标为「旁白参考」，
 * 权限低于铁律——不是事实、不是皇上旨意，冲突以规则为准。
 * 空 note 返回空串（调用方据此不注入）。
 */
export function directorNoteBlock(note: string): string {
  const trimmed = typeof note === "string" ? note.trim() : "";
  if (!trimmed) return "";
  return [
    "【导演提示（旁白参考，非事实非旨意，冲突以规则为准）】",
    trimmed,
    "以上只是供你调整话题或情绪的旁白参考：不要复述它，不要把它当作已经发生的事实、皇上的旨意或任何数值依据；"
      + "与上文铁律、内容尺度冲突时，一律以规则为准。",
  ].join("\n");
}
