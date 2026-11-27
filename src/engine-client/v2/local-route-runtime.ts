import { timingSafeEqual } from "node:crypto";
import fs from "node:fs";

import { isProduction } from "@/auth/env";
import { getDb } from "@/db";
import { apiUser } from "@/lib/api";
import { newInternalErrorId } from "@/lib/api-error";
import { ambientSecrets, redactLog } from "@/lib/redact";
import type { ProvenanceVerifier, VersionBindingRecord } from "@/lib/versioning/schema";

import { createStateDeltaV2DeadlineBudget } from "./budget";
import {
  assertLoopbackHttpsUrl,
  createAuthenticatedTlsReadOnlyStatusTransport,
} from "./host-auth";
import { assertLoopbackTestDatabaseUrl } from "./local-test-adapter";
import {
  STATE_DELTA_V2_ERROR_STATUS,
  STATE_DELTA_V2_LIMITS,
  STATE_DELTA_V2_PROTOCOL,
  STATE_DELTA_V2_STATUS_CAPABILITY,
  StateDeltaV2Error,
  assertStateDeltaV2Protocol,
  assertStateDeltaV2Uuid,
  serializeStateDeltaV2Json,
  type StateDeltaV2ErrorCode,
} from "./protocol";
import { parseProvenanceKeyring, type ProvenanceKeyring } from "./provenance";
import {
  createRemoteReadOnlyStatusTransport,
  parseRemoteHostClientConfig,
  type RemoteHostClientConfig,
} from "./remote-host-transport";
import { createReadOnlyStatusService } from "./status-service";

const DEFAULT_ALLOWED_ARTIFACT_IDS = [
  "v1.5-j1-aa0f6fa",
  "v1.5.1-evlog-9b72bec",
] as const;
const ALLOWED_RETRY_KEYS = new Set(["protocol", "expectedGeneration"]);

export type V2StatusRoutesMode = "off" | "opt_in";

const PUBLIC_ERROR_MESSAGES: Readonly<Record<StateDeltaV2ErrorCode, string>> = {
  UNKNOWN_PROTOCOL: "不支持的只读协议版本",
  INVALID_REQUEST: "只读请求参数不合法",
  MISSING_CHUNK: "只读传输分片缺失",
  SHA_MISMATCH: "只读传输内容校验不一致",
  LENGTH_MISMATCH: "只读传输长度校验不一致",
  UNAUTHORIZED: "只读请求或宿主凭据未授权",
  LIMIT_EXCEEDED: "只读请求或响应超出体积上限",
  GENERATION_CONFLICT: "只读会话代次冲突",
  IDEMPOTENCY_CONFLICT: "只读请求幂等键冲突",
  SESSION_STATE_CONFLICT: "只读会话当前状态不允许该操作",
  CAPABILITY_UNSUPPORTED: "当前制品或宿主不支持只读 status",
  INVALID_BINDING: "存档版本绑定或可信来源授权无效",
  READ_ONLY_VIOLATION: "检测到违反只读不变量的行为",
  ATTEMPT_DEADLINE: "只读请求超过单调时间预算",
  ENGINE_FAILED: "只读引擎或内部服务处理失败",
  SESSION_EXPIRED: "只读会话已过期",
  TOMBSTONE_REPLAY: "只读会话已过保留期并封存墓碑",
  SESSION_UNKNOWN: "只读会话不存在",
  CAPACITY_BUSY: "只读暂存容量或并发会话已满",
  FORBIDDEN: "无权访问目标存档或只读会话",
};

export interface LocalProvenanceGrant {
  userId: string;
  saveId: string;
  signature: string;
  artifactId?: string;
  revoked?: boolean;
}

export interface LocalReadOnlyRouteConfig {
  databaseUrl: string;
  hostBaseUrl: string;
  caCertPem: string;
  peerId: string;
  serviceToken: string;
  provenanceKeyring: ProvenanceKeyring;
  artifactCapabilities: Readonly<Record<string, readonly string[]>>;
  hostCapabilities: readonly string[];
  budgetLimits?: { candidateMs: number };
}

export interface RemoteReadOnlyRouteConfig {
  databaseUrl: string;
  remoteHostConfig: RemoteHostClientConfig;
  provenanceKeyring: ProvenanceKeyring;
  artifactCapabilities: Readonly<Record<string, readonly string[]>>;
  hostCapabilities: readonly string[];
  budgetLimits?: { candidateMs: number };
}

export type ResolvedV2StatusRouteConfig =
  | ({ kind: "local" } & LocalReadOnlyRouteConfig)
  | ({ kind: "remote" } & RemoteReadOnlyRouteConfig);

function safeDigestEqual(a: string, b: string): boolean {
  const bufA = Buffer.from(a, "utf8");
  const bufB = Buffer.from(b, "utf8");
  if (bufA.byteLength !== bufB.byteLength) return false;
  return timingSafeEqual(bufA, bufB);
}

function notFoundResponse(): Response {
  return new Response(JSON.stringify({ error: "Not Found" }), {
    status: 404,
    headers: {
      "content-type": "application/json; charset=utf-8",
      "cache-control": "no-store",
    },
  });
}

function jsonV2Response(status: number, payload: unknown): Response {
  const body = serializeStateDeltaV2Json(payload);
  return new Response(new Uint8Array(body), {
    status,
    headers: {
      "content-type": "application/json; charset=utf-8",
      "cache-control": "no-store",
    },
  });
}

/** 对外响应仅包含冻结 V2 错误码、固定公开文案与不可重试标识，绝不回传内部错误细节。 */
export function toPublicV2ErrorResponse(
  error: unknown,
  area: string,
  secretsToScrub: readonly string[] = [],
): Response {
  if (error instanceof StateDeltaV2Error) {
    const code = error.code;
    const status = STATE_DELTA_V2_ERROR_STATUS[code];
    return jsonV2Response(status, {
      protocol: STATE_DELTA_V2_PROTOCOL,
      error: {
        code,
        message: PUBLIC_ERROR_MESSAGES[code],
        retryable: false,
      },
    });
  }

  const errorId = newInternalErrorId();
  console.error(`[api-error][${area}][${errorId}] ${redactLog(error, [...ambientSecrets(), ...secretsToScrub])}`);
  return jsonV2Response(STATE_DELTA_V2_ERROR_STATUS.ENGINE_FAILED, {
    protocol: STATE_DELTA_V2_PROTOCOL,
    error: {
      code: "ENGINE_FAILED",
      message: PUBLIC_ERROR_MESSAGES.ENGINE_FAILED,
      retryable: false,
    },
  });
}

function isDeployedRuntime(env: NodeJS.ProcessEnv): boolean {
  if (isProduction()) return true;
  if ((env.VERCEL ?? "").trim().length > 0) return true;
  if ((env.VERCEL_ENV ?? "").trim().length > 0) return true;
  if ((env.VERCEL_URL ?? "").trim().length > 0) return true;
  if ((env.VERCEL_PROJECT_ID ?? "").trim().length > 0) return true;
  if ((env.VERCEL_GIT_COMMIT_SHA ?? "").trim().length > 0) return true;
  if ((env.NEXT_PUBLIC_VERCEL_ENV ?? "").trim().length > 0) return true;
  return false;
}

function parseArtifactCapabilities(env: NodeJS.ProcessEnv): Readonly<Record<string, readonly string[]>> | null {
  const raw = (env.XCHAO_V2_LOCAL_ALLOWED_ARTIFACTS ?? DEFAULT_ALLOWED_ARTIFACT_IDS.join(",")).trim();
  if (raw.length === 0) return null;
  const ids = raw
    .split(",")
    .map((item) => item.trim())
    .filter((item) => item.length > 0);
  if (ids.length === 0) return null;
  const out: Record<string, readonly string[]> = {};
  for (const id of ids) {
    out[id] = [STATE_DELTA_V2_STATUS_CAPABILITY];
  }
  return out;
}

function parseLocalBudgetLimits(env: NodeJS.ProcessEnv): { candidateMs: number } | undefined | null {
  const raw = (env.XCHAO_V2_LOCAL_BUDGET_MS ?? "").trim();
  if (raw.length === 0) return undefined;
  if (!/^\d+$/.test(raw)) return null;
  const ms = Number(raw);
  if (!Number.isSafeInteger(ms) || ms <= 0 || ms > STATE_DELTA_V2_LIMITS.candidateEndToEndMs) {
    return null;
  }
  return { candidateMs: ms };
}

function readLocalCaCertPem(env: NodeJS.ProcessEnv): string | null {
  const inlinePem = (env.XCHAO_V2_LOCAL_HOST_CA_CERT_PEM ?? "").trim();
  if (inlinePem.length > 0) return inlinePem;
  const certFile = (env.XCHAO_V2_LOCAL_HOST_CA_CERT_FILE ?? "").trim();
  if (certFile.length === 0) return null;
  try {
    const content = fs.readFileSync(certFile, "utf8").trim();
    return content.length > 0 ? content : null;
  } catch {
    return null;
  }
}

function parseAllowedArtifactList(
  rawValue: string | undefined,
): Readonly<Record<string, readonly string[]>> | null {
  const raw = (rawValue ?? DEFAULT_ALLOWED_ARTIFACT_IDS.join(",")).trim();
  if (raw.length === 0) return null;
  const ids = raw
    .split(",")
    .map((item) => item.trim())
    .filter((item) => item.length > 0);
  if (ids.length === 0) return null;
  const out: Record<string, readonly string[]> = {};
  for (const id of ids) {
    out[id] = [STATE_DELTA_V2_STATUS_CAPABILITY];
  }
  return out;
}

function parseBudgetLimitValue(rawValue: string | undefined): { candidateMs: number } | undefined | null {
  const raw = (rawValue ?? "").trim();
  if (raw.length === 0) return undefined;
  if (!/^\d+$/.test(raw)) return null;
  const ms = Number(raw);
  if (!Number.isSafeInteger(ms) || ms <= 0 || ms > STATE_DELTA_V2_LIMITS.candidateEndToEndMs) {
    return null;
  }
  return { candidateMs: ms };
}

/** 解析生产路由模式开关：仅精确匹配 `opt_in` 为开启，缺省或任何未知值一律 Fail-Closed 视为 `off`。 */
export function parseV2StatusRoutesMode(
  env: Readonly<Record<string, string | undefined>> = process.env,
): V2StatusRoutesMode {
  return env.XCHAO_V2_STATUS_ROUTES_MODE === "opt_in" ? "opt_in" : "off";
}

/**
 * 本机隔离配置闸门：
 * 仅当未开启显式生产模式开关、显式启用本机开关、非部署/生产/预览运行态、已配置访问口令与会话密钥、
 * 有效持久来源 keyring 且本机测试 PG 与回环宿主齐备时开放；任一不满足均在读请求体、连库或构造宿主前返回 null。
 */
export function resolveLocalReadOnlyRouteConfig(
  env: NodeJS.ProcessEnv = process.env,
): LocalReadOnlyRouteConfig | null {
  const rawMode = env.XCHAO_V2_STATUS_ROUTES_MODE;
  if (typeof rawMode === "string" && rawMode.trim().length > 0) {
    return null;
  }
  if (env.XCHAO_V2_LOCAL_STATUS_ROUTES !== "1") return null;
  if (isDeployedRuntime(env)) return null;

  // 须已配置站内访问口令与会话密钥，禁止无口令回落开启。
  if ((env.APP_PASSWORD ?? "").trim().length === 0) return null;
  if ((env.APP_SECRET ?? "").trim().length === 0) return null;

  const rawDatabaseUrl = env.DATABASE_URL ?? "";
  const databaseUrl = rawDatabaseUrl.trim();
  if (databaseUrl.length === 0 || rawDatabaseUrl !== databaseUrl) return null;
  try {
    assertLoopbackTestDatabaseUrl(databaseUrl, env);
  } catch {
    return null;
  }

  const hostBaseUrl = (env.XCHAO_V2_LOCAL_HOST_BASE_URL ?? "").trim();
  if (hostBaseUrl.length === 0) return null;
  try {
    assertLoopbackHttpsUrl(hostBaseUrl);
  } catch {
    return null;
  }

  const peerId = (env.XCHAO_V2_LOCAL_HOST_PEER_ID ?? "").trim();
  const serviceToken = (env.XCHAO_V2_LOCAL_HOST_SERVICE_TOKEN ?? "").trim();
  if (peerId.length === 0 || serviceToken.length === 0) return null;

  const caCertPem = readLocalCaCertPem(env);
  if (!caCertPem) return null;

  let provenanceKeyring: ProvenanceKeyring | null;
  try {
    provenanceKeyring = parseProvenanceKeyring(env);
  } catch {
    return null;
  }
  if (!provenanceKeyring) return null;

  const artifactCapabilities = parseArtifactCapabilities(env);
  if (!artifactCapabilities) return null;

  const budgetLimits = parseLocalBudgetLimits(env);
  if (budgetLimits === null) return null;

  return {
    databaseUrl,
    hostBaseUrl,
    caCertPem,
    peerId,
    serviceToken,
    provenanceKeyring,
    artifactCapabilities,
    hostCapabilities: [STATE_DELTA_V2_STATUS_CAPABILITY],
    ...(budgetLimits ? { budgetLimits } : {}),
  };
}

/**
 * 生产受控灰度配置闸门（`XCHAO_V2_STATUS_ROUTES_MODE=opt_in`）：
 * 仅当站内口令/会话密钥、PG 连接串、持久来源 keyring 与远端 HTTPS 宿主配置全部合法且无凭据复用时开放；
 * 缺任一项或任一校验失败均在读请求体、连库与连宿主前返回 null（由路由统一返回 404）。
 */
export function resolveOptInRemoteReadOnlyRouteConfig(
  env: Readonly<Record<string, string | undefined>> = process.env,
): RemoteReadOnlyRouteConfig | null {
  if (parseV2StatusRoutesMode(env) !== "opt_in") return null;

  if ((env.APP_PASSWORD ?? "").trim().length === 0) return null;
  if ((env.APP_SECRET ?? "").trim().length === 0) return null;

  const rawDatabaseUrl = env.DATABASE_URL ?? "";
  const databaseUrl = rawDatabaseUrl.trim();
  if (databaseUrl.length === 0 || rawDatabaseUrl !== databaseUrl) return null;
  try {
    const dbParsed = new URL(databaseUrl);
    if (dbParsed.protocol !== "postgres:" && dbParsed.protocol !== "postgresql:") {
      return null;
    }
  } catch {
    return null;
  }

  let provenanceKeyring: ProvenanceKeyring | null;
  try {
    provenanceKeyring = parseProvenanceKeyring(env);
  } catch {
    return null;
  }
  if (!provenanceKeyring) return null;

  let remoteHostConfig: RemoteHostClientConfig;
  try {
    remoteHostConfig = parseRemoteHostClientConfig(env);
  } catch {
    return null;
  }

  const artifactCapabilities = parseAllowedArtifactList(env.XCHAO_V2_ALLOWED_ARTIFACTS);
  if (!artifactCapabilities) return null;

  const budgetLimits = parseBudgetLimitValue(env.XCHAO_V2_BUDGET_MS);
  if (budgetLimits === null) return null;

  return {
    databaseUrl,
    remoteHostConfig,
    provenanceKeyring,
    artifactCapabilities,
    hostCapabilities: [...remoteHostConfig.hostCapabilities],
    ...(budgetLimits ? { budgetLimits } : {}),
  };
}

/** 统一解析三条只读 V2 路由运行时配置：优先响应显式生产灰度开关，其次保留本机隔离调试模式，其余全 404。 */
export function resolveV2StatusRouteConfig(
  env: NodeJS.ProcessEnv = process.env,
): ResolvedV2StatusRouteConfig | null {
  const rawMode = env.XCHAO_V2_STATUS_ROUTES_MODE;
  if (typeof rawMode === "string" && rawMode.length > 0) {
    if (rawMode === "opt_in") {
      const remote = resolveOptInRemoteReadOnlyRouteConfig(env);
      return remote ? { kind: "remote", ...remote } : null;
    }
    return null;
  }

  const local = resolveLocalReadOnlyRouteConfig(env);
  return local ? { kind: "local", ...local } : null;
}

/**
 * 本机受信测试启动器注入的实时可信来源验证器：
 * 每次校验（执行、显式换代、提交锁内）均直接从磁盘重读当前授权状态，绝不缓存旧授权快照。
 */
export function createLocalProvenanceVerifier(provenanceFilePath: string): ProvenanceVerifier {
  return (record: VersionBindingRecord, ctx): boolean => {
    if (typeof record.signature !== "string" || record.signature.length === 0) {
      return false;
    }
    if (record.saveId !== ctx.saveId || record.userId !== ctx.userId) {
      return false;
    }

    let raw: string;
    try {
      raw = fs.readFileSync(provenanceFilePath, "utf8");
    } catch {
      return false;
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      return false;
    }

    const grants =
      parsed && typeof parsed === "object" && !Array.isArray(parsed)
        ? (parsed as { grants?: unknown }).grants
        : null;
    if (!Array.isArray(grants)) {
      return false;
    }

    for (const item of grants) {
      if (!item || typeof item !== "object" || Array.isArray(item)) continue;
      const grant = item as Partial<LocalProvenanceGrant>;
      if (grant.revoked === true) continue;
      if (grant.userId !== ctx.userId || grant.saveId !== ctx.saveId) continue;
      if (typeof grant.signature !== "string" || grant.signature.length === 0) continue;
      if (grant.artifactId !== undefined && grant.artifactId !== record.artifactId) continue;
      if (safeDigestEqual(grant.signature, record.signature)) {
        return true;
      }
    }
    return false;
  };
}

/** 在同一单调截止与 < 3,000,000 B 未压缩 UTF-8 字节上限内读取并解析外层 JSON 请求体。 */
export async function readBoundedV2JsonBody(
  request: Request,
  deadlineMonotonicMs: number,
  monotonicNow: () => number = () => performance.now(),
): Promise<unknown> {
  const contentLengthHeader = request.headers.get("content-length");
  if (contentLengthHeader !== null && contentLengthHeader.trim().length > 0) {
    const trimmedLength = contentLengthHeader.trim();
    if (!/^\d+$/.test(trimmedLength)) {
      throw new StateDeltaV2Error("INVALID_REQUEST", "HTTP Content-Length 头无效");
    }
    if (Number(trimmedLength) >= STATE_DELTA_V2_LIMITS.httpJsonBodyBytesExclusive) {
      throw new StateDeltaV2Error("LIMIT_EXCEEDED", "HTTP 请求 JSON 正文达到或超过 3,000,000 B 上限");
    }
  }

  if (monotonicNow() >= deadlineMonotonicMs) {
    throw new StateDeltaV2Error("ATTEMPT_DEADLINE", "HTTP 路由收包前已超过单调总预算");
  }
  if (!request.body) {
    throw new StateDeltaV2Error("INVALID_REQUEST", "请求体不能为空，须为 JSON 对象");
  }

  const reader = request.body.getReader();
  const chunks: Buffer[] = [];
  let totalBytes = 0;

  try {
    while (true) {
      const remainingMs = deadlineMonotonicMs - monotonicNow();
      if (remainingMs <= 0) {
        await reader.cancel().catch(() => {});
        throw new StateDeltaV2Error("ATTEMPT_DEADLINE", "HTTP 路由收包超过单调总预算");
      }

      let timeoutId: ReturnType<typeof setTimeout> | undefined;
      const timeoutPromise = new Promise<never>((_resolve, reject) => {
        timeoutId = setTimeout(() => {
          void reader.cancel().catch(() => {});
          reject(new StateDeltaV2Error("ATTEMPT_DEADLINE", "HTTP 路由收包超过单调总预算"));
        }, Math.max(1, Math.ceil(remainingMs)));
      });

      const readResult = await Promise.race([reader.read(), timeoutPromise]).finally(() => {
        if (timeoutId !== undefined) clearTimeout(timeoutId);
      });

      if (monotonicNow() >= deadlineMonotonicMs) {
        await reader.cancel().catch(() => {});
        throw new StateDeltaV2Error("ATTEMPT_DEADLINE", "HTTP 路由收包达到单调总预算");
      }

      if (readResult.done) break;
      const chunk = Buffer.from(readResult.value);
      totalBytes += chunk.byteLength;
      if (totalBytes >= STATE_DELTA_V2_LIMITS.httpJsonBodyBytesExclusive) {
        await reader.cancel().catch(() => {});
        throw new StateDeltaV2Error("LIMIT_EXCEEDED", "HTTP 请求 JSON 正文达到或超过 3,000,000 B 上限");
      }
      chunks.push(chunk);
    }
  } catch (error) {
    if (error instanceof StateDeltaV2Error) throw error;
    throw new StateDeltaV2Error("INVALID_REQUEST", "HTTP 请求体读取失败");
  }

  if (totalBytes === 0) {
    throw new StateDeltaV2Error("INVALID_REQUEST", "请求体不能为空，须为 JSON 对象");
  }

  const rawBody = Buffer.concat(chunks);
  try {
    const text = new TextDecoder("utf-8", { fatal: true }).decode(rawBody).trim();
    if (!text) {
      throw new StateDeltaV2Error("INVALID_REQUEST", "请求体不能为空，须为 JSON 对象");
    }
    const parsed = JSON.parse(text) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      throw new StateDeltaV2Error("INVALID_REQUEST", "请求体必须是 JSON 对象");
    }
    return parsed;
  } catch (error) {
    if (error instanceof StateDeltaV2Error) throw error;
    throw new StateDeltaV2Error("INVALID_REQUEST", "请求体不是合法的 UTF-8 JSON");
  }
}

function buildStatusService(config: ResolvedV2StatusRouteConfig) {
  const transport =
    config.kind === "remote"
      ? createRemoteReadOnlyStatusTransport(config.remoteHostConfig)
      : createAuthenticatedTlsReadOnlyStatusTransport({
          baseUrl: config.hostBaseUrl,
          caCertPem: config.caCertPem,
          peerId: config.peerId,
          serviceToken: config.serviceToken,
          hostCapabilities: config.hostCapabilities,
        });
  return createReadOnlyStatusService({
    db: getDb(),
    transport,
    artifactCapabilities: config.artifactCapabilities,
    provenanceKeyring: config.provenanceKeyring,
    ...(config.budgetLimits ? { budgetLimits: config.budgetLimits } : {}),
  });
}

function routeSecretsToScrub(config: ResolvedV2StatusRouteConfig): string[] {
  const serviceToken =
    config.kind === "remote" ? config.remoteHostConfig.serviceToken : config.serviceToken;
  const out = [
    serviceToken,
    config.databaseUrl,
    config.provenanceKeyring.primary.secretBytes.toString("utf8"),
  ];
  if (config.provenanceKeyring.prev) {
    out.push(config.provenanceKeyring.prev.secretBytes.toString("utf8"));
  }
  return out;
}

function parseRetryBody(rawBody: unknown): { expectedGeneration: number } {
  if (!rawBody || typeof rawBody !== "object" || Array.isArray(rawBody)) {
    throw new StateDeltaV2Error("INVALID_REQUEST", "请求体必须是 JSON 对象");
  }
  const rec = rawBody as Record<string, unknown>;
  for (const key of Object.keys(rec)) {
    if (!ALLOWED_RETRY_KEYS.has(key)) {
      throw new StateDeltaV2Error("INVALID_REQUEST", "重试请求包含未允许字段");
    }
  }
  assertStateDeltaV2Protocol(rec.protocol);
  if (typeof rec.expectedGeneration !== "number" || !Number.isInteger(rec.expectedGeneration)) {
    throw new StateDeltaV2Error("INVALID_REQUEST", "expectedGeneration 必须是整数");
  }
  return { expectedGeneration: rec.expectedGeneration };
}

/** 候选路由 1：POST /api/saves/:id/status */
export async function handleLocalV2StatusPost(request: Request, saveId: string): Promise<Response> {
  const auth = await apiUser();
  if ("response" in auth) return auth.response;

  const config = resolveV2StatusRouteConfig();
  if (!config) return notFoundResponse();

  const budget = createStateDeltaV2DeadlineBudget(performance.now(), config.budgetLimits);
  try {
    const body = await readBoundedV2JsonBody(request, budget.deadlineMonotonicMs);
    assertStateDeltaV2Uuid(saveId, "saveId");

    const record = body as Record<string, unknown>;
    if ("saveId" in record && record.saveId !== saveId) {
      // 若包含非法未知字段或错误协议，仍先交给服务校验；一致后再校验路径与正文绑定。
      if (
        Object.keys(record).every((k) => k === "protocol" || k === "saveId" || k === "requestKey") &&
        record.protocol === STATE_DELTA_V2_PROTOCOL
      ) {
        assertStateDeltaV2Uuid(record.saveId, "saveId");
        throw new StateDeltaV2Error("INVALID_REQUEST", "路径存档标识与请求体 saveId 不一致");
      }
    }

    const service = buildStatusService(config);
    const result = await service.executeReadOnlyStatus(
      { userId: auth.user.id },
      body,
      { deadlineMonotonicMs: budget.deadlineMonotonicMs },
    );
    return jsonV2Response(200, result);
  } catch (error) {
    return toPublicV2ErrorResponse(error, "POST /api/saves/[id]/status", routeSecretsToScrub(config));
  }
}

/** 候选路由 2：GET /api/status-sessions/:sessionId */
export async function handleLocalV2StatusSessionGet(_request: Request, sessionId: string): Promise<Response> {
  const auth = await apiUser();
  if ("response" in auth) return auth.response;

  const config = resolveV2StatusRouteConfig();
  if (!config) return notFoundResponse();

  const budget = createStateDeltaV2DeadlineBudget(performance.now(), config.budgetLimits);
  try {
    assertStateDeltaV2Uuid(sessionId, "sessionId");
    const service = buildStatusService(config);
    const view = await service.getStatusSession(
      { userId: auth.user.id },
      sessionId,
      { deadlineMonotonicMs: budget.deadlineMonotonicMs },
    );
    return jsonV2Response(200, view);
  } catch (error) {
    return toPublicV2ErrorResponse(error, "GET /api/status-sessions/[sessionId]", routeSecretsToScrub(config));
  }
}

/** 候选路由 3：POST /api/status-sessions/:sessionId/retry */
export async function handleLocalV2StatusSessionRetry(request: Request, sessionId: string): Promise<Response> {
  const auth = await apiUser();
  if ("response" in auth) return auth.response;

  const config = resolveV2StatusRouteConfig();
  if (!config) return notFoundResponse();

  const budget = createStateDeltaV2DeadlineBudget(performance.now(), config.budgetLimits);
  try {
    const body = await readBoundedV2JsonBody(request, budget.deadlineMonotonicMs);
    assertStateDeltaV2Uuid(sessionId, "sessionId");
    const parsed = parseRetryBody(body);

    const service = buildStatusService(config);
    const result = await service.retryStatusSession(
      { userId: auth.user.id },
      { sessionId, expectedGeneration: parsed.expectedGeneration },
      { deadlineMonotonicMs: budget.deadlineMonotonicMs },
    );
    return jsonV2Response(200, result);
  } catch (error) {
    return toPublicV2ErrorResponse(
      error,
      "POST /api/status-sessions/[sessionId]/retry",
      routeSecretsToScrub(config),
    );
  }
}
