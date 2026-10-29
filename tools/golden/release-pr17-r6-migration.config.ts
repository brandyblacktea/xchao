import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";
/** 独立审阅诊断，失败与默认测试分开统计。 */
export default defineConfig({resolve:{alias:{"@":fileURLToPath(new URL("../../src",import.meta.url))}},test:{environment:"node",include:["tools/golden/release-pr17-r6-migration.repro.ts"],maxWorkers:1}});
