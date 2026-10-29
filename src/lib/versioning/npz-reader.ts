/**
 * T03 NPZ / NPY 纯只读解析器（切片一）。
 *
 * 遵循设计文档《spec/T03_世界与规则版本清单及迁移预演设计_2026-10-29.md》第 2.2 节：
 * - 纯只读 ZIP Central Directory 与 NPY Header 解析；
 * - 严格有界资源预算（防 zip-bomb 与内存超限，区分 resource_exceeded 与 corrupted）；
 * - 严禁执行 pickle / eval / 归档代码，禁止允许 object dtype (|O)；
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
 * 获取 NPY 数据类型单元素字节大小。
 */
export function getDtypeSize(descr: string): number | null {
  if (descr === "|i1" || descr === "|u1" || descr === "|b1" || descr === "b1") return 1;
  if (descr === "<i2" || descr === "<u2" || descr === ">i2" || descr === ">u2") return 2;
  if (descr === "<i4" || descr === "<u4" || descr === "<f4" || descr === ">i4" || descr === ">u4" || descr === ">f4") return 4;
  if (descr === "<i8" || descr === "<u8" || descr === "<f8" || descr === ">i8" || descr === ">u8" || descr === ">f8") return 8;
  return null;
}

/**
 * 安全解析 NPY shape 元组字符串（严禁 eval）。
 */
export function parseShape(shapeContent: string): number[] | null {
  const trimmed = shapeContent.trim();
  if (trimmed === "" || trimmed === "()") return [];
  const inner = trimmed.startsWith("(") && trimmed.endsWith(")")
    ? trimmed.slice(1, -1).trim()
    : trimmed;
  if (inner === "") return [];
  const parts = inner.split(",").map((p) => p.trim()).filter(Boolean);
  const dims: number[] = [];
  for (const part of parts) {
    const n = Number(part);
    if (!Number.isInteger(n) || n < 0) return null;
    dims.push(n);
  }
  return dims;
}

/**
 * 安全解析 NPY Header 字符串字典（严禁 eval / Function）。
 */
export function parseNpyHeaderString(rawHeader: string): { descr: string; fortranOrder: boolean; shape: number[] } | null {
  const descrMatch = rawHeader.match(/'descr'\s*:\s*'([^']+)'/);
  if (!descrMatch) return null;
  const descr = descrMatch[1]!;

  const fortranMatch = rawHeader.match(/'fortran_order'\s*:\s*(True|False)/);
  if (!fortranMatch) return null;
  const fortranOrder = fortranMatch[1] === "True";

  const shapeMatch = rawHeader.match(/'shape'\s*:\s*\(([^)]*)\)/);
  if (!shapeMatch) return null;
  const shape = parseShape(`(${shapeMatch[1]!})`);
  if (!shape) return null;

  return { descr, fortranOrder, shape };
}

/**
 * 读取小端整型标量值。
 */
export function readScalarInt(data: Buffer, offset: number, descr: string): number | null {
  if (descr === "<i8" || descr === "<u8") {
    if (offset + 8 > data.length) return null;
    return Number(data.readBigInt64LE(offset));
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

  // 4. 遍历 Central Directory 解析条目元数据
  interface RawEntryMeta {
    name: string;
    compressionMethod: number;
    compressedSize: number;
    uncompressedSize: number;
    localHeaderOffset: number;
  }

  const rawEntries: RawEntryMeta[] = [];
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

    const compressionMethod = buf.readUInt16LE(pos + 10);
    const compressedSize = buf.readUInt32LE(pos + 20);
    const uncompressedSize = buf.readUInt32LE(pos + 24);
    const fnLen = buf.readUInt16LE(pos + 28);
    const extraLen = buf.readUInt16LE(pos + 30);
    const commentLen = buf.readUInt16LE(pos + 32);
    const localHeaderOffset = buf.readUInt32LE(pos + 42);

    if (pos + 46 + fnLen > buf.length) {
      return {
        ok: false,
        resourceExceeded: false,
        corrupted: true,
        error: "文件名超出文件边界",
        entryCount: totalEntries,
        totalCompressedBytes: buf.length,
        totalUncompressedBytes,
        entries: new Map(),
      };
    }

    const name = buf.subarray(pos + 46, pos + 46 + fnLen).toString("utf8");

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

    const locFnLen = buf.readUInt16LE(locPos + 26);
    const locExtraLen = buf.readUInt16LE(locPos + 28);
    const dataOffset = locPos + 30 + locFnLen + locExtraLen;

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
        error: `条目「${raw.name}」NPY Header 解析失败`,
        entryCount: totalEntries,
        totalCompressedBytes: buf.length,
        totalUncompressedBytes,
        entries,
      };
    }

    // 严禁 object dtype (pickle)
    if (parsedHeader.descr.includes("O")) {
      return {
        ok: false,
        resourceExceeded: false,
        corrupted: true,
        error: `条目「${raw.name}」包含非法的 Object dtype (|O)，拒绝执行反序列化`,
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
