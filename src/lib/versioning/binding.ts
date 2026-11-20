import crypto from "node:crypto";

import type { EngineManifestArtifact, VersionBindingRecord } from "./schema";

/** 绑定世界与ABM状态的原始字节摘要。 */
export function computeBoundStateDigest(
  worldBytes: Buffer | Uint8Array,
  npzBytes?: Buffer | Uint8Array | null,
): string {
  const hash = crypto.createHash("sha256");
  hash.update(worldBytes);
  if (npzBytes) hash.update(npzBytes);
  return `sha256:${hash.digest("hex")}`;
}

/** 按现有版本绑定约定签署记录。 */
export function signVersionBinding(
  binding: Omit<VersionBindingRecord, "signature">,
): VersionBindingRecord {
  const signature = `sha256:${crypto.createHash("sha256").update(JSON.stringify(binding)).digest("hex")}`;
  return { ...binding, signature };
}

/** 使用初始化后的实际世界与NPZ状态建立system_init绑定。 */
export function createSystemInitBinding(input: {
  saveId: string;
  userId: string;
  saveVersion: number;
  worldBytes: Buffer | Uint8Array;
  npzBytes?: Buffer | Uint8Array | null;
  artifact: EngineManifestArtifact;
}): VersionBindingRecord {
  const world = JSON.parse(Buffer.from(input.worldBytes).toString("utf8")) as Record<string, unknown>;
  const artifact = input.artifact;
  return signVersionBinding({
    schemaVersion: "v1",
    saveId: input.saveId,
    userId: input.userId,
    originKind: "system_init",
    boundAtSaveVersion: input.saveVersion,
    boundAtTurn: typeof world.turn === "number" ? world.turn : 0,
    priorDeclaredRef: null,
    artifactId: artifact.artifactId,
    commitSha: artifact.commitSha,
    pythonTreeDigest: artifact.pythonTreeDigest,
    tsAdapterId: artifact.tsAdapter.id,
    tsAdapterDigest: artifact.tsAdapter.digest,
    configDigest: artifact.configDigest,
    boundStateDigest: computeBoundStateDigest(input.worldBytes, input.npzBytes),
    dataFormatVersions: artifact.dataFormatVersions,
    rngSpec: artifact.rngSpec,
  });
}
