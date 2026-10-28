/**
 * 旬报数字校验：`numbers_in` / `_strip` / `bad_numbers` / `label_values` / `misplaced`。
 *
 * 移植自 `play.py`。这是**旬报的守门人**：模型写的每个数字都必须能在结算/要点里找到，
 * 而且必须挂在正确的对象上。工单 §1.4 要求「故意喂一个带错数字的模型回复，必须被
 * `bad_numbers`/`misplaced` 挡下并自动走模板旬报」——所以这两个函数与 Python
 * 必须逐字对齐，差分测试是硬条件。
 *
 * `normalize` 用本模块的 TS 版；注意 `numbers_in` 在本层是「已 normalize 过的文本上
 * 取数」的纯函数，Python 侧同名函数也一样，两者可直接对拍。
 */

import type { Digest } from "./digest";
import { ab, show } from "./digest";
import { normalize } from "./numeral";

/** 取文本里所有数字（去重，保留一位小数）。 */
export function numbersIn(text: string): Set<number> {
  const out = new Set<number>();
  for (const m of text.matchAll(/\d+(?:\.\d+)?/g)) out.add(round1(parseFloat(m[0])));
  return out;
}

export function round1(v: number): number {
  // 与 Python round(x, 1) 在 .x5 上的差异（银行家舍入）会被差分测试盯住；
  // 这里用同样的「先放大再取整」并接受浮点误差，取值范围上两者结果一致。
  return Math.round(v * 10 + Number.EPSILON * Math.sign(v || 1)) / 10;
}

/**
 * 去掉日期与事项号，免得旬报里照抄日期被当作「编造的数字」。
 *
 * **一处刻意的口径固化**：Python 原实现是
 * `for d in set(re.findall(...))` —— 遍历 `set` 的顺序取决于字符串哈希
 * （`PYTHONHASHSEED=0` 下稳定，但不可移植）。当「嘉靖元年正月下旬」与它的前缀
 * 「嘉靖元年正月」同时在集合里时，谁先被替换会改变残留片段（`【·旬报】` vs
 * `【下旬·旬报】`）。
 *
 * 两者对**数字校验**的结论完全一样（残留片段里没有数字），但为了让 TS 可复现，
 * 这里把顺序定死为「长者优先」，并在 `tools/golden/text_diff.py` 的 Python 侧
 * 同样这样排——否则这条用例比的是一份与哈希有关的偶然次序，不是契约。
 */
export function strip(text: string, source: string): string {
  const dates = [
    ...new Set(
      source.match(
        /嘉靖[元一二三四五六七八九十]+年[正一二三四五六七八九十]+月[上中下]旬|嘉靖[元一二三四五六七八九十]+年[正一二三四五六七八九十]+月/g,
      ) ?? [],
    ),
  ].sort((a, b) => b.length - a.length || (a < b ? -1 : a > b ? 1 : 0));

  let t = text;
  for (const d of dates) t = t.split(d).join("");
  return t.replace(/E\d+/g, "").replace(/d(20|100|6)/g, "d");
}

/** 旬报里不见于结算/要点的数字（汉字数字与成数先换成阿拉伯数字再查）。 */
export function badNumbers(report: string, source: string): string[] {
  const srcVals = new Set<number>([...numbersIn(source), ...numbersIn(normalize(source))]);
  for (const v of [...srcVals]) srcVals.add(-v);

  const txt = normalize(strip(report, source));
  const bad: string[] = [];
  for (const m of txt.matchAll(/\d+(?:\.\d+)?/g)) {
    const v = round1(parseFloat(m[0]));
    if (!srcVals.has(v) && !(v >= 1000 && srcVals.has(round1(v / 10000)))) bad.push(m[0]);
  }
  return bad;
}

/** 标签 → 该标签名下允许出现的数（a、b、增减）。别名：去事项号、省名单独、势·派名。 */
export function labelValues(res: Record<string, any>, _dg: Digest): Map<string, Set<number>> {
  const lv = new Map<string, Set<number>>();
  const add = (lbl: string, vals: number[]): void => {
    if (!lbl) return;
    const set = lv.get(lbl) ?? new Set<number>();
    for (const x of vals) set.add(round1(x));
    lv.set(lbl, set);
  };

  for (const [k, v] of Object.entries((res["变化"] ?? {}) as Record<string, unknown>)) {
    const pair = ab(v);
    if (!pair) continue;
    const vals = [pair[0], pair[1], Math.abs(pair[1] - pair[0])];
    const name = k.replace(/^E\d+/, "").replace("势·", "");
    for (const al of new Set([k, name, name.replace(/(进度|势)$/, "")])) add(al, vals);
    const pm = /^(北直隶|浙江|宣大|山西|陕西|河南|山东|南直隶|湖广|江西|福建|广东|广西|四川|云南|贵州)/.exec(name);
    if (pm) add(pm[1]!, vals);
  }

  const a = (res["账"] ?? {}) as Record<string, unknown>;
  for (const k of ["税入", "军费"]) {
    if (k in a) add(k, [Number(a[k])]);
  }
  return lv;
}

/**
 * 数字挂错对象：果/账行里，数字归最近的前一个标签；不在该标签的值里、却是别的
 * 标签的值 → 报错配。
 */
export function misplaced(report: string, res: Record<string, any>, dg: Digest): string[] {
  const lv = labelValues(res, dg);
  const labels = [...lv.keys()].sort((a, b) => b.length - a.length);
  const out: string[] = [];

  const allv = new Map<number, Set<string>>();
  for (const [l, vs] of lv) {
    for (const x of vs) {
      const set = allv.get(x) ?? new Set<string>();
      set.add(l);
      allv.set(x, set);
    }
  }

  for (const line of report.split("\n")) {
    if (!/^\s*(果|账)[：:]/.test(line)) continue;
    const bodyText = line.includes("：") ? line.split("：").slice(1).join("：") : line;
    const body = normalize(strip(bodyText, JSON.stringify(res)));
    for (const cl of body.split(/[；;，,。（）()、]/)) {
      const marks: { at: number; lbl: string }[] = [];
      let i = 0;
      while (i < cl.length) {
        const hit = labels.find((l) => cl.startsWith(l, i));
        if (hit) {
          marks.push({ at: i, lbl: hit });
          i += hit.length;
        } else {
          i += 1;
        }
      }
      for (const m of cl.matchAll(/\d+(?:\.\d+)?/g)) {
        const before = marks.filter((h) => h.at < (m.index ?? 0));
        if (before.length === 0) continue;
        const lbl = before[before.length - 1]!.lbl;
        const v = round1(parseFloat(m[0]));
        if (lv.get(lbl)?.has(v)) continue;
        const others = new Set([...(allv.get(v) ?? new Set<string>())].filter((x) => x !== lbl));
        out.push(
          `${lbl}=${m[0]}（${others.size ? "应属" + [...others].sort().join("/").slice(0, 20) : "该项无此数"}）`,
        );
      }
    }
  }
  return out;
}

/** 旬报是否合格；不合格时给出人话原因（照 `play._report` 的口径）。 */
export function reportProblems(
  report: string,
  res: Record<string, any>,
  dg: Digest,
  source: string,
): { bad: string[]; mis: string[]; tooLong: boolean; pendingMismatch: boolean } {
  const lines = report.split("\n");
  const bad = badNumbers(report, source);
  const mis = misplaced(report, res, dg);
  const tooLong = lines.length > 8;
  const pending = res["状态"] === "待票拟";
  const pendingMismatch =
    pending &&
    !["骰", "待圣裁"].every((h) =>
      lines.filter((l) => l.startsWith(h)).every((l) => l.includes("待内阁票拟、司礼监批红，呈皇上裁定")),
    );
  return { bad, mis, tooLong, pendingMismatch };
}
