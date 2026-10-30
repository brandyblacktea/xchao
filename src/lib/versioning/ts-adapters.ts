/**
 * TypeScript 组织与文本适配器版本锁定（T03 切片二 · 契约 §3.3）。
 *
 * 将参与世界/组织计算与文本校验的 TS 模块封装为带唯一标识 `tsAdapterId` 的不可变适配器规范。
 * 在构建或运行时计算参与文件的规范化内容摘要 `tsAdapterDigest`。
 * 当存档绑定的 `artifactId` 要求特定的 `tsAdapterId` + `tsAdapterDigest` 时，
 * 若当前运行实例未包含该适配器或摘要不匹配，必须 Fail Closed（返回 422 TS_ADAPTER_MISMATCH），
 * 严禁静默使用新版 TS 算法改写旧存档。
 */

import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

/**
 * 参与组织与文本计算的 16 个核心 TypeScript 文件列表（相对仓库根目录）。
 */
export const TS_ADAPTER_PARTICIPATING_FILES = [
  "src/lib/org/schema.ts",
  "src/lib/org/seed.ts",
  "src/lib/org/load.ts",
  "src/lib/org/projection.ts",
  "src/lib/org/authority.ts",
  "src/lib/org/deliver.ts",
  "src/lib/org/redeliver.ts",
  "src/lib/org/write-guard.ts",
  "src/lib/org/changes/classify.ts",
  "src/lib/org/changes/validate.ts",
  "src/lib/org/changes/plan.ts",
  "src/lib/org/changes/handover.ts",
  "src/lib/org/changes/fen.ts",
  "src/lib/org/changes/apply.ts",
  "src/lib/org/changes/anchor.ts",
  "src/text/validate.ts",
] as const;

/**
 * 当前生产基线 TS 适配器标识。
 */
export const CURRENT_TS_ADAPTER_ID = "ts-org-v1b2-s0";

/**
 * 计算单个 TS 文件的规范化内容摘要（统一换行符为 \n，避免跨平台 CRLF 干扰）。
 */
export function computeTsFileDigest(filePath: string): string {
  const content = fs.readFileSync(filePath, "utf8").replace(/\r\n/g, "\n");
  return crypto.createHash("sha256").update(content, "utf8").digest("hex");
}

/**
 * 计算当前代码库中所有参与 TS 适配器文件的组合树摘要。
 *
 * 格式：按相对路径字典序排序，逐行写入 `<relpath>:<sha256>\n`，最后计算全文 SHA-256。
 */
export function computeTsAdapterDigest(rootDir?: string): string {
  const root = rootDir ?? process.cwd();
  const sortedFiles = [...TS_ADAPTER_PARTICIPATING_FILES].sort();
  const lines: string[] = [];

  for (const relPath of sortedFiles) {
    const fullPath = path.join(root, relPath);
    if (!fs.existsSync(fullPath)) {
      throw new Error(`TS 适配器必需文件缺失：${relPath}`);
    }
    const digest = computeTsFileDigest(fullPath);
    lines.push(`${relPath}:${digest}\n`);
  }

  const combined = lines.join("");
  const totalHash = crypto.createHash("sha256").update(combined, "utf8").digest("hex");
  return `sha256:${totalHash}`;
}

/**
 * TS 适配器定义接口。
 */
export interface TsAdapterDefinition {
  id: string;
  description: string;
  participatingFiles: readonly string[];
  digest: string;
}

/**
 * 校验当前 TS 运行环境是否与期望的适配器标识和摘要匹配。
 * 不匹配时必须 fail closed。
 */
export function verifyTsAdapter(
  expectedId: string,
  expectedDigest: string,
  rootDir?: string,
): { ok: boolean; reason?: string } {
  if (expectedId !== CURRENT_TS_ADAPTER_ID) {
    return {
      ok: false,
      reason: `未知的 TS 适配器标识：${expectedId}（当前支持：${CURRENT_TS_ADAPTER_ID}）`,
    };
  }

  const actualDigest = computeTsAdapterDigest(rootDir);
  if (actualDigest !== expectedDigest) {
    return {
      ok: false,
      reason: `TS 适配器内容摘要不匹配：期望 ${expectedDigest}，实际计算得到 ${actualDigest}`,
    };
  }

  return { ok: true };
}
