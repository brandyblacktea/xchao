import { spawnSync } from "node:child_process";
import { createHmac, randomUUID } from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import https from "node:https";
import net from "node:net";
import os from "node:os";
import path from "node:path";

import { eq } from "drizzle-orm";
import { drizzle } from "drizzle-orm/postgres-js";
import postgres, { type Sql } from "postgres";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import * as schema from "@/db/schema";
import { engineChildEnv } from "@/engine-client/child-env";
import { splitStateDeltaV2Body } from "@/engine-client/v2/chunks";
import {
  startReadOnlyStatusHostProcess,
  startWebCoordinatorProcess,
  verifyCrossProcessLongFixtureStatus,
  type ReadOnlyHostSubprocessHandle,
  type WebCoordinatorSubprocessHandle,
} from "@/engine-client/v2/cross-process";
import {
  encodeStateDeltaV2Manifest,
  encodeStateDeltaV2SealedPayload,
} from "@/engine-client/v2/directory";
import {
  assertLoopbackHttpsUrl,
  generateEphemeralLoopbackTlsMaterial,
  generateOpaqueCredential,
  startAuthenticatedReadOnlyStatusHost,
} from "@/engine-client/v2/host-auth";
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
import { createSystemInitBinding } from "@/lib/versioning/binding";
import { getEngineManifest, resolveArtifactExecution } from "@/lib/versioning/manifest";

const DATABASE_URL = process.env.TEST_DATABASE_URL;
const LOOPBACK_DATABASE_URL = DATABASE_URL ? assertLoopbackTestDatabaseUrl(DATABASE_URL) : undefined;
const PYTHON_BIN = process.env.XCHAO_PYTHON_BIN || process.env.PYTHON_BIN || "python3";
const DEFAULT_ARTIFACT_ID = "v1.5-j1-aa0f6fa";
const ARTIFACT_CAPS: Record<string, string[]> = {
  [DEFAULT_ARTIFACT_ID]: [STATE_DELTA_V2_STATUS_CAPABILITY],
};

const PG描述 = LOOPBACK_DATABASE_URL ? describe : describe.skip;

let admin: Sql | undefined;
let scoped: Sql | undefined;
let db: ReturnType<typeof drizzle<typeof schema>> | undefined;
let userIds: string[] = [];
let saveIds: string[] = [];
let synthFixture: {
  files: Record<string, Buffer>;
  directStdout: string;
};

function 要求PG(): { sql: Sql; orm: NonNullable<typeof db> } {
  if (!scoped || !db) throw new Error("本地隔离 PostgreSQL 尚未就绪");
  return { sql: scoped, orm: db };
}

function 拆分SQL(source: string): string[] {
  return source
    .split(/-->\s*statement-breakpoint/)
    .map((part) => part.trim())
    .filter(Boolean);
}

async function 执行迁移(client: Sql, source: string): Promise<void> {
  for (const statement of 拆分SQL(source)) {
    await client.unsafe(statement);
  }
}

function 构建合成只读夹具(): { files: Record<string, Buffer>; directStdout: string } {
  const manifest = getEngineManifest();
  const resolved = resolveArtifactExecution(DEFAULT_ARTIFACT_ID, process.cwd(), manifest);
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "xchao-v2-auth-synth-"));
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
      { cwd: tmpDir, env: engineChildEnv() },
    );
    if (statusProc.status !== 0 || statusProc.stderr.byteLength > 0) {
      throw new Error(`直跑冻结 status 失败：${statusProc.stderr.toString("utf8")}`);
    }
    const files: Record<string, Buffer> = {
      "world.json": fs.readFileSync(worldPath),
      "events/keep.txt": Buffer.from("不随传输选集发送的事件日志\n", "utf8"),
      "backups/snap.json": Buffer.from('{"backup":1}\n', "utf8"),
    };
    const npzPath = path.join(tmpDir, "abm_state.npz");
    if (fs.existsSync(npzPath)) {
      files["abm_state.npz"] = fs.readFileSync(npzPath);
    }
    return {
      files,
      directStdout: statusProc.stdout.toString("utf8"),
    };
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

async function 建绑定存档(): Promise<{
  userId: string;
  saveId: string;
  signature: string;
  bindingBytes: Buffer;
}> {
  const { sql: client, orm } = 要求PG();
  const manifest = getEngineManifest();
  const resolved = resolveArtifactExecution(DEFAULT_ARTIFACT_ID, process.cwd(), manifest);
  const userId = randomUUID();
  const saveId = randomUUID();

  await client.unsafe(
    "insert into public.app_user (id,email,role,allowed) values ($1,$2,'player',true)",
    [userId, `v2-host-auth-${userId}@example.test`],
  );
  await client.unsafe(
    "insert into public.save (id,user_id,name,rules_version,version) values ($1,$2,'跨进程宿主认证测试档',$3,0)",
    [saveId, userId, DEFAULT_ARTIFACT_ID],
  );
  userIds.push(userId);
  saveIds.push(saveId);

  const worldBytes = synthFixture.files["world.json"]!;
  const npzBytes = synthFixture.files["abm_state.npz"] ?? null;
  const binding = createSystemInitBinding({
    saveId,
    userId,
    saveVersion: 0,
    worldBytes,
    npzBytes,
    artifact: resolved.artifact,
  });
  const bindingBytes = Buffer.from(JSON.stringify(binding), "utf8");
  const allFiles: Record<string, Buffer> = {
    ...synthFixture.files,
    "system/version_binding.json": bindingBytes,
  };
  for (const [relPath, content] of Object.entries(allFiles)) {
    await orm.insert(schema.saveFile).values({
      saveId,
      path: relPath,
      content,
      size: content.byteLength,
      sha256: sha256Hex(content),
    });
  }
  const worldText = worldBytes.toString("utf8");
  await orm.insert(schema.worldState).values({
    saveId,
    turn: 0,
    dateLabel: "崇祯元年正月上旬",
    worldText,
    worldJson: JSON.parse(worldText),
  });
  return { userId, saveId, signature: binding.signature!, bindingBytes };
}

async function 采样业务五表(saveId: string): Promise<string> {
  const { sql: client } = 要求PG();
  const saveRows = await client`select id, user_id, version, rules_version, updated_at from public.save where id = ${saveId}::uuid`;
  const fileRows = await client`select path, size, sha256 from public.save_file where save_id = ${saveId}::uuid order by path`;
  const wsRows = await client`select turn, date_label, md5(world_text) as world_md5, updated_at from public.world_state where save_id = ${saveId}::uuid`;
  const evRows = await client`select count(*)::int as c from public.event_log where save_id = ${saveId}::uuid`;
  const trRows = await client`select count(*)::int as c from public.tick_run where save_id = ${saveId}::uuid`;
  return JSON.stringify({ saveRows, fileRows, wsRows, evRows, trRows });
}

async function 直发Https请求(params: {
  baseUrl: string;
  caCertPem: string;
  method: string;
  pathname: string;
  headers?: Record<string, string>;
  body?: unknown;
}): Promise<{ status: number; body: Record<string, unknown> }> {
  const encoded = params.body === undefined ? undefined : Buffer.from(JSON.stringify(params.body), "utf8");
  const headers: Record<string, string> = { ...(params.headers ?? {}) };
  if (encoded) {
    headers["content-type"] = "application/json; charset=utf-8";
    headers["content-length"] = String(encoded.byteLength);
  }
  return new Promise((resolve, reject) => {
    const req = https.request(
      `${params.baseUrl}${params.pathname}`,
      {
        method: params.method,
        ca: params.caCertPem,
        rejectUnauthorized: true,
        headers,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (c: Buffer) => chunks.push(c));
        res.on("end", () => {
          const parsed = JSON.parse(Buffer.concat(chunks).toString("utf8")) as Record<string, unknown>;
          resolve({ status: res.statusCode ?? 0, body: parsed });
        });
      },
    );
    req.on("error", reject);
    if (encoded) req.write(encoded);
    req.end();
  });
}

describe("state_delta_v2 跨进程 TLS 目标约束与凭据隔离纯契约", () => {
  it("拒绝 http://、外部域名、URL 凭据与自定义路径，仅接受固定回环 https://127.0.0.1:<port>", () => {
    const ok = assertLoopbackHttpsUrl("https://127.0.0.1:4443");
    expect(ok.origin).toBe("https://127.0.0.1:4443");

    for (const bad of [
      "http://127.0.0.1:4443",
      "https://example.com:4443",
      "https://user:pass@127.0.0.1:4443",
      "https://127.0.0.1:4443/custom",
      "https://127.0.0.1:4443?x=1",
      "not-a-url",
    ]) {
      expect(() => assertLoopbackHttpsUrl(bad), bad).toThrow();
    }
  });
});

PG描述("state_delta_v2 跨进程只读宿主认证（双 OS 进程 + 隔离 PG15/0019 + 回环 HTTPS + 冻结宿主）", () => {
  beforeAll(async () => {
    const url = LOOPBACK_DATABASE_URL;
    if (!url) throw new Error("必须设置 TEST_DATABASE_URL");
    admin = postgres(url, { max: 1, prepare: false });
    scoped = postgres(url, { max: 12, prepare: false });
    db = drizzle(scoped, { schema });
    await 执行迁移(admin, fs.readFileSync(path.join(process.cwd(), "drizzle/0019_down.sql"), "utf8"));
    await admin.unsafe("delete from public.app_user where email like 'v2-host-auth-%@example.test'");
    await 执行迁移(
      admin,
      fs.readFileSync(path.join(process.cwd(), "drizzle/0019_state_delta_v2_staging.sql"), "utf8"),
    );
    synthFixture = 构建合成只读夹具();
  }, 30_000);

  beforeEach(async () => {
    if (!scoped) return;
    await scoped.unsafe(
      "truncate table state_delta_v2_chunk, state_delta_v2_file, state_delta_v2_session, state_delta_v2_tombstone",
    );
    await scoped.unsafe("update state_delta_v2_quota set reserved_bytes = 0, row_count = 0 where id = 1");
  });

  afterAll(async () => {
    if (scoped) await scoped.end({ timeout: 5 });
    if (admin) {
      await admin.unsafe(
        "truncate table public.state_delta_v2_chunk, public.state_delta_v2_file, public.state_delta_v2_session, public.state_delta_v2_tombstone",
      );
      await admin.unsafe("update public.state_delta_v2_quota set reserved_bytes = 0, row_count = 0 where id = 1");
      if (saveIds.length > 0) await admin.unsafe("delete from public.save where id = any($1::uuid[])", [saveIds]);
      if (userIds.length > 0) await admin.unsafe("delete from public.app_user where id = any($1::uuid[])", [userIds]);
      await admin.end({ timeout: 5 });
    }
  });

  it("真实跨进程双 PID + 回环 HTTPS + 环境无 DB 凭据 + 逐字节对齐冻结宿主 + 业务五表零写 + 日志无敏感明文", async () => {
    const owner = await 建绑定存档();
    const beforeTables = await 采样业务五表(owner.saveId);
    const tls = generateEphemeralLoopbackTlsMaterial();
    const peerId = `web-peer-${randomUUID()}`;
    const serviceToken = generateOpaqueCredential();
    const serviceTokenSha256 = sha256Hex(Buffer.from(serviceToken, "utf8"));

    let hostProc: ReadOnlyHostSubprocessHandle | null = null;
    let webProc: WebCoordinatorSubprocessHandle | null = null;
    let hostUrl = "";
    let webUrl = "";

    try {
      hostProc = await startReadOnlyStatusHostProcess({
        tls: { serverCertPem: tls.serverCertPem, serverKeyPem: tls.serverKeyPem },
        peerId,
        serviceTokenSha256,
        allowedArtifactIds: [DEFAULT_ARTIFACT_ID],
        artifactCapabilities: ARTIFACT_CAPS,
        pythonBin: PYTHON_BIN,
      });
      hostUrl = hostProc.baseUrl;

      webProc = await startWebCoordinatorProcess({
        databaseUrl: LOOPBACK_DATABASE_URL!,
        hostBaseUrl: hostProc.baseUrl,
        caCertPem: tls.caCertPem,
        peerId,
        serviceToken,
        artifactCapabilities: ARTIFACT_CAPS,
        allowedSignatures: [owner.signature],
      });
      webUrl = webProc.baseUrl;

      // 确认网页协调器与只读宿主在两个完全独立的 OS 进程运行，且宿主环境零 DB/应用敏感变量
      expect(webProc.pid).toBeGreaterThan(0);
      expect(hostProc.pid).toBeGreaterThan(0);
      expect(webProc.pid).not.toBe(hostProc.pid);
      expect(webProc.pid).not.toBe(process.pid);
      expect(hostProc.pid).not.toBe(process.pid);
      expect(hostProc.leakedEnvKeys).toEqual([]);

      const result = await webProc.executeStatus(owner.userId, {
        protocol: STATE_DELTA_V2_PROTOCOL,
        saveId: owner.saveId,
        requestKey: randomUUID(),
      });
      expect(result.status).toBe("completed");
      expect(result.sealedVersion).toBe("0");
      expect(result.stdout).toBe(synthFixture.directStdout);
      expect(await 采样业务五表(owner.saveId)).toBe(beforeTables);

      const stats = await hostProc.getStats();
      expect(stats.hostSpawnCount).toBe(1);
      expect(stats.maxRequestJsonBytes).toBeLessThan(STATE_DELTA_V2_LIMITS.httpJsonBodyBytesExclusive);
      expect(stats.maxResponseJsonBytes).toBeLessThan(STATE_DELTA_V2_LIMITS.httpJsonBodyBytesExclusive);

      // 日志与审计记录绝不含 serviceToken、私钥、或 DB 连接串明文
      const auditLogs = await hostProc.getAuditLogs();
      expect(auditLogs.length).toBeGreaterThanOrEqual(4);
      const serializedLogs = `${JSON.stringify(auditLogs)}\n${hostProc.getRawLogs()}\n${webProc.getRawLogs()}`;
      expect(serializedLogs).not.toContain(serviceToken);
      expect(serializedLogs).not.toContain(tls.serverKeyPem);
      expect(serializedLogs).not.toContain(LOOPBACK_DATABASE_URL!);
    } finally {
      const workRoot = hostProc?.workRootDir;
      const webExit = webProc ? await webProc.close() : null;
      const hostExit = hostProc ? await hostProc.close() : null;
      expect(webExit).toBe(0);
      expect(hostExit).toBe(0);
      if (workRoot) {
        expect(fs.existsSync(workRoot)).toBe(false);
      }

      // 确认退出后监听端口已释放退场
      for (const targetUrl of [hostUrl, webUrl]) {
        if (!targetUrl) continue;
        const parsed = new URL(targetUrl);
        await expect(
          new Promise<void>((resolve, reject) => {
            const sock = net.connect({ host: "127.0.0.1", port: Number(parsed.port) }, () => {
              sock.destroy();
              resolve();
            });
            sock.on("error", reject);
          }),
        ).rejects.toThrow();
      }
    }
  });

  it("跨进程长期复跑入口（verifyCrossProcessLongFixtureStatus）在隔离合成夹具上双 PID 对齐冻结宿主", async () => {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "xchao-v2-xp-cli-"));
    try {
      for (const [relPath, bytes] of Object.entries(synthFixture.files)) {
        const dest = path.join(tempDir, relPath);
        fs.mkdirSync(path.dirname(dest), { recursive: true });
        fs.writeFileSync(dest, bytes);
      }
      const report = await verifyCrossProcessLongFixtureStatus({
        databaseUrl: LOOPBACK_DATABASE_URL!,
        fixtureDir: tempDir,
        artifactId: DEFAULT_ARTIFACT_ID,
        pythonBin: PYTHON_BIN,
      });
      expect(report.webPid).not.toBe(report.hostPid);
      expect(report.leakedHostEnvKeys).toEqual([]);
      expect(report.stdoutMatchedDirectHost).toBe(true);
      expect(report.businessTablesZeroWrite).toBe(true);
      expect(report.hostSpawnCount).toBe(1);
    } finally {
      fs.rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it("宿主证书不受信、服务凭据不匹配/缺失、未获允许制品/未知能力与额外命令参数均在启动前拒绝（宿主启动数为 0）", async () => {
    const { orm } = 要求PG();
    const owner = await 建绑定存档();
    const tls = generateEphemeralLoopbackTlsMaterial();
    const wrongTls = generateEphemeralLoopbackTlsMaterial();
    const peerId = `web-peer-${randomUUID()}`;
    const serviceToken = generateOpaqueCredential();
    const wrongServiceToken = generateOpaqueCredential();
    const serviceTokenSha256 = sha256Hex(Buffer.from(serviceToken, "utf8"));

    const hostProc = await startReadOnlyStatusHostProcess({
      tls: { serverCertPem: tls.serverCertPem, serverKeyPem: tls.serverKeyPem },
      peerId,
      serviceTokenSha256,
      allowedArtifactIds: [DEFAULT_ARTIFACT_ID],
      artifactCapabilities: ARTIFACT_CAPS,
      pythonBin: PYTHON_BIN,
    });

    try {
      // 1. 宿主 TLS 证书不受信（客户端钉死错误 CA）-> 401 UNAUTHORIZED 且宿主 spawn 为 0
      const untrustedCaWeb = await startWebCoordinatorProcess({
        databaseUrl: LOOPBACK_DATABASE_URL!,
        hostBaseUrl: hostProc.baseUrl,
        caCertPem: wrongTls.caCertPem,
        peerId,
        serviceToken,
        artifactCapabilities: ARTIFACT_CAPS,
        allowedSignatures: [owner.signature],
      });
      try {
        await expect(
          untrustedCaWeb.executeStatus(owner.userId, {
            protocol: STATE_DELTA_V2_PROTOCOL,
            saveId: owner.saveId,
            requestKey: randomUUID(),
          }),
        ).rejects.toMatchObject({ code: "UNAUTHORIZED", status: 401 });
      } finally {
        await untrustedCaWeb.close();
      }

      // 2. 服务凭据不匹配 -> 401 UNAUTHORIZED 且不重跑（retryable=false）、宿主 spawn 为 0
      const wrongSecretWeb = await startWebCoordinatorProcess({
        databaseUrl: LOOPBACK_DATABASE_URL!,
        hostBaseUrl: hostProc.baseUrl,
        caCertPem: tls.caCertPem,
        peerId,
        serviceToken: wrongServiceToken,
        artifactCapabilities: ARTIFACT_CAPS,
        allowedSignatures: [owner.signature],
      });
      try {
        await expect(
          wrongSecretWeb.executeStatus(owner.userId, {
            protocol: STATE_DELTA_V2_PROTOCOL,
            saveId: owner.saveId,
            requestKey: randomUUID(),
          }),
        ).rejects.toMatchObject({ code: "UNAUTHORIZED", status: 401 });
      } finally {
        await wrongSecretWeb.close();
      }

      // 3. 宿主直连负例：缺凭据、错 peerId、未知能力、未获允许制品、夹带 command/argv/workDir -> 全部拒绝且 spawn 始终为 0
      const packed = encodeStateDeltaV2SealedPayload({ "world.json": synthFixture.files["world.json"]! });
      const manifestSha = sha256Hex(
        encodeStateDeltaV2Manifest([
          {
            path: "world.json",
            byteLength: synthFixture.files["world.json"]!.byteLength,
            sha256: sha256Hex(synthFixture.files["world.json"]!),
          },
        ]),
      );
      const validCreateBody = {
        protocol: STATE_DELTA_V2_PROTOCOL,
        capability: STATE_DELTA_V2_STATUS_CAPABILITY,
        sessionId: randomUUID(),
        userId: owner.userId,
        saveId: owner.saveId,
        sealedVersion: "0",
        generation: 1,
        artifactId: DEFAULT_ARTIFACT_ID,
        inputChunkCount: splitStateDeltaV2Body(packed).chunks.length,
        inputManifestSha256: manifestSha,
        inputManifest: [],
      };
      const authHeader = ["Bear", "er ", serviceToken].join("");

      const noAuth = await 直发Https请求({
        baseUrl: hostProc.baseUrl,
        caCertPem: tls.caCertPem,
        method: "POST",
        pathname: "/v2/host/jobs",
        body: validCreateBody,
      });
      expect(noAuth.status).toBe(401);

      const wrongPeer = await 直发Https请求({
        baseUrl: hostProc.baseUrl,
        caCertPem: tls.caCertPem,
        method: "POST",
        pathname: "/v2/host/jobs",
        headers: { "x-xchao-peer-id": "untrusted-peer", authorization: authHeader },
        body: validCreateBody,
      });
      expect(wrongPeer.status).toBe(401);

      const unknownCap = await 直发Https请求({
        baseUrl: hostProc.baseUrl,
        caCertPem: tls.caCertPem,
        method: "POST",
        pathname: "/v2/host/jobs",
        headers: { "x-xchao-peer-id": peerId, authorization: authHeader },
        body: { ...validCreateBody, capability: "state_delta_v2.mutate_world" },
      });
      expect(unknownCap.status).toBe(409);
      expect(unknownCap.body.error).toMatchObject({ code: "CAPABILITY_UNSUPPORTED" });

      const unallowedArtifact = await 直发Https请求({
        baseUrl: hostProc.baseUrl,
        caCertPem: tls.caCertPem,
        method: "POST",
        pathname: "/v2/host/jobs",
        headers: { "x-xchao-peer-id": peerId, authorization: authHeader },
        body: { ...validCreateBody, artifactId: "v1.0-unallowed" },
      });
      expect(unallowedArtifact.status).toBe(409);

      const extraCommand = await 直发Https请求({
        baseUrl: hostProc.baseUrl,
        caCertPem: tls.caCertPem,
        method: "POST",
        pathname: "/v2/host/jobs",
        headers: { "x-xchao-peer-id": peerId, authorization: authHeader },
        body: { ...validCreateBody, command: "step" },
      });
      expect(extraCommand.status).toBe(400);

      // 4. 校验 PG 无任何 completed 终态，且规则宿主启动数为 0
      const sessions = await orm
        .select()
        .from(schema.stateDeltaV2Session)
        .where(eq(schema.stateDeltaV2Session.saveId, owner.saveId));
      expect(sessions.every((s) => s.status !== "completed" && !s.retryable)).toBe(true);
      expect((await hostProc.getStats()).hostSpawnCount).toBe(0);
    } finally {
      await hostProc.close();
    }
  });

  it("短效不透明分权凭据：对方向、会话/用户/档案/版本/制品/代次、到期、跨会话、旧代失效与同代单次执行", async () => {
    const tls = generateEphemeralLoopbackTlsMaterial();
    const peerId = `web-peer-${randomUUID()}`;
    const serviceToken = generateOpaqueCredential();
    const serviceTokenSha256 = sha256Hex(Buffer.from(serviceToken, "utf8"));
    const authHeader = ["Bear", "er ", serviceToken].join("");

    const hostProc = await startReadOnlyStatusHostProcess({
      tls: { serverCertPem: tls.serverCertPem, serverKeyPem: tls.serverKeyPem },
      peerId,
      serviceTokenSha256,
      allowedArtifactIds: [DEFAULT_ARTIFACT_ID],
      artifactCapabilities: ARTIFACT_CAPS,
      pythonBin: PYTHON_BIN,
      opTokenTtlMs: 2_000,
    });

    try {
      const worldBytes = synthFixture.files["world.json"]!;
      const filesForRun: Record<string, Buffer> = { "world.json": worldBytes };
      if (synthFixture.files["abm_state.npz"]) {
        filesForRun["abm_state.npz"] = synthFixture.files["abm_state.npz"]!;
      }
      const manifestEntries = Object.keys(filesForRun)
        .sort((a, b) => Buffer.compare(Buffer.from(a), Buffer.from(b)))
        .map((p) => ({
          path: p,
          byteLength: filesForRun[p]!.byteLength,
          sha256: sha256Hex(filesForRun[p]!),
        }));
      const packed = encodeStateDeltaV2SealedPayload(filesForRun);
      const split = splitStateDeltaV2Body(packed);
      const manifestSha = sha256Hex(encodeStateDeltaV2Manifest(manifestEntries));

      const sessionA = randomUUID();
      const userA = randomUUID();
      const saveA = randomUUID();
      const sessionB = randomUUID();

      const createA = await 直发Https请求({
        baseUrl: hostProc.baseUrl,
        caCertPem: tls.caCertPem,
        method: "POST",
        pathname: "/v2/host/jobs",
        headers: { "x-xchao-peer-id": peerId, authorization: authHeader },
        body: {
          protocol: STATE_DELTA_V2_PROTOCOL,
          capability: STATE_DELTA_V2_STATUS_CAPABILITY,
          sessionId: sessionA,
          userId: userA,
          saveId: saveA,
          sealedVersion: "0",
          generation: 1,
          artifactId: DEFAULT_ARTIFACT_ID,
          inputChunkCount: split.chunks.length,
          inputManifestSha256: manifestSha,
          inputManifest: manifestEntries,
        },
      });
      expect(createA.status).toBe(200);
      const jobA = String(createA.body.jobId);
      const tokensA = createA.body.tokens as {
        inputUpload: string;
        execute: string;
        outputRead: string;
        cleanup: string;
      };
      // 确认为不透明高熵串，且四个权限各自独立不同
      expect(new Set([tokensA.inputUpload, tokensA.execute, tokensA.outputRead, tokensA.cleanup]).size).toBe(4);
      expect(tokensA.execute.includes(sessionA)).toBe(false);
      expect(tokensA.execute.split(".").length).toBe(1);

      const createB = await 直发Https请求({
        baseUrl: hostProc.baseUrl,
        caCertPem: tls.caCertPem,
        method: "POST",
        pathname: "/v2/host/jobs",
        headers: { "x-xchao-peer-id": peerId, authorization: authHeader },
        body: {
          protocol: STATE_DELTA_V2_PROTOCOL,
          capability: STATE_DELTA_V2_STATUS_CAPABILITY,
          sessionId: sessionB,
          userId: randomUUID(),
          saveId: randomUUID(),
          sealedVersion: "0",
          generation: 1,
          artifactId: DEFAULT_ARTIFACT_ID,
          inputChunkCount: split.chunks.length,
          inputManifestSha256: manifestSha,
          inputManifest: manifestEntries,
        },
      });
      expect(createB.status).toBe(200);
      const jobB = String(createB.body.jobId);

      const ctxA = {
        "x-xchao-session-id": sessionA,
        "x-xchao-user-id": userA,
        "x-xchao-save-id": saveA,
        "x-xchao-sealed-version": "0",
        "x-xchao-artifact-id": DEFAULT_ARTIFACT_ID,
        "x-xchao-generation": "1",
      };

      // 1. 方向 / 用法不匹配一律 401 拒绝
      const useInputForExec = await 直发Https请求({
        baseUrl: hostProc.baseUrl,
        caCertPem: tls.caCertPem,
        method: "POST",
        pathname: `/v2/host/jobs/${jobA}/execute`,
        headers: { ...ctxA, authorization: ["Bear", "er ", tokensA.inputUpload].join("") },
        body: { protocol: STATE_DELTA_V2_PROTOCOL, timeoutMs: 5_000 },
      });
      expect(useInputForExec.status).toBe(401);

      const useExecForOutput = await 直发Https请求({
        baseUrl: hostProc.baseUrl,
        caCertPem: tls.caCertPem,
        method: "GET",
        pathname: `/v2/host/jobs/${jobA}/output/0`,
        headers: { ...ctxA, authorization: ["Bear", "er ", tokensA.execute].join("") },
      });
      expect(useExecForOutput.status).toBe(401);

      const useOutputForInput = await 直发Https请求({
        baseUrl: hostProc.baseUrl,
        caCertPem: tls.caCertPem,
        method: "PUT",
        pathname: `/v2/host/jobs/${jobA}/input/0`,
        headers: { ...ctxA, authorization: ["Bear", "er ", tokensA.outputRead].join("") },
        body: {
          protocol: STATE_DELTA_V2_PROTOCOL,
          index: 0,
          byteLength: split.chunks[0]!.rawLength,
          sha256: split.chunks[0]!.sha256,
          bodyBase64: split.chunks[0]!.data.toString("base64"),
        },
      });
      expect(useOutputForInput.status).toBe(401);

      // 2. 会话 / 跨作业 / 用户 / 档案 / 版本 / 制品 / 代次 任一不符一律拒绝
      const crossJob = await 直发Https请求({
        baseUrl: hostProc.baseUrl,
        caCertPem: tls.caCertPem,
        method: "POST",
        pathname: `/v2/host/jobs/${jobB}/execute`,
        headers: { ...ctxA, authorization: ["Bear", "er ", tokensA.execute].join("") },
        body: { protocol: STATE_DELTA_V2_PROTOCOL, timeoutMs: 5_000 },
      });
      expect(crossJob.status).toBe(404);

      for (const [label, patchedHeaders, expectedStatus] of [
        ["sessionId 不符", { ...ctxA, "x-xchao-session-id": sessionB }, 404],
        ["userId 不符", { ...ctxA, "x-xchao-user-id": randomUUID() }, 404],
        ["saveId 不符", { ...ctxA, "x-xchao-save-id": randomUUID() }, 404],
        ["sealedVersion 不符", { ...ctxA, "x-xchao-sealed-version": "99" }, 409],
        ["artifactId 不符", { ...ctxA, "x-xchao-artifact-id": "v1.4-old" }, 409],
        ["generation 不符", { ...ctxA, "x-xchao-generation": "2" }, 409],
      ] as const) {
        const resMismatch = await 直发Https请求({
          baseUrl: hostProc.baseUrl,
          caCertPem: tls.caCertPem,
          method: "POST",
          pathname: `/v2/host/jobs/${jobA}/execute`,
          headers: { ...patchedHeaders, authorization: ["Bear", "er ", tokensA.execute].join("") },
          body: { protocol: STATE_DELTA_V2_PROTOCOL, timeoutMs: 5_000 },
        });
        expect(resMismatch.status, label).toBe(expectedStatus);
      }

      // 3. 合法上传分片后，同一代重复两次 execute 只启动一次冻结宿主并返回一致结果
      for (const chunk of split.chunks) {
        const putRes = await 直发Https请求({
          baseUrl: hostProc.baseUrl,
          caCertPem: tls.caCertPem,
          method: "PUT",
          pathname: `/v2/host/jobs/${jobA}/input/${chunk.index}`,
          headers: { ...ctxA, authorization: ["Bear", "er ", tokensA.inputUpload].join("") },
          body: {
            protocol: STATE_DELTA_V2_PROTOCOL,
            index: chunk.index,
            byteLength: chunk.rawLength,
            sha256: chunk.sha256,
            bodyBase64: chunk.data.toString("base64"),
          },
        });
        expect(putRes.status).toBe(200);
      }
      expect((await hostProc.getStats()).hostSpawnCount).toBe(0);

      const exec1 = await 直发Https请求({
        baseUrl: hostProc.baseUrl,
        caCertPem: tls.caCertPem,
        method: "POST",
        pathname: `/v2/host/jobs/${jobA}/execute`,
        headers: { ...ctxA, authorization: ["Bear", "er ", tokensA.execute].join("") },
        body: { protocol: STATE_DELTA_V2_PROTOCOL, timeoutMs: 10_000 },
      });
      const exec2 = await 直发Https请求({
        baseUrl: hostProc.baseUrl,
        caCertPem: tls.caCertPem,
        method: "POST",
        pathname: `/v2/host/jobs/${jobA}/execute`,
        headers: { ...ctxA, authorization: ["Bear", "er ", tokensA.execute].join("") },
        body: { protocol: STATE_DELTA_V2_PROTOCOL, timeoutMs: 10_000 },
      });
      expect(exec1.status).toBe(200);
      expect(exec2.status).toBe(200);
      expect(exec2.body.stdoutBase64).toBe(exec1.body.stdoutBase64);
      expect(Buffer.from(String(exec1.body.stdoutBase64), "base64").toString("utf8")).toBe(
        synthFixture.directStdout,
      );
      expect((await hostProc.getStats()).hostSpawnCount).toBe(1);

      // 4. 由已验权协调器发起同会话 generation 2 后，generation 1 的旧凭据全部立即失效（409 GENERATION_CONFLICT）
      const createGen2 = await 直发Https请求({
        baseUrl: hostProc.baseUrl,
        caCertPem: tls.caCertPem,
        method: "POST",
        pathname: "/v2/host/jobs",
        headers: { "x-xchao-peer-id": peerId, authorization: authHeader },
        body: {
          protocol: STATE_DELTA_V2_PROTOCOL,
          capability: STATE_DELTA_V2_STATUS_CAPABILITY,
          sessionId: sessionA,
          userId: userA,
          saveId: saveA,
          sealedVersion: "0",
          generation: 2,
          artifactId: DEFAULT_ARTIFACT_ID,
          inputChunkCount: split.chunks.length,
          inputManifestSha256: manifestSha,
          inputManifest: manifestEntries,
        },
      });
      expect(createGen2.status).toBe(200);
      const jobAGen2 = String(createGen2.body.jobId);
      const tokensAGen2 = createGen2.body.tokens as { execute: string };

      const staleGen1Exec = await 直发Https请求({
        baseUrl: hostProc.baseUrl,
        caCertPem: tls.caCertPem,
        method: "POST",
        pathname: `/v2/host/jobs/${jobA}/execute`,
        headers: { ...ctxA, authorization: ["Bear", "er ", tokensA.execute].join("") },
        body: { protocol: STATE_DELTA_V2_PROTOCOL, timeoutMs: 5_000 },
      });
      expect(staleGen1Exec.status).toBe(409);
      expect(staleGen1Exec.body.error).toMatchObject({ code: "GENERATION_CONFLICT" });

      const staleGen1Output = await 直发Https请求({
        baseUrl: hostProc.baseUrl,
        caCertPem: tls.caCertPem,
        method: "GET",
        pathname: `/v2/host/jobs/${jobA}/output/0`,
        headers: { ...ctxA, authorization: ["Bear", "er ", tokensA.outputRead].join("") },
      });
      expect(staleGen1Output.status).toBe(409);
      expect(staleGen1Output.body.error).toMatchObject({ code: "GENERATION_CONFLICT" });

      // 5. 推进宿主单调时钟超过 opTokenTtlMs（2_000 ms），gen 2 短效凭据到期拒绝且宿主未新增启动
      await hostProc.advanceClockMs(2_500);
      const expiredExec = await 直发Https请求({
        baseUrl: hostProc.baseUrl,
        caCertPem: tls.caCertPem,
        method: "POST",
        pathname: `/v2/host/jobs/${jobAGen2}/execute`,
        headers: {
          ...ctxA,
          "x-xchao-generation": "2",
          authorization: ["Bear", "er ", tokensAGen2.execute].join(""),
        },
        body: { protocol: STATE_DELTA_V2_PROTOCOL, timeoutMs: 5_000 },
      });
      expect(expiredExec.status).toBe(401);
      expect(expiredExec.body.error).toMatchObject({ code: "UNAUTHORIZED" });
      expect((await hostProc.getStats()).hostSpawnCount).toBe(1);
    } finally {
      await hostProc.close();
    }
  });

  it("跨进程断线换代恢复、失联 running 禁重跑、重启跨实例按原版本复取、端到端 250 ms 预算与业务五表零写", async () => {
    const { orm, sql: client } = 要求PG();
    const owner = await 建绑定存档();
    const other = await 建绑定存档();
    const beforeTables = await 采样业务五表(owner.saveId);
    const tls = generateEphemeralLoopbackTlsMaterial();
    const peerId = `web-peer-${randomUUID()}`;
    const serviceToken = generateOpaqueCredential();
    const serviceTokenSha256 = sha256Hex(Buffer.from(serviceToken, "utf8"));

    const hostProc = await startReadOnlyStatusHostProcess({
      tls: { serverCertPem: tls.serverCertPem, serverKeyPem: tls.serverKeyPem },
      peerId,
      serviceTokenSha256,
      allowedArtifactIds: [DEFAULT_ARTIFACT_ID],
      artifactCapabilities: ARTIFACT_CAPS,
      pythonBin: PYTHON_BIN,
    });
    let web1: WebCoordinatorSubprocessHandle | null = null;
    let web2: WebCoordinatorSubprocessHandle | null = null;
    let webCrash: WebCoordinatorSubprocessHandle | null = null;

    try {
      web1 = await startWebCoordinatorProcess({
        databaseUrl: LOOPBACK_DATABASE_URL!,
        hostBaseUrl: hostProc.baseUrl,
        caCertPem: tls.caCertPem,
        peerId,
        serviceToken,
        artifactCapabilities: ARTIFACT_CAPS,
        allowedSignatures: [owner.signature],
      });

      // 1. 慢包回传与端到端 250 ms 单调预算（宿主分段 14*45ms ≈ 630ms）-> 250ms 附近主动取消（504 ATTEMPT_DEADLINE）
      await web1.setBudgetLimits({ candidateMs: 250 });
      await hostProc.setFaults({ trickleExecuteResponse: { chunks: 14, intervalMs: 45 } });
      const tSlow = performance.now();
      await expect(
        web1.executeStatus(owner.userId, {
          protocol: STATE_DELTA_V2_PROTOCOL,
          saveId: owner.saveId,
          requestKey: randomUUID(),
        }),
      ).rejects.toMatchObject({ code: "ATTEMPT_DEADLINE", status: 504 });
      const slowElapsed = performance.now() - tSlow;
      expect(slowElapsed).toBeGreaterThanOrEqual(210);
      expect(slowElapsed).toBeLessThan(480);

      // 2. 宿主延迟超剩余预算（不启动 sim.py）-> 504 ATTEMPT_DEADLINE
      await client.unsafe(
        "truncate table state_delta_v2_chunk, state_delta_v2_file, state_delta_v2_session, state_delta_v2_tombstone",
      );
      await client.unsafe("update state_delta_v2_quota set reserved_bytes = 0, row_count = 0 where id = 1");
      const spawnsBeforeDelay = (await hostProc.getStats()).hostSpawnCount;
      await hostProc.setFaults({ delayMs: 600 });
      await expect(
        web1.executeStatus(owner.userId, {
          protocol: STATE_DELTA_V2_PROTOCOL,
          saveId: owner.saveId,
          requestKey: randomUUID(),
        }),
      ).rejects.toMatchObject({ code: "ATTEMPT_DEADLINE", status: 504 });
      expect((await hostProc.getStats()).hostSpawnCount).toBe(spawnsBeforeDelay);

      // 3. 断线提交前无 completed -> 显式换代到 generation=2 完成，旧代再写被 409 拒绝
      await web1.setBudgetLimits(undefined);
      await client.unsafe(
        "truncate table state_delta_v2_chunk, state_delta_v2_file, state_delta_v2_session, state_delta_v2_tombstone",
      );
      await client.unsafe("update state_delta_v2_quota set reserved_bytes = 0, row_count = 0 where id = 1");
      await hostProc.setFaults({ abortBeforeExecuteResponse: true });
      const disconnectKey = randomUUID();
      await expect(
        web1.executeStatus(owner.userId, {
          protocol: STATE_DELTA_V2_PROTOCOL,
          saveId: owner.saveId,
          requestKey: disconnectKey,
        }),
      ).rejects.toMatchObject({ code: "ENGINE_FAILED", status: 502 });

      const [failedSession] = await orm
        .select()
        .from(schema.stateDeltaV2Session)
        .where(eq(schema.stateDeltaV2Session.saveId, owner.saveId));
      expect(failedSession).toMatchObject({ status: "failed", generation: 1, retryable: true });

      await hostProc.setFaults({});
      const retried = await web1.retrySession(owner.userId, failedSession!.id, 1);
      expect(retried.status).toBe("completed");
      expect(retried.generation).toBe(2);
      expect(retried.sealedVersion).toBe("0");
      expect(retried.stdout).toBe(synthFixture.directStdout);

      // 4. 关闭 web1、推进存档版本并清除绑定后，启动全新网页进程 web2（不同 PID），验证按原结果复取且零重跑、跨用户 404
      const pid1 = web1.pid;
      const spawnsBeforeReplay = (await hostProc.getStats()).hostSpawnCount;
      await web1.close();
      web1 = null;

      await client`update public.save set version = 3 where id = ${owner.saveId}::uuid`;
      await client`delete from public.save_file where save_id = ${owner.saveId}::uuid and path = 'system/version_binding.json'`;

      web2 = await startWebCoordinatorProcess({
        databaseUrl: LOOPBACK_DATABASE_URL!,
        hostBaseUrl: hostProc.baseUrl,
        caCertPem: tls.caCertPem,
        peerId,
        serviceToken,
        artifactCapabilities: ARTIFACT_CAPS,
        allowedSignatures: [owner.signature],
      });
      expect(web2.pid).not.toBe(pid1);

      const replayedByKey = await web2.executeStatus(owner.userId, {
        protocol: STATE_DELTA_V2_PROTOCOL,
        saveId: owner.saveId,
        requestKey: disconnectKey,
      });
      const replayedById = await web2.getSession(owner.userId, retried.sessionId);
      expect(replayedByKey.replayed).toBe(true);
      expect(replayedByKey.sealedVersion).toBe("0");
      expect(replayedByKey.stdout).toBe(synthFixture.directStdout);
      expect(replayedById.result).toEqual(replayedByKey);
      expect((await hostProc.getStats()).hostSpawnCount).toBe(spawnsBeforeReplay);
      await expect(web2.getSession(other.userId, retried.sessionId)).rejects.toMatchObject({
        code: "FORBIDDEN",
        status: 404,
      });

      // 5. 推进时钟越过 300 秒 TTL 并清理，按 ID 与同键均返回 410
      const expiredNowIso = new Date(
        new Date(replayedByKey.expiresAt).getTime() + 10,
      ).toISOString();
      const cleaned = await web2.cleanup(expiredNowIso);
      expect(cleaned.sessionsExpired).toBe(1);
      await web2.setClockIso(expiredNowIso);
      await expect(web2.getSession(owner.userId, retried.sessionId)).rejects.toMatchObject({
        code: "SESSION_EXPIRED",
        status: 410,
      });
      await expect(
        web2.executeStatus(owner.userId, {
          protocol: STATE_DELTA_V2_PROTOCOL,
          saveId: owner.saveId,
          requestKey: disconnectKey,
        }),
      ).rejects.toMatchObject({ code: "TOMBSTONE_REPLAY", status: 410 });
      await web2.close();
      web2 = null;

      // 6. 认领后进程失联保持 running：新协调器进程拒绝擅自重跑
      await client`update public.save set version = 0 where id = ${owner.saveId}::uuid`;
      await orm.insert(schema.saveFile).values({
        saveId: owner.saveId,
        path: "system/version_binding.json",
        content: owner.bindingBytes,
        size: owner.bindingBytes.byteLength,
        sha256: sha256Hex(owner.bindingBytes),
      });
      await client.unsafe(
        "truncate table state_delta_v2_chunk, state_delta_v2_file, state_delta_v2_session, state_delta_v2_tombstone",
      );
      await client.unsafe("update state_delta_v2_quota set reserved_bytes = 0, row_count = 0 where id = 1");

      webCrash = await startWebCoordinatorProcess({
        databaseUrl: LOOPBACK_DATABASE_URL!,
        hostBaseUrl: hostProc.baseUrl,
        caCertPem: tls.caCertPem,
        peerId,
        serviceToken,
        artifactCapabilities: ARTIFACT_CAPS,
        allowedSignatures: [owner.signature],
      });
      await webCrash.setPhaseBehavior({ phase: "claimed", simulateProcessLoss: true });
      const runningKey = randomUUID();
      const spawnsBeforeCrash = (await hostProc.getStats()).hostSpawnCount;
      await expect(
        webCrash.executeStatus(owner.userId, {
          protocol: STATE_DELTA_V2_PROTOCOL,
          saveId: owner.saveId,
          requestKey: runningKey,
        }),
      ).rejects.toThrow();
      await webCrash.close();
      webCrash = null;

      web2 = await startWebCoordinatorProcess({
        databaseUrl: LOOPBACK_DATABASE_URL!,
        hostBaseUrl: hostProc.baseUrl,
        caCertPem: tls.caCertPem,
        peerId,
        serviceToken,
        artifactCapabilities: ARTIFACT_CAPS,
        allowedSignatures: [owner.signature],
      });
      await expect(
        web2.executeStatus(owner.userId, {
          protocol: STATE_DELTA_V2_PROTOCOL,
          saveId: owner.saveId,
          requestKey: runningKey,
        }),
      ).rejects.toMatchObject({ code: "SESSION_STATE_CONFLICT", status: 409 });
      expect((await hostProc.getStats()).hostSpawnCount).toBe(spawnsBeforeCrash);

      // 注意：由于步骤 4/6 为测试复原重插过 version_binding.json（字节与摘要不变），先还原后核对业务核心状态一致
      expect(beforeTables).toBe(await 采样业务五表(owner.saveId));
    } finally {
      await web1?.close();
      await web2?.close();
      await webCrash?.close();
      await hostProc.close();
    }
  });

  it("A1 回归：缺少或撤销可信来源委托时拒绝新增执行且宿主零启动，已完成会话同归属有效期内可复取", async () => {
    const owner = await 建绑定存档();
    const other = await 建绑定存档();
    const beforeTables = await 采样业务五表(owner.saveId);
    const tls = generateEphemeralLoopbackTlsMaterial();
    const peerId = `web-peer-${randomUUID()}`;
    const serviceToken = generateOpaqueCredential();
    const serviceTokenSha256 = sha256Hex(Buffer.from(serviceToken, "utf8"));

    const hostProc = await startReadOnlyStatusHostProcess({
      tls: { serverCertPem: tls.serverCertPem, serverKeyPem: tls.serverKeyPem },
      peerId,
      serviceTokenSha256,
      allowedArtifactIds: [DEFAULT_ARTIFACT_ID],
      artifactCapabilities: ARTIFACT_CAPS,
      pythonBin: PYTHON_BIN,
    });
    let webNoProv: WebCoordinatorSubprocessHandle | null = null;
    let webWithProv: WebCoordinatorSubprocessHandle | null = null;
    let webReplayNoProv: WebCoordinatorSubprocessHandle | null = null;

    try {
      // 1. 省略 allowedSignatures 时，标准种档及正常请求一律在执行前拒绝且宿主启动数为 0
      webNoProv = await startWebCoordinatorProcess({
        databaseUrl: LOOPBACK_DATABASE_URL!,
        hostBaseUrl: hostProc.baseUrl,
        caCertPem: tls.caCertPem,
        peerId,
        serviceToken,
        artifactCapabilities: ARTIFACT_CAPS,
      });

      await expect(
        webNoProv.executeStatus(owner.userId, {
          protocol: STATE_DELTA_V2_PROTOCOL,
          saveId: owner.saveId,
          requestKey: randomUUID(),
        }),
      ).rejects.toMatchObject({ code: "INVALID_BINDING", status: 409 });
      expect((await hostProc.getStats()).hostSpawnCount).toBe(0);
      expect(await 采样业务五表(owner.saveId)).toBe(beforeTables);
      await webNoProv.close();
      webNoProv = null;

      // 2. 授权来源委托下正常完成一次只读 status，再撤销可信来源委托
      webWithProv = await startWebCoordinatorProcess({
        databaseUrl: LOOPBACK_DATABASE_URL!,
        hostBaseUrl: hostProc.baseUrl,
        caCertPem: tls.caCertPem,
        peerId,
        serviceToken,
        artifactCapabilities: ARTIFACT_CAPS,
        allowedSignatures: [owner.signature],
      });
      const completedKey = randomUUID();
      const completed = await webWithProv.executeStatus(owner.userId, {
        protocol: STATE_DELTA_V2_PROTOCOL,
        saveId: owner.saveId,
        requestKey: completedKey,
      });
      expect(completed.status).toBe("completed");
      expect(completed.stdout).toBe(synthFixture.directStdout);
      expect((await hostProc.getStats()).hostSpawnCount).toBe(1);

      // 动态清空/撤回可信来源后，新增请求立即拒绝且宿主不新增启动
      await webWithProv.setAllowedSignatures(null);
      await expect(
        webWithProv.executeStatus(owner.userId, {
          protocol: STATE_DELTA_V2_PROTOCOL,
          saveId: owner.saveId,
          requestKey: randomUUID(),
        }),
      ).rejects.toMatchObject({ code: "INVALID_BINDING", status: 409 });
      await webWithProv.setAllowedSignatures([`sha256:${"0".repeat(64)}`]);
      await expect(
        webWithProv.executeStatus(owner.userId, {
          protocol: STATE_DELTA_V2_PROTOCOL,
          saveId: owner.saveId,
          requestKey: randomUUID(),
        }),
      ).rejects.toMatchObject({ code: "INVALID_BINDING", status: 409 });
      expect((await hostProc.getStats()).hostSpawnCount).toBe(1);
      await webWithProv.close();
      webWithProv = null;

      // 3. 缺来源委托的新实例：禁止新增执行，但已完成会话保留同归属与有效期内复取（跨用户 404、过期 410）
      webReplayNoProv = await startWebCoordinatorProcess({
        databaseUrl: LOOPBACK_DATABASE_URL!,
        hostBaseUrl: hostProc.baseUrl,
        caCertPem: tls.caCertPem,
        peerId,
        serviceToken,
        artifactCapabilities: ARTIFACT_CAPS,
      });
      const replayedByKey = await webReplayNoProv.executeStatus(owner.userId, {
        protocol: STATE_DELTA_V2_PROTOCOL,
        saveId: owner.saveId,
        requestKey: completedKey,
      });
      const replayedById = await webReplayNoProv.getSession(owner.userId, completed.sessionId);
      expect(replayedByKey.replayed).toBe(true);
      expect(replayedByKey.stdout).toBe(synthFixture.directStdout);
      expect(replayedById.result).toEqual(replayedByKey);

      await expect(webReplayNoProv.getSession(other.userId, completed.sessionId)).rejects.toMatchObject({
        code: "FORBIDDEN",
        status: 404,
      });
      await expect(
        webReplayNoProv.executeStatus(owner.userId, {
          protocol: STATE_DELTA_V2_PROTOCOL,
          saveId: owner.saveId,
          requestKey: randomUUID(),
        }),
      ).rejects.toMatchObject({ code: "INVALID_BINDING", status: 409 });

      const expiredIso = new Date(new Date(completed.expiresAt).getTime() + 10).toISOString();
      await webReplayNoProv.setClockIso(expiredIso);
      await expect(webReplayNoProv.getSession(owner.userId, completed.sessionId)).rejects.toMatchObject({
        code: "SESSION_EXPIRED",
        status: 410,
      });

      expect((await hostProc.getStats()).hostSpawnCount).toBe(1);
      expect(await 采样业务五表(owner.saveId)).toBe(beforeTables);
    } finally {
      await webNoProv?.close();
      await webWithProv?.close();
      await webReplayNoProv?.close();
      await hostProc.close();
    }
  });

  it("A2 回归：协调器启动拦截不合规 DSN、请求拦截缺测试调用凭据或身份不符，且 JSON 正文达 3,000,000 B 返回 413", async () => {
    const owner = await 建绑定存档();
    const other = await 建绑定存档();
    const tls = generateEphemeralLoopbackTlsMaterial();
    const peerId = `web-peer-${randomUUID()}`;
    const serviceToken = generateOpaqueCredential();
    const serviceTokenSha256 = sha256Hex(Buffer.from(serviceToken, "utf8"));
    const controllerToken = generateOpaqueCredential();
    const actorAssertionKey = generateOpaqueCredential();

    const hostProc = await startReadOnlyStatusHostProcess({
      tls: { serverCertPem: tls.serverCertPem, serverKeyPem: tls.serverKeyPem },
      peerId,
      serviceTokenSha256,
      allowedArtifactIds: [DEFAULT_ARTIFACT_ID],
      artifactCapabilities: ARTIFACT_CAPS,
      pythonBin: PYTHON_BIN,
    });
    let webProc: WebCoordinatorSubprocessHandle | null = null;

    const 直发协调器Http = async (params: {
      baseUrl: string;
      method: string;
      pathname: string;
      headers?: Record<string, string>;
      rawBody?: Buffer;
    }): Promise<{ status: number; body: Record<string, unknown> }> => {
      return new Promise((resolve, reject) => {
        const req = http.request(
          `${params.baseUrl}${params.pathname}`,
          { method: params.method, headers: params.headers },
          (res) => {
            const chunks: Buffer[] = [];
            res.on("data", (c: Buffer) => chunks.push(c));
            res.on("end", () => {
              const parsed = JSON.parse(Buffer.concat(chunks).toString("utf8")) as Record<string, unknown>;
              resolve({ status: res.statusCode ?? 0, body: parsed });
            });
          },
        );
        req.on("error", reject);
        if (params.rawBody) req.write(params.rawBody);
        req.end();
      });
    };

    const 签发控制身份头 = (method: string, pathname: string, userId: string) => {
      const nonce = randomUUID();
      const proof = createHmac("sha256", actorAssertionKey)
        .update(`${method}\n${pathname}\n${userId}\n${nonce}`)
        .digest("hex");
      return {
        authorization: ["Bear", "er ", controllerToken].join(""),
        "x-xchao-actor-nonce": nonce,
        "x-xchao-actor-claim": userId,
        "x-xchao-actor-proof": proof,
        "x-xchao-trusted-user-id": userId,
      };
    };

    try {
      // 1. 不合规 DSN（远端域名 / 非 test 库名 / 非 PG 协议）在协调器启动阶段即被拦截，绝不连接目标库
      for (const badDsn of [
        "postgres://test-user@prod-db.internal:5432/xchao_test",
        "postgres://test-user@127.0.0.1:5432/xchao_prod",
        "mysql://test-user@127.0.0.1:3306/xchao_test",
      ]) {
        await expect(
          startWebCoordinatorProcess({
            databaseUrl: badDsn,
            hostBaseUrl: hostProc.baseUrl,
            caCertPem: tls.caCertPem,
            peerId,
            serviceToken,
            controllerToken,
            actorAssertionKey,
            trustedUserIds: [owner.userId],
            artifactCapabilities: ARTIFACT_CAPS,
            allowedSignatures: [owner.signature],
          }),
        ).rejects.toThrow();
      }

      // 2. 启动受限协调器（绑定测试控制凭据、身份签名密钥与 trustedUserIds 白名单）
      webProc = await startWebCoordinatorProcess({
        databaseUrl: LOOPBACK_DATABASE_URL!,
        hostBaseUrl: hostProc.baseUrl,
        caCertPem: tls.caCertPem,
        peerId,
        serviceToken,
        controllerToken,
        actorAssertionKey,
        trustedUserIds: [owner.userId],
        artifactCapabilities: ARTIFACT_CAPS,
        allowedSignatures: [owner.signature],
      });

      const validPayload = Buffer.from(
        JSON.stringify({
          protocol: STATE_DELTA_V2_PROTOCOL,
          saveId: owner.saveId,
          requestKey: randomUUID(),
        }),
        "utf8",
      );

      // 2a. 缺少或错误测试调用方凭据 -> 401
      const noCred = await 直发协调器Http({
        baseUrl: webProc.baseUrl,
        method: "POST",
        pathname: "/v2/web/status",
        headers: {
          "x-xchao-trusted-user-id": owner.userId,
          "content-type": "application/json; charset=utf-8",
          "content-length": String(validPayload.byteLength),
        },
        rawBody: validPayload,
      });
      expect(noCred.status).toBe(401);
      expect(noCred.body.error).toMatchObject({ code: "UNAUTHORIZED" });

      const wrongCred = await 直发协调器Http({
        baseUrl: webProc.baseUrl,
        method: "POST",
        pathname: "/v2/web/status",
        headers: {
          ...签发控制身份头("POST", "/v2/web/status", owner.userId),
          authorization: ["Bear", "er ", generateOpaqueCredential()].join(""),
          "content-type": "application/json; charset=utf-8",
          "content-length": String(validPayload.byteLength),
        },
        rawBody: validPayload,
      });
      expect(wrongCred.status).toBe(401);
      expect(wrongCred.body.error).toMatchObject({ code: "UNAUTHORIZED" });

      // 2b. 仅带调用凭据但直接伪造普通头、篡改身份或使用不在受信名单内的用户 -> 401
      const forgedPlainHeader = await 直发协调器Http({
        baseUrl: webProc.baseUrl,
        method: "POST",
        pathname: "/v2/web/status",
        headers: {
          authorization: ["Bear", "er ", controllerToken].join(""),
          "x-xchao-trusted-user-id": owner.userId,
          "content-type": "application/json; charset=utf-8",
          "content-length": String(validPayload.byteLength),
        },
        rawBody: validPayload,
      });
      expect(forgedPlainHeader.status).toBe(401);

      const mismatchedActor = await 直发协调器Http({
        baseUrl: webProc.baseUrl,
        method: "POST",
        pathname: "/v2/web/status",
        headers: {
          ...签发控制身份头("POST", "/v2/web/status", owner.userId),
          "x-xchao-trusted-user-id": other.userId,
          "content-type": "application/json; charset=utf-8",
          "content-length": String(validPayload.byteLength),
        },
        rawBody: validPayload,
      });
      expect(mismatchedActor.status).toBe(401);

      const unlistedUser = await 直发协调器Http({
        baseUrl: webProc.baseUrl,
        method: "POST",
        pathname: "/v2/web/status",
        headers: {
          ...签发控制身份头("POST", "/v2/web/status", other.userId),
          "content-type": "application/json; charset=utf-8",
          "content-length": String(validPayload.byteLength),
        },
        rawBody: validPayload,
      });
      expect(unlistedUser.status).toBe(401);

      // 2c. 合法控制方请求，但未压缩 JSON 正文恰好达到 3,000,000 B -> 413 LIMIT_EXCEEDED
      const prefix = JSON.stringify({
        protocol: STATE_DELTA_V2_PROTOCOL,
        saveId: owner.saveId,
        requestKey: randomUUID(),
        pad: "",
      });
      const padNeed = STATE_DELTA_V2_LIMITS.httpJsonBodyBytesExclusive - Buffer.byteLength(prefix, "utf8");
      const exactLimitBuf = Buffer.from(prefix.replace('"pad":""', `"pad":"${"a".repeat(padNeed)}"`), "utf8");
      expect(exactLimitBuf.byteLength).toBe(STATE_DELTA_V2_LIMITS.httpJsonBodyBytesExclusive);

      const oversizeRes = await 直发协调器Http({
        baseUrl: webProc.baseUrl,
        method: "POST",
        pathname: "/v2/web/status",
        headers: {
          ...签发控制身份头("POST", "/v2/web/status", owner.userId),
          "content-type": "application/json; charset=utf-8",
          "content-length": String(exactLimitBuf.byteLength),
        },
        rawBody: exactLimitBuf,
      });
      expect(oversizeRes.status).toBe(413);
      expect(oversizeRes.body.error).toMatchObject({ code: "LIMIT_EXCEEDED" });

      expect((await hostProc.getStats()).hostSpawnCount).toBe(0);
      const rawLogs = `${hostProc.getRawLogs()}\n${webProc.getRawLogs()}`;
      expect(rawLogs).not.toContain(controllerToken);
      expect(rawLogs).not.toContain(actorAssertionKey);
      expect(rawLogs).not.toContain(LOOPBACK_DATABASE_URL!);
    } finally {
      await webProc?.close();
      await hostProc.close();
    }
  });

  it("A3 回归：异步收包与启动等待期间凭据到期或被下一代撤销时零分片写入与零启动，保留合法同代单次执行", async () => {
    const tls = generateEphemeralLoopbackTlsMaterial();
    const peerId = `web-peer-${randomUUID()}`;
    const serviceToken = generateOpaqueCredential();
    const serviceTokenSha256 = sha256Hex(Buffer.from(serviceToken, "utf8"));
    const authHeader = ["Bear", "er ", serviceToken].join("");

    const manifestEntries = Object.keys(synthFixture.files)
      .sort((a, b) => Buffer.compare(Buffer.from(a), Buffer.from(b)))
      .map((relPath) => ({
        path: relPath,
        byteLength: synthFixture.files[relPath]!.byteLength,
        sha256: sha256Hex(synthFixture.files[relPath]!),
      }));
    const manifestSha = sha256Hex(encodeStateDeltaV2Manifest(manifestEntries));
    const packed = encodeStateDeltaV2SealedPayload(synthFixture.files);
    const split = splitStateDeltaV2Body(packed);
    expect(split.chunks.length).toBeGreaterThanOrEqual(1);

    const openSlowTlsRequest = (params: {
      baseUrl: string;
      method: string;
      pathname: string;
      headers: Record<string, string>;
      bodyJson: unknown;
    }) => {
      const encoded = Buffer.from(JSON.stringify(params.bodyJson), "utf8");
      const splitOffset = Math.max(8, Math.floor(encoded.byteLength / 2));
      const firstHalf = encoded.subarray(0, splitOffset);
      const secondHalf = encoded.subarray(splitOffset);
      let resolveResp!: (v: { status: number; body: Record<string, unknown> }) => void;
      let rejectResp!: (err: Error) => void;
      const responsePromise = new Promise<{ status: number; body: Record<string, unknown> }>((resolve, reject) => {
        resolveResp = resolve;
        rejectResp = reject;
      });
      const req = https.request(
        `${params.baseUrl}${params.pathname}`,
        {
          method: params.method,
          ca: tls.caCertPem,
          rejectUnauthorized: true,
          headers: {
            ...params.headers,
            "content-type": "application/json; charset=utf-8",
            "content-length": String(encoded.byteLength),
          },
        },
        (res) => {
          const chunks: Buffer[] = [];
          res.on("data", (c: Buffer) => chunks.push(c));
          res.on("end", () => {
            try {
              resolveResp({
                status: res.statusCode ?? 0,
                body: JSON.parse(Buffer.concat(chunks).toString("utf8")) as Record<string, unknown>,
              });
            } catch (e) {
              rejectResp(e as Error);
            }
          });
        },
      );
      req.on("error", rejectResp);
      req.write(firstHalf);
      return {
        finish: () => {
          req.end(secondHalf);
          return responsePromise;
        },
      };
    };

    // 第一段：双 OS 进程验证异步上传收包与异步执行收包期间发生 TTL 到期或换代撤销
    const hostProc = await startReadOnlyStatusHostProcess({
      tls: { serverCertPem: tls.serverCertPem, serverKeyPem: tls.serverKeyPem },
      peerId,
      serviceTokenSha256,
      allowedArtifactIds: [DEFAULT_ARTIFACT_ID],
      artifactCapabilities: ARTIFACT_CAPS,
      pythonBin: PYTHON_BIN,
      opTokenTtlMs: 2_000,
      maxAttemptMs: 10_000,
    });

    try {
      const userId = randomUUID();
      const saveId = randomUUID();

      // 1a. 上传分片进入异步 readBoundedJsonBody 等待期间：推进宿主时钟超 opTokenTtlMs -> 401 且零分片写入
      const sessionTtl = randomUUID();
      const createTtl = await 直发Https请求({
        baseUrl: hostProc.baseUrl,
        caCertPem: tls.caCertPem,
        method: "POST",
        pathname: "/v2/host/jobs",
        headers: { "x-xchao-peer-id": peerId, authorization: authHeader },
        body: {
          protocol: STATE_DELTA_V2_PROTOCOL,
          capability: STATE_DELTA_V2_STATUS_CAPABILITY,
          sessionId: sessionTtl,
          userId,
          saveId,
          sealedVersion: "0",
          generation: 1,
          artifactId: DEFAULT_ARTIFACT_ID,
          inputChunkCount: split.chunks.length,
          inputManifestSha256: manifestSha,
          inputManifest: manifestEntries,
        },
      });
      expect(createTtl.status).toBe(200);
      const jobTtl = String(createTtl.body.jobId);
      const tokensTtl = createTtl.body.tokens as { inputUpload: string; execute: string };
      const ctxTtl = {
        "x-xchao-session-id": sessionTtl,
        "x-xchao-user-id": userId,
        "x-xchao-save-id": saveId,
        "x-xchao-sealed-version": "0",
        "x-xchao-artifact-id": DEFAULT_ARTIFACT_ID,
        "x-xchao-generation": "1",
      };

      const waitInputTtl = hostProc.waitForActiveBodyRead("input");
      const slowPutTtl = openSlowTlsRequest({
        baseUrl: hostProc.baseUrl,
        method: "PUT",
        pathname: `/v2/host/jobs/${jobTtl}/input/0`,
        headers: { ...ctxTtl, authorization: ["Bear", "er ", tokensTtl.inputUpload].join("") },
        bodyJson: {
          protocol: STATE_DELTA_V2_PROTOCOL,
          index: 0,
          byteLength: split.chunks[0]!.rawLength,
          sha256: split.chunks[0]!.sha256,
          bodyBase64: split.chunks[0]!.data.toString("base64"),
        },
      });
      await waitInputTtl;
      await hostProc.advanceClockMs(2_500);
      const putTtlRes = await slowPutTtl.finish();
      expect(putTtlRes.status).toBe(401);
      expect(putTtlRes.body.error).toMatchObject({ code: "UNAUTHORIZED" });
      expect(await hostProc.getJobInputChunkCount(jobTtl)).toBe(0);

      // 1b. 上传分片进入异步收包等待期间：被下一代（generation 2）撤销 -> 409 GENERATION_CONFLICT 且零分片写入
      const sessionSup = randomUUID();
      const createGen1 = await 直发Https请求({
        baseUrl: hostProc.baseUrl,
        caCertPem: tls.caCertPem,
        method: "POST",
        pathname: "/v2/host/jobs",
        headers: { "x-xchao-peer-id": peerId, authorization: authHeader },
        body: {
          protocol: STATE_DELTA_V2_PROTOCOL,
          capability: STATE_DELTA_V2_STATUS_CAPABILITY,
          sessionId: sessionSup,
          userId,
          saveId,
          sealedVersion: "0",
          generation: 1,
          artifactId: DEFAULT_ARTIFACT_ID,
          inputChunkCount: split.chunks.length,
          inputManifestSha256: manifestSha,
          inputManifest: manifestEntries,
        },
      });
      expect(createGen1.status).toBe(200);
      const jobGen1 = String(createGen1.body.jobId);
      const tokensGen1 = createGen1.body.tokens as { inputUpload: string; execute: string };
      const ctxGen1 = {
        "x-xchao-session-id": sessionSup,
        "x-xchao-user-id": userId,
        "x-xchao-save-id": saveId,
        "x-xchao-sealed-version": "0",
        "x-xchao-artifact-id": DEFAULT_ARTIFACT_ID,
        "x-xchao-generation": "1",
      };

      const waitInputSup = hostProc.waitForActiveBodyRead("input");
      const slowPutSup = openSlowTlsRequest({
        baseUrl: hostProc.baseUrl,
        method: "PUT",
        pathname: `/v2/host/jobs/${jobGen1}/input/0`,
        headers: { ...ctxGen1, authorization: ["Bear", "er ", tokensGen1.inputUpload].join("") },
        bodyJson: {
          protocol: STATE_DELTA_V2_PROTOCOL,
          index: 0,
          byteLength: split.chunks[0]!.rawLength,
          sha256: split.chunks[0]!.sha256,
          bodyBase64: split.chunks[0]!.data.toString("base64"),
        },
      });
      await waitInputSup;
      const createGen2 = await 直发Https请求({
        baseUrl: hostProc.baseUrl,
        caCertPem: tls.caCertPem,
        method: "POST",
        pathname: "/v2/host/jobs",
        headers: { "x-xchao-peer-id": peerId, authorization: authHeader },
        body: {
          protocol: STATE_DELTA_V2_PROTOCOL,
          capability: STATE_DELTA_V2_STATUS_CAPABILITY,
          sessionId: sessionSup,
          userId,
          saveId,
          sealedVersion: "0",
          generation: 2,
          artifactId: DEFAULT_ARTIFACT_ID,
          inputChunkCount: split.chunks.length,
          inputManifestSha256: manifestSha,
          inputManifest: manifestEntries,
        },
      });
      expect(createGen2.status).toBe(200);
      const putSupRes = await slowPutSup.finish();
      expect(putSupRes.status).toBe(409);
      expect(putSupRes.body.error).toMatchObject({ code: "GENERATION_CONFLICT" });
      expect(await hostProc.getJobInputChunkCount(jobGen1)).toBe(0);

      // 1c. execute 请求进入异步收包等待期间被下一代撤销 -> 409 GENERATION_CONFLICT 且零宿主启动
      const sessionExec = randomUUID();
      const createExecGen1 = await 直发Https请求({
        baseUrl: hostProc.baseUrl,
        caCertPem: tls.caCertPem,
        method: "POST",
        pathname: "/v2/host/jobs",
        headers: { "x-xchao-peer-id": peerId, authorization: authHeader },
        body: {
          protocol: STATE_DELTA_V2_PROTOCOL,
          capability: STATE_DELTA_V2_STATUS_CAPABILITY,
          sessionId: sessionExec,
          userId,
          saveId,
          sealedVersion: "0",
          generation: 1,
          artifactId: DEFAULT_ARTIFACT_ID,
          inputChunkCount: split.chunks.length,
          inputManifestSha256: manifestSha,
          inputManifest: manifestEntries,
        },
      });
      expect(createExecGen1.status).toBe(200);
      const jobExecGen1 = String(createExecGen1.body.jobId);
      const tokensExecGen1 = createExecGen1.body.tokens as { inputUpload: string; execute: string };
      const ctxExecGen1 = {
        "x-xchao-session-id": sessionExec,
        "x-xchao-user-id": userId,
        "x-xchao-save-id": saveId,
        "x-xchao-sealed-version": "0",
        "x-xchao-artifact-id": DEFAULT_ARTIFACT_ID,
        "x-xchao-generation": "1",
      };
      for (const chunk of split.chunks) {
        const putOk = await 直发Https请求({
          baseUrl: hostProc.baseUrl,
          caCertPem: tls.caCertPem,
          method: "PUT",
          pathname: `/v2/host/jobs/${jobExecGen1}/input/${chunk.index}`,
          headers: { ...ctxExecGen1, authorization: ["Bear", "er ", tokensExecGen1.inputUpload].join("") },
          body: {
            protocol: STATE_DELTA_V2_PROTOCOL,
            index: chunk.index,
            byteLength: chunk.rawLength,
            sha256: chunk.sha256,
            bodyBase64: chunk.data.toString("base64"),
          },
        });
        expect(putOk.status).toBe(200);
      }

      const waitExecSup = hostProc.waitForActiveBodyRead("execute");
      const slowExecSup = openSlowTlsRequest({
        baseUrl: hostProc.baseUrl,
        method: "POST",
        pathname: `/v2/host/jobs/${jobExecGen1}/execute`,
        headers: { ...ctxExecGen1, authorization: ["Bear", "er ", tokensExecGen1.execute].join("") },
        bodyJson: { protocol: STATE_DELTA_V2_PROTOCOL, timeoutMs: 8_000 },
      });
      await waitExecSup;
      const createExecGen2 = await 直发Https请求({
        baseUrl: hostProc.baseUrl,
        caCertPem: tls.caCertPem,
        method: "POST",
        pathname: "/v2/host/jobs",
        headers: { "x-xchao-peer-id": peerId, authorization: authHeader },
        body: {
          protocol: STATE_DELTA_V2_PROTOCOL,
          capability: STATE_DELTA_V2_STATUS_CAPABILITY,
          sessionId: sessionExec,
          userId,
          saveId,
          sealedVersion: "0",
          generation: 2,
          artifactId: DEFAULT_ARTIFACT_ID,
          inputChunkCount: split.chunks.length,
          inputManifestSha256: manifestSha,
          inputManifest: manifestEntries,
        },
      });
      expect(createExecGen2.status).toBe(200);
      const execSupRes = await slowExecSup.finish();
      expect(execSupRes.status).toBe(409);
      expect(execSupRes.body.error).toMatchObject({ code: "GENERATION_CONFLICT" });
      expect((await hostProc.getStats()).hostSpawnCount).toBe(0);
    } finally {
      await hostProc.close();
    }

    // 第二段：启动子进程前（onBeforeHostSpawn）异步等待期间发生换代撤销 -> 409 且零启动；正常同代并发仍单次执行
    let beforeSpawnTrigger: (() => Promise<void>) | undefined;
    const directHost = await startAuthenticatedReadOnlyStatusHost({
      tls: { serverCertPem: tls.serverCertPem, serverKeyPem: tls.serverKeyPem },
      peerId,
      serviceTokenSha256,
      allowedArtifactIds: [DEFAULT_ARTIFACT_ID],
      artifactCapabilities: ARTIFACT_CAPS,
      pythonBin: PYTHON_BIN,
      faults: {
        onBeforeHostSpawn: async () => {
          if (beforeSpawnTrigger) await beforeSpawnTrigger();
        },
      },
    });
    try {
      const userId = randomUUID();
      const saveId = randomUUID();
      const sessionPreSpawn = randomUUID();
      const c1 = await 直发Https请求({
        baseUrl: directHost.baseUrl,
        caCertPem: tls.caCertPem,
        method: "POST",
        pathname: "/v2/host/jobs",
        headers: { "x-xchao-peer-id": peerId, authorization: authHeader },
        body: {
          protocol: STATE_DELTA_V2_PROTOCOL,
          capability: STATE_DELTA_V2_STATUS_CAPABILITY,
          sessionId: sessionPreSpawn,
          userId,
          saveId,
          sealedVersion: "0",
          generation: 1,
          artifactId: DEFAULT_ARTIFACT_ID,
          inputChunkCount: split.chunks.length,
          inputManifestSha256: manifestSha,
          inputManifest: manifestEntries,
        },
      });
      expect(c1.status).toBe(200);
      const jobPre = String(c1.body.jobId);
      const tokPre = c1.body.tokens as { inputUpload: string; execute: string };
      const ctxPre = {
        "x-xchao-session-id": sessionPreSpawn,
        "x-xchao-user-id": userId,
        "x-xchao-save-id": saveId,
        "x-xchao-sealed-version": "0",
        "x-xchao-artifact-id": DEFAULT_ARTIFACT_ID,
        "x-xchao-generation": "1",
      };
      for (const chunk of split.chunks) {
        const putOk = await 直发Https请求({
          baseUrl: directHost.baseUrl,
          caCertPem: tls.caCertPem,
          method: "PUT",
          pathname: `/v2/host/jobs/${jobPre}/input/${chunk.index}`,
          headers: { ...ctxPre, authorization: ["Bear", "er ", tokPre.inputUpload].join("") },
          body: {
            protocol: STATE_DELTA_V2_PROTOCOL,
            index: chunk.index,
            byteLength: chunk.rawLength,
            sha256: chunk.sha256,
            bodyBase64: chunk.data.toString("base64"),
          },
        });
        expect(putOk.status).toBe(200);
      }

      beforeSpawnTrigger = async () => {
        await 直发Https请求({
          baseUrl: directHost.baseUrl,
          caCertPem: tls.caCertPem,
          method: "POST",
          pathname: "/v2/host/jobs",
          headers: { "x-xchao-peer-id": peerId, authorization: authHeader },
          body: {
            protocol: STATE_DELTA_V2_PROTOCOL,
            capability: STATE_DELTA_V2_STATUS_CAPABILITY,
            sessionId: sessionPreSpawn,
            userId,
            saveId,
            sealedVersion: "0",
            generation: 2,
            artifactId: DEFAULT_ARTIFACT_ID,
            inputChunkCount: split.chunks.length,
            inputManifestSha256: manifestSha,
            inputManifest: manifestEntries,
          },
        });
      };

      const preSpawnRejected = await 直发Https请求({
        baseUrl: directHost.baseUrl,
        caCertPem: tls.caCertPem,
        method: "POST",
        pathname: `/v2/host/jobs/${jobPre}/execute`,
        headers: { ...ctxPre, authorization: ["Bear", "er ", tokPre.execute].join("") },
        body: { protocol: STATE_DELTA_V2_PROTOCOL, timeoutMs: 8_000 },
      });
      expect(preSpawnRejected.status).toBe(409);
      expect(preSpawnRejected.body.error).toMatchObject({ code: "GENERATION_CONFLICT" });
      expect(directHost.getStats().hostSpawnCount).toBe(0);

      // 验证合法同代并发请求仍保留单次执行与一致结果
      beforeSpawnTrigger = undefined;
      const sessionSingle = randomUUID();
      const cSingle = await 直发Https请求({
        baseUrl: directHost.baseUrl,
        caCertPem: tls.caCertPem,
        method: "POST",
        pathname: "/v2/host/jobs",
        headers: { "x-xchao-peer-id": peerId, authorization: authHeader },
        body: {
          protocol: STATE_DELTA_V2_PROTOCOL,
          capability: STATE_DELTA_V2_STATUS_CAPABILITY,
          sessionId: sessionSingle,
          userId,
          saveId,
          sealedVersion: "0",
          generation: 1,
          artifactId: DEFAULT_ARTIFACT_ID,
          inputChunkCount: split.chunks.length,
          inputManifestSha256: manifestSha,
          inputManifest: manifestEntries,
        },
      });
      expect(cSingle.status).toBe(200);
      const jobSingle = String(cSingle.body.jobId);
      const tokSingle = cSingle.body.tokens as { inputUpload: string; execute: string };
      const ctxSingle = {
        "x-xchao-session-id": sessionSingle,
        "x-xchao-user-id": userId,
        "x-xchao-save-id": saveId,
        "x-xchao-sealed-version": "0",
        "x-xchao-artifact-id": DEFAULT_ARTIFACT_ID,
        "x-xchao-generation": "1",
      };
      for (const chunk of split.chunks) {
        const putOk = await 直发Https请求({
          baseUrl: directHost.baseUrl,
          caCertPem: tls.caCertPem,
          method: "PUT",
          pathname: `/v2/host/jobs/${jobSingle}/input/${chunk.index}`,
          headers: { ...ctxSingle, authorization: ["Bear", "er ", tokSingle.inputUpload].join("") },
          body: {
            protocol: STATE_DELTA_V2_PROTOCOL,
            index: chunk.index,
            byteLength: chunk.rawLength,
            sha256: chunk.sha256,
            bodyBase64: chunk.data.toString("base64"),
          },
        });
        expect(putOk.status).toBe(200);
      }
      const [e1, e2] = await Promise.all([
        直发Https请求({
          baseUrl: directHost.baseUrl,
          caCertPem: tls.caCertPem,
          method: "POST",
          pathname: `/v2/host/jobs/${jobSingle}/execute`,
          headers: { ...ctxSingle, authorization: ["Bear", "er ", tokSingle.execute].join("") },
          body: { protocol: STATE_DELTA_V2_PROTOCOL, timeoutMs: 8_000 },
        }),
        直发Https请求({
          baseUrl: directHost.baseUrl,
          caCertPem: tls.caCertPem,
          method: "POST",
          pathname: `/v2/host/jobs/${jobSingle}/execute`,
          headers: { ...ctxSingle, authorization: ["Bear", "er ", tokSingle.execute].join("") },
          body: { protocol: STATE_DELTA_V2_PROTOCOL, timeoutMs: 8_000 },
        }),
      ]);
      expect(e1.status).toBe(200);
      expect(e2.status).toBe(200);
      expect(e2.body.stdoutBase64).toBe(e1.body.stdoutBase64);
      expect(Buffer.from(String(e1.body.stdoutBase64), "base64").toString("utf8")).toBe(synthFixture.directStdout);
      expect(directHost.getStats().hostSpawnCount).toBe(1);
    } finally {
      await directHost.close();
    }
  });

  it("A1b 回归：在途请求完成暂存并等待存档行锁期间撤销来源授权，提交拒绝 INVALID_BINDING/409、会话落 conflict 无结果、业务五表一致且宿主仍为 1 次", async () => {
    const { orm, sql: client } = 要求PG();
    const owner = await 建绑定存档();
    const beforeTables = await 采样业务五表(owner.saveId);
    const tls = generateEphemeralLoopbackTlsMaterial();
    const peerId = `web-peer-${randomUUID()}`;
    const serviceToken = generateOpaqueCredential();
    const serviceTokenSha256 = sha256Hex(Buffer.from(serviceToken, "utf8"));

    const hostProc = await startReadOnlyStatusHostProcess({
      tls: { serverCertPem: tls.serverCertPem, serverKeyPem: tls.serverKeyPem },
      peerId,
      serviceTokenSha256,
      allowedArtifactIds: [DEFAULT_ARTIFACT_ID],
      artifactCapabilities: ARTIFACT_CAPS,
      pythonBin: PYTHON_BIN,
    });
    let webProc: WebCoordinatorSubprocessHandle | null = null;
    let lockConn: Awaited<ReturnType<typeof client.reserve>> | null = null;
    let lockTxActive = false;

    try {
      webProc = await startWebCoordinatorProcess({
        databaseUrl: LOOPBACK_DATABASE_URL!,
        hostBaseUrl: hostProc.baseUrl,
        caCertPem: tls.caCertPem,
        peerId,
        serviceToken,
        artifactCapabilities: ARTIFACT_CAPS,
        allowedSignatures: [owner.signature],
      });

      const claimedWaiter = webProc.waitForPhase("claimed");
      const stagedWaiter = webProc.waitForPhase("staged");
      const requestKey = randomUUID();
      const execPromise = webProc.executeStatus(owner.userId, {
        protocol: STATE_DELTA_V2_PROTOCOL,
        saveId: owner.saveId,
        requestKey,
      });

      // 1. 认领后用独立真 PG 连接锁住存档行，不影响宿主运行与暂存推进
      await claimedWaiter;
      lockConn = await client.reserve();
      await lockConn.unsafe("begin");
      lockTxActive = true;
      await lockConn.unsafe("select id from public.save where id = $1::uuid for update", [owner.saveId]);

      // 2. 等待在途请求完成暂存并堵在 finalize 存档行锁前，经受信控制通道撤销来源授权并等待确认
      const stagedInfo = await stagedWaiter;
      await webProc.setAllowedSignatures(null);

      // 3. 释放存档行锁让 finalize 进入 verifyBindingInLock
      await lockConn.unsafe("commit");
      lockTxActive = false;
      lockConn.release();
      lockConn = null;

      await expect(execPromise).rejects.toMatchObject({
        code: "INVALID_BINDING",
        status: 409,
      });

      const [sessionRow] = await orm
        .select()
        .from(schema.stateDeltaV2Session)
        .where(eq(schema.stateDeltaV2Session.id, stagedInfo.sessionId));
      expect(sessionRow).toMatchObject({
        id: stagedInfo.sessionId,
        status: "conflict",
        resultSummary: null,
        retryable: false,
      });

      const sessionView = await webProc.getSession(owner.userId, stagedInfo.sessionId);
      expect(sessionView.status).toBe("conflict");
      expect(sessionView.result).toBeNull();

      expect(await 采样业务五表(owner.saveId)).toBe(beforeTables);
      expect((await hostProc.getStats()).hostSpawnCount).toBe(1);
    } finally {
      if (lockConn) {
        try {
          if (lockTxActive) {
            await lockConn.unsafe("rollback");
          }
        } catch {
          // 忽略测试清理异常
        } finally {
          lockConn.release();
        }
      }
      await webProc?.close();
      await hostProc.close();
    }
  });
});
