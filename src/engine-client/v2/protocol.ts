import { createHash } from "node:crypto";

/** state_delta_v2 的冻结协议标识。未知标识必须拒绝，不能退回 v1。 */
export const STATE_DELTA_V2_PROTOCOL = "state_delta_v2" as const;

/** state_delta_v2 只读 status 的双侧显式能力标识。 */
export const STATE_DELTA_V2_STATUS_CAPABILITY = "state_delta_v2.status_read" as const;

export const STATE_DELTA_V2_UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export const STATE_DELTA_V2_LIMITS = Object.freeze({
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
} as const);

export const STATE_DELTA_V2_ERROR_STATUS = Object.freeze({
  UNKNOWN_PROTOCOL: 400,
  INVALID_REQUEST: 400,
  MISSING_CHUNK: 400,
  SHA_MISMATCH: 400,
  LENGTH_MISMATCH: 400,
  UNAUTHORIZED: 401,
  LIMIT_EXCEEDED: 413,
  GENERATION_CONFLICT: 409,
  IDEMPOTENCY_CONFLICT: 409,
  SESSION_STATE_CONFLICT: 409,
  CAPABILITY_UNSUPPORTED: 409,
  INVALID_BINDING: 409,
  READ_ONLY_VIOLATION: 422,
  ATTEMPT_DEADLINE: 504,
  ENGINE_FAILED: 502,
  SESSION_EXPIRED: 410,
  TOMBSTONE_REPLAY: 410,
  SESSION_UNKNOWN: 404,
  CAPACITY_BUSY: 429,
  FORBIDDEN: 404,
} as const);

export type StateDeltaV2ErrorCode = keyof typeof STATE_DELTA_V2_ERROR_STATUS;
export type StateDeltaV2Status =
  | "prepared"
  | "running"
  | "staged"
  | "failed"
  | "completed"
  | "conflict"
  | "expired"
  | "tombstone";

export interface StateDeltaV2StatusResponse {
  protocol: typeof STATE_DELTA_V2_PROTOCOL;
  sessionId: string;
  status: StateDeltaV2Status;
  generation: number;
  sealedVersion: string;
  artifactId: string;
  inputManifestSha256: string;
  inputSha256: string;
  inputBytes: number;
  inputChunkCount: number;
  deadlineAt: string;
  expiresAt: string;
}

export interface StateDeltaV2ErrorResponse {
  protocol: typeof STATE_DELTA_V2_PROTOCOL;
  error: {
    code: StateDeltaV2ErrorCode;
    message: string;
    retryable: false;
  };
}

export class StateDeltaV2Error extends Error {
  readonly status: number;

  constructor(readonly code: StateDeltaV2ErrorCode, message: string = code) {
    super(message);
    this.name = "StateDeltaV2Error";
    this.status = STATE_DELTA_V2_ERROR_STATUS[code];
  }
}

/** 验证协议版本，未知或缺失值按封闭策略拒绝。 */
export function assertStateDeltaV2Protocol(value: unknown): asserts value is typeof STATE_DELTA_V2_PROTOCOL {
  if (value !== STATE_DELTA_V2_PROTOCOL) {
    throw new StateDeltaV2Error("UNKNOWN_PROTOCOL", "未知 state_delta_v2 协议，拒绝处理");
  }
}

/** 按未压缩 UTF-8 JSON 正文计长；恰好 3,000,000 字节也拒绝。 */
export function assertHttpJsonBodyWithinLimit(value: unknown | string | Uint8Array): number {
  let bytes: number;
  if (typeof value === "string") bytes = Buffer.byteLength(value, "utf8");
  else if (value instanceof Uint8Array) bytes = value.byteLength;
  else {
    const encoded = JSON.stringify(value);
    if (encoded === undefined) throw new StateDeltaV2Error("INVALID_REQUEST", "HTTP 正文不是可编码 JSON");
    bytes = Buffer.byteLength(encoded, "utf8");
  }
  if (bytes >= STATE_DELTA_V2_LIMITS.httpJsonBodyBytesExclusive) {
    throw new StateDeltaV2Error("LIMIT_EXCEEDED", "HTTP JSON 正文达到或超过硬上限");
  }
  return bytes;
}

/** JSON 编码后的响应必须套用与请求相同的严格 HTTP 字节门。 */
export function serializeStateDeltaV2Json(value: unknown): Buffer {
  const encoded = JSON.stringify(value);
  if (encoded === undefined) throw new StateDeltaV2Error("INVALID_REQUEST", "响应不是可编码 JSON");
  const body = Buffer.from(encoded, "utf8");
  if (body.byteLength >= STATE_DELTA_V2_LIMITS.httpJsonBodyBytesExclusive) {
    throw new StateDeltaV2Error("LIMIT_EXCEEDED", "HTTP JSON 响应达到或超过硬上限");
  }
  return body;
}

/** 控制面元数据也按 UTF-8 编码后限制在 16 KiB 内。 */
export function assertStateDeltaV2MetadataWithinLimit(value: unknown): number {
  const encoded = JSON.stringify(value);
  if (encoded === undefined) throw new StateDeltaV2Error("INVALID_REQUEST", "元数据不是可编码 JSON");
  const bytes = Buffer.byteLength(encoded, "utf8");
  if (bytes > STATE_DELTA_V2_LIMITS.metadataBytesInclusive) {
    throw new StateDeltaV2Error("LIMIT_EXCEEDED", "会话元数据超过 16 KiB");
  }
  return bytes;
}

export function sha256Hex(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

export function emptySha256Hex(): string {
  return sha256Hex(Buffer.alloc(0));
}

/** 校验 UUID 字段格式，防止畸形标识穿透到数据库层。 */
export function assertStateDeltaV2Uuid(value: unknown, fieldName: string): asserts value is string {
  if (typeof value !== "string" || !STATE_DELTA_V2_UUID_RE.test(value)) {
    throw new StateDeltaV2Error("INVALID_REQUEST", `${fieldName} 必须是合法 UUID`);
  }
}
