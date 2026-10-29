import { describe, expect, it } from "vitest";

import { tallyAcceptance, type AcceptanceRow } from "../scripts/acceptance-w3";

/**
 * W3 验收统计回归测试。
 *
 * 对应历史缺陷：
 * scripts/acceptance-w3.ts 输出 23 条 PASS、3 条 SKIP，
 * 但旧统计实现将 SKIP 算作通过，末尾误打印「26/26 通过」。
 *
 * 验收规则：
 * 1. PASS / FAIL / SKIP 分别独立准确计数；
 * 2. SKIP 不得算入 passed（通过数）；
 * 3. 存在 FAIL 时 exitCode 必须非零（1），全通过或仅有 SKIP 时为 0；
 * 4. 汇总行格式必须保持 CI 可匹配的通过率断言，并附带准确明细。
 */
describe("W3 验收统计 (tallyAcceptance)", () => {
  it("无模型路径：23 PASS / 3 SKIP / 0 FAIL 准确统计为 23/26 通过而不是 26/26", () => {
    const rows: AcceptanceRow[] = [
      ...Array.from({ length: 23 }, (_, i) => ({
        name: `用例-${i + 1}`,
        status: "PASS" as const,
        detail: "ok",
      })),
      { name: "模型下旨", status: "SKIP", detail: "未加 --llm" },
      { name: "模型P95", status: "SKIP", detail: "未加 --llm" },
      { name: "模型校验", status: "SKIP", detail: "未加 --llm" },
    ];

    const result = tallyAcceptance(rows);

    expect(result.total).toBe(26);
    expect(result.passed).toBe(23);
    expect(result.skipped).toBe(3);
    expect(result.failed).toBe(0);
    expect(result.exitCode).toBe(0);
    expect(result.passRatioText).toBe("23/26 通过");
    expect(result.detailText).toBe("明细：23 PASS / 0 FAIL / 3 SKIP");
  });

  it("存在失败时非零退出且正确计入未过", () => {
    const rows: AcceptanceRow[] = [
      { name: "用例-1", status: "PASS", detail: "ok" },
      { name: "用例-2", status: "FAIL", detail: "断言不匹配" },
      { name: "用例-3", status: "SKIP", detail: "未加 --llm" },
    ];

    const result = tallyAcceptance(rows);

    expect(result.total).toBe(3);
    expect(result.passed).toBe(1);
    expect(result.failed).toBe(1);
    expect(result.skipped).toBe(1);
    expect(result.exitCode).toBe(1);
    expect(result.passRatioText).toBe("1/3 通过，1 未过");
    expect(result.detailText).toBe("明细：1 PASS / 1 FAIL / 1 SKIP");
  });

  it("全量通过时正确统计 26/26 通过", () => {
    const rows: AcceptanceRow[] = Array.from({ length: 26 }, (_, i) => ({
      name: `用例-${i + 1}`,
      status: "PASS",
      detail: "ok",
    }));

    const result = tallyAcceptance(rows);

    expect(result.total).toBe(26);
    expect(result.passed).toBe(26);
    expect(result.skipped).toBe(0);
    expect(result.failed).toBe(0);
    expect(result.exitCode).toBe(0);
    expect(result.passRatioText).toBe("26/26 通过");
    expect(result.detailText).toBe("明细：26 PASS / 0 FAIL / 0 SKIP");
  });
});
