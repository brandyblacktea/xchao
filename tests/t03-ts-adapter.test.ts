/**
 * T03 切片二：TS 适配器锁定与摘要校验测试（契约 §3.3）。
 */

import { describe, expect, it } from "vitest";

import {
  CURRENT_TS_ADAPTER_ID,
  computeTsAdapterDigest,
  computeTsFileDigest,
  TS_ADAPTER_PARTICIPATING_FILES,
  verifyTsAdapter,
} from "../src/lib/versioning/ts-adapters";

describe("T03: TypeScript 组织与文本适配器锁定 (TS Adapter Locking)", () => {
  it("参与适配器的 16 个核心 TS 模块全部存在且可计算摘要", () => {
    expect(TS_ADAPTER_PARTICIPATING_FILES.length).toBe(16);
    for (const rel of TS_ADAPTER_PARTICIPATING_FILES) {
      const digest = computeTsFileDigest(rel);
      expect(digest).toMatch(/^[a-f0-9]{64}$/);
    }
  });

  it("当前适配器标识与计算摘要通过合法性自检", () => {
    const actualDigest = computeTsAdapterDigest();
    expect(actualDigest.startsWith("sha256:")).toBe(true);

    const check = verifyTsAdapter(CURRENT_TS_ADAPTER_ID, actualDigest);
    expect(check.ok).toBe(true);
    expect(check.reason).toBeUndefined();
  });

  it("当 tsAdapterId 未知时，必须 Fail-Closed 拒绝", () => {
    const actualDigest = computeTsAdapterDigest();
    const check = verifyTsAdapter("ts-org-v2-future", actualDigest);
    expect(check.ok).toBe(false);
    expect(check.reason).toContain("未知的 TS 适配器标识");
  });

  it("当 TS 模块内容被篡改导致摘要不匹配时，必须 Fail-Closed 拒绝", () => {
    const fakeDigest = "sha256:0000000000000000000000000000000000000000000000000000000000000000";
    const check = verifyTsAdapter(CURRENT_TS_ADAPTER_ID, fakeDigest);
    expect(check.ok).toBe(false);
    expect(check.reason).toContain("TS 适配器内容摘要不匹配");
  });
});
