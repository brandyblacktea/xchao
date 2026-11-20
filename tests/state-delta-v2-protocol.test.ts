import { describe, expect, it } from "vitest";

import {
  assertStateDeltaV2MetadataWithinLimit,
  assertStateDeltaV2Protocol,
  assertHttpJsonBodyWithinLimit,
  serializeStateDeltaV2Json,
  STATE_DELTA_V2_ERROR_STATUS,
  STATE_DELTA_V2_LIMITS,
  STATE_DELTA_V2_PROTOCOL,
  StateDeltaV2Error,
} from "@/engine-client/v2/protocol";
import {
  assertStateDeltaV2SessionTotals,
  reassembleStateDeltaV2Body,
  splitStateDeltaV2Body,
  type StateDeltaV2Chunk,
} from "@/engine-client/v2/chunks";
import {
  assertStateDeltaV2DirectoryUnchanged,
  sealStateDeltaV2Directory,
} from "@/engine-client/v2/directory";
import {
  createStateDeltaV2DeadlineBudget,
  remainingStateDeltaV2BudgetMs,
} from "@/engine-client/v2/budget";
import { sha256Hex } from "@/engine-client/v2/protocol";

function 捕获协议错误(run: () => unknown): StateDeltaV2Error {
  try {
    run();
  } catch (error) {
    if (error instanceof StateDeltaV2Error) return error;
    throw error;
  }
  throw new Error("预期协议校验拒绝，但调用成功");
}

function 构造精确长度JSON(长度: number): { x: string } {
  const overhead = Buffer.byteLength('{"x":""}', "utf8");
  return { x: "x".repeat(长度 - overhead) };
}

describe("state_delta_v2 协议与分片上限", () => {
  it("导出冻结协议、错误码和全部硬上限", () => {
    expect(STATE_DELTA_V2_PROTOCOL).toBe("state_delta_v2");
    expect(STATE_DELTA_V2_LIMITS).toEqual({
      httpJsonBodyBytesExclusive: 3_000_000,
      chunkBytesInclusive: 1_572_864,
      chunksPerDirectionInclusive: 43,
      logicalBytesPerDirectionInclusive: 67_108_864,
      chunksPerSessionInclusive: 86,
      logicalBytesPerSessionInclusive: 134_217_728,
      filesPerDirectionInclusive: 4_096,
      metadataBytesInclusive: 16_384,
      stagingBytesGlobalInclusive: 268_435_456,
      reserveBytesPerSession: 134_217_728,
      rowsIncludingTombstonesInclusive: 128,
      absoluteTtlMs: 300_000,
      tombstoneRetentionMs: 86_400_000,
      candidateEndToEndMs: 40_000,
      serviceUpperBoundMs: 55_000,
      platformUpperBoundMs: 60_000,
    });
    expect(STATE_DELTA_V2_ERROR_STATUS.LIMIT_EXCEEDED).toBe(413);
    expect(STATE_DELTA_V2_ERROR_STATUS.GENERATION_CONFLICT).toBe(409);
    expect(STATE_DELTA_V2_ERROR_STATUS.SESSION_EXPIRED).toBe(410);
    expect(STATE_DELTA_V2_ERROR_STATUS.TOMBSTONE_REPLAY).toBe(410);
    expect(STATE_DELTA_V2_ERROR_STATUS.MISSING_CHUNK).toBe(400);
    expect(STATE_DELTA_V2_ERROR_STATUS.SHA_MISMATCH).toBe(400);
  });

  it("未知协议和 v1 协议均按拒绝策略拦截", () => {
    expect(() => assertStateDeltaV2Protocol("state_delta_v2")).not.toThrow();
    expect(捕获协议错误(() => assertStateDeltaV2Protocol("state_delta_v3")).code).toBe("UNKNOWN_PROTOCOL");
    expect(捕获协议错误(() => assertStateDeltaV2Protocol("state_delta_v1")).status).toBe(400);
    expect(捕获协议错误(() => assertStateDeltaV2Protocol(undefined)).code).toBe("UNKNOWN_PROTOCOL");
  });

  it("HTTP JSON 正文 2,999,999 字节通过而 3,000,000 字节拒绝", () => {
    expect(assertHttpJsonBodyWithinLimit(构造精确长度JSON(2_999_999))).toBe(2_999_999);
    expect(assertHttpJsonBodyWithinLimit(Buffer.alloc(2_999_999))).toBe(2_999_999);
    const error = 捕获协议错误(() => assertHttpJsonBodyWithinLimit(构造精确长度JSON(3_000_000)));
    expect(error.code).toBe("LIMIT_EXCEEDED");
    expect(error.status).toBe(413);
    expect(捕获协议错误(() => assertHttpJsonBodyWithinLimit(Buffer.alloc(3_000_000))).status).toBe(413);
    expect(捕获协议错误(() => serializeStateDeltaV2Json({ response: "x".repeat(3_000_000) })).status).toBe(413);
  });

  it("单片允许 1.5 MiB，超过 1 字节拒绝", () => {
    const limit = Buffer.alloc(STATE_DELTA_V2_LIMITS.chunkBytesInclusive);
    const validChunk = { index: 0, rawLength: limit.length, sha256: sha256Hex(limit), data: limit };
    expect(reassembleStateDeltaV2Body([validChunk], { byteLength: limit.length, sha256: sha256Hex(limit) }).length).toBe(limit.length);
    const over = Buffer.alloc(STATE_DELTA_V2_LIMITS.chunkBytesInclusive + 1);
    const invalidChunk = { index: 0, rawLength: over.length, sha256: sha256Hex(over), data: over };
    expect(捕获协议错误(() => reassembleStateDeltaV2Body([invalidChunk], { byteLength: over.length, sha256: sha256Hex(over) })).status).toBe(413);
  });

  it("单方向允许 43 片和 64 MiB，超片数或超字节拒绝", () => {
    const body = Buffer.alloc(STATE_DELTA_V2_LIMITS.logicalBytesPerDirectionInclusive);
    const packed = splitStateDeltaV2Body(body);
    expect(packed.chunks).toHaveLength(43);
    expect(packed.chunks.at(-1)?.rawLength).toBe(1_048_576);
    expect(reassembleStateDeltaV2Body(packed.chunks, packed).equals(body)).toBe(true);
    expect(捕获协议错误(() => splitStateDeltaV2Body(Buffer.alloc(STATE_DELTA_V2_LIMITS.logicalBytesPerDirectionInclusive + 1))).status).toBe(413);
    expect(捕获协议错误(() => assertStateDeltaV2SessionTotals([{ chunks: 44, bytes: 1 }])).status).toBe(413);
    expect(捕获协议错误(() => assertStateDeltaV2SessionTotals([{ chunks: 43, bytes: 64 * 1024 * 1024 + 1 }])).status).toBe(413);
  });

  it("会话合计允许 86 片和 128 MiB，超限拒绝", () => {
    expect(() => assertStateDeltaV2SessionTotals([
      { chunks: 43, bytes: 64 * 1024 * 1024 },
      { chunks: 43, bytes: 64 * 1024 * 1024 },
    ])).not.toThrow();
    expect(捕获协议错误(() => assertStateDeltaV2SessionTotals([
      { chunks: 43, bytes: 64 * 1024 * 1024 },
      { chunks: 44, bytes: 64 * 1024 * 1024 },
    ])).status).toBe(413);
    expect(捕获协议错误(() => assertStateDeltaV2SessionTotals([
      { chunks: 43, bytes: 64 * 1024 * 1024 },
      { chunks: 43, bytes: 64 * 1024 * 1024 + 1 },
    ])).status).toBe(413);
  });

  it("单方向文件允许 4,096 个，超过 1 个拒绝", () => {
    const within = Object.fromEntries(Array.from({ length: 4_096 }, (_, i) => [`f/${i}`, Buffer.alloc(0)]));
    expect(sealStateDeltaV2Directory(within).fullDirectoryFiles).toHaveLength(4_096);
    const over = { ...within, "f/4096": Buffer.alloc(0) };
    expect(捕获协议错误(() => sealStateDeltaV2Directory(over)).status).toBe(413);
  });

  it("元数据允许 16 KiB，超过 1 字节拒绝", () => {
    expect(assertStateDeltaV2MetadataWithinLimit(构造精确长度JSON(16_384))).toBe(16_384);
    expect(捕获协议错误(() => assertStateDeltaV2MetadataWithinLimit(构造精确长度JSON(16_385))).status).toBe(413);
  });

  it("片级与整包 SHA、长度、顺序、重片和缺片均被核验", () => {
    const packed = splitStateDeltaV2Body(Buffer.from("甲乙丙丁"));
    const base = packed.chunks[0]!;
    expect(reassembleStateDeltaV2Body(packed.chunks, packed).toString()).toBe("甲乙丙丁");
    const badSha = { ...base, sha256: "0".repeat(64) };
    expect(捕获协议错误(() => reassembleStateDeltaV2Body([badSha], packed)).code).toBe("SHA_MISMATCH");
    const badLength = { ...base, rawLength: base.rawLength + 1 };
    expect(捕获协议错误(() => reassembleStateDeltaV2Body([badLength], packed)).code).toBe("LENGTH_MISMATCH");
    expect(捕获协议错误(() => reassembleStateDeltaV2Body([], packed)).code).toBe("MISSING_CHUNK");
    const two = splitStateDeltaV2Body(Buffer.alloc(STATE_DELTA_V2_LIMITS.chunkBytesInclusive + 1));
    expect(捕获协议错误(() => reassembleStateDeltaV2Body([...two.chunks].reverse(), two)).code).toBe("MISSING_CHUNK");
    const duplicate: StateDeltaV2Chunk[] = [two.chunks[0]!, { ...two.chunks[0]! }];
    expect(捕获协议错误(() => reassembleStateDeltaV2Body(duplicate, two)).code).toBe("INVALID_REQUEST");
    expect(捕获协议错误(() => reassembleStateDeltaV2Body(two.chunks, { ...two, sha256: sha256Hex(Buffer.from("bad")) })).code).toBe("SHA_MISMATCH");
  });

  it("五类旧 v1 超限场景按记录体量完成确定性分片往返", () => {
    const samples = [
      { name: "S3a2", request: 2_258_849, response: 3_026_633 },
      { name: "S3b", request: 2_305_005, response: 3_072_789 },
      { name: "S5", request: 2_258_841, response: 4_905_980 },
      { name: "S6d", request: 3_130_140, response: 23_435 },
      { name: "S8", request: 3_450_686, response: 4_218_469 },
    ];
    for (const sample of samples) {
      for (const [direction, length] of [["请求", sample.request], ["响应", sample.response]] as const) {
        const source = Buffer.alloc(length, sample.name.charCodeAt(1));
        const packed = splitStateDeltaV2Body(source);
        expect(packed.chunks.length, `${sample.name}${direction}分片数`).toBeLessThanOrEqual(43);
        expect(reassembleStateDeltaV2Body(packed.chunks, packed).equals(source)).toBe(true);
      }
    }
  });
});

describe("state_delta_v2 目录封存与预算", () => {
  it("宿主只回传原样选中文件，未发送归档不构成删除", () => {
    const directory = {
      "world.json": Buffer.from("世界"),
      "system/version_binding.json": Buffer.from("绑定"),
      "epoch_hwm.json": Buffer.from("高水位"),
      "observations/unsubmitted.jsonl": Buffer.from("未送观察"),
      "backups/world-20261101-t2.json": Buffer.from("旧备份"),
      "backups/world-20261102-t3.json": Buffer.from("最新备份"),
      "backups/world-20261102-t3.npz": Buffer.from("配套"),
      "events/arch-001.jsonl": Buffer.from("归档"),
      "portraits/person.png": Buffer.from("立绘"),
    };
    const seal = sealStateDeltaV2Directory(directory);
    expect(seal.selectedPaths).toContain("world.json");
    expect(seal.selectedPaths).toContain("epoch_hwm.json");
    expect(seal.selectedPaths).toContain("observations/unsubmitted.jsonl");
    expect(seal.selectedPaths).not.toContain("system/version_binding.json");
    expect(seal.selectedPaths).not.toContain("backups/world-20261101-t2.json");
    expect(seal.selectedPaths).not.toContain("events/arch-001.jsonl");
    expect(seal.selectedPaths).not.toContain("portraits/person.png");
    expect(seal.latestBackup).toEqual({ jsonPath: "backups/world-20261102-t3.json", npzPath: "backups/world-20261102-t3.npz" });
    expect(seal.fullDirectoryFiles.map((file) => file.path)).toContain("system/version_binding.json");
    expect(seal.fullDirectoryFiles.map((file) => file.path)).toContain("events/arch-001.jsonl");
    const returnedSelection: Record<string, Buffer> = Object.fromEntries(
      seal.selectedPaths.map((path) => [path, (directory as Record<string, Buffer>)[path]!]),
    );
    // 未发送的 events/backups/system/ 不属于宿主回传集，也不代表存档被删除。
    expect(() => assertStateDeltaV2DirectoryUnchanged(seal, returnedSelection)).not.toThrow();
    const missingSelected = { ...returnedSelection };
    delete missingSelected[seal.selectedPaths[0]!];
    expect(捕获协议错误(() => assertStateDeltaV2DirectoryUnchanged(seal, missingSelected)).status).toBe(400);
    const changedSelected = { ...returnedSelection, [seal.selectedPaths[0]!]: Buffer.from("被修改的选中文件") };
    expect(捕获协议错误(() => assertStateDeltaV2DirectoryUnchanged(seal, changedSelected)).code).toBe("SHA_MISMATCH");
    const extraUnsent = { ...returnedSelection, "events/arch-001.jsonl": directory["events/arch-001.jsonl"] };
    expect(捕获协议错误(() => assertStateDeltaV2DirectoryUnchanged(seal, extraUnsent)).status).toBe(400);
  });

  it("绝对预算固定使用候选端到端 40 秒，余量只递减", () => {
    const budget = createStateDeltaV2DeadlineBudget(1_000);
    expect(budget.deadlineMonotonicMs).toBe(41_000);
    expect(remainingStateDeltaV2BudgetMs(budget, 21_000)).toBe(20_000);
    expect(remainingStateDeltaV2BudgetMs(budget, 41_000)).toBe(0);
    expect(createStateDeltaV2DeadlineBudget(1, { candidateMs: 58_000 }).budgetMs).toBe(55_000);
    expect(createStateDeltaV2DeadlineBudget(1, { candidateMs: 58_000, serviceMs: 59_000 }).budgetMs).toBe(58_000);
  });
});
