/**
 * T03 NPZ / NPY 纯只读解析器（切片一）。
 *
 * 遵循设计文档《spec/T03_世界与规则版本清单及迁移预演设计_2026-10-29.md》第 2.2 节：
 * - 纯只读 ZIP Central Directory 与 NPY Header 解析；
 * - 严格有界资源预算（防 zip-bomb 与内存超限，区分 resource_exceeded 与 corrupted）；
 * - 严禁执行 pickle / eval / 归档代码，禁止允许 object dtype (|O)；
 * - 严格受限语法消费 NPY Header，拒绝重复键、多余表达式与非法类型；
 * - 验证 CRC32、本地头/中央目录一致性与条目唯一性（防坏包与条目重名欺骗）；
 * - 提取 g_turn 与 g_version 标量值以供一致性校验。
 */

import zlib from "node:zlib";

import { NPZ_RESOURCE_LIMITS } from "./schema";

export interface NpyHeaderInfo {
  descr: string;
  fortranOrder: boolean;
  shape: number[];
  headerLen: number;
  headerOffset: number;
  elementCount: number;
  itemSize: number;
  dataBytes: number;
}

export interface NpzEntryInfo {
  name: string;
  compressedSize: number;
  uncompressedSize: number;
  compressionMethod: number;
  crc32: number;
  header?: NpyHeaderInfo;
  scalarValue?: number;
  error?: string;
}

export interface NpzInspectionResult {
  ok: boolean;
  resourceExceeded: boolean;
  corrupted: boolean;
  error?: string;
  entryCount: number;
  totalCompressedBytes: number;
  totalUncompressedBytes: number;
  entries: Map<string, NpzEntryInfo>;
  gTurn?: number;
  gVersion?: number;
}

/**
 * CRC32 快速查找表（IEEE 802.3 标准多项式）。
 */
const CRC32_TABLE = new Uint32Array(256);
for (let i = 0; i < 256; i++) {
  let c = i;
  for (let k = 0; k < 8; k++) {
    c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
  }
  CRC32_TABLE[i] = c >>> 0;
}

/**
 * 计算二进制数据的 CRC32（IEEE 802.3 标准多项式）。
 * 优先调用 Node 原生 zlib.crc32（毫秒级硬件加速），若不可用则采用查表法。
 */
export function computeCrc32(buf: Buffer | Uint8Array): number {
  if (typeof (zlib as { crc32?: (b: Buffer | Uint8Array) => number }).crc32 === "function") {
    return ((zlib as { crc32: (b: Buffer | Uint8Array) => number }).crc32(buf)) >>> 0;
  }
  let crc = ~0;
  for (let i = 0; i < buf.length; i++) {
    crc = (crc >>> 8) ^ CRC32_TABLE[(crc ^ buf[i]!) & 0xff]!;
  }
  return (~crc) >>> 0;
}

/**
 * 获取 NPY 数据类型单元素字节大小。
 */
export function getDtypeSize(descr: string): number | null {
  if (descr === "|i1" || descr === "|u1" || descr === "|b1" || descr === "b1") return 1;
  if (descr === "<i2" || descr === "<u2" || descr === ">i2" || descr === ">u2") return 2;
  if (
    descr === "<i4" ||
    descr === "<u4" ||
    descr === "<f4" ||
    descr === ">i4" ||
    descr === ">u4" ||
    descr === ">f4"
  ) {
    return 4;
  }
  if (
    descr === "<i8" ||
    descr === "<u8" ||
    descr === "<f8" ||
    descr === ">i8" ||
    descr === ">u8" ||
    descr === ">f8"
  ) {
    return 8;
  }
  return null;
}

/**
 * 安全解析 NPY shape 元组字符串（严禁 eval）。
 */
export function parseShape(shapeContent: string): number[] | null {
  const trimmed = shapeContent.trim();
  if (trimmed === "" || trimmed === "()") return [];
  const inner =
    trimmed.startsWith("(") && trimmed.endsWith(")")
      ? trimmed.slice(1, -1).trim()
      : trimmed;
  if (inner === "") return [];
  const parts = inner.split(",").map((p) => p.trim()).filter(Boolean);
  const dims: number[] = [];
  for (const part of parts) {
    const n = Number(part);
    if (!Number.isInteger(n) || n < 0 || !Number.isSafeInteger(n)) return null;
    dims.push(n);
  }
  return dims;
}

/**
 * 严格、受限的 NPY Header 字典解析器。
 *
 * 规则：
 * 1. 严禁 eval / Function / 外部解释器；
 * 2. 必须以 '{' 开始，以 '}' 结束，花括号后只允许空白字符或 '\\n'，严禁多余表达式；
 * 3. 严格禁止重复键（如重复 descr 字段欺骗）；
 * 4. 仅允许合法键：'descr', 'fortran_order', 'shape'；
 * 5. descr 必须为受限单字符串，绝对拒绝包含 'O' (Object/pickle) 或 'V' (结构体)；
 * 6. fortran_order 必须为 False；
 * 7. shape 必须为包含非负安全整数的元组。
 */
export function parseNpyHeaderString(
  rawHeader: string
): { descr: string; fortranOrder: boolean; shape: number[] } | null {
  let idx = 0;
  const len = rawHeader.length;

  function skipWhitespace() {
    while (idx < len && (rawHeader[idx] === " " || rawHeader[idx] === "\t" || rawHeader[idx] === "\r" || rawHeader[idx] === "\n")) {
      idx++;
    }
  }

  skipWhitespace();
  if (idx >= len || rawHeader[idx] !== "{") return null;
  idx++; // 跳过 '{'

  const seenKeys = new Set<string>();
  let descrVal: string | null = null;
  let fortranVal: boolean | null = null;
  let shapeVal: number[] | null = null;

  while (idx < len) {
    skipWhitespace();
    if (idx >= len) return null;
    if (rawHeader[idx] === "}") {
      idx++; // 字典正常闭合
      break;
    }

    // 解析 Key（必须是单引号或双引号字符串）
    const quote = rawHeader[idx];
    if (quote !== "'" && quote !== '"') return null;
    idx++;
    const keyStart = idx;
    while (idx < len && rawHeader[idx] !== quote) {
      if (rawHeader[idx] === "\n" || rawHeader[idx] === "\r") return null;
      idx++;
    }
    if (idx >= len) return null;
    const key = rawHeader.slice(keyStart, idx);
    idx++; // 跳过结束引号

    if (seenKeys.has(key)) {
      // 严禁重复键！拒绝覆盖式欺骗
      return null;
    }
    seenKeys.add(key);

    skipWhitespace();
    if (idx >= len || rawHeader[idx] !== ":") return null;
    idx++; // 跳过 ':'
    skipWhitespace();

    if (key === "descr") {
      const q = rawHeader[idx];
      if (q !== "'" && q !== '"') return null;
      idx++;
      const valStart = idx;
      while (idx < len && rawHeader[idx] !== q) {
        if (rawHeader[idx] === "\n" || rawHeader[idx] === "\r") return null;
        idx++;
      }
      if (idx >= len) return null;
      const d = rawHeader.slice(valStart, idx);
      idx++; // 跳过结束引号

      // 拒绝 object (|O) 或 void (V)
      if (d.includes("O") || d.includes("V")) return null;
      if (getDtypeSize(d) === null) return null;
      descrVal = d;
    } else if (key === "fortran_order") {
      if (rawHeader.startsWith("True", idx)) {
        fortranVal = true;
        idx += 4;
      } else if (rawHeader.startsWith("False", idx)) {
        fortranVal = false;
        idx += 5;
      } else {
        return null;
      }
    } else if (key === "shape") {
      if (rawHeader[idx] !== "(") return null;
      const shapeStart = idx;
      while (idx < len && rawHeader[idx] !== ")") {
        idx++;
      }
      if (idx >= len || rawHeader[idx] !== ")") return null;
      idx++; // 跳过 ')'
      const shapeStr = rawHeader.slice(shapeStart, idx);
      const parsed = parseShape(shapeStr);
      if (parsed === null) return null;
      shapeVal = parsed;
    } else {
      // 出现未允许的异常键
      return null;
    }

    skipWhitespace();
    if (idx < len && rawHeader[idx] === ",") {
      idx++; // 跳过逗号
    }
  }

  // 必须完全包含三个必需键
  if (descrVal === null || fortranVal === null || shapeVal === null) {
    return null;
  }

  // 字典结束后，剩余部分必须全部是空格或换行
  skipWhitespace();
  while (idx < len) {
    const ch = rawHeader[idx];
    if (ch !== " " && ch !== "\t" && ch !== "\r" && ch !== "\n" && ch !== "\0") {
      return null;
    }
    idx++;
  }

  return { descr: descrVal, fortranOrder: fortranVal, shape: shapeVal };
}

/**
 * 读取小端整型标量值。
 */
export function readScalarInt(data: Buffer, offset: number, descr: string): number | null {
  if (descr === "<i8" || descr === "<u8") {
    if (offset + 8 > data.length) return null;
    const val = data.readBigInt64LE(offset);
    if (val < BigInt(Number.MIN_SAFE_INTEGER) || val > BigInt(Number.MAX_SAFE_INTEGER)) return null;
    return Number(val);
  }
  if (descr === "<i4" || descr === "<u4") {
    if (offset + 4 > data.length) return null;
    return data.readInt32LE(offset);
  }
  if (descr === "<i2" || descr === "<u2") {
    if (offset + 2 > data.length) return null;
    return data.readInt16LE(offset);
  }
  if (descr === "|i1" || descr === "|u1") {
    if (offset + 1 > data.length) return null;
    return data.readInt8(offset);
  }
  return null;
}

/**
 * 寻找 ZIP End of Central Directory Record (EOCD)。
 */
function findEOCD(buf: Buffer): number {
  if (buf.length < 22) return -1;
  const minOffset = Math.max(0, buf.length - 65557);
  for (let i = buf.length - 22; i >= minOffset; i--) {
    if (buf.readUInt32LE(i) === 0x06054b50) {
      return i;
    }
  }
  return -1;
}

/**
 * 解析并有界检查 NPZ 文件二进制。
 */
export function inspectNpzBuffer(inputBuffer: Buffer | Uint8Array): NpzInspectionResult {
  const buf = Buffer.isBuffer(inputBuffer) ? inputBuffer : Buffer.from(inputBuffer);

  // 1. 压缩总字节上限检查 (16 MiB)
  if (buf.length > NPZ_RESOURCE_LIMITS.MAX_COMPRESSED_BYTES) {
    return {
      ok: false,
      resourceExceeded: true,
      corrupted: false,
      error: `压缩包大小超出上限 (${buf.length} > ${NPZ_RESOURCE_LIMITS.MAX_COMPRESSED_BYTES})`,
      entryCount: 0,
      totalCompressedBytes: buf.length,
      totalUncompressedBytes: 0,
      entries: new Map(),
    };
  }

  // 2. 定位 ZIP EOCD
  const eocd = findEOCD(buf);
  if (eocd < 0) {
    return {
      ok: false,
      resourceExceeded: false,
      corrupted: true,
      error: "无效的 ZIP 文件：未找到 EOCD 记录",
      entryCount: 0,
      totalCompressedBytes: buf.length,
      totalUncompressedBytes: 0,
      entries: new Map(),
    };
  }

  const totalEntries = buf.readUInt16LE(eocd + 10);
  const cdSize = buf.readUInt32LE(eocd + 12);
  const cdOffset = buf.readUInt32LE(eocd + 16);

  // 3. 条目总数预算检查 (64 条)
  if (totalEntries > NPZ_RESOURCE_LIMITS.MAX_ENTRY_COUNT) {
    return {
      ok: false,
      resourceExceeded: true,
      corrupted: false,
      error: `ZIP Central Directory 条目总数超出上限 (${totalEntries} > ${NPZ_RESOURCE_LIMITS.MAX_ENTRY_COUNT})`,
      entryCount: totalEntries,
      totalCompressedBytes: buf.length,
      totalUncompressedBytes: 0,
      entries: new Map(),
    };
  }

  if (cdOffset + cdSize > buf.length) {
    return {
      ok: false,
      resourceExceeded: false,
      corrupted: true,
      error: "ZIP Central Directory 超出文件边界",
      entryCount: totalEntries,
      totalCompressedBytes: buf.length,
      totalUncompressedBytes: 0,
      entries: new Map(),
    };
  }

  /**
   * 按 APPNOTE 4.5.3 解析 ZIP64 扩展字段 (0x0001)。
   * 当原始尺寸、压缩尺寸或本地头偏移为 0xFFFFFFFF 时，按固定顺序从 0x0001 扩展字段读取 64 位无符号整数。
   */
  function resolveZip64Fields(
    extraBuf: Buffer,
    uncompressedSize: number,
    compressedSize: number,
    localHeaderOffset?: number,
  ):
    | {
        ok: true;
        uncompressedSize: number;
        compressedSize: number;
        localHeaderOffset: number;
      }
    | {
        ok: false;
        error: string;
      } {
    const needUncomp = uncompressedSize === 0xffffffff;
    const needComp = compressedSize === 0xffffffff;
    const needOffset = localHeaderOffset !== undefined && localHeaderOffset === 0xffffffff;

    if (!needUncomp && !needComp && !needOffset) {
      return {
        ok: true,
        uncompressedSize,
        compressedSize,
        localHeaderOffset: localHeaderOffset ?? 0,
      };
    }

    let offset = 0;
    while (offset + 4 <= extraBuf.length) {
      const headerId = extraBuf.readUInt16LE(offset);
      const dataSize = extraBuf.readUInt16LE(offset + 2);
      if (offset + 4 + dataSize > extraBuf.length) {
        return { ok: false, error: "ZIP 扩展字段长度越界或截断" };
      }
      if (headerId === 0x0001) {
        const z64 = extraBuf.subarray(offset + 4, offset + 4 + dataSize);
        let cursor = 0;
        let resolvedUncomp = uncompressedSize;
        let resolvedComp = compressedSize;
        let resolvedOffset = localHeaderOffset ?? 0;

        if (needUncomp) {
          if (cursor + 8 > z64.length) {
            return { ok: false, error: "ZIP64 扩展字段缺少原始尺寸或被截断" };
          }
          const val = z64.readBigUInt64LE(cursor);
          if (val > BigInt(Number.MAX_SAFE_INTEGER)) {
            return { ok: false, error: "ZIP64 原始尺寸超出安全整数范围" };
          }
          resolvedUncomp = Number(val);
          cursor += 8;
        }

        if (needComp) {
          if (cursor + 8 > z64.length) {
            return { ok: false, error: "ZIP64 扩展字段缺少压缩尺寸或被截断" };
          }
          const val = z64.readBigUInt64LE(cursor);
          if (val > BigInt(Number.MAX_SAFE_INTEGER)) {
            return { ok: false, error: "ZIP64 压缩尺寸超出安全整数范围" };
          }
          resolvedComp = Number(val);
          cursor += 8;
        }

        if (needOffset) {
          if (cursor + 8 > z64.length) {
            return { ok: false, error: "ZIP64 扩展字段缺少本地头偏移或被截断" };
          }
          const val = z64.readBigUInt64LE(cursor);
          if (val > BigInt(Number.MAX_SAFE_INTEGER)) {
            return { ok: false, error: "ZIP64 本地头偏移超出安全整数范围" };
          }
          resolvedOffset = Number(val);
          cursor += 8;
        }

        return {
          ok: true,
          uncompressedSize: resolvedUncomp,
          compressedSize: resolvedComp,
          localHeaderOffset: resolvedOffset,
        };
      }
      offset += 4 + dataSize;
    }

    return { ok: false, error: "尺寸或偏移标记为 0xFFFFFFFF 但缺少 ZIP64 (0x0001) 扩展字段" };
  }

  // 4. 遍历 Central Directory 解析条目元数据
  interface RawEntryMeta {
    name: string;
    compressionMethod: number;
    compressedSize: number;
    uncompressedSize: number;
    crc32: number;
    flags: number;
    localHeaderOffset: number;
  }

  const rawEntries: RawEntryMeta[] = [];
  const seenEntryNames = new Set<string>();
  let pos = cdOffset;
  let totalUncompressedBytes = 0;

  for (let i = 0; i < totalEntries; i++) {
    if (pos + 46 > buf.length || buf.readUInt32LE(pos) !== 0x02014b50) {
      return {
        ok: false,
        resourceExceeded: false,
        corrupted: true,
        error: `第 ${i} 个 Central Directory 头签名错误或截断`,
        entryCount: totalEntries,
        totalCompressedBytes: buf.length,
        totalUncompressedBytes,
        entries: new Map(),
      };
    }

    const flags = buf.readUInt16LE(pos + 8);
    const compressionMethod = buf.readUInt16LE(pos + 10);
    const crc32 = buf.readUInt32LE(pos + 16);
    const rawCompressedSize = buf.readUInt32LE(pos + 20);
    const rawUncompressedSize = buf.readUInt32LE(pos + 24);
    const fnLen = buf.readUInt16LE(pos + 28);
    const extraLen = buf.readUInt16LE(pos + 30);
    const commentLen = buf.readUInt16LE(pos + 32);
    const rawLocalHeaderOffset = buf.readUInt32LE(pos + 42);

    if (pos + 46 + fnLen + extraLen + commentLen > buf.length) {
      return {
        ok: false,
        resourceExceeded: false,
        corrupted: true,
        error: "Central Directory 条目文件名或扩展字段超出文件边界",
        entryCount: totalEntries,
        totalCompressedBytes: buf.length,
        totalUncompressedBytes,
        entries: new Map(),
      };
    }

    const name = buf.subarray(pos + 46, pos + 46 + fnLen).toString("utf8");
    const cdExtraBuf = buf.subarray(pos + 46 + fnLen, pos + 46 + fnLen + extraLen);
    const cdZip64 = resolveZip64Fields(
      cdExtraBuf,
      rawUncompressedSize,
      rawCompressedSize,
      rawLocalHeaderOffset,
    );
    if (!cdZip64.ok) {
      return {
        ok: false,
        resourceExceeded: false,
        corrupted: true,
        error: `条目「${name}」Central Directory ${cdZip64.error}`,
        entryCount: totalEntries,
        totalCompressedBytes: buf.length,
        totalUncompressedBytes,
        entries: new Map(),
      };
    }
    const compressedSize = cdZip64.compressedSize;
    const uncompressedSize = cdZip64.uncompressedSize;
    const localHeaderOffset = cdZip64.localHeaderOffset;

    // 路径安全检查：禁止跨目录与绝对路径
    if (name.includes("..") || name.startsWith("/") || name.includes("\\")) {
      return {
        ok: false,
        resourceExceeded: false,
        corrupted: true,
        error: `条目「${name}」包含非法路径字符`,
        entryCount: totalEntries,
        totalCompressedBytes: buf.length,
        totalUncompressedBytes,
        entries: new Map(),
      };
    }

    // 重复条目检查（A2 修复：拒绝同名条目覆盖）
    if (seenEntryNames.has(name)) {
      return {
        ok: false,
        resourceExceeded: false,
        corrupted: true,
        error: `ZIP 归档包含重复条目「${name}」`,
        entryCount: totalEntries,
        totalCompressedBytes: buf.length,
        totalUncompressedBytes,
        entries: new Map(),
      };
    }
    seenEntryNames.add(name);

    // 预算检查：单个条目解压上限 (16 MiB)
    if (uncompressedSize > NPZ_RESOURCE_LIMITS.MAX_MEMBER_UNCOMPRESSED_BYTES) {
      return {
        ok: false,
        resourceExceeded: true,
        corrupted: false,
        error: `条目「${name}」解压大小超出上限 (${uncompressedSize} > ${NPZ_RESOURCE_LIMITS.MAX_MEMBER_UNCOMPRESSED_BYTES})`,
        entryCount: totalEntries,
        totalCompressedBytes: buf.length,
        totalUncompressedBytes,
        entries: new Map(),
      };
    }

    totalUncompressedBytes += uncompressedSize;

    // 预算检查：全部条目累计解压上限 (64 MiB)
    if (totalUncompressedBytes > NPZ_RESOURCE_LIMITS.MAX_UNCOMPRESSED_BYTES) {
      return {
        ok: false,
        resourceExceeded: true,
        corrupted: false,
        error: `全部条目解压总大小超出上限 (${totalUncompressedBytes} > ${NPZ_RESOURCE_LIMITS.MAX_UNCOMPRESSED_BYTES})`,
        entryCount: totalEntries,
        totalCompressedBytes: buf.length,
        totalUncompressedBytes,
        entries: new Map(),
      };
    }

    rawEntries.push({
      name,
      compressionMethod,
      compressedSize,
      uncompressedSize,
      crc32,
      flags,
      localHeaderOffset,
    });

    pos += 46 + fnLen + extraLen + commentLen;
  }

  // 5. 校验各条目并解析 NPY Header
  const entries = new Map<string, NpzEntryInfo>();
  let gTurn: number | undefined;
  let gVersion: number | undefined;

  for (const raw of rawEntries) {
    if (!raw.name.endsWith(".npy")) {
      return {
        ok: false,
        resourceExceeded: false,
        corrupted: true,
        error: `非 NPY 条目「${raw.name}」`,
        entryCount: totalEntries,
        totalCompressedBytes: buf.length,
        totalUncompressedBytes,
        entries,
      };
    }

    // 提取本地头与压缩数据
    const locPos = raw.localHeaderOffset;
    if (locPos + 30 > buf.length || buf.readUInt32LE(locPos) !== 0x04034b50) {
      return {
        ok: false,
        resourceExceeded: false,
        corrupted: true,
        error: `条目「${raw.name}」本地头无效或截断`,
        entryCount: totalEntries,
        totalCompressedBytes: buf.length,
        totalUncompressedBytes,
        entries,
      };
    }

    const locMethod = buf.readUInt16LE(locPos + 8);
    const locCrc = buf.readUInt32LE(locPos + 14);
    const rawLocCompSize = buf.readUInt32LE(locPos + 18);
    const rawLocUncompSize = buf.readUInt32LE(locPos + 22);
    const locFnLen = buf.readUInt16LE(locPos + 26);
    const locExtraLen = buf.readUInt16LE(locPos + 28);
    const dataOffset = locPos + 30 + locFnLen + locExtraLen;

    if (dataOffset > buf.length) {
      return {
        ok: false,
        resourceExceeded: false,
        corrupted: true,
        error: `条目「${raw.name}」本地头文件名或扩展字段超出文件边界`,
        entryCount: totalEntries,
        totalCompressedBytes: buf.length,
        totalUncompressedBytes,
        entries,
      };
    }

    const locExtraBuf = buf.subarray(locPos + 30 + locFnLen, dataOffset);
    const locZip64 = resolveZip64Fields(locExtraBuf, rawLocUncompSize, rawLocCompSize);
    if (!locZip64.ok) {
      return {
        ok: false,
        resourceExceeded: false,
        corrupted: true,
        error: `条目「${raw.name}」本地头 ${locZip64.error}`,
        entryCount: totalEntries,
        totalCompressedBytes: buf.length,
        totalUncompressedBytes,
        entries,
      };
    }
    const locCompSize = locZip64.compressedSize;
    const locUncompSize = locZip64.uncompressedSize;

    // 校验本地头与中央目录一致性
    if (locMethod !== raw.compressionMethod) {
      return {
        ok: false,
        resourceExceeded: false,
        corrupted: true,
        error: `条目「${raw.name}」本地头压缩方式与中央目录不一致`,
        entryCount: totalEntries,
        totalCompressedBytes: buf.length,
        totalUncompressedBytes,
        entries,
      };
    }

    // 若非流式包（bit 3 未置位），校验本地头与中央目录的元数据
    if ((raw.flags & 8) === 0) {
      if (locCrc !== raw.crc32 || locCompSize !== raw.compressedSize || locUncompSize !== raw.uncompressedSize) {
        return {
          ok: false,
          resourceExceeded: false,
          corrupted: true,
          error: `条目「${raw.name}」本地头校验和或尺寸与中央目录不符`,
          entryCount: totalEntries,
          totalCompressedBytes: buf.length,
          totalUncompressedBytes,
          entries,
        };
      }
    }

    if (dataOffset + raw.compressedSize > buf.length) {
      return {
        ok: false,
        resourceExceeded: false,
        corrupted: true,
        error: `条目「${raw.name}」压缩数据超出文件边界`,
        entryCount: totalEntries,
        totalCompressedBytes: buf.length,
        totalUncompressedBytes,
        entries,
      };
    }

    const compSlice = buf.subarray(dataOffset, dataOffset + raw.compressedSize);
    let data: Buffer;
    if (raw.compressionMethod === 0) {
      data = compSlice;
    } else if (raw.compressionMethod === 8) {
      try {
        data = zlib.inflateRawSync(compSlice, {
          maxOutputLength: raw.uncompressedSize,
        });
      } catch (err) {
        return {
          ok: false,
          resourceExceeded: false,
          corrupted: true,
          error: `条目「${raw.name}」DEFLATE 解压失败：${err instanceof Error ? err.message : String(err)}`,
          entryCount: totalEntries,
          totalCompressedBytes: buf.length,
          totalUncompressedBytes,
          entries,
        };
      }
    } else {
      return {
        ok: false,
        resourceExceeded: false,
        corrupted: true,
        error: `条目「${raw.name}」使用不受支持的压缩算法 (${raw.compressionMethod})`,
        entryCount: totalEntries,
        totalCompressedBytes: buf.length,
        totalUncompressedBytes,
        entries,
      };
    }

    if (data.length !== raw.uncompressedSize) {
      return {
        ok: false,
        resourceExceeded: false,
        corrupted: true,
        error: `条目「${raw.name}」解压大小与目录记录不符 (${data.length} != ${raw.uncompressedSize})`,
        entryCount: totalEntries,
        totalCompressedBytes: buf.length,
        totalUncompressedBytes,
        entries,
      };
    }

    // 校验真实 CRC32（A2 修复：拒绝 CRC 损坏包）
    const computedCrc = computeCrc32(data);
    if (computedCrc !== raw.crc32) {
      return {
        ok: false,
        resourceExceeded: false,
        corrupted: true,
        error: `条目「${raw.name}」CRC32 校验失败 (计算值 0x${computedCrc.toString(16)} != 记录值 0x${raw.crc32.toString(16)})`,
        entryCount: totalEntries,
        totalCompressedBytes: buf.length,
        totalUncompressedBytes,
        entries,
      };
    }

    // 6. NPY 完好性检查
    if (data.length < 10) {
      return {
        ok: false,
        resourceExceeded: false,
        corrupted: true,
        error: `条目「${raw.name}」长度过小，不足 NPY 头`,
        entryCount: totalEntries,
        totalCompressedBytes: buf.length,
        totalUncompressedBytes,
        entries,
      };
    }

    // 魔数 \x93NUMPY
    if (
      data[0] !== 0x93 ||
      data[1] !== 0x4e ||
      data[2] !== 0x55 ||
      data[3] !== 0x4d ||
      data[4] !== 0x50 ||
      data[5] !== 0x59
    ) {
      return {
        ok: false,
        resourceExceeded: false,
        corrupted: true,
        error: `条目「${raw.name}」缺少 NPY 魔数`,
        entryCount: totalEntries,
        totalCompressedBytes: buf.length,
        totalUncompressedBytes,
        entries,
      };
    }

    const major = data.readUInt8(6);
    if (major !== 1 && major !== 2) {
      return {
        ok: false,
        resourceExceeded: false,
        corrupted: true,
        error: `条目「${raw.name}」NPY 主版本不受支持 (${major})`,
        entryCount: totalEntries,
        totalCompressedBytes: buf.length,
        totalUncompressedBytes,
        entries,
      };
    }

    let headerLen: number;
    let headerOffset: number;
    if (major === 1) {
      headerLen = data.readUInt16LE(8);
      headerOffset = 10 + headerLen;
    } else {
      if (data.length < 12) {
        return {
          ok: false,
          resourceExceeded: false,
          corrupted: true,
          error: `条目「${raw.name}」v2 头截断`,
          entryCount: totalEntries,
          totalCompressedBytes: buf.length,
          totalUncompressedBytes,
          entries,
        };
      }
      headerLen = data.readUInt32LE(8);
      headerOffset = 12 + headerLen;
    }

    if (headerLen > NPZ_RESOURCE_LIMITS.MAX_NPY_HEADER_BYTES) {
      return {
        ok: false,
        resourceExceeded: true,
        corrupted: false,
        error: `条目「${raw.name}」NPY Header 长度超出上限 (${headerLen} > ${NPZ_RESOURCE_LIMITS.MAX_NPY_HEADER_BYTES})`,
        entryCount: totalEntries,
        totalCompressedBytes: buf.length,
        totalUncompressedBytes,
        entries,
      };
    }

    if (headerOffset > data.length) {
      return {
        ok: false,
        resourceExceeded: false,
        corrupted: true,
        error: `条目「${raw.name}」NPY Header 偏移超出数据长度`,
        entryCount: totalEntries,
        totalCompressedBytes: buf.length,
        totalUncompressedBytes,
        entries,
      };
    }

    const headerStr = data.subarray(major === 1 ? 10 : 12, headerOffset).toString("latin1");
    const parsedHeader = parseNpyHeaderString(headerStr);
    if (!parsedHeader) {
      return {
        ok: false,
        resourceExceeded: false,
        corrupted: true,
        error: `条目「${raw.name}」NPY Header 解析失败或包含非法/重复键`,
        entryCount: totalEntries,
        totalCompressedBytes: buf.length,
        totalUncompressedBytes,
        entries,
      };
    }

    // 必须 fortran_order == False
    if (parsedHeader.fortranOrder) {
      return {
        ok: false,
        resourceExceeded: false,
        corrupted: true,
        error: `条目「${raw.name}」fortran_order 为 True（必须为 False）`,
        entryCount: totalEntries,
        totalCompressedBytes: buf.length,
        totalUncompressedBytes,
        entries,
      };
    }

    const itemSize = getDtypeSize(parsedHeader.descr);
    if (itemSize === null) {
      return {
        ok: false,
        resourceExceeded: false,
        corrupted: true,
        error: `条目「${raw.name}」dtype 不受支持 (${parsedHeader.descr})`,
        entryCount: totalEntries,
        totalCompressedBytes: buf.length,
        totalUncompressedBytes,
        entries,
      };
    }

    const elementCount = parsedHeader.shape.reduce((a, b) => a * b, 1);
    if (elementCount > NPZ_RESOURCE_LIMITS.MAX_ELEMENT_COUNT) {
      return {
        ok: false,
        resourceExceeded: true,
        corrupted: false,
        error: `条目「${raw.name}」元素个数超出上限 (${elementCount} > ${NPZ_RESOURCE_LIMITS.MAX_ELEMENT_COUNT})`,
        entryCount: totalEntries,
        totalCompressedBytes: buf.length,
        totalUncompressedBytes,
        entries,
      };
    }

    const expectedDataBytes = elementCount * itemSize;
    if (data.length !== headerOffset + expectedDataBytes) {
      return {
        ok: false,
        resourceExceeded: false,
        corrupted: true,
        error: `条目「${raw.name}」大小与 shape/dtype 不匹配 (实际 ${data.length} != 预期 ${headerOffset + expectedDataBytes})`,
        entryCount: totalEntries,
        totalCompressedBytes: buf.length,
        totalUncompressedBytes,
        entries,
      };
    }

    let scalarValue: number | undefined;
    if (parsedHeader.shape.length === 0 || (parsedHeader.shape.length === 1 && parsedHeader.shape[0] === 1)) {
      const sVal = readScalarInt(data, headerOffset, parsedHeader.descr);
      if (sVal !== null) {
        scalarValue = sVal;
        if (raw.name === "g_turn.npy") gTurn = sVal;
        if (raw.name === "g_version.npy") gVersion = sVal;
      }
    }

    entries.set(raw.name, {
      name: raw.name,
      compressedSize: raw.compressedSize,
      uncompressedSize: raw.uncompressedSize,
      compressionMethod: raw.compressionMethod,
      crc32: raw.crc32,
      header: {
        descr: parsedHeader.descr,
        fortranOrder: parsedHeader.fortranOrder,
        shape: parsedHeader.shape,
        headerLen,
        headerOffset,
        elementCount,
        itemSize,
        dataBytes: expectedDataBytes,
      },
      scalarValue,
    });
  }

  return {
    ok: true,
    resourceExceeded: false,
    corrupted: false,
    entryCount: totalEntries,
    totalCompressedBytes: buf.length,
    totalUncompressedBytes,
    entries,
    gTurn,
    gVersion,
  };
}
