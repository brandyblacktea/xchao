import { execFileSync, spawn } from "node:child_process";
import { randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import https from "node:https";
import os from "node:os";
import path from "node:path";

import {
  getEngineManifest,
  resolveArtifactExecution,
  verifyArtifactTreeDigest,
} from "@/lib/versioning/manifest";
import type { EngineManifest } from "@/lib/versioning/schema";

import { engineChildEnv } from "../child-env";
import type { DirMap } from "../dir";
import { reassembleStateDeltaV2Body, splitStateDeltaV2Body } from "./chunks";
import {
  decodeStateDeltaV2SealedPayload,
  encodeStateDeltaV2Manifest,
  encodeStateDeltaV2SealedPayload,
} from "./codec";
import {
  runFrozenStatusProcess,
  type LocalTestHostFaults,
  type LocalTestHostStats,
} from "./frozen-runner";
import {
  STATE_DELTA_V2_LIMITS,
  STATE_DELTA_V2_PROTOCOL,
  STATE_DELTA_V2_STATUS_CAPABILITY,
  StateDeltaV2Error,
  assertHttpJsonBodyWithinLimit,
  assertStateDeltaV2Protocol,
  assertStateDeltaV2Uuid,
  serializeStateDeltaV2Json,
  sha256Hex,
  type StateDeltaV2ErrorCode,
} from "./protocol";
import type { StateDeltaV2FileManifestEntry } from "./staging";
import type {
  ReadOnlyStatusHostTransport,
  ReadOnlyStatusTransportChunk,
  ReadOnlyStatusTransportInput,
  ReadOnlyStatusTransportOutput,
} from "./status-service";

export const DEFAULT_HOST_MAX_CONCURRENT_JOBS = 4;
export const DEFAULT_HOST_MAX_MEMORY_BYTES = 128 * 1024 * 1024;
export const HOST_SENSITIVE_ENV_ALLOWLIST: ReadonlySet<string> = new Set([
  "V2_HOST_SERVICE_TOKEN_SHA256",
  "V2_HOST_SERVICE_TOKEN_PREV_SHA256",
]);

const SHA256_HEX_64_RE = /^[0-9a-f]{64}$/i;

export class HostConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "HostConfigError";
  }
}

export class HostCapacityBusyError extends StateDeltaV2Error {
  override readonly status = 503;

  constructor(message: string) {
    super("CAPACITY_BUSY", message);
    this.name = "HostCapacityBusyError";
  }
}

export type HostOperationUsage = "input:upload" | "job:execute" | "output:read" | "job:cleanup";

export interface EphemeralLoopbackTlsMaterial {
  caCertPem: string;
  serverCertPem: string;
  serverKeyPem: string;
}

export interface HostAuditEntry {
  atIso: string;
  method: string;
  route: string;
  status: number;
  outcome: "ok" | "rejected";
  errorCode?: StateDeltaV2ErrorCode;
  peerId?: string;
  sessionId?: string;
  userId?: string;
  saveId?: string;
  sealedVersion?: string;
  artifactId?: string;
  generation?: number;
  usage?: HostOperationUsage | "service:create_job" | "service:diag";
  jobId?: string;
  requestBytes?: number;
  responseBytes?: number;
}

export interface AuthenticatedHostOptions {
  /** 本次启动使用的服务端 TLS 证书与私钥；仅显式声明代理终止 TLS 时允许为 null。 */
  tls: { serverCertPem: string; serverKeyPem: string } | null;
  /** 允许建立作业的唯一对端标识与主/备随机调用方凭据的 SHA-256 摘要。 */
  peerId: string;
  serviceTokenSha256: string;
  serviceTokenPrevSha256?: string;
  /** 仅托管平台边缘终止 TLS 时允许容器中监听明文 HTTP（默认 false，Fail-Closed）。 */
  allowPlainHttpBehindProxy?: boolean;
  /** 监听地址与端口（本机回环默认 127.0.0.1:0；容器服务可传 0.0.0.0:$PORT）。 */
  listenHost?: string;
  listenPort?: number;
  /** 有界并发作业与总分片内存上限（默认 4 作业 / 128 MiB）。 */
  maxConcurrentJobs?: number;
  maxMemoryBytes?: number;
  /** 结构化审计回调（只含元信息，绝不含凭据明文或存档正文）。 */
  onAuditLog?: (entry: HostAuditEntry) => void;
  /** 宿主显式允许的制品标识列表与能力映射（不修改 engine_manifest.json）。 */
  allowedArtifactIds: readonly string[];
  artifactCapabilities: Readonly<Record<string, readonly string[]>>;
  hostCapabilities?: readonly string[];
  /** 仅归本次宿主启动使用的隔离临时工作根目录。 */
  workRootDir?: string;
  pythonBin?: string;
  rootDir?: string;
  manifest?: EngineManifest;
  /** 单次执行绝对预算上限（默认取 40,000 ms，绝不超过冻结上限）。 */
  maxAttemptMs?: number;
  /** 操作凭据有效期上限（默认 40,000 ms，与单调预算双取紧）。 */
  opTokenTtlMs?: number;
  monotonicNow?: () => number;
  faults?: LocalTestHostFaults;
}

export interface AuthenticatedReadOnlyStatusHost {
  readonly baseUrl: string;
  readonly workRootDir: string;
  readonly hostCapabilities: readonly string[];
  setFaults(faults: LocalTestHostFaults): void;
  getStats(): LocalTestHostStats;
  getAuditLogs(): readonly HostAuditEntry[];
  getJobInputChunkCount(jobId: string): number;
  waitForActiveBodyRead(kind: "input" | "execute"): Promise<void>;
  close(): Promise<void>;
}

interface ScopedOperationTokenRecord {
  tokenSha256: string;
  usage: HostOperationUsage;
  jobId: string;
  sessionId: string;
  userId: string;
  saveId: string;
  sealedVersion: string;
  artifactId: string;
  generation: number;
  expiresAtMonotonicMs: number;
  revokedByGeneration: boolean;
}

interface AuthenticatedJobState {
  id: string;
  sessionId: string;
  userId: string;
  saveId: string;
  sealedVersion: string;
  generation: number;
  artifactId: string;
  artifactDir: string;
  inputChunkCount: number;
  reservedInputBytes: number;
  inputManifestSha256: string;
  inputManifest: StateDeltaV2FileManifestEntry[];
  deadlineMonotonicMs: number;
  inputChunks: Map<number, { index: number; rawLength: number; sha256: string; data: Buffer }>;
  outputChunks: Map<number, { index: number; rawLength: number; sha256: string; data: Buffer }>;
  inFlightExecution: Promise<Record<string, unknown>> | null;
  completedExecutePayload: Record<string, unknown> | null;
  issuedTokens: {
    inputUpload: string;
    execute: string;
    outputRead: string;
    cleanup: string;
  };
}

const ALLOWED_JOB_CREATE_KEYS = new Set([
  "protocol",
  "capability",
  "sessionId",
  "userId",
  "saveId",
  "sealedVersion",
  "generation",
  "artifactId",
  "inputChunkCount",
  "inputManifestSha256",
  "inputManifest",
  "remainingBudgetMs",
]);

const ALLOWED_CHUNK_PUT_KEYS = new Set(["protocol", "index", "byteLength", "sha256", "bodyBase64"]);
const ALLOWED_EXECUTE_KEYS = new Set(["protocol", "timeoutMs"]);

/** 宿主进程允许保留的最小环境白名单：绝不包含任何数据库连接串、应用密钥或 LLM 凭据。 */
const HOST_ENV_WHITELIST = [
  "PATH",
  "HOME",
  "TMPDIR",
  "TEMP",
  "TMP",
  "LANG",
  "LC_ALL",
  "LC_CTYPE",
  "PYTHONNOUSERSITE",
  "PYTHONUTF8",
  "PYTHONIOENCODING",
  "XCHAO_PYTHON_BIN",
  "PYTHON_BIN",
  "VIRTUAL_ENV",
  "LD_LIBRARY_PATH",
] as const;

const SUSPICIOUS_HOST_ENV_RE =
  /(DATABASE|DB_|POSTGRES|PGHOST|PGPORT|PGUSER|PGPASSWORD|PGDATABASE|SECRET|TOKEN|API_KEY|PASSWORD|CREDENTIAL|LLM|OPENAI|ANTHROPIC|VERCEL)/i;

const TLS_CERT_REJECTION_CODES = new Set([
  "UNABLE_TO_VERIFY_LEAF_SIGNATURE",
  "DEPTH_ZERO_SELF_SIGNED_CERT",
  "SELF_SIGNED_CERT_IN_CHAIN",
  "CERT_HAS_EXPIRED",
  "CERT_NOT_YET_VALID",
  "CERT_REVOKED",
  "ERR_TLS_CERT_ALTNAME_INVALID",
  "UNABLE_TO_GET_ISSUER_CERT",
  "UNABLE_TO_GET_ISSUER_CERT_LOCALLY",
  "INVALID_PURPOSE",
]);

function safeTextEqual(a: string, b: string): boolean {
  const bufA = Buffer.from(a, "utf8");
  const bufB = Buffer.from(b, "utf8");
  if (bufA.length !== bufB.length) return false;
  return timingSafeEqual(bufA, bufB);
}

/** 校验并规范化 64 位 SHA-256 十六进制摘要（拒绝空串、首尾空白或非法字符）。 */
export function normalizeHostTokenSha256(raw: string, varName: string): string {
  if (raw.length === 0 || raw.trim() !== raw || !SHA256_HEX_64_RE.test(raw)) {
    throw new HostConfigError(`${varName} 必须是 64 位十六进制 SHA-256 摘要且不可包含空白`);
  }
  return raw.toLowerCase();
}

/** 解析宿主主备双服务凭据 SHA-256 摘要：非法格式或主备重名一律 Fail-Closed 拒绝。 */
export function parseHostServiceTokenDigests(
  env: Readonly<Record<string, string | undefined>> = process.env,
): { primarySha256: string; prevSha256: string | null } {
  const rawPrimary = env.V2_HOST_SERVICE_TOKEN_SHA256;
  if (typeof rawPrimary !== "string" || rawPrimary.length === 0) {
    throw new HostConfigError("缺少宿主服务凭据摘要 V2_HOST_SERVICE_TOKEN_SHA256");
  }
  const primarySha256 = normalizeHostTokenSha256(rawPrimary, "V2_HOST_SERVICE_TOKEN_SHA256");

  const rawPrev = env.V2_HOST_SERVICE_TOKEN_PREV_SHA256;
  if (rawPrev === undefined || rawPrev === "") {
    return { primarySha256, prevSha256: null };
  }
  const prevSha256 = normalizeHostTokenSha256(rawPrev, "V2_HOST_SERVICE_TOKEN_PREV_SHA256");
  if (safeTextEqual(primarySha256, prevSha256)) {
    throw new HostConfigError(
      "V2_HOST_SERVICE_TOKEN_PREV_SHA256 不可与主摘要 V2_HOST_SERVICE_TOKEN_SHA256 相同",
    );
  }
  return { primarySha256, prevSha256 };
}

/** 构造仅包含运行 Python 冻结制品所需最小白名单变量的宿主子进程环境（绝对剔除 DB 连接与密钥）。 */
export function buildSanitizedHostEnv(source: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {
    NODE_ENV: source.NODE_ENV ?? "test",
    PYTHONNOUSERSITE: "1",
    PYTHONUTF8: "1",
    PYTHONIOENCODING: "utf-8",
  };
  for (const key of HOST_ENV_WHITELIST) {
    const val = source[key];
    if (typeof val === "string" && val.length > 0) {
      env[key] = val;
    }
  }
  return env;
}

/** 检测环境字典中是否混入数据库或业务敏感变量名，支持显式放行白名单。 */
export function findSensitiveEnvKeys(
  env: Readonly<Record<string, string | undefined>>,
  allowedKeys?: ReadonlySet<string>,
): string[] {
  return Object.keys(env).filter(
    (key) => !allowedKeys?.has(key) && SUSPICIOUS_HOST_ENV_RE.test(key) && env[key] !== undefined,
  );
}

/** 生成随机高熵不透明凭据（可用于服务凭据与操作凭据）。 */
export function generateOpaqueCredential(): string {
  return randomBytes(32).toString("base64url");
}

/** 生成仅当次测试使用的真实自签 CA 与绑死 127.0.0.1/localhost SAN 的宿主服务端 TLS 证书。 */
export function generateEphemeralLoopbackTlsMaterial(): EphemeralLoopbackTlsMaterial {
  const certDir = fs.mkdtempSync(path.join(os.tmpdir(), "xchao-v2-tls-"));
  try {
    const caKeyPath = path.join(certDir, "ca.key.pem");
    const caCertPath = path.join(certDir, "ca.cert.pem");
    const caExtPath = path.join(certDir, "ca.ext.cnf");
    const srvKeyPath = path.join(certDir, "srv.key.pem");
    const srvCsrPath = path.join(certDir, "srv.csr.pem");
    const srvCertPath = path.join(certDir, "srv.cert.pem");
    const srvExtPath = path.join(certDir, "srv.ext.cnf");

    fs.writeFileSync(
      caExtPath,
      [
        "[v3_ca]",
        "basicConstraints = critical,CA:TRUE,pathlen:0",
        "keyUsage = critical,keyCertSign,cRLSign",
        "subjectKeyIdentifier = hash",
      ].join("\n"),
      "utf8",
    );
    fs.writeFileSync(
      srvExtPath,
      [
        "[v3_srv]",
        "basicConstraints = critical,CA:FALSE",
        "keyUsage = critical,digitalSignature,keyEncipherment",
        "extendedKeyUsage = serverAuth",
        "subjectAltName = IP:127.0.0.1,DNS:localhost",
      ].join("\n"),
      "utf8",
    );

    execFileSync(
      "openssl",
      [
        "req",
        "-x509",
        "-newkey",
        "ec",
        "-pkeyopt",
        "ec_paramgen_curve:P-256",
        "-nodes",
        "-days",
        "1",
        "-subj",
        `/CN=xchao-v2-ephemeral-ca-${randomUUID().slice(0, 8)}`,
        "-keyout",
        caKeyPath,
        "-out",
        caCertPath,
        "-config",
        caExtPath,
        "-extensions",
        "v3_ca",
      ],
      { stdio: "pipe" },
    );

    execFileSync(
      "openssl",
      [
        "req",
        "-newkey",
        "ec",
        "-pkeyopt",
        "ec_paramgen_curve:P-256",
        "-nodes",
        "-subj",
        "/CN=127.0.0.1",
        "-keyout",
        srvKeyPath,
        "-out",
        srvCsrPath,
      ],
      { stdio: "pipe" },
    );

    execFileSync(
      "openssl",
      [
        "x509",
        "-req",
        "-in",
        srvCsrPath,
        "-CA",
        caCertPath,
        "-CAkey",
        caKeyPath,
        "-CAcreateserial",
        "-out",
        srvCertPath,
        "-days",
        "1",
        "-extfile",
        srvExtPath,
        "-extensions",
        "v3_srv",
      ],
      { stdio: "pipe" },
    );

    return {
      caCertPem: fs.readFileSync(caCertPath, "utf8"),
      serverCertPem: fs.readFileSync(srvCertPath, "utf8"),
      serverKeyPem: fs.readFileSync(srvKeyPath, "utf8"),
    };
  } finally {
    fs.rmSync(certDir, { recursive: true, force: true });
  }
}

/** 校验固定回环 HTTPS 连接目标：拒绝 http://、非 127.0.0.1 主机、URL 凭据与自定义路径。 */
export function assertLoopbackHttpsUrl(rawUrl: string): URL {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new StateDeltaV2Error("INVALID_REQUEST", "只读宿主 TLS 目标 URL 格式无效");
  }
  if (
    parsed.protocol !== "https:" ||
    parsed.hostname !== "127.0.0.1" ||
    !parsed.port ||
    parsed.username !== "" ||
    parsed.password !== "" ||
    (parsed.pathname !== "/" && parsed.pathname !== "") ||
    parsed.search !== "" ||
    parsed.hash !== ""
  ) {
    throw new StateDeltaV2Error(
      "INVALID_REQUEST",
      `只读宿主传输仅允许固定回环 https://127.0.0.1:<port>，拒绝目标：${rawUrl}`,
    );
  }
  return parsed;
}

function defaultPythonBin(): string {
  return process.env.XCHAO_PYTHON_BIN || process.env.PYTHON_BIN || "python3";
}

function assertAllowedKeys(obj: unknown, allowed: ReadonlySet<string>, label: string): Record<string, unknown> {
  if (!obj || typeof obj !== "object" || Array.isArray(obj)) {
    throw new StateDeltaV2Error("INVALID_REQUEST", `${label} 必须是 JSON 对象`);
  }
  const rec = obj as Record<string, unknown>;
  for (const key of Object.keys(rec)) {
    if (!allowed.has(key)) {
      throw new StateDeltaV2Error("INVALID_REQUEST", `${label} 包含未允许字段：${key}`);
    }
  }
  return rec;
}

async function readBoundedJsonBody(req: http.IncomingMessage): Promise<{ parsed: unknown; rawBytes: number }> {
  const contentLengthHeader = readSingleHeader(req.headers["content-length"]);
  if (contentLengthHeader !== null) {
    const declared = Number(contentLengthHeader);
    if (!Number.isFinite(declared) || declared < 0) {
      throw new StateDeltaV2Error("INVALID_REQUEST", "HTTPS Content-Length 头无效");
    }
    if (declared >= STATE_DELTA_V2_LIMITS.httpJsonBodyBytesExclusive) {
      req.resume();
      throw new StateDeltaV2Error("LIMIT_EXCEEDED", "HTTPS 请求 JSON 正文达到或超过 3,000,000 B 上限");
    }
  }

  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let total = 0;
    let settled = false;
    req.on("data", (chunk: Buffer) => {
      if (settled) return;
      total += chunk.byteLength;
      if (total >= STATE_DELTA_V2_LIMITS.httpJsonBodyBytesExclusive) {
        settled = true;
        reject(new StateDeltaV2Error("LIMIT_EXCEEDED", "HTTPS 请求 JSON 正文达到或超过 3,000,000 B 上限"));
        req.resume();
        return;
      }
      chunks.push(chunk);
    });
    req.on("error", (err) => {
      if (settled) return;
      settled = true;
      reject(err);
    });
    req.on("close", () => {
      if (settled || req.complete) return;
      settled = true;
      reject(new StateDeltaV2Error("INVALID_REQUEST", "HTTPS 请求正文在传输完成前被中断"));
    });
    req.on("end", () => {
      if (settled) return;
      settled = true;
      const raw = Buffer.concat(chunks);
      if (raw.byteLength === 0) {
        resolve({ parsed: {}, rawBytes: 0 });
        return;
      }
      try {
        const text = new TextDecoder("utf-8", { fatal: true }).decode(raw);
        resolve({ parsed: JSON.parse(text), rawBytes: raw.byteLength });
      } catch {
        reject(new StateDeltaV2Error("INVALID_REQUEST", "HTTPS 请求正文不是合法 UTF-8 JSON"));
      }
    });
  });
}

function writeJsonResponse(
  res: http.ServerResponse,
  statusCode: number,
  payload: unknown,
  onResponseBytes: (bytes: number) => void,
): void {
  const body = serializeStateDeltaV2Json(payload);
  onResponseBytes(body.byteLength);
  res.writeHead(statusCode, {
    "content-type": "application/json; charset=utf-8",
    "content-length": String(body.byteLength),
  });
  res.end(body);
}

function writeErrorResponse(
  res: http.ServerResponse,
  error: unknown,
  onResponseBytes: (bytes: number) => void,
): StateDeltaV2Error {
  const err =
    error instanceof StateDeltaV2Error
      ? error
      : new StateDeltaV2Error("ENGINE_FAILED", error instanceof Error ? error.message : String(error));
  const body = serializeStateDeltaV2Json({
    protocol: STATE_DELTA_V2_PROTOCOL,
    error: {
      code: err.code,
      message: err.message,
      retryable: false,
    },
  });
  onResponseBytes(body.byteLength);
  res.writeHead(err.status, {
    "content-type": "application/json; charset=utf-8",
    "content-length": String(body.byteLength),
  });
  res.end(body);
  return err;
}

function walkDirectoryFiles(rootDir: string, prefix = ""): DirMap {
  const out: DirMap = {};
  const entries = fs.readdirSync(rootDir, { withFileTypes: true });
  for (const entry of entries) {
    const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
    const full = path.join(rootDir, entry.name);
    if (entry.isDirectory()) {
      Object.assign(out, walkDirectoryFiles(full, rel));
    } else if (entry.isFile()) {
      out[rel] = fs.readFileSync(full);
    }
  }
  return out;
}

function writeFilesToWorkDir(workDir: string, files: DirMap): void {
  for (const [relPath, content] of Object.entries(files)) {
    const dest = path.resolve(workDir, ...relPath.split("/"));
    const relative = path.relative(workDir, dest);
    if (relative.startsWith("..") || path.isAbsolute(relative)) {
      throw new StateDeltaV2Error("INVALID_REQUEST", `拒绝越界写入工作区路径：${relPath}`);
    }
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.writeFileSync(dest, content);
  }
}

function extractBearerToken(headerValue: string | string[] | undefined): string | null {
  if (typeof headerValue !== "string") return null;
  const match = /^Bearer\s+(\S+)$/i.exec(headerValue.trim());
  return match?.[1] ?? null;
}

function readSingleHeader(headerValue: string | string[] | undefined): string | null {
  if (typeof headerValue !== "string") return null;
  const trimmed = headerValue.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function isTlsCertificateError(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  const rec = error as { code?: unknown; message?: unknown };
  if (typeof rec.code === "string" && TLS_CERT_REJECTION_CODES.has(rec.code)) {
    return true;
  }
  if (typeof rec.message === "string") {
    return /certificate|self[- ]signed|unable to verify|altnames|hostname\/ip does not match/i.test(rec.message);
  }
  return false;
}

/** 启动只读 status 宿主服务（支持真实 TLS 或托管边缘代理模式、双服务凭据轮换与有界并发/内存上限）。 */
export async function startAuthenticatedReadOnlyStatusHost(
  options: AuthenticatedHostOptions,
): Promise<AuthenticatedReadOnlyStatusHost> {
  if (!options.peerId || options.peerId.trim() !== options.peerId) {
    throw new HostConfigError("宿主对端标识 peerId 不能为空且不可含首尾空白");
  }
  const primaryTokenSha256 = normalizeHostTokenSha256(
    options.serviceTokenSha256,
    "V2_HOST_SERVICE_TOKEN_SHA256",
  );
  const prevTokenSha256 =
    options.serviceTokenPrevSha256 !== undefined && options.serviceTokenPrevSha256 !== ""
      ? normalizeHostTokenSha256(
          options.serviceTokenPrevSha256,
          "V2_HOST_SERVICE_TOKEN_PREV_SHA256",
        )
      : null;
  if (prevTokenSha256 !== null && safeTextEqual(primaryTokenSha256, prevTokenSha256)) {
    throw new HostConfigError(
      "V2_HOST_SERVICE_TOKEN_PREV_SHA256 不可与主摘要 V2_HOST_SERVICE_TOKEN_SHA256 相同",
    );
  }
  if (!options.tls && options.allowPlainHttpBehindProxy !== true) {
    throw new HostConfigError("只读宿主缺少 TLS 证书配置且未显式允许边缘 TLS 终止模式");
  }
  const maxConcurrentJobs =
    options.maxConcurrentJobs ?? DEFAULT_HOST_MAX_CONCURRENT_JOBS;
  if (!Number.isSafeInteger(maxConcurrentJobs) || maxConcurrentJobs < 1) {
    throw new HostConfigError("V2_HOST_MAX_CONCURRENT_JOBS 必须是正整数");
  }
  const maxMemoryBytes = options.maxMemoryBytes ?? DEFAULT_HOST_MAX_MEMORY_BYTES;
  if (!Number.isSafeInteger(maxMemoryBytes) || maxMemoryBytes < 1) {
    throw new HostConfigError("V2_HOST_MAX_MEMORY_BYTES 必须是正整数");
  }
  const listenHost = options.listenHost ?? "127.0.0.1";
  const listenPort = options.listenPort ?? 0;
  if (!Number.isSafeInteger(listenPort) || listenPort < 0 || listenPort > 65535) {
    throw new HostConfigError("宿主监听端口必须是 0–65535 整数");
  }

  const pythonBin = options.pythonBin ?? defaultPythonBin();
  const rootDir = options.rootDir ?? process.cwd();
  const manifest = options.manifest ?? getEngineManifest();
  const hostCapabilities = [...(options.hostCapabilities ?? [STATE_DELTA_V2_STATUS_CAPABILITY])];
  const allowedArtifacts = new Set(options.allowedArtifactIds);
  const maxAttemptMs = Math.min(
    STATE_DELTA_V2_LIMITS.candidateEndToEndMs,
    Math.max(1, options.maxAttemptMs ?? STATE_DELTA_V2_LIMITS.candidateEndToEndMs),
  );
  const opTokenTtlMs = Math.max(1, options.opTokenTtlMs ?? STATE_DELTA_V2_LIMITS.candidateEndToEndMs);
  const monotonicNow = options.monotonicNow ?? (() => performance.now());
  const workRootDir = options.workRootDir ?? fs.mkdtempSync(path.join(os.tmpdir(), "xchao-v2-host-root-"));
  const ownWorkRoot = options.workRootDir === undefined;
  fs.mkdirSync(workRootDir, { recursive: true });

  let faults: LocalTestHostFaults = { ...(options.faults ?? {}) };
  const jobs = new Map<string, AuthenticatedJobState>();
  const tokenRecords = new Map<string, ScopedOperationTokenRecord>();
  const sessionWatermarks = new Map<string, number>();
  const executedGenerations = new Set<string>();
  const auditLogs: HostAuditEntry[] = [];
  const stats: LocalTestHostStats = {
    hostSpawnCount: 0,
    requestsCount: 0,
    maxRequestJsonBytes: 0,
    maxResponseJsonBytes: 0,
  };
  const activeBodyReads: Record<"input" | "execute", number> = { input: 0, execute: 0 };
  const activeBodyReadWaiters: Record<"input" | "execute", Array<() => void>> = {
    input: [],
    execute: [],
  };

  const enterActiveBodyRead = (kind: "input" | "execute") => {
    activeBodyReads[kind] += 1;
    const waiters = activeBodyReadWaiters[kind].splice(0);
    for (const resolve of waiters) resolve();
  };
  const leaveActiveBodyRead = (kind: "input" | "execute") => {
    activeBodyReads[kind] = Math.max(0, activeBodyReads[kind] - 1);
  };

  const trackReq = (bytes: number) => {
    stats.requestsCount += 1;
    if (bytes > stats.maxRequestJsonBytes) stats.maxRequestJsonBytes = bytes;
  };
  const trackResp = (bytes: number) => {
    if (bytes > stats.maxResponseJsonBytes) stats.maxResponseJsonBytes = bytes;
  };

  const recordAudit = (entry: Omit<HostAuditEntry, "atIso">) => {
    const fullEntry: HostAuditEntry = {
      atIso: new Date().toISOString(),
      ...entry,
    };
    auditLogs.push(fullEntry);
    options.onAuditLog?.(fullEntry);
  };

  function deleteJobAndTokens(jobId: string): void {
    jobs.delete(jobId);
    for (const [tokenHash, rec] of tokenRecords.entries()) {
      if (rec.jobId === jobId) {
        tokenRecords.delete(tokenHash);
      }
    }
  }

  function purgeExpiredIdleJobs(nowMs: number): void {
    for (const [jobId, job] of jobs.entries()) {
      if (nowMs >= job.deadlineMonotonicMs && !job.inFlightExecution) {
        deleteJobAndTokens(jobId);
      }
    }
  }

  function jobInputBytes(job: AuthenticatedJobState): number {
    let bytes = 0;
    for (const chunk of job.inputChunks.values()) {
      bytes += chunk.data.byteLength;
    }
    return bytes;
  }

  function jobOutputBytes(job: AuthenticatedJobState): number {
    let bytes = 0;
    for (const chunk of job.outputChunks.values()) {
      bytes += chunk.data.byteLength;
    }
    return bytes;
  }

  function computeJobMemoryBytes(job: AuthenticatedJobState): number {
    return Math.max(jobInputBytes(job), job.reservedInputBytes) + jobOutputBytes(job);
  }

  function computeTotalHostMemoryBytes(): number {
    let total = 0;
    for (const job of jobs.values()) {
      total += computeJobMemoryBytes(job);
    }
    return total;
  }

  function verifyServiceCredential(req: http.IncomingMessage): string {
    const hdrPeer = readSingleHeader(req.headers["x-xchao-peer-id"]);
    const rawServiceToken = extractBearerToken(req.headers.authorization);
    if (!hdrPeer || !safeTextEqual(hdrPeer, options.peerId) || !rawServiceToken) {
      throw new StateDeltaV2Error("UNAUTHORIZED", "缺少有效对端标识或服务启动凭据");
    }
    const tokenSha = sha256Hex(Buffer.from(rawServiceToken, "utf8"));
    const matchesPrimary = safeTextEqual(tokenSha, primaryTokenSha256);
    const matchesPrev = prevTokenSha256 !== null ? safeTextEqual(tokenSha, prevTokenSha256) : false;
    if (!matchesPrimary && !matchesPrev) {
      throw new StateDeltaV2Error("UNAUTHORIZED", "独立调用方服务凭据不匹配");
    }
    return hdrPeer;
  }

  async function inspectHostDiag(): Promise<{
    python: string | null;
    numpy: string | null;
    manifestOk: boolean;
    artifacts: Record<string, boolean>;
  }> {
    const runtimeVersions = await new Promise<{ python: string | null; numpy: string | null }>(
      (resolve) => {
        const script = [
          "import json, platform",
          "try:",
          "  import numpy as np",
          "  nv = getattr(np, '__version__', None)",
          "except Exception:",
          "  nv = None",
          "print(json.dumps({'python': platform.python_version(), 'numpy': nv}))",
        ].join("\n");
        const child = spawn(pythonBin, ["-c", script], {
          cwd: rootDir,
          env: engineChildEnv(),
          stdio: ["ignore", "pipe", "pipe"],
        });
        const chunks: Buffer[] = [];
        let settled = false;
        const finish = (val: { python: string | null; numpy: string | null }) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          resolve(val);
        };
        const timer = setTimeout(() => {
          child.kill("SIGKILL");
          finish({ python: null, numpy: null });
        }, 3_000);
        child.stdout.on("data", (d: Buffer) => chunks.push(d));
        child.on("error", () => finish({ python: null, numpy: null }));
        child.on("close", (code) => {
          if (code !== 0) {
            finish({ python: null, numpy: null });
            return;
          }
          try {
            const parsed = JSON.parse(Buffer.concat(chunks).toString("utf8").trim()) as {
              python?: unknown;
              numpy?: unknown;
            };
            finish({
              python: typeof parsed.python === "string" ? parsed.python : null,
              numpy: typeof parsed.numpy === "string" ? parsed.numpy : null,
            });
          } catch {
            finish({ python: null, numpy: null });
          }
        });
      },
    );

    const artifacts: Record<string, boolean> = {};
    let allArtifactsOk = allowedArtifacts.size > 0;
    for (const artifactId of allowedArtifacts) {
      try {
        const resolved = resolveArtifactExecution(artifactId, rootDir, manifest);
        const treeCheck = verifyArtifactTreeDigest(
          resolved.artifactDir,
          resolved.artifact.pythonTreeDigest,
          Object.keys(resolved.artifact.pythonFiles),
        );
        artifacts[artifactId] = treeCheck.ok;
        if (!treeCheck.ok) allArtifactsOk = false;
      } catch {
        artifacts[artifactId] = false;
        allArtifactsOk = false;
      }
    }

    const manifestOk =
      Boolean(runtimeVersions.python) &&
      Boolean(runtimeVersions.numpy) &&
      allArtifactsOk;
    return {
      python: runtimeVersions.python,
      numpy: runtimeVersions.numpy,
      manifestOk,
      artifacts,
    };
  }

  function mintScopedToken(params: {
    usage: HostOperationUsage;
    jobId: string;
    sessionId: string;
    userId: string;
    saveId: string;
    sealedVersion: string;
    artifactId: string;
    generation: number;
    expiresAtMonotonicMs: number;
  }): string {
    const rawToken = generateOpaqueCredential();
    const tokenSha256 = sha256Hex(Buffer.from(rawToken, "utf8"));
    tokenRecords.set(tokenSha256, {
      tokenSha256,
      usage: params.usage,
      jobId: params.jobId,
      sessionId: params.sessionId,
      userId: params.userId,
      saveId: params.saveId,
      sealedVersion: params.sealedVersion,
      artifactId: params.artifactId,
      generation: params.generation,
      expiresAtMonotonicMs: params.expiresAtMonotonicMs,
      revokedByGeneration: false,
    });
    return rawToken;
  }

  function revokeSessionGenerationTokens(sessionId: string, beforeGeneration: number): void {
    for (const rec of tokenRecords.values()) {
      if (rec.sessionId === sessionId && rec.generation < beforeGeneration) {
        rec.revokedByGeneration = true;
      }
    }
    for (const [id, job] of jobs.entries()) {
      if (job.sessionId === sessionId && job.generation < beforeGeneration) {
        jobs.delete(id);
      }
    }
  }

  function authorizeOperationRequest(
    req: http.IncomingMessage,
    routeJobId: string,
    expectedUsage: HostOperationUsage,
  ): { job: AuthenticatedJobState; token: ScopedOperationTokenRecord } {
    const rawToken = extractBearerToken(req.headers.authorization);
    if (!rawToken) {
      throw new StateDeltaV2Error("UNAUTHORIZED", "缺少操作凭据");
    }
    const tokenSha256 = sha256Hex(Buffer.from(rawToken, "utf8"));
    const record = tokenRecords.get(tokenSha256);
    if (!record) {
      throw new StateDeltaV2Error("UNAUTHORIZED", "操作凭据无效或未知");
    }
    if (record.revokedByGeneration) {
      throw new StateDeltaV2Error("GENERATION_CONFLICT", "旧代操作凭据已因换代失效");
    }
    const watermark = sessionWatermarks.get(record.sessionId) ?? 0;
    if (record.generation < watermark) {
      throw new StateDeltaV2Error("GENERATION_CONFLICT", "操作凭据所属代次已被新代取代");
    }
    if (record.usage !== expectedUsage) {
      throw new StateDeltaV2Error("UNAUTHORIZED", `操作凭据权限不匹配：期望 ${expectedUsage}`);
    }
    if (record.jobId !== routeJobId) {
      throw new StateDeltaV2Error("FORBIDDEN", "操作凭据与目标作业会话不匹配（禁止跨会话访问）");
    }
    const hdrSession = readSingleHeader(req.headers["x-xchao-session-id"]);
    const hdrUser = readSingleHeader(req.headers["x-xchao-user-id"]);
    const hdrSave = readSingleHeader(req.headers["x-xchao-save-id"]);
    const hdrVersion = readSingleHeader(req.headers["x-xchao-sealed-version"]);
    const hdrArtifact = readSingleHeader(req.headers["x-xchao-artifact-id"]);
    const hdrGenRaw = readSingleHeader(req.headers["x-xchao-generation"]);
    if (!hdrSession || !hdrUser || !hdrSave || !hdrVersion || !hdrArtifact || !hdrGenRaw) {
      throw new StateDeltaV2Error("UNAUTHORIZED", "缺少操作凭据绑定上下文声明头");
    }
    if (hdrSession !== record.sessionId || hdrUser !== record.userId || hdrSave !== record.saveId) {
      throw new StateDeltaV2Error("FORBIDDEN", "会话、用户或档案声明与操作凭据绑定不符");
    }
    const hdrGen = Number(hdrGenRaw);
    if (!Number.isInteger(hdrGen) || hdrGen !== record.generation || hdrGen < watermark) {
      throw new StateDeltaV2Error("GENERATION_CONFLICT", "请求代次与操作凭据绑定代次不符");
    }
    if (hdrVersion !== record.sealedVersion || hdrArtifact !== record.artifactId) {
      throw new StateDeltaV2Error("SESSION_STATE_CONFLICT", "封存版本或规则制品与操作凭据绑定不符");
    }

    const nowMs = monotonicNow();
    if (nowMs >= record.expiresAtMonotonicMs) {
      throw new StateDeltaV2Error("UNAUTHORIZED", "短效操作凭据已过期");
    }
    const job = jobs.get(routeJobId);
    if (!job) {
      throw new StateDeltaV2Error("SESSION_UNKNOWN", "目标只读作业不存在或已释放");
    }
    if (nowMs >= job.deadlineMonotonicMs) {
      throw new StateDeltaV2Error("ATTEMPT_DEADLINE", "作业已超过宿主单调绝对截止");
    }
    return { job, token: record };
  }

  async function executeJobSingleFlight(
    job: AuthenticatedJobState,
    res: http.ServerResponse,
    requestTimeoutMs: number,
    reauthorizeBeforeSpawn: () => void,
  ): Promise<Record<string, unknown>> {
    if (job.completedExecutePayload) {
      return job.completedExecutePayload;
    }
    if (job.inFlightExecution) {
      return job.inFlightExecution;
    }
    const genKey = `${job.sessionId}:${job.generation}`;
    if (executedGenerations.has(genKey)) {
      throw new StateDeltaV2Error("GENERATION_CONFLICT", "该代次已完成唯一执行，拒绝重复启动");
    }

    const execution = (async (): Promise<Record<string, unknown>> => {
      reauthorizeBeforeSpawn();
      const remaining = Math.min(
        requestTimeoutMs,
        Math.floor(job.deadlineMonotonicMs - monotonicNow()),
      );
      if (remaining <= 0) {
        throw new StateDeltaV2Error("ATTEMPT_DEADLINE", "宿主执行前单调截止已到");
      }
      const execDeadlineMs = monotonicNow() + remaining;

      const orderedInput = Array.from({ length: job.inputChunkCount }, (_, i) => {
        const item = job.inputChunks.get(i);
        if (!item) throw new StateDeltaV2Error("MISSING_CHUNK", `缺少输入分片 ${i}`);
        return item;
      });
      const expectedTotalBytes = orderedInput.reduce((sum, item) => sum + item.rawLength, 0);
      const packedInput = reassembleStateDeltaV2Body(orderedInput, {
        byteLength: expectedTotalBytes,
        sha256: sha256Hex(Buffer.concat(orderedInput.map((item) => item.data))),
      });
      const inputFiles = decodeStateDeltaV2SealedPayload(packedInput);
      const actualInputManifest = Object.keys(inputFiles)
        .sort((a, b) => Buffer.compare(Buffer.from(a), Buffer.from(b)))
        .map((relPath) => ({
          path: relPath,
          byteLength: inputFiles[relPath]!.byteLength,
          sha256: sha256Hex(inputFiles[relPath]!),
        }));
      if (sha256Hex(encodeStateDeltaV2Manifest(actualInputManifest)) !== job.inputManifestSha256) {
        throw new StateDeltaV2Error("SHA_MISMATCH", "宿主解包输入与声明清单不符");
      }

      if (faults.onBeforeHostSpawn) {
        await faults.onBeforeHostSpawn();
      }
      if (faults.delayMs && faults.delayMs > 0) {
        const waitBudget = Math.max(0, Math.floor(execDeadlineMs - monotonicNow()));
        const sleepMs = Math.min(faults.delayMs, waitBudget);
        if (sleepMs > 0) {
          await new Promise<void>((resolve) => {
            const t = setTimeout(resolve, sleepMs);
            res.once("close", () => {
              clearTimeout(t);
              resolve();
            });
          });
        }
        if (res.destroyed || monotonicNow() >= execDeadlineMs) {
          throw new StateDeltaV2Error("ATTEMPT_DEADLINE", "宿主执行前达到单调截止");
        }
      }

      reauthorizeBeforeSpawn();
      const remainingForChild = Math.floor(execDeadlineMs - monotonicNow());
      if (remainingForChild <= 0) {
        throw new StateDeltaV2Error("ATTEMPT_DEADLINE", "宿主启动冻结子进程前单调截止已到");
      }

      const workDir = fs.mkdtempSync(path.join(workRootDir, `job-${job.id}-`));
      let procOut: { exitCode: number; stdoutBytes: Buffer; stderrBytes: Buffer };
      let outputFiles: DirMap;
      try {
        writeFilesToWorkDir(workDir, inputFiles);
        stats.hostSpawnCount += 1;
        executedGenerations.add(genKey);
        procOut = await runFrozenStatusProcess({
          pythonBin,
          artifactDir: job.artifactDir,
          workDir,
          timeoutMs: remainingForChild,
          onDuringHostRun: faults.onDuringHostRun,
        });
        outputFiles = walkDirectoryFiles(workDir);
      } finally {
        fs.rmSync(workDir, { recursive: true, force: true });
      }

      if (faults.mutateOutputFile) {
        outputFiles[faults.mutateOutputFile.path] = Buffer.from(faults.mutateOutputFile.content);
      }
      if (faults.addExtraOutputFile) {
        outputFiles[faults.addExtraOutputFile.path] = Buffer.from(faults.addExtraOutputFile.content);
      }
      if (faults.dropOutputFile) {
        delete outputFiles[faults.dropOutputFile];
      }

      const outputManifest = Object.keys(outputFiles)
        .sort((a, b) => Buffer.compare(Buffer.from(a), Buffer.from(b)))
        .map((relPath) => ({
          path: relPath,
          byteLength: outputFiles[relPath]!.byteLength,
          sha256: sha256Hex(outputFiles[relPath]!),
        }));
      const packedOutput = encodeStateDeltaV2SealedPayload(outputFiles);
      const splitOutput = splitStateDeltaV2Body(packedOutput);
      const nextOutputBytes = splitOutput.chunks.reduce((sum, c) => sum + c.data.byteLength, 0);
      const outputMemDelta = nextOutputBytes - jobOutputBytes(job);
      if (outputMemDelta > 0 && computeTotalHostMemoryBytes() + outputMemDelta > maxMemoryBytes) {
        throw new HostCapacityBusyError("只读宿主输出分片总内存已达上限");
      }
      job.outputChunks.clear();
      for (const chunk of splitOutput.chunks) {
        job.outputChunks.set(chunk.index, chunk);
      }

      const stdoutBytes = faults.overrideStdoutBytes ?? procOut.stdoutBytes;
      const stderrBytes = faults.overrideStderr ?? procOut.stderrBytes;
      const exitCode = faults.overrideExitCode ?? procOut.exitCode;
      const payload: Record<string, unknown> = {
        protocol: STATE_DELTA_V2_PROTOCOL,
        exitCode,
        stdoutBase64: stdoutBytes.toString("base64"),
        stderrBase64: stderrBytes.toString("base64"),
        outputChunkCount: splitOutput.chunks.length,
        outputManifest,
      };
      if (faults.oversizeControlResponse) {
        payload.padding = "x".repeat(STATE_DELTA_V2_LIMITS.httpJsonBodyBytesExclusive);
      }
      job.completedExecutePayload = payload;
      return payload;
    })();

    job.inFlightExecution = execution;
    try {
      return await execution;
    } finally {
      if (job.inFlightExecution === execution) {
        job.inFlightExecution = null;
      }
    }
  }

  const requestListener = async (req: http.IncomingMessage, res: http.ServerResponse) => {
    const method = req.method ?? "GET";
    const urlPath = (req.url ?? "/").split("?")[0] ?? "/";
    let auditContext: Partial<HostAuditEntry> = { method, route: urlPath };
    let respBytes = 0;

    try {
      if (method === "GET" && urlPath === "/healthz") {
        // 存活探针无需鉴权，且严禁返回任何密钥、配置、制品路径或业务统计。
        writeJsonResponse(
          res,
          200,
          { ok: true, status: "ready" },
          (n) => {
            respBytes = n;
          },
        );
        return;
      }

      if (method === "GET" && urlPath === "/v2/host/diag") {
        auditContext.usage = "service:diag";
        const hdrPeer = verifyServiceCredential(req);
        auditContext.peerId = hdrPeer;
        purgeExpiredIdleJobs(monotonicNow());
        const diag = await inspectHostDiag();
        writeJsonResponse(
          res,
          200,
          {
            protocol: STATE_DELTA_V2_PROTOCOL,
            ok: diag.manifestOk,
            python: diag.python,
            numpy: diag.numpy,
            manifestOk: diag.manifestOk,
            artifacts: diag.artifacts,
            currentArtifactId: manifest.currentArtifactId,
            ...(manifest.newSaveArtifactId ? { newSaveArtifactId: manifest.newSaveArtifactId } : {}),
            hostCapabilities,
            allowedArtifacts: [...allowedArtifacts],
            activeJobs: jobs.size,
            maxConcurrentJobs,
            usedMemoryBytes: computeTotalHostMemoryBytes(),
            maxMemoryBytes,
          },
          (n) => {
            respBytes = n;
            trackResp(n);
          },
        );
        recordAudit({ ...auditContext, method, route: urlPath, status: 200, outcome: "ok", responseBytes: respBytes });
        return;
      }

      if (method === "POST" && urlPath === "/v2/host/jobs") {
        auditContext.usage = "service:create_job";
        const hdrPeer = verifyServiceCredential(req);
        auditContext.peerId = hdrPeer;

        const { parsed, rawBytes } = await readBoundedJsonBody(req);
        trackReq(rawBytes);
        auditContext.requestBytes = rawBytes;
        const rec = assertAllowedKeys(parsed, ALLOWED_JOB_CREATE_KEYS, "创建跨进程只读作业请求");
        assertStateDeltaV2Protocol(rec.protocol);
        if (rec.capability !== undefined && rec.capability !== STATE_DELTA_V2_STATUS_CAPABILITY) {
          throw new StateDeltaV2Error(
            "CAPABILITY_UNSUPPORTED",
            `宿主不支持未知或非只读能力：${String(rec.capability)}`,
          );
        }

        assertStateDeltaV2Uuid(rec.sessionId, "sessionId");
        assertStateDeltaV2Uuid(rec.userId, "userId");
        assertStateDeltaV2Uuid(rec.saveId, "saveId");
        const sessionId = rec.sessionId;
        const userId = rec.userId;
        const saveId = rec.saveId;
        const sealedVersion = typeof rec.sealedVersion === "string" ? rec.sealedVersion.trim() : "";
        const generation = Number(rec.generation);
        const artifactId = typeof rec.artifactId === "string" ? rec.artifactId.trim() : "";
        const inputChunkCount = Number(rec.inputChunkCount);
        const inputManifestSha256 = typeof rec.inputManifestSha256 === "string" ? rec.inputManifestSha256 : "";

        auditContext = {
          ...auditContext,
          sessionId,
          userId,
          saveId,
          sealedVersion,
          artifactId,
          generation,
        };

        if (!sealedVersion) {
          throw new StateDeltaV2Error("INVALID_REQUEST", "sealedVersion 不能为空");
        }
        if (!Number.isInteger(generation) || generation < 1 || generation > 2) {
          throw new StateDeltaV2Error("GENERATION_CONFLICT", "代次必须是 1 或 2");
        }
        if (
          !Number.isInteger(inputChunkCount) ||
          inputChunkCount < 1 ||
          inputChunkCount > STATE_DELTA_V2_LIMITS.chunksPerDirectionInclusive
        ) {
          throw new StateDeltaV2Error("LIMIT_EXCEEDED", "输入分片数量无效或超限");
        }
        if (!/^[a-f0-9]{64}$/.test(inputManifestSha256)) {
          throw new StateDeltaV2Error("INVALID_REQUEST", "inputManifestSha256 格式无效");
        }

        if (!hostCapabilities.includes(STATE_DELTA_V2_STATUS_CAPABILITY)) {
          throw new StateDeltaV2Error("CAPABILITY_UNSUPPORTED", "宿主未具备 state_delta_v2.status_read 能力");
        }
        if (!artifactId || !allowedArtifacts.has(artifactId)) {
          throw new StateDeltaV2Error("INVALID_BINDING", `宿主未允许规则制品：${artifactId || "<empty>"}`);
        }
        const artifactCaps = options.artifactCapabilities[artifactId] ?? [];
        if (!artifactCaps.includes(STATE_DELTA_V2_STATUS_CAPABILITY)) {
          throw new StateDeltaV2Error("CAPABILITY_UNSUPPORTED", `宿主配置未声明制品能力：${artifactId}`);
        }

        let resolved: ReturnType<typeof resolveArtifactExecution>;
        try {
          resolved = resolveArtifactExecution(artifactId, rootDir, manifest);
        } catch (err) {
          throw new StateDeltaV2Error(
            "INVALID_BINDING",
            `宿主无法解析规则制品：${err instanceof Error ? err.message : String(err)}`,
          );
        }
        const treeCheck = verifyArtifactTreeDigest(
          resolved.artifactDir,
          resolved.artifact.pythonTreeDigest,
          Object.keys(resolved.artifact.pythonFiles),
        );
        if (!treeCheck.ok) {
          throw new StateDeltaV2Error("INVALID_BINDING", treeCheck.reason ?? "宿主制品树摘要校验失败");
        }

        const nowMs = monotonicNow();
        purgeExpiredIdleJobs(nowMs);

        const watermark = sessionWatermarks.get(sessionId) ?? 0;
        if (generation < watermark) {
          throw new StateDeltaV2Error("GENERATION_CONFLICT", "旧代次不允许重建宿主作业");
        }
        if (generation === watermark) {
          const genKey = `${sessionId}:${generation}`;
          if (executedGenerations.has(genKey)) {
            const live = [...jobs.values()].find(
              (j) => j.sessionId === sessionId && j.generation === generation,
            );
            if (!live) {
              throw new StateDeltaV2Error("SESSION_STATE_CONFLICT", "该代次已完成并清理，禁止在同一代次重建作业");
            }
            if (live.userId !== userId || live.saveId !== saveId) {
              throw new StateDeltaV2Error("FORBIDDEN", "同会话同代次用户或档案不匹配");
            }
            if (
              live.sealedVersion !== sealedVersion ||
              live.artifactId !== artifactId ||
              live.inputManifestSha256 !== inputManifestSha256
            ) {
              throw new StateDeltaV2Error("SESSION_STATE_CONFLICT", "同代次作业封存参数发生变化");
            }
            auditContext.jobId = live.id;
            writeJsonResponse(
              res,
              200,
              {
                protocol: STATE_DELTA_V2_PROTOCOL,
                jobId: live.id,
                reused: true,
                tokens: live.issuedTokens,
                maxBudgetMs: Math.max(1, Math.floor(live.deadlineMonotonicMs - monotonicNow())),
              },
              (n) => {
                respBytes = n;
                trackResp(n);
              },
            );
            recordAudit({ ...auditContext, method, route: urlPath, status: 200, outcome: "ok", responseBytes: respBytes });
            return;
          }
        }

        const requestedBudget = Number(rec.remainingBudgetMs ?? maxAttemptMs);
        if (!Number.isFinite(requestedBudget) || requestedBudget <= 0) {
          throw new StateDeltaV2Error("ATTEMPT_DEADLINE", "传入剩余执行预算已耗尽");
        }

        const inputManifestEntries = Array.isArray(rec.inputManifest)
          ? (rec.inputManifest as StateDeltaV2FileManifestEntry[])
          : [];
        const reservedInputBytes = inputManifestEntries.reduce((sum, entry) => {
          const len = entry && typeof entry.byteLength === "number" && Number.isFinite(entry.byteLength) && entry.byteLength > 0
            ? Math.floor(entry.byteLength)
            : 0;
          return sum + len;
        }, 0);

        const isEvictedByNewGen = (j: AuthenticatedJobState) =>
          generation > watermark && j.sessionId === sessionId && j.generation < generation;
        let effectiveJobs = 0;
        let effectiveMemoryBytes = 0;
        for (const jobItem of jobs.values()) {
          if (isEvictedByNewGen(jobItem)) continue;
          effectiveJobs += 1;
          effectiveMemoryBytes += computeJobMemoryBytes(jobItem);
        }
        if (effectiveJobs >= maxConcurrentJobs) {
          throw new HostCapacityBusyError(`只读宿主并发作业数已达上限(${maxConcurrentJobs})`);
        }
        if (effectiveMemoryBytes + reservedInputBytes > maxMemoryBytes) {
          throw new HostCapacityBusyError(`只读宿主总分片内存预估超过上限(${maxMemoryBytes} B)`);
        }

        if (generation > watermark) {
          revokeSessionGenerationTokens(sessionId, generation);
          sessionWatermarks.set(sessionId, generation);
        }

        const boundedMs = Math.min(maxAttemptMs, Math.max(1, Math.floor(requestedBudget)));
        const jobDeadlineMonotonicMs = nowMs + boundedMs;
        const tokenExpiresAtMs = Math.min(jobDeadlineMonotonicMs, nowMs + opTokenTtlMs);

        const jobId = randomUUID();
        const common = {
          jobId,
          sessionId,
          userId,
          saveId,
          sealedVersion,
          artifactId,
          generation,
          expiresAtMonotonicMs: tokenExpiresAtMs,
        };
        const tokens = {
          inputUpload: mintScopedToken({ ...common, usage: "input:upload" }),
          execute: mintScopedToken({ ...common, usage: "job:execute" }),
          outputRead: mintScopedToken({ ...common, usage: "output:read" }),
          cleanup: mintScopedToken({ ...common, usage: "job:cleanup" }),
        };

        jobs.set(jobId, {
          id: jobId,
          sessionId,
          userId,
          saveId,
          sealedVersion,
          generation,
          artifactId,
          artifactDir: resolved.artifactDir,
          inputChunkCount,
          reservedInputBytes,
          inputManifestSha256,
          inputManifest: inputManifestEntries,
          deadlineMonotonicMs: jobDeadlineMonotonicMs,
          inputChunks: new Map(),
          outputChunks: new Map(),
          inFlightExecution: null,
          completedExecutePayload: null,
          issuedTokens: tokens,
        });
        auditContext.jobId = jobId;

        writeJsonResponse(
          res,
          200,
          {
            protocol: STATE_DELTA_V2_PROTOCOL,
            jobId,
            reused: false,
            tokens,
            maxBudgetMs: boundedMs,
          },
          (n) => {
            respBytes = n;
            trackResp(n);
          },
        );
        recordAudit({ ...auditContext, method, route: urlPath, status: 200, outcome: "ok", responseBytes: respBytes });
        return;
      }

      const inputMatch = /^\/v2\/host\/jobs\/([^/]+)\/input\/(\d+)$/.exec(urlPath);
      if (method === "PUT" && inputMatch) {
        auditContext.usage = "input:upload";
        const routeJobId = decodeURIComponent(inputMatch[1]!);
        auditContext.jobId = routeJobId;
        const { job, token } = authorizeOperationRequest(req, routeJobId, "input:upload");
        auditContext = {
          ...auditContext,
          sessionId: token.sessionId,
          userId: token.userId,
          saveId: token.saveId,
          sealedVersion: token.sealedVersion,
          artifactId: token.artifactId,
          generation: token.generation,
        };

        enterActiveBodyRead("input");
        let bodyResult: { parsed: unknown; rawBytes: number };
        try {
          bodyResult = await readBoundedJsonBody(req);
        } finally {
          leaveActiveBodyRead("input");
        }
        const { parsed, rawBytes } = bodyResult;
        trackReq(rawBytes);
        auditContext.requestBytes = rawBytes;
        const rec = assertAllowedKeys(parsed, ALLOWED_CHUNK_PUT_KEYS, "上传输入分片请求");
        assertStateDeltaV2Protocol(rec.protocol);
        const index = Number(inputMatch[2]);
        if (index !== Number(rec.index) || index < 0 || index >= job.inputChunkCount) {
          throw new StateDeltaV2Error("INVALID_REQUEST", "输入分片索引不匹配");
        }
        const data = Buffer.from(String(rec.bodyBase64 ?? ""), "base64");
        const expectedLen = Number(rec.byteLength);
        const expectedSha = String(rec.sha256 ?? "");
        if (data.byteLength !== expectedLen) {
          throw new StateDeltaV2Error("LENGTH_MISMATCH", "输入分片解码长度不符");
        }
        if (sha256Hex(data) !== expectedSha) {
          throw new StateDeltaV2Error("SHA_MISMATCH", "输入分片 SHA-256 不符");
        }

        // A3 最终授权复查：异步收包等待期间若凭据过期、超过作业期限或被下一代撤销，拒绝写入任何分片。
        const rechecked = authorizeOperationRequest(req, routeJobId, "input:upload");
        if (
          rechecked.job !== job ||
          rechecked.token.tokenSha256 !== token.tokenSha256 ||
          rechecked.job.completedExecutePayload ||
          rechecked.job.inFlightExecution
        ) {
          throw new StateDeltaV2Error("SESSION_STATE_CONFLICT", "等待期间作业已变化或已执行，拒绝写入输入分片");
        }
        const existing = rechecked.job.inputChunks.get(index);
        if (existing && (existing.sha256 !== expectedSha || !existing.data.equals(data))) {
          throw new StateDeltaV2Error("SHA_MISMATCH", "相同输入分片索引不允许覆写不同字节");
        }
        const prevChunkBytes = existing ? existing.data.byteLength : 0;
        const oldInputTotal = jobInputBytes(rechecked.job);
        const oldInputContrib = Math.max(oldInputTotal, rechecked.job.reservedInputBytes);
        const newInputContrib = Math.max(
          oldInputTotal - prevChunkBytes + data.byteLength,
          rechecked.job.reservedInputBytes,
        );
        const inputMemDelta = newInputContrib - oldInputContrib;
        if (inputMemDelta > 0 && computeTotalHostMemoryBytes() + inputMemDelta > maxMemoryBytes) {
          throw new HostCapacityBusyError(`只读宿主总分片内存超过上限(${maxMemoryBytes} B)`);
        }
        rechecked.job.inputChunks.set(index, { index, rawLength: expectedLen, sha256: expectedSha, data });
          writeJsonResponse(
            res,
            200,
            { protocol: STATE_DELTA_V2_PROTOCOL, accepted: true },
            (n) => {
              respBytes = n;
              trackResp(n);
            },
          );
          recordAudit({ ...auditContext, method, route: urlPath, status: 200, outcome: "ok", responseBytes: respBytes });
          return;
        }

        const execMatch = /^\/v2\/host\/jobs\/([^/]+)\/execute$/.exec(urlPath);
        if (method === "POST" && execMatch) {
          auditContext.usage = "job:execute";
          const routeJobId = decodeURIComponent(execMatch[1]!);
          auditContext.jobId = routeJobId;
          const { job, token } = authorizeOperationRequest(req, routeJobId, "job:execute");
          auditContext = {
            ...auditContext,
            sessionId: token.sessionId,
            userId: token.userId,
            saveId: token.saveId,
            sealedVersion: token.sealedVersion,
            artifactId: token.artifactId,
            generation: token.generation,
          };

          enterActiveBodyRead("execute");
          let execBodyResult: { parsed: unknown; rawBytes: number };
          try {
            execBodyResult = await readBoundedJsonBody(req);
          } finally {
            leaveActiveBodyRead("execute");
          }
          const { parsed, rawBytes } = execBodyResult;
          trackReq(rawBytes);
          auditContext.requestBytes = rawBytes;
          const rec = assertAllowedKeys(parsed, ALLOWED_EXECUTE_KEYS, "执行只读 status 请求");
          assertStateDeltaV2Protocol(rec.protocol);
          const reqTimeout = Number(rec.timeoutMs ?? maxAttemptMs);
          if (!Number.isFinite(reqTimeout) || reqTimeout <= 0) {
            throw new StateDeltaV2Error("ATTEMPT_DEADLINE", "执行请求剩余超时预算无效");
          }

          // A3 最终授权复查：异步收包及启动子进程前重查当前作业、用途、代次及期限。
          const reauthorizeExecute = () => {
            const checked = authorizeOperationRequest(req, routeJobId, "job:execute");
            if (checked.job !== job || checked.token.tokenSha256 !== token.tokenSha256) {
              throw new StateDeltaV2Error("GENERATION_CONFLICT", "等待期间作业或操作凭据已被替换");
            }
            return checked;
          };
          reauthorizeExecute();

          const payload = await executeJobSingleFlight(job, res, reqTimeout, () => {
            reauthorizeExecute();
          });
          if (token.revokedByGeneration || (sessionWatermarks.get(job.sessionId) ?? 0) > job.generation) {
            throw new StateDeltaV2Error("GENERATION_CONFLICT", "执行期间当前代次已被下一代撤销");
          }
          if (faults.abortBeforeExecuteResponse) {
            req.socket.destroy();
            recordAudit({
              ...auditContext,
              method,
              route: urlPath,
              status: 499,
              outcome: "rejected",
              errorCode: "ENGINE_FAILED",
            });
            return;
          }

          if (faults.trickleExecuteResponse) {
            const body = serializeStateDeltaV2Json(payload);
            respBytes = body.byteLength;
            trackResp(body.byteLength);
            res.writeHead(200, {
              "content-type": "application/json; charset=utf-8",
              "content-length": String(body.byteLength),
            });
            const count = Math.max(2, faults.trickleExecuteResponse.chunks);
            const intervalMs = Math.max(1, faults.trickleExecuteResponse.intervalMs);
            const sliceSize = Math.max(1, Math.ceil(body.byteLength / count));
            for (let offset = 0; offset < body.byteLength; offset += sliceSize) {
              if (res.destroyed || res.writableEnded) return;
              res.write(body.subarray(offset, Math.min(body.byteLength, offset + sliceSize)));
              if (offset + sliceSize < body.byteLength) {
                await new Promise<void>((resolve) => {
                  const t = setTimeout(resolve, intervalMs);
                  res.once("close", () => {
                    clearTimeout(t);
                    resolve();
                  });
                });
              }
            }
            if (!res.destroyed && !res.writableEnded) res.end();
            recordAudit({ ...auditContext, method, route: urlPath, status: 200, outcome: "ok", responseBytes: respBytes });
            return;
          }

          writeJsonResponse(res, 200, payload, (n) => {
            respBytes = n;
            trackResp(n);
          });
          recordAudit({ ...auditContext, method, route: urlPath, status: 200, outcome: "ok", responseBytes: respBytes });
          return;
        }

        const outputMatch = /^\/v2\/host\/jobs\/([^/]+)\/output\/(\d+)$/.exec(urlPath);
        if (method === "GET" && outputMatch) {
          auditContext.usage = "output:read";
          trackReq(0);
          const routeJobId = decodeURIComponent(outputMatch[1]!);
          auditContext.jobId = routeJobId;
          const { job, token } = authorizeOperationRequest(req, routeJobId, "output:read");
          auditContext = {
            ...auditContext,
            sessionId: token.sessionId,
            userId: token.userId,
            saveId: token.saveId,
            sealedVersion: token.sealedVersion,
            artifactId: token.artifactId,
            generation: token.generation,
          };

          const index = Number(outputMatch[2]);
          if (faults.omitOutputChunkIndex === index) {
            writeJsonResponse(
              res,
              200,
              { protocol: STATE_DELTA_V2_PROTOCOL, omitted: true },
              (n) => {
                respBytes = n;
                trackResp(n);
              },
            );
            recordAudit({ ...auditContext, method, route: urlPath, status: 200, outcome: "ok", responseBytes: respBytes });
            return;
          }
          const chunk = job.outputChunks.get(index);
          if (!chunk) {
            throw new StateDeltaV2Error("MISSING_CHUNK", `输出分片不存在：${index}`);
          }
          const data = Buffer.from(chunk.data);
          if (faults.corruptOutputChunkIndex === index && data.byteLength > 0) {
            data[0] = data[0]! ^ 0xff;
          }
          writeJsonResponse(
            res,
            200,
            {
              protocol: STATE_DELTA_V2_PROTOCOL,
              index: chunk.index,
              byteLength: chunk.rawLength,
              sha256: chunk.sha256,
              bodyBase64: data.toString("base64"),
            },
            (n) => {
              respBytes = n;
              trackResp(n);
            },
          );
          recordAudit({ ...auditContext, method, route: urlPath, status: 200, outcome: "ok", responseBytes: respBytes });
          return;
        }

        const deleteMatch = /^\/v2\/host\/jobs\/([^/]+)$/.exec(urlPath);
        if (method === "DELETE" && deleteMatch) {
          auditContext.usage = "job:cleanup";
          trackReq(0);
          const routeJobId = decodeURIComponent(deleteMatch[1]!);
          auditContext.jobId = routeJobId;
          const { token } = authorizeOperationRequest(req, routeJobId, "job:cleanup");
          auditContext = {
            ...auditContext,
            sessionId: token.sessionId,
            userId: token.userId,
            saveId: token.saveId,
            sealedVersion: token.sealedVersion,
            artifactId: token.artifactId,
            generation: token.generation,
          };
          jobs.delete(routeJobId);
          writeJsonResponse(
            res,
            200,
            { protocol: STATE_DELTA_V2_PROTOCOL, deleted: true },
            (n) => {
              respBytes = n;
              trackResp(n);
            },
          );
          recordAudit({ ...auditContext, method, route: urlPath, status: 200, outcome: "ok", responseBytes: respBytes });
          return;
        }

        throw new StateDeltaV2Error("INVALID_REQUEST", `未知认证只读宿主路由：${method} ${urlPath}`);
      } catch (error) {
        if (!res.headersSent && !res.destroyed) {
          const err = writeErrorResponse(res, error, (n) => {
            respBytes = n;
            trackResp(n);
          });
          recordAudit({
            ...auditContext,
            method,
            route: urlPath,
            status: err.status,
            outcome: "rejected",
            errorCode: err.code,
            responseBytes: respBytes,
          });
        }
      }
  };

  const server = options.tls
    ? https.createServer(
        {
          cert: options.tls.serverCertPem,
          key: options.tls.serverKeyPem,
          minVersion: "TLSv1.2",
        },
        requestListener,
      )
    : http.createServer(requestListener);

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(listenPort, listenHost, () => {
      server.off("error", reject);
      resolve();
    });
  });

  const addr = server.address();
  if (!addr || typeof addr === "string") {
    throw new Error("无法获取认证只读宿主的监听端口");
  }
  const urlHost = listenHost === "0.0.0.0" ? "127.0.0.1" : listenHost;
  const scheme = options.tls ? "https" : "http";
  const baseUrl = `${scheme}://${urlHost}:${addr.port}`;

  return {
    baseUrl,
    workRootDir,
    hostCapabilities,
    setFaults(nextFaults: LocalTestHostFaults) {
      faults = { ...nextFaults };
    },
    getStats() {
      return { ...stats };
    },
    getAuditLogs() {
      return [...auditLogs];
    },
    getJobInputChunkCount(jobId: string) {
      return jobs.get(jobId)?.inputChunks.size ?? 0;
    },
    waitForActiveBodyRead(kind: "input" | "execute") {
      if (activeBodyReads[kind] > 0) {
        return Promise.resolve();
      }
      return new Promise<void>((resolve) => {
        activeBodyReadWaiters[kind].push(resolve);
      });
    },
    async close() {
      await new Promise<void>((resolve, reject) => {
        jobs.clear();
        tokenRecords.clear();
        server.close((err) => (err ? reject(err) : resolve()));
      });
      if (ownWorkRoot) {
        fs.rmSync(workRootDir, { recursive: true, force: true });
      }
    },
  };
}

/** 创建固定 HTTPS 目标、绑定当次 CA 证书且按步骤使用分权短效凭据的客户端传输适配器。 */
export function createAuthenticatedTlsReadOnlyStatusTransport(input: {
  baseUrl: string;
  caCertPem: string;
  peerId: string;
  serviceToken: string;
  hostCapabilities?: readonly string[];
}): ReadOnlyStatusHostTransport {
  const parsedUrl = assertLoopbackHttpsUrl(input.baseUrl);
  const origin = `${parsedUrl.protocol}//${parsedUrl.host}`;
  const hostCapabilities = input.hostCapabilities ?? [STATE_DELTA_V2_STATUS_CAPABILITY];

  async function requestJson(params: {
    method: string;
    pathname: string;
    headers: Record<string, string>;
    body?: unknown;
    deadlineMonotonicMs: number;
    monotonicNow: () => number;
    recordedSizes: number[];
  }): Promise<Record<string, unknown>> {
    const remainingMs = Math.floor(params.deadlineMonotonicMs - params.monotonicNow());
    if (remainingMs <= 0) {
      throw new StateDeltaV2Error("ATTEMPT_DEADLINE", "跨进程 HTTPS 传输前单调截止已到");
    }

    let encodedBody: Buffer | undefined;
    if (params.body !== undefined) {
      encodedBody = serializeStateDeltaV2Json(params.body);
      params.recordedSizes.push(encodedBody.byteLength);
    }

    const reqHeaders: Record<string, string> = { ...params.headers };
    if (encodedBody) {
      reqHeaders["content-type"] = "application/json; charset=utf-8";
      reqHeaders["content-length"] = String(encodedBody.byteLength);
    }

    const response = await new Promise<{ statusCode: number; rawBody: Buffer }>((resolve, reject) => {
      let settled = false;
      let activeRes: http.IncomingMessage | null = null;
      const finish = (cb: () => void) => {
        if (settled) return;
        settled = true;
        clearTimeout(deadlineTimer);
        cb();
      };

      const req = https.request(
        `${origin}${params.pathname}`,
        {
          method: params.method,
          ca: input.caCertPem,
          rejectUnauthorized: true,
          headers: reqHeaders,
        },
        (res) => {
          activeRes = res;
          const chunks: Buffer[] = [];
          let received = 0;
          res.on("data", (chunk: Buffer) => {
            if (settled) return;
            if (params.monotonicNow() >= params.deadlineMonotonicMs) {
              finish(() =>
                reject(
                  new StateDeltaV2Error("ATTEMPT_DEADLINE", "跨进程 HTTPS 持续收包达到绝对单调截止时间"),
                ),
              );
              req.destroy();
              res.destroy();
              return;
            }
            received += chunk.byteLength;
            if (received >= STATE_DELTA_V2_LIMITS.httpJsonBodyBytesExclusive) {
              finish(() =>
                reject(
                  new StateDeltaV2Error(
                    "LIMIT_EXCEEDED",
                    "跨进程 HTTPS 响应 JSON 正文达到或超过 3,000,000 B 上限",
                  ),
                ),
              );
              req.destroy();
              res.destroy();
              return;
            }
            chunks.push(chunk);
          });
          res.on("aborted", () => {
            finish(() =>
              reject(new StateDeltaV2Error("ENGINE_FAILED", "跨进程 HTTPS 宿主连接在响应完成前中断")),
            );
          });
          res.on("end", () => {
            if (params.monotonicNow() >= params.deadlineMonotonicMs) {
              finish(() =>
                reject(
                  new StateDeltaV2Error("ATTEMPT_DEADLINE", "跨进程 HTTPS 响应完成时已超过绝对单调截止"),
                ),
              );
              return;
            }
            finish(() =>
              resolve({
                statusCode: res.statusCode ?? 500,
                rawBody: Buffer.concat(chunks),
              }),
            );
          });
        },
      );

      const deadlineTimer = setTimeout(() => {
        finish(() =>
          reject(new StateDeltaV2Error("ATTEMPT_DEADLINE", "跨进程 HTTPS 请求超过绝对单调截止时间")),
        );
        req.destroy();
        activeRes?.destroy();
      }, Math.max(1, remainingMs));

      req.on("error", (err) => {
        finish(() => {
          if (isTlsCertificateError(err)) {
            reject(new StateDeltaV2Error("UNAUTHORIZED", `宿主 TLS 证书未通过可信 CA 校验：${err.message}`));
            return;
          }
          reject(new StateDeltaV2Error("ENGINE_FAILED", `跨进程 HTTPS 宿主通信失败：${err.message}`));
        });
      });
      if (encodedBody) req.write(encodedBody);
      req.end();
    });

    assertHttpJsonBodyWithinLimit(response.rawBody);
    params.recordedSizes.push(response.rawBody.byteLength);

    let parsed: Record<string, unknown>;
    try {
      const text = new TextDecoder("utf-8", { fatal: true }).decode(response.rawBody);
      const val = JSON.parse(text);
      if (!val || typeof val !== "object" || Array.isArray(val)) {
        throw new Error("not object");
      }
      parsed = val as Record<string, unknown>;
    } catch {
      throw new StateDeltaV2Error("ENGINE_FAILED", "跨进程 HTTPS 宿主返回了非法 JSON 响应");
    }

    if (response.statusCode < 200 || response.statusCode >= 300) {
      const errObj = parsed.error as { code?: StateDeltaV2ErrorCode; message?: string } | undefined;
      if (errObj?.code && typeof errObj.code === "string") {
        throw new StateDeltaV2Error(errObj.code, errObj.message ?? errObj.code);
      }
      throw new StateDeltaV2Error(
        response.statusCode === 413 ? "LIMIT_EXCEEDED" : "ENGINE_FAILED",
        `跨进程 HTTPS 宿主返回异常状态码 ${response.statusCode}`,
      );
    }
    return parsed;
  }

  return {
    hostCapabilities,
    async executeReadOnlyStatus(
      reqInput: ReadOnlyStatusTransportInput,
    ): Promise<ReadOnlyStatusTransportOutput> {
      const httpJsonBodyBytes: number[] = [];
      let jobId: string | null = null;
      let cleanupToken: string | null = null;
      const contextHeaders: Record<string, string> = {
        "x-xchao-session-id": reqInput.sessionId,
        "x-xchao-user-id": reqInput.userId,
        "x-xchao-save-id": reqInput.saveId,
        "x-xchao-sealed-version": reqInput.sealedVersion,
        "x-xchao-artifact-id": reqInput.artifactId,
        "x-xchao-generation": String(reqInput.generation),
      };

      try {
        const remainingForCreate = Math.max(
          1,
          Math.floor(reqInput.deadlineMonotonicMs - reqInput.monotonicNow()),
        );
        const created = await requestJson({
          method: "POST",
          pathname: "/v2/host/jobs",
          headers: {
            "x-xchao-peer-id": input.peerId,
            authorization: `Bearer ${input.serviceToken}`,
          },
          body: {
            protocol: STATE_DELTA_V2_PROTOCOL,
            capability: STATE_DELTA_V2_STATUS_CAPABILITY,
            sessionId: reqInput.sessionId,
            userId: reqInput.userId,
            saveId: reqInput.saveId,
            sealedVersion: reqInput.sealedVersion,
            generation: reqInput.generation,
            artifactId: reqInput.artifactId,
            inputChunkCount: reqInput.inputChunks.length,
            inputManifestSha256: reqInput.inputManifestSha256,
            inputManifest: reqInput.inputManifest,
            remainingBudgetMs: remainingForCreate,
          },
          deadlineMonotonicMs: reqInput.deadlineMonotonicMs,
          monotonicNow: reqInput.monotonicNow,
          recordedSizes: httpJsonBodyBytes,
        });

        const tokens = created.tokens as Record<string, unknown> | undefined;
        if (
          typeof created.jobId !== "string" ||
          created.jobId.length === 0 ||
          !tokens ||
          typeof tokens.inputUpload !== "string" ||
          typeof tokens.execute !== "string" ||
          typeof tokens.outputRead !== "string" ||
          typeof tokens.cleanup !== "string"
        ) {
          throw new StateDeltaV2Error("ENGINE_FAILED", "认证宿主未返回有效作业或分权操作凭据");
        }
        jobId = created.jobId;
        cleanupToken = tokens.cleanup;

        for (const chunk of reqInput.inputChunks) {
          await requestJson({
            method: "PUT",
            pathname: `/v2/host/jobs/${encodeURIComponent(jobId)}/input/${chunk.index}`,
            headers: {
              ...contextHeaders,
              authorization: `Bearer ${tokens.inputUpload}`,
            },
            body: {
              protocol: STATE_DELTA_V2_PROTOCOL,
              index: chunk.index,
              byteLength: chunk.byteLength,
              sha256: chunk.sha256,
              bodyBase64: chunk.body.toString("base64"),
            },
            deadlineMonotonicMs: reqInput.deadlineMonotonicMs,
            monotonicNow: reqInput.monotonicNow,
            recordedSizes: httpJsonBodyBytes,
          });
        }

        const remainingForExec = Math.max(
          1,
          Math.floor(reqInput.deadlineMonotonicMs - reqInput.monotonicNow()),
        );
        const execResp = await requestJson({
          method: "POST",
          pathname: `/v2/host/jobs/${encodeURIComponent(jobId)}/execute`,
          headers: {
            ...contextHeaders,
            authorization: `Bearer ${tokens.execute}`,
          },
          body: {
            protocol: STATE_DELTA_V2_PROTOCOL,
            timeoutMs: remainingForExec,
          },
          deadlineMonotonicMs: reqInput.deadlineMonotonicMs,
          monotonicNow: reqInput.monotonicNow,
          recordedSizes: httpJsonBodyBytes,
        });

        const exitCode = Number(execResp.exitCode);
        const stdoutBytes = Buffer.from(String(execResp.stdoutBase64 ?? ""), "base64");
        const stderrBytes = Buffer.from(String(execResp.stderrBase64 ?? ""), "base64");
        const outputChunkCount = Number(execResp.outputChunkCount ?? 0);
        const outputManifest = (execResp.outputManifest ?? []) as StateDeltaV2FileManifestEntry[];

        const outputChunks: ReadOnlyStatusTransportChunk[] = [];
        for (let i = 0; i < outputChunkCount; i += 1) {
          const chunkResp = await requestJson({
            method: "GET",
            pathname: `/v2/host/jobs/${encodeURIComponent(jobId)}/output/${i}`,
            headers: {
              ...contextHeaders,
              authorization: `Bearer ${tokens.outputRead}`,
            },
            deadlineMonotonicMs: reqInput.deadlineMonotonicMs,
            monotonicNow: reqInput.monotonicNow,
            recordedSizes: httpJsonBodyBytes,
          });
          if (chunkResp.omitted === true) {
            continue;
          }
          const body = Buffer.from(String(chunkResp.bodyBase64 ?? ""), "base64");
          outputChunks.push({
            index: Number(chunkResp.index),
            byteLength: Number(chunkResp.byteLength),
            sha256: String(chunkResp.sha256 ?? ""),
            body,
          });
        }

        return {
          exitCode,
          stdoutBytes,
          stderrBytes,
          outputManifest,
          outputChunks,
          httpJsonBodyBytes,
        };
      } finally {
        if (jobId && cleanupToken && reqInput.deadlineMonotonicMs - reqInput.monotonicNow() > 0) {
          try {
            await requestJson({
              method: "DELETE",
              pathname: `/v2/host/jobs/${encodeURIComponent(jobId)}`,
              headers: {
                ...contextHeaders,
                authorization: `Bearer ${cleanupToken}`,
              },
              deadlineMonotonicMs: reqInput.deadlineMonotonicMs,
              monotonicNow: reqInput.monotonicNow,
              recordedSizes: [],
            });
          } catch {
            // 释放宿主临时缓存尽力而为，不覆盖主流程错误。
          }
        }
      }
    },
  };
}
