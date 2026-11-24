import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";

import { eq } from "drizzle-orm";
import { drizzle } from "drizzle-orm/postgres-js";
import postgres from "postgres";

import * as schema from "@/db/schema";
import { createSystemInitBinding } from "@/lib/versioning/binding";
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
} from "./directory";
import {
  STATE_DELTA_V2_LIMITS,
  STATE_DELTA_V2_PROTOCOL,
  STATE_DELTA_V2_STATUS_CAPABILITY,
  StateDeltaV2Error,
  assertHttpJsonBodyWithinLimit,
  assertStateDeltaV2Protocol,
  serializeStateDeltaV2Json,
  sha256Hex,
  type StateDeltaV2ErrorCode,
} from "./protocol";
import type { StateDeltaV2FileManifestEntry } from "./staging";
import {
  createReadOnlyStatusService,
  type ReadOnlyStatusHostTransport,
  type ReadOnlyStatusTransportChunk,
  type ReadOnlyStatusTransportInput,
  type ReadOnlyStatusTransportOutput,
} from "./status-service";

const ALLOWED_JOB_CREATE_KEYS = new Set([
  "protocol",
  "sessionId",
  "generation",
  "artifactId",
  "inputChunkCount",
  "inputManifestSha256",
  "inputManifest",
]);

const ALLOWED_CHUNK_PUT_KEYS = new Set(["protocol", "index", "byteLength", "sha256", "bodyBase64"]);
const ALLOWED_EXECUTE_KEYS = new Set(["protocol", "timeoutMs"]);

export interface LocalTestHostFaults {
  /** 冻结子进程启动前钩子（如同步栅栏）。 */
  onBeforeHostSpawn?: () => Promise<void> | void;
  /** 冻结子进程运行期间钩子（用于证明另一条 PG 连接此时可取 save FOR UPDATE NOWAIT）。 */
  onDuringHostRun?: () => Promise<void> | void;
  /** 在 execute 返回响应前直接切断回环 TCP 套接字，模拟提交前断线。 */
  abortBeforeExecuteResponse?: boolean;
  /** 模拟宿主篡改某个选中文件字节。 */
  mutateOutputFile?: { path: string; content: Buffer };
  /** 模拟宿主在工作区新增额外文件。 */
  addExtraOutputFile?: { path: string; content: Buffer };
  /** 模拟宿主删除某个选中文件。 */
  dropOutputFile?: string;
  /** 模拟某片输出分片字节被破坏（SHA 不匹配）。 */
  corruptOutputChunkIndex?: number;
  /** 模拟某片输出分片缺失。 */
  omitOutputChunkIndex?: number;
  /** 模拟非零退出码。 */
  overrideExitCode?: number;
  /** 模拟非空 stderr。 */
  overrideStderr?: Buffer;
  /** 模拟非合法 UTF-8 stdout 字节。 */
  overrideStdoutBytes?: Buffer;
  /** 模拟控制面响应超过 3,000,000 B JSON 限额。 */
  oversizeControlResponse?: boolean;
  /** 人为拖延执行时长（毫秒），用于测试单调截止超时。 */
  delayMs?: number;
  /** 模拟持续分段慢速输出合法 JSON 正文（验证 R4 绝对单调截止不被空闲计时器重置）。 */
  trickleExecuteResponse?: { chunks: number; intervalMs: number };
}

export interface LocalTestHostOptions {
  pythonBin?: string;
  manifest?: EngineManifest;
  rootDir?: string;
  hostCapabilities?: readonly string[];
  faults?: LocalTestHostFaults;
}

export interface LocalTestHostStats {
  hostSpawnCount: number;
  requestsCount: number;
  maxRequestJsonBytes: number;
  maxResponseJsonBytes: number;
}

export interface LocalReadOnlyStatusTestHost {
  readonly baseUrl: string;
  readonly hostCapabilities: readonly string[];
  readonly transport: ReadOnlyStatusHostTransport;
  /** 供测试按需切换故障注入配置。 */
  setFaults(faults: LocalTestHostFaults): void;
  getStats(): LocalTestHostStats;
  close(): Promise<void>;
}

interface HostJobState {
  id: string;
  sessionId: string;
  generation: number;
  artifactId: string;
  artifactDir: string;
  inputChunkCount: number;
  inputManifestSha256: string;
  inputManifest: StateDeltaV2FileManifestEntry[];
  inputChunks: Map<number, { index: number; rawLength: number; sha256: string; data: Buffer }>;
  outputChunks: Map<number, { index: number; rawLength: number; sha256: string; data: Buffer }>;
}

/** 校验回环 HTTP 地址：只允许 http://127.0.0.1:<port>，拒绝外部地址、凭据与任意路径。 */
export function assertLoopbackHttpUrl(rawUrl: string): URL {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new StateDeltaV2Error("INVALID_REQUEST", "本机测试宿主 URL 格式无效");
  }
  if (
    parsed.protocol !== "http:" ||
    parsed.hostname !== "127.0.0.1" ||
    !parsed.port ||
    parsed.username !== "" ||
    parsed.password !== "" ||
    (parsed.pathname !== "/" && parsed.pathname !== "")
  ) {
    throw new StateDeltaV2Error(
      "INVALID_REQUEST",
      `本机测试适配器只允许回环 http://127.0.0.1:<port>，拒绝目标：${rawUrl}`,
    );
  }
  return parsed;
}

const ALLOWED_LOOPBACK_DB_HOSTS = new Set(["127.0.0.1", "localhost", "::1", "[::1]"]);
const ALLOWED_LOOPBACK_DB_QUERY_PARAMS = new Set([
  "sslmode",
  "ssl",
  "connect_timeout",
  "idle_timeout",
  "max_lifetime",
  "prepare",
  "max",
  "keep_alive",
]);

function extractRawAuthorityHostPort(databaseUrl: string): string {
  const schemeIdx = databaseUrl.indexOf("://");
  const afterScheme = schemeIdx >= 0 ? databaseUrl.slice(schemeIdx + 3) : databaseUrl;
  const authority = afterScheme.split(/[?/#]/)[0] ?? "";
  const atIdx = authority.lastIndexOf("@");
  return atIdx >= 0 ? authority.slice(atIdx + 1) : authority;
}

const FORBIDDEN_LOOPBACK_DB_OVERRIDE_ENV_KEYS = [
  "PGHOST",
  "PGHOSTADDR",
  "PGPORT",
  "PGDATABASE",
  "PGOPTIONS",
  "PGTARGETSESSIONATTRS",
  "PGSERVICE",
  "PGSERVICEFILE",
  "PGPASSFILE",
] as const;

/** 校验真实 postgres 驱动解析后的连接目标与 URL 路径所示回环测试库严格一致，绝不允许启动参数或 PG* 环境变量暗改目标库、主机或端口。 */
function assertPostgresDriverTestTarget(
  databaseUrl: string,
  expectedHostname: string,
  expectedPort: string,
  expectedDatabase: string,
  env: NodeJS.ProcessEnv,
): void {
  for (const key of FORBIDDEN_LOOPBACK_DB_OVERRIDE_ENV_KEYS) {
    if ((env[key] ?? "").trim().length > 0) {
      throw new StateDeltaV2Error(
        "INVALID_REQUEST",
        `只读 status 本机验证拒绝可覆盖连接目标的环境变量：${key}`,
      );
    }
  }
  const driverSql = postgres(databaseUrl, {
    max: 0,
    prepare: false,
    idle_timeout: 20,
    max_lifetime: 60 * 5,
    connect_timeout: 10,
  });
  const driverOptions = (
    driverSql as unknown as {
      options?: {
        host?: unknown;
        port?: unknown;
        path?: unknown;
        socket?: unknown;
        database?: unknown;
        target_session_attrs?: unknown;
        connection?: Record<string, unknown>;
      };
    }
  ).options;
  if (!driverOptions || driverOptions.path !== false || driverOptions.socket != null) {
    throw new StateDeltaV2Error("INVALID_REQUEST", "只读 status 本机验证禁止 Unix 套接字或异常驱动连接选项");
  }

  const normalizedExpectedHost =
    expectedHostname.startsWith("[") && expectedHostname.endsWith("]")
      ? expectedHostname.slice(1, -1)
      : expectedHostname;
  if (
    !Array.isArray(driverOptions.host) ||
    driverOptions.host.length !== 1 ||
    driverOptions.host[0] !== normalizedExpectedHost
  ) {
    throw new StateDeltaV2Error("INVALID_REQUEST", "只读 status 实际驱动主机与校验回环主机不一致");
  }

  const expectedPortNumber = expectedPort.length > 0 ? Number(expectedPort) : 5432;
  if (
    !Array.isArray(driverOptions.port) ||
    driverOptions.port.length !== 1 ||
    typeof driverOptions.port[0] !== "number" ||
    !Number.isInteger(driverOptions.port[0]) ||
    driverOptions.port[0] < 1 ||
    driverOptions.port[0] > 65535 ||
    driverOptions.port[0] !== expectedPortNumber
  ) {
    throw new StateDeltaV2Error("INVALID_REQUEST", "只读 status 实际驱动端口与 URL 端口不一致");
  }
  if (driverOptions.target_session_attrs != null) {
    throw new StateDeltaV2Error("INVALID_REQUEST", "只读 status 拒绝 target_session_attrs 覆盖");
  }

  const connectionParams = driverOptions.connection ?? {};
  for (const key of Object.keys(connectionParams)) {
    if (key !== "application_name") {
      throw new StateDeltaV2Error("INVALID_REQUEST", `只读 status 拒绝可覆盖连接启动参数：${key}`);
    }
  }

  const effectiveDatabase =
    typeof connectionParams.database === "string" && connectionParams.database.length > 0
      ? connectionParams.database
      : driverOptions.database;
  if (
    typeof driverOptions.database !== "string" ||
    driverOptions.database !== expectedDatabase ||
    typeof effectiveDatabase !== "string" ||
    effectiveDatabase !== expectedDatabase ||
    !/(^|_)test($|_)/i.test(effectiveDatabase)
  ) {
    throw new StateDeltaV2Error(
      "INVALID_REQUEST",
      "只读 status 实际驱动目标数据库与路径所示本机测试库不一致",
    );
  }
}

/** 校验回环隔离测试数据库连接串，确保 URL 路径与驱动实际连接目标一致，防止测试入口误连非本机或另一库。 */
export function assertLoopbackTestDatabaseUrl(
  databaseUrl: string,
  env: NodeJS.ProcessEnv = process.env,
): string {
  if (databaseUrl !== databaseUrl.trim() || /[\x00-\x1f\x7f]/.test(databaseUrl)) {
    throw new StateDeltaV2Error("INVALID_REQUEST", "只读 status 测试数据库连接串包含非法空白或控制字符");
  }
  let parsed: URL;
  try {
    parsed = new URL(databaseUrl);
  } catch {
    throw new StateDeltaV2Error("INVALID_REQUEST", "只读 status 测试数据库连接串格式无效");
  }
  if (parsed.protocol !== "postgres:" && parsed.protocol !== "postgresql:") {
    throw new StateDeltaV2Error("INVALID_REQUEST", "只读 status 本机验证只支持 postgres:// / postgresql:// 测试连接串");
  }
  if (parsed.hash !== "") {
    throw new StateDeltaV2Error("INVALID_REQUEST", "只读 status 本机验证拒绝带 fragment 的测试连接串");
  }
  const rawHostPort = extractRawAuthorityHostPort(databaseUrl);
  if (rawHostPort.length === 0 || /[,/\\\s]|%2c/i.test(rawHostPort)) {
    throw new StateDeltaV2Error("INVALID_REQUEST", "只读 status 本机验证拒绝多主机或异常主机格式");
  }

  const database = parsed.pathname.startsWith("/") ? parsed.pathname.slice(1) : "";
  if (
    !ALLOWED_LOOPBACK_DB_HOSTS.has(parsed.hostname) ||
    database.length === 0 ||
    /[\/%\s\\]/.test(database) ||
    !/(^|_)test($|_)/i.test(database)
  ) {
    throw new StateDeltaV2Error(
      "INVALID_REQUEST",
      "只读 status 本机验证只允许连接本机隔离测试库（库名须含 test）",
    );
  }

  const seenQueryKeys = new Set<string>();
  for (const [rawKey] of parsed.searchParams.entries()) {
    const normalizedKey = rawKey.toLowerCase();
    if (seenQueryKeys.has(normalizedKey) || !ALLOWED_LOOPBACK_DB_QUERY_PARAMS.has(rawKey)) {
      throw new StateDeltaV2Error(
        "INVALID_REQUEST",
        `只读 status 本机验证拒绝可能覆盖连接目标的额外查询参数：${rawKey}`,
      );
    }
    seenQueryKeys.add(normalizedKey);
  }

  assertPostgresDriverTestTarget(databaseUrl, parsed.hostname, parsed.port, database, env);
  return databaseUrl;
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
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let total = 0;
    let settled = false;
    req.on("data", (chunk: Buffer) => {
      if (settled) return;
      total += chunk.byteLength;
      if (total >= STATE_DELTA_V2_LIMITS.httpJsonBodyBytesExclusive) {
        settled = true;
        reject(new StateDeltaV2Error("LIMIT_EXCEEDED", "HTTP 请求 JSON 正文达到或超过 3,000,000 B 上限"));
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
        reject(new StateDeltaV2Error("INVALID_REQUEST", "HTTP 请求正文不是合法 UTF-8 JSON"));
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
): void {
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

/** 在隔离目录运行固定冻结命令 `sim.py --world <workDir>/world.json status`。 */
export async function runFrozenStatusProcess(input: {
  pythonBin: string;
  artifactDir: string;
  workDir: string;
  timeoutMs: number;
  onDuringHostRun?: () => Promise<void> | void;
}): Promise<{ exitCode: number; stdoutBytes: Buffer; stderrBytes: Buffer }> {
  const simScript = path.join(input.artifactDir, "sim.py");
  const worldPath = path.join(input.workDir, "world.json");
  if (!fs.existsSync(simScript)) {
    throw new StateDeltaV2Error("INVALID_BINDING", `冻结制品目录缺少 sim.py：${input.artifactDir}`);
  }
  if (!fs.existsSync(worldPath)) {
    throw new StateDeltaV2Error("INVALID_REQUEST", "封存工作区缺少 world.json");
  }

  return new Promise((resolve, reject) => {
    const child = spawn(input.pythonBin, [simScript, "--world", worldPath, "status"], {
      cwd: input.workDir,
      env: engineChildEnv(),
      stdio: ["ignore", "pipe", "pipe"],
    });

    const stdoutParts: Buffer[] = [];
    const stderrParts: Buffer[] = [];
    let timedOut = false;
    let settled = false;

    const timer = setTimeout(() => {
      timedOut = true;
      child.kill("SIGKILL");
    }, Math.max(1, input.timeoutMs));

    let duringHookPromise: Promise<void> = Promise.resolve();
    if (input.onDuringHostRun) {
      duringHookPromise = Promise.resolve()
        .then(() => input.onDuringHostRun!())
        .catch((err) => {
          child.kill("SIGKILL");
          if (!settled) {
            settled = true;
            clearTimeout(timer);
            reject(err);
          }
        });
    }

    child.stdout.on("data", (chunk: Buffer) => stdoutParts.push(chunk));
    child.stderr.on("data", (chunk: Buffer) => stderrParts.push(chunk));
    child.on("error", (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(new StateDeltaV2Error("ENGINE_FAILED", `启动冻结宿主进程失败：${err.message}`));
    });
    child.on("close", (code) => {
      void duringHookPromise.then(() => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (timedOut) {
          reject(new StateDeltaV2Error("ATTEMPT_DEADLINE", "冻结宿主 status 执行超过单调截止时间"));
          return;
        }
        resolve({
          exitCode: code ?? 1,
          stdoutBytes: Buffer.concat(stdoutParts),
          stderrBytes: Buffer.concat(stderrParts),
        });
      });
    });
  });
}

function defaultPythonBin(): string {
  return process.env.XCHAO_PYTHON_BIN || process.env.PYTHON_BIN || "python3";
}

/** 创建指向回环测试宿主的只读 status HTTP 客户端传输适配器（拒绝非回环目标）。 */
export function createLoopbackReadOnlyStatusTransport(input: {
  baseUrl: string;
  hostCapabilities?: readonly string[];
}): ReadOnlyStatusHostTransport {
  const parsedUrl = assertLoopbackHttpUrl(input.baseUrl);
  const origin = `${parsedUrl.protocol}//${parsedUrl.host}`;
  const hostCapabilities = input.hostCapabilities ?? [STATE_DELTA_V2_STATUS_CAPABILITY];

  async function requestJson(
    method: string,
    pathname: string,
    body: unknown | undefined,
    deadlineMonotonicMs: number,
    monotonicNow: () => number,
    recordedSizes: number[],
  ): Promise<Record<string, unknown>> {
    const remainingMs = Math.floor(deadlineMonotonicMs - monotonicNow());
    if (remainingMs <= 0) {
      throw new StateDeltaV2Error("ATTEMPT_DEADLINE", "回环 HTTP 传输前单调截止已到");
    }

    let encodedBody: Buffer | undefined;
    if (body !== undefined) {
      encodedBody = serializeStateDeltaV2Json(body);
      recordedSizes.push(encodedBody.byteLength);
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

      const req = http.request(
        `${origin}${pathname}`,
        {
          method,
          headers: encodedBody
            ? {
                "content-type": "application/json; charset=utf-8",
                "content-length": String(encodedBody.byteLength),
              }
            : undefined,
        },
        (res) => {
          activeRes = res;
          const chunks: Buffer[] = [];
          let received = 0;
          res.on("data", (chunk: Buffer) => {
            if (settled) return;
            if (monotonicNow() >= deadlineMonotonicMs) {
              finish(() =>
                reject(
                  new StateDeltaV2Error("ATTEMPT_DEADLINE", "回环 HTTP 持续收包达到绝对单调截止时间"),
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
                    "回环 HTTP 响应 JSON 正文达到或超过 3,000,000 B 上限",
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
              reject(new StateDeltaV2Error("ENGINE_FAILED", "回环 HTTP 宿主连接在响应完成前中断")),
            );
          });
          res.on("end", () => {
            if (monotonicNow() >= deadlineMonotonicMs) {
              finish(() =>
                reject(
                  new StateDeltaV2Error("ATTEMPT_DEADLINE", "回环 HTTP 响应完成时已超过绝对单调截止"),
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

      // R4：使用绝对单调截止计时器而非 Node 空闲 socket timeout，持续收包不会重置截止时间。
      // 先结算 ATTEMPT_DEADLINE 再销毁套接字，避免 destroy 同步触发 aborted 覆盖超时错误码。
      const deadlineTimer = setTimeout(() => {
        finish(() =>
          reject(new StateDeltaV2Error("ATTEMPT_DEADLINE", "回环 HTTP 请求超过绝对单调截止时间")),
        );
        req.destroy();
        activeRes?.destroy();
      }, Math.max(1, remainingMs));

      req.on("error", (err) => {
        finish(() =>
          reject(new StateDeltaV2Error("ENGINE_FAILED", `回环 HTTP 宿主通信失败：${err.message}`)),
        );
      });
      if (encodedBody) req.write(encodedBody);
      req.end();
    });

    assertHttpJsonBodyWithinLimit(response.rawBody);
    recordedSizes.push(response.rawBody.byteLength);

    let parsed: Record<string, unknown>;
    try {
      const text = new TextDecoder("utf-8", { fatal: true }).decode(response.rawBody);
      const val = JSON.parse(text);
      if (!val || typeof val !== "object" || Array.isArray(val)) {
        throw new Error("not object");
      }
      parsed = val as Record<string, unknown>;
    } catch {
      throw new StateDeltaV2Error("ENGINE_FAILED", "回环 HTTP 宿主返回了非法 JSON 响应");
    }

    if (response.statusCode < 200 || response.statusCode >= 300) {
      const errObj = parsed.error as { code?: StateDeltaV2ErrorCode; message?: string } | undefined;
      if (errObj?.code && typeof errObj.code === "string") {
        throw new StateDeltaV2Error(errObj.code, errObj.message ?? errObj.code);
      }
      throw new StateDeltaV2Error(
        response.statusCode === 413 ? "LIMIT_EXCEEDED" : "ENGINE_FAILED",
        `回环 HTTP 宿主返回异常状态码 ${response.statusCode}`,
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
      try {
        const created = await requestJson(
          "POST",
          "/v2/test-host/jobs",
          {
            protocol: STATE_DELTA_V2_PROTOCOL,
            sessionId: reqInput.sessionId,
            generation: reqInput.generation,
            artifactId: reqInput.artifactId,
            inputChunkCount: reqInput.inputChunks.length,
            inputManifestSha256: reqInput.inputManifestSha256,
            inputManifest: reqInput.inputManifest,
          },
          reqInput.deadlineMonotonicMs,
          reqInput.monotonicNow,
          httpJsonBodyBytes,
        );
        if (typeof created.jobId !== "string" || created.jobId.length === 0) {
          throw new StateDeltaV2Error("ENGINE_FAILED", "回环宿主未返回有效 jobId");
        }
        jobId = created.jobId;

        for (const chunk of reqInput.inputChunks) {
          await requestJson(
            "PUT",
            `/v2/test-host/jobs/${encodeURIComponent(jobId)}/input/${chunk.index}`,
            {
              protocol: STATE_DELTA_V2_PROTOCOL,
              index: chunk.index,
              byteLength: chunk.byteLength,
              sha256: chunk.sha256,
              bodyBase64: chunk.body.toString("base64"),
            },
            reqInput.deadlineMonotonicMs,
            reqInput.monotonicNow,
            httpJsonBodyBytes,
          );
        }

        const remainingForExec = Math.max(
          1,
          Math.floor(reqInput.deadlineMonotonicMs - reqInput.monotonicNow()),
        );
        const execResp = await requestJson(
          "POST",
          `/v2/test-host/jobs/${encodeURIComponent(jobId)}/execute`,
          {
            protocol: STATE_DELTA_V2_PROTOCOL,
            timeoutMs: remainingForExec,
          },
          reqInput.deadlineMonotonicMs,
          reqInput.monotonicNow,
          httpJsonBodyBytes,
        );

        const exitCode = Number(execResp.exitCode);
        const stdoutBytes = Buffer.from(String(execResp.stdoutBase64 ?? ""), "base64");
        const stderrBytes = Buffer.from(String(execResp.stderrBase64 ?? ""), "base64");
        const outputChunkCount = Number(execResp.outputChunkCount ?? 0);
        const outputManifest = (execResp.outputManifest ?? []) as StateDeltaV2FileManifestEntry[];

        const outputChunks: ReadOnlyStatusTransportChunk[] = [];
        for (let i = 0; i < outputChunkCount; i += 1) {
          const chunkResp = await requestJson(
            "GET",
            `/v2/test-host/jobs/${encodeURIComponent(jobId)}/output/${i}`,
            undefined,
            reqInput.deadlineMonotonicMs,
            reqInput.monotonicNow,
            httpJsonBodyBytes,
          );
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
        // R4：清理必须严格服从同一绝对单调预算，预算耗尽时立即返回不续长用户等待。
        if (jobId && reqInput.deadlineMonotonicMs - reqInput.monotonicNow() > 0) {
          try {
            await requestJson(
              "DELETE",
              `/v2/test-host/jobs/${encodeURIComponent(jobId)}`,
              undefined,
              reqInput.deadlineMonotonicMs,
              reqInput.monotonicNow,
              [],
            );
          } catch {
            // 释放临时测试作业内存尽力而为，不覆盖主错误。
          }
        }
      }
    },
  };
}

/** 启动仅监听 127.0.0.1 随机端口的本机测试只读 status 宿主服务。 */
export async function startLocalReadOnlyStatusTestHost(
  options: LocalTestHostOptions = {},
): Promise<LocalReadOnlyStatusTestHost> {
  const pythonBin = options.pythonBin ?? defaultPythonBin();
  const manifest = options.manifest ?? getEngineManifest();
  const rootDir = options.rootDir ?? process.cwd();
  const hostCapabilities = options.hostCapabilities ?? [STATE_DELTA_V2_STATUS_CAPABILITY];
  let faults: LocalTestHostFaults = { ...(options.faults ?? {}) };

  const jobs = new Map<string, HostJobState>();
  const stats: LocalTestHostStats = {
    hostSpawnCount: 0,
    requestsCount: 0,
    maxRequestJsonBytes: 0,
    maxResponseJsonBytes: 0,
  };

  const trackReq = (bytes: number) => {
    stats.requestsCount += 1;
    if (bytes > stats.maxRequestJsonBytes) stats.maxRequestJsonBytes = bytes;
  };
  const trackResp = (bytes: number) => {
    if (bytes > stats.maxResponseJsonBytes) stats.maxResponseJsonBytes = bytes;
  };

  const server = http.createServer(async (req, res) => {
    try {
      const method = req.method ?? "GET";
      const urlPath = (req.url ?? "/").split("?")[0] ?? "/";

      if (method === "POST" && urlPath === "/v2/test-host/jobs") {
        const { parsed, rawBytes } = await readBoundedJsonBody(req);
        trackReq(rawBytes);
        const rec = assertAllowedKeys(parsed, ALLOWED_JOB_CREATE_KEYS, "创建测试作业请求");
        assertStateDeltaV2Protocol(rec.protocol);
        const artifactId = String(rec.artifactId ?? "");
        const inputChunkCount = Number(rec.inputChunkCount);
        if (
          !Number.isInteger(inputChunkCount) ||
          inputChunkCount < 1 ||
          inputChunkCount > STATE_DELTA_V2_LIMITS.chunksPerDirectionInclusive
        ) {
          throw new StateDeltaV2Error("LIMIT_EXCEEDED", "输入分片数量无效或超限");
        }
        const resolved = resolveArtifactExecution(artifactId, rootDir, manifest);
        const treeCheck = verifyArtifactTreeDigest(
          resolved.artifactDir,
          resolved.artifact.pythonTreeDigest,
          Object.keys(resolved.artifact.pythonFiles),
        );
        if (!treeCheck.ok) {
          throw new StateDeltaV2Error("INVALID_BINDING", treeCheck.reason ?? "制品树摘要校验失败");
        }
        const jobId = randomUUID();
        jobs.set(jobId, {
          id: jobId,
          sessionId: String(rec.sessionId ?? ""),
          generation: Number(rec.generation ?? 1),
          artifactId,
          artifactDir: resolved.artifactDir,
          inputChunkCount,
          inputManifestSha256: String(rec.inputManifestSha256 ?? ""),
          inputManifest: (rec.inputManifest ?? []) as StateDeltaV2FileManifestEntry[],
          inputChunks: new Map(),
          outputChunks: new Map(),
        });
        writeJsonResponse(res, 200, { protocol: STATE_DELTA_V2_PROTOCOL, jobId }, trackResp);
        return;
      }

      const inputMatch = /^\/v2\/test-host\/jobs\/([^/]+)\/input\/(\d+)$/.exec(urlPath);
      if (method === "PUT" && inputMatch) {
        const { parsed, rawBytes } = await readBoundedJsonBody(req);
        trackReq(rawBytes);
        const job = jobs.get(decodeURIComponent(inputMatch[1]!));
        if (!job) throw new StateDeltaV2Error("SESSION_UNKNOWN", "测试作业不存在");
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
        job.inputChunks.set(index, { index, rawLength: expectedLen, sha256: expectedSha, data });
        writeJsonResponse(res, 200, { protocol: STATE_DELTA_V2_PROTOCOL, accepted: true }, trackResp);
        return;
      }

      const execMatch = /^\/v2\/test-host\/jobs\/([^/]+)\/execute$/.exec(urlPath);
      if (method === "POST" && execMatch) {
        const { parsed, rawBytes } = await readBoundedJsonBody(req);
        trackReq(rawBytes);
        const job = jobs.get(decodeURIComponent(execMatch[1]!));
        if (!job) throw new StateDeltaV2Error("SESSION_UNKNOWN", "测试作业不存在");
        const rec = assertAllowedKeys(parsed, ALLOWED_EXECUTE_KEYS, "执行只读 status 请求");
        assertStateDeltaV2Protocol(rec.protocol);
        const timeoutMs = Math.min(
          STATE_DELTA_V2_LIMITS.candidateEndToEndMs,
          Math.max(1, Number(rec.timeoutMs ?? STATE_DELTA_V2_LIMITS.candidateEndToEndMs)),
        );
        const execDeadlineMs = performance.now() + timeoutMs;

        const orderedInput = Array.from({ length: job.inputChunkCount }, (_, i) => {
          const item = job.inputChunks.get(i);
          if (!item) throw new StateDeltaV2Error("MISSING_CHUNK", `测试作业缺少输入分片 ${i}`);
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
          throw new StateDeltaV2Error("SHA_MISMATCH", "测试宿主解包输入与声明清单不符");
        }

        if (faults.onBeforeHostSpawn) {
          await faults.onBeforeHostSpawn();
        }
        if (faults.delayMs && faults.delayMs > 0) {
          const waitBudget = Math.max(0, Math.floor(execDeadlineMs - performance.now()));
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
          if (res.destroyed || performance.now() >= execDeadlineMs) {
            throw new StateDeltaV2Error("ATTEMPT_DEADLINE", "宿主执行前已达到单调截止时间");
          }
        }

        const remainingForChild = Math.floor(execDeadlineMs - performance.now());
        if (remainingForChild <= 0) {
          throw new StateDeltaV2Error("ATTEMPT_DEADLINE", "宿主启动子进程前单调截止已到");
        }

        const workDir = fs.mkdtempSync(path.join(os.tmpdir(), "xchao-v2-status-"));
        let procOut: { exitCode: number; stdoutBytes: Buffer; stderrBytes: Buffer };
        let outputFiles: DirMap;
        try {
          writeFilesToWorkDir(workDir, inputFiles);
          stats.hostSpawnCount += 1;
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

        if (faults.abortBeforeExecuteResponse) {
          req.socket.destroy();
          return;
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
        if (faults.trickleExecuteResponse) {
          const body = serializeStateDeltaV2Json(payload);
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
          return;
        }
        writeJsonResponse(res, 200, payload, trackResp);
        return;
      }

      const outputMatch = /^\/v2\/test-host\/jobs\/([^/]+)\/output\/(\d+)$/.exec(urlPath);
      if (method === "GET" && outputMatch) {
        trackReq(0);
        const job = jobs.get(decodeURIComponent(outputMatch[1]!));
        if (!job) throw new StateDeltaV2Error("SESSION_UNKNOWN", "测试作业不存在");
        const index = Number(outputMatch[2]);
        if (faults.omitOutputChunkIndex === index) {
          writeJsonResponse(res, 200, { protocol: STATE_DELTA_V2_PROTOCOL, omitted: true }, trackResp);
          return;
        }
        const chunk = job.outputChunks.get(index);
        if (!chunk) throw new StateDeltaV2Error("MISSING_CHUNK", `输出分片不存在：${index}`);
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
          trackResp,
        );
        return;
      }

      const deleteMatch = /^\/v2\/test-host\/jobs\/([^/]+)$/.exec(urlPath);
      if (method === "DELETE" && deleteMatch) {
        trackReq(0);
        jobs.delete(decodeURIComponent(deleteMatch[1]!));
        writeJsonResponse(res, 200, { protocol: STATE_DELTA_V2_PROTOCOL, deleted: true }, trackResp);
        return;
      }

      throw new StateDeltaV2Error("INVALID_REQUEST", `未知本机测试宿主路由：${method} ${urlPath}`);
    } catch (error) {
      if (!res.headersSent) {
        writeErrorResponse(res, error, trackResp);
      }
    }
  });

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      server.off("error", reject);
      resolve();
    });
  });

  const addr = server.address();
  if (!addr || typeof addr === "string") {
    throw new Error("无法获取本机测试宿主回环监听端口");
  }
  const baseUrl = `http://127.0.0.1:${addr.port}`;
  const transport = createLoopbackReadOnlyStatusTransport({ baseUrl, hostCapabilities });

  return {
    baseUrl,
    hostCapabilities,
    transport,
    setFaults(nextFaults: LocalTestHostFaults) {
      faults = { ...nextFaults };
    },
    getStats() {
      return { ...stats };
    },
    close() {
      return new Promise<void>((resolve, reject) => {
        jobs.clear();
        server.close((err) => (err ? reject(err) : resolve()));
      });
    },
  };
}

export interface LongFixtureVerificationResult {
  fixtureDir: string;
  artifactId: string;
  elapsedMs: number;
  selectedFileCount: number;
  selectedBytes: number;
  maxRequestJsonBytes: number;
  maxResponseJsonBytes: number;
  stdoutBytes: number;
  stdoutSha256: string;
  stdoutMatchedDirectHost: boolean;
  businessTablesZeroWrite: boolean;
  sessionId: string;
}

/**
 * 可配置的授权长档（如 1800 旬）复跑验证入口。
 *
 * 仅接受授权夹具目录与本机隔离测试 PG 连接串，绝不访问生产库或硬编码私有路径。
 * 供主理在持有授权副本（如 #172 交接包解压后的 s1/s2/s3）时直接复跑并核对逐字节证据。
 */
export async function verifyAuthorizedLongFixtureStatus(input: {
  databaseUrl: string;
  fixtureDir: string;
  artifactId?: string;
  pythonBin?: string;
  rootDir?: string;
}): Promise<LongFixtureVerificationResult> {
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

  // 1. 直接在独立临时目录运行冻结宿主，采集基准 stdout。
  const directWorkDir = fs.mkdtempSync(path.join(os.tmpdir(), "xchao-v2-direct-"));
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

  // 2. 在隔离 PG15 写入测试存档、合法版本绑定及业务表基线，经本机回环 HTTP 执行只读 status。
  const sqlClient = postgres(input.databaseUrl, { max: 8, prepare: false });
  const orm = drizzle(sqlClient, { schema });
  const host = await startLocalReadOnlyStatusTestHost({
    pythonBin,
    manifest,
    rootDir,
    hostCapabilities: [STATE_DELTA_V2_STATUS_CAPABILITY],
  });

  const userId = randomUUID();
  const saveId = randomUUID();
  const requestKey = randomUUID();

  try {
    await sqlClient.unsafe(
      "insert into public.app_user (id,email,role,allowed) values ($1,$2,'player',true)",
      [userId, `v2-long-fixture-${userId}@example.test`],
    );
    await sqlClient.unsafe(
      "insert into public.save (id,user_id,name,rules_version,version) values ($1,$2,'授权长档复验',$3,0)",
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

    const snapshotTables = async () => {
      const saveRow = await sqlClient`select version, updated_at from public.save where id = ${saveId}::uuid`;
      const saveFiles = await sqlClient`select path, size, sha256 from public.save_file where save_id = ${saveId}::uuid order by path`;
      const ws = await sqlClient`select turn, date_label, md5(world_text) as world_md5, updated_at from public.world_state where save_id = ${saveId}::uuid`;
      const ev = await sqlClient`select count(*)::int as c from public.event_log where save_id = ${saveId}::uuid`;
      const tr = await sqlClient`select count(*)::int as c from public.tick_run where save_id = ${saveId}::uuid`;
      return JSON.stringify({ saveRow, saveFiles, ws, ev, tr });
    };

    const beforeSnapshot = await snapshotTables();
    const service = createReadOnlyStatusService({
      db: orm,
      transport: host.transport,
      artifactCapabilities: { [artifactId]: [STATE_DELTA_V2_STATUS_CAPABILITY] },
      manifest,
      rootDir,
      provenanceVerifier: (record, ctx) =>
        record.saveId === saveId &&
        record.userId === userId &&
        ctx.saveId === saveId &&
        ctx.userId === userId &&
        record.signature === binding.signature,
    });

    const started = performance.now();
    const result = await service.executeReadOnlyStatus(
      { userId },
      { protocol: STATE_DELTA_V2_PROTOCOL, saveId, requestKey },
    );
    const elapsedMs = Math.round(performance.now() - started);
    const afterSnapshot = await snapshotTables();

    const stats = host.getStats();
    const inputFilesRows = await orm
      .select()
      .from(schema.stateDeltaV2File)
      .where(eq(schema.stateDeltaV2File.sessionId, result.sessionId));
    const inputRows = inputFilesRows.filter((r) => r.direction === "input");
    const selectedBytes = inputRows.reduce((sum, r) => sum + r.byteLength, 0);

    return {
      fixtureDir: input.fixtureDir,
      artifactId,
      elapsedMs,
      selectedFileCount: inputRows.length,
      selectedBytes,
      maxRequestJsonBytes: stats.maxRequestJsonBytes,
      maxResponseJsonBytes: stats.maxResponseJsonBytes,
      stdoutBytes: Buffer.byteLength(result.stdout, "utf8"),
      stdoutSha256: sha256Hex(Buffer.from(result.stdout, "utf8")),
      stdoutMatchedDirectHost: result.stdout === directStdout,
      businessTablesZeroWrite: beforeSnapshot === afterSnapshot,
      sessionId: result.sessionId,
    };
  } finally {
    await host.close();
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
