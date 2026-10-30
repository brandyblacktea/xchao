/**
 * T03 第四轮独立诊断：#25 分析器 × #24 已合入的 26 份冻结引擎底本。
 * 逐份把 world.json / abm_state.npz 喂给 inspectSave()，与 manifest.json 的 expectedClassification 逐字段比对。
 * 只读：不连数据库、不调模型、不改底本。任一字段不符即 exit 1。
 *
 * 用法（在已合入 master 的 #25 工作树里）：
 *   python3 tools/golden/t03-fixtures/generate.py --out-dir <临时目录>
 *   T03_REVIEW_FIXTURES=<临时目录>/fixtures npx tsx tools/golden/review-t03-r4-inspector-matrix.repro.ts
 */
import fs from "node:fs";
import path from "node:path";
import { inspectSave } from "../../src/lib/versioning/inspector";

const root = process.env.T03_REVIEW_FIXTURES;
if (!root) throw new Error("须设 T03_REVIEW_FIXTURES 指向生成的 fixtures 目录");
const manifestPath = path.join(process.cwd(), "tools", "golden", "t03-fixtures", "manifest.json");
const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8")) as {
  fixtures: Record<string, { expectedClassification: Record<string, unknown> }>;
};

// 分类字段逐字段严格比对；warnings 只做信息输出（底本用代码、分析器用中文说明，不要求同文）。
const FIELDS = [
  "ruleMode",
  "orgMode",
  "abmMode",
  "declaredRef",
  "evidenceStatus",
  "structuralCompatibility",
  "artifactResolvability",
] as const;

let mismatched = 0;
const ids = Object.keys(manifest.fixtures).sort();
for (const id of ids) {
  const expected = manifest.fixtures[id].expectedClassification;
  const dir = path.join(root, id);
  const files: Record<string, Buffer> = {};
  for (const name of ["world.json", "abm_state.npz"]) {
    const p = path.join(dir, name);
    if (fs.existsSync(p)) files[name] = fs.readFileSync(p);
  }
  const report = inspectSave({ files });
  const actual: Record<string, unknown> = { ...report.profile, verdict: report.verdict };
  const diffs: string[] = [];
  for (const f of [...FIELDS, "verdict"]) {
    if (actual[f] !== expected[f]) diffs.push(`${f}: 期望 ${String(expected[f])} 实际 ${String(actual[f])}`);
  }
  const expCodes = ((expected.actionsRequired as { code: string }[]) ?? []).map((a) => a.code).join(",");
  const actCodes = report.actionsRequired.map((a) => a.code).join(",");
  if (expCodes !== actCodes) diffs.push(`actionsRequired: 期望 [${expCodes}] 实际 [${actCodes}]`);
  if (report.executionAllowed !== false) diffs.push("executionAllowed 不为 false");
  if (diffs.length) mismatched += 1;
  console.log(JSON.stringify({ id, ok: diffs.length === 0, diffs, warnings: report.profile.warnings }));
}
console.log(JSON.stringify({ total: ids.length, mismatched }));
process.exit(mismatched ? 1 : 0);
