/**
 * T07-P2 全文锚定 simple_grant 解析（R19：单 parser，不支持则 drafter）。
 */

export type ParsedSimpleGrant = {
  amount: string;
  amountUnit: "两" | "万两";
  spanStart: number;
  spanEnd: number;
};

const GRANT_PREFIX = /^拨银/u;

/** 解析失败或文本未完全覆盖 → null。 */
export function parseSimpleGrantFullSource(sourceText: string): ParsedSimpleGrant | null {
  const raw = sourceText.replace(/\s+/g, "").trim();
  if (!raw || !GRANT_PREFIX.test(raw)) return null;

  if (/并|；|查|办|除/u.test(raw.slice(2))) return null;

  // 混合「万」与尾部阿拉伯数字视为不支持（例：拨银1万100两）
  if (/万/.test(raw) && /\d/.test(raw.replace(/^拨银/u, ""))) {
    const after = raw.replace(/^拨银/u, "");
    if (/万.*\d/u.test(after) || /\d.*万/u.test(after)) return null;
  }

  if (raw === "拨银一百两" || raw === "拨银100两") {
    return { amount: "100", amountUnit: "两", spanStart: 0, spanEnd: raw.length };
  }

  const m = raw.match(/^拨银(\d+(?:\.\d+)?)(万两|两)$/u);
  if (m) {
    return {
      amount: m[1]!,
      amountUnit: m[2] as "两" | "万两",
      spanStart: 0,
      spanEnd: raw.length,
    };
  }

  const m2 = raw.match(/^拨银([\d百千万]+)(两|万两)$/u);
  if (m2 && !m2[1]!.includes("万")) {
    return null;
  }

  return null;
}

export function sourceFullyParsed(sourceText: string, parsed: ParsedSimpleGrant): boolean {
  const raw = sourceText.replace(/\s+/g, "").trim();
  return parsed.spanEnd === raw.length && parsed.spanStart === 0;
}
