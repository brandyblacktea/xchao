/**
 * T03 版本只读门禁（切片 2b · 契约 §3.5、§5.3）。
 *
 * 判定依据是 save_file 里的 `system/version_binding.json`。
 * 现存存档都没有这个文件，没有就视为当前格式、放行。
 * 当存档的数据格式版本高于当前二进制支持上限，或其绑定制品在 engine_manifest.json 中无法解析时，
 * 拒绝一切写操作，返回 HTTP 422、code 422、错误名 READ_ONLY_VERSION_GATE；浏览和导出照常。
 */

import { getEngineManifest } from "./manifest";
import type { EngineManifest, VersionBindingRecord } from "./schema";

export class ReadOnlyVersionGateError extends Error {
  readonly code = 422;
  readonly errorName = "READ_ONLY_VERSION_GATE" as const;
  readonly status = 422;
  readonly reason: string;
  readonly details?: Record<string, unknown>;

  constructor(reason: string, details?: Record<string, unknown>) {
    super(`READ_ONLY_VERSION_GATE: ${reason}`);
    this.name = "READ_ONLY_VERSION_GATE";
    this.reason = reason;
    this.details = details;
  }
}

export interface DataFormatVersions {
  worldSchema: number;
  orgExtSchema: number;
  abmSchema: number;
}

/**
 * 当前二进制支持的数据格式版本上限。
 * 从当前清单中所有非停用（active / readonly）制品中计算最大支持格式。
 * 基准上限为 { worldSchema: 1, orgExtSchema: 1, abmSchema: 2 }。
 */
export function getCurrentDataFormatCeiling(manifest?: EngineManifest): DataFormatVersions {
  const m = manifest ?? getEngineManifest();
  let maxWorld = 1;
  let maxOrg = 1;
  let maxAbm = 2;
  for (const art of Object.values(m.artifacts)) {
    if (art.status !== "retired" && art.dataFormatVersions) {
      if (art.dataFormatVersions.worldSchema > maxWorld) maxWorld = art.dataFormatVersions.worldSchema;
      if (art.dataFormatVersions.orgExtSchema > maxOrg) maxOrg = art.dataFormatVersions.orgExtSchema;
      if (art.dataFormatVersions.abmSchema > maxAbm) maxAbm = art.dataFormatVersions.abmSchema;
    }
  }
  return { worldSchema: maxWorld, orgExtSchema: maxOrg, abmSchema: maxAbm };
}

/**
 * 从存档目录字典中读取并解析 system/version_binding.json。
 * 若文件不存在则返回 null（无绑定记录）。
 */
export function readVersionBindingFromDir(
  dir: Record<string, Buffer | Uint8Array | string>,
): VersionBindingRecord | null {
  const raw = dir["system/version_binding.json"];
  if (!raw) return null;
  const str =
    typeof raw === "string"
      ? raw
      : Buffer.isBuffer(raw)
        ? raw.toString("utf8")
        : new TextDecoder().decode(raw);
  const trimmed = str.trim();
  if (!trimmed) return null;
  return JSON.parse(trimmed) as VersionBindingRecord;
}

export type VersionGateCheckResult =
  | { ok: true; binding: VersionBindingRecord | null }
  | { ok: false; error: ReadOnlyVersionGateError };

/**
 * 校验存档是否触发版本只读门禁。
 *
 * 规则：
 * 1. 若无 system/version_binding.json：视为当前格式、放行；
 * 2. 若存在 system/version_binding.json：
 *    a. 若 JSON 损坏：拒绝 (422 READ_ONLY_VERSION_GATE)；
 *    b. 若 artifactId 无法在 engine_manifest.json 中解析或已停用：拒绝 (422 READ_ONLY_VERSION_GATE)；
 *    c. 若 dataFormatVersions 高于当前二进制支持上限：拒绝 (422 READ_ONLY_VERSION_GATE)。
 */
export function checkReadOnlyVersionGate(
  dir: Record<string, Buffer | Uint8Array | string>,
  manifest?: EngineManifest,
): VersionGateCheckResult {
  let binding: VersionBindingRecord | null = null;
  try {
    binding = readVersionBindingFromDir(dir);
  } catch (err: any) {
    return {
      ok: false,
      error: new ReadOnlyVersionGateError(
        `版本绑定文件 system/version_binding.json 解析失败：${err.message || String(err)}`,
      ),
    };
  }

  // 现存存档没有 version_binding.json，视为当前格式、放行
  if (!binding) {
    return { ok: true, binding: null };
  }

  const m = manifest ?? getEngineManifest();
  const artifactId = binding.artifactId;

  // 1. 绑定制品在 engine_manifest.json 中无法解析
  if (!artifactId || !m.artifacts[artifactId]) {
    return {
      ok: false,
      error: new ReadOnlyVersionGateError(
        `绑定制品「${artifactId ?? "未指定"}」在 engine_manifest.json 中无法解析`,
        { artifactId },
      ),
    };
  }

  const artifact = m.artifacts[artifactId]!;
  if (artifact.status === "retired") {
    return {
      ok: false,
      error: new ReadOnlyVersionGateError(
        `绑定制品「${artifactId}」已被停用 (status: retired)`,
        { artifactId, status: artifact.status },
      ),
    };
  }

  // 2. 存档的数据格式版本高于当前二进制支持上限
  const ceiling = getCurrentDataFormatCeiling(m);
  const formatsToCheck = binding.dataFormatVersions ?? artifact.dataFormatVersions;
  if (formatsToCheck) {
    const { worldSchema, orgExtSchema, abmSchema } = formatsToCheck;
    if (typeof worldSchema === "number" && worldSchema > ceiling.worldSchema) {
      return {
        ok: false,
        error: new ReadOnlyVersionGateError(
          `世界结构版本 worldSchema (${worldSchema}) 高于当前支持上限 (${ceiling.worldSchema})`,
          { worldSchema, ceiling: ceiling.worldSchema },
        ),
      };
    }
    if (typeof orgExtSchema === "number" && orgExtSchema > ceiling.orgExtSchema) {
      return {
        ok: false,
        error: new ReadOnlyVersionGateError(
          `组织扩展版本 orgExtSchema (${orgExtSchema}) 高于当前支持上限 (${ceiling.orgExtSchema})`,
          { orgExtSchema, ceiling: ceiling.orgExtSchema },
        ),
      };
    }
    if (typeof abmSchema === "number" && abmSchema > ceiling.abmSchema) {
      return {
        ok: false,
        error: new ReadOnlyVersionGateError(
          `社会模拟版本 abmSchema (${abmSchema}) 高于当前支持上限 (${ceiling.abmSchema})`,
          { abmSchema, ceiling: ceiling.abmSchema },
        ),
      };
    }
  }

  return { ok: true, binding };
}

/**
 * 断言存档未触发版本只读门禁。若触发则直接抛出 ReadOnlyVersionGateError。
 */
export function assertReadOnlyVersionGate(
  dir: Record<string, Buffer | Uint8Array | string>,
  manifest?: EngineManifest,
): VersionBindingRecord | null {
  const res = checkReadOnlyVersionGate(dir, manifest);
  if (!res.ok) {
    throw res.error;
  }
  return res.binding;
}

/**
 * 构造统一的 422 READ_ONLY_VERSION_GATE 响应。
 */
export function makeReadOnlyVersionGateResponse(err: ReadOnlyVersionGateError): Response {
  return Response.json(
    {
      ok: false,
      code: 422,
      error: err.message,
      data: {
        code: "READ_ONLY_VERSION_GATE",
        errorName: "READ_ONLY_VERSION_GATE",
        reason: err.reason,
        details: err.details,
      },
    },
    {
      status: 422,
      headers: { "cache-control": "no-store" },
    },
  );
}
