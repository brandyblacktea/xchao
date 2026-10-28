/**
 * Python 取值形状的模拟：只做 `str()` 那一层。
 *
 * 为什么需要它：旬报的要点与模板是**给人看的文字**，Python 侧用 `%s` 拼。
 * 两处差异会让模板旬报与 Python 差出字来，而模板旬报是数字校验的输入，
 * 差一个字就会让差分测试报假差异：
 *
 * - Python `str(40.0)` → `"40.0"`；JS `String(40)` → `"40"`。
 *   数值是 float 时 Python 一定带 `.0`，所以整数值要补回来。
 * - Python `dict.get(k)` 缺键给 `None`，`"%s" % None` → `"None"`；
 *   JS 是 `undefined` → `"undefined"`。
 *
 * 只覆盖 `digest`/`template_report` 真正会遇到的取值形状，不做通用的 repr。
 */

/** Python `%s` / `str()` 对数字与缺失值的写法。 */
export function pyStr(v: unknown): string {
  if (v === undefined || v === null) return "None";
  if (typeof v === "number") return pyNumberStr(v);
  if (typeof v === "boolean") return v ? "True" : "False";
  if (Array.isArray(v)) return `[${v.map(pyRepr).join(", ")}]`;
  return String(v);
}

/** 数字：整数值的 float 在 Python 里写成 `40.0`。 */
export function pyNumberStr(v: number): string {
  if (Number.isInteger(v)) return `${v}.0`;
  return String(v);
}

/** Python `repr()` 的近似：字符串带单引号，None 写成 None。 */
export function pyRepr(v: unknown): string {
  if (v === undefined || v === null) return "None";
  if (typeof v === "string") return `'${v}'`;
  if (typeof v === "number") return pyNumberStr(v);
  if (typeof v === "boolean") return v ? "True" : "False";
  return String(v);
}
