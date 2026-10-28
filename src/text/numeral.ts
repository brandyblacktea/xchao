/**
 * 汉字数字与成数。
 *
 * 移植自 `play.py` 的 `CN` / `cn2num` / `cheng` / `cheng2num` / `CHENG_RE` / `CNUM_RE`
 * 与 `normalize`。**这些是纯文本函数**，是文本层差分的比对对象之一（工单 §1.1）。
 *
 * 与 Python 对齐的要点：
 * - `cn2num` 只认「十百千万」四级，不走通用的中文数字解析——原实现就是这么写的
 *   （例如「一万二千三百」得 12300，但「十二万」这种会按它的规则加，别改算法）。
 * - `cheng` 的取整用 `Math.round`；Python 的 `round` 是银行家舍入，但这里入参先
 *   `float` 再 `round`，取值全是整数或 .5 的情况在 `cheng` 里已被 `int(round())` 规避，
 *   差分测试会覆盖到 0–100 全部整数。
 */

const CN: Record<string, number> = {
  零: 0,
  〇: 0,
  一: 1,
  二: 2,
  两: 2,
  三: 3,
  四: 4,
  五: 5,
  六: 6,
  七: 7,
  八: 8,
  九: 9,
};

const DIG = "零一二三四五六七八九";

/** 汉字数字串 → 整数（只认 十百千万，与 `play.cn2num` 同算法）。 */
export function cn2num(s: string): number {
  let total = 0;
  let cur = 0;
  let sec = 0;
  for (const ch of s) {
    if (ch in CN) {
      cur = CN[ch]!;
    } else if (ch === "十") {
      sec += (cur || 1) * 10;
      cur = 0;
    } else if (ch === "百") {
      sec += (cur || 1) * 100;
      cur = 0;
    } else if (ch === "千") {
      sec += (cur || 1) * 1000;
      cur = 0;
    } else if (ch === "万") {
      total += (sec + cur) * 10000;
      sec = 0;
      cur = 0;
    }
  }
  return total + sec + cur;
}

/** 进度/百分数 → 成数：20→二成，85→八成五，5→半成，0→零，100→十成。 */
export function cheng(v: unknown): string {
  let n: number;
  const f = typeof v === "number" ? v : parseFloat(String(v));
  if (typeof v !== "number" && Number.isNaN(f)) return String(v);
  if (typeof v === "number" && Number.isNaN(v)) return String(v);
  n = Math.round(f);
  n = Math.max(0, Math.min(100, n));
  if (n === 0) return "零";
  if (n === 100) return "十成";
  if (n === 5) return "半成";
  const a = Math.floor(n / 10);
  const b = n % 10;
  return (a === 0 ? "零成" : DIG[a] + "成") + (b ? DIG[b] : "");
}

export const CHENG_RE = /十成|半成|零成[一二三四五六七八九]|[一二三四五六七八九]成[一二三四五六七八九半]?/g;
export const CNUM_RE = /[零〇一二三四五六七八九十百千两]+(?=[万千百]?[万两石旬名人件斤匹分])/g;

/** 成数 → 数值：十成→100，半成→5，八成五→85。 */
export function cheng2num(s: string): number {
  if (s === "十成") return 100;
  if (s === "半成") return 5;
  if (s.startsWith("零成")) return CN[s[2]!]!;
  let a = CN[s[0]!]! * 10;
  if (s.length > 2) a += s[2] === "半" ? 5 : CN[s[2]!]!;
  return a;
}

/**
 * 把旬报里的成数与带量词的汉字数字换成阿拉伯数字（**校验用，不改原文**）。
 *
 * 注意「单字一/两后不跟万千百」那条判断：原实现是在替换过程中读
 * `t`（已替换过成数的那份）的后一个字，这里必须同样处理——用 `replace` 的回调
 * 拿不到位置，所以改成手动扫描。
 */
export function normalize(text: string): string {
  const t = text.replace(CHENG_RE, (m) => String(cheng2num(m)));

  let out = "";
  let i = 0;
  const re = new RegExp(CNUM_RE.source, "g");
  let m: RegExpExecArray | null;
  while ((m = re.exec(t)) !== null) {
    out += t.slice(i, m.index);
    const s = m[0];
    const after = t.slice(m.index + s.length, m.index + s.length + 1);
    const isOneOrTwo = s === "一" || s === "两";
    if (isOneOrTwo && !/^[万千百]$/.test(after)) {
      out += s; // 单字「一」「两」后不跟万千百，多为虚指/量词，不当数
    } else {
      out += String(cn2num(s));
    }
    i = m.index + s.length;
  }
  out += t.slice(i);

  // 注意别写成 "$10"——那会被当成第 10 个捕获组
  return out.replace(/(进度|势)\s*零(?![成〇一二三四五六七八九十])/g, (_m, p1: string) => p1 + "0");
}
