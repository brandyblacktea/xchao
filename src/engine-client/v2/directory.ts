import { Buffer } from "node:buffer";

import type { DirEntry, DirMap } from "../dir";
import { selectEnginePathsForTransport } from "../transport-delta";
import { STATE_DELTA_V2_LIMITS, StateDeltaV2Error, sha256Hex } from "./protocol";

export interface StateDeltaV2DirectoryEntry {
  path: string;
  byteLength: number;
  sha256: string;
}

export interface StateDeltaV2DirectorySeal {
  selectedPaths: string[];
  selectedFiles: StateDeltaV2DirectoryEntry[];
  selectedBytes: number;
  selectedSha256: string;
  fullDirectoryFiles: StateDeltaV2DirectoryEntry[];
  fullDirectorySha256: string;
  latestBackup: { jsonPath: string; npzPath?: string } | null;
}

/** 规范清单编码：路径 UTF-8 排序，长度 u32be/u64be，SHA 原始 32 字节。 */
export function encodeStateDeltaV2Manifest(entries: readonly StateDeltaV2DirectoryEntry[]): Buffer {
  const sorted = [...entries].sort((a, b) => Buffer.compare(Buffer.from(a.path), Buffer.from(b.path)));
  const parts: Buffer[] = [];
  for (const entry of sorted) {
    const pathBytes = Buffer.from(entry.path, "utf8");
    if (pathBytes.length > 0xffff_ffff || !/^[a-f0-9]{64}$/.test(entry.sha256)) {
      throw new StateDeltaV2Error("INVALID_REQUEST", "目录路径或摘要格式无效");
    }
    const lengths = Buffer.alloc(12);
    lengths.writeUInt32BE(pathBytes.length, 0);
    lengths.writeBigUInt64BE(BigInt(entry.byteLength), 4);
    parts.push(lengths, pathBytes, Buffer.from(entry.sha256, "hex"));
  }
  return Buffer.concat(parts);
}

/** 封存选中引擎输入摘要与完整原目录摘要；未选文件仍只留在原目录。 */
export function sealStateDeltaV2Directory(directory: DirMap): StateDeltaV2DirectorySeal {
  const paths = Object.keys(directory);
  const selection = selectEnginePathsForTransport(paths);
  const selectedPaths = [...selection.pathsToSend].sort((a, b) => Buffer.compare(Buffer.from(a), Buffer.from(b)));
  const makeEntry = (path: string): StateDeltaV2DirectoryEntry => {
    const content = directory[path];
    if (!content) throw new StateDeltaV2Error("INVALID_REQUEST", "封存目录缺少 selector 指定文件");
    return { path, byteLength: content.length, sha256: sha256Hex(content) };
  };
  const selectedFiles = selectedPaths.map(makeEntry);
  const fullDirectoryFiles = paths
    .sort((a, b) => Buffer.compare(Buffer.from(a), Buffer.from(b)))
    .map(makeEntry);
  if (fullDirectoryFiles.length > STATE_DELTA_V2_LIMITS.filesPerDirectionInclusive) {
    throw new StateDeltaV2Error("LIMIT_EXCEEDED", "目录文件数超限");
  }
  const selectedBytes = selectedFiles.reduce((sum, entry) => sum + entry.byteLength, 0);
  if (selectedBytes > STATE_DELTA_V2_LIMITS.logicalBytesPerDirectionInclusive) {
    throw new StateDeltaV2Error("LIMIT_EXCEEDED", "输入目录逻辑正文超限");
  }
  const selectedManifest = encodeStateDeltaV2Manifest(selectedFiles);
  const fullManifest = encodeStateDeltaV2Manifest(fullDirectoryFiles);
  return {
    selectedPaths,
    selectedFiles,
    selectedBytes,
    selectedSha256: sha256Hex(selectedManifest),
    fullDirectoryFiles,
    fullDirectorySha256: sha256Hex(fullManifest),
    latestBackup: selection.latestBackup,
  };
}

/** 以存档路径摘要和正文双重核对封存目录，不能由缺失文件推导删除。 */
export function assertStateDeltaV2DirectoryUnchanged(
  seal: StateDeltaV2DirectorySeal,
  returnedFiles: DirMap,
): void {
  const expected = new Map(seal.fullDirectoryFiles.map((entry) => [entry.path, entry]));
  const returnedPaths = Object.keys(returnedFiles);
  if (returnedPaths.length !== expected.size) {
    throw new StateDeltaV2Error("INVALID_REQUEST", "回传目录文件数变化，拒绝解释为目录差分");
  }
  for (const path of returnedPaths) {
    const before = expected.get(path);
    const content = returnedFiles[path]!;
    if (!before || before.byteLength !== content.length || before.sha256 !== sha256Hex(content)) {
      throw new StateDeltaV2Error("SHA_MISMATCH", `回传目录内容与封存摘要不符：${path}`);
    }
  }
}

/** 从 DB 目录索引重建清单输入，不把文件缺失解释成删除。 */
export function summarizeStateDeltaV2Entries(entries: readonly DirEntry[]): StateDeltaV2DirectoryEntry[] {
  return entries.map((entry) => ({ path: entry.path, byteLength: entry.size, sha256: entry.sha256 }));
}
