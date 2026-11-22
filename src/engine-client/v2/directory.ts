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

const SEALED_PAYLOAD_MAGIC = Buffer.from("XCHAO_V2", "ascii");

function assertSafeRelativePath(relPath: string): void {
  if (
    !relPath ||
    relPath.startsWith("/") ||
    relPath.includes("\\") ||
    relPath.includes("\u0000") ||
    Buffer.byteLength(relPath, "utf8") > 4_096 ||
    relPath.split("/").some((part) => part === "" || part === "." || part === "..")
  ) {
    throw new StateDeltaV2Error("INVALID_REQUEST", `目录路径不合法：${relPath}`);
  }
}

/** 将选中目录文件按规范路径顺序打包成 XCHAO_V2 封存二进制载荷。 */
export function encodeStateDeltaV2SealedPayload(files: Record<string, Buffer>): Buffer {
  const paths = Object.keys(files).sort((a, b) => Buffer.compare(Buffer.from(a), Buffer.from(b)));
  if (paths.length > STATE_DELTA_V2_LIMITS.filesPerDirectionInclusive) {
    throw new StateDeltaV2Error("LIMIT_EXCEEDED", "封存目录文件数超过 4096");
  }
  const count = Buffer.alloc(4);
  count.writeUInt32BE(paths.length, 0);
  const parts: Buffer[] = [SEALED_PAYLOAD_MAGIC, count];
  for (const relPath of paths) {
    assertSafeRelativePath(relPath);
    const content = files[relPath];
    if (!content) throw new StateDeltaV2Error("INVALID_REQUEST", `封存目录缺少文件内容：${relPath}`);
    const pathBytes = Buffer.from(relPath, "utf8");
    const pathLength = Buffer.alloc(4);
    pathLength.writeUInt32BE(pathBytes.length, 0);
    const dataLength = Buffer.alloc(8);
    dataLength.writeBigUInt64BE(BigInt(content.length), 0);
    parts.push(pathLength, pathBytes, dataLength, content);
  }
  const encoded = Buffer.concat(parts);
  if (encoded.length > STATE_DELTA_V2_LIMITS.logicalBytesPerDirectionInclusive) {
    throw new StateDeltaV2Error("LIMIT_EXCEEDED", "封存目录打包后超过单方向 64 MiB 上限");
  }
  return encoded;
}

/** 严格解包 XCHAO_V2 封存二进制载荷；校验魔数、文件数、路径合法性、边界和无尾部残留。 */
export function decodeStateDeltaV2SealedPayload(encoded: Buffer): DirMap {
  if (encoded.length > STATE_DELTA_V2_LIMITS.logicalBytesPerDirectionInclusive) {
    throw new StateDeltaV2Error("LIMIT_EXCEEDED", "解包载荷超过单方向 64 MiB 上限");
  }
  if (encoded.length < 12 || !encoded.subarray(0, 8).equals(SEALED_PAYLOAD_MAGIC)) {
    throw new StateDeltaV2Error("INVALID_REQUEST", "封存载荷魔数或头部无效");
  }
  const count = encoded.readUInt32BE(8);
  if (count > STATE_DELTA_V2_LIMITS.filesPerDirectionInclusive) {
    throw new StateDeltaV2Error("LIMIT_EXCEEDED", "封存载荷文件数超过 4096");
  }
  let offset = 12;
  let totalBytes = 0;
  const out: DirMap = {};
  const utf8Decoder = new TextDecoder("utf-8", { fatal: true });
  for (let i = 0; i < count; i += 1) {
    if (offset + 4 > encoded.length) {
      throw new StateDeltaV2Error("INVALID_REQUEST", "封存载荷在路径长度处截断");
    }
    const pathLen = encoded.readUInt32BE(offset);
    offset += 4;
    if (pathLen === 0 || pathLen > 4_096 || offset + pathLen > encoded.length) {
      throw new StateDeltaV2Error("INVALID_REQUEST", "封存载荷路径长度无效或越界");
    }
    let relPath: string;
    try {
      relPath = utf8Decoder.decode(encoded.subarray(offset, offset + pathLen));
    } catch {
      throw new StateDeltaV2Error("INVALID_REQUEST", "封存载荷路径不是有效 UTF-8");
    }
    offset += pathLen;
    assertSafeRelativePath(relPath);
    if (Object.prototype.hasOwnProperty.call(out, relPath)) {
      throw new StateDeltaV2Error("INVALID_REQUEST", `封存载荷存在重复路径：${relPath}`);
    }
    if (offset + 8 > encoded.length) {
      throw new StateDeltaV2Error("INVALID_REQUEST", "封存载荷在正文长度处截断");
    }
    const dataLenBig = encoded.readBigUInt64BE(offset);
    offset += 8;
    if (dataLenBig > BigInt(STATE_DELTA_V2_LIMITS.logicalBytesPerDirectionInclusive)) {
      throw new StateDeltaV2Error("LIMIT_EXCEEDED", "封存载荷单文件长度超过上限");
    }
    const dataLen = Number(dataLenBig);
    if (offset + dataLen > encoded.length) {
      throw new StateDeltaV2Error("INVALID_REQUEST", "封存载荷文件正文越界");
    }
    totalBytes += dataLen;
    if (totalBytes > STATE_DELTA_V2_LIMITS.logicalBytesPerDirectionInclusive) {
      throw new StateDeltaV2Error("LIMIT_EXCEEDED", "封存载荷累计文件字节超过上限");
    }
    out[relPath] = Buffer.from(encoded.subarray(offset, offset + dataLen));
    offset += dataLen;
  }
  if (offset !== encoded.length) {
    throw new StateDeltaV2Error("INVALID_REQUEST", "封存载荷存在未消费的尾部字节");
  }
  return out;
}
