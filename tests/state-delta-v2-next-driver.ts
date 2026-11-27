import { spawn, type ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";

import { eq } from "drizzle-orm";
import { drizzle } from "drizzle-orm/postgres-js";
import postgres from "postgres";

import { DEFAULT_USER_EMAIL, DEFAULT_USER_ID } from "@/auth/user";
import * as schema from "@/db/schema";
import type { DirMap } from "@/engine-client/dir";
import {
  startReadOnlyStatusHostProcess,
  type ReadOnlyHostSubprocessHandle,
} from "@/engine-client/v2/cross-process";
import {
  generateEphemeralLoopbackTlsMaterial,
  generateOpaqueCredential,
} from "@/engine-client/v2/host-auth";
import type { LocalProvenanceGrant } from "@/engine-client/v2/local-route-runtime";
import {
  assertLoopbackTestDatabaseUrl,
  runFrozenStatusProcess,
} from "@/engine-client/v2/local-test-adapter";
import {
  STATE_DELTA_V2_LIMITS,
  STATE_DELTA_V2_PROTOCOL,
  STATE_DELTA_V2_STATUS_CAPABILITY,
  sha256Hex,
} from "@/engine-client/v2/protocol";
import {
  issueVersionBindingProvenanceInTx,
  parseProvenanceKeyring,
} from "@/engine-client/v2/provenance";
import { createSystemInitBinding } from "@/lib/versioning/binding";
import { getEngineManifest, resolveArtifactExecution } from "@/lib/versioning/manifest";

export interface LocalNextServerHandle {
  readonly baseUrl: string;
  readonly pid: number;
  readonly port: number;
  getLogs(): string;
  close(): Promise<void>;
}

export interface NextRouteFixtureVerificationResult {
  fixtureDir: string;
  artifactId: string;
  nextPid: number;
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

function walkDirectoryFiles(rootDir: string, prefix = ""): DirMap {
  const out: DirMap = {};
  for (const entry of fs.readdirSync(rootDir, { withFileTypes: true })) {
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
      throw new Error(`拒绝越界写入工作区路径：${relPath}`);
    }
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.writeFileSync(dest, content);
  }
}

export async function getFreeLoopbackPort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.once("error", reject);
    srv.listen(0, "127.0.0.1", () => {
      const addr = srv.address();
      if (!addr || typeof addr === "string") {
        srv.close(() => reject(new Error("无法分配本机回环空闲端口")));
        return;
      }
      const { port } = addr;
      srv.close((err) => (err ? reject(err) : resolve(port)));
    });
  });
}

/** 原子覆盖写入本机受信来源授权文件，供 Next.js 路由进程实时重读。 */
export function writeProvenanceFileAtomic(
  filePath: string,
  grants: readonly LocalProvenanceGrant[],
): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmp = `${filePath}.${randomUUID()}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify({ grants }, null, 2), "utf8");
  fs.renameSync(tmp, filePath);
}

/** 启动真实本机 Next.js（`next dev`）回环 HTTP 进程并等待其就绪。 */
export async function startLocalNextServer(options: {
  rootDir?: string;
  port?: number;
  env: NodeJS.ProcessEnv;
  startupTimeoutMs?: number;
}): Promise<LocalNextServerHandle> {
  const rootDir = options.rootDir ?? process.cwd();
  const port = options.port ?? (await getFreeLoopbackPort());
  const baseUrl = `http://127.0.0.1:${port}`;
  const nextBin = path.resolve(rootDir, "node_modules/next/dist/bin/next");

  const childEnv: NodeJS.ProcessEnv = {
    ...options.env,
    NODE_ENV: "development",
    NEXT_TELEMETRY_DISABLED: "1",
    PORT: String(port),
  };

  const child: ChildProcess = spawn(process.execPath, [nextBin, "dev", "-H", "127.0.0.1", "-p", String(port)], {
    cwd: rootDir,
    env: childEnv,
    stdio: ["ignore", "pipe", "pipe"],
  });

  const logs: string[] = [];
  child.stdout?.on("data", (chunk: Buffer) => logs.push(chunk.toString("utf8")));
  child.stderr?.on("data", (chunk: Buffer) => logs.push(chunk.toString("utf8")));

  const startupTimeoutMs = options.startupTimeoutMs ?? 45_000;
  const deadline = Date.now() + startupTimeoutMs;
  let ready = false;
  let lastError = "";

  while (Date.now() < deadline) {
    if (child.exitCode !== null) {
      throw new Error(`Next.js 回环进程提前退出(${child.exitCode})：\n${logs.join("")}`);
    }
    try {
      const res = await fetch(`${baseUrl}/api/health`, {
        signal: AbortSignal.timeout(2_000),
      });
      if (res.status === 200) {
        ready = true;
        break;
      }
      lastError = `health status=${res.status}`;
    } catch (err) {
      lastError = err instanceof Error ? err.message : String(err);
    }
    await new Promise((r) => setTimeout(r, 250));
  }

  if (!ready) {
    child.kill("SIGKILL");
    throw new Error(`等待 Next.js 回环进程就绪超时(${lastError})：\n${logs.join("")}`);
  }

  return {
    baseUrl,
    pid: child.pid ?? 0,
    port,
    getLogs() {
      return logs.join("");
    },
    async close() {
      if (child.exitCode !== null) return;
      await new Promise<void>((resolve) => {
        const killTimer = setTimeout(() => {
          child.kill("SIGKILL");
        }, 5_000);
        child.once("exit", () => {
          clearTimeout(killTimer);
          resolve();
        });
        child.kill("SIGTERM");
      });
    },
  };
}

function decodeHtmlAttr(raw: string): string {
  return raw
    .replace(/&quot;/g, '"')
    .replace(/&#x27;/g, "'")
    .replace(/&#39;/g, "'")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">");
}

function extractHiddenInputs(html: string): Array<{ name: string; value: string }> {
  const inputs: Array<{ name: string; value: string }> = [];
  const inputTagRe = /<input\b[^>]*type=["']hidden["'][^>]*>/gi;
  let match: RegExpExecArray | null;
  while ((match = inputTagRe.exec(html)) !== null) {
    const tag = match[0];
    const nameMatch = /\bname=["']([^"']+)["']/i.exec(tag);
    if (!nameMatch) continue;
    const valueMatch = /\bvalue=["']([^"']*)["']/i.exec(tag);
    inputs.push({
      name: decodeHtmlAttr(nameMatch[1]!),
      value: valueMatch ? decodeHtmlAttr(valueMatch[1]!) : "",
    });
  }
  return inputs;
}

function extractSessionCookie(headers: Headers): string | null {
  const getSetCookie = (headers as unknown as { getSetCookie?: () => string[] }).getSetCookie;
  const list = typeof getSetCookie === "function" ? getSetCookie.call(headers) : [];
  const fallback = headers.get("set-cookie");
  const candidates = list.length > 0 ? list : fallback ? [fallback] : [];
  for (const raw of candidates) {
    const firstPart = raw.split(";")[0]?.trim() ?? "";
    if (firstPart.startsWith("xchao_session=")) {
      const val = firstPart.slice("xchao_session=".length);
      if (val.length > 0) return firstPart;
    }
  }
  return null;
}

/**
 * 走真实 Next.js `/login` 页面与 Server Action 登录，获取真实签名 `xchao_session` Cookie。
 */
export async function loginViaRealNextLogin(
  baseUrl: string,
  password: string,
  nextPath = "/",
): Promise<{ cookieHeader: string; redirectLocation: string | null }> {
  const loginUrl = `${baseUrl}/login?next=${encodeURIComponent(nextPath)}`;
  const pageRes = await fetch(loginUrl, { redirect: "manual" });
  if (pageRes.status !== 200) {
    throw new Error(`GET /login 失败：status=${pageRes.status}`);
  }
  const html = await pageRes.text();
  const hidden = extractHiddenInputs(html);

  const form = new FormData();
  let hasNext = false;
  for (const field of hidden) {
    if (field.name === "next") {
      hasNext = true;
      form.append("next", field.value || nextPath);
    } else {
      form.append(field.name, field.value);
    }
  }
  if (!hasNext) form.append("next", nextPath);
  form.append("password", password);

  const postRes = await fetch(loginUrl, {
    method: "POST",
    headers: {
      origin: baseUrl,
    },
    body: form,
    redirect: "manual",
  });

  const cookieHeader = extractSessionCookie(postRes.headers);
  if (!cookieHeader) {
    const bodyText = await postRes.text().catch(() => "");
    throw new Error(
      `真实 /login 未下发有效 xchao_session Cookie（status=${postRes.status}）：${bodyText.slice(0, 300)}`,
    );
  }
  return {
    cookieHeader,
    redirectLocation: postRes.headers.get("location"),
  };
}

/**
 * 通用本机 Next.js 路由长档/合成档复验驱动：
 * 真实 Next.js 回环进程 + 真实签名 Cookie 登录 + 隔离 PG15/0019 + #188 双进程回环 HTTPS + 冻结 v1.5 + 业务五表零写核对。
 */
export async function verifyNextRouteFixtureStatus(input: {
  databaseUrl: string;
  fixtureDir: string;
  artifactId?: string;
  pythonBin?: string;
  rootDir?: string;
}): Promise<NextRouteFixtureVerificationResult> {
  assertLoopbackTestDatabaseUrl(input.databaseUrl);
  if (!fs.existsSync(input.fixtureDir) || !fs.statSync(input.fixtureDir).isDirectory()) {
    throw new Error(`授权夹具目录不存在：${input.fixtureDir}`);
  }
  const worldPath = path.join(input.fixtureDir, "world.json");
  if (!fs.existsSync(worldPath)) {
    throw new Error(`授权夹具目录缺少 world.json：${input.fixtureDir}`);
  }

  const rootDir = input.rootDir ?? process.cwd();
  const manifest = getEngineManifest();
  const artifactId = input.artifactId ?? manifest.currentArtifactId;
  const resolved = resolveArtifactExecution(artifactId, rootDir, manifest);
  const pythonBin = input.pythonBin ?? process.env.XCHAO_PYTHON_BIN ?? process.env.PYTHON_BIN ?? "python3";

  const fixtureFiles = walkDirectoryFiles(input.fixtureDir);
  delete fixtureFiles["system/version_binding.json"];

  // 1. 直接独立运行冻结宿主采集基准 stdout。
  const directWorkDir = fs.mkdtempSync(path.join(os.tmpdir(), "xchao-next-v2-direct-"));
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
      throw new Error(`基准冻结宿主运行失败（code=${directOut.exitCode}）`);
    }
    directStdout = new TextDecoder("utf-8", { fatal: true }).decode(directOut.stdoutBytes);
  } finally {
    fs.rmSync(directWorkDir, { recursive: true, force: true });
  }

  const tmpAuthDir = fs.mkdtempSync(path.join(os.tmpdir(), "xchao-next-v2-auth-"));
  const caCertFile = path.join(tmpAuthDir, "host-ca.pem");
  const tls = generateEphemeralLoopbackTlsMaterial();
  fs.writeFileSync(caCertFile, tls.caCertPem, "utf8");

  const provenanceKeyId = "next-driver-k1";
  const provenanceSecret = `next-driver-secret-${randomUUID()}-${randomUUID()}`;
  const provenanceKeyring = parseProvenanceKeyring({
    V2_PROVENANCE_KEY_ID: provenanceKeyId,
    V2_PROVENANCE_SECRET: provenanceSecret,
  })!;

  const peerId = `next-route-peer-${randomUUID()}`;
  const serviceToken = generateOpaqueCredential();
  const serviceTokenSha256 = sha256Hex(Buffer.from(serviceToken, "utf8"));
  const artifactCapabilities = { [artifactId]: [STATE_DELTA_V2_STATUS_CAPABILITY] };
  const appPassword = `local-pass-${randomUUID()}`;
  const appSecret = `local-secret-${randomUUID()}-${randomUUID()}`;

  const hostProc: ReadOnlyHostSubprocessHandle = await startReadOnlyStatusHostProcess({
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
  const saveId = randomUUID();
  const requestKey = randomUUID();
  let nextProc: LocalNextServerHandle | null = null;

  try {
    await sqlClient.unsafe(
      "insert into public.app_user (id,email,role,allowed) values ($1,$2,'admin',true) on conflict (id) do nothing",
      [DEFAULT_USER_ID, DEFAULT_USER_EMAIL],
    );
    await sqlClient.unsafe(
      "insert into public.save (id,user_id,name,rules_version,version) values ($1,$2,'Next路由授权夹具复验',$3,0)",
      [saveId, DEFAULT_USER_ID, artifactId],
    );

    const worldBytes = fixtureFiles["world.json"]!;
    const npzBytes = fixtureFiles["abm_state.npz"] ?? null;
    const binding = createSystemInitBinding({
      saveId,
      userId: DEFAULT_USER_ID,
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

    await orm.transaction(async (tx) => {
      await issueVersionBindingProvenanceInTx(tx, {
        keyring: provenanceKeyring,
        userId: DEFAULT_USER_ID,
        saveId,
        originKind: "system_init",
        issuedBy: "system_init",
        binding,
        bindingBytes,
      });
    });

    nextProc = await startLocalNextServer({
      rootDir,
      env: {
        ...process.env,
        APP_PASSWORD: appPassword,
        APP_SECRET: appSecret,
        DATABASE_URL: input.databaseUrl,
        XCHAO_V2_LOCAL_STATUS_ROUTES: "1",
        XCHAO_V2_LOCAL_HOST_BASE_URL: hostProc.baseUrl,
        XCHAO_V2_LOCAL_HOST_PEER_ID: peerId,
        XCHAO_V2_LOCAL_HOST_SERVICE_TOKEN: serviceToken,
        XCHAO_V2_LOCAL_HOST_CA_CERT_FILE: caCertFile,
        V2_PROVENANCE_KEY_ID: provenanceKeyId,
        V2_PROVENANCE_SECRET: provenanceSecret,
        XCHAO_V2_LOCAL_ALLOWED_ARTIFACTS: artifactId,
      },
    });

    const { cookieHeader } = await loginViaRealNextLogin(nextProc.baseUrl, appPassword);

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
    const res = await fetch(`${nextProc.baseUrl}/api/saves/${saveId}/status`, {
      method: "POST",
      headers: {
        "content-type": "application/json; charset=utf-8",
        cookie: cookieHeader,
      },
      body: JSON.stringify({
        protocol: STATE_DELTA_V2_PROTOCOL,
        saveId,
        requestKey,
      }),
    });
    const elapsedMs = Math.round(performance.now() - started);
    const bodyText = await res.text();
    if (res.status !== 200) {
      throw new Error(`POST /api/saves/:id/status 返回非 200（${res.status}）：${bodyText}`);
    }
    const result = JSON.parse(bodyText) as { sessionId: string; stdout: string };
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
      nextPid: nextProc.pid,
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
    await nextProc?.close();
    await hostProc.close();
    await sqlClient.unsafe("delete from public.state_delta_v2_session where save_id = $1::uuid", [saveId]);
    await sqlClient.unsafe("delete from public.state_delta_v2_tombstone where save_id = $1::uuid", [saveId]);
    await sqlClient.unsafe("delete from public.version_binding_provenance where save_id = $1::uuid", [saveId]);
    await sqlClient.unsafe(
      "update public.state_delta_v2_quota set reserved_bytes = coalesce((select sum(reserved_bytes) from public.state_delta_v2_session), 0), row_count = (select count(*) from public.state_delta_v2_session) + (select count(*) from public.state_delta_v2_tombstone) where id = 1",
    );
    await sqlClient.unsafe("delete from public.save where id = $1::uuid", [saveId]);
    await sqlClient.end({ timeout: 5 });
    fs.rmSync(tmpAuthDir, { recursive: true, force: true });
  }
}
