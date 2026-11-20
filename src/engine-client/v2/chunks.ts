import {
  STATE_DELTA_V2_LIMITS,
  StateDeltaV2Error,
  sha256Hex,
  type StateDeltaV2ErrorCode,
} from "./protocol";

export interface StateDeltaV2Chunk {
  index: number;
  rawLength: number;
  sha256: string;
  data: Buffer;
}

export interface StateDeltaV2ChunkedBody {
  chunks: StateDeltaV2Chunk[];
  byteLength: number;
  sha256: string;
}

/** 将正文按固定片长切分，结果不受运行环境或调用顺序影响。 */
export function splitStateDeltaV2Body(body: Uint8Array): StateDeltaV2ChunkedBody {
  const bytes = Buffer.from(body);
  if (bytes.length > STATE_DELTA_V2_LIMITS.logicalBytesPerDirectionInclusive) {
    throw new StateDeltaV2Error("LIMIT_EXCEEDED", "单方向逻辑正文超限");
  }
  const count = Math.max(1, Math.ceil(bytes.length / STATE_DELTA_V2_LIMITS.chunkBytesInclusive));
  if (count > STATE_DELTA_V2_LIMITS.chunksPerDirectionInclusive) {
    throw new StateDeltaV2Error("LIMIT_EXCEEDED", "单方向分片数超限");
  }
  const chunks = Array.from({ length: count }, (_, index) => {
    const start = index * STATE_DELTA_V2_LIMITS.chunkBytesInclusive;
    const data = bytes.subarray(start, Math.min(bytes.length, start + STATE_DELTA_V2_LIMITS.chunkBytesInclusive));
    return { index, rawLength: data.length, sha256: sha256Hex(data), data: Buffer.from(data) };
  });
  return { chunks, byteLength: bytes.length, sha256: sha256Hex(bytes) };
}

/** 校验有序、连续且无重复片，再校验片级及整包长度和 SHA-256。 */
export function reassembleStateDeltaV2Body(
  chunks: readonly StateDeltaV2Chunk[],
  expected: { byteLength: number; sha256: string },
): Buffer {
  if (chunks.length === 0) throw new StateDeltaV2Error("MISSING_CHUNK", "缺少正文分片");
  if (chunks.length > STATE_DELTA_V2_LIMITS.chunksPerDirectionInclusive) {
    throw new StateDeltaV2Error("LIMIT_EXCEEDED", "单方向分片数超限");
  }
  const ordered = [...chunks];
  const seen = new Set<number>();
  for (let i = 0; i < ordered.length; i += 1) {
    const chunk = ordered[i]!;
    if (seen.has(chunk.index)) throw new StateDeltaV2Error("INVALID_REQUEST", "重复分片索引");
    seen.add(chunk.index);
    if (chunk.index !== i) throw new StateDeltaV2Error("MISSING_CHUNK", "分片缺失或索引不连续");
    if (chunk.rawLength !== chunk.data.length) throw new StateDeltaV2Error("LENGTH_MISMATCH", "分片长度不符");
    if (chunk.data.length > STATE_DELTA_V2_LIMITS.chunkBytesInclusive) {
      throw new StateDeltaV2Error("LIMIT_EXCEEDED", "单片正文超限");
    }
    if (sha256Hex(chunk.data) !== chunk.sha256) throw new StateDeltaV2Error("SHA_MISMATCH", "分片 SHA-256 不符");
  }
  const body = Buffer.concat(ordered.map((chunk) => chunk.data));
  if (body.length > STATE_DELTA_V2_LIMITS.logicalBytesPerDirectionInclusive) {
    throw new StateDeltaV2Error("LIMIT_EXCEEDED", "单方向逻辑正文超限");
  }
  if (body.length !== expected.byteLength) throw new StateDeltaV2Error("LENGTH_MISMATCH", "整包长度不符");
  if (sha256Hex(body) !== expected.sha256) throw new StateDeltaV2Error("SHA_MISMATCH", "整包 SHA-256 不符");
  return body;
}

/** 同会话两个方向合并计量并套用 session 级硬上限。 */
export function assertStateDeltaV2SessionTotals(
  directions: readonly { chunks: number; bytes: number }[],
): void {
  for (const direction of directions) {
    if (
      direction.chunks > STATE_DELTA_V2_LIMITS.chunksPerDirectionInclusive ||
      direction.bytes > STATE_DELTA_V2_LIMITS.logicalBytesPerDirectionInclusive
    ) throw new StateDeltaV2Error("LIMIT_EXCEEDED", "单方向分片或逻辑正文超限");
  }
  const chunks = directions.reduce((total, item) => total + item.chunks, 0);
  const bytes = directions.reduce((total, item) => total + item.bytes, 0);
  if (
    chunks > STATE_DELTA_V2_LIMITS.chunksPerSessionInclusive ||
    bytes > STATE_DELTA_V2_LIMITS.logicalBytesPerSessionInclusive
  ) {
    throw new StateDeltaV2Error("LIMIT_EXCEEDED", "会话分片或逻辑正文总量超限");
  }
}
