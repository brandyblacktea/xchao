import { X509Certificate, timingSafeEqual } from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import https from "node:https";
import path from "node:path";
import tls from "node:tls";
import { fileURLToPath } from "node:url";

import { ambientSecrets, redactLog } from "@/lib/redact";

import {
  DEFAULT_HOST_MAX_CONCURRENT_JOBS,
  DEFAULT_HOST_MAX_MEMORY_BYTES,
  HOST_SENSITIVE_ENV_ALLOWLIST,
  HostConfigError,
  findSensitiveEnvKeys,
  parseHostServiceTokenDigests,
  startAuthenticatedReadOnlyStatusHost,
  type AuthenticatedReadOnlyStatusHost,
  type HostAuditEntry,
} from "./host-auth";
import { STATE_DELTA_V2_STATUS_CAPABILITY } from "./protocol";

export const DEFAULT_HOST_ALLOWED_ARTIFACTS = [
  "v1.5-j1-aa0f6fa",
  "v1.5.1-evlog-9b72bec",
] as const;

export interface HostServerConfig {
  peerId: string;
  serviceTokenSha256: string;
  serviceTokenPrevSha256: string | null;
  allowedArtifactIds: readonly string[];
  artifactCapabilities: Readonly<Record<string, readonly string[]>>;
  maxConcurrentJobs: number;
  maxMemoryBytes: number;
  listenHost: string;
  listenPort: number;
  tls: { serverCertPem: string; serverKeyPem: string } | null;
  allowPlainHttpBehindProxy: boolean;
}

function normalizePemMaterial(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed.includes("\n") && trimmed.includes("\\n")) {
    return trimmed.replace(/\\n/g, "\n").trim();
  }
  return trimmed;
}

function readOptionalPemOrFile(
  env: Readonly<Record<string, string | undefined>>,
  inlineVar: string,
  fileVar: string,
): string | null {
  const inlineRaw = env[inlineVar];
  if (typeof inlineRaw === "string" && inlineRaw.trim().length > 0) {
    return normalizePemMaterial(inlineRaw);
  }
  const filePathRaw = env[fileVar];
  if (typeof filePathRaw === "string" && filePathRaw.trim().length > 0) {
    const filePath = filePathRaw.trim();
    try {
      const content = fs.readFileSync(filePath, "utf8").trim();
      if (!content) {
        throw new HostConfigError(`${fileVar} 指向的 PEM 文件为空`);
      }
      return content;
    } catch (err) {
      if (err instanceof HostConfigError) throw err;
      throw new HostConfigError(`无法读取 ${fileVar} 指向的证书或私钥文件`);
    }
  }
  return null;
}

function parsePositiveIntEnv(
  raw: string | undefined,
  defaultValue: number,
  varName: string,
): number {
  if (raw === undefined || raw === "") return defaultValue;
  const trimmed = raw.trim();
  if (!/^\d+$/.test(trimmed)) {
    throw new HostConfigError(`${varName} 必须是正整数`);
  }
  const value = Number(trimmed);
  if (!Number.isSafeInteger(value) || value < 1) {
    throw new HostConfigError(`${varName} 必须是大于 0 的整数`);
  }
  return value;
}

function parseListenPort(env: Readonly<Record<string, string | undefined>>): number {
  const raw = env.V2_HOST_PORT ?? env.PORT;
  if (raw === undefined || raw === "") return 8080;
  const trimmed = raw.trim();
  if (!/^\d+$/.test(trimmed)) {
    throw new HostConfigError("宿主端口 V2_HOST_PORT / PORT 必须是 0–65535 整数");
  }
  const port = Number(trimmed);
  if (!Number.isSafeInteger(port) || port < 0 || port > 65535) {
    throw new HostConfigError("宿主端口 V2_HOST_PORT / PORT 超出有效范围 0–65535");
  }
  return port;
}

function parseAllowedArtifacts(
  raw: string | undefined,
): { ids: string[]; capabilities: Record<string, readonly string[]> } {
  const effective = (raw ?? DEFAULT_HOST_ALLOWED_ARTIFACTS.join(",")).trim();
  if (effective.length === 0) {
    throw new HostConfigError("V2_HOST_ALLOWED_ARTIFACTS 不能为空");
  }
  const ids = effective
    .split(",")
    .map((item) => item.trim())
    .filter((item) => item.length > 0);
  if (ids.length === 0) {
    throw new HostConfigError("V2_HOST_ALLOWED_ARTIFACTS 未包含合法制品标识");
  }
  const capabilities: Record<string, readonly string[]> = {};
  for (const id of ids) {
    capabilities[id] = [STATE_DELTA_V2_STATUS_CAPABILITY];
  }
  return { ids, capabilities };
}

/**
 * 解析并校验独立只读宿主服务端启动配置（Fail-Closed）：
 * 1. 先执行 SUSPICIOUS_HOST_ENV_RE 强扫（仅显式放行 V2_HOST_SERVICE_TOKEN[_PREV]_SHA256）；
 * 2. 强制拦截任何 V2_PROVENANCE_* / 数据库 / 会话 / LLM 环境变量；
 * 3. 核验对端标识、主备凭据摘要、并发与分片内存上限及 TLS 配置。
 */
export function parseHostServerConfig(
  env: Readonly<Record<string, string | undefined>> = process.env,
): HostServerConfig {
  const leaked = findSensitiveEnvKeys(env, HOST_SENSITIVE_ENV_ALLOWLIST);
  const provenanceVars = Object.keys(env).filter(
    (key) => /^V2_PROVENANCE_/i.test(key) && env[key] !== undefined,
  );
  const forbidden = [...new Set([...leaked, ...provenanceVars])];
  if (forbidden.length > 0) {
    throw new HostConfigError(
      `只读宿主环境检测到禁止携带的敏感或网页/数据库变量，拒绝启动：${forbidden.join(", ")}`,
    );
  }

  const rawPeerId = env.V2_HOST_ALLOWED_PEER_ID;
  if (typeof rawPeerId !== "string" || rawPeerId.length === 0 || rawPeerId.trim() !== rawPeerId) {
    throw new HostConfigError("缺少有效宿主允许对端标识 V2_HOST_ALLOWED_PEER_ID");
  }

  const { primarySha256, prevSha256 } = parseHostServiceTokenDigests(env);
  const { ids, capabilities } = parseAllowedArtifacts(env.V2_HOST_ALLOWED_ARTIFACTS);
  const maxConcurrentJobs = parsePositiveIntEnv(
    env.V2_HOST_MAX_CONCURRENT_JOBS,
    DEFAULT_HOST_MAX_CONCURRENT_JOBS,
    "V2_HOST_MAX_CONCURRENT_JOBS",
  );
  const maxMemoryBytes = parsePositiveIntEnv(
    env.V2_HOST_MAX_MEMORY_BYTES,
    DEFAULT_HOST_MAX_MEMORY_BYTES,
    "V2_HOST_MAX_MEMORY_BYTES",
  );

  const listenHostRaw = env.V2_HOST_LISTEN_HOST;
  const listenHost =
    typeof listenHostRaw === "string" && listenHostRaw.trim().length > 0
      ? listenHostRaw.trim()
      : "0.0.0.0";
  const listenPort = parseListenPort(env);

  const serverCertPem = readOptionalPemOrFile(
    env,
    "V2_HOST_TLS_CERT_PEM",
    "V2_HOST_TLS_CERT_FILE",
  );
  const serverKeyPem = readOptionalPemOrFile(
    env,
    "V2_HOST_TLS_KEY_PEM",
    "V2_HOST_TLS_KEY_FILE",
  );
  if ((serverCertPem === null) !== (serverKeyPem === null)) {
    throw new HostConfigError("宿主 TLS 证书与私钥必须成对配置，不可半配");
  }

  const allowPlainHttpBehindProxy = env.V2_HOST_EDGE_TLS_TERMINATION === "1";
  if (serverCertPem === null && !allowPlainHttpBehindProxy) {
    throw new HostConfigError(
      "宿主缺少容器内 TLS 证书（V2_HOST_TLS_CERT_PEM/KEY_PEM），且未显式启用边缘 TLS 终止（V2_HOST_EDGE_TLS_TERMINATION=1）",
    );
  }

  return {
    peerId: rawPeerId,
    serviceTokenSha256: primarySha256,
    serviceTokenPrevSha256: prevSha256,
    allowedArtifactIds: ids,
    artifactCapabilities: capabilities,
    maxConcurrentJobs,
    maxMemoryBytes,
    listenHost,
    listenPort,
    tls:
      serverCertPem && serverKeyPem
        ? { serverCertPem, serverKeyPem }
        : null,
    allowPlainHttpBehindProxy,
  };
}

/** 启动独立只读 status 宿主服务进程实例（零数据库依赖）。 */
export async function startStandaloneReadOnlyHostServer(
  env: Readonly<Record<string, string | undefined>> = process.env,
  extra?: {
    workRootDir?: string;
    pythonBin?: string;
    rootDir?: string;
    onAuditLog?: (entry: HostAuditEntry) => void;
    monotonicNow?: () => number;
  },
): Promise<AuthenticatedReadOnlyStatusHost> {
  const config = parseHostServerConfig(env);
  return startAuthenticatedReadOnlyStatusHost({
    tls: config.tls,
    allowPlainHttpBehindProxy: config.allowPlainHttpBehindProxy,
    peerId: config.peerId,
    serviceTokenSha256: config.serviceTokenSha256,
    serviceTokenPrevSha256: config.serviceTokenPrevSha256 ?? undefined,
    allowedArtifactIds: config.allowedArtifactIds,
    artifactCapabilities: config.artifactCapabilities,
    maxConcurrentJobs: config.maxConcurrentJobs,
    maxMemoryBytes: config.maxMemoryBytes,
    listenHost: config.listenHost,
    listenPort: config.listenPort,
    workRootDir: extra?.workRootDir,
    pythonBin: extra?.pythonBin,
    rootDir: extra?.rootDir,
    monotonicNow: extra?.monotonicNow,
    onAuditLog:
      extra?.onAuditLog ??
      ((entry) => {
        process.stdout.write(`${JSON.stringify(entry)}\n`);
      }),
  });
}

/** 供 OCI 容器 HEALTHCHECK 调用的本机 `/healthz` 存活探测（不打印任何凭据）。 */
export async function runHostHealthcheck(
  env: Readonly<Record<string, string | undefined>> = process.env,
): Promise<number> {
  const port = parseListenPort(env);
  const certPem = readOptionalPemOrFile(
    env,
    "V2_HOST_TLS_CERT_PEM",
    "V2_HOST_TLS_CERT_FILE",
  );
  const caPem = readOptionalPemOrFile(
    env,
    "V2_HOST_TLS_CA_CERT_PEM",
    "V2_HOST_TLS_CA_CERT_FILE",
  );
  const isTls = certPem !== null;

  const leafMatch = certPem
    ? /-----BEGIN CERTIFICATE-----[\s\S]+?-----END CERTIFICATE-----/.exec(certPem)?.[0] ?? certPem
    : null;
  const expectedFp256 = leafMatch ? new X509Certificate(leafMatch).fingerprint256 : null;

  return new Promise<number>((resolve) => {
    const req = isTls
      ? https.request(
          {
            host: "127.0.0.1",
            port,
            path: "/healthz",
            method: "GET",
            ca: [...tls.rootCertificates, ...(caPem ? [caPem] : []), ...(certPem ? [certPem] : [])],
            rejectUnauthorized: true,
            checkServerIdentity: (_host, peer) => {
              if (!expectedFp256 || !peer.raw) {
                return new Error("容器健康检查未能校验服务端叶证书指纹");
              }
              const actualFp = new X509Certificate(peer.raw).fingerprint256;
              const a = Buffer.from(actualFp, "utf8");
              const b = Buffer.from(expectedFp256, "utf8");
              if (a.length !== b.length || !timingSafeEqual(a, b)) {
                return new Error("容器健康检查服务端证书指纹不匹配");
              }
              return undefined;
            },
          },
          handleRes,
        )
      : http.request(
          {
            host: "127.0.0.1",
            port,
            path: "/healthz",
            method: "GET",
          },
          handleRes,
        );

    function handleRes(res: http.IncomingMessage) {
      const chunks: Buffer[] = [];
      res.on("data", (chunk: Buffer) => chunks.push(chunk));
      res.on("end", () => {
        if (res.statusCode !== 200) {
          resolve(1);
          return;
        }
        try {
          const parsed = JSON.parse(Buffer.concat(chunks).toString("utf8")) as {
            ok?: unknown;
            status?: unknown;
          };
          resolve(parsed.ok === true && parsed.status === "ready" ? 0 : 1);
        } catch {
          resolve(1);
        }
      });
    }

    req.setTimeout(2_500, () => {
      req.destroy();
      resolve(1);
    });
    req.on("error", () => resolve(1));
    req.end();
  });
}

async function main(): Promise<void> {
  if (process.argv.includes("--healthcheck")) {
    const code = await runHostHealthcheck(process.env);
    process.exit(code);
  }

  let host: AuthenticatedReadOnlyStatusHost;
  try {
    host = await startStandaloneReadOnlyHostServer(process.env);
  } catch (err) {
    console.error(`[v2-host-startup-error] ${redactLog(err, ambientSecrets())}`);
    process.exit(1);
    return;
  }

  process.stdout.write(
    `${JSON.stringify({ event: "host_ready", baseUrl: host.baseUrl, capabilities: host.hostCapabilities })}\n`,
  );

  const shutdown = async () => {
    await host.close().catch(() => {});
    process.exit(0);
  };
  process.on("SIGTERM", () => void shutdown());
  process.on("SIGINT", () => void shutdown());
}

const isDirectEntry = (() => {
  const argv1 = process.argv[1];
  if (!argv1) return false;
  try {
    const resolvedArg = fs.realpathSync(argv1);
    const selfPath = fs.realpathSync(fileURLToPath(import.meta.url));
    return path.resolve(resolvedArg) === path.resolve(selfPath);
  } catch {
    return false;
  }
})();

if (isDirectEntry) {
  void main();
}
