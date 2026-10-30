/**
 * T03 只读分析器 × 26 份真实冻结引擎底本长期回归测试。
 *
 * 对照《spec/复验_PR25_T03分析器_2026-10-30_第二轮.md》第 4 节要求：
 * - 调用 tools/golden/t03-fixtures/generate.py 在临时目录生成全部 26 份真实底本；
 * - 逐份调用 inspectSave()，与 tools/golden/t03-fixtures/manifest.json 的 expectedClassification 逐字段严格比对；
 * - 若当前运行环境未安装 numpy，必须显式标为 SKIP 并说明原因，严禁静默通过。
 */
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";

import { inspectSave } from "../src/lib/versioning/inspector";

function resolvePythonWithNumpy(): { bin: string; pyVer: string; npVer: string } | null {
  const candidates = process.env.T03_TEST_PYTHON_BIN
    ? [process.env.T03_TEST_PYTHON_BIN]
    : ["python3", "/Library/Developer/CommandLineTools/usr/bin/python3", "/usr/bin/python3"];
  for (const bin of candidates) {
    try {
      const out = execFileSync(
        bin,
        ["-c", "import platform, numpy; print(platform.python_version() + '|' + numpy.__version__)"],
        { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] },
      ).trim();
      const [pyVer, npVer] = out.split("|");
      if (pyVer && npVer) {
        return { bin, pyVer, npVer };
      }
    } catch {
      // 尝试下一个候选解释器
    }
  }
  return null;
}

const PROFILE_FIELDS = [
  "ruleMode",
  "orgMode",
  "abmMode",
  "declaredRef",
  "evidenceStatus",
  "structuralCompatibility",
  "artifactResolvability",
] as const;

describe("T03: 26 份真实冻结引擎底本矩阵长期回归", { timeout: 30000 }, () => {
  it("生成 26 份真实引擎底本并与 manifest.json 预期分类矩阵逐字段比对", (ctx) => {
    const runtime = resolvePythonWithNumpy();
    if (!runtime) {
      ctx.skip(
        true,
        "当前 Python 环境未安装 numpy，显式标记为 SKIP（不得将缺依赖静默算作通过）",
      );
      return;
    }

    const repoRoot = path.resolve(__dirname, "..");
    const generateScript = path.join(repoRoot, "tools", "golden", "t03-fixtures", "generate.py");
    const manifestPath = path.join(repoRoot, "tools", "golden", "t03-fixtures", "manifest.json");

    const tempOutDir = fs.mkdtempSync(path.join(tmpdir(), "t03-fixtures-matrix-"));
    try {
      execFileSync(runtime.bin, [generateScript, "--out-dir", tempOutDir], {
        cwd: repoRoot,
        stdio: "pipe",
      });

      const fixturesRoot = path.join(tempOutDir, "fixtures");
      const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8")) as {
        fixtures: Record<
          string,
          {
            expectedClassification: Record<string, unknown>;
          }
        >;
      };

      const ids = Object.keys(manifest.fixtures).sort();
      expect(ids.length).toBe(26);

      const mismatches: Array<{ id: string; diffs: string[] }> = [];

      for (const id of ids) {
        const expected = manifest.fixtures[id]!.expectedClassification;
        const dir = path.join(fixturesRoot, id);
        const files: Record<string, Buffer> = {};
        for (const name of ["world.json", "abm_state.npz"]) {
          const p = path.join(dir, name);
          if (fs.existsSync(p)) {
            files[name] = fs.readFileSync(p);
          }
        }

        const report = inspectSave({ files });
        const actual: Record<string, unknown> = {
          ...report.profile,
          verdict: report.verdict,
        };

        const diffs: string[] = [];
        for (const field of [...PROFILE_FIELDS, "verdict"]) {
          if (actual[field] !== expected[field]) {
            diffs.push(
              `${field}: 期望 ${JSON.stringify(expected[field])} !== 实际 ${JSON.stringify(actual[field])}`,
            );
          }
        }

        const expCodes = ((expected["actionsRequired"] as Array<{ code: string }> | undefined) ?? [])
          .map((a) => a.code)
          .join(",");
        const actCodes = report.actionsRequired.map((a) => a.code).join(",");
        if (expCodes !== actCodes) {
          diffs.push(`actionsRequired: 期望 [${expCodes}] !== 实际 [${actCodes}]`);
        }

        if (report.executionAllowed !== false) {
          diffs.push("executionAllowed 必须恒为 false");
        }

        if (diffs.length > 0) {
          mismatches.push({ id, diffs });
        }
      }

      expect(mismatches).toEqual([]);
      console.log(
        `[T03-MATRIX-PASS] 26 份冻结引擎底本矩阵全量逐字段比对通过 (Python=${runtime.pyVer}, numpy=${runtime.npVer})`,
      );
    } finally {
      fs.rmSync(tempOutDir, { recursive: true, force: true });
    }
  });
});
