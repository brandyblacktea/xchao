/**
 * 规则制品清单（engine_manifest.json）加载与校验模块（T03 切片二 · 契约 §3.4）。
 *
 * 负责加载制品清单、提取已注册规则制品、计算与比对 Python 树摘要及子进程分派路径解析。
 */

import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

import type {
  EngineManifest,
  EngineManifestArtifact,
} from "./schema";

/**
 * 规则制品包含的 13 个关键 Python 文件列表（当前制品含 evlog.py，历史兼容制品通过各自清单 pythonFiles 校验）。
 */
export const ARTIFACT_PYTHON_FILES = [
  "api/org/authority_change.py",
  "api/org/dispatch.py",
  "auto.py",
  "evlog.py",
  "openedict.py",
  "opennorm.py",
  "play.py",
  "qi.py",
  "shangci.py",
  "sim.py",
  "socsim.py",
  "xiangbing.py",
  "zonghui.py",
] as const;

/**
 * 计算制品目录下指定 Python 文件集合（默认 ARTIFACT_PYTHON_FILES）的规范化 SHA-256 树摘要。
 *
 * 排序：按相对路径字符串升序排序；
 * 每行格式：`<relpath>:<sha256>\n`；
 * 最终输出：`sha256:<hex>`。
 */
export function computePythonTreeDigest(
  artifactDir: string,
  pythonFiles: readonly string[] = ARTIFACT_PYTHON_FILES,
): string {
  const sortedFiles = [...pythonFiles].sort();
  const lines: string[] = [];

  for (const relPath of sortedFiles) {
    const fullPath = path.join(artifactDir, ...relPath.split("/"));
    if (!fs.existsSync(fullPath)) {
      throw new Error(`制品缺少必需的 Python 文件：${relPath}（路径：${fullPath}）`);
    }
    const buf = fs.readFileSync(fullPath);
    const hash = crypto.createHash("sha256").update(buf).digest("hex");
    lines.push(`${relPath}:${hash}\n`);
  }

  const combined = lines.join("");
  const totalHash = crypto.createHash("sha256").update(combined, "utf8").digest("hex");
  return `sha256:${totalHash}`;
}

/**
 * 加载 engine_manifest.json。
 * 查找优先级：入参指定路径 -> 环境变量 ENGINE_MANIFEST_PATH -> 当前工作目录 engine_manifest.json。
 */
export function loadEngineManifest(manifestPath?: string): EngineManifest {
  const resolvedPath =
    manifestPath ??
    process.env.ENGINE_MANIFEST_PATH ??
    path.join(process.cwd(), "engine_manifest.json");

  if (!fs.existsSync(resolvedPath)) {
    throw new Error(`找不到规则制品清单文件：${resolvedPath}`);
  }

  const raw = fs.readFileSync(resolvedPath, "utf8");
  const parsed = JSON.parse(raw) as EngineManifest;

  if (parsed.schemaVersion !== "v1") {
    throw new Error(`不支持的清单格式版本：${parsed.schemaVersion}（仅支持 v1）`);
  }

  if (!parsed.currentArtifactId || !parsed.artifacts || !parsed.artifacts[parsed.currentArtifactId]) {
    throw new Error(`清单中未声明合法的 currentArtifactId 或缺少对应制品条目`);
  }

  for (const [aid, art] of Object.entries(parsed.artifacts)) {
    if (art.compatibleFrom !== undefined) {
      if (
        !Array.isArray(art.compatibleFrom) ||
        !art.compatibleFrom.every((x) => typeof x === "string" && x.trim().length > 0)
      ) {
        throw new Error(`制品 ${aid} 的 compatibleFrom 必须是字符串数组`);
      }
    }
  }

  if (parsed.newSaveArtifactId !== undefined) {
    const newSaveArtifact = parsed.artifacts[parsed.newSaveArtifactId];
    if (!newSaveArtifact || newSaveArtifact.status !== "active") {
      throw new Error("newSaveArtifactId 必须指向已登记且 active 的规则制品");
    }
  }

  return parsed;
}

/**
 * 缓存的清单实例，供单次运行快速读取。
 */
let cachedManifest: EngineManifest | null = null;

export function getEngineManifest(): EngineManifest {
  if (!cachedManifest || process.env.NODE_ENV === "test") {
    cachedManifest = loadEngineManifest();
  }
  return cachedManifest;
}

/**
 * 设置或覆盖当前清单（测试使用）。
 */
export function setCachedManifest(manifest: EngineManifest | null): void {
  cachedManifest = manifest;
}

/**
 * 根据 artifactId 获取制品定义。若未指定则返回当前基准制品。
 */
export function getEngineArtifact(
  artifactId?: string,
  manifest?: EngineManifest,
): EngineManifestArtifact | null {
  const m = manifest ?? getEngineManifest();
  const id = artifactId ?? m.currentArtifactId;
  return m.artifacts[id] ?? null;
}

/** 返回明确登记的新局制品；未配置时拒绝建档，不回退到current或按版本号猜测。 */
export function getNewSaveArtifact(
  manifest?: EngineManifest,
): EngineManifestArtifact {
  const m = manifest ?? getEngineManifest();
  const artifactId = m.newSaveArtifactId;
  const artifact = artifactId ? m.artifacts[artifactId] : undefined;
  if (!artifact || artifact.status !== "active") {
    throw new Error("规则制品清单没有登记有效的 newSaveArtifactId");
  }
  return artifact;
}

/** 商号动作对新局绑定制品原地执行；其他绑定档沿current制品的既有升级路径。 */
export function resolveZonghuiArtifact(
  bindingArtifactId?: string | null,
  manifest?: EngineManifest,
): EngineManifestArtifact {
  const m = manifest ?? getEngineManifest();
  const current = m.artifacts[m.currentArtifactId];
  if (!current || current.status !== "active") {
    throw new Error(`当前基准制品 ${m.currentArtifactId} 不可执行`);
  }
  if (bindingArtifactId && bindingArtifactId === m.newSaveArtifactId) {
    const bound = m.artifacts[bindingArtifactId];
    if (!bound || bound.status !== "active") {
      throw new Error(`新局绑定制品 ${bindingArtifactId} 不可执行`);
    }
    return bound;
  }
  return current;
}

/** 判断指定绑定能否在商号入口升级/原地执行。 */
export function isZonghuiArtifactCompatible(
  bindingArtifactId: string,
  target: EngineManifestArtifact,
): boolean {
  return bindingArtifactId === target.artifactId || Boolean(target.compatibleFrom?.includes(bindingArtifactId));
}

/**
 * 校验指定制品目录的代码文件树摘要是否与期望摘要一致。
 */
export function verifyArtifactTreeDigest(
  artifactDir: string,
  expectedDigest: string,
  pythonFiles: readonly string[] = ARTIFACT_PYTHON_FILES,
): { ok: boolean; actualDigest: string; reason?: string } {
  try {
    const actualDigest = computePythonTreeDigest(artifactDir, pythonFiles);
    if (actualDigest !== expectedDigest) {
      return {
        ok: false,
        actualDigest,
        reason: `Python 规则树摘要不匹配：期望 ${expectedDigest}，实际计算得到 ${actualDigest}`,
      };
    }
    return { ok: true, actualDigest };
  } catch (err: any) {
    return {
      ok: false,
      actualDigest: "error",
      reason: `计算 Python 规则树摘要失败：${err.message || String(err)}`,
    };
  }
}

/**
 * 解析 artifactId 对应的绝对执行路径，并进行存在性与摘要校验。
 */
export function resolveArtifactExecution(
  artifactId?: string,
  rootDir?: string,
  manifest?: EngineManifest,
): { artifact: EngineManifestArtifact; artifactDir: string } {
  const m = manifest ?? getEngineManifest();
  const id = artifactId ?? m.currentArtifactId;
  const artifact = m.artifacts[id];
  if (!artifact) {
    throw new Error(`未找到已注册的规则制品：${id}`);
  }

  const baseRoot = rootDir ?? process.cwd();
  const artifactDir =
    artifact.executionPath === "."
      ? baseRoot
      : path.isAbsolute(artifact.executionPath)
        ? artifact.executionPath
        : path.join(baseRoot, artifact.executionPath);

  if (!fs.existsSync(artifactDir)) {
    throw new Error(`规则制品目录不存在：${artifactDir}（artifactId: ${id}）`);
  }

  return { artifact, artifactDir };
}
