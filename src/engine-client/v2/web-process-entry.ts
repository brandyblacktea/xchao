import http from "node:http";
import { createInterface } from "node:readline";

import { drizzle } from "drizzle-orm/postgres-js";
import postgres from "postgres";

import * as schema from "@/db/schema";

import { createAuthenticatedTlsReadOnlyStatusTransport } from "./host-auth";
import {
  STATE_DELTA_V2_PROTOCOL,
  StateDeltaV2Error,
  serializeStateDeltaV2Json,
} from "./protocol";
import {
  createReadOnlyStatusService,
  type ReadOnlyStatusPhase,
} from "./status-service";

const IPC_PREFIX = "__XCHAO_IPC__:";

interface WebCoordinatorStartupConfig {
  databaseUrl: string;
  hostBaseUrl: string;
  caCertPem: string;
  peerId: string;
  serviceToken: string;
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

async function readJson(req: http.IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }
  const raw = Buffer.concat(chunks).toString("utf8").trim();
  if (!raw) return {};
  return JSON.parse(raw);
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
    return createReadOnlyStatusService({
      db: orm,
      transport,
      artifactCapabilities: config.artifactCapabilities,
      rootDir: config.rootDir,
      budgetLimits,
      clockNow: () => fixedClock ?? new Date(),
      provenanceVerifier: (record, ctx) => {
        if (record.saveId !== ctx.saveId || record.userId !== ctx.userId) return false;
        if (!allowedSignatures) return true;
        return typeof record.signature === "string" && allowedSignatures.has(record.signature);
      },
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

  for await (const line of rl) {
    const trimmed = line.trim();
    if (!trimmed) continue;

    if (!initialized) {
      initialized = true;
      try {
        config = JSON.parse(trimmed) as WebCoordinatorStartupConfig;
        fixedClock = config.fixedNowIso ? new Date(config.fixedNowIso) : null;
        allowedSignatures = config.allowedSignatures ? new Set(config.allowedSignatures) : null;
        budgetLimits = config.budgetLimits;

        sqlClient = postgres(config.databaseUrl, { max: 8, prepare: false });
        service = buildService();

        server = http.createServer(async (req, res) => {
          try {
            const method = req.method ?? "GET";
            const urlPath = (req.url ?? "/").split("?")[0] ?? "/";
            const actorHeader = req.headers["x-xchao-trusted-user-id"];
            const actor =
              typeof actorHeader === "string" && actorHeader.trim().length > 0
                ? { userId: actorHeader.trim() }
                : null;

            if (method === "POST" && urlPath === "/v2/web/status") {
              const body = await readJson(req);
              const result = await service.executeReadOnlyStatus(actor, body);
              writeJson(res, 200, result);
              return;
            }

            const getMatch = /^\/v2\/web\/status\/sessions\/([^/]+)$/.exec(urlPath);
            if (method === "GET" && getMatch) {
              const sessionId = decodeURIComponent(getMatch[1]!);
              const view = await service.getStatusSession(actor, sessionId);
              writeJson(res, 200, view);
              return;
            }

            const retryMatch = /^\/v2\/web\/status\/sessions\/([^/]+)\/retry$/.exec(urlPath);
            if (method === "POST" && retryMatch) {
              const sessionId = decodeURIComponent(retryMatch[1]!);
              const body = (await readJson(req)) as { expectedGeneration?: number };
              const retried = await service.retryStatusSession(actor, {
                sessionId,
                expectedGeneration: Number(body?.expectedGeneration ?? 0),
              });
              writeJson(res, 200, retried);
              return;
            }

            if (method === "POST" && urlPath === "/v2/web/status/cleanup") {
              const body = (await readJson(req)) as { nowIso?: string };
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
            writeJson(res, err.status, {
              protocol: STATE_DELTA_V2_PROTOCOL,
              error: { code: err.code, message: err.message, retryable: false },
            });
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
        allowedSignatures = cmd.signatures ? new Set(cmd.signatures) : null;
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
