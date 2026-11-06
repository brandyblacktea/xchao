/**
 * 确定性 Canonical JSON 序列化（递归键排序、无多余空格）。
 * 与回合下旨路径共用，保证同一结构化对象无论键序如何，序列化出的 UTF-8 字节均完全一致。
 */
export function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== "object") {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => canonicalJson(item)).join(",")}]`;
  }
  const obj = value as Record<string, unknown>;
  const keys = Object.keys(obj).sort();
  const entries: string[] = [];
  for (const k of keys) {
    const v = obj[k];
    if (v !== undefined && typeof v !== "function" && typeof v !== "symbol") {
      entries.push(`${JSON.stringify(k)}:${canonicalJson(v)}`);
    }
  }
  return `{${entries.join(",")}}`;
}
