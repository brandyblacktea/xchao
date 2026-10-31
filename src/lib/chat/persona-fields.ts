/**
 * 角色人设编辑的字段契约（纯数据/纯函数，不碰数据库与 DOM）。
 *
 * 依据：SPEC §4.9「角色人设可改」与产品决策
 * 《提案_角色对话框与人设编辑_2026-10-31》第二部分。
 *
 * 五个字段全部只影响**对话内容与风格**，不进事实层、不改任何数值：
 * - 个性（`persona`）：性情、好恶、心结；
 * - 行事风格（`conduct`）：办事与进言的倾向（新增字段）；
 * - 说话方式（`voice`）：措辞与语气；
 * - 自称（`selfRef`）：对皇上怎么称呼自己；
 * - 示例对话（`examples`）：最多 4 组。
 *
 * 上限放在这里，接口校验、编辑组件与测试共用同一份，不各写一个数字。
 */

/** 各文本字段的长度上限（按字符计，先 trim 再校验）。 */
export const PERSONA_LIMITS = Object.freeze({
  persona: 2000,
  conduct: 1000,
  voice: 500,
  selfRef: 50,
  /** 每组示例对话的上限 */
  example: 300,
  /** 示例对话最多几组 */
  examplesMax: 4,
  /** 「自定义」尺度描述的上限（SPEC §3.7／§4.9） */
  scaleNote: 300,
  /** 「一句话生成」输入的描述上限（SPEC §4.9；trim 后 1–brief 字） */
  brief: 500,
});

/** 内容尺度四档（SPEC §3.7／§4.9「角色尺度」）。 */
export const PERSONA_SCALES = ["庄重", "含蓄", "亲密", "自定义"] as const;
export type PersonaScale = (typeof PERSONA_SCALES)[number];

/** 一份人设的五个字段。空字符串在存取时统一规范成 null（示例对话为 []）。 */
export interface PersonaValues {
  persona: string | null;
  conduct: string | null;
  voice: string | null;
  selfRef: string | null;
  examples: string[];
  /** 内容尺度；空 = 含蓄（默认，即原 §3.7 标准） */
  scale: string | null;
  /** 「自定义」档的玩家描述，最长 300 字 */
  scaleNote: string | null;
}

/** 空人设：没有角色卡时的生效值。 */
export const EMPTY_PERSONA: PersonaValues = Object.freeze({
  persona: null,
  conduct: null,
  voice: null,
  selfRef: null,
  examples: [],
  scale: null,
  scaleNote: null,
});

/** 文本字段规范化：trim 后为空视为未填（null）。 */
export function normalizePersonaText(value: string | null | undefined): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

/** 示例对话规范化：逐条 trim，丢掉空行，保持顺序。 */
export function normalizeExamples(value: readonly string[] | null | undefined): string[] {
  if (!Array.isArray(value)) return [];
  return value
    .filter((item): item is string => typeof item === "string")
    .map((item) => item.trim())
    .filter((item) => item.length > 0);
}

/** 把数据库里可能不干净的 jsonb 示例数组收敛成字符串数组。 */
export function parseExamples(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  return raw
    .filter((item): item is string => typeof item === "string")
    .map((item) => item.trim())
    .filter((item) => item.length > 0);
}

/**
 * 校验规范化后的字段；返回第一条中文错误，全部合法返回 null。
 *
 * 只校验长度与条数（产品方未定内容规则，不擅自加关键词/格式限制）。
 */
export function validatePersonaValues(values: PersonaValues): string | null {
  const checks: [keyof typeof PERSONA_LIMITS, string | null, number, string][] = [
    ["persona", values.persona, PERSONA_LIMITS.persona, "个性"],
    ["conduct", values.conduct, PERSONA_LIMITS.conduct, "行事风格"],
    ["voice", values.voice, PERSONA_LIMITS.voice, "说话方式"],
    ["selfRef", values.selfRef, PERSONA_LIMITS.selfRef, "自称"],
  ];
  for (const [, value, max, label] of checks) {
    if (value !== null && value.length > max) return `${label}最多 ${max} 字`;
  }
  if (values.examples.length > PERSONA_LIMITS.examplesMax) {
    return `示例对话最多 ${PERSONA_LIMITS.examplesMax} 组`;
  }
  for (const example of values.examples) {
    if (example.length > PERSONA_LIMITS.example) {
      return `每组示例对话最多 ${PERSONA_LIMITS.example} 字`;
    }
  }
  if (values.scale !== null && !(PERSONA_SCALES as readonly string[]).includes(values.scale)) {
    return "尺度只能是庄重／含蓄／亲密／自定义";
  }
  if (values.scaleNote !== null && values.scaleNote.length > PERSONA_LIMITS.scaleNote) {
    return `尺度说明最多 ${PERSONA_LIMITS.scaleNote} 字`;
  }
  return null;
}
