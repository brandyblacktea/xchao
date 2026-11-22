import { createHmac, timingSafeEqual } from "node:crypto";
import http from "node:http";
import { createInterface } from "node:readline";

import { drizzle } from "drizzle-orm/postgres-js";
import postgres from "postgres";

import * as schema from "@/db/schema";

import {
  assertLoopbackHttpsUrl,
  createAuthenticatedTlsReadOnlyStatusTransport,
} from "./host-auth";
import { assertLoopbackTestDatabaseUrl } from "./local-test-adapter";
import {
  STATE_DELTA_V2_LIMITS,
  STATE_DELTA_V2_PROTOCOL,
  STATE_DELTA_V2_UUID_RE,
  StateDeltaV2Error,
  serializeStateDeltaV2Json,
  sha256Hex,
} from "./protocol";
import {
  createReadOnlyStatusService,
  type ReadOnlyStatusPhase,
} from "./status-service";

const IPC_PREFIX = "__XCHAO_IPC__:";
const SHA256_HEX_RE = /^[a-f0-9]{64}$/;

interface WebCoordinatorStartupConfig {
  databaseUrl: string;
  hostBaseUrl: string;
  caCertPem: string;
  peerId: string;
  serviceToken: string;
  controllerTokenSha256: string;
  actorAssertionKey: string;
  trustedUserIds?: string[];
  hostCapabilities?: string[];
  artifactCapabilities: Record<string, string[]>;
  allowedSignatures?: string[];
  rootDir?: string;
  budgetLimits?: { candidateMs?: number; serviceMs?: number; platformMs?: number };
  fixedNowIso?: string;
}

type WebControlCommand =
  | { id: string; type: "setClockIso"; iso: string | null }
  | { id: string; type: "setAllowedSignatures"; signatures: string[] | null }
  | {
      id: string;
      type: "setPhaseBehavior";
      phase: ReadOnlyStatusPhase | null;
      simulateProcessLoss?: boolean;
      bumpSaveVersionInPg?: boolean;
      corruptBindingInPg?: boolean;
    }
  | { id: string; type: "setBudgetLimits"; budgetLimits?: { candidateMs?: number; serviceMs?: number; platformMs?: number } }
  | { id: string; type: "shutdown" };

function sendIpc(payload: unknown): void {
  process.stdout.write(`${IPC_PREFIX}${JSON.stringify(payload)}\n`);
}

function safeTextEqual(a: string, b: string): boolean {
  const bufA = Buffer.from(a, "utf8");
  const bufB = Buffer.from(b, "utf8");
  if (bufA.byteLength !== bufB.byteLength) return false;
  return timingSafeEqual(bufA, bufB);
}

function readSingleHeader(value: string | string[] | undefined): string | null {
  if (typeof value === "string") {
    const trimmed = value.trim();
    return trimmed.length > 0 ? trimmed : null;
  }
  return null;
}

function extractBearerToken(headerValue: string | string[] | undefined): string | null {
  const header = readSingleHeader(headerValue);
  if (!header) return null;
  const match = /^Bearer\s+(\S+)$/i.exec(header);
  return match?.[1] ?? null;
}

async function readBoundedJsonBody(req: http.IncomingMessage): Promise<unknown> {
  const contentLengthHeader = readSingleHeader(req.headers["content-length"]);
  if (contentLengthHeader !== null) {
    const declared = Number(contentLengthHeader);
    if (!Number.isFinite(declared) || declared < 0) {
      throw new StateDeltaV2Error("INVALID_REQUEST", "HTTP Content-Length 头无效");
    }
    if (declared >= STATE_DELTA_V2_LIMITS.httpJsonBodyBytesExclusive) {
      req.resume();
      throw new StateDeltaV2Error("LIMIT_EXCEEDED", "HTTP 请求 JSON 正文达到或超过 3,000,000 B 上限");
    }
  }

  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let total = 0;
    let settled = false;

    req.on("data", (chunk: Buffer) => {
      if (settled) return;
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      total += buf.byteLength;
      if (total >= STATE_DELTA_V2_LIMITS.httpJsonBodyBytesExclusive) {
        settled = true;
        reject(new StateDeltaV2Error("LIMIT_EXCEEDED", "HTTP 请求 JSON 正文达到或超过 3,000,000 B 上限"));
        req.resume();
        return;
      }
      chunks.push(buf);
    });
    req.on("error", (err) => {
      if (settled) return;
      settled = true;
      reject(err);
    });
    req.on("close", () => {
      if (settled || req.complete) return;
      settled = true;
      reject(new StateDeltaV2Error("INVALID_REQUEST", "HTTP 请求正文在传输完成前被中断"));
    });
    req.on("end", () => {
      if (settled) return;
      settled = true;
      const raw = Buffer.concat(chunks);
      if (raw.byteLength === 0) {
        resolve({});
        return;
      }
      try {
        const text = new TextDecoder("utf-8", { fatal: true }).decode(raw).trim();
        if (!text) {
          resolve({});
          return;
        }
        resolve(JSON.parse(text));
      } catch {
        reject(new StateDeltaV2Error("INVALID_REQUEST", "HTTP 请求正文不是合法 UTF-8 JSON"));
      }
    });
  });
}

function writeJson(res: http.ServerResponse, status: number, payload: unknown): void {
  const body = serializeStateDeltaV2Json(payload);
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "content-length": String(body.byteLength),
  });
  res.end(body);
}

async function main(): Promise<void> {
  const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
  let sqlClient: postgres.Sql | null = null;
  let server: http.Server | null = null;
  let shuttingDown = false;

  const shutdown = async (code = 0) => {
    if (shuttingDown) return;
    shuttingDown = true;
    try {
      if (server) {
        await new Promise<void>((resolve) => server!.close(() => resolve()));
      }
      if (sqlClient) {
        await sqlClient.end({ timeout: 5 });
      }
    } catch {
      // 忽略关闭阶段错误
    } finally {
      rl.close();
      process.exit(code);
    }
  };

  process.on("SIGTERM", () => void shutdown(0));
  process.on("SIGINT", () => void shutdown(0));

  let fixedClock: Date | null = null;
  let allowedSignatures: Set<string> | null = null;
  let trustedUserIds: Set<string> | null = null;
  let phaseFault: {
    phase: ReadOnlyStatusPhase;
    simulateProcessLoss?: boolean;
    bumpSaveVersionInPg?: boolean;
    corruptBindingInPg?: boolean;
  } | null = null;
  let budgetLimits: { candidateMs?: number; serviceMs?: number; platformMs?: number } | undefined;

  let initialized = false;
  let config!: WebCoordinatorStartupConfig;
  let service!: ReturnType<typeof createReadOnlyStatusService>;

  const buildService = () => {
    const orm = drizzle(sqlClient!, { schema });
    const transport = createAuthenticatedTlsReadOnlyStatusTransport({
      baseUrl: config.hostBaseUrl,
      caCertPem: config.caCertPem,
      peerId: config.peerId,
      serviceToken: config.serviceToken,
      hostCapabilities: config.hostCapabilities,
    });
    const currentAllowedSignatures = allowedSignatures;
    return createReadOnlyStatusService({
      db: orm,
      transport,
      artifactCapabilities: config.artifactCapabilities,
      rootDir: config.rootDir,
      budgetLimits,
      clockNow: () => fixedClock ?? new Date(),
      provenanceVerifier: currentAllowedSignatures
        ? (record, ctx) => {
            if (record.saveId !== ctx.saveId || record.userId !== ctx.userId) return false;
            return (
              typeof record.signature === "string" &&
              currentAllowedSignatures.has(record.signature)
            );
          }
        : undefined,
      onPhase: async (phase, info) => {
        sendIpc({ type: "phase", phase, info });
        if (!phaseFault || phaseFault.phase !== phase) return;
        if (phaseFault.bumpSaveVersionInPg && sqlClient) {
          await sqlClient`update public.save set version = version + 1 where id = ${info.saveId}::uuid`;
        }
        if (phaseFault.corruptBindingInPg && sqlClient) {
          await sqlClient`
            delete from public.save_file
            where save_id = ${info.saveId}::uuid and path = 'system/version_binding.json'
          `;
        }
        if (phaseFault.simulateProcessLoss) {
          throw Object.assign(new Error(`模拟网页协调器在 ${phase} 阶段失联崩溃`), {
            simulateProcessLoss: true,
          });
        }
      },
    });
  };

  const verifyControllerCaller = (req: http.IncomingMessage): void => {
    const rawToken = extractBearerToken(req.headers.authorization);
    if (!rawToken) {
      throw new StateDeltaV2Error("UNAUTHORIZED", "缺少受信测试控制进程调用凭据");
    }
    const tokenSha = sha256Hex(Buffer.from(rawToken, "utf8"));
    if (!safeTextEqual(tokenSha, config.controllerTokenSha256)) {
      throw new StateDeltaV2Error("UNAUTHORIZED", "受信测试控制进程调用凭据无效");
    }
  };

  const verifyTrustedActor = (
    req: http.IncomingMessage,
    method: string,
    urlPath: string,
  ): { userId: string } | null => {
    const nonce = readSingleHeader(req.headers["x-xchao-actor-nonce"]);
    const proof = readSingleHeader(req.headers["x-xchao-actor-proof"]);
    if (!nonce || !proof || !SHA256_HEX_RE.test(proof)) {
      throw new StateDeltaV2Error("UNAUTHORIZED", "缺少受信测试控制进程签发的身份证明");
    }

    const rawTrustedHeader = req.headers["x-xchao-trusted-user-id"];
    if (Array.isArray(rawTrustedHeader)) {
      throw new StateDeltaV2Error("UNAUTHORIZED", "受信用户身份头格式无效");
    }
    const headerUserId = typeof rawTrustedHeader === "string" ? rawTrustedHeader.trim() : "";

    const rawClaimHeader = req.headers["x-xchao-actor-claim"];
    if (Array.isArray(rawClaimHeader)) {
      throw new StateDeltaV2Error("UNAUTHORIZED", "控制进程身份声明头格式无效");
    }
    const claimedUserId = typeof rawClaimHeader === "string" ? rawClaimHeader.trim() : "";

    if (headerUserId !== claimedUserId) {
      throw new StateDeltaV2Error("UNAUTHORIZED", "请求身份与受信测试控制方声明不符");
    }

    const expectedProof = createHmac("sha256", config.actorAssertionKey)
      .update(`${method}\n${urlPath}\n${claimedUserId}\n${nonce}`)
      .digest("hex");
    if (!safeTextEqual(proof, expectedProof)) {
      throw new StateDeltaV2Error("UNAUTHORIZED", "受信测试控制进程身份证明签名校验失败");
    }

    if (!claimedUserId) {
      return null;
    }
    if (trustedUserIds && !trustedUserIds.has(claimedUserId)) {
      throw new StateDeltaV2Error("UNAUTHORIZED", "请求用户身份未在受信测试控制白名单内");
    }
    return { userId: claimedUserId };
  };

  for await (const line of rl) {
    const trimmed = line.trim();
    if (!trimmed) continue;

    if (!initialized) {
      initialized = true;
      try {
        config = JSON.parse(trimmed) as WebCoordinatorStartupConfig;
        if (typeof config.databaseUrl !== "string" || config.databaseUrl.trim().length === 0) {
          throw new StateDeltaV2Error("INVALID_REQUEST", "网页协调器缺少测试数据库连接串");
        }
        assertLoopbackTestDatabaseUrl(config.databaseUrl);
        assertLoopbackHttpsUrl(config.hostBaseUrl);
        if (typeof config.controllerTokenSha256 !== "string" || !SHA256_HEX_RE.test(config.controllerTokenSha256)) {
          throw new StateDeltaV2Error("UNAUTHORIZED", "网页协调器缺少有效的控制进程调用凭据摘要");
        }
        if (typeof config.actorAssertionKey !== "string" || config.actorAssertionKey.trim().length < 16) {
          throw new StateDeltaV2Error("UNAUTHORIZED", "网页协调器缺少有效的身份签名密钥");
        }
        if (config.trustedUserIds !== undefined) {
          if (!Array.isArray(config.trustedUserIds)) {
            throw new StateDeltaV2Error("INVALID_REQUEST", "trustedUserIds 必须是 UUID 字符串数组");
          }
          for (const uid of config.trustedUserIds) {
            if (typeof uid !== "string" || !STATE_DELTA_V2_UUID_RE.test(uid)) {
              throw new StateDeltaV2Error("INVALID_REQUEST", `trustedUserIds 包含无效 UUID：${String(uid)}`);
            }
          }
          trustedUserIds = new Set(config.trustedUserIds);
        } else {
          trustedUserIds = null;
        }

        fixedClock = config.fixedNowIso ? new Date(config.fixedNowIso) : null;
        allowedSignatures = Array.isArray(config.allowedSignatures)
          ? new Set(config.allowedSignatures)
          : null;
        budgetLimits = config.budgetLimits;

        sqlClient = postgres(config.databaseUrl, { max: 8, prepare: false });
        service = buildService();

        server = http.createServer(async (req, res) => {
          try {
            const method = req.method ?? "GET";
            const urlPath = (req.url ?? "/").split("?")[0] ?? "/";

            verifyControllerCaller(req);

            if (method === "POST" && urlPath === "/v2/web/status") {
              const actor = verifyTrustedActor(req, method, urlPath);
              const body = await readBoundedJsonBody(req);
              const result = await service.executeReadOnlyStatus(actor, body);
              writeJson(res, 200, result);
              return;
            }

            const getMatch = /^\/v2\/web\/status\/sessions\/([^/]+)$/.exec(urlPath);
            if (method === "GET" && getMatch) {
              const actor = verifyTrustedActor(req, method, urlPath);
              const sessionId = decodeURIComponent(getMatch[1]!);
              const view = await service.getStatusSession(actor, sessionId);
              writeJson(res, 200, view);
              return;
            }

            const retryMatch = /^\/v2\/web\/status\/sessions\/([^/]+)\/retry$/.exec(urlPath);
            if (method === "POST" && retryMatch) {
              const actor = verifyTrustedActor(req, method, urlPath);
              const sessionId = decodeURIComponent(retryMatch[1]!);
              const body = (await readBoundedJsonBody(req)) as { expectedGeneration?: number };
              const retried = await service.retryStatusSession(actor, {
                sessionId,
                expectedGeneration: Number(body?.expectedGeneration ?? 0),
              });
              writeJson(res, 200, retried);
              return;
            }

            if (method === "POST" && urlPath === "/v2/web/status/cleanup") {
              const body = (await readBoundedJsonBody(req)) as { nowIso?: string };
              const cleaned = await service.cleanExpiredSessions(
                body?.nowIso ? new Date(body.nowIso) : undefined,
              );
              writeJson(res, 200, cleaned);
              return;
            }

            throw new StateDeltaV2Error("INVALID_REQUEST", `未知网页协调器测试路由：${method} ${urlPath}`);
          } catch (error) {
            const err =
              error instanceof StateDeltaV2Error
                ? error
                : new StateDeltaV2Error("ENGINE_FAILED", error instanceof Error ? error.message : String(error));
            if (!res.headersSent && !res.destroyed) {
              writeJson(res, err.status, {
                protocol: STATE_DELTA_V2_PROTOCOL,
                error: { code: err.code, message: err.message, retryable: false },
              });
            }
          }
        });

        await new Promise<void>((resolve, reject) => {
          server!.once("error", reject);
          server!.listen(0, "127.0.0.1", () => {
            server!.off("error", reject);
            resolve();
          });
        });

        const addr = server.address();
        if (!addr || typeof addr === "string") {
          throw new Error("无法获取网页协调器进程监听端口");
        }
        sendIpc({
          type: "ready",
          pid: process.pid,
          baseUrl: `http://127.0.0.1:${addr.port}`,
        });
      } catch (err) {
        sendIpc({
          type: "startup_error",
          message: err instanceof Error ? err.message : String(err),
        });
        await shutdown(1);
      }
      continue;
    }

    let cmd: WebControlCommand;
    try {
      cmd = JSON.parse(trimmed) as WebControlCommand;
    } catch {
      continue;
    }

    try {
      if (cmd.type === "setClockIso") {
        fixedClock = cmd.iso ? new Date(cmd.iso) : null;
        sendIpc({ type: "reply", id: cmd.id, ok: true, data: null });
      } else if (cmd.type === "setAllowedSignatures") {
        allowedSignatures = Array.isArray(cmd.signatures) ? new Set(cmd.signatures) : null;
        service = buildService();
        sendIpc({ type: "reply", id: cmd.id, ok: true, data: null });
      } else if (cmd.type === "setPhaseBehavior") {
        phaseFault = cmd.phase
          ? {
              phase: cmd.phase,
              simulateProcessLoss: cmd.simulateProcessLoss,
              bumpSaveVersionInPg: cmd.bumpSaveVersionInPg,
              corruptBindingInPg: cmd.corruptBindingInPg,
            }
          : null;
        sendIpc({ type: "reply", id: cmd.id, ok: true, data: null });
      } else if (cmd.type === "setBudgetLimits") {
        budgetLimits = cmd.budgetLimits;
        service = buildService();
        sendIpc({ type: "reply", id: cmd.id, ok: true, data: null });
      } else if (cmd.type === "shutdown") {
        sendIpc({ type: "reply", id: cmd.id, ok: true, data: null });
        await shutdown(0);
        return;
      }
    } catch (err) {
      sendIpc({
        type: "reply",
        id: cmd.id,
        ok: false,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  await shutdown(0);
}

void main();
