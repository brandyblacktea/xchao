import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import zlib from "node:zlib";
import { describe, expect, it } from "vitest";

import {
  computeCrc32,
  getDtypeSize,
  inspectNpzBuffer,
  parseNpyHeaderString,
  parseShape,
  readScalarInt,
} from "../src/lib/versioning/npz-reader";
import { NPZ_RESOURCE_LIMITS } from "../src/lib/versioning/schema";

/**
 * 辅助工具：构建单文件或多文件的合成 ZIP 字节流（支持 Stored 与 Deflated）
 */
function buildSyntheticZip(
  entries: Array<{
    name: string;
    data: Uint8Array;
    compress?: boolean;
    tamperLocalHeader?: boolean;
    tamperData?: boolean;
  }>
): Uint8Array {
  const localHeaders: Buffer[] = [];
  const cdHeaders: Buffer[] = [];
  let currentOffset = 0;

  for (const entry of entries) {
    const filenameBuf = Buffer.from(entry.name, "utf-8");
    const uncompressedSize = entry.data.length;
    let compressedData = Buffer.from(entry.data);
    let method = 0; // Stored

    if (entry.compress) {
      compressedData = zlib.deflateRawSync(Buffer.from(entry.data));
      method = 8; // Deflated
    }

    const crc = computeCrc32(entry.data);

    if (entry.tamperData) {
      // 翻转数据区 1 字节但不更新 CRC，构造 CRC 坏包
      compressedData = Buffer.from(compressedData);
      const firstByte = compressedData[0] ?? 0;
      compressedData[0] = firstByte ^ 1;
    }

    const compressedSize = compressedData.length;

    // Local Header (30 bytes + name)
    const lh = Buffer.alloc(30 + filenameBuf.length);
    lh.writeUInt32LE(entry.tamperLocalHeader ? 0x00000000 : 0x04034b50, 0); // Local header signature
    lh.writeUInt16LE(20, 4); // Version needed
    lh.writeUInt16LE(0, 6); // Flags
    lh.writeUInt16LE(method, 8); // Method
    lh.writeUInt16LE(0, 10); // Time
    lh.writeUInt16LE(0, 12); // Date
    lh.writeUInt32LE(crc, 14); // CRC32
    lh.writeUInt32LE(compressedSize, 18); // Compressed size
    lh.writeUInt32LE(uncompressedSize, 22); // Uncompressed size
    lh.writeUInt16LE(filenameBuf.length, 26); // Filename length
    lh.writeUInt16LE(0, 28); // Extra field length
    filenameBuf.copy(lh, 30);

    const localOffset = currentOffset;
    localHeaders.push(lh, compressedData);
    currentOffset += lh.length + compressedData.length;

    // Central Directory Header (46 bytes + name)
    const cdh = Buffer.alloc(46 + filenameBuf.length);
    cdh.writeUInt32LE(0x02014b50, 0); // CD signature
    cdh.writeUInt16LE(20, 4); // Version made by
    cdh.writeUInt16LE(20, 6); // Version needed
    cdh.writeUInt16LE(0, 8); // Flags
    cdh.writeUInt16LE(method, 10); // Method
    cdh.writeUInt16LE(0, 12); // Time
    cdh.writeUInt16LE(0, 14); // Date
    cdh.writeUInt32LE(crc, 16); // CRC32
    cdh.writeUInt32LE(compressedSize, 20); // Compressed size
    cdh.writeUInt32LE(uncompressedSize, 24); // Uncompressed size
    cdh.writeUInt16LE(filenameBuf.length, 28); // Filename length
    cdh.writeUInt16LE(0, 30); // Extra field length
    cdh.writeUInt16LE(0, 32); // Comment length
    cdh.writeUInt16LE(0, 34); // Disk start
    cdh.writeUInt16LE(0, 36); // Internal attr
    cdh.writeUInt32LE(0, 38); // External attr
    cdh.writeUInt32LE(localOffset, 42); // Local header offset
    filenameBuf.copy(cdh, 46);

    cdHeaders.push(cdh);
  }

  const cdOffset = currentOffset;
  const cdBuf = Buffer.concat(cdHeaders);
  const cdSize = cdBuf.length;

  // EOCD (22 bytes)
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0); // EOCD signature
  eocd.writeUInt16LE(0, 4); // Disk number
  eocd.writeUInt16LE(0, 6); // Start disk
  eocd.writeUInt16LE(entries.length, 8); // Entries on disk
  eocd.writeUInt16LE(entries.length, 10); // Total entries
  eocd.writeUInt32LE(cdSize, 12); // CD size
  eocd.writeUInt32LE(cdOffset, 16); // CD offset
  eocd.writeUInt16LE(0, 20); // Comment length

  return Buffer.concat([...localHeaders, cdBuf, eocd]);
}

/**
 * 辅助工具：生成合法的单数组 NPY 文件字节流
 */
function buildSyntheticNpy(
  descr: string,
  shape: number[],
  dataBytes: Uint8Array,
  fortranOrder: boolean = false,
  customHeaderDict?: string
): Uint8Array {
  const shapeStr =
    shape.length === 0
      ? "()"
      : shape.length === 1
      ? `(${shape[0]},)`
      : `(${shape.join(", ")})`;
  let headerDict =
    customHeaderDict ??
    `{'descr': '${descr}', 'fortran_order': ${
      fortranOrder ? "True" : "False"
    }, 'shape': ${shapeStr}, }`;

  // 必须按 64 字节对齐
  const preambleLen = 10;
  let padLen = 64 - ((preambleLen + headerDict.length + 1) % 64);
  if (padLen === 64) padLen = 0;
  headerDict += " ".repeat(padLen) + "\n";

  const headerLen = headerDict.length;
  const headerBuf = Buffer.alloc(preambleLen + headerLen);
  headerBuf.set([0x93, 0x4e, 0x55, 0x4d, 0x50, 0x59], 0); // \x93NUMPY
  headerBuf.writeUInt8(1, 6); // Major version 1
  headerBuf.writeUInt8(0, 7); // Minor version 0
  headerBuf.writeUInt16LE(headerLen, 8);
  headerBuf.write(headerDict, 10, "latin1");

  return Buffer.concat([headerBuf, Buffer.from(dataBytes)]);
}

describe("T03: NPY Header 安全解析与基础组件", () => {
  it("parseShape: 正确解析标量、一维与二维维度，拒绝非法输入", () => {
    expect(parseShape("()")).toEqual([]);
    expect(parseShape("")).toEqual([]);
    expect(parseShape("(100,)")).toEqual([100]);
    expect(parseShape("(10, 20)")).toEqual([10, 20]);
    expect(parseShape("(10, -5)")).toBeNull();
    expect(parseShape("(abc)")).toBeNull();
  });

  it("parseNpyHeaderString: 安全解析标准字典字符串，拒绝非法注入", () => {
    const validHeader = "{'descr': '<i8', 'fortran_order': False, 'shape': (100,), }";
    const res = parseNpyHeaderString(validHeader);
    expect(res).not.toBeNull();
    expect(res?.descr).toBe("<i8");
    expect(res?.fortranOrder).toBe(false);
    expect(res?.shape).toEqual([100]);

    // 恶意注入代码无法执行，若格式不符直接返回 null
    const malicious = "{'descr': eval('bad'), 'fortran_order': False, 'shape': (1,)}";
    expect(parseNpyHeaderString(malicious)).toBeNull();
  });

  it("parseNpyHeaderString: 拒绝重复 Header 键（如重复 descr 字段欺骗，A2 修复）", () => {
    const dupHeader = "{'descr': '<i8', 'fortran_order': False, 'shape': (), 'descr': '|O8'}\n";
    expect(parseNpyHeaderString(dupHeader)).toBeNull();
  });

  it("getDtypeSize: 返回各数据类型单项字节尺寸", () => {
    expect(getDtypeSize("<i8")).toBe(8);
    expect(getDtypeSize("<u8")).toBe(8);
    expect(getDtypeSize("<i4")).toBe(4);
    expect(getDtypeSize("<f4")).toBe(4);
    expect(getDtypeSize("<i2")).toBe(2);
    expect(getDtypeSize("|i1")).toBe(1);
    expect(getDtypeSize("|u1")).toBe(1);
    expect(getDtypeSize("|O8")).toBeNull();
  });

  it("readScalarInt: 准确提取小端整数标量", () => {
    const buf = Buffer.alloc(16);
    buf.writeBigInt64LE(123456789n, 0);
    buf.writeInt32LE(42, 8);
    expect(readScalarInt(buf, 0, "<i8")).toBe(123456789);
    expect(readScalarInt(buf, 8, "<i4")).toBe(42);
    expect(readScalarInt(buf, 20, "<i4")).toBeNull(); // 越界保护
  });
});

describe("T03: inspectNpzBuffer 有界资源防御与格式诊断", () => {
  it("拒绝总压缩尺寸超过 16MiB 的 NPZ (resourceExceeded: true)", () => {
    const fakeLargeZip = new Uint8Array(NPZ_RESOURCE_LIMITS.MAX_COMPRESSED_BYTES + 1024);
    const report = inspectNpzBuffer(fakeLargeZip);
    expect(report.ok).toBe(false);
    expect(report.resourceExceeded).toBe(true);
    expect(report.corrupted).toBe(false);
    expect(report.error).toContain("压缩包大小超出上限");
  });

  it("拒绝 Central Directory 条目超过 64 个的 NPZ (resourceExceeded: true)", () => {
    const dummyNpy = buildSyntheticNpy("<i4", [1], new Uint8Array(4));
    const entries = [];
    for (let i = 0; i < 65; i++) {
      entries.push({ name: `arr_${i}.npy`, data: dummyNpy });
    }
    const zipBytes = buildSyntheticZip(entries);
    const report = inspectNpzBuffer(zipBytes);
    expect(report.ok).toBe(false);
    expect(report.resourceExceeded).toBe(true);
    expect(report.corrupted).toBe(false);
    expect(report.error).toContain("条目总数超出上限");
  });

  it("拒绝单成员解压尺寸超过 16MiB (resourceExceeded: true)", () => {
    const dummyNpy = buildSyntheticNpy("<i4", [1], new Uint8Array(4));
    const zipBytes = buildSyntheticZip([{ name: "huge.npy", data: dummyNpy }]);
    const cdOffset = Buffer.from(zipBytes).indexOf(Buffer.from([0x50, 0x4b, 0x01, 0x02]));
    expect(cdOffset).toBeGreaterThan(0);
    const tampered = new Uint8Array(zipBytes);
    const view = new DataView(tampered.buffer, tampered.byteOffset, tampered.byteLength);
    // 将 uncompressedSize (offset 24 in Central Directory) 篡改为 17 MiB
    view.setUint32(cdOffset + 24, 17 * 1024 * 1024, true);

    const report = inspectNpzBuffer(tampered);
    expect(report.ok).toBe(false);
    expect(report.resourceExceeded).toBe(true);
    expect(report.corrupted).toBe(false);
    expect(report.error).toContain("解压大小超出上限");
  });

  it("无 EOCD 或非 ZIP 文件判定为 corrupted (corrupted: true)", () => {
    const junkBytes = Buffer.from("this is just arbitrary text not a zip file");
    const report = inspectNpzBuffer(junkBytes);
    expect(report.ok).toBe(false);
    expect(report.corrupted).toBe(true);
    expect(report.resourceExceeded).toBe(false);
    expect(report.error).toContain("未找到 EOCD 记录");
  });

  it("拒绝包含非 .npy 扩展名的条目 (corrupted: true)", () => {
    const zipBytes = buildSyntheticZip([
      { name: "script.py", data: Buffer.from("print('hello')") },
    ]);
    const report = inspectNpzBuffer(zipBytes);
    expect(report.ok).toBe(false);
    expect(report.corrupted).toBe(true);
    expect(report.error).toContain("非 NPY 条目");
  });

  it("拒绝包含重复同名条目的 ZIP (corrupted: true，A2 修复)", () => {
    const dummyNpy = buildSyntheticNpy("<i4", [1], new Uint8Array(4));
    const zipBytes = buildSyntheticZip([
      { name: "g_turn.npy", data: dummyNpy },
      { name: "g_turn.npy", data: dummyNpy },
    ]);
    const report = inspectNpzBuffer(zipBytes);
    expect(report.ok).toBe(false);
    expect(report.corrupted).toBe(true);
    expect(report.error).toContain("重复条目");
  });

  it("拒绝真实 CRC32 损坏的坏包 (corrupted: true，A2 修复)", () => {
    const dummyNpy = buildSyntheticNpy("<i8", [10], new Uint8Array(80));
    // 构造有效头但数据区发生 1 字节突变（且未更新 CRC）
    const badCrcZip = buildSyntheticZip([
      { name: "h_debt.npy", data: dummyNpy, tamperData: true },
    ]);
    const report = inspectNpzBuffer(badCrcZip);
    expect(report.ok).toBe(false);
    expect(report.corrupted).toBe(true);
    expect(report.error).toContain("CRC32 校验失败");
  });

  it("拒绝带有 Object dtype (|O) 的条目以杜绝 pickle/eval 风险 (corrupted: true)", () => {
    const dangerousNpy = buildSyntheticNpy("|O8", [1], new Uint8Array(8));
    const zipBytes = buildSyntheticZip([{ name: "payload.npy", data: dangerousNpy }]);
    const report = inspectNpzBuffer(zipBytes);
    expect(report.ok).toBe(false);
    expect(report.corrupted).toBe(true);
    expect(report.error).toContain("NPY Header 解析失败或包含非法/重复键");
  });

  it("拒绝 fortran_order 为 True 的条目 (corrupted: true)", () => {
    const fortranNpy = buildSyntheticNpy("<i4", [2, 2], new Uint8Array(16), true);
    const zipBytes = buildSyntheticZip([{ name: "matrix.npy", data: fortranNpy }]);
    const report = inspectNpzBuffer(zipBytes);
    expect(report.ok).toBe(false);
    expect(report.corrupted).toBe(true);
    expect(report.error).toContain("fortran_order 为 True");
  });

  it("拒绝包含非法路径字符或路径穿越的条目 (corrupted: true)", () => {
    const dummyNpy = buildSyntheticNpy("<i4", [1], new Uint8Array(4));
    const zipBytes = buildSyntheticZip([{ name: "../evil.npy", data: dummyNpy }]);
    const report = inspectNpzBuffer(zipBytes);
    expect(report.ok).toBe(false);
    expect(report.corrupted).toBe(true);
    expect(report.error).toContain("非法路径字符");
  });

  it("拒绝本地头损坏截断的条目 (corrupted: true)", () => {
    const dummyNpy = buildSyntheticNpy("<i4", [1], new Uint8Array(4));
    const zipBytes = buildSyntheticZip([
      { name: "bad_header.npy", data: dummyNpy, tamperLocalHeader: true },
    ]);
    const report = inspectNpzBuffer(zipBytes);
    expect(report.ok).toBe(false);
    expect(report.corrupted).toBe(true);
    expect(report.error).toContain("本地头无效或截断");
  });

  it("支持高压缩比全零数组正常解析（R2-01 验证：单项压缩比 500x+ 不被误杀）", () => {
    // 模拟 10,000 个 0 的 <i8 数组（80,000 字节，压缩后约 150 字节，压缩比 > 500）
    const zeroBytes = new Uint8Array(10000 * 8);
    const zeroNpy = buildSyntheticNpy("<i8", [10000], zeroBytes);
    const zipBytes = buildSyntheticZip([{ name: "h_debt.npy", data: zeroNpy, compress: true }]);

    const report = inspectNpzBuffer(zipBytes);
    expect(report.ok).toBe(true);
    expect(report.entries.size).toBe(1);
    const entry = report.entries.get("h_debt.npy")!;
    expect(entry.header?.elementCount).toBe(10000);
    expect(entry.header?.dataBytes).toBe(80000);
    expect(entry.uncompressedSize).toBe(80128);
  });

  it("C1 审阅项：正确解析带 0x0001 ZIP64 扩展字段的本地头与中央目录，拒绝截断或尺寸不符的 ZIP64 归档", () => {
    const turnBuf = Buffer.alloc(8);
    turnBuf.writeBigInt64LE(7n, 0);
    const npyData = Buffer.from(buildSyntheticNpy("<i8", [], turnBuf));
    const compressed = zlib.deflateRawSync(npyData);
    const crc = computeCrc32(npyData);
    const nameBuf = Buffer.from("g_turn.npy", "utf8");

    function buildZip64SingleEntry(opts: {
      includeLocalZip64?: boolean;
      truncateLocalZip64?: boolean;
      mismatchLocalZip64Size?: boolean;
      useCdZip64?: boolean;
    }): Buffer {
      let locExtra = Buffer.alloc(0);
      if (opts.includeLocalZip64 !== false) {
        if (opts.truncateLocalZip64) {
          locExtra = Buffer.alloc(12); // 截断：不足 4 + 16 = 20 字节
          locExtra.writeUInt16LE(0x0001, 0);
          locExtra.writeUInt16LE(8, 2);
          locExtra.writeBigUInt64LE(BigInt(npyData.length), 4);
        } else {
          locExtra = Buffer.alloc(20);
          locExtra.writeUInt16LE(0x0001, 0);
          locExtra.writeUInt16LE(16, 2);
          locExtra.writeBigUInt64LE(
            BigInt(opts.mismatchLocalZip64Size ? npyData.length + 64 : npyData.length),
            4,
          );
          locExtra.writeBigUInt64LE(BigInt(compressed.length), 12);
        }
      }

      const lh = Buffer.alloc(30 + nameBuf.length + locExtra.length);
      lh.writeUInt32LE(0x04034b50, 0);
      lh.writeUInt16LE(45, 4);
      lh.writeUInt16LE(0, 6);
      lh.writeUInt16LE(8, 8);
      lh.writeUInt32LE(crc, 14);
      lh.writeUInt32LE(0xffffffff, 18); // 本地头压缩尺寸置为 0xFFFFFFFF (force_zip64=True)
      lh.writeUInt32LE(0xffffffff, 22); // 本地头原始尺寸置为 0xFFFFFFFF (force_zip64=True)
      lh.writeUInt16LE(nameBuf.length, 26);
      lh.writeUInt16LE(locExtra.length, 28);
      nameBuf.copy(lh, 30);
      locExtra.copy(lh, 30 + nameBuf.length);

      let cdExtra = Buffer.alloc(0);
      if (opts.useCdZip64) {
        cdExtra = Buffer.alloc(28);
        cdExtra.writeUInt16LE(0x0001, 0);
        cdExtra.writeUInt16LE(24, 2);
        cdExtra.writeBigUInt64LE(BigInt(npyData.length), 4);
        cdExtra.writeBigUInt64LE(BigInt(compressed.length), 12);
        cdExtra.writeBigUInt64LE(0n, 20);
      }

      const cdh = Buffer.alloc(46 + nameBuf.length + cdExtra.length);
      cdh.writeUInt32LE(0x02014b50, 0);
      cdh.writeUInt16LE(45, 4);
      cdh.writeUInt16LE(45, 6);
      cdh.writeUInt16LE(0, 8);
      cdh.writeUInt16LE(8, 10);
      cdh.writeUInt32LE(crc, 16);
      cdh.writeUInt32LE(opts.useCdZip64 ? 0xffffffff : compressed.length, 20);
      cdh.writeUInt32LE(opts.useCdZip64 ? 0xffffffff : npyData.length, 24);
      cdh.writeUInt16LE(nameBuf.length, 28);
      cdh.writeUInt16LE(cdExtra.length, 30);
      cdh.writeUInt16LE(0, 32);
      cdh.writeUInt32LE(opts.useCdZip64 ? 0xffffffff : 0, 42);
      nameBuf.copy(cdh, 46);
      cdExtra.copy(cdh, 46 + nameBuf.length);

      const cdOffset = lh.length + compressed.length;
      const eocd = Buffer.alloc(22);
      eocd.writeUInt32LE(0x06054b50, 0);
      eocd.writeUInt16LE(1, 8);
      eocd.writeUInt16LE(1, 10);
      eocd.writeUInt32LE(cdh.length, 12);
      eocd.writeUInt32LE(cdOffset, 16);

      return Buffer.concat([lh, compressed, cdh, eocd]);
    }

    // 1. 正例：本地头 force_zip64=True (0xFFFFFFFF + 0x0001)，中央目录标准尺寸
    const validLocalZip64 = inspectNpzBuffer(buildZip64SingleEntry({}));
    expect(validLocalZip64.ok).toBe(true);
    expect(validLocalZip64.corrupted).toBe(false);
    expect(validLocalZip64.gTurn).toBe(7);

    // 2. 正例：本地头与中央目录同时使用 0x0001 ZIP64 扩展字段
    const validBothZip64 = inspectNpzBuffer(buildZip64SingleEntry({ useCdZip64: true }));
    expect(validBothZip64.ok).toBe(true);
    expect(validBothZip64.corrupted).toBe(false);
    expect(validBothZip64.gTurn).toBe(7);

    // 3. 负例：本地头尺寸为 0xFFFFFFFF 但缺少 0x0001 扩展字段 -> 判 corrupted
    const missingExtra = inspectNpzBuffer(buildZip64SingleEntry({ includeLocalZip64: false }));
    expect(missingExtra.ok).toBe(false);
    expect(missingExtra.corrupted).toBe(true);
    expect(missingExtra.error).toContain("ZIP64");

    // 4. 负例：本地头 0x0001 扩展字段被截断 -> 判 corrupted
    const truncatedExtra = inspectNpzBuffer(buildZip64SingleEntry({ truncateLocalZip64: true }));
    expect(truncatedExtra.ok).toBe(false);
    expect(truncatedExtra.corrupted).toBe(true);
    expect(truncatedExtra.error).toContain("ZIP64");

    // 5. 负例：本地头 0x0001 扩展字段读出的尺寸与中央目录不一致 -> 判 corrupted
    const mismatchExtra = inspectNpzBuffer(buildZip64SingleEntry({ mismatchLocalZip64Size: true }));
    expect(mismatchExtra.ok).toBe(false);
    expect(mismatchExtra.corrupted).toBe(true);
    expect(mismatchExtra.error).toContain("本地头校验和或尺寸与中央目录不符");
  });
});

function resolvePythonWithNumpy(): string | null {
  for (const bin of ["python3", "/Library/Developer/CommandLineTools/usr/bin/python3", "/usr/bin/python3"]) {
    try {
      execFileSync(bin, ["-c", "import numpy"], { stdio: "ignore" });
      return bin;
    } catch {
      // 尝试下一个候选解释器
    }
  }
  return null;
}

describe("T03: 真实 Python socsim 生成的 NPZ 端到端解析", () => {
  it("解析真实 socsim 生成的 42 维 NPZ，提取 g_turn 与 g_version", (ctx) => {
    const pyBin = resolvePythonWithNumpy();
    if (!pyBin) {
      ctx.skip(true, "当前环境未安装 numpy，跳过真实 Python socsim 端到端测试");
      return;
    }
    const tempDir = mkdtempSync(path.join(tmpdir(), "socsim-test-"));
    const npzPath = path.join(tempDir, "abm_state.npz");
    const worldPath = path.resolve(__dirname, "../world.json");

    try {
      // 运行 Python 初始化真实的 socsim 状态并保存
      const pythonScript = `
import json, socsim, os
w = json.load(open('${worldPath}'))
w['turn'] = 5
S = socsim.init(w, n=200)
socsim.save(S, '${npzPath}')
`;
      execFileSync(pyBin, ["-c", pythonScript], {
        cwd: path.resolve(__dirname, ".."),
      });

      const npzBytes = readFileSync(npzPath);
      expect(npzBytes.length).toBeGreaterThan(0);

      // 运行只读检查
      const report = inspectNpzBuffer(npzBytes);
      expect(report.ok).toBe(true);
      expect(report.resourceExceeded).toBe(false);
      expect(report.corrupted).toBe(false);
      expect(report.entryCount).toBe(42);
      expect(report.entries.size).toBe(42);
      expect(report.gTurn).toBe(5);
      expect(report.gVersion).toBe(2);

      // 验证代表户数量 n
      const hDebt = report.entries.get("h_debt.npy")!;
      expect(hDebt.header?.shape[0]).toBe(200);
      expect(hDebt.header?.elementCount).toBe(200);
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });
});
