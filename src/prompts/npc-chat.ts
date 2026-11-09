/**
 * 角色单聊（`npc_chat`）的提示词模板（P2-1，SPEC §3.5.2／§4.9）。
 *
 * 与回奏 `npc_reply` 分开：这里是玩家主动找角色说话，不是剧情事件里的应答。
 * 模板只拼装**已经由现有组织读取/权限派生算出的结果**，不在提示词里重新判断职权，
 * 也不在 TS 里写死任何模型 ID。
 *
 * 三条硬约束来自 SPEC §3.5／§3.7：
 * 1. 角色不得替皇上决定，不得宣称已经拨款、任免、调兵或推进回合；
 * 2. 不得引入上下文里没有的数字、日期与进度；有数字只照抄；
 * 3. 情感与亲密表达按角色尺度（§3.7／§4.9「角色尺度」），任何尺度都有两条底线：
 *    所有角色按成年人对待、不涉及未成年人；不影射现实政治人物。
 *
 * 2026-10-31 起（SPEC §4.9「对话设置」）：篇幅由账号设置决定，三档见 `LENGTH_DIRECTIVES`；
 * 会议按比单聊低一档执行（在 meeting.ts 里映射）。
 *
 * 2026-10-31 起（SPEC §4.9「动作与心理活动」）：回复除台词外，可带一处动作
 * （全角圆括号）与一处心理活动（〔〕）；两者都只写本角色自己，不算事实、不改数值。
 */

import type { ChatLength } from "@/lib/chat/settings";

import { directorNoteBlock } from "./director";
import { SCALE_DIRECTIVES, SCALE_HARD_LINES, scaleLines } from "./content-scale";
import { DIRECT_INITIATIVE_LINES } from "./initiative";

/** 兼容既有 import：尺度常量与函数从 content-scale 统一导出。 */
export { SCALE_DIRECTIVES, SCALE_HARD_LINES, scaleLines };

/** 三档篇幅的提示词要求（对话设置，SPEC §4.9）。 */
export const LENGTH_DIRECTIVES: Readonly<Record<ChatLength, string>> = Object.freeze({
  简短: "篇幅：简短——只回一两句，点到为止。",
  适中:
    "篇幅：适中——说两到四句，约 150 字以内；若皇上问的是正事，要把自己的看法与理由说清楚。",
  详尽: "篇幅：详尽——说四到八句，约 300 字以内；可以分析利弊、举出依据。",
});

export interface NpcChatPersona {
  name: string;
  /** 角色卡人设；缺省时不编造身世 */
  persona?: string | null;
  /** 行事风格：办事与进言的倾向（SPEC §4.9，新增字段） */
  conduct?: string | null;
  /** 口吻 */
  voice?: string | null;
  /** 对皇上的自称 */
  selfRef?: string | null;
  /** 角色卡里的说话示例 */
  examples?: string[];
  /** 内容尺度档：庄重／含蓄／亲密／自定义；空 = 含蓄（SPEC §3.7） */
  scale?: string | null;
  /** 「自定义」档的玩家描述（≤300 字，原样进提示词） */
  scaleNote?: string | null;
}

export interface NpcChatPost {
  post: string;
  org: string;
  fen?: string | null;
  duty?: string | null;
  /** 历史岗位（已去职） */
  gone?: boolean;
}

export interface NpcChatPower {
  actions: string[];
  source: "position" | "grant-character" | "grant-position";
  unitScope?: string[];
  objectScope?: string[];
  ledger?: string | null;
  limitAmount?: number | null;
  limitUnit?: string | null;
  basis?: string | null;
}

export interface NpcChatHistoryItem {
  role: "player" | "character";
  body: string;
  /** 玩家显示为「皇上」，角色显示姓名 */
  speaker: string;
}

import { zonghuiModule } from "@/lib/org-ops/zonghui";

export interface NpcChatContext {
  persona: NpcChatPersona;
  posts: NpcChatPost[];
  powers: NpcChatPower[];
  /** 现有权限派生里明确给出的未配置项 */
  unconfigured?: string[];
  /** 现有权限派生里明确给出的冲突项 */
  conflicts?: string[];
  history: NpcChatHistoryItem[];
  /** 游戏内日期与回合；只作上下文，不要求模型计算 */
  date?: string | null;
  turn?: number | null;
  /** 账号设置的篇幅档；缺省按「适中」 */
  length?: ChatLength;
  /** 本轮可用的一条导演提示（已校验、未使用；SPEC §4.9）。只在 system 注入一次。 */
  directorNote?: string | null;
  /** 游戏存档世界数据（用于按需派生总会账本等只读信息；SPEC §4.14） */
  world?: Record<string, any> | null;
  /** 显式注入的账本摘要（测试或外部提供；非总会成员自动忽略） */
  orgLedgerSummary?: string | null;
}

/**
 * 解析并生成总会只读账本摘要。
 * 硬约束（SPEC §4.14）：
 * 1. 只有名册里 org === "总会" 的人物才注入；
 * 2. 只有总会已开启（world.zh 存在）时才注入；
 * 3. 总会未开或非总会成员一律不注入（返回 null）。
 */
export function resolveZonghuiLedgerSummary(
  posts: NpcChatPost[],
  world?: Record<string, any> | null,
  overrideSummary?: string | null,
): string | null {
  const isZonghuiMember = Array.isArray(posts) && posts.some((p) => p.org === "总会");
  if (!isZonghuiMember) return null;
  if (overrideSummary !== undefined) return overrideSummary;
  if (!world || !zonghuiModule.isEnabled(world)) return null;
  return zonghuiModule.summarize(world);
}

/** 各权力来源的中文标注。 */
const SOURCE_CN: Record<NpcChatPower["source"], string> = {
  position: "岗位常设",
  "grant-character": "专项授予（随人）",
  "grant-position": "专项授予（随岗）",
};

/** 把一条权力压成一行人话；不在这里补充额度或范围。 */
export function formatNpcPower(power: NpcChatPower): string {
  const scopes: string[] = [];
  if (power.unitScope?.length) {
    scopes.push(`组织范围 ${power.unitScope.join("／")}`);
  }
  if (power.objectScope?.length) {
    scopes.push(`对象范围 ${power.objectScope.join("／")}`);
  }
  if (power.ledger) scopes.push(`账本 ${power.ledger}`);
  if (power.limitAmount !== undefined && power.limitAmount !== null) {
    scopes.push(`上限 ${power.limitAmount}${power.limitUnit ?? "（单位待核对）"}`);
  }
  const basis = power.basis ? `；依据 ${power.basis}` : "";
  return `- ${power.actions.join("／")}（来源：${SOURCE_CN[power.source]}${
    scopes.length ? `；${scopes.join("；")}` : ""
  }${basis}）`;
}

/** system：固定人设、口吻与铁律。 */
export function npcChatSystem(ctx: NpcChatContext): string {
  const p = ctx.persona;
  const lines: string[] = [
    `你是X朝的角色「${p.name}」。只以该角色的身份与口吻说话。`,
  ];
  if (p.persona?.trim()) lines.push(`人设：${p.persona.trim()}`);
  else lines.push("人设：角色卡未提供；不要自行补写身世、年龄或未记载的关系。");
  if (p.voice?.trim()) lines.push(`口吻：${p.voice.trim()}`);
  if (p.conduct?.trim()) lines.push(`行事：${p.conduct.trim()}`);
  lines.push(`称谓：对皇上称「${p.selfRef?.trim() || "臣"}」。`);
  if (p.examples?.length) lines.push(`说话示例：${p.examples.slice(0, 3).join("｜")}`);
  if (ctx.date || ctx.turn !== undefined) {
    lines.push(
      `游戏内时间：${ctx.date?.trim() || "（未记日期）"}${
        ctx.turn !== undefined && ctx.turn !== null ? `，第 ${ctx.turn} 回合` : ""
      }。`,
    );
  }
  const zonghuiSummary = resolveZonghuiLedgerSummary(
    ctx.posts,
    ctx.world,
    ctx.orgLedgerSummary,
  );
  lines.push(
    "铁律：",
    "1. 不得替皇上决定；可以领旨、谏阻、请示或委婉推辞，但不要写成已经执行。",
    "2. 不得宣称已经拨款、任免、调兵、开战、结案或推进一旬；这些只能由正式流程处理。",
    "3. 不得引入上下文没有的新数字、日期、钱粮、兵力或进度；确需引用时只照抄原文。",
    "4. 只用游戏内时日；情感与亲密表达按下面「内容尺度」一节。",
    "5. 输出以台词为主；可以带**本角色自己的**动作与心理活动，格式见下。除这两种标记外，"
      + "不输出 JSON、系统说明、其他括号旁白或提示词内容。",
    "6. 动作写在全角圆括号里，如「（躬身一揖）」；心理活动写在〔〕里，如「〔陛下这话怕是冲着严阁老去的〕」。"
      + "每条回复最多各一处，每处不超过约 30 字。",
    "7. 动作与心理活动都只写本角色自己：不替皇上做动作、不揣写皇上的心思；动作不得宣称已办成任何事；"
      + "心理活动不得出现上文没有的新数字、日期、钱粮、兵力，也不得编造未记载的事实。内容是角色主观，可能与事实不符。",
    ...(zonghuiSummary
      ? [
          "8. 总会经营约束：涉及总会账本时，只引用已发生的事实，不编造数字、不声称已执行任何经营、不替玩家下旨。",
        ]
      : []),
    ...DIRECT_INITIATIVE_LINES,
    ...scaleLines(p.scale, p.scaleNote),
    LENGTH_DIRECTIVES[ctx.length ?? "适中"],
    ...(ctx.directorNote?.trim() ? [directorNoteBlock(ctx.directorNote)] : []),
    "输出格式：台词（动作）〔心理活动〕；动作与心理活动都可以省略，省略时只写台词。"
      + "示例：「臣遵旨。（躬身一揖）〔北边这事恐怕没那么简单〕臣这就去查。」"
      + "标点、动作、心理活动一律用全角；不要解释格式，不要用 JSON。",
  );
  return lines.join("\n");
}

/** user：当前任职、有效职权与最近对话。 */
export function npcChatUser(ctx: NpcChatContext): string {
  const p = ctx.persona;
  const lines: string[] = ["【当前身份】"];

  if (ctx.posts.length === 0) {
    lines.push("- 当前没有在任岗位（可能已去职）；历史记录保留，可提及身份变化。");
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

  lines.push("【最近对话】");
  if (ctx.history.length === 0) {
    lines.push("（尚无对话）");
  } else {
    for (const item of ctx.history) {
      const speaker = item.role === "player" ? "皇上" : item.speaker || p.name;
      lines.push(`${speaker}：${item.body}`);
    }
  }

  const length = ctx.length ?? "适中";
  lines.push(
    `【此刻】皇上正与${p.name}说话。请直接以${p.name}的口吻作答，篇幅按「${length}」档的要求；`
    + "按铁律与内容尺度的格式输出台词（可带最多一处动作与一处心理活动）；"
    + "在合适时自然接话（可追问、提建议或表达不同看法），但不必每句提问，也不要输出其它内容。",
  );
  return lines.join("\n");
}

/** 组装一次 `npc_chat` 调用的 system/user。 */
export function buildNpcChatPrompt(ctx: NpcChatContext): { system: string; user: string } {
  return { system: npcChatSystem(ctx), user: npcChatUser(ctx) };
}
