import { describe, expect, it } from "vitest";

import { inferKind, pairByText } from "@/app/api/saves/[id]/annals/route";

/**
 * 起居注与索引的关联。
 *
 * 这一组的核心场景是审阅点出的：**两次下旨 → 撤销 → 再下旨**。
 *
 * `sim.py:cmd_undo` 会自己往 `log.md` 追加一行「↩ 撤销」，但不经过我们写
 * `event_log` 的那一步。原先按「log 第 i 行 ↔ event_log 第 i 行」配，撤销那行
 * 没有索引，于是后面每一行整体错位一格：第 4 行（新旨意）配上了第 3 条索引
 * （上一道旨意），结算 JSON、旬报、展开、导出全都串到别人的账上。
 *
 * 现在按行文匹配，重复行按先后消费。
 */

type Row = {
  seq: number;
  turn: number;
  kind: string;
  line: string;
  res: unknown;
  edictText: string | null;
  report: string | null;
  reportSrc: string | null;
  voided: boolean;
};

function row(seq: number, turn: number, line: string, marker: string): Row {
  return {
    seq,
    turn,
    kind: "旨意",
    line,
    res: { 标记: marker, 回合: turn },
    edictText: null,
    report: `旬报-${marker}`,
    reportSrc: "model",
    voided: false,
  };
}

describe("两次下旨 → 撤销 → 再下旨", () => {
  // log.md 的真实形状：撤销行由引擎追加，没有索引，且它自己含「第N回合」
  const L1 = "- R1 嘉靖元年正月上旬｜拨款 E04 30万两（秦惊鸿）｜事败";
  const L2 = "- R1 嘉靖元年正月中旬｜查案 E01 （温若兰）｜事成";
  const LR = "- ↩ 撤销：第2回合 → 回到第1回合（嘉靖元年正月中旬）";
  const L3 = "- R2 嘉靖元年正月中旬｜赈灾 北直隶（顾惜珠）｜事成";

  const lines = [L1, L2, LR, L3];
  // 索引只有三条：两次下旨 + 撤销后的那道旨意（撤销行没有索引）
  const rows = [row(1, 1, L1, "第一旨"), row(2, 1, L2, "第二旨"), row(3, 2, L3, "第三旨")];

  it("撤销行不占索引，第四行不会串到第二旨的账上", () => {
    const items = pairByText(lines, rows);
    expect(items).toHaveLength(4);
    // 前三行按序对齐
    expect(items[0]!.res).toEqual({ 标记: "第一旨", 回合: 1 });
    expect(items[1]!.res).toEqual({ 标记: "第二旨", 回合: 1 });
    // 撤销行：没有索引，结算 JSON 必须为空，而不是借用别人那一条
    expect(items[2]!.res).toBeNull();
    expect(items[2]!.kind).toBe("撤销");
    // 关键：第四行是第三旨，不是第二旨
    expect(items[3]!.res).toEqual({ 标记: "第三旨", 回合: 2 });
    expect(items[3]!.report).toBe("旬报-第三旨");
  });

  it("撤销行的回合记「回到的那一回合」", () => {
    const items = pairByText(lines, rows);
    expect(items[2]!.turn).toBe(1);
  });

  it("旬报不会串行：每行的旬报只属于该行", () => {
    const items = pairByText(lines, rows);
    expect(items[0]!.report).toBe("旬报-第一旨");
    expect(items[1]!.report).toBe("旬报-第二旨");
    expect(items[2]!.report).toBeNull();
    expect(items[3]!.report).toBe("旬报-第三旨");
  });

  it("导出（整段）同样不串：序列化后每行的标记与行号一致", () => {
    const exported = JSON.parse(JSON.stringify(pairByText(lines, rows))) as Array<{
      seq: number;
      res: { 标记?: string } | null;
    }>;
    expect(exported.map((x) => x.res?.标记 ?? null)).toEqual(["第一旨", "第二旨", null, "第三旨"]);
  });
});

describe("行文相同的重复行按先后消费", () => {
  // 同一句「国势如何」连按两次，log 与索引各两行、内容完全一样
  const dup = "- R1 嘉靖元年正月上旬｜查案 E01 （温若兰）｜事成";
  const lines = [dup, dup];
  const rows = [row(1, 1, dup, "甲"), row(2, 1, dup, "乙")];

  it("分别配到甲乙，不会两行都拿同一条", () => {
    const items = pairByText(lines, rows);
    expect(items[0]!.res).toEqual({ 标记: "甲", 回合: 1 });
    expect(items[1]!.res).toEqual({ 标记: "乙", 回合: 1 });
  });
});

describe("索引比 log 少 / 多时都不崩", () => {
  it("log 有历史行、索引从中间开始：历史行 res 为 null", () => {
    const lines = ["- R1 旧行（历史导入，无索引）", "- R1 新行"];
    const rows = [row(1, 1, "- R1 新行", "新")];
    const items = pairByText(lines, rows);
    expect(items[0]!.res).toBeNull();
    expect(items[1]!.res).toEqual({ 标记: "新", 回合: 1 });
  });

  it("索引比 log 多（撤销回退了世界）：多余的索引不影响已有配对", () => {
    const lines = ["- R1 甲行"];
    const rows = [row(1, 1, "- R1 甲行", "甲"), row(2, 1, "- R1 已不在 log 里的行", "乙")];
    const items = pairByText(lines, rows);
    expect(items).toHaveLength(1);
    expect(items[0]!.res).toEqual({ 标记: "甲", 回合: 1 });
  });

  it("空 log 与空索引", () => {
    expect(pairByText([], [])).toEqual([]);
  });
});

describe("无索引行的类别推断", () => {
  it("撤销行认成「撤销」", () => {
    expect(inferKind("- ↩ 撤销：第2回合 → 回到第1回合（嘉靖元年正月中旬）")).toBe("撤销");
  });

  it("普通旨意行认成「旨意」", () => {
    expect(inferKind("- R1 嘉靖元年正月上旬｜拨款 E04（秦惊鸿）")).toBe("旨意");
  });
});
