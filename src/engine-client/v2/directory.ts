import { Buffer } from "node:buffer";

import type { DirEntry, DirMap } from "../dir";
import { selectEnginePathsForTransport } from "../transport-delta";
import {
  decodeStateDeltaV2SealedPayload,
  encodeStateDeltaV2Manifest,
  encodeStateDeltaV2SealedPayload,
  type StateDeltaV2DirectoryEntry,
} from "./codec";
import { STATE_DELTA_V2_LIMITS, StateDeltaV2Error, sha256Hex } from "./protocol";

export {
  decodeStateDeltaV2SealedPayload,
  encodeStateDeltaV2Manifest,
  encodeStateDeltaV2SealedPayload,
  type StateDeltaV2DirectoryEntry,
};

export interface StateDeltaV2DirectorySeal {
  selectedPaths: string[];
  selectedFiles: StateDeltaV2DirectoryEntry[];
  selectedBytes: number;
  selectedSha256: string;
  fullDirectoryFiles: StateDeltaV2DirectoryEntry[];
  fullDirectorySha256: string;
  latestBackup: { jsonPath: string; npzPath?: string } | null;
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

/** 以选集路径摘要和正文双重核对宿主回传；未发送文件不属于宿主返回集。 */
export function assertStateDeltaV2DirectoryUnchanged(
  seal: StateDeltaV2DirectorySeal,
  returnedFiles: DirMap,
): void {
  const expected = new Map(seal.selectedFiles.map((entry) => [entry.path, entry]));
  const returnedPaths = Object.keys(returnedFiles);
  if (returnedPaths.length !== expected.size) {
    throw new StateDeltaV2Error("INVALID_REQUEST", "回传文件集与本次传输选集不符");
  }
  for (const path of returnedPaths) {
    const before = expected.get(path);
    const content = returnedFiles[path]!;
    if (!before || before.byteLength !== content.length || before.sha256 !== sha256Hex(content)) {
      throw new StateDeltaV2Error("SHA_MISMATCH", `回传选中文件与封存字节不符：${path}`);
    }
  }
}

/** 从 DB 目录索引重建清单输入，不把文件缺失解释成删除。 */
export function summarizeStateDeltaV2Entries(entries: readonly DirEntry[]): StateDeltaV2DirectoryEntry[] {
  return entries.map((entry) => ({ path: entry.path, byteLength: entry.size, sha256: entry.sha256 }));
}
