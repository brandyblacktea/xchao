import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs, { existsSync, readFileSync } from "node:fs";
import path from "node:path";

// @ts-expect-error -- minimatch 5 has no bundled types
import minimatch from "minimatch";
import { describe, expect, it } from "vitest";

import { computePythonTreeDigest, loadEngineManifest } from "../src/lib/versioning/manifest";
import { CURRENT_TS_ADAPTER_ID, verifyTsAdapter } from "../src/lib/versioning/ts-adapters";

/**
 * 引擎函数的打包清单与「只部署一个 Python 函数」。
 *
 * 这是上线前发现的一处真事故：`vercel.json` 的 `includeFiles` 原本只列了九个
 * Python 文件，**没有 `play.py`**。而 W3 新加的 `open_op: "check"` 会走到
 * `openedict._amt` → `import play`，`text_op` 更是直接 import 它。
 * 结果是：本地跑得好好的，一上生产，凡带数额的开放旨意一律
 * `ModuleNotFoundError: No module named 'play'`，而健康检查只列前九个文件、
 * 照样报 `engineFilesOk: true`。
 *
 * 所以这几处必须一起守住：打包清单里有写、健康检查里有查、D④ 之后
 * `functions` 里只剩 engine 一个函数、`api/org/*.py` 仍随 engine 函数打包。
 */

const ROOT = process.cwd();
const ENGINE_ENTRY = "api/engine/index.py";
const ORG_FILES = ["api/org/authority_change.py", "api/org/dispatch.py"];

function readVercelConfig(): { functions: Record<string, { includeFiles?: string; maxDuration?: number }> } {
  return JSON.parse(readFileSync(path.join(ROOT, "vercel.json"), "utf8")) as {
    functions: Record<string, { includeFiles?: string; maxDuration?: number }>;
  };
}

function getVercelIncludePattern(entry = ENGINE_ENTRY): string {
  return readVercelConfig().functions[entry]?.includeFiles ?? "";
}

function isVercelIgnored(relPath: string): boolean {
  const lines = readFileSync(path.join(ROOT, ".vercelignore"), "utf8")
    .split("\n")
    .map((l) => l.trim())
    .filter((l) => l && !l.startsWith("#"));
  const normalized = relPath.replace(/\/+$/, "");
  for (const line of lines) {
    const rawPattern = line.replace(/\/+$/, "");
    if (minimatch(normalized, rawPattern) || minimatch(normalized, rawPattern + "/**")) {
      return true;
    }
    if (line.endsWith("/") && (normalized === rawPattern || normalized.startsWith(rawPattern + "/"))) {
      return true;
    }
  }
  return false;
}

function diagEngineList(): string[] {
  const src = readFileSync(path.join(ROOT, "api", "engine", "index.py"), "utf8");
  const m = /engines = \[([\s\S]*?)\]/.exec(src);
  if (!m) throw new Error("在 index.py 里找不到 engines 清单");
  return [...m[1]!.matchAll(/"([^"]+\.py)"/g)].map((x) => x[1]!);
}

function getArtifactPythonFiles(): string[] {
  const src = readFileSync(path.join(ROOT, "api", "engine", "manifest.py"), "utf8");
  const m = /ARTIFACT_PYTHON_FILES\s*=\s*\(([\s\S]*?)\)/.exec(src);
  if (!m) throw new Error("在 api/engine/manifest.py 里找不到 ARTIFACT_PYTHON_FILES 清单");
  return [...m[1]!.matchAll(/"([^"]+\.py)"/g)].map((x) => x[1]!);
}

/** pyproject.toml 里 Vercel 官方支持的 Python 入口声明（framework preset 用）。 */
function getPyprojectEntrypoint(): string {
  const src = readFileSync(path.join(ROOT, "pyproject.toml"), "utf8");
  const m = /\[tool\.vercel\][\s\S]*?entrypoint\s*=\s*"([^"]+)"/.exec(src);
  if (!m) throw new Error("pyproject.toml 缺少 [tool.vercel] entrypoint");
  return m[1]!;
}

/** 引擎要 import 的全部 Python 模块文件名。 */
const REQUIRED_FILES = [
  "sim.py",
  "socsim.py",
  "auto.py",
  "shangci.py",
  "xiangbing.py",
  "qi.py",
  "zonghui.py",
  "openedict.py",
  "opennorm.py",
  "play.py",
  "evlog.py",
];

describe("vercel.json 只配置一个 Python 函数", () => {
  it("functions 里只剩 api/engine/index.py 一个条目，且它是唯一的 Python 函数", () => {
    const entries = Object.keys(readVercelConfig().functions);
    expect(entries).toEqual([ENGINE_ENTRY]);
    const pythonEntries = entries.filter((p) => p.endsWith(".py"));
    expect(pythonEntries).toHaveLength(1);
  });

  it("api/org/*.py 不再有自己的 functions 条目（它们只作为被 import 的模块打包）", () => {
    const entries = Object.keys(readVercelConfig().functions);
    for (const file of ORG_FILES) {
      expect(entries, `${file} 不应再是独立函数`).not.toContain(file);
    }
  });

  it("pyproject.toml 用 tool.vercel.entrypoint 把 Python 预设的入口指向 engine 函数", () => {
    expect(getPyprojectEntrypoint()).toBe("api.engine.index:handler");
  });

  it("entrypoint 的模块路径与 functions 的 key 是同一个文件，且该文件导出 handler", () => {
    const modulePath = getPyprojectEntrypoint().split(":")[0]!.replace(/\./g, "/") + ".py";
    expect(modulePath).toBe(ENGINE_ENTRY);
    expect(Object.keys(readVercelConfig().functions)).toContain(modulePath);
    const src = readFileSync(path.join(ROOT, modulePath), "utf8");
    expect(src).toContain("class handler(BaseHTTPRequestHandler)");
  });
});

describe("vercel.json 的 includeFiles", () => {
  it("包含引擎要 import 的每一个模块（真实 minimatch 匹配）", () => {
    const pattern = getVercelIncludePattern();
    for (const file of REQUIRED_FILES) {
      expect(minimatch(file, pattern), `includeFiles 真实 glob 未匹配到：${file}`).toBe(true);
    }
  });

  it("特别要有 play.py（W3 的 open_op / text_op 依赖它）", () => {
    const pattern = getVercelIncludePattern();
    expect(minimatch("play.py", pattern)).toBe(true);
  });

  it("api/org 的两个模块仍在 engine 函数的 includeFiles 里（否则 org_op 一调用就 ModuleNotFoundError）", () => {
    const pattern = getVercelIncludePattern();
    for (const file of ORG_FILES) {
      expect(minimatch(file, pattern), `${file} 必须随 engine 函数打包`).toBe(true);
    }
  });

  it("ARTIFACT_PYTHON_FILES 中的 13 个规则制品文件全部被 api/engine/index.py 的 includeFiles 真实匹配 (R6/R8)", () => {
    const pattern = getVercelIncludePattern(ENGINE_ENTRY);
    const artifactFiles = getArtifactPythonFiles();
    expect(artifactFiles.length).toBe(13);

    for (const rel of artifactFiles) {
      expect(minimatch(rel, pattern), `规则制品文件 ${rel} 未被 api/engine/index.py 的 includeFiles 匹配`).toBe(true);
    }
  });

  it("engine_manifest.json 必须被 api/engine/index.py 的 includeFiles 真实匹配", () => {
    const pattern = getVercelIncludePattern(ENGINE_ENTRY);
    expect(minimatch("engine_manifest.json", pattern)).toBe(true);
  });

  it("反例断言：旧的花括号外逗号拼接写法无法匹配到 sim.py (R8)", () => {
    const legacyBadPattern =
      "{sim,auto,shangci,xiangbing,qi,zonghui,openedict,opennorm,socsim,play}.py,api/org/authority_change.py,api/org/dispatch.py,engine_manifest.json,engine/artifacts/**";
    // 花括号外的逗号在 glob 语义中只是普通文件名字符，整串无法匹配任何正常单个文件
    expect(minimatch("sim.py", legacyBadPattern)).toBe(false);
    expect(minimatch("play.py", legacyBadPattern)).toBe(false);
    expect(minimatch("api/org/authority_change.py", legacyBadPattern)).toBe(false);
    expect(minimatch("engine_manifest.json", legacyBadPattern)).toBe(false);
  });
});

describe("健康检查的文件清单", () => {
  it("检查的文件都在 includeFiles 里（清单之间不许漂）", () => {
    const pattern = getVercelIncludePattern();
    const missing = diagEngineList().filter((f) => !minimatch(f, pattern));
    expect(missing, `diag 检查了没打包的文件：${missing.join(", ")}`).toEqual([]);
  }, 30000);

  it("把 play.py 也列进去了", () => {
    expect(diagEngineList()).toContain("play.py");
  });
});

/**
 * `api/org/*.py` 仍是 engine 函数要被 import 的模块，只是不再各自成为函数。
 *
 * 这是 P0 那次 `play.py` 漏打包的同类问题：本地能 import 到，线上函数包里没有，
 * 一调用就 ModuleNotFoundError。现在两件事都要守：
 * ① 它们不再有 functions 条目（D④ 的存储修复）；
 * ② 它们仍被 engine 的 includeFiles 真实覆盖，并且真的能被 import 出 handler。
 */
describe("api/org/*.py 随 engine 函数打包（不再单独成为函数）", () => {
  for (const entry of ORG_FILES) {
    it(`${entry} 存在、被 includeFiles 覆盖，且其 import 的引擎模块也在包里`, () => {
      const pattern = getVercelIncludePattern(ENGINE_ENTRY);
      expect(() => readFileSync(path.join(ROOT, entry), "utf8")).not.toThrow();
      expect(minimatch(entry, pattern), `${entry} 未被 engine 的 includeFiles 匹配`).toBe(true);

      const src = readFileSync(path.join(ROOT, entry), "utf8");
      const imported = [...src.matchAll(/^import (\w+) as \w+/gm)].map((m) => `${m[1]}.py`);
      expect(imported.length, "没找到 import 行，正则可能失效").toBeGreaterThan(0);
      for (const f of imported) {
        expect(minimatch(f, pattern), `${entry} import 了 ${f} 但没打包`).toBe(true);
      }
    });
  }

  it("authority_change 与 dispatch 都还能 import 出 handler", () => {
    const code = [
      "import importlib.util,json",
      "result={}",
      "for name in ['authority_change','dispatch']:",
      " spec=importlib.util.spec_from_file_location(name,'api/org/'+name+'.py')",
      " module=importlib.util.module_from_spec(spec);spec.loader.exec_module(module)",
      " result[name]=hasattr(module,'handler')",
      "print(json.dumps(result))",
    ].join("\n");
    const result = JSON.parse(execFileSync(process.env.PYTHON_BIN ?? "python3", ["-c", code], { encoding: "utf8" }));
    expect(result).toEqual({ authority_change: true, dispatch: true });
  }, 30000);
});

/**
 * .vercelignore 的 `.git/` 曾让引擎项目的 Ignored Build Step 失效：
 * 构建机在跑 `git diff --quiet HEAD^ HEAD -- ...` 之前就把 .git 删掉了，
 * 命令一律失败 → 每次合并都重建引擎。这里守住「不再排除 .git」，并证明
 * 它也不会被 includeFiles 带进函数包。
 */
describe(".vercelignore 不再排除 .git", () => {
  const lines = readFileSync(path.join(ROOT, ".vercelignore"), "utf8")
    .split("\n")
    .map((l) => l.trim());

  it("没有 .git/ 或 .git 条目", () => {
    expect(lines).not.toContain(".git/");
    expect(lines).not.toContain(".git");
  });

  it("文件里写明了原因：Ignored Build Step 要用 git diff", () => {
    const text = readFileSync(path.join(ROOT, ".vercelignore"), "utf8");
    expect(text).toContain("Ignored Build Step");
    expect(text).toContain("git diff");
  });

  it("includeFiles 不会把 .git 下的文件打进函数包", () => {
    const pattern = getVercelIncludePattern();
    expect(minimatch(".git/config", pattern)).toBe(false);
    expect(minimatch(".git/FETCH_HEAD", pattern)).toBe(false);
  });
});

/**
 * T03 切片二：engine_manifest.json 制品清单完整性与探针自检 (契约 §3.4/§3.5)。
 */
describe("engine_manifest.json 制品清单完整性与自检 (T03 §3.4/§3.5)", { timeout: 60000 }, () => {
  it("vercel.json 的唯一函数载荷包含 engine_manifest.json 与 engine/artifacts/**，以及 api/org 模块", () => {
    const raw = getVercelIncludePattern(ENGINE_ENTRY);
    expect(raw, "必须包含 engine_manifest.json").toContain("engine_manifest.json");
    expect(raw, "必须包含 engine/artifacts/**").toContain("engine/artifacts/**");
    for (const file of ORG_FILES) {
      expect(minimatch(file, raw), `必须打包 ${file}`).toBe(true);
    }
    expect(minimatch("engine_manifest.json", raw), "真实 glob 必须匹配 engine_manifest.json").toBe(true);
    expect(minimatch("engine/artifacts/test.py", raw), "真实 glob 必须匹配 engine/artifacts/**").toBe(true);
  });

  it("engine_manifest.json 存在且符合 v1 规范", () => {
    const m = loadEngineManifest();
    expect(m.schemaVersion).toBe("v1");
    expect(m.currentArtifactId).toBeTruthy();
    expect(m.artifacts[m.currentArtifactId]).toBeDefined();
  }, 30000);

  it("清单中 currentArtifactId 所列 13 个 Python 文件全部存在且 SHA-256 逐一吻合", () => {
    const m = loadEngineManifest();
    const art = m.artifacts[m.currentArtifactId]!;
    const artDir = art.executionPath === "." ? ROOT : path.resolve(ROOT, art.executionPath);
    const files = Object.keys(art.pythonFiles).sort();
    expect(files.length).toBe(13);

    for (const rel of files) {
      const full = path.join(artDir, rel);
      expect(existsSync(full), `缺少 Python 文件：${rel}`).toBe(true);
      const buf = readFileSync(full);
      const hash = "sha256:" + createHash("sha256").update(buf).digest("hex");
      expect(hash, `文件 ${rel} SHA-256 摘要与清单不符`).toBe(art.pythonFiles[rel]);
    }
  }, 30000);

  it("pythonTreeDigest 严格等于 13 个 Python 文件的排序树摘要", () => {
    const m = loadEngineManifest();
    const art = m.artifacts[m.currentArtifactId]!;
    const artDir = art.executionPath === "." ? ROOT : path.resolve(ROOT, art.executionPath);
    const computed = computePythonTreeDigest(artDir, Object.keys(art.pythonFiles));
    expect(computed).toBe(art.pythonTreeDigest);
  }, 30000);

  it("tsAdapter 标识为 ts-org-v1b2-s0 且摘要与当前 16 个 TS 模块完全吻合", () => {
    const m = loadEngineManifest();
    const art = m.artifacts[m.currentArtifactId]!;
    expect(art.tsAdapter.id).toBe(CURRENT_TS_ADAPTER_ID);

    const check = verifyTsAdapter(art.tsAdapter.id, art.tsAdapter.digest, ROOT);
    expect(check.ok, check.reason).toBe(true);
  }, 30000);

  it("api/engine GET 探针 (diag) 报告 manifestOk: true 且清单中所有制品均 valid", () => {
    const code = [
      "import sys, json",
      `sys.path.insert(0, ${JSON.stringify(path.join(ROOT, "api", "engine"))})`,
      "import index",
      "print(json.dumps(index.diag()))",
    ].join("\n");
    const out = execFileSync(process.env.PYTHON_BIN ?? "python3", ["-c", code], { encoding: "utf8" });
    const diag = JSON.parse(out);
    expect(diag.manifestOk, `diag 返回 manifestOk 失败：${JSON.stringify(diag)}`).toBe(true);
    expect(diag.currentArtifactId).toBeTruthy();

    const m = loadEngineManifest();
    const artifactIds = Object.keys(m.artifacts);
    expect(artifactIds).toHaveLength(8);
    expect(artifactIds).toContain("v1.2-s0-a2f4c0c");
    expect(artifactIds).toContain("v1.3-z6-210cda4");
    expect(artifactIds).toContain("v1.4-j2-4f3cf19");
    expect(artifactIds).toContain("v1.4.1-j9-f1bfc0f");
    expect(artifactIds).toContain("v1.5-j1-aa0f6fa");
    expect(artifactIds).toContain("v1.5.1-evlog-9b72bec");
    expect(artifactIds).toContain("v1.5.2-j7seam-17d5483");
    expect(artifactIds).toContain("v1.5.3-j7gap-3212317");
    expect(m.currentArtifactId).toBe("v1.5-j1-aa0f6fa");
    expect(m.newSaveArtifactId).toBe("v1.5.1-evlog-9b72bec");
    expect(m.artifacts[m.newSaveArtifactId!]?.executionPath).toBe("engine/artifacts/v1.5.1-evlog-9b72bec");
    expect(m.artifacts["v1.5.2-j7seam-17d5483"]?.executionPath).toBe("engine/artifacts/v1.5.2-j7seam-17d5483");
    expect(m.artifacts["v1.5.3-j7gap-3212317"]?.executionPath).toBe(".");
    for (const aid of artifactIds) {
      expect(
        diag.artifactsChecked[aid]?.valid,
        `制品 ${aid} 在 diag.artifactsChecked 中未通过校验`
      ).toBe(true);
    }
  }, 30000);

  it("任一非当前制品无效时 manifestOk 为假", () => {
    const m = loadEngineManifest();
    const nonCurrentId = Object.keys(m.artifacts).find((id) => id !== m.currentArtifactId);
    expect(nonCurrentId, "必须存在至少一个非当前制品以供测试").toBeTruthy();

    const badManifest = JSON.parse(JSON.stringify(m));
    badManifest.artifacts[nonCurrentId!].executionPath = "ref/a2f4c0c";

    const tempDir = path.join(ROOT, "_golden", "_sandbox");
    fs.mkdirSync(tempDir, { recursive: true });
    const tempFile = path.join(tempDir, `bad-manifest-${Date.now()}.json`);
    fs.writeFileSync(tempFile, JSON.stringify(badManifest), "utf8");

    try {
      const code = [
        "import os, sys, json",
        `os.environ["ENGINE_MANIFEST_PATH"] = ${JSON.stringify(tempFile)}`,
        `sys.path.insert(0, ${JSON.stringify(path.join(ROOT, "api", "engine"))})`,
        "import index",
        "print(json.dumps(index.diag()))",
      ].join("\n");
      const out = execFileSync(process.env.PYTHON_BIN ?? "python3", ["-c", code], { encoding: "utf8" });
      const diag = JSON.parse(out);

      expect(diag.currentArtifactId).toBe(m.currentArtifactId);
      expect(diag.artifactsChecked[m.currentArtifactId]?.valid).toBe(true);
      expect(diag.artifactsChecked[nonCurrentId!]?.valid).toBe(false);
      expect(diag.manifestOk).toBe(false);
    } finally {
      fs.rmSync(tempFile, { force: true });
    }
  }, 30000);

  it("compatibleFrom 字段格式与校验支持（TS 与 Python 侧双重校验）", () => {
    const m = loadEngineManifest();
    const current = m.artifacts[m.currentArtifactId]!;
    const newSave = m.artifacts[m.newSaveArtifactId!]!;
    // 事件索引修复改变了既有 JSON 键序字节，未满足逐字节兼容门槛时不声明兼容来源。
    expect(current.compatibleFrom).toContain("v1.4.1-j9-f1bfc0f");
    expect(newSave.compatibleFrom).toBeUndefined();

    // 校验 TS 侧非法格式拒绝
    const invalidManifest = JSON.parse(JSON.stringify(m));
    invalidManifest.artifacts[m.newSaveArtifactId!].compatibleFrom = ["v1.5-j1-aa0f6fa"];
    invalidManifest.artifacts[m.newSaveArtifactId!].compatibleFrom = "not-an-array";
    const tempFile = path.join(ROOT, "_golden", "_sandbox", `invalid-manifest-${Date.now()}.json`);
    fs.mkdirSync(path.dirname(tempFile), { recursive: true });
    fs.writeFileSync(tempFile, JSON.stringify(invalidManifest), "utf8");
    try {
      expect(() => loadEngineManifest(tempFile)).toThrow("compatibleFrom 必须是字符串数组");
    } finally {
      fs.rmSync(tempFile, { force: true });
    }

    // 校验 Python 侧非法格式拒绝
    const pyCode = [
      "import sys, os",
      `sys.path.insert(0, ${JSON.stringify(path.join(ROOT, "api", "engine"))})`,
      "import manifest",
      `manifest.load_manifest(${JSON.stringify(tempFile)})`,
    ].join("\n");
    fs.writeFileSync(tempFile, JSON.stringify(invalidManifest), "utf8");
    try {
      expect(() => {
        execFileSync(process.env.PYTHON_BIN ?? "python3", ["-c", pyCode], { encoding: "utf8" });
      }).toThrow();
    } finally {
      fs.rmSync(tempFile, { force: true });
    }
  });
});

describe("engine_manifest.json 全量制品打包完整性与运行守卫", { timeout: 60000 }, () => {
  const m = loadEngineManifest();
  const pattern = getVercelIncludePattern(ENGINE_ENTRY);

  for (const [aid, art] of Object.entries(m.artifacts)) {
    describe(`制品 ${aid} 完整性与运行`, () => {
      it(`制品 ${aid} 的 executionPath 目录存在，且未被 .vercelignore 排除且被 includeFiles 真实匹配`, () => {
        const artDir = art.executionPath === "." ? ROOT : path.resolve(ROOT, art.executionPath);
        expect(existsSync(artDir), `制品 ${aid} 的 executionPath 目录不存在：${art.executionPath}`).toBe(true);

        if (art.executionPath !== ".") {
          expect(
            minimatch(art.executionPath, pattern) || minimatch(art.executionPath + "/", pattern),
            `制品 ${aid} 的 executionPath ${art.executionPath} 未被 includeFiles 匹配`
          ).toBe(true);
          expect(
            isVercelIgnored(art.executionPath),
            `制品 ${aid} 的 executionPath ${art.executionPath} 被 .vercelignore 排除`
          ).toBe(false);
        }

        // 制品内全部 Python 模块文件均被打包包含且未被排除
        for (const rel of Object.keys(art.pythonFiles)) {
          const fileRelToRoot = art.executionPath === "." ? rel : path.join(art.executionPath, rel);
          expect(
            minimatch(fileRelToRoot, pattern),
            `制品 ${aid} 的文件 ${fileRelToRoot} 未被 includeFiles 匹配`
          ).toBe(true);
          expect(
            isVercelIgnored(fileRelToRoot),
            `制品 ${aid} 的文件 ${fileRelToRoot} 被 .vercelignore 排除`
          ).toBe(false);
        }
      });

      it(`制品 ${aid} 的 pythonTreeDigest 经实算严格等于清单值`, () => {
        const artDir = art.executionPath === "." ? ROOT : path.resolve(ROOT, art.executionPath);
        const computed = computePythonTreeDigest(artDir, Object.keys(art.pythonFiles));
        expect(computed).toBe(art.pythonTreeDigest);
      });

      it(`制品 ${aid} 的清单 Python 文件全部存在且 SHA-256 逐一吻合`, () => {
        const artDir = art.executionPath === "." ? ROOT : path.resolve(ROOT, art.executionPath);
        const files = Object.keys(art.pythonFiles).sort();
        const expectedCount = "evlog.py" in art.pythonFiles ? 13 : 12;
        expect(files.length).toBe(expectedCount);

        for (const rel of files) {
          const full = path.join(artDir, rel);
          expect(existsSync(full), `制品 ${aid} 缺少文件：${rel}`).toBe(true);
          const buf = readFileSync(full);
          const hash = "sha256:" + createHash("sha256").update(buf).digest("hex");
          expect(hash, `制品 ${aid} 的文件 ${rel} SHA-256 摘要与清单不符`).toBe(art.pythonFiles[rel]);
        }
      });

      it(`通过 api/engine/index.py 的 run({"artifactId": "${aid}"}) 真实拉起一次 status 退出码为 0`, () => {
        const code = [
          "import sys, json",
          `sys.path.insert(0, ${JSON.stringify(path.join(ROOT, "api", "engine"))})`,
          "import index",
          `init_res = index.run({"artifactId": ${JSON.stringify(aid)}, "argv": ["init", "--force"], "files": {}})`,
          `if init_res.get("code") != 0:`,
          `    print(json.dumps(init_res))`,
          `    sys.exit(0)`,
          `status_res = index.run({"artifactId": ${JSON.stringify(aid)}, "argv": ["status"], "files": init_res.get("files") or {}})`,
          "print(json.dumps(status_res))",
        ].join("\n");
        const out = execFileSync(process.env.PYTHON_BIN ?? "python3", ["-c", code], { encoding: "utf8" });
        const res = JSON.parse(out);
        expect(res.code, `制品 ${aid} run 执行失败：${res.stderr}`).toBe(0);
        expect(res.stdout).toContain("嘉靖");
      }, 30000);
    });
  }
});
