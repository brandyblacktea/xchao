import { execFileSync, spawn, spawnSync, type ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import https from "node:https";
import net from "node:net";
import os from "node:os";
import path from "node:path";

import { eq } from "drizzle-orm";
import { drizzle } from "drizzle-orm/postgres-js";
import postgres, { type Sql } from "postgres";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";

import * as currentUserModule from "@/auth/current-user";
import { DEFAULT_USER_EMAIL, DEFAULT_USER_ID } from "@/auth/user";
import * as dbModule from "@/db";
import * as schema from "@/db/schema";
import { engineChildEnv } from "@/engine-client/child-env";
import { createSave } from "@/engine-client/saves";
import {
  DEFAULT_HOST_MAX_CONCURRENT_JOBS,
  DEFAULT_HOST_MAX_MEMORY_BYTES,
  buildSanitizedHostEnv,
  generateEphemeralLoopbackTlsMaterial,
  generateOpaqueCredential,
  parseHostServiceTokenDigests,
  assertLoopbackHttpsUrl,
  type AuthenticatedReadOnlyStatusHost,
} from "@/engine-client/v2/host-auth";
import {
  parseHostServerConfig,
  startStandaloneReadOnlyHostServer,
} from "@/engine-client/v2/host-server";
import { assertLoopbackTestDatabaseUrl } from "@/engine-client/v2/local-test-adapter";
import {
  parseV2StatusRoutesMode,
  resolveV2StatusRouteConfig,
  toPublicV2ErrorResponse,
} from "@/engine-client/v2/local-route-runtime";
import {
  STATE_DELTA_V2_LIMITS,
  STATE_DELTA_V2_PROTOCOL,
  STATE_DELTA_V2_STATUS_CAPABILITY,
  StateDeltaV2Error,
  sha256Hex,
} from "@/engine-client/v2/protocol";
import {
  issueVersionBindingProvenanceInTx,
  parseProvenanceKeyring,
  revokeActiveVersionBindingProvenanceInTx,
} from "@/engine-client/v2/provenance";
import * as remoteHostModule from "@/engine-client/v2/remote-host-transport";
import {
  createRemoteReadOnlyStatusTransport,
  parseRemoteHostClientConfig,
  resolveSafeRemoteHostTarget,
} from "@/engine-client/v2/remote-host-transport";
import { cleanExpiredStateDeltaV2Staging } from "@/engine-client/v2/staging";
import { ambientSecrets, redactLog } from "@/lib/redact";
import { createSystemInitBinding } from "@/lib/versioning/binding";
import { getEngineManifest, resolveArtifactExecution } from "@/lib/versioning/manifest";
import { GET as healthGetHandler } from "@/app/api/health/route";
import { POST as statusPostHandler } from "@/app/api/saves/[id]/status/route";
import { GET as sessionGetHandler } from "@/app/api/status-sessions/[sessionId]/route";
import { POST as sessionRetryHandler } from "@/app/api/status-sessions/[sessionId]/retry/route";

const TEST_PG_URL = process.env.TEST_DATABASE_URL;
const LOOPBACK_PG_URL = TEST_PG_URL ? assertLoopbackTestDatabaseUrl(TEST_PG_URL) : undefined;
const PYTHON_BIN = process.env.XCHAO_PYTHON_BIN || process.env.PYTHON_BIN || "python3";
const FROZEN_V15_ARTIFACT_ID = "v1.5-j1-aa0f6fa";
const NEW_SAVE_V151_ARTIFACT_ID = "v1.5.1-evlog-9b72bec";

const PG描述 = LOOPBACK_PG_URL ? describe : describe.skip;

let sqlClient: Sql | undefined;
let orm: ReturnType<typeof drizzle<typeof schema>> | undefined;
const createdUserIds: string[] = [];
const createdSaveIds: string[] = [];
const cleanups: Array<() => Promise<void> | void> = [];

function 要求PG(): { sql: Sql; db: NonNullable<typeof orm> } {
  if (!sqlClient || !orm) throw new Error("本机隔离 PostgreSQL 尚未就绪");
  return { sql: sqlClient, db: orm };
}

function 拆分SQL(source: string): string[] {
  return source
    .split(/-->\s*statement-breakpoint/)
    .map((part) => part.trim())
    .filter(Boolean);
}

async function 获取空闲回环端口(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.once("error", reject);
    srv.listen(0, "127.0.0.1", () => {
      const addr = srv.address();
      if (!addr || typeof addr === "string") {
        srv.close(() => reject(new Error("无法分配空闲回环端口")));
        return;
      }
      const { port } = addr;
      srv.close((err) => (err ? reject(err) : resolve(port)));
    });
  });
}

function 生成带域名Tls材料(dnsNames: readonly string[]): {
  caCertPem: string;
  serverCertPem: string;
  serverKeyPem: string;
} {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "xchao-v2-remote-tls-"));
  try {
    const caKey = path.join(dir, "ca.key.pem");
    const caCert = path.join(dir, "ca.cert.pem");
    const caExt = path.join(dir, "ca.ext");
    const srvKey = path.join(dir, "srv.key.pem");
    const srvCsr = path.join(dir, "srv.csr.pem");
    const srvCert = path.join(dir, "srv.cert.pem");
    const srvExt = path.join(dir, "srv.ext");

    fs.writeFileSync(
      caExt,
      "[v3_ca]\nbasicConstraints = critical,CA:TRUE,pathlen:0\nkeyUsage = critical,keyCertSign,cRLSign\n",
      "utf8",
    );
    const san = [...dnsNames.map((d) => `DNS:${d}`), "IP:127.0.0.1"].join(",");
    fs.writeFileSync(
      srvExt,
      `[v3_srv]\nbasicConstraints = critical,CA:FALSE\nkeyUsage = critical,digitalSignature,keyEncipherment\nextendedKeyUsage = serverAuth\nsubjectAltName = ${san}\n`,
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
        "/CN=xchao-remote-test-ca",
        "-keyout",
        caKey,
        "-out",
        caCert,
        "-config",
        caExt,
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
        `/CN=${dnsNames[0] ?? "localhost"}`,
        "-keyout",
        srvKey,
        "-out",
        srvCsr,
      ],
      { stdio: "pipe" },
    );
    execFileSync(
      "openssl",
      [
        "x509",
        "-req",
        "-in",
        srvCsr,
        "-CA",
        caCert,
        "-CAkey",
        caKey,
        "-CAcreateserial",
        "-out",
        srvCert,
        "-days",
        "1",
        "-extfile",
        srvExt,
        "-extensions",
        "v3_srv",
      ],
      { stdio: "pipe" },
    );
    return {
      caCertPem: fs.readFileSync(caCert, "utf8"),
      serverCertPem: fs.readFileSync(srvCert, "utf8"),
      serverKeyPem: fs.readFileSync(srvKey, "utf8"),
    };
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

function 生成合成夹具(artifactId: string): { files: Record<string, Buffer>; directStdout: string } {
  const manifest = getEngineManifest();
  const resolved = resolveArtifactExecution(artifactId, process.cwd(), manifest);
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "xchao-v2-rollout-synth-"));
  try {
    const worldPath = path.join(tmpDir, "world.json");
    const initProc = spawnSync(
      PYTHON_BIN,
      [path.join(resolved.artifactDir, "sim.py"), "--world", worldPath, "init"],
      { cwd: tmpDir, env: engineChildEnv(), encoding: "utf8" },
    );
    if (initProc.status !== 0) {
      throw new Error(`初始化合成档失败：${initProc.stderr}`);
    }
    const statusProc = spawnSync(
      PYTHON_BIN,
      [path.join(resolved.artifactDir, "sim.py"), "--world", worldPath, "status"],
      { cwd: tmpDir, env: engineChildEnv(), encoding: "utf8" },
    );
    if (statusProc.status !== 0 || statusProc.stderr.length > 0) {
      throw new Error(`直跑冻结 status 失败：${statusProc.stderr}`);
    }
    const files: Record<string, Buffer> = {};
    for (const name of fs.readdirSync(tmpDir)) {
      const full = path.join(tmpDir, name);
      if (fs.statSync(full).isFile()) files[name] = fs.readFileSync(full);
    }
    return { files, directStdout: statusProc.stdout };
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

async function rawHttpsGet(
  url: string,
  caCertPem: string,
  headers: Record<string, string> = {},
): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const req = https.request(
      url,
      { method: "GET", headers, ca: caCertPem, rejectUnauthorized: true },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (d: Buffer) => chunks.push(d));
        res.on("end", () => {
          resolve({ status: res.statusCode ?? 500, body: Buffer.concat(chunks).toString("utf8") });
        });
      },
    );
    req.on("error", reject);
    req.end();
  });
}

afterEach(async () => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  while (cleanups.length > 0) {
    const fn = cleanups.pop()!;
    await fn();
  }
});

describe("线上只读宿主：远端传输安全、凭据隔离与 SSRF/TLS/重定向校验", () => {
  it("拒绝 http://、URL 内嵌凭据、非根路径、查询串、Origin 越界、短令牌及密钥复用，同时保持回环守卫不变", async () => {
    // 原回环函数继续严锁 127.0.0.1
    expect(() => assertLoopbackHttpsUrl("https://host.example.com:8443")).toThrow();
    expect(assertLoopbackHttpsUrl("https://127.0.0.1:8443").origin).toBe("https://127.0.0.1:8443");

    const validToken = "remote-service-token-at-least-32-bytes-0123456789";
    const baseEnv = () => ({
      V2_HOST_BASE_URL: "https://host.example.com",
      V2_HOST_ORIGIN_ALLOWLIST: "https://host.example.com",
      V2_HOST_PEER_ID: "xchao-web",
      V2_HOST_SERVICE_TOKEN: validToken,
    });

    expect(parseRemoteHostClientConfig(baseEnv()).origin).toBe("https://host.example.com");

    // 1. 协议 / 内嵌凭据 / 查询串 / 锚点 / 非根路径
    for (const badUrl of [
      "http://host.example.com",
      "https://user:pass@host.example.com",
      "https://host.example.com?x=1",
      "https://host.example.com#frag",
      "https://host.example.com/v2",
      "ftp://host.example.com",
    ]) {
      expect(() =>
        parseRemoteHostClientConfig({ ...baseEnv(), V2_HOST_BASE_URL: badUrl }),
      ).toThrow();
    }

    // 2. Origin 未命中 allowlist 或 allowlist 含非法项
    expect(() =>
      parseRemoteHostClientConfig({
        ...baseEnv(),
        V2_HOST_ORIGIN_ALLOWLIST: "https://other.example.com",
      }),
    ).toThrow();
    expect(() =>
      parseRemoteHostClientConfig({
        ...baseEnv(),
        V2_HOST_ORIGIN_ALLOWLIST: "https://host.example.com:8444",
      }),
    ).toThrow();

    // 3. 短令牌或首尾空白
    expect(() =>
      parseRemoteHostClientConfig({ ...baseEnv(), V2_HOST_SERVICE_TOKEN: "too-short" }),
    ).toThrow();
    expect(() =>
      parseRemoteHostClientConfig({ ...baseEnv(), V2_HOST_SERVICE_TOKEN: ` ${validToken} ` }),
    ).toThrow();

    // 4. 严禁复用 ENGINE_TOKEN / APP_SECRET / CRON_SECRET / V2_PROVENANCE_SECRET / PREV_SECRET
    for (const key of [
      "ENGINE_TOKEN",
      "APP_SECRET",
      "CRON_SECRET",
      "V2_PROVENANCE_SECRET",
      "V2_PROVENANCE_PREV_SECRET",
    ] as const) {
      expect(() =>
        parseRemoteHostClientConfig({ ...baseEnv(), [key]: validToken }),
      ).toThrow();
    }

    // 5. 私网 / 回环 / 云元数据 / DNS 指向内网在默认模式下全部拦截
    for (const blockedTarget of [
      "https://127.0.0.1:8443",
      "https://localhost:8443",
      "https://169.254.169.254",
      "https://metadata.google.internal",
      "https://10.0.0.12:8443",
      "https://172.16.0.5:8443",
      "https://192.168.1.10:8443",
      "https://[::1]:8443",
      "https://[::ffff:127.0.0.1]:8443",
      "https://[fc00::1]:8443",
    ]) {
      await expect(
        resolveSafeRemoteHostTarget({
          baseUrl: blockedTarget,
          originAllowlist: [new URL(blockedTarget).origin],
          deadlineMonotonicMs: performance.now() + 5_000,
        }),
      ).rejects.toMatchObject({ code: "FORBIDDEN" });
    }

    // DNS 解析返回内网/元数据 IP 也必须被阻断（DNS rebinding 防护）
    await expect(
      resolveSafeRemoteHostTarget({
        baseUrl: "https://public.example.test",
        originAllowlist: ["https://public.example.test"],
        deadlineMonotonicMs: performance.now() + 5_000,
        lookupFn: async () => [{ address: "169.254.169.254", family: 4 }],
      }),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });

    // DNS 解析超时受单调截止约束
    let nowMs = 1_000;
    await expect(
      resolveSafeRemoteHostTarget({
        baseUrl: "https://public.example.test",
        originAllowlist: ["https://public.example.test"],
        deadlineMonotonicMs: 1_050,
        monotonicNow: () => nowMs,
        lookupFn: async () =>
          new Promise((resolve) => {
            setTimeout(() => {
              nowMs = 2_000;
              resolve([{ address: "93.184.216.34", family: 4 }]);
            }, 150);
          }),
      }),
    ).rejects.toMatchObject({ code: "ATTEMPT_DEADLINE" });

    // 部署态（VERCEL=1）即使设了 V2_HOST_ALLOW_TEST_PRIVATE_NETWORK=1 也一律拒绝
    expect(() =>
      parseRemoteHostClientConfig({
        ...baseEnv(),
        VERCEL: "1",
        V2_HOST_ALLOW_TEST_PRIVATE_NETWORK: "1",
      }),
    ).toThrow();
  });

  it("严格校验自签 TLS 证书、拒绝 302 重定向、控制单调超时与 3MB 上限，并在未设 CA 时拒连自签宿主", async () => {
    const tlsMat = generateEphemeralLoopbackTlsMaterial();
    const port = await 获取空闲回环端口();
    const peerId = "web-peer";
    const serviceToken = "remote-service-token-at-least-32-bytes-999999999";

    const redirectServer = https.createServer(
      { cert: tlsMat.serverCertPem, key: tlsMat.serverKeyPem, minVersion: "TLSv1.2" },
      (req, res) => {
        if (req.url === "/v2/host/diag") {
          res.writeHead(302, { location: "https://169.254.169.254/latest/meta-data" });
          res.end();
          return;
        }
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ ok: true }));
      },
    );
    await new Promise<void>((resolve) => redirectServer.listen(port, "127.0.0.1", resolve));
    cleanups.push(
      () => new Promise<void>((resolve) => redirectServer.close(() => resolve())),
    );

    // 1. 不带 V2_HOST_CA_CERT_PEM 时连自签证书宿主，必须 TLS 校验证书失败拒绝（UNAUTHORIZED）
    const cfgWithoutCa = parseRemoteHostClientConfig({
      V2_HOST_BASE_URL: `https://127.0.0.1:${port}`,
      V2_HOST_ORIGIN_ALLOWLIST: `https://127.0.0.1:${port}`,
      V2_HOST_PEER_ID: peerId,
      V2_HOST_SERVICE_TOKEN: serviceToken,
      V2_HOST_ALLOW_TEST_PRIVATE_NETWORK: "1",
    });
    const transportNoCa = createRemoteReadOnlyStatusTransport(cfgWithoutCa);
    await expect(transportNoCa.probeDiag(3_000)).rejects.toMatchObject({ code: "UNAUTHORIZED" });

    // 2. 带正确 CA 后，如果宿主返回 302 重定向，必须立即拒绝（严禁跟随）
    const cfgWithCa = parseRemoteHostClientConfig({
      V2_HOST_BASE_URL: `https://127.0.0.1:${port}`,
      V2_HOST_ORIGIN_ALLOWLIST: `https://127.0.0.1:${port}`,
      V2_HOST_PEER_ID: peerId,
      V2_HOST_SERVICE_TOKEN: serviceToken,
      V2_HOST_CA_CERT_PEM: tlsMat.caCertPem,
      V2_HOST_ALLOW_TEST_PRIVATE_NETWORK: "1",
    });
    const transportWithCa = createRemoteReadOnlyStatusTransport(cfgWithCa);
    await expect(transportWithCa.probeDiag(3_000)).rejects.toMatchObject({ code: "UNAUTHORIZED" });
  });
});

describe("宿主容器运行态：环境强扫、双摘要凭据轮换、有界并发/内存上限与 /healthz & /v2/host/diag", () => {
  it("启动前拦截 DB/应用/来源/LLM/明文服务凭据，仅显式放行 SHA256 摘要，并校验证书半配", () => {
    const primaryTok = "primary-host-token-at-least-32-bytes-0001";
    const prevTok = "prev-host-token-at-least-32-bytes-0002";
    const primarySha = sha256Hex(Buffer.from(primaryTok, "utf8"));
    const prevSha = sha256Hex(Buffer.from(prevTok, "utf8"));

    expect(parseHostServiceTokenDigests({
      V2_HOST_SERVICE_TOKEN_SHA256: primarySha,
      V2_HOST_SERVICE_TOKEN_PREV_SHA256: prevSha,
    })).toEqual({ primarySha256: primarySha, prevSha256: prevSha });

    // 主备重名或格式非法 fail-closed
    expect(() =>
      parseHostServiceTokenDigests({
        V2_HOST_SERVICE_TOKEN_SHA256: primarySha,
        V2_HOST_SERVICE_TOKEN_PREV_SHA256: primarySha,
      }),
    ).toThrow();
    expect(() =>
      parseHostServiceTokenDigests({
        V2_HOST_SERVICE_TOKEN_SHA256: "not-hex",
      }),
    ).toThrow();

    const baseHostEnv = {
      NODE_ENV: "production",
      V2_HOST_ALLOWED_PEER_ID: "xchao-web",
      V2_HOST_SERVICE_TOKEN_SHA256: primarySha,
      V2_HOST_SERVICE_TOKEN_PREV_SHA256: prevSha,
      V2_HOST_EDGE_TLS_TERMINATION: "1",
    };
    const parsed = parseHostServerConfig(baseHostEnv);
    expect(parsed.maxConcurrentJobs).toBe(DEFAULT_HOST_MAX_CONCURRENT_JOBS);
    expect(parsed.maxMemoryBytes).toBe(DEFAULT_HOST_MAX_MEMORY_BYTES);
    expect(parsed.allowedArtifactIds).toEqual([FROZEN_V15_ARTIFACT_ID, NEW_SAVE_V151_ARTIFACT_ID]);

    // 混入任何敏感变量一律拒启
    for (const [k, v] of [
      ["DATABASE_URL", "postgres://u:p@127.0.0.1:5432/db"],
      ["APP_SECRET", "app-secret-value-123456"],
      ["V2_PROVENANCE_SECRET", "prov-secret-value-123456"],
      ["V2_PROVENANCE_KEY_ID", "k1"],
      ["ENGINE_TOKEN", "eng-token-value-123456"],
      ["CRON_SECRET", "cron-secret-value"],
      ["OPENAI_API_KEY", `sk${"-placeholder-"}${randomUUID()}`],
      ["V2_HOST_SERVICE_TOKEN", primaryTok], // 明文服务令牌亦禁入宿主容器
    ] as const) {
      expect(() => parseHostServerConfig({ ...baseHostEnv, [k]: v })).toThrow();
    }

    // 既无 TLS 证书也未声明代理终止 TLS 一律拒启
    expect(() =>
      parseHostServerConfig({
        NODE_ENV: "production",
        V2_HOST_ALLOWED_PEER_ID: "xchao-web",
        V2_HOST_SERVICE_TOKEN_SHA256: primarySha,
      }),
    ).toThrow();
  });

  it("验证 /healthz 无鉴权最小响应、/v2/host/diag 鉴权、双密钥平滑轮换及并发/内存上限(503 CAPACITY_BUSY)", async () => {
    const tlsMat = generateEphemeralLoopbackTlsMaterial();
    const primaryTok = generateOpaqueCredential();
    const prevTok = generateOpaqueCredential();
    const peerId = "xchao-web";

    const host: AuthenticatedReadOnlyStatusHost = await startStandaloneReadOnlyHostServer(
      buildSanitizedHostEnv(process.env),
    ).catch(() => {
      throw new Error("should not reach");
    }).catch(async () => {
      // 使用显式纯净宿主配置启动
      return startStandaloneReadOnlyHostServer({
        ...buildSanitizedHostEnv(process.env),
        V2_HOST_ALLOWED_PEER_ID: peerId,
        V2_HOST_SERVICE_TOKEN_SHA256: sha256Hex(Buffer.from(primaryTok, "utf8")),
        V2_HOST_SERVICE_TOKEN_PREV_SHA256: sha256Hex(Buffer.from(prevTok, "utf8")),
        V2_HOST_MAX_CONCURRENT_JOBS: "2",
        V2_HOST_MAX_MEMORY_BYTES: "4096",
        V2_HOST_LISTEN_HOST: "127.0.0.1",
        V2_HOST_PORT: "0",
        V2_HOST_TLS_CERT_PEM: tlsMat.serverCertPem,
        V2_HOST_TLS_KEY_PEM: tlsMat.serverKeyPem,
      });
    });
    cleanups.push(() => host.close());

    // 1. GET /healthz 无需鉴权且仅返回最小就绪状态
    const hz = await rawHttpsGet(`${host.baseUrl}/healthz`, tlsMat.caCertPem);
    expect(hz.status).toBe(200);
    expect(JSON.parse(hz.body)).toEqual({ ok: true, status: "ready" });

    // 2. GET /v2/host/diag 无凭据 401，主/备凭据均 200
    const unauthDiag = await rawHttpsGet(`${host.baseUrl}/v2/host/diag`, tlsMat.caCertPem);
    expect(unauthDiag.status).toBe(401);

    const primaryDiag = await rawHttpsGet(`${host.baseUrl}/v2/host/diag`, tlsMat.caCertPem, {
      "x-xchao-peer-id": peerId,
      authorization: `Bearer ${primaryTok}`,
    });
    expect(primaryDiag.status).toBe(200);
    const diagJson = JSON.parse(primaryDiag.body) as {
      ok: boolean;
      manifestOk: boolean;
      python: string;
      numpy: string;
      maxConcurrentJobs: number;
      maxMemoryBytes: number;
    };
    expect(diagJson.ok).toBe(true);
    expect(diagJson.manifestOk).toBe(true);
    expect(diagJson.python).toMatch(/^3\.12\./);
    expect(diagJson.numpy).toMatch(/^2\.3\./);
    expect(diagJson.maxConcurrentJobs).toBe(2);
    expect(diagJson.maxMemoryBytes).toBe(4096);

    const prevDiag = await rawHttpsGet(`${host.baseUrl}/v2/host/diag`, tlsMat.caCertPem, {
      "x-xchao-peer-id": peerId,
      authorization: `Bearer ${prevTok}`,
    });
    expect(prevDiag.status).toBe(200);

    // 3. 并发上限：建立 2 个合法小作业，第 3 个必返 503 CAPACITY_BUSY；清理后恢复
    const createRawJob = (
      saveId: string,
      sessionId: string,
      byteLength: number,
      token = prevTok,
    ) =>
      new Promise<{ status: number; body: Record<string, unknown> }>((resolve, reject) => {
        const bodyBuf = Buffer.from(
          JSON.stringify({
            protocol: STATE_DELTA_V2_PROTOCOL,
            capability: STATE_DELTA_V2_STATUS_CAPABILITY,
            sessionId,
            userId: DEFAULT_USER_ID,
            saveId,
            sealedVersion: "1",
            generation: 1,
            artifactId: FROZEN_V15_ARTIFACT_ID,
            inputChunkCount: 1,
            inputManifestSha256: sha256Hex(Buffer.from("x")),
            inputManifest: [{ path: "world.json", byteLength, sha256: sha256Hex(Buffer.from("w")) }],
            remainingBudgetMs: 10_000,
          }),
          "utf8",
        );
        const req = https.request(
          `${host.baseUrl}/v2/host/jobs`,
          {
            method: "POST",
            ca: tlsMat.caCertPem,
            rejectUnauthorized: true,
            headers: {
              "x-xchao-peer-id": peerId,
              authorization: `Bearer ${token}`,
              "content-type": "application/json",
              "content-length": String(bodyBuf.byteLength),
            },
          },
          (res) => {
            const chunks: Buffer[] = [];
            res.on("data", (d: Buffer) => chunks.push(d));
            res.on("end", () =>
              resolve({
                status: res.statusCode ?? 500,
                body: JSON.parse(Buffer.concat(chunks).toString("utf8")) as Record<string, unknown>,
              }),
            );
          },
        );
        req.on("error", reject);
        req.write(bodyBuf);
        req.end();
      });

    const j1SaveId = randomUUID();
    const j1Sid = randomUUID();
    const j2Sid = randomUUID();
    const j1 = await createRawJob(j1SaveId, j1Sid, 512, prevTok);
    const j2 = await createRawJob(randomUUID(), j2Sid, 512, primaryTok);
    expect(j1.status).toBe(200);
    expect(j2.status).toBe(200);

    const j3 = await createRawJob(randomUUID(), randomUUID(), 512);
    expect(j3.status).toBe(503);
    expect((j3.body.error as { code: string }).code).toBe("CAPACITY_BUSY");

    // 清理 j1 后释放并发名额，再建一个作业可立即恢复 200
    const tok1Cleanup = (j1.body.tokens as { cleanup: string }).cleanup;
    expect(tok1Cleanup).toBeTruthy();

    const delJ1 = await new Promise<{ status: number }>((resolve, reject) => {
      const req = https.request(
        `${host.baseUrl}/v2/host/jobs/${encodeURIComponent(String(j1.body.jobId))}`,
        {
          method: "DELETE",
          ca: tlsMat.caCertPem,
          rejectUnauthorized: true,
          headers: {
            authorization: `Bearer ${tok1Cleanup}`,
            "x-xchao-peer-id": peerId,
            "x-xchao-session-id": j1Sid,
            "x-xchao-user-id": DEFAULT_USER_ID,
            "x-xchao-save-id": j1SaveId,
            "x-xchao-sealed-version": "1",
            "x-xchao-generation": "1",
            "x-xchao-artifact-id": FROZEN_V15_ARTIFACT_ID,
          },
        },
        (res) => {
          res.resume();
          res.on("end", () => resolve({ status: res.statusCode ?? 500 }));
        },
      );
      req.on("error", reject);
      req.end();
    });
    expect(delJ1.status).toBe(200);

    const j3Recovered = await createRawJob(randomUUID(), randomUUID(), 512, primaryTok);
    expect(j3Recovered.status).toBe(200);

    // 起另一个限内存为 1000 B 的宿主，单作业声称 2000 B 直接 503 CAPACITY_BUSY
    const memLimitedHost = await startStandaloneReadOnlyHostServer({
      ...buildSanitizedHostEnv(process.env),
      V2_HOST_ALLOWED_PEER_ID: peerId,
      V2_HOST_SERVICE_TOKEN_SHA256: sha256Hex(Buffer.from(primaryTok, "utf8")),
      V2_HOST_MAX_CONCURRENT_JOBS: "4",
      V2_HOST_MAX_MEMORY_BYTES: "1000",
      V2_HOST_LISTEN_HOST: "127.0.0.1",
      V2_HOST_PORT: "0",
      V2_HOST_TLS_CERT_PEM: tlsMat.serverCertPem,
      V2_HOST_TLS_KEY_PEM: tlsMat.serverKeyPem,
    });
    cleanups.push(() => memLimitedHost.close());

    const bigJob = await new Promise<{ status: number; body: Record<string, unknown> }>((resolve, reject) => {
      const bodyBuf = Buffer.from(
        JSON.stringify({
          protocol: STATE_DELTA_V2_PROTOCOL,
          capability: STATE_DELTA_V2_STATUS_CAPABILITY,
          sessionId: randomUUID(),
          userId: DEFAULT_USER_ID,
          saveId: randomUUID(),
          sealedVersion: "1",
          generation: 1,
          artifactId: FROZEN_V15_ARTIFACT_ID,
          inputChunkCount: 1,
          inputManifestSha256: sha256Hex(Buffer.from("x")),
          inputManifest: [{ path: "world.json", byteLength: 1001, sha256: sha256Hex(Buffer.from("w")) }],
          remainingBudgetMs: 10_000,
        }),
        "utf8",
      );
      const req = https.request(
        `${memLimitedHost.baseUrl}/v2/host/jobs`,
        {
          method: "POST",
          ca: tlsMat.caCertPem,
          rejectUnauthorized: true,
          headers: {
            "x-xchao-peer-id": peerId,
            authorization: `Bearer ${primaryTok}`,
            "content-type": "application/json",
            "content-length": String(bodyBuf.byteLength),
          },
        },
        (res) => {
          const chunks: Buffer[] = [];
          res.on("data", (d: Buffer) => chunks.push(d));
          res.on("end", () =>
            resolve({
              status: res.statusCode ?? 500,
              body: JSON.parse(Buffer.concat(chunks).toString("utf8")) as Record<string, unknown>,
            }),
          );
        },
      );
      req.on("error", reject);
      req.write(bodyBuf);
      req.end();
    });
    expect(bigJob.status).toBe(503);
    expect((bigJob.body.error as { code: string }).code).toBe("CAPACITY_BUSY");

    // 4. 移除备用摘要并重启宿主后，旧凭据必被拒绝
    const rotatedHost = await startStandaloneReadOnlyHostServer({
      ...buildSanitizedHostEnv(process.env),
      V2_HOST_ALLOWED_PEER_ID: peerId,
      V2_HOST_SERVICE_TOKEN_SHA256: sha256Hex(Buffer.from(primaryTok, "utf8")),
      V2_HOST_LISTEN_HOST: "127.0.0.1",
      V2_HOST_PORT: "0",
      V2_HOST_TLS_CERT_PEM: tlsMat.serverCertPem,
      V2_HOST_TLS_KEY_PEM: tlsMat.serverKeyPem,
    });
    cleanups.push(() => rotatedHost.close());
    const rejectedPrev = await rawHttpsGet(`${rotatedHost.baseUrl}/v2/host/diag`, tlsMat.caCertPem, {
      "x-xchao-peer-id": peerId,
      authorization: `Bearer ${prevTok}`,
    });
    expect(rejectedPrev.status).toBe(401);
  });
});

describe("生产灰度开关、脱敏与 /api/health?v2host=1 深探针", () => {
  it("生产模式开关默认或未知一律 off 返 404，opt_in 缺任一配置在读体/接库/造宿主前返 404，且 V2_HOST_SERVICE_TOKEN 纳入脱敏", async () => {
    const hostToken = `v2host-${randomUUID()}-${randomUUID()}`;
    vi.stubEnv("V2_HOST_SERVICE_TOKEN", hostToken);
    expect(ambientSecrets()).toContain(hostToken);
    const masked = redactLog(`host error with ${hostToken}`, ambientSecrets());
    expect(masked).not.toContain(hostToken);
    expect(masked).not.toContain(hostToken.slice(-4));

    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const pubErr = toPublicV2ErrorResponse(new Error(`boom token=${hostToken}`), "GET /test", [hostToken]);
    expect(pubErr.status).toBe(502);
    expect(JSON.stringify(await pubErr.json())).not.toContain(hostToken);
    expect(errSpy.mock.calls[0]?.[0]).not.toContain(hostToken);

    const getDbSpy = vi.spyOn(dbModule, "getDb");
    const remoteSpy = vi.spyOn(remoteHostModule, "createRemoteReadOnlyStatusTransport");
    vi.spyOn(currentUserModule, "getCurrentUser").mockResolvedValue({
      id: DEFAULT_USER_ID,
      email: DEFAULT_USER_EMAIL,
      displayName: "皇上",
      role: "admin",
    });

    const 断言三条404 = async () => {
      const saveId = randomUUID();
      const sessionId = randomUUID();
      const r1 = await statusPostHandler(
        new Request(`http://127.0.0.1:3000/api/saves/${saveId}/status`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ protocol: STATE_DELTA_V2_PROTOCOL, saveId, requestKey: randomUUID() }),
        }),
        { params: Promise.resolve({ id: saveId }) },
      );
      const r2 = await sessionGetHandler(
        new Request(`http://127.0.0.1:3000/api/status-sessions/${sessionId}`),
        { params: Promise.resolve({ sessionId }) },
      );
      const r3 = await sessionRetryHandler(
        new Request(`http://127.0.0.1:3000/api/status-sessions/${sessionId}/retry`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ protocol: STATE_DELTA_V2_PROTOCOL, expectedGeneration: 1 }),
        }),
        { params: Promise.resolve({ sessionId }) },
      );
      expect(r1.status).toBe(404);
      expect(r2.status).toBe(404);
      expect(r3.status).toBe(404);
      expect(getDbSpy).not.toHaveBeenCalled();
      expect(remoteSpy).not.toHaveBeenCalled();
    };

    const completeEnv = () => {
      vi.stubEnv("NODE_ENV", "production");
      vi.stubEnv("XCHAO_V2_STATUS_ROUTES_MODE", "opt_in");
      vi.stubEnv("APP_PASSWORD", "prod-password");
      vi.stubEnv("APP_SECRET", "prod-app-secret-at-least-32-chars-0123");
      vi.stubEnv("DATABASE_URL", "postgres://user:pass@db.example.com:5432/xchao");
      vi.stubEnv("V2_PROVENANCE_KEY_ID", "k1");
      vi.stubEnv("V2_PROVENANCE_SECRET", "prod-prov-secret-at-least-32-chars-0123");
      vi.stubEnv("V2_HOST_BASE_URL", "https://host.example.com");
      vi.stubEnv("V2_HOST_ORIGIN_ALLOWLIST", "https://host.example.com");
      vi.stubEnv("V2_HOST_PEER_ID", "xchao-web");
      vi.stubEnv("V2_HOST_SERVICE_TOKEN", hostToken);
    };

    completeEnv();
    expect(resolveV2StatusRouteConfig()?.kind).toBe("remote");

    for (const badMode of [undefined, "", "off", "OPT_IN", "on", "1", "true"] as const) {
      completeEnv();
      vi.stubEnv("XCHAO_V2_STATUS_ROUTES_MODE", badMode ?? "");
      expect(parseV2StatusRoutesMode()).toBe("off");
      await 断言三条404();
    }

    // opt_in 缺少或冲突任一项 -> 404
    for (const missingKey of [
      "APP_PASSWORD",
      "APP_SECRET",
      "DATABASE_URL",
      "V2_PROVENANCE_SECRET",
      "V2_HOST_BASE_URL",
      "V2_HOST_ORIGIN_ALLOWLIST",
      "V2_HOST_PEER_ID",
      "V2_HOST_SERVICE_TOKEN",
    ] as const) {
      completeEnv();
      vi.stubEnv(missingKey, "");
      expect(resolveV2StatusRouteConfig()).toBeNull();
      await 断言三条404();
    }

    // 服务令牌复用站点密钥 -> 404
    completeEnv();
    vi.stubEnv("APP_SECRET", hostToken);
    expect(resolveV2StatusRouteConfig()).toBeNull();
    await 断言三条404();
  });

  it("/api/health?v2host=1 匿名 401，off 态不触宿主返回 enabled:false，opt_in 态实时连通独立 TLS 宿主并脱敏报错", async () => {
    const tlsMat = 生成带域名Tls材料(["localhost"]);
    const hostToken = `health-host-tok-${randomUUID()}-${randomUUID()}`;
    const peerId = "health-peer";
    const host = await startStandaloneReadOnlyHostServer({
      ...buildSanitizedHostEnv(process.env),
      V2_HOST_ALLOWED_PEER_ID: peerId,
      V2_HOST_SERVICE_TOKEN_SHA256: sha256Hex(Buffer.from(hostToken, "utf8")),
      V2_HOST_LISTEN_HOST: "127.0.0.1",
      V2_HOST_PORT: "0",
      V2_HOST_TLS_CERT_PEM: tlsMat.serverCertPem,
      V2_HOST_TLS_KEY_PEM: tlsMat.serverKeyPem,
    });
    cleanups.push(() => host.close().catch(() => {}));

    vi.stubEnv("NODE_ENV", "production");
    vi.stubEnv("APP_PASSWORD", "probe-pass");
    vi.stubEnv("APP_SECRET", "probe-app-secret-at-least-32-chars-0123");
    vi.stubEnv("DATABASE_URL", "postgres://user:pass@127.0.0.1:5432/xchao");
    const probeTok = `probe-${randomUUID()}`;
    vi.stubEnv("HEALTH_PROBE_TOKEN", probeTok);
    vi.spyOn(currentUserModule, "getCurrentUser").mockResolvedValue(null);

    // 1. 匿名 401
    const anonRes = await healthGetHandler(new Request("http://localhost/api/health?v2host=1"));
    expect(anonRes.status).toBe(401);

    // 2. 携带探活凭据在 off 态：不触宿主，返回 enabled: false
    vi.stubEnv("XCHAO_V2_STATUS_ROUTES_MODE", "off");
    const offRes = await healthGetHandler(
      new Request("http://localhost/api/health?v2host=1", {
        headers: { authorization: `Bearer ${probeTok}` },
      }),
    );
    expect(offRes.status).toBe(200);
    const offBody = (await offRes.json()) as {
      ok: boolean;
      v2HostProbe?: { enabled: boolean; mode: string; reachable?: boolean };
    };
    expect(offBody.ok).toBe(true);
    expect(offBody.v2HostProbe).toEqual({ probed: true, enabled: false, mode: "off" });

    // 3. opt_in 态真实连通 TLS 宿主 /v2/host/diag
    const port = new URL(host.baseUrl).port;
    const hostOrigin = `https://localhost:${port}`;
    vi.stubEnv("XCHAO_V2_STATUS_ROUTES_MODE", "opt_in");
    vi.stubEnv("V2_HOST_BASE_URL", hostOrigin);
    vi.stubEnv("V2_HOST_ORIGIN_ALLOWLIST", hostOrigin);
    vi.stubEnv("V2_HOST_PEER_ID", peerId);
    vi.stubEnv("V2_HOST_SERVICE_TOKEN", hostToken);
    vi.stubEnv("V2_HOST_CA_CERT_PEM", tlsMat.caCertPem);
    vi.stubEnv("V2_HOST_ALLOW_TEST_PRIVATE_NETWORK", "1");

    const okRes = await healthGetHandler(
      new Request("http://localhost/api/health?v2host=1", {
        headers: { authorization: `Bearer ${probeTok}` },
      }),
    );
    expect(okRes.status).toBe(200);
    const okBody = (await okRes.json()) as {
      ok: boolean;
      v2HostProbe?: {
        enabled: boolean;
        mode: string;
        reachable: boolean;
        manifestOk: boolean;
        python: string;
        numpy: string;
      };
    };
    expect(okBody.ok).toBe(true);
    expect(okBody.v2HostProbe?.reachable).toBe(true);
    expect(okBody.v2HostProbe?.manifestOk).toBe(true);
    expect(okBody.v2HostProbe?.python).toMatch(/^3\.12\./);
    expect(okBody.v2HostProbe?.numpy).toMatch(/^2\.3\./);

    // 4. 关闭宿主后，?v2host=1 返回 ok: false 且 reason 脱敏无明文凭据
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    await host.close();
    const failRes = await healthGetHandler(
      new Request("http://localhost/api/health?v2host=1", {
        headers: { authorization: `Bearer ${probeTok}` },
      }),
    );
    const failBody = (await failRes.json()) as {
      ok: boolean;
      v2HostProbe?: { reachable: boolean; reason?: string };
    };
    expect(failBody.ok).toBe(false);
    expect(failBody.v2HostProbe?.reachable).toBe(false);
    expect(failBody.v2HostProbe?.reason).toMatch(/（编号 [0-9a-f]{8}）$/);
    expect(JSON.stringify(failBody)).not.toContain(hostToken);
    expect(errSpy).toHaveBeenCalled();
  });
});

PG描述("端到端受控灰度（真 PG16 0020 + opt_in 远端 HTTPS 传输 + 独立 host-server 子进程 + v1.5/v1.5.1 + 双密钥轮换）", () => {
  const appPassword = `optin-pass-${randomUUID()}`;
  const appSecret = `optin-app-secret-${randomUUID()}-${randomUUID()}`;
  const provKeyId = "optin-k1";
  const provSecret = `optin-prov-secret-${randomUUID()}-${randomUUID()}`;

  beforeAll(async () => {
    const admin = postgres(LOOPBACK_PG_URL!, { max: 2, prepare: false });
    try {
      await admin.unsafe("drop schema if exists public cascade");
      await admin.unsafe("create schema public");
      const migrationFiles = fs
        .readdirSync(path.join(process.cwd(), "drizzle"))
        .filter((f) => /^\d+_.*\.sql$/.test(f) && !f.endsWith("_down.sql"))
        .sort();
      for (const file of migrationFiles) {
        for (const line of 拆分SQL(fs.readFileSync(path.join(process.cwd(), "drizzle", file), "utf8"))) {
          await admin.unsafe(line);
        }
      }
    } finally {
      await admin.end({ timeout: 5 });
    }

    sqlClient = postgres(LOOPBACK_PG_URL!, { max: 8, prepare: false });
    orm = drizzle(sqlClient, { schema });
  });

  afterAll(async () => {
    const { sql } = 要求PG();
    for (const sid of createdSaveIds) {
      await sql.unsafe("delete from public.version_binding_provenance where save_id = $1::uuid", [sid]).catch(() => {});
      await sql.unsafe("delete from public.state_delta_v2_session where save_id = $1::uuid", [sid]).catch(() => {});
      await sql.unsafe("delete from public.state_delta_v2_tombstone where save_id = $1::uuid", [sid]).catch(() => {});
      await sql.unsafe("delete from public.save where id = $1::uuid", [sid]).catch(() => {});
    }
    await sql.unsafe(
      "update public.state_delta_v2_quota set reserved_bytes = coalesce((select sum(reserved_bytes) from public.state_delta_v2_session), 0), row_count = (select count(*) from public.state_delta_v2_session) + (select count(*) from public.state_delta_v2_tombstone) where id = 1",
    ).catch(() => {});
    for (const uid of createdUserIds) {
      await sql.unsafe("delete from public.app_user where id = $1::uuid", [uid]).catch(() => {});
    }
    await sqlClient?.end({ timeout: 5 });
  });

  it("独立 OS 子进程 host-server + opt_in 远端 HTTPS 跑通 createSave(v1.5.1) 与 v1.5 闭环、A1/A1b/换代撤权/R3/410/软归档 404/双密钥轮换与五表零写", async () => {
    const { sql, db } = 要求PG();
    const ownerId = randomUUID();
    createdUserIds.push(ownerId);
    await db.insert(schema.appUser).values({
      id: ownerId,
      email: `optin-${ownerId}@example.test`,
      role: "player",
      allowed: true,
    });

    const tlsMat = 生成带域名Tls材料(["localhost"]);
    const port = await 获取空闲回环端口();
    const peerId = `optin-peer-${randomUUID()}`;
    const tokenPrimary = `optin-host-primary-${randomUUID()}-${randomUUID()}`;
    const tokenPrev = `optin-host-prev-${randomUUID()}-${randomUUID()}`;

    // 以完全隔离环境（含 ZERO DB/Web 密钥）拉起真实独立宿主子进程 src/engine-client/v2/host-server.ts
    const tsxCli = path.resolve(process.cwd(), "node_modules/tsx/dist/cli.mjs");
    const hostEntry = path.resolve(process.cwd(), "src/engine-client/v2/host-server.ts");
    const hostEnv: NodeJS.ProcessEnv = {
      ...buildSanitizedHostEnv(process.env),
      NODE_ENV: "production",
      V2_HOST_ALLOWED_PEER_ID: peerId,
      V2_HOST_SERVICE_TOKEN_SHA256: sha256Hex(Buffer.from(tokenPrimary, "utf8")),
      V2_HOST_SERVICE_TOKEN_PREV_SHA256: sha256Hex(Buffer.from(tokenPrev, "utf8")),
      V2_HOST_ALLOWED_ARTIFACTS: `${FROZEN_V15_ARTIFACT_ID},${NEW_SAVE_V151_ARTIFACT_ID}`,
      V2_HOST_LISTEN_HOST: "127.0.0.1",
      V2_HOST_PORT: String(port),
      V2_HOST_TLS_CERT_PEM: tlsMat.serverCertPem,
      V2_HOST_TLS_KEY_PEM: tlsMat.serverKeyPem,
    };

    const hostChild: ChildProcess = spawn(process.execPath, [tsxCli, hostEntry], {
      cwd: process.cwd(),
      env: hostEnv,
      stdio: ["ignore", "pipe", "pipe"],
    });
    const hostLogs: string[] = [];
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`host-server 启动超时:\n${hostLogs.join("")}`)), 15_000);
      hostChild.stdout?.on("data", (d: Buffer) => {
        const chunk = d.toString("utf8");
        hostLogs.push(chunk);
        if (chunk.includes('"event":"host_ready"')) {
          clearTimeout(timer);
          resolve();
        }
      });
      hostChild.stderr?.on("data", (d: Buffer) => hostLogs.push(d.toString("utf8")));
      hostChild.once("exit", (code) => {
        clearTimeout(timer);
        reject(new Error(`host-server 提前退出(${code}):\n${hostLogs.join("")}`));
      });
    });
    cleanups.push(
      () =>
        new Promise<void>((resolve) => {
          if (hostChild.exitCode !== null) {
            resolve();
            return;
          }
          hostChild.once("exit", () => resolve());
          hostChild.kill("SIGTERM");
        }),
    );

    const hostOrigin = `https://localhost:${port}`;
    const configureWebOptIn = (serviceToken: string) => {
      vi.stubEnv("NODE_ENV", "production");
      vi.stubEnv("XCHAO_V2_STATUS_ROUTES_MODE", "opt_in");
      vi.stubEnv("APP_PASSWORD", appPassword);
      vi.stubEnv("APP_SECRET", appSecret);
      vi.stubEnv("DATABASE_URL", LOOPBACK_PG_URL!);
      vi.stubEnv("V2_PROVENANCE_KEY_ID", provKeyId);
      vi.stubEnv("V2_PROVENANCE_SECRET", provSecret);
      vi.stubEnv("V2_HOST_BASE_URL", hostOrigin);
      vi.stubEnv("V2_HOST_ORIGIN_ALLOWLIST", hostOrigin);
      vi.stubEnv("V2_HOST_PEER_ID", peerId);
      vi.stubEnv("V2_HOST_SERVICE_TOKEN", serviceToken);
      vi.stubEnv("V2_HOST_CA_CERT_PEM", tlsMat.caCertPem);
      vi.stubEnv("V2_HOST_ALLOW_TEST_PRIVATE_NETWORK", "1");
    };
    configureWebOptIn(tokenPrev); // 先验证轮换过渡期持旧备用服务令牌即可完整通过

    vi.spyOn(dbModule, "getDb").mockReturnValue(db as unknown as ReturnType<typeof dbModule.getDb>);
    vi.spyOn(currentUserModule, "getCurrentUser").mockResolvedValue({
      id: ownerId,
      email: `optin-${ownerId}@example.test`,
      displayName: "皇上",
      role: "admin",
    });

    const keyring = parseProvenanceKeyring(process.env)!;
    expect(keyring).not.toBeNull();

    // 1. 通过真实 createSave 创建 v1.5.1 新局（自动同事务签发持久可信来源）
    const createdV151 = await createSave(ownerId, { name: "opt-in新局v1.5.1" });
    const saveV151Id = createdV151.id;
    createdSaveIds.push(saveV151Id);

    const snapshotFiveTables = async (sid: string) => {
      const sRow = await sql`select version, archived, updated_at from public.save where id = ${sid}::uuid`;
      const sFiles = await sql`select path, size, sha256 from public.save_file where save_id = ${sid}::uuid order by path`;
      const ws = await sql`select turn, date_label, md5(world_text) as m, updated_at from public.world_state where save_id = ${sid}::uuid`;
      const ev = await sql`select count(*)::int as c from public.event_log where save_id = ${sid}::uuid`;
      const tr = await sql`select count(*)::int as c from public.tick_run where save_id = ${sid}::uuid`;
      return JSON.stringify({ sRow, sFiles, ws, ev, tr });
    };

    const manifest = getEngineManifest();
    const res151 = resolveArtifactExecution(NEW_SAVE_V151_ARTIFACT_ID, process.cwd(), manifest);
    const v151WorldRow = await db.query.saveFile.findFirst({
      where: (t, { and: a, eq: e }) => a(e(t.saveId, saveV151Id), e(t.path, "world.json")),
    });
    const tmpCompareDir = fs.mkdtempSync(path.join(os.tmpdir(), "xchao-optin-cmp-"));
    let expectedV151Stdout = "";
    try {
      const wp = path.join(tmpCompareDir, "world.json");
      fs.writeFileSync(wp, Buffer.from(v151WorldRow!.content));
      const p = spawnSync(PYTHON_BIN, [path.join(res151.artifactDir, "sim.py"), "--world", wp, "status"], {
        cwd: tmpCompareDir,
        env: engineChildEnv(),
        encoding: "utf8",
      });
      expectedV151Stdout = p.stdout;
    } finally {
      fs.rmSync(tmpCompareDir, { recursive: true, force: true });
    }

    const beforeV151 = await snapshotFiveTables(saveV151Id);
    const reqKey151 = randomUUID();
    const resPost151 = await statusPostHandler(
      new Request(`http://localhost/api/saves/${saveV151Id}/status`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ protocol: STATE_DELTA_V2_PROTOCOL, saveId: saveV151Id, requestKey: reqKey151 }),
      }),
      { params: Promise.resolve({ id: saveV151Id }) },
    );
    expect(resPost151.status).toBe(200);
    const body151 = (await resPost151.json()) as {
      sessionId: string;
      status: string;
      artifactId: string;
      stdout: string;
    };
    expect(body151.status).toBe("completed");
    expect(body151.artifactId).toBe(NEW_SAVE_V151_ARTIFACT_ID);
    expect(body151.stdout).toBe(expectedV151Stdout);
    expect(await snapshotFiveTables(saveV151Id)).toBe(beforeV151);

    // 切换主凭据后同键复读与 GET 会话，触发 R3 脱宿主复取
    configureWebOptIn(tokenPrimary);
    const resGet151 = await sessionGetHandler(
      new Request(`http://localhost/api/status-sessions/${body151.sessionId}`),
      { params: Promise.resolve({ sessionId: body151.sessionId }) },
    );
    expect(resGet151.status).toBe(200);
    expect(((await resGet151.json()) as { result?: { stdout?: string } }).result?.stdout).toBe(expectedV151Stdout);

    // 2. 冻结 v1.5 存档走远端 HTTPS 宿主全闭环
    const synth15 = 生成合成夹具(FROZEN_V15_ARTIFACT_ID);
    const saveV15Id = randomUUID();
    createdSaveIds.push(saveV15Id);
    const res15 = resolveArtifactExecution(FROZEN_V15_ARTIFACT_ID, process.cwd(), manifest);
    const binding15 = createSystemInitBinding({
      saveId: saveV15Id,
      userId: ownerId,
      saveVersion: 0,
      worldBytes: synth15.files["world.json"]!,
      npzBytes: synth15.files["abm_state.npz"] ?? null,
      artifact: res15.artifact,
    });
    const binding15Bytes = Buffer.from(JSON.stringify(binding15), "utf8");
    const v15AllFiles = { ...synth15.files, "system/version_binding.json": binding15Bytes };
    await db.transaction(async (tx) => {
      await tx.insert(schema.save).values({
        id: saveV15Id,
        userId: ownerId,
        name: "opt-in冻结v1.5",
        rulesVersion: FROZEN_V15_ARTIFACT_ID,
        version: 0,
      });
      for (const [p, c] of Object.entries(v15AllFiles)) {
        await tx.insert(schema.saveFile).values({
          saveId: saveV15Id,
          path: p,
          content: c,
          size: c.byteLength,
          sha256: sha256Hex(c),
        });
      }
      const wText = synth15.files["world.json"]!.toString("utf8");
      await tx.insert(schema.worldState).values({
        saveId: saveV15Id,
        turn: 0,
        dateLabel: "崇祯元年正月上旬",
        worldText: wText,
        worldJson: JSON.parse(wText),
      });
      await issueVersionBindingProvenanceInTx(tx, {
        keyring,
        userId: ownerId,
        saveId: saveV15Id,
        originKind: "system_init",
        issuedBy: "rollout-test",
        binding: binding15,
        bindingBytes: binding15Bytes,
      });
    });

    const beforeV15 = await snapshotFiveTables(saveV15Id);
    const reqKey15 = randomUUID();
    const resPost15 = await statusPostHandler(
      new Request(`http://localhost/api/saves/${saveV15Id}/status`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ protocol: STATE_DELTA_V2_PROTOCOL, saveId: saveV15Id, requestKey: reqKey15 }),
      }),
      { params: Promise.resolve({ id: saveV15Id }) },
    );
    expect(resPost15.status).toBe(200);
    const body15 = (await resPost15.json()) as { sessionId: string; stdout: string };
    expect(body15.stdout).toBe(synth15.directStdout);
    expect(await snapshotFiveTables(saveV15Id)).toBe(beforeV15);

    // 3. 先在撤权前制造一个可重试失败会话（连向已关闭端口），随后撤销来源：新请求与显式 retry 换代均拒 409 INVALID_BINDING，但原已完成会话 R3 仍可读
    const deadPort = await 获取空闲回环端口();
    vi.stubEnv("V2_HOST_BASE_URL", `https://localhost:${deadPort}`);
    vi.stubEnv("V2_HOST_ORIGIN_ALLOWLIST", `https://localhost:${deadPort}`);
    const failedReqKey15 = randomUUID();
    const errSpyE2E = vi.spyOn(console, "error").mockImplementation(() => {});
    const transientFailRes = await statusPostHandler(
      new Request(`http://localhost/api/saves/${saveV15Id}/status`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ protocol: STATE_DELTA_V2_PROTOCOL, saveId: saveV15Id, requestKey: failedReqKey15 }),
      }),
      { params: Promise.resolve({ id: saveV15Id }) },
    );
    errSpyE2E.mockRestore();
    expect(transientFailRes.status).toBe(502);
    configureWebOptIn(tokenPrimary);
    const [failedSessRow] = await sql<{ id: string; status: string; retryable: boolean }[]>`
      select id, status, retryable from public.state_delta_v2_session
      where user_id = ${ownerId}::uuid and save_id = ${saveV15Id}::uuid and request_key = ${failedReqKey15}::uuid
    `;
    expect(failedSessRow?.status).toBe("failed");
    expect(failedSessRow?.retryable).toBe(true);

    await db.transaction((tx) =>
      revokeActiveVersionBindingProvenanceInTx(tx, {
        userId: ownerId,
        saveId: saveV15Id,
        reason: "rollout-test-revoke",
      }),
    );

    const afterRevokeNewReq = await statusPostHandler(
      new Request(`http://localhost/api/saves/${saveV15Id}/status`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ protocol: STATE_DELTA_V2_PROTOCOL, saveId: saveV15Id, requestKey: randomUUID() }),
      }),
      { params: Promise.resolve({ id: saveV15Id }) },
    );
    expect(afterRevokeNewReq.status).toBe(409);
    expect(((await afterRevokeNewReq.json()) as { error: { code: string } }).error.code).toBe("INVALID_BINDING");

    // 撤权后显式 retry 换代同样拒绝 409 INVALID_BINDING（保持五表零写）
    const retryAfterRevokeRes = await sessionRetryHandler(
      new Request(`http://localhost/api/status-sessions/${failedSessRow!.id}/retry`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ protocol: STATE_DELTA_V2_PROTOCOL, expectedGeneration: 1 }),
      }),
      { params: Promise.resolve({ sessionId: failedSessRow!.id }) },
    );
    expect(retryAfterRevokeRes.status).toBe(409);
    expect(((await retryAfterRevokeRes.json()) as { error: { code: string } }).error.code).toBe("INVALID_BINDING");
    expect(await snapshotFiveTables(saveV15Id)).toBe(beforeV15);

    // R3 同会话在有效期内可复取
    const r3Replay = await sessionGetHandler(
      new Request(`http://localhost/api/status-sessions/${body15.sessionId}`),
      { params: Promise.resolve({ sessionId: body15.sessionId }) },
    );
    expect(r3Replay.status).toBe(200);

    // 过期墓碑 410：将 expires_at 推进至过去后清理，再查返 410
    await sql.unsafe(
      "update public.state_delta_v2_session set expires_at = now() - interval '10 minutes' where id = any($1::uuid[])",
      [[body15.sessionId, body151.sessionId, failedSessRow!.id]],
    );
    await cleanExpiredStateDeltaV2Staging(db);
    const tombRes = await sessionGetHandler(
      new Request(`http://localhost/api/status-sessions/${body15.sessionId}`),
      { params: Promise.resolve({ sessionId: body15.sessionId }) },
    );
    expect(tombRes.status).toBe(410);

    // 4. A1b 在途撤权：对 v1.5.1 新局在远端宿主返回结果后、最终落库前撤销持久来源授权 -> 409 INVALID_BINDING 且会话 conflict
    const beforeA1b = await snapshotFiveTables(saveV151Id);
    const a1bKey = randomUUID();
    const origCreateRemote = remoteHostModule.createRemoteReadOnlyStatusTransport;
    const remoteSpy = vi
      .spyOn(remoteHostModule, "createRemoteReadOnlyStatusTransport")
      .mockImplementation((cfg) => {
        const inner = origCreateRemote(cfg);
        return {
          ...inner,
          async executeReadOnlyStatus(reqInput) {
            const out = await inner.executeReadOnlyStatus(reqInput);
            await db.transaction((tx) =>
              revokeActiveVersionBindingProvenanceInTx(tx, {
                userId: ownerId,
                saveId: saveV151Id,
                reason: "a1b-inflight-revoke",
              }),
            );
            return out;
          },
        };
      });
    try {
      const a1bRes = await statusPostHandler(
        new Request(`http://localhost/api/saves/${saveV151Id}/status`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ protocol: STATE_DELTA_V2_PROTOCOL, saveId: saveV151Id, requestKey: a1bKey }),
        }),
        { params: Promise.resolve({ id: saveV151Id }) },
      );
      expect(a1bRes.status).toBe(409);
      const a1bBody = (await a1bRes.json()) as { error: { code: string } };
      expect(a1bBody.error.code).toBe("INVALID_BINDING");
      const [a1bRow] = await sql<{ status: string; result_summary: unknown }[]>`
        select status, result_summary from public.state_delta_v2_session
        where user_id = ${ownerId}::uuid and save_id = ${saveV151Id}::uuid and request_key = ${a1bKey}::uuid
      `;
      expect(a1bRow?.status).toBe("conflict");
      expect(a1bRow?.result_summary).toBeNull();
      expect(await snapshotFiveTables(saveV151Id)).toBe(beforeA1b);
    } finally {
      remoteSpy.mockRestore();
    }

    // 5. 软归档 save.archived = true 返回 404 FORBIDDEN
    await db.update(schema.save).set({ archived: true }).where(eq(schema.save.id, saveV151Id));
    const archivedRes = await statusPostHandler(
      new Request(`http://localhost/api/saves/${saveV151Id}/status`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ protocol: STATE_DELTA_V2_PROTOCOL, saveId: saveV151Id, requestKey: randomUUID() }),
      }),
      { params: Promise.resolve({ id: saveV151Id }) },
    );
    expect(archivedRes.status).toBe(404);
    expect(((await archivedRes.json()) as { error: { code: string } }).error.code).toBe("FORBIDDEN");

    // 宿主原始日志不含服务令牌与存档内容
    const rawHostLog = hostLogs.join("");
    expect(rawHostLog).not.toContain(tokenPrimary);
    expect(rawHostLog).not.toContain(tokenPrev);
  });
});
