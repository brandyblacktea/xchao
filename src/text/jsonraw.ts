/**
 * 保留 Python 数字原貌的 JSON 解析。
 *
 * **为什么需要它**：结算 JSON 由 Python 写出，`json.dump` 会把 int 写成 `2`、float 写成
 * `400.0`。旬报要点里用 `"%s" % v` 拼字：int → `"2"`、float → `"400.0"`。
 * JS 的 `JSON.parse` 会把两者都变成 number `2` / `400`，`String()` 出来就是 `"2"` / `"400"`，
 * 于是模板旬报会与 Python 差一个 `.0`——而模板旬报是**数字校验的输入**，差一个字就可能
 * 让 `bad_numbers` 报出假差异。
 *
 * 做法：`JSON.parse` 的 reviver 第三个参数带 `source`（原始字面量）。reviver 的访问次序
 * 与「按深度优先遍历到的数字叶子次序」一致，所以按序配起来即可。
 *
 * 存档里 `world.json` 的 int/float 区别本来就是权威（`dumps_world` 特意保留），
 * 这一层与那个口径一致。
 */

/** 数字的原始字面量表：对象/数组的路径 → `"400.0"` 这样的原文。 */
export type RawMap = Map<string, string>;

export interface ParsedWithRaw {
  value: any;
  /** JSON 路径 → 原始字面量，如 `$.tc`、`$.active[0].cost` */
  raw: RawMap;
}

/** 解析 JSON，同时记下每个数字的原始字面量（按 JSON 路径索引）。 */
export function parseJsonWithRaw(text: string): ParsedWithRaw {
  const sources: string[] = [];
  const value = JSON.parse(
    text,
    (_key: string, val: unknown, ctx?: { source?: string }) => {
      if (typeof val === "number" && ctx?.source !== undefined) sources.push(ctx.source);
      return val;
    },
  );

  const raw: RawMap = new Map();
  let i = 0;
  const walk = (node: unknown, path: string): void => {
    if (Array.isArray(node)) {
      node.forEach((x, k) => walk(x, `${path}[${k}]`));
      return;
    }
    if (node && typeof node === "object") {
      for (const [k, v] of Object.entries(node as Record<string, unknown>)) walk(v, `${path}.${k}`);
      return;
    }
    if (typeof node === "number") {
      const src = sources[i++];
      if (src !== undefined) raw.set(path, src);
    }
  };
  walk(value, "$");
  return { value, raw };
}

/** 取某路径的数字原文；没有（例如 TS 自己算出来的数）就按 `String(v)`。 */
export function rawAt(raw: RawMap, path: string, fallback: unknown): string {
  return raw.get(path) ?? pyStrOf(fallback);
}

/**
 * 数字的「Python `str()`」写法：`"2"` 或 `"400.0"`。
 * `rawText` 是原始字面量，有就照抄——Python 的 `%s` 对 int 与 float 就是这么输出的。
 */
export function pyNum(rawText: string | undefined, value: unknown): string {
  if (rawText !== undefined) return rawText;
  return pyStrOf(value);
}

/** Python `%s` 对常见取值的写法（缺失值给 `None`）。 */
export function pyStrOf(v: unknown): string {
  if (v === undefined || v === null) return "None";
  if (typeof v === "number") return String(v);
  if (typeof v === "boolean") return v ? "True" : "False";
  return String(v);
}
