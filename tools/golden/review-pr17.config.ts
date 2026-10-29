import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";

/** 审阅专用，显式运行，不混入默认测试。 */
export default defineConfig({
  resolve: { alias: { "@": fileURLToPath(new URL("../../src", import.meta.url)) } },
  test: { environment: "node", include: ["tools/golden/review-pr17.repro.ts"] },
});
