import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import zlib from "node:zlib";
import { describe, expect, it } from "vitest";

import { inspectSave } from "../src/lib/versioning/inspector";
import { computeCrc32 } from "../src/lib/versioning/npz-reader";
import {
  SOCSIM_CONSTANTS,
  type EngineManifest,
  type InspectorInput,
  type VersionBindingRecord,
} from "../src/lib/versioning/schema";
import { seedOrgExt } from "../src/lib/org/seed";

/**
 * 辅助工具：生成指定 turn 和 version 的最小合成 NPZ（严格遵循 42 列 schema 与 CRC 规范）
 */
function createSyntheticNpz(
  turn: number,
  version: number,
  provsCount = 38,
  n = 100,
  overrides?: {
    mutateCColDtype?: { col: string; dtype: string };
    mutateGShape?: { key: string; shape: number[] };
    mutateGEmpty?: string;
  }
): Buffer {
  const localHeaders: Buffer[] = [];
  const cdHeaders: Buffer[] = [];
  let currentOffset = 0;

  function addArray(name: string, descr: string, shape: number[], data: Uint8Array) {
    const shapeStr =
      shape.length === 0
        ? "()"
        : shape.length === 1
        ? `(${shape[0]},)`
        : `(${shape.join(", ")})`;
    let headerDict = `{'descr': '${descr}', 'fortran_order': False, 'shape': ${shapeStr}, }`;
    let padLen = 64 - ((10 + headerDict.length + 1) % 64);
    if (padLen === 64) padLen = 0;
    headerDict += " ".repeat(padLen) + "\n";

    const headerBuf = Buffer.alloc(10 + headerDict.length);
    headerBuf.set([0x93, 0x4e, 0x55, 0x4d, 0x50, 0x59], 0);
    headerBuf.writeUInt8(1, 6);
    headerBuf.writeUInt8(0, 7);
    headerBuf.writeUInt16LE(headerDict.length, 8);
    headerBuf.write(headerDict, 10, "latin1");

    const fullEntryData = Buffer.concat([headerBuf, Buffer.from(data)]);
    const compressed = zlib.deflateRawSync(fullEntryData);
    const filenameBuf = Buffer.from(name, "utf-8");
    const crc = computeCrc32(fullEntryData);

    // Local Header
    const lh = Buffer.alloc(30 + filenameBuf.length);
    lh.writeUInt32LE(0x04034b50, 0);
    lh.writeUInt16LE(20, 4);
    lh.writeUInt16LE(0, 6);
    lh.writeUInt16LE(8, 8); // Deflated
    lh.writeUInt32LE(crc, 14); // 真实 CRC32
    lh.writeUInt32LE(compressed.length, 18);
    lh.writeUInt32LE(fullEntryData.length, 22);
    lh.writeUInt16LE(filenameBuf.length, 26);
    lh.writeUInt16LE(0, 28);
    filenameBuf.copy(lh, 30);

    const localOffset = currentOffset;
    localHeaders.push(lh, compressed);
    currentOffset += lh.length + compressed.length;

    // Central Directory Header
    const cdh = Buffer.alloc(46 + filenameBuf.length);
    cdh.writeUInt32LE(0x02014b50, 0);
    cdh.writeUInt16LE(20, 4);
    cdh.writeUInt16LE(20, 6);
    cdh.writeUInt16LE(0, 8);
    cdh.writeUInt16LE(8, 10);
    cdh.writeUInt32LE(crc, 16); // 真实 CRC32
    cdh.writeUInt32LE(compressed.length, 20);
    cdh.writeUInt32LE(fullEntryData.length, 24);
    cdh.writeUInt16LE(filenameBuf.length, 28);
    cdh.writeUInt32LE(localOffset, 42);
    filenameBuf.copy(cdh, 46);
    cdHeaders.push(cdh);
  }

  // 1. 22 个户级数组
  for (const col of SOCSIM_CONSTANTS.H_COLS) {
    const descr = (SOCSIM_CONSTANTS.H_COLS_DTYPES as Record<string, string>)[col] ?? "<f4";
    const itemSize = descr.includes("1") ? 1 : descr.includes("2") ? 2 : descr.includes("8") ? 8 : 4;
    addArray(`h_${col}.npy`, descr, [n], new Uint8Array(n * itemSize));
  }

  // 2. 7 个县级数组（按 C_COLS_DTYPES 严格定义）
  const allCCols = version === 2
    ? [...SOCSIM_CONSTANTS.C_COLS_V1, ...SOCSIM_CONSTANTS.C_COLS_V2_EXTRA]
    : [...SOCSIM_CONSTANTS.C_COLS_V1];

  for (const col of allCCols) {
    let descr = SOCSIM_CONSTANTS.C_COLS_DTYPES[col as keyof typeof SOCSIM_CONSTANTS.C_COLS_DTYPES];
    if (overrides?.mutateCColDtype && overrides.mutateCColDtype.col === col) {
      descr = overrides.mutateCColDtype.dtype as any;
    }
    const itemSize = descr.includes("1") ? 1 : descr.includes("8") ? 8 : 4;
    addArray(`c_${col}.npy`, descr, [provsCount], new Uint8Array(provsCount * itemSize));
  }

  // 3. 全局数组（按 G_KEYS_SCHEMA 严格定义）
  const allGKeys = version === 2
    ? [...SOCSIM_CONSTANTS.G_KEYS_V1, ...SOCSIM_CONSTANTS.G_KEYS_V2_EXTRA]
    : [...SOCSIM_CONSTANTS.G_KEYS_V1];

  for (const key of allGKeys) {
    if (key === "turn" || key === "version") continue;
    const schema = SOCSIM_CONSTANTS.G_KEYS_SCHEMA[key as keyof typeof SOCSIM_CONSTANTS.G_KEYS_SCHEMA];
    let shape = schema.shape as unknown as number[];
    let totalElems = shape.reduce((a, b) => a * b, 1);

    if (overrides?.mutateGShape && overrides.mutateGShape.key === key) {
      shape = overrides.mutateGShape.shape;
      totalElems = shape.reduce((a, b) => a * b, 1);
    }
    if (overrides?.mutateGEmpty && overrides.mutateGEmpty === key) {
      shape = [0];
      totalElems = 0;
    }

    const itemSize = schema.dtype.includes("8") ? 8 : 4;
    addArray(`g_${key}.npy`, schema.dtype, shape, new Uint8Array(totalElems * itemSize));
  }

  // 4. g_turn 与 g_version
  const turnData = Buffer.alloc(8);
  turnData.writeBigInt64LE(BigInt(turn), 0);
  addArray("g_turn.npy", "<i8", [], turnData);

  if (version === 2) {
    const versionData = Buffer.alloc(8);
    versionData.writeBigInt64LE(BigInt(version), 0);
    addArray("g_version.npy", "<i8", [], versionData);
  }

  const cdBuf = Buffer.concat(cdHeaders);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(cdHeaders.length, 8);
  eocd.writeUInt16LE(cdHeaders.length, 10);
  eocd.writeUInt32LE(cdBuf.length, 12);
  eocd.writeUInt32LE(currentOffset, 16);

  return Buffer.concat([...localHeaders, cdBuf, eocd]);
}

describe("T03: inspectSave 纯只读多维分析器", () => {
  it("正例：纯净 Legacy 存档（bal=0，无组织，无 ABM）", () => {
    const worldJson = JSON.stringify({
      turn: 10,
      date: "洪武元年十一月上旬",
      bal: 0,
      prov: { 北直隶: { pop: 200 } },
    });

    const report = inspectSave({
      saveId: "legacy-save-01",
      files: {
        "world.json": worldJson,
      },
    });

    expect(report.profile.ruleMode).toBe("legacy");
    expect(report.profile.orgMode).toBe("none");
    expect(report.profile.abmMode).toBe("none");
    expect(report.profile.structuralCompatibility).toBe("compatible");
    expect(report.verdict).toBe("COMPATIBLE");
    expect(report.executionAllowed).toBe(false);
    expect(report.profile.turn).toBe(10);
    expect(report.unsupportedReasons).toHaveLength(0);
  });

  it("正例：组织架构启用存档（bal=1，有合法 org_ext）", () => {
    const seed = seedOrgExt("test-org-save", []);
    const worldJson = JSON.stringify({
      turn: 15,
      bal: 1,
      prov: { 北直隶: { pop: 200 } },
      org_ext: seed.ext,
    });

    const report = inspectSave({
      saveId: "org-save-01",
      files: {
        "world.json": worldJson,
      },
    });

    expect(report.profile.ruleMode).toBe("bal");
    expect(report.profile.orgMode).toBe("valid");
    expect(report.profile.abmMode).toBe("none");
    expect(report.profile.structuralCompatibility).toBe("compatible");
    expect(report.verdict).toBe("COMPATIBLE");
    expect(report.executionAllowed).toBe(false);
  });

  it("正例：真实 Python socsim 生成的完整 v2 ABM 存档", () => {
    const tempDir = mkdtempSync(path.join(tmpdir(), "socsim-full-"));
    const npzPath = path.join(tempDir, "abm_state.npz");
    const worldPath = path.resolve(__dirname, "../world.json");

    try {
      const pythonScript = `
import json, socsim
w = json.load(open('${worldPath}'))
w['turn'] = 12
w['bal'] = 1
S = socsim.init(w, n=300)
socsim.save(S, '${npzPath}')
with open('${tempDir}/world_out.json', 'w') as f:
    json.dump(w, f)
`;
      execFileSync("python3", ["-c", pythonScript], {
        cwd: path.resolve(__dirname, ".."),
      });

      const worldBytes = readFileSync(path.join(tempDir, "world_out.json"));
      const npzBytes = readFileSync(npzPath);

      const report = inspectSave({
        saveId: "full-abm-v2",
        files: {
          "world.json": worldBytes,
          "abm_state.npz": npzBytes,
        },
      });

      expect(report.profile.ruleMode).toBe("bal");
      expect(report.profile.abmMode).toBe("active_v2");
      expect(report.profile.structuralCompatibility).toBe("compatible");
      expect(report.verdict).toBe("COMPATIBLE");
      expect(report.executionAllowed).toBe(false);
      expect(report.profile.abmDetails?.version).toBe(2);
      expect(report.profile.abmDetails?.n).toBe(300);
      expect(report.profile.abmDetails?.npzTurn).toBe(12);
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it("正例：v1 旧版 ABM 存档被识别为 active_v1_legacy 且第一切片转换阻断 (BLOCKED)", () => {
    // 构造 v1 存档：world.abm.v = 1
    const worldJson = JSON.stringify({
      turn: 3,
      bal: 0,
      prov: { 北直隶: { pop: 200 } },
      abm: { v: 1, n: 100, provs: ["北直隶", "浙江", "宣大"] },
    });
    const npz = createSyntheticNpz(3, 1, 38, 100);

    const report = inspectSave({
      saveId: "v1-legacy-save",
      files: {
        "world.json": worldJson,
        "abm_state.npz": npz,
      },
    });

    expect(report.profile.abmMode).toBe("active_v1_legacy");
    expect(report.profile.structuralCompatibility).toBe("needs_migration");
    expect(report.verdict).toBe("BLOCKED"); // 第一切片严禁自动执行改世界迁移，阻断
    expect(report.actionsRequired).toHaveLength(1);
    expect(report.actionsRequired[0]?.code).toBe("UPGRADE_ABM_V1_TO_V2");
    expect(report.executionAllowed).toBe(false); // 严禁第一切片签发执行令牌
  });

  it("分类诊断：缺失 (file_missing) - 声明开启但缺少 npz 文件", () => {
    const worldJson = JSON.stringify({
      turn: 5,
      prov: { 北直隶: { pop: 200 } },
      abm: { v: 2, n: 100, provs: ["北直隶", "浙江", "宣大"] },
    });

    const report = inspectSave({
      saveId: "missing-npz",
      files: {
        "world.json": worldJson,
      },
    });

    expect(report.profile.abmMode).toBe("file_missing");
    expect(report.profile.structuralCompatibility).toBe("corrupted");
    expect(report.verdict).toBe("BLOCKED");
    expect(report.unsupportedReasons.join(" ")).toContain("缺少必需的 abm_state.npz 文件");
  });

  it("分类诊断：孤立 (orphan_file) - 未开启 ABM 但残留 npz 文件，第一切片阻断改世界", () => {
    const worldJson = JSON.stringify({
      turn: 5,
      bal: 0,
      prov: { 北直隶: { pop: 200 } },
    });
    const npz = createSyntheticNpz(5, 2, 38, 100);

    const report = inspectSave({
      saveId: "orphan-npz",
      files: {
        "world.json": worldJson,
        "abm_state.npz": npz,
      },
    });

    expect(report.profile.abmMode).toBe("orphan_file");
    expect(report.profile.structuralCompatibility).toBe("needs_migration");
    expect(report.verdict).toBe("BLOCKED"); // 第一切片阻断改世界
    expect(report.actionsRequired).toContainEqual(
      expect.objectContaining({ code: "CLEANUP_ORPHAN_NPZ" })
    );
  });

  it("分类诊断：回合不符 (turn_mismatched) - world.turn != npz g_turn", () => {
    const worldJson = JSON.stringify({
      turn: 10,
      prov: { 北直隶: { pop: 200 } },
      abm: { v: 2, n: 100, provs: ["北直隶", "浙江", "宣大"] },
    });
    const npz = createSyntheticNpz(8, 2, 38, 100); // npz 为第 8 回合

    const report = inspectSave({
      saveId: "turn-mismatch",
      files: {
        "world.json": worldJson,
        "abm_state.npz": npz,
      },
    });

    expect(report.profile.abmMode).toBe("turn_mismatched");
    expect(report.profile.structuralCompatibility).toBe("corrupted");
    expect(report.verdict).toBe("BLOCKED");
    expect(report.unsupportedReasons.join(" ")).toContain("回合不符");
  });

  it("分类诊断：未来版本 (unsupported_version) - v=99 超前格式", () => {
    const worldJson = JSON.stringify({
      turn: 1,
      prov: { 北直隶: { pop: 200 } },
      abm: { v: 99, n: 100, provs: ["北直隶", "浙江", "宣大"] },
    });
    const npz = createSyntheticNpz(1, 99, 38, 100);

    const report = inspectSave({
      saveId: "future-abm",
      files: {
        "world.json": worldJson,
        "abm_state.npz": npz,
      },
    });

    expect(report.profile.abmMode).toBe("unsupported_version");
    expect(report.profile.structuralCompatibility).toBe("unsupported_future");
    expect(report.verdict).toBe("BLOCKED");
  });

  it("分类诊断：损坏 (corrupted) - 缺少必需的 world.json 或 JSON 损坏", () => {
    const report1 = inspectSave({
      saveId: "no-world",
      files: {},
    });
    expect(report1.profile.structuralCompatibility).toBe("corrupted");
    expect(report1.verdict).toBe("BLOCKED");

    const report2 = inspectSave({
      saveId: "bad-json",
      files: {
        "world.json": "{ broken json syntax ...",
      },
    });
    expect(report2.profile.structuralCompatibility).toBe("corrupted");
    expect(report2.verdict).toBe("BLOCKED");
  });

  it("分类诊断：资源超限 (resource_exceeded) - npz 尺寸超限", () => {
    const worldJson = JSON.stringify({
      turn: 1,
      prov: { 北直隶: { pop: 200 } },
      abm: { v: 2, n: 100, provs: ["北直隶", "浙江", "宣大"] },
    });
    const fakeHugeNpz = new Uint8Array(17 * 1024 * 1024); // 17MiB > 16MiB

    const report = inspectSave({
      saveId: "resource-exceeded",
      files: {
        "world.json": worldJson,
        "abm_state.npz": fakeHugeNpz,
      },
    });

    expect(report.profile.abmMode).toBe("resource_exceeded");
    expect(report.profile.structuralCompatibility).toBe("corrupted");
    expect(report.verdict).toBe("BLOCKED");
  });

  it("A1 审阅项：来源凭据严格验签，拒绝轻信伪造签名与不匹配的上下文", () => {
    const baseWorld = JSON.stringify({ turn: 1, bal: 0, prov: { 北直隶: { pop: 100 } } });

    // 1. untracked_legacy
    const repLegacy = inspectSave({
      saveId: "s1",
      files: { "world.json": baseWorld },
    });
    expect(repLegacy.profile.evidenceStatus).toBe("untracked_legacy");

    // 2. unverified_declared (外部声明但无签名绑定)
    const repDeclared = inspectSave({
      saveId: "s2",
      files: { "world.json": baseWorld },
      declaredRef: "v1.2.0",
    });
    expect(repDeclared.profile.evidenceStatus).toBe("unverified_declared");

    const forgedBinding: VersionBindingRecord = {
      schemaVersion: "v1",
      saveId: "s3",
      userId: "u1",
      originKind: "system_init",
      boundAtSaveVersion: 1,
      boundAtTurn: 1,
      priorDeclaredRef: null,
      artifactId: "forged",
      commitSha: "not-a-commit",
      pythonTreeDigest: "not-a-digest",
      tsAdapterId: "ts-v1",
      tsAdapterDigest: "digest-ts",
      configDigest: "digest-conf",
      boundStateDigest: "state-digest",
      signature: "forged",
    };

    // 3. 负例：无可信 verifier，即使非空 signature 也降级为 unverified_declared（A1 修复）
    const repForgedNoVerifier = inspectSave({
      saveId: "s3",
      userId: "u1",
      files: {
        "world.json": baseWorld,
        "system/version_binding.json": JSON.stringify(forgedBinding),
      },
    });
    expect(repForgedNoVerifier.profile.evidenceStatus).toBe("unverified_declared");

    // 4. 负例：saveId 与绑定记录不符
    const repMismatchSave = inspectSave({
      saveId: "different-save",
      userId: "u1",
      files: {
        "world.json": baseWorld,
        "system/version_binding.json": JSON.stringify(forgedBinding),
      },
      provenanceVerifier: () => true,
    });
    expect(repMismatchSave.profile.evidenceStatus).toBe("unverified_declared");

    // 5. 负例：userId 与绑定记录不符
    const repMismatchUser = inspectSave({
      saveId: "s3",
      userId: "different-user",
      files: {
        "world.json": baseWorld,
        "system/version_binding.json": JSON.stringify(forgedBinding),
      },
      provenanceVerifier: () => true,
    });
    expect(repMismatchUser.profile.evidenceStatus).toBe("unverified_declared");

    // 6. 负例：verifier 校验失败
    const repVerifierRejects = inspectSave({
      saveId: "s3",
      userId: "u1",
      files: {
        "world.json": baseWorld,
        "system/version_binding.json": JSON.stringify(forgedBinding),
      },
      provenanceVerifier: () => false,
    });
    expect(repVerifierRejects.profile.evidenceStatus).toBe("unverified_declared");

    // 7. 正例：经过可信边界核验通过的合法绑定
    const repVerified = inspectSave({
      saveId: "s3",
      userId: "u1",
      files: {
        "world.json": baseWorld,
        "system/version_binding.json": JSON.stringify(forgedBinding),
      },
      provenanceVerifier: (binding, ctx) =>
        binding.saveId === ctx.saveId && binding.userId === ctx.userId && binding.signature === "forged",
    });
    expect(repVerified.profile.evidenceStatus).toBe("verified_provenance");
  });

  it("A3 审阅项：全量 42 维 ABM 数组严格校验 shape 与 dtype", () => {
    const worldJson = JSON.stringify({
      turn: 10,
      bal: 1,
      prov: { 北直隶: { pop: 200 } },
      abm: { v: 2, n: 100, provs: ["北直隶", "浙江", "宣大"] },
    });

    // 1. bad_c_dtype: c_yield 被篡改为 int8
    const badCDtypeNpz = createSyntheticNpz(10, 2, 38, 100, {
      mutateCColDtype: { col: "yield", dtype: "|i1" },
    });
    const repBadCDtype = inspectSave({
      saveId: "bad-c-dtype",
      files: {
        "world.json": worldJson,
        "abm_state.npz": badCDtypeNpz,
      },
    });
    expect(repBadCDtype.profile.abmMode).toBe("schema_mismatch");
    expect(repBadCDtype.profile.structuralCompatibility).toBe("corrupted");
    expect(repBadCDtype.verdict).toBe("BLOCKED");

    // 2. bad_g_shape: g_due_hist 从 (3, 36) 展平成 (108,)
    const badGShapeNpz = createSyntheticNpz(10, 2, 38, 100, {
      mutateGShape: { key: "due_hist", shape: [108] },
    });
    const repBadGShape = inspectSave({
      saveId: "bad-g-shape",
      files: {
        "world.json": worldJson,
        "abm_state.npz": badGShapeNpz,
      },
    });
    expect(repBadGShape.profile.abmMode).toBe("schema_mismatch");
    expect(repBadGShape.profile.structuralCompatibility).toBe("corrupted");
    expect(repBadGShape.verdict).toBe("BLOCKED");

    // 3. empty_v2_stats: g_stats 维度为 (0,) 空数组
    const emptyStatsNpz = createSyntheticNpz(10, 2, 38, 100, {
      mutateGEmpty: "stats",
    });
    const repEmptyStats = inspectSave({
      saveId: "empty-stats",
      files: {
        "world.json": worldJson,
        "abm_state.npz": emptyStatsNpz,
      },
    });
    expect(repEmptyStats.profile.abmMode).toBe("schema_mismatch");
    expect(repEmptyStats.profile.structuralCompatibility).toBe("corrupted");
    expect(repEmptyStats.verdict).toBe("BLOCKED");
  });

  it("A4 审阅项：目标制品兼容性真实计算，不硬编码标签", () => {
    const worldJson = JSON.stringify({
      turn: 10,
      bal: 1,
      prov: { 北直隶: { pop: 200 } },
      abm: { v: 2, n: 100, provs: ["北直隶", "浙江", "宣大"] },
    });
    const npz = createSyntheticNpz(10, 2, 38, 100);

    // 1. 指定不存在的目标制品
    const repNotExist = inspectSave({
      saveId: "target-not-exist",
      files: {
        "world.json": worldJson,
        "abm_state.npz": npz,
      },
      targetArtifactId: "does-not-exist",
    });
    expect(repNotExist.verdict).toBe("BLOCKED");
    expect(repNotExist.profile.artifactResolvability).toBe("missing_artifact");

    // 2. 外部声明 declaredRef 但没有提供 manifest 映射
    const repNoManifest = inspectSave({
      saveId: "unmapped-ref",
      files: { "world.json": worldJson },
      declaredRef: "v1.2-s0-a2f4c0c",
    });
    expect(repNoManifest.profile.artifactResolvability).toBe("unmapped_ref");

    // 3. 目标制品能力不满足：声明 target 不支持 ABM v2
    const manifest: EngineManifest = {
      schemaVersion: "v1",
      currentArtifactId: "legacy-only-engine",
      artifacts: {
        "legacy-only-engine": {
          artifactId: "legacy-only-engine",
          commitSha: "abc",
          executionPath: "engines/v1",
          pythonFiles: {},
          pythonTreeDigest: "def",
          tsAdapter: { id: "ts-1", digest: "sha256:123" },
          configDigest: "sha256:456",
          dataFormatVersions: { worldSchema: 1, orgExtSchema: 1, abmSchema: 1 },
          status: "active",
          capabilities: {
            supportsBal: true,
            supportsLegacy: true,
            supportsOrgExt: true,
            supportsAbmV1: false,
            supportsAbmV2: false,
          },
        },
      },
    };

    const repTargetIncapable = inspectSave({
      saveId: "target-incapable",
      files: {
        "world.json": worldJson,
        "abm_state.npz": npz,
      },
      targetArtifactId: "legacy-only-engine",
      manifest,
    });
    expect(repTargetIncapable.profile.artifactResolvability).toBe("runtime_incompatible");
    expect(repTargetIncapable.verdict).toBe("BLOCKED");
  });

  it("A5 审阅项：世界结构缺失、非法回合及组织架构外键断裂校验", () => {
    // 1. 空 world.json {}
    const repEmptyWorld = inspectSave({
      saveId: "empty-world",
      files: { "world.json": "{}" },
    });
    expect(repEmptyWorld.profile.structuralCompatibility).toBe("corrupted");
    expect(repEmptyWorld.verdict).toBe("BLOCKED");

    // 2. 非法回合 turn 为字符串
    const repInvalidTurnStr = inspectSave({
      saveId: "invalid-turn-str",
      files: { "world.json": JSON.stringify({ turn: "invalid", bal: 1, prov: { 北直隶: {} } }) },
    });
    expect(repInvalidTurnStr.profile.structuralCompatibility).toBe("corrupted");
    expect(repInvalidTurnStr.verdict).toBe("BLOCKED");

    // 3. 非法回合 turn 为负数
    const repNegativeTurn = inspectSave({
      saveId: "negative-turn",
      files: { "world.json": JSON.stringify({ turn: -10, bal: 1, prov: { 北直隶: {} } }) },
    });
    expect(repNegativeTurn.profile.structuralCompatibility).toBe("corrupted");
    expect(repNegativeTurn.verdict).toBe("BLOCKED");

    // 4. 组织架构外键断裂：岗位 unitId 不存在
    const seed = seedOrgExt("org-fk-break", [{ name: "张三", post: "主事", org: "户部" }]);
    const brokenOrgExt = JSON.parse(JSON.stringify(seed.ext));
    expect(brokenOrgExt.positions.length).toBeGreaterThan(0);
    brokenOrgExt.positions[0].unitId = "missing-unit-id";

    const repBrokenOrg = inspectSave({
      saveId: "broken-org",
      files: {
        "world.json": JSON.stringify({
          turn: 5,
          bal: 1,
          prov: { 北直隶: {} },
          org_ext: brokenOrgExt,
        }),
      },
    });
    expect(repBrokenOrg.profile.orgMode).toBe("corrupted");
    expect(repBrokenOrg.profile.structuralCompatibility).toBe("corrupted");
    expect(repBrokenOrg.verdict).toBe("BLOCKED");
  });

  it("备份对完整性诊断：检测开启社会模拟却缺少对应 npz 备份的不完整备份对", () => {
    const worldJson = JSON.stringify({ turn: 10, bal: 0, prov: { 北直隶: {} } });
    const backupWorldWithAbm = JSON.stringify({
      turn: 9,
      prov: { 北直隶: {} },
      abm: { v: 2, n: 100, provs: ["北直隶", "浙江", "宣大"] },
    });

    const report = inspectSave({
      saveId: "backup-test",
      files: {
        "world.json": worldJson,
        "backups/world-turn9.json": backupWorldWithAbm,
        // 刻意缺少 "backups/world-turn9.npz"
      },
    });

    expect(report.profile.warnings.some((w) => w.includes("缺少配对的 backups/world-turn9.npz"))).toBe(true);
  });

  it("硬性约束：输入字节 100% 恒等不变证明（Input Bytes Invariance）", () => {
    const worldContent = JSON.stringify({
      turn: 20,
      bal: 1,
      prov: { 北直隶: { pop: 200 } },
      abm: { v: 2, n: 100, provs: ["北直隶", "浙江", "宣大"] },
    });
    const originalWorldBuf = Buffer.from(worldContent, "utf8");
    const worldCopy = Buffer.from(originalWorldBuf);

    const npzBuf = createSyntheticNpz(20, 2, 38, 100);
    const npzCopy = Buffer.from(npzBuf);

    const files = {
      "world.json": originalWorldBuf,
      "abm_state.npz": npzBuf,
    };

    const report = inspectSave({
      saveId: "immutability-check",
      files,
    });

    expect(report.verdict).toBe("COMPATIBLE");

    // 逐字节验证输入对象内容未发生任何变更
    expect(Buffer.compare(originalWorldBuf, worldCopy)).toBe(0);
    expect(Buffer.compare(npzBuf, npzCopy)).toBe(0);
  });
});
