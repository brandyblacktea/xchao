import { spawn, type ChildProcessByStdio } from "node:child_process";
import { createHmac, randomUUID } from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { createInterface } from "node:readline";
import type { Readable, Writable } from "node:stream";

import { eq } from "drizzle-orm";
import { drizzle } from "drizzle-orm/postgres-js";
import postgres from "postgres";

import * as schema from "@/db/schema";
import { createSystemInitBinding } from "@/lib/versioning/binding";
import { getEngineManifest, resolveArtifactExecution } from "@/lib/versioning/manifest";

import type { DirMap } from "../dir";
import {
  buildSanitizedHostEnv,
  generateEphemeralLoopbackTlsMaterial,
  generateOpaqueCredential,
  type HostAuditEntry,
} from "./host-auth";
import {
  assertLoopbackTestDatabaseUrl,
  runFrozenStatusProcess,
  type LocalTestHostFaults,
  type LocalTestHostStats,
} from "./local-test-adapter";
import {
  STATE_DELTA_V2_LIMITS,
  STATE_DELTA_V2_PROTOCOL,
  STATE_DELTA_V2_STATUS_CAPABILITY,
  StateDeltaV2Error,
  sha256Hex,
  type StateDeltaV2ErrorCode,
} from "./protocol";
import type { StateDeltaV2CleanupResult } from "./staging";
import type {
  ReadOnlyStatusPhase,
  ReadOnlyStatusResult,
  ReadOnlyStatusSessionView,
} from "./status-service";

const IPC_PREFIX = "__XCHAO_IPC__:";

export interface ReadOnlyHostSubprocessOptions {
  tls: { serverCertPem: string; serverKeyPem: string };
  peerId: string;
  serviceTokenSha256: string;
  allowedArtifactIds: readonly string[];
  artifactCapabilities: Readonly<Record<string, readonly string[]>>;
  hostCapabilities?: readonly string[];
  workRootDir?: string;
  pythonBin?: string;
  rootDir?: string;
  maxAttemptMs?: number;
  opTokenTtlMs?: number;
  faults?: LocalTestHostFaults;
}

export interface ReadOnlyHostSubprocessHandle {
  readonly pid: number;
  readonly baseUrl: string;
  readonly workRootDir: string;
  readonly hostCapabilities: readonly string[];
  readonly leakedEnvKeys: readonly string[];
  setFaults(faults: LocalTestHostFaults): Promise<void>;
  getStats(): Promise<LocalTestHostStats>;
  getAuditLogs(): Promise<HostAuditEntry[]>;
  getJobInputChunkCount(jobId: string): Promise<number>;
  waitForActiveBodyRead(kind: "input" | "execute"): Promise<void>;
  advanceClockMs(deltaMs: number): Promise<number>;
  getRawLogs(): string;
  close(): Promise<number | null>;
}

export interface WebCoordinatorSubprocessOptions {
  databaseUrl: string;
  hostBaseUrl: string;
  caCertPem: string;
  peerId: string;
  serviceToken: string;
  controllerToken?: string;
  actorAssertionKey?: string;
  trustedUserIds?: readonly string[];
  hostCapabilities?: readonly string[];
  artifactCapabilities: Readonly<Record<string, readonly string[]>>;
  allowedSignatures?: readonly string[];
  rootDir?: string;
  budgetLimits?: { candidateMs?: number; serviceMs?: number; platformMs?: number };
  fixedNowIso?: string;
}

export interface WebCoordinatorSubprocessHandle {
  readonly pid: number;
  readonly baseUrl: string;
  executeStatus(
    userId: string | null | undefined,
    payload: unknown,
  ): Promise<ReadOnlyStatusResult>;
  getSession(
    userId: string | null | undefined,
    sessionId: string,
  ): Promise<ReadOnlyStatusSessionView>;
  retrySession(
    userId: string | null | undefined,
    sessionId: string,
    expectedGeneration: number,
  ): Promise<ReadOnlyStatusResult>;
  cleanup(nowIso?: string): Promise<StateDeltaV2CleanupResult>;
  setClockIso(iso: string | null): Promise<void>;
  setAllowedSignatures(signatures: readonly string[] | null): Promise<void>;
  setPhaseBehavior(behavior: {
    phase: ReadOnlyStatusPhase | null;
    simulateProcessLoss?: boolean;
    bumpSaveVersionInPg?: boolean;
    corruptBindingInPg?: boolean;
  }): Promise<void>;
  setBudgetLimits(budgetLimits?: {
    candidateMs?: number;
    serviceMs?: number;
    platformMs?: number;
  }): Promise<void>;
  waitForPhase(phase: ReadOnlyStatusPhase, timeoutMs?: number): Promise<{ sessionId: string; generation: number; saveId: string }>;
  getRawLogs(): string;
  close(): Promise<number | null>;
}

function defaultPythonBin(): string {
  return process.env.XCHAO_PYTHON_BIN || process.env.PYTHON_BIN || "python3";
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

interface IpcChildHandle {
  child: ChildProcessByStdio<Writable, Readable, Readable>;
  sendCommand<T>(payload: Record<string, unknown>, timeoutMs?: number): Promise<T>;
  getRawLogs(): string;
  closeGracefully(): Promise<number | null>;
  onEvent?: (msg: Record<string, unknown>) => void;
}

async function spawnWorkerProcess<TReady extends Record<string, unknown>>(params: {
  rootDir: string;
  entryRelativePath: string;
  env: NodeJS.ProcessEnv;
  startupConfig: unknown;
  onEvent?: (msg: Record<string, unknown>) => void;
}): Promise<{ handle: IpcChildHandle; ready: TReady }> {
  const tsxCliPath = path.resolve(params.rootDir, "node_modules/tsx/dist/cli.mjs");
  const entryPath = path.resolve(params.rootDir, params.entryRelativePath);
  const child = spawn(process.execPath, [tsxCliPath, entryPath], {
    cwd: params.rootDir,
    env: params.env,
    stdio: ["pipe", "pipe", "pipe"],
  });

  const rawLogs: string[] = [];
  const pendingReplies = new Map<
    string,
    { resolve: (val: unknown) => void; reject: (err: Error) => void }
  >();
  let readySettled = false;
  let exitCode: number | null = null;
  let exitPromiseResolve!: (code: number | null) => void;
  const exitPromise = new Promise<number | null>((resolve) => {
    exitPromiseResolve = resolve;
  });

  const rl = createInterface({ input: child.stdout, crlfDelay: Infinity });
  child.stderr.on("data", (chunk: Buffer) => {
    rawLogs.push(chunk.toString("utf8"));
  });

  let eventHandler = params.onEvent;

  const ready = await new Promise<TReady>((resolveReady, rejectReady) => {
    const startupTimer = setTimeout(() => {
      if (readySettled) return;
      readySettled = true;
      child.kill("SIGKILL");
      rejectReady(new Error(`子进程 ${params.entryRelativePath} 启动超时：${rawLogs.join("")}`));
    }, 15_000);

    rl.on("line", (line) => {
      if (!line.startsWith(IPC_PREFIX)) {
        rawLogs.push(`${line}\n`);
        return;
      }
      let msg: Record<string, unknown>;
      try {
        msg = JSON.parse(line.slice(IPC_PREFIX.length)) as Record<string, unknown>;
      } catch {
        return;
      }

      if (msg.type === "ready") {
        if (!readySettled) {
          readySettled = true;
          clearTimeout(startupTimer);
          resolveReady(msg as TReady);
        }
        return;
      }
      if (msg.type === "startup_error") {
        if (!readySettled) {
          readySettled = true;
          clearTimeout(startupTimer);
          rejectReady(new Error(String(msg.message ?? "子进程启动失败")));
        }
        return;
      }
      if (msg.type === "reply" && typeof msg.id === "string") {
        const entry = pendingReplies.get(msg.id);
        if (entry) {
          pendingReplies.delete(msg.id);
          if (msg.ok) entry.resolve(msg.data);
          else entry.reject(new Error(String(msg.error ?? "子进程控制命令失败")));
        }
        return;
      }
      eventHandler?.(msg);
    });

    child.once("exit", (code) => {
      exitCode = code;
      exitPromiseResolve(code);
      if (!readySettled) {
        readySettled = true;
        clearTimeout(startupTimer);
        rejectReady(new Error(`子进程 ${params.entryRelativePath} 提前退出(${code})：${rawLogs.join("")}`));
      }
      for (const [id, pending] of pendingReplies.entries()) {
        pendingReplies.delete(id);
        pending.reject(new Error(`子进程在响应命令前已退出(${code})`));
      }
    });

    child.stdin.write(`${JSON.stringify(params.startupConfig)}\n`);
  });

  const handle: IpcChildHandle = {
    child,
    set onEvent(fn: ((msg: Record<string, unknown>) => void) | undefined) {
      eventHandler = fn;
    },
    get onEvent() {
      return eventHandler;
    },
    sendCommand<T>(payload: Record<string, unknown>, timeoutMs = 10_000): Promise<T> {
      if (exitCode !== null) {
        return Promise.reject(new Error(`子进程已退出(${exitCode})`));
      }
      const id = randomUUID();
      return new Promise<T>((resolve, reject) => {
        const timer = setTimeout(() => {
          pendingReplies.delete(id);
          reject(new Error(`子进程控制命令 ${String(payload.type)} 超时`));
        }, timeoutMs);
        pendingReplies.set(id, {
          resolve: (val) => {
            clearTimeout(timer);
            resolve(val as T);
          },
          reject: (err) => {
            clearTimeout(timer);
            reject(err);
          },
        });
        child.stdin.write(`${JSON.stringify({ ...payload, id })}\n`);
      });
    },
    getRawLogs() {
      return rawLogs.join("");
    },
    async closeGracefully() {
      if (exitCode !== null) {
        rl.close();
        return exitCode;
      }
      try {
        await handle.sendCommand({ type: "shutdown" }, 3_000);
      } catch {
        child.kill("SIGTERM");
      }
      const code = await Promise.race([
        exitPromise,
        new Promise<number | null>((resolve) => {
          setTimeout(() => {
            child.kill("SIGKILL");
            void exitPromise.then(resolve);
          }, 2_000);
        }),
      ]);
      rl.close();
      return code;
    },
  };

  return { handle, ready };
}

/** 启动独立 OS 进程的认证只读 status 宿主（环境中不包含任何数据库连接串或密钥）。 */
export async function startReadOnlyStatusHostProcess(
  options: ReadOnlyHostSubprocessOptions,
): Promise<ReadOnlyHostSubprocessHandle> {
  const rootDir = options.rootDir ?? process.cwd();
  const { handle, ready } = await spawnWorkerProcess<{
    pid: number;
    baseUrl: string;
    workRootDir: string;
    hostCapabilities: string[];
    leakedEnvKeys: string[];
  }>({
    rootDir,
    entryRelativePath: "src/engine-client/v2/host-process-entry.ts",
    env: buildSanitizedHostEnv(process.env),
    startupConfig: {
      tls: options.tls,
      peerId: options.peerId,
      serviceTokenSha256: options.serviceTokenSha256,
      allowedArtifactIds: [...options.allowedArtifactIds],
      artifactCapabilities: options.artifactCapabilities,
      hostCapabilities: options.hostCapabilities ? [...options.hostCapabilities] : undefined,
      workRootDir: options.workRootDir,
      pythonBin: options.pythonBin ?? defaultPythonBin(),
      rootDir,
      maxAttemptMs: options.maxAttemptMs,
      opTokenTtlMs: options.opTokenTtlMs,
      faults: options.faults,
    },
  });

  return {
    pid: ready.pid,
    baseUrl: ready.baseUrl,
    workRootDir: ready.workRootDir,
    hostCapabilities: ready.hostCapabilities,
    leakedEnvKeys: ready.leakedEnvKeys,
    setFaults(faults) {
      return handle.sendCommand<void>({ type: "setFaults", faults });
    },
    getStats() {
      return handle.sendCommand<LocalTestHostStats>({ type: "getStats" });
    },
    getAuditLogs() {
      return handle.sendCommand<HostAuditEntry[]>({ type: "getAuditLogs" });
    },
    getJobInputChunkCount(jobId) {
      return handle.sendCommand<number>({ type: "getJobInputChunkCount", jobId });
    },
    waitForActiveBodyRead(kind) {
      return handle.sendCommand<void>({ type: "waitForActiveBodyRead", kind });
    },
    async advanceClockMs(deltaMs) {
      const res = await handle.sendCommand<{ clockOffsetMs: number }>({
        type: "advanceClockMs",
        deltaMs,
      });
      return res.clockOffsetMs;
    },
    getRawLogs() {
      return handle.getRawLogs();
    },
    close() {
      return handle.closeGracefully();
    },
  };
}

async function callWebCoordinatorHttp<T>(
  baseUrl: string,
  method: string,
  pathname: string,
  userId: string | null | undefined,
  auth: { controllerToken: string; actorAssertionKey: string },
  body?: unknown,
): Promise<T> {
  const encoded = body === undefined ? undefined : Buffer.from(JSON.stringify(body), "utf8");
  const nonce = randomUUID();
  const claimedUserId = typeof userId === "string" ? userId.trim() : "";
  const actorProof = createHmac("sha256", auth.actorAssertionKey)
    .update(`${method}\n${pathname}\n${claimedUserId}\n${nonce}`)
    .digest("hex");
  const headers: Record<string, string> = {
    authorization: ["Bear", "er ", auth.controllerToken].join(""),
    "x-xchao-actor-nonce": nonce,
    "x-xchao-actor-claim": claimedUserId,
    "x-xchao-actor-proof": actorProof,
  };
  if (typeof userId === "string") {
    headers["x-xchao-trusted-user-id"] = userId;
  }
  if (encoded) {
    headers["content-type"] = "application/json; charset=utf-8";
    headers["content-length"] = String(encoded.byteLength);
  }

  return new Promise<T>((resolve, reject) => {
    const req = http.request(`${baseUrl}${pathname}`, { method, headers }, (res) => {
      const chunks: Buffer[] = [];
      res.on("data", (chunk: Buffer) => chunks.push(chunk));
      res.on("end", () => {
        const raw = Buffer.concat(chunks).toString("utf8");
        let parsed: Record<string, unknown>;
        try {
          parsed = JSON.parse(raw) as Record<string, unknown>;
        } catch {
          reject(new StateDeltaV2Error("ENGINE_FAILED", `网页协调器返回非 JSON 响应(${res.statusCode})`));
          return;
        }
        if ((res.statusCode ?? 500) >= 200 && (res.statusCode ?? 500) < 300) {
          resolve(parsed as T);
          return;
        }
        const errObj = parsed.error as { code?: StateDeltaV2ErrorCode; message?: string } | undefined;
        if (errObj?.code && typeof errObj.code === "string") {
          reject(new StateDeltaV2Error(errObj.code, errObj.message ?? errObj.code));
          return;
        }
        reject(new StateDeltaV2Error("ENGINE_FAILED", `网页协调器返回异常状态码 ${res.statusCode}`));
      });
    });
    req.on("error", (err) => {
      reject(new StateDeltaV2Error("ENGINE_FAILED", `请求网页协调器进程失败：${err.message}`));
    });
    if (encoded) req.write(encoded);
    req.end();
  });
}

/** 启动独立 OS 进程的网页只读 status 协调器（持有 PG15 连接与提交权）。 */
export async function startWebCoordinatorProcess(
  options: WebCoordinatorSubprocessOptions,
): Promise<WebCoordinatorSubprocessHandle> {
  const rootDir = options.rootDir ?? process.cwd();
  const controllerToken = options.controllerToken ?? generateOpaqueCredential();
  const controllerTokenSha256 = sha256Hex(Buffer.from(controllerToken, "utf8"));
  const actorAssertionKey = options.actorAssertionKey ?? generateOpaqueCredential();
  const coordinatorAuth = { controllerToken, actorAssertionKey };
  const phaseWaiters = new Map<
    ReadOnlyStatusPhase,
    Array<(info: { sessionId: string; generation: number; saveId: string }) => void>
  >();

  const { handle, ready } = await spawnWorkerProcess<{
    pid: number;
    baseUrl: string;
  }>({
    rootDir,
    entryRelativePath: "src/engine-client/v2/web-process-entry.ts",
    env: { ...process.env },
    startupConfig: {
      databaseUrl: options.databaseUrl,
      hostBaseUrl: options.hostBaseUrl,
      caCertPem: options.caCertPem,
      peerId: options.peerId,
      serviceToken: options.serviceToken,
      controllerTokenSha256,
      actorAssertionKey,
      trustedUserIds: options.trustedUserIds ? [...options.trustedUserIds] : undefined,
      hostCapabilities: options.hostCapabilities ? [...options.hostCapabilities] : undefined,
      artifactCapabilities: options.artifactCapabilities,
      allowedSignatures: options.allowedSignatures ? [...options.allowedSignatures] : undefined,
      rootDir,
      budgetLimits: options.budgetLimits,
      fixedNowIso: options.fixedNowIso,
    },
    onEvent(msg) {
      if (msg.type === "phase" && typeof msg.phase === "string") {
        const phase = msg.phase as ReadOnlyStatusPhase;
        const list = phaseWaiters.get(phase);
        if (list && list.length > 0) {
          phaseWaiters.delete(phase);
          const info = msg.info as { sessionId: string; generation: number; saveId: string };
          for (const resolve of list) resolve(info);
        }
      }
    },
  });

  return {
    pid: ready.pid,
    baseUrl: ready.baseUrl,
    executeStatus(userId, payload) {
      return callWebCoordinatorHttp<ReadOnlyStatusResult>(
        ready.baseUrl,
        "POST",
        "/v2/web/status",
        userId,
        coordinatorAuth,
        payload,
      );
    },
    getSession(userId, sessionId) {
      return callWebCoordinatorHttp<ReadOnlyStatusSessionView>(
        ready.baseUrl,
        "GET",
        `/v2/web/status/sessions/${encodeURIComponent(sessionId)}`,
        userId,
        coordinatorAuth,
      );
    },
    retrySession(userId, sessionId, expectedGeneration) {
      return callWebCoordinatorHttp<ReadOnlyStatusResult>(
        ready.baseUrl,
        "POST",
        `/v2/web/status/sessions/${encodeURIComponent(sessionId)}/retry`,
        userId,
        coordinatorAuth,
        { expectedGeneration },
      );
    },
    cleanup(nowIso) {
      return callWebCoordinatorHttp<StateDeltaV2CleanupResult>(
        ready.baseUrl,
        "POST",
        "/v2/web/status/cleanup",
        null,
        coordinatorAuth,
        { nowIso },
      );
    },
    setClockIso(iso) {
      return handle.sendCommand<void>({ type: "setClockIso", iso });
    },
    setAllowedSignatures(signatures) {
      return handle.sendCommand<void>({
        type: "setAllowedSignatures",
        signatures: signatures ? [...signatures] : null,
      });
    },
    setPhaseBehavior(behavior) {
      return handle.sendCommand<void>({ type: "setPhaseBehavior", ...behavior });
    },
    setBudgetLimits(budgetLimits) {
      return handle.sendCommand<void>({ type: "setBudgetLimits", budgetLimits });
    },
    waitForPhase(phase, timeoutMs = 10_000) {
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          reject(new Error(`等待网页协调器阶段 ${phase} 超时`));
        }, timeoutMs);
        const list = phaseWaiters.get(phase) ?? [];
        list.push((info) => {
          clearTimeout(timer);
          resolve(info);
        });
        phaseWaiters.set(phase, list);
      });
    },
    getRawLogs() {
      return handle.getRawLogs();
    },
    close() {
      return handle.closeGracefully();
    },
  };
}

export interface CrossProcessLongFixtureResult {
  fixtureDir: string;
  artifactId: string;
  webPid: number;
  hostPid: number;
  leakedHostEnvKeys: readonly string[];
  elapsedMs: number;
  selectedFileCount: number;
  selectedBytes: number;
  maxRequestJsonBytes: number;
  maxResponseJsonBytes: number;
  stdoutBytes: number;
  stdoutSha256: string;
  stdoutMatchedDirectHost: boolean;
  businessTablesZeroWrite: boolean;
  hostSpawnCount: number;
  sessionId: string;
}

/**
 * 跨进程回环 HTTPS + 双独立 OS 进程（webPid / hostPid）的授权长档复跑验证入口。
 */
export async function verifyCrossProcessLongFixtureStatus(input: {
  databaseUrl: string;
  fixtureDir: string;
  artifactId?: string;
  pythonBin?: string;
  rootDir?: string;
}): Promise<CrossProcessLongFixtureResult> {
  assertLoopbackTestDatabaseUrl(input.databaseUrl);
  if (!fs.existsSync(input.fixtureDir) || !fs.statSync(input.fixtureDir).isDirectory()) {
    throw new StateDeltaV2Error("INVALID_REQUEST", `授权夹具目录不存在：${input.fixtureDir}`);
  }
  const worldPath = path.join(input.fixtureDir, "world.json");
  if (!fs.existsSync(worldPath)) {
    throw new StateDeltaV2Error("INVALID_REQUEST", `授权夹具目录缺少 world.json：${input.fixtureDir}`);
  }

  const rootDir = input.rootDir ?? process.cwd();
  const manifest = getEngineManifest();
  const artifactId = input.artifactId ?? manifest.currentArtifactId;
  const resolved = resolveArtifactExecution(artifactId, rootDir, manifest);
  const pythonBin = input.pythonBin ?? defaultPythonBin();

  const fixtureFiles = walkDirectoryFiles(input.fixtureDir);
  delete fixtureFiles["system/version_binding.json"];

  const directWorkDir = fs.mkdtempSync(path.join(os.tmpdir(), "xchao-v2-xp-direct-"));
  let directStdout: string;
  try {
    writeFilesToWorkDir(directWorkDir, fixtureFiles);
    const directOut = await runFrozenStatusProcess({
      pythonBin,
      artifactDir: resolved.artifactDir,
      workDir: directWorkDir,
      timeoutMs: STATE_DELTA_V2_LIMITS.candidateEndToEndMs,
    });
    if (directOut.exitCode !== 0 || directOut.stderrBytes.byteLength > 0) {
      throw new StateDeltaV2Error("ENGINE_FAILED", `基准冻结宿主运行失败（code=${directOut.exitCode}）`);
    }
    directStdout = new TextDecoder("utf-8", { fatal: true }).decode(directOut.stdoutBytes);
  } finally {
    fs.rmSync(directWorkDir, { recursive: true, force: true });
  }

  const tls = generateEphemeralLoopbackTlsMaterial();
  const peerId = `web-coordinator-${randomUUID()}`;
  const serviceToken = generateOpaqueCredential();
  const serviceTokenSha256 = sha256Hex(Buffer.from(serviceToken, "utf8"));
  const artifactCapabilities = { [artifactId]: [STATE_DELTA_V2_STATUS_CAPABILITY] };

  const hostProc = await startReadOnlyStatusHostProcess({
    tls: { serverCertPem: tls.serverCertPem, serverKeyPem: tls.serverKeyPem },
    peerId,
    serviceTokenSha256,
    allowedArtifactIds: [artifactId],
    artifactCapabilities,
    pythonBin,
    rootDir,
  });

  const sqlClient = postgres(input.databaseUrl, { max: 8, prepare: false });
  const orm = drizzle(sqlClient, { schema });
  const userId = randomUUID();
  const saveId = randomUUID();
  const requestKey = randomUUID();

  let webProc: WebCoordinatorSubprocessHandle | null = null;
  try {
    await sqlClient.unsafe(
      "insert into public.app_user (id,email,role,allowed) values ($1,$2,'player',true)",
      [userId, `v2-xp-long-${userId}@example.test`],
    );
    await sqlClient.unsafe(
      "insert into public.save (id,user_id,name,rules_version,version) values ($1,$2,'跨进程授权长档复验',$3,0)",
      [saveId, userId, artifactId],
    );

    const worldBytes = fixtureFiles["world.json"]!;
    const npzBytes = fixtureFiles["abm_state.npz"] ?? null;
    const binding = createSystemInitBinding({
      saveId,
      userId,
      saveVersion: 0,
      worldBytes,
      npzBytes,
      artifact: resolved.artifact,
    });
    const bindingBytes = Buffer.from(JSON.stringify(binding), "utf8");
    const allSeedFiles: DirMap = {
      ...fixtureFiles,
      "system/version_binding.json": bindingBytes,
    };

    for (const [relPath, content] of Object.entries(allSeedFiles)) {
      await orm.insert(schema.saveFile).values({
        saveId,
        path: relPath,
        content,
        size: content.byteLength,
        sha256: sha256Hex(content),
      });
    }

    const worldText = worldBytes.toString("utf8");
    const worldObj = JSON.parse(worldText) as Record<string, unknown>;
    await orm.insert(schema.worldState).values({
      saveId,
      turn: typeof worldObj.turn === "number" ? worldObj.turn : 0,
      dateLabel: typeof worldObj.date === "string" ? worldObj.date : "崇祯元年正月上旬",
      worldText,
      worldJson: worldObj,
    });

    webProc = await startWebCoordinatorProcess({
      databaseUrl: input.databaseUrl,
      hostBaseUrl: hostProc.baseUrl,
      caCertPem: tls.caCertPem,
      peerId,
      serviceToken,
      hostCapabilities: [...hostProc.hostCapabilities],
      artifactCapabilities,
      allowedSignatures: [binding.signature!],
      rootDir,
    });

    const snapshotTables = async () => {
      const saveRow = await sqlClient`select version, updated_at from public.save where id = ${saveId}::uuid`;
      const saveFiles = await sqlClient`select path, size, sha256 from public.save_file where save_id = ${saveId}::uuid order by path`;
      const ws = await sqlClient`select turn, date_label, md5(world_text) as world_md5, updated_at from public.world_state where save_id = ${saveId}::uuid`;
      const ev = await sqlClient`select count(*)::int as c from public.event_log where save_id = ${saveId}::uuid`;
      const tr = await sqlClient`select count(*)::int as c from public.tick_run where save_id = ${saveId}::uuid`;
      return JSON.stringify({ saveRow, saveFiles, ws, ev, tr });
    };

    const beforeSnapshot = await snapshotTables();
    const started = performance.now();
    const result = await webProc.executeStatus(userId, {
      protocol: STATE_DELTA_V2_PROTOCOL,
      saveId,
      requestKey,
    });
    const elapsedMs = Math.round(performance.now() - started);
    const afterSnapshot = await snapshotTables();

    const stats = await hostProc.getStats();
    const inputFilesRows = await orm
      .select()
      .from(schema.stateDeltaV2File)
      .where(eq(schema.stateDeltaV2File.sessionId, result.sessionId));
    const inputRows = inputFilesRows.filter((r) => r.direction === "input");
    const selectedBytes = inputRows.reduce((sum, r) => sum + r.byteLength, 0);

    return {
      fixtureDir: input.fixtureDir,
      artifactId,
      webPid: webProc.pid,
      hostPid: hostProc.pid,
      leakedHostEnvKeys: hostProc.leakedEnvKeys,
      elapsedMs,
      selectedFileCount: inputRows.length,
      selectedBytes,
      maxRequestJsonBytes: stats.maxRequestJsonBytes,
      maxResponseJsonBytes: stats.maxResponseJsonBytes,
      stdoutBytes: Buffer.byteLength(result.stdout, "utf8"),
      stdoutSha256: sha256Hex(Buffer.from(result.stdout, "utf8")),
      stdoutMatchedDirectHost: result.stdout === directStdout,
      businessTablesZeroWrite: beforeSnapshot === afterSnapshot,
      hostSpawnCount: stats.hostSpawnCount,
      sessionId: result.sessionId,
    };
  } finally {
    await webProc?.close();
    await hostProc.close();
    await sqlClient.unsafe("delete from public.state_delta_v2_session where save_id = $1::uuid", [saveId]);
    await sqlClient.unsafe("delete from public.state_delta_v2_tombstone where save_id = $1::uuid", [saveId]);
    await sqlClient.unsafe(
      "update public.state_delta_v2_quota set reserved_bytes = coalesce((select sum(reserved_bytes) from public.state_delta_v2_session), 0), row_count = (select count(*) from public.state_delta_v2_session) + (select count(*) from public.state_delta_v2_tombstone) where id = 1",
    );
    await sqlClient.unsafe("delete from public.save where id = $1::uuid", [saveId]);
    await sqlClient.unsafe("delete from public.app_user where id = $1::uuid", [userId]);
    await sqlClient.end({ timeout: 5 });
  }
}
