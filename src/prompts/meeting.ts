import { speechOnly, stripInnerVoice } from "@/lib/chat/stage-directions";

import type { ChatLength } from "@/lib/chat/settings";

import {
  formatNpcPower,
  LENGTH_DIRECTIVES,
  resolveZonghuiLedgerSummary,
  scaleLines,
  type NpcChatPersona,
  type NpcChatPost,
  type NpcChatPower,
} from "./npc-chat";
import { MEETING_INITIATIVE_LINES } from "./initiative";

/** 会议发言按比单聊低一档（SPEC §4.9「对话设置」）：一轮有多人发言。 */
export function meetingLength(length: ChatLength): ChatLength {
  if (length === "详尽") return "适中";
  if (length === "适中") return "简短";
  return "简短";
}

/**
 * 会议是一轮多人发言的朝堂公开场合，尺度一律按「含蓄」封顶：
 * 角色设为亲密或自定义时按含蓄处理，庄重照旧。
 */
export function meetingScale(scale: string | null | undefined): "庄重" | "含蓄" {
  return scale === "庄重" ? "庄重" : "含蓄";
}

/**
 * 会议发言与纪要的提示词模板（P2-2，SPEC §4.13／§5.7）。
 *
 * 两条边界：
 * 1. 会议上下文只含**会议可见材料**：主题、议题、参会人与本场已有发言。
 *    私聊内容、私密记忆不进来。
 * 2. 发言是意见，不是命令；纪要与决议候选都不得写成已执行、已拨款、已任免。
 * 3. 皇上发言（SPEC §4.13）：皇上发言用“皇上”标注，只给台词与动作，心声一律剔除；
 *    角色回应不得替皇上表态或决定，纪要不得把皇上的话改写成“已批准/已决定/已下旨”。
 */

export interface MeetingVisibleSpeech {
  /** 消息 ID，纪要要能追溯到这里 */
  messageId: string;
  roundNo: number;
  speaker: string;
  body: string;
  /** 发言人身份，'player' 为皇上发言，'character' 为大臣发言 */
  role?: "player" | "character";
  /** 发言人角色 ID，皇上发言为 null 或省略 */
  characterId?: string | null;
}

/** 判断一条会议可见发言是否为皇上（玩家）发言（SPEC §4.13） */
export function isPlayerSpeech(speech: MeetingVisibleSpeech): boolean {
  if (speech.role === "player") return true;
  if (speech.characterId === null && speech.speaker === "皇上") return true;
  const s = speech.speaker?.trim();
  return s === "皇上" || s === "皇上（玩家）" || s === "玩家";
}

export interface MeetingSpeechContext {
  persona: NpcChatPersona;
  posts: NpcChatPost[];
  powers: NpcChatPower[];
  unconfigured?: string[];
  conflicts?: string[];
  topic: string;
  agenda?: string | null;
  participants: { name: string; post?: string | null }[];
  history: MeetingVisibleSpeech[];
  roundNo: number;
  date?: string | null;
  turn?: number | null;
  /** 账号设置的篇幅档；会议内部再降一档 */
  length?: ChatLength;
  /** 游戏存档世界数据（用于按需派生总会账本等只读信息；SPEC §4.14） */
  world?: Record<string, any> | null;
  /** 显式注入的账本摘要（测试或外部提供；非总会成员自动忽略） */
  orgLedgerSummary?: string | null;
}

export interface MeetingSummaryContext {
  topic: string;
  agenda?: string | null;
  participants: { name: string; post?: string | null }[];
  speeches: MeetingVisibleSpeech[];
}

function identityLines(ctx: MeetingSpeechContext): string[] {
  const lines: string[] = ["【当前身份】"];
  if (ctx.posts.length === 0) {
    lines.push("- 当前没有在任岗位（可能已去职）；历史身份保留，可明确说明身份变化。");
  } else {
    for (const post of ctx.posts) {
      const parts = [`${post.org} · ${post.post}`];
      if (post.fen) parts.push(`分管 ${post.fen}`);
      if (post.duty) parts.push(`职掌 ${post.duty}`);
      if (post.gone) parts.push("已去职");
      lines.push(`- ${parts.join("；")}`);
    }
  }
  lines.push("【现行有效职权】");
  if (ctx.powers.length === 0) {
    lines.push("- 现有权限派生没有给出已确认可用的授权；不得自行声称有权办事。");
  } else {
    for (const power of ctx.powers) lines.push(formatNpcPower(power));
  }
  const zonghuiSummary = resolveZonghuiLedgerSummary(
    ctx.posts,
    ctx.world,
    ctx.orgLedgerSummary,
  );
  if (zonghuiSummary) {
    lines.push("【总会账本（只读）】");
    lines.push(`- ${zonghuiSummary}`);
  }
  const caveats = [...(ctx.unconfigured ?? []), ...(ctx.conflicts ?? [])];
  if (caveats.length > 0) {
    lines.push("【待核验事项】");
    for (const caveat of caveats) lines.push(`- ${caveat}`);
  }
  return lines;
}

/** system：会议发言的人设、口吻与边界。 */
export function meetingSpeechSystem(ctx: MeetingSpeechContext): string {
  const p = ctx.persona;
  const hasPlayerSpeech = ctx.history.some(isPlayerSpeech);
  const zonghuiSummary = resolveZonghuiLedgerSummary(
    ctx.posts,
    ctx.world,
    ctx.orgLedgerSummary,
  );
  const lines = [
    `你在参加X朝的一次会议，皇帝主持。你只以角色「${p.name}」的身份说话。`,
  ];
  if (p.persona?.trim()) lines.push(`人设：${p.persona.trim()}`);
  else lines.push("人设：角色卡未提供；不要自行补写身世、年龄或未记载的关系。");
  if (p.voice?.trim()) lines.push(`口吻：${p.voice.trim()}`);
  if (p.conduct?.trim()) lines.push(`行事：${p.conduct.trim()}`);
  lines.push(`称谓：对皇上称「${p.selfRef?.trim() || "臣"}」。`);
  if (ctx.date || ctx.turn !== undefined) {
    lines.push(
      `游戏内时间：${ctx.date?.trim() || "（未记日期）"}${
        ctx.turn !== undefined && ctx.turn !== null ? `，第 ${ctx.turn} 回合` : ""
      }。`,
    );
  }
  lines.push(
    "会议规则：",
    "1. 只就会议主题与议题发言，不把私聊、私密记忆或场外消息带进来。",
    "2. 不得替皇上决定，不得代表其他参会者拍板，不得宣称已经执行。",
    "3. 建议、分歧、待办都只是意见；不得写成已拨款、已任免、已调兵、已结案或已推进一旬。",
    "4. 不得引入上下文没有的新数字、日期、钱粮、兵力或进度；确需引用时只照抄原文。",
    "5. 只用游戏内时日；情感与亲密表达按下面「内容尺度」一节（会议一律按含蓄封顶）。",
    "6. 只输出这一次发言；可以带**本角色自己的**动作与心理活动：动作写在全角圆括号里（如「（拱手）」），"
      + "心理活动写在〔〕里（如「〔此事恐怕难成〕」）；每次发言最多各一处，每处不超过约 30 字。"
      + "除这两种标记外，不输出 JSON、纪要、系统说明或其他括号旁白。",
    "7. 动作与心理活动都只写本角色自己：不替皇上或其他参会者做动作、不揣写别人的心思；"
      + "动作不得宣称已办成任何事；心理活动可以有偏见、可以误判，但不得出现上下文没有的新数字、日期、钱粮、兵力，"
      + "也不得编造未记载的事实；内容雅正。",
    ...(hasPlayerSpeech
      ? [
          "8. 面对皇上发言：本场已有皇上发言时，须把「皇上」的话当作对其说话的最高上位者的话来回应，"
            + "可以回应、请示、提出不同意见，但不得替皇上表态或决定，不得声称已执行、已批准，不得捏造皇上没说过的内容。",
        ]
      : []),
    ...(zonghuiSummary
      ? [
          "9. 总会经营约束：作为总会成员，涉及总会账本与经营时，只引用已发生的事实，不编造数字、不声称已执行任何经营、不替玩家下旨。",
        ]
      : []),
    ...MEETING_INITIATIVE_LINES,
    ...scaleLines(meetingScale(p.scale), null),
    LENGTH_DIRECTIVES[meetingLength(ctx.length ?? "适中")],
    "输出格式：台词（动作）〔心理活动〕；动作与心理活动都可省略，省略时只写台词。"
      + "示例：「臣以为当先核账。（拱手）〔户部这账恐怕不好看〕」不要解释格式，不要用 JSON。",
  );
  return lines.join("\n");
}

/** user：会议可见材料与已有发言。 */
export function meetingSpeechUser(ctx: MeetingSpeechContext): string {
  const p = ctx.persona;
  const hasPlayerSpeech = ctx.history.some(isPlayerSpeech);
  const lines: string[] = [
    "【会议主题】",
    ctx.topic,
    "【会议议题】",
    ctx.agenda?.trim() || "（未另列议题）",
    "【参会人】",
    ...ctx.participants.map((participant) =>
      participant.post ? `- ${participant.name}（${participant.post}）` : `- ${participant.name}`,
    ),
    ...identityLines(ctx),
    "【本场会议已有发言（仅会议可见；别人的心理活动不会给你，只有台词与动作）】",
  ];
  if (ctx.history.length === 0) {
    lines.push("（尚无发言）");
  } else {
    for (const speech of ctx.history) {
      const isPlayer = isPlayerSpeech(speech);
      const speaker = isPlayer ? "皇上" : speech.speaker;
      const body = isPlayer ? stripInnerVoice(speech.body) : speech.body;
      lines.push(`[${speech.messageId} · 第${speech.roundNo}轮] ${speaker}：${body}`);
    }
  }
  const effectiveLength = meetingLength(ctx.length ?? "适中");
  const playerSpeechGuidance = hasPlayerSpeech
    ? "若回应皇上，作为对其说话的最高上位者，可以回应、请示或提出不同意见，但不得替皇上表态或决定，不得声称已执行、已批准，不得捏造皇上没说过的内容；"
    : "";
  lines.push(
    `【此刻】轮到你在第 ${ctx.roundNo} 轮发言。请直接以${p.name}的口吻作这一次发言，篇幅按「${effectiveLength}」档的要求；`
    + "按会议规则与内容尺度的格式输出台词（可带最多一处动作与一处心理活动）；"
    + playerSpeechGuidance
    + "在合适时对议题自然提出看法、追问或建议，但不必每轮追问，也不要输出其它内容。",
  );
  return lines.join("\n");
}

export function buildMeetingSpeechPrompt(ctx: MeetingSpeechContext): { system: string; user: string } {
  return { system: meetingSpeechSystem(ctx), user: meetingSpeechUser(ctx) };
}

/** 纪要 system：严格 JSON，意见/分歧/待办/候选分开。 */
export const MEETING_SUMMARY_SYS =
  "你是X朝会议记录的书记官。只根据给定的会议可见材料整理纪要，严格只输出一个JSON对象，不输出任何别的字。";

/** 纪要 user：附来源发言 ID，要求候选可追溯。 */
export function meetingSummaryUser(ctx: MeetingSummaryContext): string {
  const hasPlayerSpeech = ctx.speeches.some(isPlayerSpeech);
  const lines: string[] = [
    `【会议主题】${ctx.topic}`,
    `【会议议题】${ctx.agenda?.trim() || "（未另列议题）"}`,
    "【参会人】",
    ...ctx.participants.map((participant) =>
      participant.post ? `- ${participant.name}（${participant.post}）` : `- ${participant.name}`,
    ),
    "【本场发言（唯一事实来源；sourceMessageIds 只能填这些 ID）】",
    // 纪要与决议只看台词：即便调用方漏了投影，这里也再兜一层，动作与心理活动都不进纪要。
    ...ctx.speeches.map((speech) => {
      const speaker = isPlayerSpeech(speech) ? "皇上" : speech.speaker;
      return `[${speech.messageId} · 第${speech.roundNo}轮] ${speaker}：${speechOnly(speech.body)}`;
    }),
    "【输出格式】严格 JSON：",
    JSON.stringify(
      {
        opinions: [{ text: "某人的意见", speaker: "姓名", sourceMessageIds: ["消息ID"] }],
        disagreements: [{ text: "分歧点", topic: "分歧主题", sourceMessageIds: ["消息ID"] }],
        todos: [{ text: "待办", owner: "姓名或待定", sourceMessageIds: ["消息ID"] }],
        candidates: [
          {
            id: "cand_1",
            title: "候选标题",
            body: "候选正文",
            sourceMessageIds: ["消息ID"],
          },
        ],
      },
      null,
      1,
    ),
    "要求：",
    "1. opinions、disagreements、todos、candidates 必须分开列；没有就给空数组。",
    "2. 每条尽量带 sourceMessageIds，且只能使用上面出现过的消息 ID；候选必须至少有一个来源。",
    "3. 候选只是**决议候选**，不是已执行命令；不得写“已拨款/已任免/已调兵/已办成”。",
    "4. 不得引入发言里没有的新数字、日期、钱粮、兵力或进度。",
    "5. 不改写发言原意；不确定的内容留空，不要猜。",
    ...(hasPlayerSpeech
      ? [
          "6. 皇上发言与授权约束：皇上发言用发言人「皇上」标注；纪要引用原发言时可以引用皇上的话，并保留指向消息编号的可追溯引用；纪要不得把皇上的话改写成“已批准/已决定/已下旨”（皇上说“就这么办”或“朕准了”也只能写成“皇上表示……”等意见或列为决议候选，决议仍由玩家另行确认）。",
        ]
      : []),
  ];
  return lines.join("\n");
}

export function buildMeetingSummaryPrompt(ctx: MeetingSummaryContext): { system: string; user: string } {
  return { system: MEETING_SUMMARY_SYS, user: meetingSummaryUser(ctx) };
}

/**
 * 校验会议纪要输出是否符合授权与格式约束（SPEC §4.13／§5.7）。
 *
 * 核心约束：
 * 1. 结构为合法 JSON 对象；
 * 2. 纪要与决议候选不得写成已执行命令（不得出现“已拨款/已任免/已调兵/已办成”）；
 * 3. 纪要不得把皇上的话改写成“已批准/已决定/已下旨”（即便皇上说“朕准了/就这么办”，也只能写成“皇上表示……”）。
 */
export function validateMeetingSummaryOutput(summary: unknown): {
  valid: boolean;
  errors: string[];
} {
  const errors: string[] = [];
  let obj: unknown = summary;
  if (typeof summary === "string") {
    try {
      obj = JSON.parse(summary);
    } catch {
      return { valid: false, errors: ["纪要输出必须为合法 JSON"] };
    }
  }
  if (!obj || typeof obj !== "object" || Array.isArray(obj)) {
    return { valid: false, errors: ["纪要输出必须为 JSON 对象"] };
  }

  const FORBIDDEN_UNAUTHORIZED_DECISION_PATTERN =
    /(已批准|已经批准|已获批准|已决定|已经决定|已下旨|已经下旨|已定案|已成定案|已准行|已准奏|已拨款|已任免|已调兵|已办成)/;

  function scanValue(val: unknown, path: string) {
    if (typeof val === "string") {
      const match = val.match(FORBIDDEN_UNAUTHORIZED_DECISION_PATTERN);
      if (match) {
        errors.push(
          `${path} 含有「${match[0]}」，违反会议纪要约束：纪要不得把皇上的话改写成“已批准/已决定/已下旨”（皇上说“就这么办”或“朕准了”也只能写成“皇上表示……”），决议候选不得写成已执行命令`,
        );
      }
      return;
    }
    if (Array.isArray(val)) {
      val.forEach((item, idx) => scanValue(item, `${path}[${idx}]`));
      return;
    }
    if (val && typeof val === "object") {
      for (const [k, v] of Object.entries(val as Record<string, unknown>)) {
        scanValue(v, `${path}.${k}`);
      }
    }
  }

  scanValue(obj, "summary");

  return { valid: errors.length === 0, errors };
}
