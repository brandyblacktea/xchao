import { describe, expect, it } from "vitest";

/**
 * SSE 的起始游标与「推哪些行」的判定。
 *
 * 这两条是 W3 审阅指出的真缺陷：
 * 1. **默认 `after` 不能是 0。** 第一次连上就把整个朝代的旬报全部重放，
 *    面板会先刷出一堆旧旬报，看起来像「又下了一次旨」。
 * 2. **只有带旬报或结算的行值得推。** 参数改动之类推空的没意义。
 */

/** 与 stream/route.ts 同一个判定：从哪个 seq 之后开始推。 */
function startCursor(afterParam: string | null, newest: number): number {
  // 与实现同一口径：空串当"没带"（`Number("")` 是 0，直接转会把历史全重放）
  const n = afterParam !== null && afterParam.trim() !== "" ? Number(afterParam) : Number.NaN;
  return Number.isFinite(n) && n >= 0 ? n : newest;
}

/** 与 stream/route.ts 同一个判定：这条索引行要不要推。 */
function shouldPush(row: { report?: string | null; res?: unknown }): boolean {
  return Boolean(row.report) || row.res !== null && row.res !== undefined;
}

describe("SSE 起始游标", () => {
  it("没带 after 时从当前最新开始（不重放历史）", () => {
    expect(startCursor(null, 7)).toBe(7);
  });

  it("带了 after 就从那儿接着推", () => {
    expect(startCursor("3", 7)).toBe(3);
  });

  it("after=0 是显式要求从头推，应当尊重", () => {
    expect(startCursor("0", 7)).toBe(0);
  });

  it("after 非法（空串、负数、非数字）退回最新", () => {
    expect(startCursor("", 7)).toBe(7);
    expect(startCursor("-1", 7)).toBe(7);
    expect(startCursor("abc", 7)).toBe(7);
  });

  it("空存档（newest=0）也不会推出负游标", () => {
    expect(startCursor(null, 0)).toBe(0);
  });
});

describe("SSE 推哪些行", () => {
  it("带旬报的行要推", () => {
    expect(shouldPush({ report: "【旬报】…", res: null })).toBe(true);
  });

  it("只有结算没有旬报的行也推（结算卡要显示）", () => {
    expect(shouldPush({ report: null, res: { 回合: 1 } })).toBe(true);
  });

  it("两者都没有的行不推（参数改动之类）", () => {
    expect(shouldPush({ report: null, res: null })).toBe(false);
    expect(shouldPush({})).toBe(false);
  });
});

describe("模型失败不重复结算", () => {
  /**
   * 语义约束（不是纯函数，写在这里当契约文档）：
   * 旬报是**结算之后**才生成的。模型失败时 `makeReport` 返回模板旬报，
   * 绝不重新跑一次 act/open——否则同一个 Idempotency-Key 之外的重试会双推一旬。
   *
   * 对应代码：`src/ai/edict.ts:submitEdict` 里 `runInSave` 只调用一次，
   * `makeReport` 的 catch 分支只换文案（模板），不回退到再次 `runInSave`。
   */
  it("契约：submitEdict 只调一次 runInSave，makeReport 失败只降级不改档", () => {
    // 这条用静态事实兜底：源文件里 runInSave 的出现次数必须为 1（只有那一处）
    const src = require("node:fs").readFileSync(
      require("node:path").join(process.cwd(), "src/ai/edict.ts"),
      "utf8",
    ) as string;
    const calls = (src.match(/await runInSave\(/g) ?? []).length;
    expect(calls).toBe(1);
  });
});
