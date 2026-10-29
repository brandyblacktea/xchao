import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";

/** 审阅专用：缺陷修复前预期报红，显式运行，不混入日常已通过的测试统计。 */
export default defineConfig({
  resolve: { alias: { "@": fileURLToPath(new URL("../../src", import.meta.url)) } },
  test: {
    environment: "node",
    include: ["tools/golden/review-batch-13-16.repro.ts"],
  },
});
