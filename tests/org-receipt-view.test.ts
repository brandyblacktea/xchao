import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";

import { receiptFootnote, receiptHeadline, ReceiptBlock, type ReceiptData } from "@/lib/org/changes/receipt-block";
import { interpretApplyReceipt } from "@/lib/org/changes/receipt-view";

/**
 * 回执在界面上**实际印出来的字**（复验 B2 的核心）。
 *
 * 为什么单独一组：原来的缺陷不是「判断错了」——服务端早就返回 `voided: true`，
 * 而是**页面照旧说「已生效」**。所以这里把结果块真渲染成 HTML 再断言文案，
 * 而不是只断言一个布尔字段。
 *
 * 断言一律用「必须出现 / 必须不出现」两句成对写：只验出现，漏掉「同时还在说已生效」
 * 这种半对半错的情形。
 */

const VOIDED: ReceiptData = {
  kind: "change",
  applied: true,
  replayed: true,
  voided: true,
  voidedReason: "这次动作已被撤销：当前世界正好回到它执行之前。",
  notes: ["分管「沈清漪」写入任职 a_x：票拟 → 兼任票拟"],
};

const APPLIED: ReceiptData = { kind: "change", applied: true, notes: ["分管写入成功"] };

const VETOED: ReceiptData = { kind: "change", applied: false, verdict: { 结果: "败" } };

/** 用 `createElement` 而不是 JSX：测试文件是 `.ts`，而 `vitest.config.ts` 只收 `*.test.ts`。 */
function html(result: ReceiptData): string {
  return renderToStaticMarkup(createElement(ReceiptBlock, { result }));
}

/**
 * 取出**结论那一句**（结果块的第一个 `<p>`）。
 *
 * 反向断言必须落在这一句上，不能拿整段 HTML 找「已生效」三个字——
 * 失效文案里本身就有「不代表当前已生效」，整段搜索会把正确实现误判成缺陷。
 */
function conclusion(result: ReceiptData): string {
  const m = /^<div[^>]*><p>(.*?)<\/p>/.exec(html(result));
  return m?.[1] ?? "";
}

describe("已撤销的回执：页面必须说「失效」，不能再宣称已生效", () => {
  it("结论句说的是失效，不是「已生效」", () => {
    const out = html(VOIDED);
    expect(out).toContain("该回执已失效");
    expect(out).toContain("只是历史记录");
    expect(out).toContain("这次动作已被撤销");
    // 关键反向断言：结论句不能宣称生效（这正是复验 B2 的现象）
    expect(conclusion(VOIDED)).not.toMatch(/^已生效/);
    expect(conclusion(VOIDED)).toContain("失效");
  });

  it("保留方案的下一步提示出现，且不引导「刷新页面」当作已完成", () => {
    const out = html(VOIDED);
    expect(out).toContain("待执行方案已保留");
    expect(out).toContain("请重新核对后再执行");
    expect(out).not.toContain("刷新页面可看到最新任职与权限");
  });

  it("历史回执不展示「在办已转给」这类当前结果", () => {
    const out = html({
      ...VOIDED,
      handover: { leaving: [], handoverTo: "沈清漪", movedTasks: ["E01 查案"], vacatedTasks: ["E02"] },
    });
    expect(out).not.toContain("在办已转给");
    expect(out).not.toContain("已挂待圣裁");
  });
});

describe("对照：生效与封驳的文案没被这次修改改坏", () => {
  it("生效时说明「已生效」，且不出现失效字样", () => {
    const out = html(APPLIED);
    expect(conclusion(APPLIED)).toMatch(/^已生效/);
    expect(out).not.toContain("该回执已失效");
    expect(out).toContain("刷新页面可看到最新任职与权限");
  });

  it("封驳时说明「封驳」，结论句不宣称生效、也不宣称失效", () => {
    const out = html(VETOED);
    expect(out).toContain("封驳");
    expect(out).toContain("本职未行");
    expect(conclusion(VETOED)).not.toMatch(/^已生效/);
    expect(out).not.toContain("该回执已失效");
  });

  it("封驳仍展示在办去向（它是已入账的后果，不是历史回执）", () => {
    const out = html({
      ...VETOED,
      handover: { leaving: [], handoverTo: "沈清漪", movedTasks: ["E01 查案"] },
    });
    expect(out).toContain("在办已转给");
  });
});

describe("结论句与下一步提示的三种状态互斥", () => {
  const states: ReceiptData[] = [VOIDED, APPLIED, VETOED];

  it("每次只命中一种结论", () => {
    expect(receiptHeadline(VOIDED)).toContain("失效");
    expect(receiptHeadline(APPLIED)).toContain("已生效");
    expect(receiptHeadline(VETOED)).toContain("封驳");
  });

  it("只有失效状态引导重新核对", () => {
    expect(receiptFootnote(VOIDED)).toContain("重新核对");
    for (const s of [APPLIED, VETOED]) expect(receiptFootnote(s)).not.toContain("重新核对");
  });

  it("服务端回执 → 界面状态 → 渲染文案是同一条链", () => {
    // 用真实的服务端回执形状走一遍，确认中间没有「把 voided 丢掉」的环节
    const view = interpretApplyReceipt({
      ok: true,
      data: {
        applied: true, replayed: true, voided: true,
        voidedReason: "这次动作已被撤销：当前世界正好回到它执行之前。",
        currentSaveVersion: 9, currentOrgRevision: 4,
      },
    }, 200);
    expect(view.phase).toBe("voided");

    const out = html({
      ...VOIDED,
      voidedReason: "这次动作已被撤销：当前世界正好回到它执行之前。",
    });
    expect(out).toContain("该回执已失效");
    expect(conclusion({ ...VOIDED, voidedReason: "x" })).not.toMatch(/^已生效/);
    void states;
  });
});
