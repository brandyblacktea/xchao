import { timingSafeEqual } from "node:crypto";
import { lookup as dnsLookup } from "node:dns/promises";
import type http from "node:http";
import https from "node:https";
import net from "node:net";
import tls from "node:tls";

import {
  isBlockedIp,
  isBlockedIpv4,
  isBlockedIpv6,
  type HostLookupFn,
  type ResolvedHostAddress,
} from "@/ai/url-guard";

import {
  STATE_DELTA_V2_LIMITS,
  STATE_DELTA_V2_PROTOCOL,
  STATE_DELTA_V2_STATUS_CAPABILITY,
  StateDeltaV2Error,
  assertHttpJsonBodyWithinLimit,
  serializeStateDeltaV2Json,
  type StateDeltaV2ErrorCode,
} from "./protocol";
import type { StateDeltaV2FileManifestEntry } from "./staging";
import type {
  ReadOnlyStatusHostTransport,
  ReadOnlyStatusTransportChunk,
  ReadOnlyStatusTransportInput,
  ReadOnlyStatusTransportOutput,
} from "./status-service";

export const REMOTE_HOST_MIN_SERVICE_TOKEN_BYTES = 32;

const BLOCKED_STATIC_HOSTS = new Set([
  "localhost",
  "ip6-localhost",
  "ip6-loopback",
  "metadata",
  "metadata.google.internal",
  "metadata.goog",
  "instance-data",
  "host.docker.internal",
  "gateway.docker.internal",
]);

const ALWAYS_BLOCKED_METADATA_HOSTS = new Set([
  "metadata",
  "metadata.google.internal",
  "metadata.goog",
  "instance-data",
]);

const BLOCKED_HOST_SUFFIXES = [
  ".localhost",
  ".local",
  ".internal",
  ".home.arpa",
];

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

export class RemoteHostConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "RemoteHostConfigError";
  }
}

export interface RemoteHostClientConfig {
  readonly baseUrl: string;
  readonly origin: string;
  readonly originAllowlist: readonly string[];
  readonly peerId: string;
  readonly serviceToken: string;
  readonly caCertPem?: string;
  readonly hostCapabilities: readonly string[];
  readonly allowTestPrivateNetwork: boolean;
}

export interface RemoteHostDiagPayload {
  protocol: string;
  ok: boolean;
  python: string | null;
  numpy: string | null;
  manifestOk: boolean;
  artifacts?: Record<string, boolean>;
  currentArtifactId: string | null;
  newSaveArtifactId?: string | null;
  hostCapabilities: string[];
  allowedArtifacts: string[];
  activeJobs: number;
  maxConcurrentJobs: number;
  usedMemoryBytes: number;
  maxMemoryBytes: number;
}

export interface RemoteReadOnlyStatusHostTransport extends ReadOnlyStatusHostTransport {
  probeDiag(timeoutMs?: number, monotonicNow?: () => number): Promise<RemoteHostDiagPayload>;
}

function safeTextEqual(a: string, b: string): boolean {
  const bufA = Buffer.from(a, "utf8");
  const bufB = Buffer.from(b, "utf8");
  if (bufA.byteLength !== bufB.byteLength) return false;
  return timingSafeEqual(bufA, bufB);
}

function stripBrackets(hostname: string): string {
  return hostname.startsWith("[") && hostname.endsWith("]")
    ? hostname.slice(1, -1)
    : hostname;
}

function hasVercelDeploymentEnv(env: Readonly<Record<string, string | undefined>>): boolean {
  return (
    (env.VERCEL ?? "").trim().length > 0 ||
    (env.VERCEL_ENV ?? "").trim().length > 0 ||
    (env.VERCEL_URL ?? "").trim().length > 0 ||
    (env.VERCEL_PROJECT_ID ?? "").trim().length > 0 ||
    (env.VERCEL_GIT_COMMIT_SHA ?? "").trim().length > 0 ||
    (env.NEXT_PUBLIC_VERCEL_ENV ?? "").trim().length > 0
  );
}

function normalizePem(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed.includes("\n") && trimmed.includes("\\n")) {
    return trimmed.replace(/\\n/g, "\n").trim();
  }
  return trimmed;
}

function parseHttpsOriginUrl(raw: string, label: string): URL {
  if (raw.length === 0 || raw.trim() !== raw) {
    throw new RemoteHostConfigError(`${label} 不能为空且不可含首尾空白`);
  }
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    throw new RemoteHostConfigError(`${label} 不是合法 HTTPS Origin URL`);
  }
  if (parsed.protocol !== "https:") {
    throw new RemoteHostConfigError(`${label} 仅允许 https:// 协议，拒绝明文或未知协议`);
  }
  if (parsed.username !== "" || parsed.password !== "") {
    throw new RemoteHostConfigError(`${label} 严禁包含内嵌用户名或口令`);
  }
  if (parsed.search !== "" || parsed.hash !== "" || (parsed.pathname !== "/" && parsed.pathname !== "")) {
    throw new RemoteHostConfigError(`${label} 仅允许纯 Origin（scheme+host+port），不可携带路径、查询参数或锚点`);
  }
  return parsed;
}

/** 校验 IP 是否始终被禁（云元数据 169.254.0.0/16、0.0.0.0/8、链路本地 fe80::/10、组播等，即使测试态也不允许）。 */
function isAlwaysForbiddenIp(rawIp: string): boolean {
  const bare = stripBrackets(rawIp.trim()).split("%")[0] ?? "";
  const family = net.isIP(bare);
  if (family === 4) {
    const parts = bare.split(".").map(Number);
    const a = parts[0] ?? 0;
    const b = parts[1] ?? 0;
    if (a === 0) return true; // 0.0.0.0/8
    if (a === 169 && b === 254) return true; // 169.254.0.0/16 云元数据
    if (a >= 224) return true; // 组播与保留
    return false;
  }
  if (family === 6) {
    const lower = bare.toLowerCase();
    if (lower === "::" || lower.startsWith("fe80:") || lower.startsWith("fe9") || lower.startsWith("fea") || lower.startsWith("feb") || lower.startsWith("ff")) {
      return true;
    }
    // 兼容 IPv4-mapped IPv6（如 ::ffff:169.254.169.254 或 ::ffff:a9fe:a9fe）：若在通用 isBlockedIpv6 下仅对非回环/非 RFC1918 的元数据进行拦截
    if (lower.includes("::ffff:")) {
      const tail = lower.split("::ffff:")[1] ?? "";
      if (net.isIP(tail) === 4) {
        return isAlwaysForbiddenIp(tail);
      }
      if (tail.startsWith("a9fe:") || tail.startsWith("0:")) return true;
    }
    return false;
  }
  return true;
}

function isIpAllowedForTarget(ip: string, allowTestPrivateNetwork: boolean): boolean {
  if (!allowTestPrivateNetwork) {
    return !isBlockedIp(ip);
  }
  const bare = stripBrackets(ip.trim()).split("%")[0] ?? "";
  const family = net.isIP(bare);
  if (family === 0) return false;
  if (isAlwaysForbiddenIp(bare)) return false;
  if (family === 4) {
    // 非 Vercel 测试容器网络仅放行回环与 RFC1918 私网；仍阻断 169.254/0/100.64/保留段
    if (!isBlockedIpv4(bare)) return true;
    const parts = bare.split(".").map(Number);
    const a = parts[0] ?? 0;
    const b = parts[1] ?? 0;
    if (a === 127) return true;
    if (a === 10) return true;
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 192 && b === 168) return true;
    return false;
  }
  if (family === 6) {
    if (!isBlockedIpv6(bare)) return true;
    const lower = bare.toLowerCase();
    if (lower === "::1" || lower === "0:0:0:0:0:0:0:1") return true;
    if (lower.startsWith("fc") || lower.startsWith("fd")) return true; // 容器 IPv6 ULA
    if (lower.startsWith("::ffff:")) {
      const tail = lower.split("::ffff:")[1] ?? "";
      if (net.isIP(tail) === 4) {
        return isIpAllowedForTarget(tail, true);
      }
    }
    return false;
  }
  return false;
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

/**
 * 解析并严格校验远端只读宿主客户端配置（Fail-Closed）：
 * - 强制 `https:`、禁止内嵌凭据/路径/查询参数；
 * - 校验 `V2_HOST_BASE_URL` 精确命中 `V2_HOST_ORIGIN_ALLOWLIST`；
 * - `V2_HOST_SERVICE_TOKEN` >= 32 字节且严禁复用站点/引擎/定时/来源签名密钥。
 */
export function parseRemoteHostClientConfig(
  env: Readonly<Record<string, string | undefined>> = process.env,
): RemoteHostClientConfig {
  const rawBaseUrl = env.V2_HOST_BASE_URL;
  if (typeof rawBaseUrl !== "string" || rawBaseUrl.length === 0) {
    throw new RemoteHostConfigError("缺少远端只读宿主地址 V2_HOST_BASE_URL");
  }
  const parsedBase = parseHttpsOriginUrl(rawBaseUrl, "V2_HOST_BASE_URL");

  const rawAllowlist = env.V2_HOST_ORIGIN_ALLOWLIST;
  if (typeof rawAllowlist !== "string" || rawAllowlist.trim().length === 0) {
    throw new RemoteHostConfigError("缺少远端只读宿主白名单 V2_HOST_ORIGIN_ALLOWLIST");
  }
  const allowlistItems = rawAllowlist
    .split(",")
    .map((item) => item.trim())
    .filter((item) => item.length > 0);
  if (allowlistItems.length === 0) {
    throw new RemoteHostConfigError("V2_HOST_ORIGIN_ALLOWLIST 不能为空");
  }
  const originAllowlist = allowlistItems.map(
    (item) => parseHttpsOriginUrl(item, "V2_HOST_ORIGIN_ALLOWLIST").origin,
  );
  if (!originAllowlist.includes(parsedBase.origin)) {
    throw new RemoteHostConfigError(
      `V2_HOST_BASE_URL Origin (${parsedBase.origin}) 未命中 V2_HOST_ORIGIN_ALLOWLIST`,
    );
  }

  const peerId = env.V2_HOST_PEER_ID;
  if (typeof peerId !== "string" || peerId.length === 0 || peerId.trim() !== peerId) {
    throw new RemoteHostConfigError("V2_HOST_PEER_ID 不能为空且不可含首尾空白");
  }

  const serviceToken = env.V2_HOST_SERVICE_TOKEN;
  if (typeof serviceToken !== "string" || serviceToken.length === 0 || serviceToken.trim() !== serviceToken) {
    throw new RemoteHostConfigError("V2_HOST_SERVICE_TOKEN 不能为空且不可含首尾空白");
  }
  if (Buffer.byteLength(serviceToken, "utf8") < REMOTE_HOST_MIN_SERVICE_TOKEN_BYTES) {
    throw new RemoteHostConfigError(
      `V2_HOST_SERVICE_TOKEN 长度不足，至少需要 ${REMOTE_HOST_MIN_SERVICE_TOKEN_BYTES} 字节`,
    );
  }

  for (const forbiddenSecretName of [
    "ENGINE_TOKEN",
    "APP_SECRET",
    "CRON_SECRET",
    "V2_PROVENANCE_SECRET",
    "V2_PROVENANCE_PREV_SECRET",
  ] as const) {
    const other = env[forbiddenSecretName];
    if (typeof other === "string" && other.length > 0 && safeTextEqual(serviceToken, other)) {
      throw new RemoteHostConfigError(
        `V2_HOST_SERVICE_TOKEN 严禁复用 ${forbiddenSecretName}，必须配置独立高熵服务凭据`,
      );
    }
  }

  let caCertPem: string | undefined;
  const rawCa = env.V2_HOST_CA_CERT_PEM;
  if (typeof rawCa === "string" && rawCa.trim().length > 0) {
    const normalized = normalizePem(rawCa);
    if (!normalized.includes("-----BEGIN CERTIFICATE-----")) {
      throw new RemoteHostConfigError("V2_HOST_CA_CERT_PEM 必须为合法 PEM 证书内容");
    }
    caCertPem = normalized;
  }

  const wantsTestPrivateNet = env.V2_HOST_ALLOW_TEST_PRIVATE_NETWORK === "1";
  if (wantsTestPrivateNet && hasVercelDeploymentEnv(env)) {
    throw new RemoteHostConfigError("部署环境禁止启用 V2_HOST_ALLOW_TEST_PRIVATE_NETWORK");
  }
  const allowTestPrivateNetwork = wantsTestPrivateNet && !hasVercelDeploymentEnv(env);

  return {
    baseUrl: parsedBase.origin,
    origin: parsedBase.origin,
    originAllowlist: Object.freeze(originAllowlist),
    peerId,
    serviceToken,
    ...(caCertPem ? { caCertPem } : {}),
    hostCapabilities: Object.freeze([STATE_DELTA_V2_STATUS_CAPABILITY]),
    allowTestPrivateNetwork,
  };
}

/**
 * 解析并校验远端宿主 DNS 目标与固定地址绑定（严格复用 url-guard SSRF 拦截且受单调预算约束）。
 */
export async function resolveSafeRemoteHostTarget(params: {
  baseUrl: string;
  originAllowlist: readonly string[];
  deadlineMonotonicMs: number;
  monotonicNow?: () => number;
  lookupFn?: HostLookupFn;
  allowTestPrivateNetwork?: boolean;
}): Promise<{
  url: URL;
  origin: string;
  hostname: string;
  addresses: readonly ResolvedHostAddress[];
}> {
  const monotonicNow = params.monotonicNow ?? (() => performance.now());
  const lookupFn = params.lookupFn ?? ((host, opts) => dnsLookup(host, opts));
  const allowTestPrivate = params.allowTestPrivateNetwork === true;

  let parsed: URL;
  try {
    parsed = parseHttpsOriginUrl(params.baseUrl, "V2_HOST_BASE_URL");
  } catch (err) {
    throw new StateDeltaV2Error(
      "INVALID_REQUEST",
      err instanceof Error ? err.message : "远端只读宿主地址无效",
    );
  }

  if (!params.originAllowlist.includes(parsed.origin)) {
    throw new StateDeltaV2Error(
      "FORBIDDEN",
      `远端只读宿主 Origin (${parsed.origin}) 不在允许白名单内`,
    );
  }

  const bareHost = stripBrackets(parsed.hostname.toLowerCase()).replace(/\.+$/, "");
  if (!bareHost) {
    throw new StateDeltaV2Error("INVALID_REQUEST", "远端只读宿主缺少合法主机名");
  }

  if (ALWAYS_BLOCKED_METADATA_HOSTS.has(bareHost)) {
    throw new StateDeltaV2Error("FORBIDDEN", "禁止访问云元数据主机地址");
  }
  if (
    !allowTestPrivate &&
    (BLOCKED_STATIC_HOSTS.has(bareHost) || BLOCKED_HOST_SUFFIXES.some((s) => bareHost.endsWith(s)))
  ) {
    throw new StateDeltaV2Error("FORBIDDEN", "禁止访问本地、内网或保留主机名");
  }

  const literalFamily = net.isIP(bareHost);
  if (literalFamily === 4 || literalFamily === 6) {
    if (!isIpAllowedForTarget(bareHost, allowTestPrivate)) {
      throw new StateDeltaV2Error("FORBIDDEN", "禁止访问回环、私网、云元数据或保留 IP 地址");
    }
    return {
      url: parsed,
      origin: parsed.origin,
      hostname: bareHost,
      addresses: Object.freeze([{ address: bareHost, family: literalFamily }]),
    };
  }

  const remainingMs = Math.floor(params.deadlineMonotonicMs - monotonicNow());
  if (remainingMs <= 0) {
    throw new StateDeltaV2Error("ATTEMPT_DEADLINE", "远端只读宿主 DNS 解析前单调截止已到");
  }

  let timer: ReturnType<typeof setTimeout> | undefined;
  let records: Array<{ address: string; family: number }>;
  try {
    records = await Promise.race([
      lookupFn(bareHost, { all: true, verbatim: true }),
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => {
          reject(new StateDeltaV2Error("ATTEMPT_DEADLINE", "远端只读宿主 DNS 解析超过单调截止时间"));
        }, Math.max(1, remainingMs));
      }),
    ]);
  } catch (err) {
    if (err instanceof StateDeltaV2Error) throw err;
    throw new StateDeltaV2Error("ENGINE_FAILED", "远端只读宿主域名解析失败，已拒绝出站");
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }

  if (monotonicNow() >= params.deadlineMonotonicMs) {
    throw new StateDeltaV2Error("ATTEMPT_DEADLINE", "远端只读宿主 DNS 解析后达到单调截止");
  }
  if (!Array.isArray(records) || records.length === 0) {
    throw new StateDeltaV2Error("ENGINE_FAILED", "远端只读宿主域名未返回任何可用地址");
  }

  const verified: ResolvedHostAddress[] = [];
  const seen = new Set<string>();
  for (const record of records) {
    const addr = typeof record?.address === "string" ? record.address.trim() : "";
    const family = net.isIP(addr);
    if ((family !== 4 && family !== 6) || !isIpAllowedForTarget(addr, allowTestPrivate)) {
      throw new StateDeltaV2Error("FORBIDDEN", "远端只读宿主解析命中受禁内网、回环或云元数据 IP");
    }
    const dedupeKey = `${family}:${addr}`;
    if (!seen.has(dedupeKey)) {
      seen.add(dedupeKey);
      verified.push({ address: addr, family });
    }
  }

  if (verified.length === 0) {
    throw new StateDeltaV2Error("ENGINE_FAILED", "远端只读宿主域名未产生有效可连地址");
  }

  return {
    url: parsed,
    origin: parsed.origin,
    hostname: bareHost,
    addresses: Object.freeze(verified),
  };
}

function createRemotePinnedLookup(
  expectedHostname: string,
  verifiedAddresses: readonly ResolvedHostAddress[],
  allowTestPrivateNetwork: boolean,
): net.LookupFunction {
  const normalizedExpected = stripBrackets(expectedHostname.toLowerCase()).replace(/\.+$/, "");
  if (
    !Array.isArray(verifiedAddresses) ||
    verifiedAddresses.length === 0 ||
    verifiedAddresses.some(
      (entry) => (entry.family !== 4 && entry.family !== 6) || !isIpAllowedForTarget(entry.address, allowTestPrivateNetwork),
    )
  ) {
    throw new StateDeltaV2Error("FORBIDDEN", "远端宿主连接器缺少合法的已验证地址");
  }
  const snapshot = verifiedAddresses.map((entry) => ({
    address: entry.address,
    family: entry.family,
  }));

  return (hostname, options, callback) => {
    const cb = (typeof options === "function" ? options : callback) as (
      err: NodeJS.ErrnoException | null,
      address: string | Array<{ address: string; family: number }>,
      family?: number,
    ) => void;
    const opts = typeof options === "object" && options !== null ? options : {};
    const requested = stripBrackets(String(hostname ?? "").toLowerCase()).replace(/\.+$/, "");
    if (requested !== normalizedExpected) {
      const err = new StateDeltaV2Error(
        "FORBIDDEN",
        `连接主机名不匹配：期望 ${normalizedExpected}，收到 ${requested}`,
      ) as NodeJS.ErrnoException;
      err.code = "ERR_SSRF_HOSTNAME_MISMATCH";
      process.nextTick(() => cb(err, "", 4));
      return;
    }

    const wantedFamily = opts.family === 4 || opts.family === 6 ? opts.family : 0;
    const matching = wantedFamily ? snapshot.filter((a) => a.family === wantedFamily) : snapshot;
    if (matching.length === 0) {
      const err = new Error(`已验证地址中不含 IPv${wantedFamily} 记录`) as NodeJS.ErrnoException;
      err.code = "ENOTFOUND";
      process.nextTick(() => cb(err, "", wantedFamily || 4));
      return;
    }

    if (opts.all) {
      process.nextTick(() => cb(null, matching.map((a) => ({ address: a.address, family: a.family }))));
      return;
    }
    process.nextTick(() => cb(null, matching[0]!.address, matching[0]!.family));
  };
}

/**
 * 创建面向生产受控灰度的远端 HTTPS 只读宿主传输适配器：
 * - 强制 `https:`、Origin 白名单校验、禁止重定向、SSRF DNS/IP 固定解析；
 * - 严格 TLS 校验证书（系统 CA + 可选附加 V2_HOST_CA_CERT_PEM，绝不设 rejectUnauthorized: false）；
 * - 同一 `deadlineMonotonicMs` 单调截止贯通 DNS 与每一跳请求。
 */
export function createRemoteReadOnlyStatusTransport(
  config: RemoteHostClientConfig,
  options?: { lookupFn?: HostLookupFn },
): RemoteReadOnlyStatusHostTransport {
  const caOption = config.caCertPem
    ? [...tls.rootCertificates, config.caCertPem]
    : undefined;

  async function requestJson(params: {
    method: string;
    pathname: string;
    headers: Record<string, string>;
    body?: unknown;
    deadlineMonotonicMs: number;
    monotonicNow: () => number;
    recordedSizes: number[];
    pinnedHostname: string;
    pinnedLookup: net.LookupFunction;
  }): Promise<Record<string, unknown>> {
    const remainingMs = Math.floor(params.deadlineMonotonicMs - params.monotonicNow());
    if (remainingMs <= 0) {
      throw new StateDeltaV2Error("ATTEMPT_DEADLINE", "远端 HTTPS 传输前单调截止已到");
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

    const targetUrl = `${config.origin}${params.pathname}`;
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
        targetUrl,
        {
          method: params.method,
          headers: reqHeaders,
          lookup: params.pinnedLookup,
          ...(net.isIP(params.pinnedHostname) === 0 ? { servername: params.pinnedHostname } : {}),
          ...(caOption ? { ca: caOption } : {}),
          rejectUnauthorized: true,
        },
        (res) => {
          activeRes = res;
          const statusCode = res.statusCode ?? 500;
          if ((statusCode >= 300 && statusCode < 400) || typeof res.headers.location === "string") {
            finish(() =>
              reject(new StateDeltaV2Error("UNAUTHORIZED", "禁止远端只读宿主返回 HTTP 重定向响应")),
            );
            req.destroy();
            res.destroy();
            return;
          }

          const chunks: Buffer[] = [];
          let received = 0;
          res.on("data", (chunk: Buffer) => {
            if (settled) return;
            if (params.monotonicNow() >= params.deadlineMonotonicMs) {
              finish(() =>
                reject(new StateDeltaV2Error("ATTEMPT_DEADLINE", "远端 HTTPS 持续收包达到绝对单调截止")),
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
                    "远端 HTTPS 响应 JSON 正文达到或超过 3,000,000 B 上限",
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
              reject(new StateDeltaV2Error("ENGINE_FAILED", "远端 HTTPS 宿主连接在响应完成前中断")),
            );
          });
          res.on("end", () => {
            if (params.monotonicNow() >= params.deadlineMonotonicMs) {
              finish(() =>
                reject(new StateDeltaV2Error("ATTEMPT_DEADLINE", "远端 HTTPS 响应完成时已超过绝对单调截止")),
              );
              return;
            }
            finish(() =>
              resolve({
                statusCode,
                rawBody: Buffer.concat(chunks),
              }),
            );
          });
        },
      );

      const deadlineTimer = setTimeout(() => {
        finish(() =>
          reject(new StateDeltaV2Error("ATTEMPT_DEADLINE", "远端 HTTPS 请求超过绝对单调截止时间")),
        );
        req.destroy();
        activeRes?.destroy();
      }, Math.max(1, remainingMs));

      req.on("error", (err) => {
        finish(() => {
          if (err instanceof StateDeltaV2Error) {
            reject(err);
            return;
          }
          if (isTlsCertificateError(err)) {
            reject(new StateDeltaV2Error("UNAUTHORIZED", `远端宿主 TLS 证书校验失败：${err.message}`));
            return;
          }
          reject(new StateDeltaV2Error("ENGINE_FAILED", `远端 HTTPS 宿主通信失败：${err.message}`));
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
      throw new StateDeltaV2Error("ENGINE_FAILED", "远端 HTTPS 宿主返回了非法 JSON 响应");
    }

    if (response.statusCode < 200 || response.statusCode >= 300) {
      const errObj = parsed.error as { code?: StateDeltaV2ErrorCode; message?: string } | undefined;
      if (errObj?.code && typeof errObj.code === "string") {
        throw new StateDeltaV2Error(errObj.code, errObj.message ?? errObj.code);
      }
      throw new StateDeltaV2Error(
        response.statusCode === 413 ? "LIMIT_EXCEEDED" : "ENGINE_FAILED",
        `远端 HTTPS 宿主返回异常状态码 ${response.statusCode}`,
      );
    }
    return parsed;
  }

  return {
    hostCapabilities: config.hostCapabilities,

    async probeDiag(
      timeoutMs = 5_000,
      monotonicNow: () => number = () => performance.now(),
    ): Promise<RemoteHostDiagPayload> {
      const deadlineMonotonicMs = monotonicNow() + Math.max(1, Math.min(timeoutMs, 10_000));
      const target = await resolveSafeRemoteHostTarget({
        baseUrl: config.baseUrl,
        originAllowlist: config.originAllowlist,
        deadlineMonotonicMs,
        monotonicNow,
        lookupFn: options?.lookupFn,
        allowTestPrivateNetwork: config.allowTestPrivateNetwork,
      });
      const pinnedLookup = createRemotePinnedLookup(
        target.hostname,
        target.addresses,
        config.allowTestPrivateNetwork,
      );
      const payload = await requestJson({
        method: "GET",
        pathname: "/v2/host/diag",
        headers: {
          "x-xchao-peer-id": config.peerId,
          authorization: `Bearer ${config.serviceToken}`,
        },
        deadlineMonotonicMs,
        monotonicNow,
        recordedSizes: [],
        pinnedHostname: target.hostname,
        pinnedLookup,
      });
      return payload as unknown as RemoteHostDiagPayload;
    },

    async executeReadOnlyStatus(
      reqInput: ReadOnlyStatusTransportInput,
    ): Promise<ReadOnlyStatusTransportOutput> {
      const target = await resolveSafeRemoteHostTarget({
        baseUrl: config.baseUrl,
        originAllowlist: config.originAllowlist,
        deadlineMonotonicMs: reqInput.deadlineMonotonicMs,
        monotonicNow: reqInput.monotonicNow,
        lookupFn: options?.lookupFn,
        allowTestPrivateNetwork: config.allowTestPrivateNetwork,
      });
      const pinnedLookup = createRemotePinnedLookup(
        target.hostname,
        target.addresses,
        config.allowTestPrivateNetwork,
      );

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
            "x-xchao-peer-id": config.peerId,
            authorization: `Bearer ${config.serviceToken}`,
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
          pinnedHostname: target.hostname,
          pinnedLookup,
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
          throw new StateDeltaV2Error("ENGINE_FAILED", "远端宿主未返回有效作业或分权操作凭据");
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
            pinnedHostname: target.hostname,
            pinnedLookup,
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
          pinnedHostname: target.hostname,
          pinnedLookup,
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
            pinnedHostname: target.hostname,
            pinnedLookup,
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
              pinnedHostname: target.hostname,
              pinnedLookup,
            });
          } catch {
            // 释放远端宿主临时缓存尽力而为，不覆盖主流程错误。
          }
        }
      }
    },
  };
}
