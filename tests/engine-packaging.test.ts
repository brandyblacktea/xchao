import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";

// @ts-expect-error -- minimatch 5 has no bundled types
import minimatch from "minimatch";
import { describe, expect, it } from "vitest";

import { computePythonTreeDigest, loadEngineManifest } from "../src/lib/versioning/manifest";
import { CURRENT_TS_ADAPTER_ID, verifyTsAdapter } from "../src/lib/versioning/ts-adapters";

/**
 * 引擎函数的打包清单。
 *
 * 这是上线前发现的一处真事故：`vercel.json` 的 `includeFiles` 原本只列了九个
 * Python 文件，**没有 `play.py`**。而 W3 新加的 `open_op: "check"` 会走到
 * `openedict._amt` → `import play`，`text_op` 更是直接 import 它。
 * 结果是：本地跑得好好的，一上生产，凡带数额的开放旨意一律
 * `ModuleNotFoundError: No module named 'play'`，而健康检查只列前九个文件、
 * 照样报 `engineFilesOk: true`。
 *
 * 所以这两处必须一起守住：打包清单里有写、健康检查里有查。
 */

const ROOT = process.cwd();

function getVercelIncludePattern(entry = "api/engine/index.py"): string {
  const cfg = JSON.parse(readFileSync(path.join(ROOT, "vercel.json"), "utf8")) as {
    functions: Record<string, { includeFiles?: string }>;
  };
  return cfg.functions[entry]?.includeFiles ?? "";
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
];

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

  it("ARTIFACT_PYTHON_FILES 中的 12 个规则制品文件全部被 api/engine/index.py 的 includeFiles 真实匹配 (R6/R8)", () => {
    const pattern = getVercelIncludePattern("api/engine/index.py");
    const artifactFiles = getArtifactPythonFiles();
    expect(artifactFiles.length).toBe(12);

    for (const rel of artifactFiles) {
      expect(minimatch(rel, pattern), `规则制品文件 ${rel} 未被 api/engine/index.py 的 includeFiles 匹配`).toBe(true);
    }
  });

  it("engine_manifest.json 必须被 api/engine/index.py 的 includeFiles 真实匹配", () => {
    const pattern = getVercelIncludePattern("api/engine/index.py");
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
 * P1b-2 新增的 `api/org/authority_change.py` 也要进打包清单。
 *
 * 这是 P0 那次 `play.py` 漏打包的同类问题：本地能 import 到，线上函数包里没有，
 * 一调用就 ModuleNotFoundError。所以两件事都要守：
 * ① 该文件在 vercel.json 里有一条 functions 条目；
 * ② 它的 includeFiles 同样含引擎十个模块（它会 import sim）。
 */
describe("api/org/authority_change.py 的打包", () => {
  const ENTRY = "api/org/authority_change.py";
  it("vercel.json 里给这个函数单独配了条目", () => {
    const cfg = JSON.parse(readFileSync(path.join(ROOT, "vercel.json"), "utf8")) as {
      functions?: Record<string, unknown>;
    };
    expect(Object.keys(cfg.functions ?? {})).toContain(ENTRY);
  });

  it("它的 includeFiles 也含引擎要 import 的全部模块", () => {
    const pattern = getVercelIncludePattern(ENTRY);
    const missing = REQUIRED_FILES.filter((f) => !minimatch(f, pattern));
    expect(missing, `${ENTRY} 的 includeFiles 缺：${missing.join(", ")}`).toEqual([]);
  });

  it("该文件确实存在（清单不能指向不存在的文件）", () => {
    expect(() => readFileSync(path.join(ROOT, ENTRY), "utf8")).not.toThrow();
  });

  it("它 import 的引擎模块都在清单里", () => {
    const src = readFileSync(path.join(ROOT, ENTRY), "utf8");
    const pattern = getVercelIncludePattern(ENTRY);
    const imported = [...src.matchAll(/^import (\w+) as engine/gm)].map((m) => `${m[1]}.py`);
    for (const f of imported) {
      expect(minimatch(f, pattern), `${ENTRY} import 了 ${f} 但没打包`).toBe(true);
    }
  });
});

/**
 * P1b-2 的第二个新 Python 模块 `api/org/dispatch.py`（事件抽取接缝）。
 *
 * 与上面同一个坑：它 `import sim` 与 `import auto`，两者都必须在函数包里。
 * 另外它 import 的是 `sim as engine` / `auto as auto_engine`，正则要一并认。
 */
describe("api/org/dispatch.py 的打包", () => {
  const ENTRY = "api/org/dispatch.py";

  it("vercel.json 里给这个函数单独配了条目", () => {
    const cfg = JSON.parse(readFileSync(path.join(ROOT, "vercel.json"), "utf8")) as {
      functions?: Record<string, unknown>;
    };
    expect(Object.keys(cfg.functions ?? {})).toContain(ENTRY);
  });

  it("它的 includeFiles 也含引擎要 import 的全部模块", () => {
    const pattern = getVercelIncludePattern(ENTRY);
    const missing = REQUIRED_FILES.filter((f) => !minimatch(f, pattern));
    expect(missing, `${ENTRY} 的 includeFiles 缺：${missing.join(", ")}`).toEqual([]);
  });

  it("它 import 的引擎模块都在清单里", () => {
    const src = readFileSync(path.join(ROOT, ENTRY), "utf8");
    const pattern = getVercelIncludePattern(ENTRY);
    const imported = [...src.matchAll(/^import (\w+) as \w+/gm)].map((m) => `${m[1]}.py`);
    expect(imported.length, "没找到 import 行，正则可能失效").toBeGreaterThan(0);
    for (const f of imported) {
      expect(minimatch(f, pattern), `${ENTRY} import 了 ${f} 但没打包`).toBe(true);
    }
  });

  it("该文件确实存在", () => {
    expect(() => readFileSync(path.join(ROOT, ENTRY), "utf8")).not.toThrow();
  });
});

/**
 * F01：两个组织 Python 模块必须有 Vercel 认的 HTTP 入口。
 *
 * 文件存在、includeFiles 齐，只能证明「打包带上了」，不能证明「能收请求」。
 * 这里直接 import 模块检查 `handler`；真实请求/子进程对拍在
 * `org-http-transport.integration.test.ts`。
 */
describe("api/org 的 Python 模块导出生产入口", () => {
  it("authority_change 与 dispatch 都有 handler", () => {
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
 * T03 切片二：engine_manifest.json 制品清单完整性与探针自检 (契约 §3.4/§3.5)。
 */
describe("engine_manifest.json 制品清单完整性与自检 (T03 §3.4/§3.5)", { timeout: 60000 }, () => {
  it("vercel.json 的 functions 包含 engine_manifest.json 与 engine/artifacts/**", () => {
    const cfg = JSON.parse(readFileSync(path.join(ROOT, "vercel.json"), "utf8")) as {
      functions: Record<string, { includeFiles?: string }>;
    };
    for (const entry of ["api/engine/index.py", "api/org/authority_change.py", "api/org/dispatch.py"]) {
      const raw = cfg.functions[entry]?.includeFiles ?? "";
      expect(raw, `${entry} 必须包含 engine_manifest.json`).toContain("engine_manifest.json");
      expect(raw, `${entry} 必须包含 engine/artifacts/**`).toContain("engine/artifacts/**");
      expect(minimatch("engine_manifest.json", raw), `${entry} 真实 glob 必须匹配 engine_manifest.json`).toBe(true);
      expect(minimatch("engine/artifacts/test.py", raw), `${entry} 真实 glob 必须匹配 engine/artifacts/**`).toBe(true);
    }
  });

  it("engine_manifest.json 存在且符合 v1 规范", () => {
    const m = loadEngineManifest();
    expect(m.schemaVersion).toBe("v1");
    expect(m.currentArtifactId).toBeTruthy();
    expect(m.artifacts[m.currentArtifactId]).toBeDefined();
  }, 30000);

  it("清单中 currentArtifactId 所列 12 个 Python 文件全部存在且 SHA-256 逐一吻合", () => {
    const m = loadEngineManifest();
    const art = m.artifacts[m.currentArtifactId]!;
    const files = Object.keys(art.pythonFiles).sort();
    expect(files.length).toBe(12);

    for (const rel of files) {
      const full = path.join(ROOT, rel);
      expect(existsSync(full), `缺少 Python 文件：${rel}`).toBe(true);
      const buf = readFileSync(full);
      const hash = "sha256:" + createHash("sha256").update(buf).digest("hex");
      expect(hash, `文件 ${rel} SHA-256 摘要与清单不符`).toBe(art.pythonFiles[rel]);
    }
  }, 30000);

  it("pythonTreeDigest 严格等于 12 个 Python 文件的排序树摘要", () => {
    const m = loadEngineManifest();
    const art = m.artifacts[m.currentArtifactId]!;
    const computed = computePythonTreeDigest(ROOT);
    expect(computed).toBe(art.pythonTreeDigest);
  }, 30000);

  it("tsAdapter 标识为 ts-org-v1b2-s0 且摘要与当前 16 个 TS 模块完全吻合", () => {
    const m = loadEngineManifest();
    const art = m.artifacts[m.currentArtifactId]!;
    expect(art.tsAdapter.id).toBe(CURRENT_TS_ADAPTER_ID);

    const check = verifyTsAdapter(art.tsAdapter.id, art.tsAdapter.digest, ROOT);
    expect(check.ok, check.reason).toBe(true);
  }, 30000);

  it("api/engine GET 探针 (diag) 报告 manifestOk: true 且当前制品有效", () => {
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
    expect(diag.artifactsChecked[diag.currentArtifactId]?.valid).toBe(true);
  }, 30000);
});
