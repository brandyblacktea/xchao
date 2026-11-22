import { timingSafeEqual } from "node:crypto";

import { signVersionBinding } from "@/lib/versioning/binding";
import {
  getEngineManifest,
  resolveArtifactExecution,
  verifyArtifactTreeDigest,
} from "@/lib/versioning/manifest";
import type {
  EngineManifest,
  EngineManifestArtifact,
  ProvenanceVerifier,
  VersionBindingRecord,
} from "@/lib/versioning/schema";

import {
  STATE_DELTA_V2_STATUS_CAPABILITY,
  StateDeltaV2Error,
  sha256Hex,
} from "./protocol";

/** 存档内的版本绑定文件路径（属于 system/，不发往引擎子进程）。 */
export const VERSION_BINDING_PATH = "system/version_binding.json" as const;

const SHA256_PREFIXED_RE = /^sha256:[a-f0-9]{64}$/;

export interface ReadOnlyStatusCapabilityConfig {
  /** 宿主侧显式声明的能力集；缺省为空，按封闭策略拒绝。 */
  hostCapabilities?: readonly string[];
  /** 制品侧按 artifactId 显式声明的能力集；缺省为空，不篡改 engine_manifest.json。 */
  artifactCapabilities?: Readonly<Record<string, readonly string[]>>;
}

export interface VerifyReadOnlyStatusBindingInput {
  saveId: string;
  userId: string;
  saveVersion: number;
  bindingBytes: Buffer | null | undefined;
  manifest?: EngineManifest;
  rootDir?: string;
  provenanceVerifier?: ProvenanceVerifier;
}

export interface VerifiedReadOnlyStatusBinding {
  binding: VersionBindingRecord;
  bindingSha256: string;
  artifact: EngineManifestArtifact;
  artifactDir: string;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function stableJson(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(stableJson).join(",")}]`;
  const record = value as Record<string, unknown>;
  return `{${Object.keys(record).sort().map((key) => `${JSON.stringify(key)}:${stableJson(record[key])}`).join(",")}}`;
}

function safeDigestEqual(a: string, b: string): boolean {
  const bufA = Buffer.from(a, "utf8");
  const bufB = Buffer.from(b, "utf8");
  if (bufA.length !== bufB.length) return false;
  return timingSafeEqual(bufA, bufB);
}

/**
 * 核验存档的 system/version_binding.json、签名/可信来源、manifest 制品记录及磁盘 Python 树摘要。
 *
 * 严格按实施卡口径：
 * - 缺绑定、JSON 损坏、字段/归属不匹配、签名无效或制品树摘要漂移，均在执行前以 409 INVALID_BINDING 拒绝；
 * - boundStateDigest 记录建档/升级时的历史状态摘要，只校验其格式与签名覆盖，不用它替代当前封存目录哈希。
 */
export function verifyReadOnlyStatusBinding(
  input: VerifyReadOnlyStatusBindingInput,
): VerifiedReadOnlyStatusBinding {
  if (!input.bindingBytes || input.bindingBytes.byteLength === 0) {
    throw new StateDeltaV2Error("INVALID_BINDING", "存档缺少版本绑定文件 system/version_binding.json");
  }

  let parsedUnknown: unknown;
  try {
    const text = new TextDecoder("utf-8", { fatal: true }).decode(input.bindingBytes);
    parsedUnknown = JSON.parse(text);
  } catch {
    throw new StateDeltaV2Error("INVALID_BINDING", "版本绑定文件不是有效的 UTF-8 JSON");
  }

  if (!isPlainRecord(parsedUnknown)) {
    throw new StateDeltaV2Error("INVALID_BINDING", "版本绑定内容必须是 JSON 对象");
  }

  const rec = parsedUnknown;
  if (rec.schemaVersion !== "v1") {
    throw new StateDeltaV2Error("INVALID_BINDING", "版本绑定 schemaVersion 无效");
  }
  if (rec.saveId !== input.saveId || rec.userId !== input.userId) {
    throw new StateDeltaV2Error("INVALID_BINDING", "版本绑定记录身份与当前存档归属不符");
  }
  if (rec.originKind !== "system_init" && rec.originKind !== "explicit_upgrade") {
    throw new StateDeltaV2Error("INVALID_BINDING", "版本绑定来源类型不受信任");
  }
  if (
    typeof rec.boundAtSaveVersion !== "number" ||
    !Number.isInteger(rec.boundAtSaveVersion) ||
    rec.boundAtSaveVersion < 0 ||
    rec.boundAtSaveVersion > input.saveVersion
  ) {
    throw new StateDeltaV2Error("INVALID_BINDING", "版本绑定记录的绑定版本号无效");
  }
  if (
    typeof rec.boundAtTurn !== "number" ||
    !Number.isInteger(rec.boundAtTurn) ||
    rec.boundAtTurn < 0
  ) {
    throw new StateDeltaV2Error("INVALID_BINDING", "版本绑定记录的绑定回合无效");
  }
  if (rec.priorDeclaredRef !== null && typeof rec.priorDeclaredRef !== "string") {
    throw new StateDeltaV2Error("INVALID_BINDING", "版本绑定 priorDeclaredRef 类型无效");
  }
  if (
    typeof rec.artifactId !== "string" ||
    rec.artifactId.trim().length === 0 ||
    typeof rec.commitSha !== "string" ||
    typeof rec.pythonTreeDigest !== "string" ||
    typeof rec.tsAdapterId !== "string" ||
    typeof rec.tsAdapterDigest !== "string" ||
    typeof rec.configDigest !== "string"
  ) {
    throw new StateDeltaV2Error("INVALID_BINDING", "版本绑定缺少必需的制品标识或摘要字段");
  }
  if (typeof rec.boundStateDigest !== "string" || !SHA256_PREFIXED_RE.test(rec.boundStateDigest)) {
    throw new StateDeltaV2Error("INVALID_BINDING", "版本绑定历史状态摘要格式无效");
  }
  if (typeof rec.signature !== "string" || !SHA256_PREFIXED_RE.test(rec.signature)) {
    throw new StateDeltaV2Error("INVALID_BINDING", "版本绑定缺少有效签名");
  }

  const binding = rec as unknown as VersionBindingRecord;
  const { signature, ...unsigned } = binding;
  const expectedSignature = signVersionBinding(unsigned).signature!;
  if (!safeDigestEqual(signature!, expectedSignature)) {
    throw new StateDeltaV2Error("INVALID_BINDING", "版本绑定签名校验失败");
  }

  // R1：无密钥 SHA-256 仅证完整性；新执行与换代必须经受信来源验证器同步返回严格布尔 true。
  if (typeof input.provenanceVerifier !== "function") {
    throw new StateDeltaV2Error("INVALID_BINDING", "缺少可信来源验证器，拒绝接受未验证版本绑定");
  }
  let provenanceResult: unknown;
  try {
    provenanceResult = input.provenanceVerifier(binding, {
      saveId: input.saveId,
      userId: input.userId,
    });
  } catch {
    throw new StateDeltaV2Error("INVALID_BINDING", "版本绑定可信来源验证器执行异常");
  }
  if (provenanceResult !== true) {
    throw new StateDeltaV2Error("INVALID_BINDING", "版本绑定未通过可信来源核验（必须同步返回布尔 true）");
  }

  const manifest = input.manifest ?? getEngineManifest();
  let resolved: { artifact: EngineManifestArtifact; artifactDir: string };
  try {
    resolved = resolveArtifactExecution(binding.artifactId, input.rootDir, manifest);
  } catch (err) {
    throw new StateDeltaV2Error(
      "INVALID_BINDING",
      `版本绑定指向的规则制品不可解析：${err instanceof Error ? err.message : String(err)}`,
    );
  }

  const { artifact, artifactDir } = resolved;
  if (artifact.status === "retired") {
    throw new StateDeltaV2Error("INVALID_BINDING", `规则制品已退役，拒绝执行：${artifact.artifactId}`);
  }
  if (
    binding.commitSha !== artifact.commitSha ||
    binding.pythonTreeDigest !== artifact.pythonTreeDigest ||
    binding.tsAdapterId !== artifact.tsAdapter.id ||
    binding.tsAdapterDigest !== artifact.tsAdapter.digest ||
    binding.configDigest !== artifact.configDigest
  ) {
    throw new StateDeltaV2Error("INVALID_BINDING", "版本绑定摘要与 engine_manifest.json 登记不一致");
  }
  if (
    binding.dataFormatVersions !== undefined &&
    stableJson(binding.dataFormatVersions) !== stableJson(artifact.dataFormatVersions)
  ) {
    throw new StateDeltaV2Error("INVALID_BINDING", "版本绑定数据格式版本与清单登记不一致");
  }
  if (
    binding.rngSpec !== undefined &&
    artifact.rngSpec !== undefined &&
    stableJson(binding.rngSpec) !== stableJson(artifact.rngSpec)
  ) {
    throw new StateDeltaV2Error("INVALID_BINDING", "版本绑定随机流规范与清单登记不一致");
  }

  const treeCheck = verifyArtifactTreeDigest(
    artifactDir,
    artifact.pythonTreeDigest,
    Object.keys(artifact.pythonFiles),
  );
  if (!treeCheck.ok) {
    throw new StateDeltaV2Error(
      "INVALID_BINDING",
      treeCheck.reason ?? "规则制品磁盘 Python 树摘要校验失败",
    );
  }

  return {
    binding,
    bindingSha256: sha256Hex(input.bindingBytes),
    artifact,
    artifactDir,
  };
}

/**
 * 核验宿主侧与制品侧是否同时显式具备 state_delta_v2.status_read 能力。
 * 任一侧缺失即以 409 CAPABILITY_UNSUPPORTED 拒绝，严禁静默回落到 V1。
 */
export function assertReadOnlyStatusCapabilities(input: {
  artifactId: string;
  hostCapabilities?: readonly string[];
  artifactCapabilities?: Readonly<Record<string, readonly string[]>>;
}): void {
  const hostCaps = input.hostCapabilities ?? [];
  if (!hostCaps.includes(STATE_DELTA_V2_STATUS_CAPABILITY)) {
    throw new StateDeltaV2Error(
      "CAPABILITY_UNSUPPORTED",
      `宿主未显式声明 ${STATE_DELTA_V2_STATUS_CAPABILITY} 能力，拒绝执行且不回落 V1`,
    );
  }
  const artifactCaps = input.artifactCapabilities?.[input.artifactId] ?? [];
  if (!artifactCaps.includes(STATE_DELTA_V2_STATUS_CAPABILITY)) {
    throw new StateDeltaV2Error(
      "CAPABILITY_UNSUPPORTED",
      `制品 ${input.artifactId} 未显式声明 ${STATE_DELTA_V2_STATUS_CAPABILITY} 能力，拒绝执行且不回落 V1`,
    );
  }
}
