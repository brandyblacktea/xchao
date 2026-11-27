/**
 * 日志脱敏（SPEC §5.12「玩家 API key 不出现在日志与导出中」）。
 *
 * 这个模块存在的理由，是踩出来的三类真实泄漏面：
 *
 * 1. **服务商会回显 key**。401 的正文常带 `Incorrect API key provided: sk-ab…cd12`，
 *    原样透传等于自己把凭证写进日志。
 * 2. **连接串带口令**。`postgres://<user>:<pass>@host/db` 进到任何 `err.message` 里
 *    （驱动报错、`Failed query: …`）就是明文口令。
 * 3. **请求头里带 Bearer**。把 `authorization` 头写进错误详情这种写法很常见。
 *
 * 所以脱敏不是「把已知的 key 替换掉」一件事——那要求调用方手里有 key。
 * 这里做两层：
 * - **已知值抹除**：调用方传进来的 `secrets`（key、token）逐个替换；
 * - **形态识别**：不依赖知道具体值，按各家凭证的形状抹（`sk-…`、`AIza…`、
 *   `Bearer …`、URL 里的 `user:pass@`）。
 *
 * 第二层是兜底：任何一条链路忘了传 `secrets`，形状识别仍能挡住绝大多数情况。
 *
 * 长度纪律：返回串裁剪到 `MAX_LEN`。日志不是数据通道，留 400 字符足够定位问题，
 * 也顺手限制了「一大段响应体里夹着别的东西」的暴露面。
 */

/** 日志里单条脱敏文本的上限（字符）。 */
export const MAX_LEN = 400;

/**
 * 按形状识别的凭证模式。
 *
 * 每条都要求足够长的随机部分（≥16~30），避免把文档里的占位符
 * （`sk-…`、`<your-key>`）也抹成 `***`——那样反而看不出是真凭证还是样例。
 */
const SHAPE_PATTERNS: { name: string; re: RegExp }[] = [
  // OpenAI / DeepSeek / 硅基流动 / 月之暗面 / 智谱 等 sk- 前缀
  { name: "sk", re: /\bsk-[A-Za-z0-9_-]{16,}/g },
  // Anthropic
  { name: "sk-ant", re: /\bsk-ant-[A-Za-z0-9_-]{16,}/g },
  // xAI
  { name: "xai", re: /\bxai-[A-Za-z0-9]{16,}/g },
  // Google AI Studio
  { name: "google", re: /\bAIza[A-Za-z0-9_-]{30,}/g },
  // GitHub（ghp_/gho_/ghu_/ghs_/ghr_）
  { name: "github", re: /\bgh[pousr]_[A-Za-z0-9]{20,}/g },
  // AWS access key id
  { name: "aws", re: /\bAKIA[0-9A-Z]{16}\b/g },
  // JWT（三段 base64url）
  { name: "jwt", re: /\beyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/g },
  // 请求头里的 Bearer（无论携带什么值）
  { name: "bearer", re: /\bBearer\s+[A-Za-z0-9._~+/=-]{8,}/gi },
  // 连接串里的口令：postgres://user:pass@host → postgres://user:***@host
  { name: "pg-pass", re: /(\b(?:postgres(?:ql)?|mysql|redis|mongodb(?:\+srv)?):\/\/[^:/@\s]+:)[^@\s]+(@)/g },
];

/** 已知值的替换标记。 */
const MASK = "***";

/**
 * 抹掉已知凭证（调用方手里有具体值时用这个，比形状识别更彻底）。
 *
 * 处理顺序有意为之：**先抹整个值，再抹末四位**。只抹末四位不够（服务商常只回显
 * 末四位，原样留着等于泄漏 4 位）；只抹整个值又漏掉「被截断展示」的情形。
 *
 * 末四位少于 8 位总长的 key 不抹末四位——3 位以下的 key 抹了会把整段文字毁掉，
 * 而且那点信息量也不构成泄漏。
 */
export function scrubKnown(text: string, secrets: (string | null | undefined)[]): string {
  let out = text;
  for (const secret of secrets) {
    if (typeof secret !== "string" || secret.length === 0) continue;
    out = out.split(secret).join(MASK);
    if (secret.length >= 8) {
      const tail = secret.slice(-4);
      if (tail.length === 4) out = out.split(tail).join(MASK);
    }
  }
  return out;
}

/** 按形状抹掉凭证（不知道具体值时也能挡）。 */
export function scrubShapes(text: string): string {
  let out = text;
  for (const { re } of SHAPE_PATTERNS) {
    out = out.replace(re, (_m, p1?: string, p2?: string) => {
      // 连接串那条有两个捕获组：保留前缀与 @，只抹中间的口令
      if (typeof p1 === "string" && typeof p2 === "string") return `${p1}${MASK}${p2}`;
      return MASK;
    });
  }
  return out;
}

/**
 * 日志脱敏的唯一入口。**所有往日志写外部文本的地方都该走这里。**
 *
 * @param value 要写进日志的东西（字符串、Error、任意对象）
 * @param secrets 已知凭证（key / token / 口令）；可以不传，形状识别仍生效
 */
export function redactLog(value: unknown, secrets: (string | null | undefined)[] = []): string {
  let text: string;
  if (value instanceof Error) {
    text = `${value.name}: ${value.message}`;
    // 只留 message 与 name：堆栈里可能有请求体片段，且对定位「哪一行失败」没帮助
  } else if (typeof value === "string") {
    text = value;
  } else {
    try {
      text = JSON.stringify(value) ?? String(value);
    } catch {
      text = String(value);
    }
  }
  return scrubShapes(scrubKnown(text, secrets)).slice(0, MAX_LEN);
}

/**
 * 从环境变量里取「当前进程可能持有的全部凭证」，供 `redactLog` 兜底抹除。
 *
 * 为什么要一次取全：出错的地方未必知道是哪个凭证进了文本——
 * 可能是 DATABASE_URL 的口令，也可能是自己的 ENGINE_TOKEN。
 */
export function ambientSecrets(): string[] {
  const keys = [
    "DATABASE_URL",
    "DATABASE_URL_UNPOOLED",
    "APP_SECRET",
    "APP_PASSWORD",
    "ENGINE_TOKEN",
    "CRON_SECRET",
    "V2_PROVENANCE_SECRET",
    "V2_PROVENANCE_PREV_SECRET",
    "V2_HOST_SERVICE_TOKEN",
    "XCHAO_V2_LOCAL_HOST_SERVICE_TOKEN",
  ];
  const out: string[] = [];
  for (const k of keys) {
    const v = process.env[k];
    if (!v) continue;
    out.push(v);
    // 连接串还要抹口令那一段（整串替换挡不住「只打印了口令」的情形）
    if (/^[a-z+]+:\/\//i.test(v)) {
      try {
        const url = new URL(v);
        if (url.password) out.push(url.password);
      } catch {
        // 不是合法 URL 就只按整串处理
      }
    }
  }
  return out;
}
