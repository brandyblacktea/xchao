import { Buffer } from "node:buffer";

import { STATE_DELTA_V2_LIMITS, StateDeltaV2Error, sha256Hex } from "./protocol";

export interface StateDeltaV2DirectoryEntry {
  path: string;
  byteLength: number;
  sha256: string;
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
export function decodeStateDeltaV2SealedPayload(encoded: Buffer): Record<string, Buffer> {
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
  const out: Record<string, Buffer> = {};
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
