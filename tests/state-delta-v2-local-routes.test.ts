import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";

import { eq } from "drizzle-orm";
import { drizzle } from "drizzle-orm/postgres-js";
import postgres, { type Sql } from "postgres";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";

import { SESSION_COOKIE, signSession } from "@/auth/session";
import { DEFAULT_USER_EMAIL, DEFAULT_USER_ID } from "@/auth/user";
import * as dbModule from "@/db";
import * as schema from "@/db/schema";
import { engineChildEnv } from "@/engine-client/child-env";
import {
  startReadOnlyStatusHostProcess,
  type ReadOnlyHostSubprocessHandle,
} from "@/engine-client/v2/cross-process";
import * as hostAuthModule from "@/engine-client/v2/host-auth";
import {
  generateEphemeralLoopbackTlsMaterial,
  generateOpaqueCredential,
} from "@/engine-client/v2/host-auth";
import {
  createLocalProvenanceVerifier,
  readBoundedV2JsonBody,
  resolveLocalReadOnlyRouteConfig,
  toPublicV2ErrorResponse,
} from "@/engine-client/v2/local-route-runtime";
import { assertLoopbackTestDatabaseUrl } from "@/engine-client/v2/local-test-adapter";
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
import { cleanExpiredStateDeltaV2Staging } from "@/engine-client/v2/staging";
import { createSystemInitBinding } from "@/lib/versioning/binding";
import { getEngineManifest, resolveArtifactExecution } from "@/lib/versioning/manifest";
import type { VersionBindingRecord } from "@/lib/versioning/schema";
import { POST as statusPostHandler } from "@/app/api/saves/[id]/status/route";
import { GET as sessionGetHandler } from "@/app/api/status-sessions/[sessionId]/route";
import { POST as sessionRetryHandler } from "@/app/api/status-sessions/[sessionId]/retry/route";
import * as currentUserModule from "@/auth/current-user";

import {
  getFreeLoopbackPort,
  loginViaRealNextLogin,
  startLocalNextServer,
  verifyNextRouteFixtureStatus,
  writeProvenanceFileAtomic,
  type LocalNextServerHandle,
} from "./state-delta-v2-next-driver";

const DATABASE_URL = process.env.TEST_DATABASE_URL;
const LOOPBACK_DATABASE_URL = DATABASE_URL ? assertLoopbackTestDatabaseUrl(DATABASE_URL) : undefined;
const PYTHON_BIN = process.env.XCHAO_PYTHON_BIN || process.env.PYTHON_BIN || "python3";
const FROZEN_ARTIFACT_ID = "v1.5-j1-aa0f6fa";

const PG描述 = LOOPBACK_DATABASE_URL ? describe : describe.skip;

let sqlClient: Sql | undefined;
let orm: ReturnType<typeof drizzle<typeof schema>> | undefined;
let synthFixture: { files: Record<string, Buffer>; directStdout: string };
const createdUserIds: string[] = [];
const createdSaveIds: string[] = [];

function 要求PG(): { sql: Sql; db: NonNullable<typeof orm> } {
  if (!sqlClient || !orm) throw new Error("本地隔离 PostgreSQL 尚未就绪");
  return { sql: sqlClient, db: orm };
}

function 拆分SQL(source: string): string[] {
  return source
    .split(/-->\s*statement-breakpoint/)
    .map((part) => part.trim())
    .filter(Boolean);
}

function 构建合成只读夹具(): { files: Record<string, Buffer>; directStdout: string } {
  const manifest = getEngineManifest();
  const resolved = resolveArtifactExecution(FROZEN_ARTIFACT_ID, process.cwd(), manifest);
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "xchao-v2-routes-synth-"));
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
      throw new Error(`基准直跑 status 失败：${statusProc.stderr}`);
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

async function 建隔离存档(options: {
  userId?: string;
  withBinding?: boolean;
  artifactId?: string;
} = {}): Promise<{
  userId: string;
  saveId: string;
  signature: string;
  binding: VersionBindingRecord | null;
  bindingBytes: Buffer | null;
}> {
  const { sql, db } = 要求PG();
  const userId = options.userId ?? DEFAULT_USER_ID;
  const saveId = randomUUID();
  const artifactId = options.artifactId ?? FROZEN_ARTIFACT_ID;
  const manifest = getEngineManifest();
  const resolved = resolveArtifactExecution(artifactId, process.cwd(), manifest);

  if (userId === DEFAULT_USER_ID) {
    await sql.unsafe(
      "insert into public.app_user (id,email,role,allowed) values ($1,$2,'admin',true) on conflict (id) do nothing",
      [DEFAULT_USER_ID, DEFAULT_USER_EMAIL],
    );
  } else {
    createdUserIds.push(userId);
    await sql.unsafe(
      "insert into public.app_user (id,email,role,allowed) values ($1,$2,'player',true)",
      [userId, `v2-route-user-${userId}@example.test`],
    );
  }
  createdSaveIds.push(saveId);
  await sql.unsafe(
    "insert into public.save (id,user_id,name,rules_version,version) values ($1,$2,'V2本机路由测试档',$3,0)",
    [saveId, userId, artifactId],
  );

  const worldBytes = synthFixture.files["world.json"]!;
  const worldText = worldBytes.toString("utf8");
  let binding: VersionBindingRecord | null = null;
  let bindingBytes: Buffer | null = null;
  let signature = "";
  if (options.withBinding !== false) {
    binding = createSystemInitBinding({
      saveId,
      userId,
      saveVersion: 0,
      worldBytes,
      npzBytes: synthFixture.files["abm_state.npz"] ?? null,
      artifact: resolved.artifact,
    });
    bindingBytes = Buffer.from(JSON.stringify(binding), "utf8");
    signature = binding.signature!;
  }

  const allFiles: Record<string, Buffer> = {
    ...synthFixture.files,
    ...(bindingBytes ? { "system/version_binding.json": bindingBytes } : {}),
  };
  for (const [relPath, content] of Object.entries(allFiles)) {
    await db.insert(schema.saveFile).values({
      saveId,
      path: relPath,
      content,
      size: content.byteLength,
      sha256: sha256Hex(content),
    });
  }
  await db.insert(schema.worldState).values({
    saveId,
    turn: 0,
    dateLabel: "崇祯元年正月上旬",
    worldText,
    worldJson: JSON.parse(worldText),
  });

  return { userId, saveId, signature, binding, bindingBytes };
}

async function 采样业务五表(saveId: string): Promise<string> {
  const { sql } = 要求PG();
  const saveRows = await sql`select id, user_id, version, rules_version, updated_at from public.save where id = ${saveId}::uuid`;
  const fileRows = await sql`select path, size, sha256 from public.save_file where save_id = ${saveId}::uuid order by path`;
  const wsRows = await sql`select turn, date_label, md5(world_text) as world_md5, updated_at from public.world_state where save_id = ${saveId}::uuid`;
  const evRows = await sql`select count(*)::int as c from public.event_log where save_id = ${saveId}::uuid`;
  const trRows = await sql`select count(*)::int as c from public.tick_run where save_id = ${saveId}::uuid`;
  return JSON.stringify({ saveRows, fileRows, wsRows, evRows, trRows });
}

describe("state_delta_v2 本机只读路由闸门与收包/鉴权单测（不依赖 PG）", () => {
  const savedEnv = { ...process.env };
  let tempDir = "";

  afterEach(() => {
    vi.restoreAllMocks();
    for (const key of Object.keys(process.env)) {
      if (!(key in savedEnv)) {
        delete process.env[key];
      }
    }
    Object.assign(process.env, savedEnv);
    if (tempDir && fs.existsSync(tempDir)) {
      fs.rmSync(tempDir, { recursive: true, force: true });
      tempDir = "";
    }
  });

  function 准备完备本机环境(): { provenanceFile: string; certFile: string } {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "xchao-v2-gate-unit-"));
    const certFile = path.join(tempDir, "ca.pem");
    const provenanceFile = path.join(tempDir, "provenance.json");
    const tls = generateEphemeralLoopbackTlsMaterial();
    fs.writeFileSync(certFile, tls.caCertPem, "utf8");
    writeProvenanceFileAtomic(provenanceFile, []);

    delete process.env.VERCEL;
    delete process.env.VERCEL_ENV;
    delete process.env.VERCEL_URL;
    delete process.env.VERCEL_PROJECT_ID;
    delete process.env.VERCEL_GIT_COMMIT_SHA;
    delete process.env.NEXT_PUBLIC_VERCEL_ENV;
    delete process.env.PGHOST;
    delete process.env.PGHOSTADDR;
    delete process.env.PGPORT;
    delete process.env.PGDATABASE;
    delete process.env.PGOPTIONS;
    delete process.env.PGTARGETSESSIONATTRS;
    delete process.env.PGSERVICE;
    delete process.env.PGSERVICEFILE;
    delete process.env.PGPASSFILE;

    delete process.env.V2_PROVENANCE_KEY_ID;
    delete process.env.V2_PROVENANCE_SECRET;
    delete process.env.V2_PROVENANCE_PREV_KEY_ID;
    delete process.env.V2_PROVENANCE_PREV_SECRET;

    vi.stubEnv("NODE_ENV", "development");
    process.env.XCHAO_V2_LOCAL_STATUS_ROUTES = "1";
    process.env.APP_PASSWORD = "unit-local-password";
    process.env.APP_SECRET = "unit-local-secret-at-least-32-chars";
    process.env.DATABASE_URL = "postgres://postgres:postgres@127.0.0.1:5432/xchao_test";
    process.env.XCHAO_V2_LOCAL_HOST_BASE_URL = "https://127.0.0.1:44443";
    process.env.XCHAO_V2_LOCAL_HOST_PEER_ID = "unit-peer";
    process.env.XCHAO_V2_LOCAL_HOST_SERVICE_TOKEN = "unit-service-token";
    process.env.XCHAO_V2_LOCAL_HOST_CA_CERT_FILE = certFile;
    process.env.V2_PROVENANCE_KEY_ID = "unit-k1";
    process.env.V2_PROVENANCE_SECRET = "unit-provenance-secret-at-least-32-bytes";
    return { provenanceFile, certFile };
  }

  it("开关关闭、配置不完整或处于生产/预览运行态时，三条路由均在读体/接库/造宿主前返回 404", async () => {
    const getDbSpy = vi.spyOn(dbModule, "getDb");
    const transportSpy = vi.spyOn(hostAuthModule, "createAuthenticatedTlsReadOnlyStatusTransport");
    vi.spyOn(currentUserModule, "getCurrentUser").mockResolvedValue({
      id: DEFAULT_USER_ID,
      email: DEFAULT_USER_EMAIL,
      displayName: "皇上",
      role: "admin",
    });

    const 断言全部404零接触 = async () => {
      const saveId = randomUUID();
      const sessionId = randomUUID();
      const postReq = new Request(`http://127.0.0.1:3000/api/saves/${saveId}/status`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ protocol: STATE_DELTA_V2_PROTOCOL, saveId, requestKey: randomUUID() }),
      });
      const retryReq = new Request(`http://127.0.0.1:3000/api/status-sessions/${sessionId}/retry`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ protocol: STATE_DELTA_V2_PROTOCOL, expectedGeneration: 1 }),
      });
      const getReq = new Request(`http://127.0.0.1:3000/api/status-sessions/${sessionId}`, { method: "GET" });

      const r1 = await statusPostHandler(postReq, { params: Promise.resolve({ id: saveId }) });
      const r2 = await sessionGetHandler(getReq, { params: Promise.resolve({ sessionId }) });
      const r3 = await sessionRetryHandler(retryReq, { params: Promise.resolve({ sessionId }) });

      expect(r1.status).toBe(404);
      expect(r2.status).toBe(404);
      expect(r3.status).toBe(404);
      expect(postReq.bodyUsed).toBe(false);
      expect(retryReq.bodyUsed).toBe(false);
      expect(getDbSpy).not.toHaveBeenCalled();
      expect(transportSpy).not.toHaveBeenCalled();
    };

    // 1. 开关关闭
    准备完备本机环境();
    process.env.XCHAO_V2_LOCAL_STATUS_ROUTES = "0";
    expect(resolveLocalReadOnlyRouteConfig()).toBeNull();
    await 断言全部404零接触();

    // 2. 缺口令 / 非测试库 / 公网宿主地址 / 缺来源主密钥 / 备主重名冲突
    delete process.env.APP_PASSWORD;
    process.env.XCHAO_V2_LOCAL_STATUS_ROUTES = "1";
    await 断言全部404零接触();

    准备完备本机环境();
    process.env.DATABASE_URL = "postgres://db.neon.tech/neondb";
    await 断言全部404零接触();

    准备完备本机环境();
    process.env.XCHAO_V2_LOCAL_HOST_BASE_URL = "https://xchao-engine.vercel.app";
    await 断言全部404零接触();

    准备完备本机环境();
    delete process.env.V2_PROVENANCE_SECRET;
    await 断言全部404零接触();

    准备完备本机环境();
    process.env.V2_PROVENANCE_PREV_KEY_ID = "unit-k1";
    process.env.V2_PROVENANCE_PREV_SECRET = "unit-prev-secret-at-least-32-bytes";
    await 断言全部404零接触();

    // 3. 生产/预览部署运行态即使显式开了局部开关也必须 404
    准备完备本机环境();
    vi.stubEnv("NODE_ENV", "production");
    await 断言全部404零接触();

    准备完备本机环境();
    process.env.VERCEL = "1";
    await 断言全部404零接触();

    准备完备本机环境();
    process.env.VERCEL_ENV = "preview";
    await 断言全部404零接触();

    // 4. R1：连接串额外查询参数/多主机/编码路径/环境覆盖企图切换实际驱动目标时，必须在读体、接库和造宿主前 404
    const 恶意覆盖连接串 = [
      "postgres://postgres:postgres@127.0.0.1:5432/xchao200_guard_test?database=xchao200_review_shadow",
      "postgres://postgres:postgres@127.0.0.1:5432/xchao200_guard_test?dbname=xchao200_review_shadow",
      "postgres://postgres:postgres@127.0.0.1:5432/xchao200_guard_test?db=xchao200_review_shadow",
      "postgres://postgres:postgres@127.0.0.1:5432/xchao200_guard_test?Database=xchao200_review_shadow",
      "postgres://postgres:postgres@127.0.0.1:5432/xchao200_guard_test?options=-c%20default_transaction_read_only=off",
      "postgres://postgres:postgres@127.0.0.1:5432/xchao200_guard_test?host=/var/run/postgresql",
      "postgres://postgres:postgres@127.0.0.1:5432/xchao200_guard_test?target_session_attrs=standby",
      "postgres://postgres:postgres@127.0.0.1:5432/xchao200_guard_test?sslmode=disable&database=xchao200_review_shadow",
      "postgres://postgres:postgres@127.0.0.1:5432,127.0.0.1:5433/xchao200_guard_test",
      "postgres://postgres:postgres@127.0.0.1:5432/xchao%5ftest",
      "  postgres://postgres:postgres@127.0.0.1:5432/xchao_test  ",
      "postgres://postgres:postgres@127.0.0.1:5432/xchao_test#fragment",
    ];
    for (const dsn of 恶意覆盖连接串) {
      准备完备本机环境();
      process.env.DATABASE_URL = dsn;
      expect(resolveLocalReadOnlyRouteConfig()).toBeNull();
      await 断言全部404零接触();
    }

    准备完备本机环境();
    process.env.PGOPTIONS = "-c default_transaction_read_only=off";
    expect(resolveLocalReadOnlyRouteConfig()).toBeNull();
    await 断言全部404零接触();

    准备完备本机环境();
    process.env.PGTARGETSESSIONATTRS = "standby";
    expect(resolveLocalReadOnlyRouteConfig()).toBeNull();
    await 断言全部404零接触();

    准备完备本机环境();
    process.env.DATABASE_URL = "postgres://postgres:postgres@127.0.0.1/xchao_test";
    process.env.PGPORT = "5433";
    expect(resolveLocalReadOnlyRouteConfig()).toBeNull();
    await 断言全部404零接触();

    for (const [k, v] of [
      ["PGHOST", "db.prod.example.com"],
      ["PGDATABASE", "xchao200_review_shadow"],
      ["PGSERVICE", "prod_service"],
    ] as const) {
      准备完备本机环境();
      process.env[k] = v;
      expect(resolveLocalReadOnlyRouteConfig()).toBeNull();
      await 断言全部404零接触();
    }

    // 仅含安全传输参数的正常回环测试库连接串保持允许
    准备完备本机环境();
    process.env.DATABASE_URL = "postgres://postgres:postgres@127.0.0.1:5432/xchao_test?sslmode=disable";
    expect(resolveLocalReadOnlyRouteConfig()).not.toBeNull();
  });

  it("有界 JSON 读体、未授权 401、公开错误脱敏以及实时来源验证器均按冻结契约执行", async () => {
    const getDbSpy = vi.spyOn(dbModule, "getDb");
    vi.spyOn(currentUserModule, "getCurrentUser").mockResolvedValueOnce(null);
    const saveId = randomUUID();
    const unauthRes = await statusPostHandler(
      new Request(`http://127.0.0.1:3000/api/saves/${saveId}/status`, { method: "POST" }),
      { params: Promise.resolve({ id: saveId }) },
    );
    expect(unauthRes.status).toBe(401);
    expect(getDbSpy).not.toHaveBeenCalled();

    // 超过 3,000,000 B（包括 Content-Length 声明与无 Content-Length 流式读）
    const oversizedReq = new Request("http://127.0.0.1:3000/x", {
      method: "POST",
      headers: { "content-length": String(STATE_DELTA_V2_LIMITS.httpJsonBodyBytesExclusive) },
      body: "{}",
    });
    await expect(readBoundedV2JsonBody(oversizedReq, performance.now() + 5_000)).rejects.toMatchObject({
      code: "LIMIT_EXCEEDED",
      status: 413,
    });

    const slowStream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode("{"));
      },
    });
    const slowReq = new Request("http://127.0.0.1:3000/x", {
      method: "POST",
      body: slowStream,
      duplex: "half",
    } as RequestInit);
    await expect(readBoundedV2JsonBody(slowReq, performance.now() + 40)).rejects.toMatchObject({
      code: "ATTEMPT_DEADLINE",
      status: 504,
    });

    // 非预期异常脱敏只出公开消息
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const fakeDsn = ["postgres://u", "ser:pass", "123@example.test/db"].join("");
    const maskedRes = toPublicV2ErrorResponse(
      new Error(`Failed query: select * from secret_table where url = ${fakeDsn}`),
      "POST /api/saves/[id]/status",
      ["pass123"],
    );
    expect(maskedRes.status).toBe(502);
    const maskedJson = (await maskedRes.json()) as { protocol: string; error: { code: string; message: string } };
    expect(maskedJson.protocol).toBe(STATE_DELTA_V2_PROTOCOL);
    expect(maskedJson.error.code).toBe("ENGINE_FAILED");
    expect(maskedJson.error.message).not.toContain("secret_table");
    expect(maskedJson.error.message).not.toContain("pass123");
    errSpy.mockRestore();

    // 实时读取可信来源：每次调用都重新读文件
    const { provenanceFile } = 准备完备本机环境();
    const verifier = createLocalProvenanceVerifier(provenanceFile);
    const testRecord = {
      schemaVersion: "v1" as const,
      saveId,
      userId: DEFAULT_USER_ID,
      originKind: "system_init" as const,
      boundAtSaveVersion: 0,
      boundAtTurn: 0,
      priorDeclaredRef: null,
      artifactId: FROZEN_ARTIFACT_ID,
      commitSha: "c",
      pythonTreeDigest: "p",
      tsAdapterId: "t",
      tsAdapterDigest: "td",
      configDigest: "cd",
      boundStateDigest: "bd",
      dataFormatVersions: { worldSchema: 1, orgExtSchema: 1, abmSchema: 2 },
      rngSpec: { macro: "m", socsim: "s" },
      signature: "sig-abc",
    };
    expect(verifier(testRecord, { saveId, userId: DEFAULT_USER_ID })).toBe(false);
    writeProvenanceFileAtomic(provenanceFile, [
      { userId: DEFAULT_USER_ID, saveId, signature: "sig-abc", artifactId: FROZEN_ARTIFACT_ID },
    ]);
    expect(verifier(testRecord, { saveId, userId: DEFAULT_USER_ID })).toBe(true);
    writeProvenanceFileAtomic(provenanceFile, []);
    expect(verifier(testRecord, { saveId, userId: DEFAULT_USER_ID })).toBe(false);
  });
});

PG描述("state_delta_v2 本机只读路由真实 Next.js 集成验收（真实 Cookie + 隔离 PG + 双进程回环 HTTPS + 冻结 v1.5）", () => {
  let hostProc: ReadOnlyHostSubprocessHandle | null = null;
  let hostCaCertPem = "";
  let hostPeerId = "";
  let hostServiceToken = "";
  let tmpWorkDir = "";
  let caCertFile = "";

  const appPassword = `route-test-pass-${randomUUID()}`;
  const appSecret = `route-test-secret-${randomUUID()}-${randomUUID()}`;
  const provenanceKeyId = "route-suite-k1";
  const provenanceSecret = `route-suite-secret-${randomUUID()}-${randomUUID()}`;
  const provenanceKeyring = parseProvenanceKeyring({
    V2_PROVENANCE_KEY_ID: provenanceKeyId,
    V2_PROVENANCE_SECRET: provenanceSecret,
  })!;

  async function 签发持久授权(owner: {
    userId: string;
    saveId: string;
    binding: VersionBindingRecord | null;
    bindingBytes: Buffer | null;
  }) {
    if (!owner.binding || !owner.bindingBytes) {
      throw new Error("缺少绑定内容，无法签发持久授权");
    }
    const { db } = 要求PG();
    return db.transaction((tx) =>
      issueVersionBindingProvenanceInTx(tx, {
        keyring: provenanceKeyring,
        userId: owner.userId,
        saveId: owner.saveId,
        originKind: "system_init",
        issuedBy: "system_init",
        binding: owner.binding!,
        bindingBytes: owner.bindingBytes!,
      }),
    );
  }

  async function 撤销持久授权(userId: string, saveId: string, reason = "test_revoke") {
    const { db } = 要求PG();
    return db.transaction((tx) =>
      revokeActiveVersionBindingProvenanceInTx(tx, {
        userId,
        saveId,
        reason,
      }),
    );
  }

  beforeAll(async () => {
    sqlClient = postgres(LOOPBACK_DATABASE_URL!, { max: 12, prepare: false });
    orm = drizzle(sqlClient, { schema });
    await sqlClient.unsafe("create schema if not exists public");

    const migrationsDir = path.resolve(process.cwd(), "drizzle");
    const files = fs.readdirSync(migrationsDir).filter((f) => f.endsWith(".sql")).sort();
    for (const f of files) {
      const sqlSrc = fs.readFileSync(path.join(migrationsDir, f), "utf8");
      for (const stmt of 拆分SQL(sqlSrc)) {
        try {
          await sqlClient.unsafe(stmt);
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          if (!/already exists/i.test(msg)) throw err;
        }
      }
    }

    synthFixture = 构建合成只读夹具();
    tmpWorkDir = fs.mkdtempSync(path.join(os.tmpdir(), "xchao-next-v2-suite-"));
    caCertFile = path.join(tmpWorkDir, "host-ca.pem");
    const tls = generateEphemeralLoopbackTlsMaterial();
    hostCaCertPem = tls.caCertPem;
    fs.writeFileSync(caCertFile, hostCaCertPem, "utf8");

    hostPeerId = `next-suite-peer-${randomUUID()}`;
    hostServiceToken = generateOpaqueCredential();
    hostProc = await startReadOnlyStatusHostProcess({
      tls: { serverCertPem: tls.serverCertPem, serverKeyPem: tls.serverKeyPem },
      peerId: hostPeerId,
      serviceTokenSha256: sha256Hex(Buffer.from(hostServiceToken, "utf8")),
      allowedArtifactIds: [FROZEN_ARTIFACT_ID],
      artifactCapabilities: { [FROZEN_ARTIFACT_ID]: [STATE_DELTA_V2_STATUS_CAPABILITY] },
      pythonBin: PYTHON_BIN,
    });
  }, 60_000);

  afterEach(async () => {
    if (hostProc) await hostProc.setFaults({});
    if (sqlClient) {
      await sqlClient.unsafe("delete from public.state_delta_v2_session");
      await sqlClient.unsafe("delete from public.state_delta_v2_tombstone");
      await sqlClient.unsafe(
        "insert into public.state_delta_v2_quota (id, reserved_bytes, row_count) values (1, 0, 0) on conflict (id) do update set reserved_bytes = 0, row_count = 0",
      );
      for (const sid of createdSaveIds.splice(0)) {
        await sqlClient.unsafe("delete from public.version_binding_provenance where save_id = $1::uuid", [sid]);
        await sqlClient.unsafe("delete from public.save where id = $1::uuid", [sid]);
      }
      for (const uid of createdUserIds.splice(0)) {
        await sqlClient.unsafe("delete from public.app_user where id = $1::uuid", [uid]);
      }
    }
  });

  afterAll(async () => {
    await hostProc?.close();
    if (sqlClient) await sqlClient.end({ timeout: 5 });
    if (tmpWorkDir && fs.existsSync(tmpWorkDir)) {
      fs.rmSync(tmpWorkDir, { recursive: true, force: true });
    }
  });

  async function 启动隔离Next(extraEnv: Record<string, string | undefined> = {}): Promise<LocalNextServerHandle> {
    return startLocalNextServer({
      env: {
        ...process.env,
        APP_PASSWORD: appPassword,
        APP_SECRET: appSecret,
        DATABASE_URL: LOOPBACK_DATABASE_URL!,
        XCHAO_V2_LOCAL_STATUS_ROUTES: "1",
        XCHAO_V2_LOCAL_HOST_BASE_URL: hostProc!.baseUrl,
        XCHAO_V2_LOCAL_HOST_PEER_ID: hostPeerId,
        XCHAO_V2_LOCAL_HOST_SERVICE_TOKEN: hostServiceToken,
        XCHAO_V2_LOCAL_HOST_CA_CERT_FILE: caCertFile,
        V2_PROVENANCE_KEY_ID: provenanceKeyId,
        V2_PROVENANCE_SECRET: provenanceSecret,
        XCHAO_V2_LOCAL_ALLOWED_ARTIFACTS: FROZEN_ARTIFACT_ID,
        ...extraEnv,
      },
    });
  }

  it("真实 Next.js 关闭态与预览态：未登录保留 /login 重定向，登录后三条路由返回 404 且零连库零启动", async () => {
    const saveId = randomUUID();
    const sessionId = randomUUID();

    // 1. 开关关闭 + 不可达假数据库地址，证明 Gate 在 connect DB 前就拦截返回 404
    const nextClosed = await startLocalNextServer({
      env: {
        ...process.env,
        APP_PASSWORD: appPassword,
        APP_SECRET: appSecret,
        DATABASE_URL: "postgres://postgres:postgres@127.0.0.1:59999/prod_db",
        XCHAO_V2_LOCAL_STATUS_ROUTES: "0",
      },
    });
    try {
      const unauth = await fetch(`${nextClosed.baseUrl}/api/saves/${saveId}/status`, {
        method: "POST",
        redirect: "manual",
      });
      expect(unauth.status).toBe(307);
      expect(unauth.headers.get("location")).toContain("/login");

      const { cookieHeader } = await loginViaRealNextLogin(nextClosed.baseUrl, appPassword);
      const r1 = await fetch(`${nextClosed.baseUrl}/api/saves/${saveId}/status`, {
        method: "POST",
        headers: { cookie: cookieHeader, "content-type": "application/json" },
        body: JSON.stringify({ protocol: STATE_DELTA_V2_PROTOCOL, saveId, requestKey: randomUUID() }),
      });
      const r2 = await fetch(`${nextClosed.baseUrl}/api/status-sessions/${sessionId}`, {
        headers: { cookie: cookieHeader },
      });
      const r3 = await fetch(`${nextClosed.baseUrl}/api/status-sessions/${sessionId}/retry`, {
        method: "POST",
        headers: { cookie: cookieHeader, "content-type": "application/json" },
        body: JSON.stringify({ protocol: STATE_DELTA_V2_PROTOCOL, expectedGeneration: 1 }),
      });
      expect(r1.status).toBe(404);
      expect(r2.status).toBe(404);
      expect(r3.status).toBe(404);
      expect((await hostProc!.getStats()).hostSpawnCount).toBe(0);
    } finally {
      await nextClosed.close();
    }

    // 2. 即使开启开关，处于部署/预览态（VERCEL_ENV=preview）同样返回 404
    const nextPreview = await 启动隔离Next({ VERCEL_ENV: "preview" });
    try {
      const { cookieHeader } = await loginViaRealNextLogin(nextPreview.baseUrl, appPassword);
      const r1 = await fetch(`${nextPreview.baseUrl}/api/saves/${saveId}/status`, {
        method: "POST",
        headers: { cookie: cookieHeader, "content-type": "application/json" },
        body: JSON.stringify({ protocol: STATE_DELTA_V2_PROTOCOL, saveId, requestKey: randomUUID() }),
      });
      expect(r1.status).toBe(404);
      expect((await hostProc!.getStats()).hostSpawnCount).toBe(0);
    } finally {
      await nextPreview.close();
    }
  }, 90_000);

  it("真实 Next.js + Cookie 登录 + 合成档端到端执行、跨网页实例复读、保留 V1 入口及业务五表零写", async () => {
    const owner = await 建隔离存档({ userId: DEFAULT_USER_ID, withBinding: true });
    await 签发持久授权(owner);
    const beforeTables = await 采样业务五表(owner.saveId);
    const { sql, db } = 要求PG();
    const beforeIdem = await sql`select count(*)::int as c from public.idempotency`;
    const spawnBefore = (await hostProc!.getStats()).hostSpawnCount;

    let sessionId = "";
    const requestKey = randomUUID();
    let cookieHeader = "";

    const next1 = await 启动隔离Next();
    try {
      const loginOut = await loginViaRealNextLogin(next1.baseUrl, appPassword);
      cookieHeader = loginOut.cookieHeader;

      const res1 = await fetch(`${next1.baseUrl}/api/saves/${owner.saveId}/status`, {
        method: "POST",
        headers: { cookie: cookieHeader, "content-type": "application/json" },
        body: JSON.stringify({
          protocol: STATE_DELTA_V2_PROTOCOL,
          saveId: owner.saveId,
          requestKey,
        }),
      });
      expect(res1.status).toBe(200);
      const data1 = (await res1.json()) as {
        protocol: string;
        capability: string;
        sessionId: string;
        status: string;
        generation: number;
        replayed: boolean;
        stdout: string;
      };
      expect(data1.protocol).toBe(STATE_DELTA_V2_PROTOCOL);
      expect(data1.capability).toBe(STATE_DELTA_V2_STATUS_CAPABILITY);
      expect(data1.status).toBe("completed");
      expect(data1.generation).toBe(1);
      expect(data1.replayed).toBe(false);
      expect(data1.stdout).toBe(synthFixture.directStdout);
      sessionId = data1.sessionId;

      const statsAfterFirst = await hostProc!.getStats();
      expect(statsAfterFirst.hostSpawnCount).toBe(spawnBefore + 1);
      expect(statsAfterFirst.maxRequestJsonBytes).toBeLessThan(STATE_DELTA_V2_LIMITS.httpJsonBodyBytesExclusive);
      expect(statsAfterFirst.maxResponseJsonBytes).toBeLessThan(STATE_DELTA_V2_LIMITS.httpJsonBodyBytesExclusive);

      const inputFileRows = await db
        .select()
        .from(schema.stateDeltaV2File)
        .where(eq(schema.stateDeltaV2File.sessionId, sessionId));
      expect(inputFileRows.filter((r) => r.direction === "input").length).toBeGreaterThan(0);

      // 同键同实例复读：宿主零重跑
      const resReplay = await fetch(`${next1.baseUrl}/api/saves/${owner.saveId}/status`, {
        method: "POST",
        headers: { cookie: cookieHeader, "content-type": "application/json" },
        body: JSON.stringify({
          protocol: STATE_DELTA_V2_PROTOCOL,
          saveId: owner.saveId,
          requestKey,
        }),
      });
      expect(resReplay.status).toBe(200);
      const replayJson = (await resReplay.json()) as { replayed: boolean; stdout: string };
      expect(replayJson.replayed).toBe(true);
      expect(replayJson.stdout).toBe(synthFixture.directStdout);
      expect((await hostProc!.getStats()).hostSpawnCount).toBe(spawnBefore + 1);
    } finally {
      await next1.close();
    }

    // 重启第二个全新 Next.js 实例，验证跨网页实例复读与 V1 原入口回归保持
    const next2 = await 启动隔离Next();
    try {
      const resGet = await fetch(`${next2.baseUrl}/api/status-sessions/${sessionId}`, {
        headers: { cookie: cookieHeader },
      });
      expect(resGet.status).toBe(200);
      const view = (await resGet.json()) as { status: string; result: { replayed: boolean; stdout: string } | null };
      expect(view.status).toBe("completed");
      expect(view.result?.replayed).toBe(true);
      expect(view.result?.stdout).toBe(synthFixture.directStdout);

      const resPostAgain = await fetch(`${next2.baseUrl}/api/saves/${owner.saveId}/status`, {
        method: "POST",
        headers: { cookie: cookieHeader, "content-type": "application/json" },
        body: JSON.stringify({
          protocol: STATE_DELTA_V2_PROTOCOL,
          saveId: owner.saveId,
          requestKey,
        }),
      });
      expect(resPostAgain.status).toBe(200);
      expect(((await resPostAgain.json()) as { replayed: boolean }).replayed).toBe(true);
      expect((await hostProc!.getStats()).hostSpawnCount).toBe(spawnBefore + 1);

      // 验证既有 /state、/edicts 拒 status 及 /health 行为不受影响
      const v1State = await fetch(`${next2.baseUrl}/api/saves/${owner.saveId}/state`, {
        headers: { cookie: cookieHeader },
      });
      expect(v1State.status).toBe(200);

      const v1EdictStatus = await fetch(`${next2.baseUrl}/api/saves/${owner.saveId}/edicts`, {
        method: "POST",
        headers: { cookie: cookieHeader, "content-type": "application/json", "idempotency-key": randomUUID() },
        body: JSON.stringify({ route: "status", fields: {} }),
      });
      expect(v1EdictStatus.status).toBe(400);

      const healthBase = await fetch(`${next2.baseUrl}/api/health`);
      expect(healthBase.status).toBe(200);
      const healthDeepAnon = await fetch(`${next2.baseUrl}/api/health?db=1`);
      expect(healthDeepAnon.status).toBe(401);
    } finally {
      await next2.close();
    }

    expect(await 采样业务五表(owner.saveId)).toBe(beforeTables);
    const afterIdem = await sql`select count(*)::int as c from public.idempotency`;
    expect(afterIdem).toEqual(beforeIdem);
  }, 120_000);

  it("归属隔离、错误路径绑定、过量/未知字段、缺绑定与冻结错误映射", async () => {
    const ownerA = await 建隔离存档({ userId: DEFAULT_USER_ID, withBinding: true });
    const otherUserId = randomUUID();
    const ownerB = await 建隔离存档({ userId: otherUserId, withBinding: true });
    const legacyNoBinding = await 建隔离存档({ userId: DEFAULT_USER_ID, withBinding: false });

    await 签发持久授权(ownerA);
    await 签发持久授权(ownerB);

    const next = await 启动隔离Next();
    const spawnBefore = (await hostProc!.getStats()).hostSpawnCount;
    try {
      const { cookieHeader: cookieA } = await loginViaRealNextLogin(next.baseUrl, appPassword);
      const tokenB = signSession({ uid: otherUserId, exp: Date.now() + 60_000 }, appSecret);
      const cookieB = `${SESSION_COOKIE}=${tokenB}`;

      // 先为 ownerA 建一个已完成会话供跨用户探查
      const okRes = await fetch(`${next.baseUrl}/api/saves/${ownerA.saveId}/status`, {
        method: "POST",
        headers: { cookie: cookieA, "content-type": "application/json" },
        body: JSON.stringify({
          protocol: STATE_DELTA_V2_PROTOCOL,
          saveId: ownerA.saveId,
          requestKey: randomUUID(),
        }),
      });
      expect(okRes.status).toBe(200);
      const sessionAId = ((await okRes.json()) as { sessionId: string }).sessionId;

      // 1. 跨用户访问均 404
      const crossSave = await fetch(`${next.baseUrl}/api/saves/${ownerA.saveId}/status`, {
        method: "POST",
        headers: { cookie: cookieB, "content-type": "application/json" },
        body: JSON.stringify({
          protocol: STATE_DELTA_V2_PROTOCOL,
          saveId: ownerA.saveId,
          requestKey: randomUUID(),
        }),
      });
      expect(crossSave.status).toBe(404);
      const crossGet = await fetch(`${next.baseUrl}/api/status-sessions/${sessionAId}`, {
        headers: { cookie: cookieB },
      });
      expect(crossGet.status).toBe(404);
      const crossRetry = await fetch(`${next.baseUrl}/api/status-sessions/${sessionAId}/retry`, {
        method: "POST",
        headers: { cookie: cookieB, "content-type": "application/json" },
        body: JSON.stringify({ protocol: STATE_DELTA_V2_PROTOCOL, expectedGeneration: 1 }),
      });
      expect(crossRetry.status).toBe(404);

      // 2. 路径 saveId 与正文 saveId 不一致、非 UUID 路径
      const mismatchRes = await fetch(`${next.baseUrl}/api/saves/${ownerA.saveId}/status`, {
        method: "POST",
        headers: { cookie: cookieA, "content-type": "application/json" },
        body: JSON.stringify({
          protocol: STATE_DELTA_V2_PROTOCOL,
          saveId: ownerB.saveId,
          requestKey: randomUUID(),
        }),
      });
      expect(mismatchRes.status).toBe(400);
      expect(((await mismatchRes.json()) as { error: { code: string } }).error.code).toBe("INVALID_REQUEST");

      const badPathUuid = await fetch(`${next.baseUrl}/api/saves/not-a-uuid/status`, {
        method: "POST",
        headers: { cookie: cookieA, "content-type": "application/json" },
        body: JSON.stringify({
          protocol: STATE_DELTA_V2_PROTOCOL,
          saveId: ownerA.saveId,
          requestKey: randomUUID(),
        }),
      });
      expect(badPathUuid.status).toBe(400);

      // 3. 未知字段与未知协议
      const extraFieldRes = await fetch(`${next.baseUrl}/api/saves/${ownerA.saveId}/status`, {
        method: "POST",
        headers: { cookie: cookieA, "content-type": "application/json" },
        body: JSON.stringify({
          protocol: STATE_DELTA_V2_PROTOCOL,
          saveId: ownerA.saveId,
          requestKey: randomUUID(),
          command: "act",
        }),
      });
      expect(extraFieldRes.status).toBe(400);
      expect(((await extraFieldRes.json()) as { error: { code: string } }).error.code).toBe("INVALID_REQUEST");

      const badProtoRes = await fetch(`${next.baseUrl}/api/saves/${ownerA.saveId}/status`, {
        method: "POST",
        headers: { cookie: cookieA, "content-type": "application/json" },
        body: JSON.stringify({
          protocol: "state_delta_v1",
          saveId: ownerA.saveId,
          requestKey: randomUUID(),
        }),
      });
      expect(badProtoRes.status).toBe(400);
      expect(((await badProtoRes.json()) as { error: { code: string } }).error.code).toBe("UNKNOWN_PROTOCOL");

      const retryExtraRes = await fetch(`${next.baseUrl}/api/status-sessions/${sessionAId}/retry`, {
        method: "POST",
        headers: { cookie: cookieA, "content-type": "application/json" },
        body: JSON.stringify({ protocol: STATE_DELTA_V2_PROTOCOL, expectedGeneration: 1, extra: true }),
      });
      expect(retryExtraRes.status).toBe(400);

      // 4. 过量 JSON 请求（3,000,000 B）严格回 413
      const hugePadding = "a".repeat(STATE_DELTA_V2_LIMITS.httpJsonBodyBytesExclusive);
      const hugeRes = await fetch(`${next.baseUrl}/api/saves/${ownerA.saveId}/status`, {
        method: "POST",
        headers: { cookie: cookieA, "content-type": "application/json" },
        body: `{"protocol":"state_delta_v2","saveId":"${ownerA.saveId}","requestKey":"${randomUUID()}","pad":"${hugePadding}"}`,
      });
      expect(hugeRes.status).toBe(413);
      expect(((await hugeRes.json()) as { error: { code: string } }).error.code).toBe("LIMIT_EXCEEDED");

      // 5. 缺版本绑定（导入/旧档）回 409 INVALID_BINDING，不回落 V1
      const noBindRes = await fetch(`${next.baseUrl}/api/saves/${legacyNoBinding.saveId}/status`, {
        method: "POST",
        headers: { cookie: cookieA, "content-type": "application/json" },
        body: JSON.stringify({
          protocol: STATE_DELTA_V2_PROTOCOL,
          saveId: legacyNoBinding.saveId,
          requestKey: randomUUID(),
        }),
      });
      expect(noBindRes.status).toBe(409);
      const noBindJson = (await noBindRes.json()) as { error: { code: string; message: string } };
      expect(noBindJson.error.code).toBe("INVALID_BINDING");
      expect(noBindJson.error.message).not.toContain("/");
      expect((await hostProc!.getStats()).hostSpawnCount).toBe(spawnBefore + 1);
    } finally {
      await next.close();
    }
  }, 120_000);

  it("A1 缺来源零会话与 A1b 在途暂存后撤权拒绝完成、且覆盖路由收包 + 执行的 40 秒预算模型", async () => {
    const owner = await 建隔离存档({ userId: DEFAULT_USER_ID, withBinding: true });
    const beforeTables = await 采样业务五表(owner.saveId);
    const { sql, db } = 要求PG();

    const next = await 启动隔离Next({ XCHAO_V2_LOCAL_BUDGET_MS: "650" });
    let lockConn: Awaited<ReturnType<typeof sql.reserve>> | null = null;
    let lockActive = false;

    try {
      const { cookieHeader } = await loginViaRealNextLogin(next.baseUrl, appPassword);

      // A1：缺少持久授权行时新增执行回 409 INVALID_BINDING、零会话零配额零启动
      const spawnBeforeA1 = (await hostProc!.getStats()).hostSpawnCount;
      const a1Res = await fetch(`${next.baseUrl}/api/saves/${owner.saveId}/status`, {
        method: "POST",
        headers: { cookie: cookieHeader, "content-type": "application/json" },
        body: JSON.stringify({
          protocol: STATE_DELTA_V2_PROTOCOL,
          saveId: owner.saveId,
          requestKey: randomUUID(),
        }),
      });
      expect(a1Res.status).toBe(409);
      expect(((await a1Res.json()) as { error: { code: string } }).error.code).toBe("INVALID_BINDING");
      expect((await hostProc!.getStats()).hostSpawnCount).toBe(spawnBeforeA1);
      const sessionsAfterA1 = await db
        .select()
        .from(schema.stateDeltaV2Session)
        .where(eq(schema.stateDeltaV2Session.saveId, owner.saveId));
      expect(sessionsAfterA1).toHaveLength(0);

      // 路由收包 + 执行 650ms 紧缩总预算：用慢包收包占去 ~400ms + 宿主延迟 350ms，两者相加超过总预算即中止
      await 签发持久授权(owner);
      await hostProc!.setFaults({ delayMs: 350 });
      const slowBodyPayload = JSON.stringify({
        protocol: STATE_DELTA_V2_PROTOCOL,
        saveId: owner.saveId,
        requestKey: randomUUID(),
      });
      const half = Math.floor(slowBodyPayload.length / 2);
      const nextUrl = new URL(`${next.baseUrl}/api/saves/${owner.saveId}/status`);
      const budgetTimeoutRes = await new Promise<{ status: number; body: Record<string, any> }>((resolve, reject) => {
        const req = http.request(
          nextUrl,
          {
            method: "POST",
            headers: {
              cookie: cookieHeader,
              "content-type": "application/json",
              "transfer-encoding": "chunked",
            },
          },
          (res) => {
            const chunks: Buffer[] = [];
            res.on("data", (c: Buffer) => chunks.push(c));
            res.on("end", () => {
              resolve({
                status: res.statusCode ?? 0,
                body: JSON.parse(Buffer.concat(chunks).toString("utf8")) as Record<string, any>,
              });
            });
          },
        );
        req.on("error", reject);
        req.write(slowBodyPayload.slice(0, half));
        setTimeout(() => {
          req.write(slowBodyPayload.slice(half));
          req.end();
        }, 420);
      });
      expect(budgetTimeoutRes.status).toBe(504);
      expect(budgetTimeoutRes.body.error.code).toBe("ATTEMPT_DEADLINE");

      // 清空前一笔失败会话以便继续测试 A1b
      await sql.unsafe("delete from public.state_delta_v2_session where save_id = $1::uuid", [owner.saveId]);
    } finally {
      await next.close();
      await hostProc!.setFaults({});
    }

    // 启用标准 40s 预算的真实 Next.js 验证 A1b（已暂存后等锁期间撤权）
    const nextStd = await 启动隔离Next();
    try {
      const { cookieHeader } = await loginViaRealNextLogin(nextStd.baseUrl, appPassword);
      const spawnBeforeA1b = (await hostProc!.getStats()).hostSpawnCount;
      await hostProc!.setFaults({ delayMs: 500 });
      const a1bRequestKey = randomUUID();

      const a1bFetchPromise = fetch(`${nextStd.baseUrl}/api/saves/${owner.saveId}/status`, {
        method: "POST",
        headers: { cookie: cookieHeader, "content-type": "application/json" },
        body: JSON.stringify({
          protocol: STATE_DELTA_V2_PROTOCOL,
          saveId: owner.saveId,
          requestKey: a1bRequestKey,
        }),
      });

      // 等待会话建立为 running（宿主延迟期间释放着 save 行锁），立刻用独立 PG 连接锁住 save 行
      let runningSessionId = "";
      for (let i = 0; i < 80; i += 1) {
        const rows = await db
          .select()
          .from(schema.stateDeltaV2Session)
          .where(eq(schema.stateDeltaV2Session.saveId, owner.saveId));
        if (rows[0]?.status === "running") {
          runningSessionId = rows[0].id;
          break;
        }
        await new Promise((r) => setTimeout(r, 50));
      }
      expect(runningSessionId).not.toBe("");

      lockConn = await sql.reserve();
      await lockConn.unsafe("begin");
      lockActive = true;
      await lockConn.unsafe("select id from public.save where id = $1::uuid for update", [owner.saveId]);

      // 等请求完成宿主执行并写入输出分片（状态变为 staged，随后阻塞于 finalize 的 save 行锁）
      for (let i = 0; i < 100; i += 1) {
        const rows = await db
          .select()
          .from(schema.stateDeltaV2Session)
          .where(eq(schema.stateDeltaV2Session.id, runningSessionId));
        if (rows[0]?.status === "staged") break;
        await new Promise((r) => setTimeout(r, 50));
      }

      // 此时经独立短事务实时撤销 PG 持久授权，再释放存档行锁
      await 撤销持久授权(owner.userId, owner.saveId, "a1b_revoke");
      await lockConn.unsafe("commit");
      lockActive = false;
      lockConn.release();
      lockConn = null;

      const a1bRes = await a1bFetchPromise;
      expect(a1bRes.status).toBe(409);
      expect(((await a1bRes.json()) as { error: { code: string } }).error.code).toBe("INVALID_BINDING");

      const [sessionAfterA1b] = await db
        .select()
        .from(schema.stateDeltaV2Session)
        .where(eq(schema.stateDeltaV2Session.id, runningSessionId));
      expect(sessionAfterA1b).toMatchObject({
        id: runningSessionId,
        status: "conflict",
        resultSummary: null,
        retryable: false,
      });

      const getRes = await fetch(`${nextStd.baseUrl}/api/status-sessions/${runningSessionId}`, {
        headers: { cookie: cookieHeader },
      });
      expect(getRes.status).toBe(200);
      const getView = (await getRes.json()) as { status: string; result: unknown };
      expect(getView.status).toBe("conflict");
      expect(getView.result).toBeNull();
      expect((await hostProc!.getStats()).hostSpawnCount).toBe(spawnBeforeA1b + 1);
      expect(await 采样业务五表(owner.saveId)).toBe(beforeTables);
    } finally {
      if (lockConn) {
        try {
          if (lockActive) await lockConn.unsafe("rollback");
        } catch {
          // 忽略测试回滚清理异常
        } finally {
          lockConn.release();
        }
      }
      await hostProc!.setFaults({});
      await nextStd.close();
    }
  }, 150_000);

  it("显式换代重试、旧代拒绝、绝对 TTL 过期、reserved_bytes/row_count 配额与墓碑保留回收周期", async () => {
    const owner = await 建隔离存档({ userId: DEFAULT_USER_ID, withBinding: true });
    await 签发持久授权(owner);
    const beforeTables = await 采样业务五表(owner.saveId);
    const { sql, db } = 要求PG();

    const next = await 启动隔离Next();
    const spawnBefore = (await hostProc!.getStats()).hostSpawnCount;
    try {
      const { cookieHeader } = await loginViaRealNextLogin(next.baseUrl, appPassword);

      // 1. 第一代失败（retryable: true）
      await hostProc!.setFaults({ overrideExitCode: 2 });
      const requestKey = randomUUID();
      const failRes = await fetch(`${next.baseUrl}/api/saves/${owner.saveId}/status`, {
        method: "POST",
        headers: { cookie: cookieHeader, "content-type": "application/json" },
        body: JSON.stringify({
          protocol: STATE_DELTA_V2_PROTOCOL,
          saveId: owner.saveId,
          requestKey,
        }),
      });
      expect(failRes.status).toBe(502);

      const [failedRow] = await db
        .select()
        .from(schema.stateDeltaV2Session)
        .where(eq(schema.stateDeltaV2Session.saveId, owner.saveId));
      expect(failedRow?.status).toBe("failed");
      expect(failedRow?.retryable).toBe(true);
      expect(failedRow?.generation).toBe(1);
      const sessionId = failedRow!.id;

      // 2. 重试前若撤销持久来源授权，换代拒绝（409 INVALID_BINDING），且原代次保持、零宿主启动
      await hostProc!.setFaults({});
      await 撤销持久授权(owner.userId, owner.saveId, "retry_revoke");
      const deniedRetry = await fetch(`${next.baseUrl}/api/status-sessions/${sessionId}/retry`, {
        method: "POST",
        headers: { cookie: cookieHeader, "content-type": "application/json" },
        body: JSON.stringify({ protocol: STATE_DELTA_V2_PROTOCOL, expectedGeneration: 1 }),
      });
      expect(deniedRetry.status).toBe(409);
      expect(((await deniedRetry.json()) as { error: { code: string } }).error.code).toBe("INVALID_BINDING");
      expect((await hostProc!.getStats()).hostSpawnCount).toBe(spawnBefore + 1);

      // 3. 显式重签恢复持久来源授权后，显式换入第 2 代成功
      await 签发持久授权(owner);
      const okRetry = await fetch(`${next.baseUrl}/api/status-sessions/${sessionId}/retry`, {
        method: "POST",
        headers: { cookie: cookieHeader, "content-type": "application/json" },
        body: JSON.stringify({ protocol: STATE_DELTA_V2_PROTOCOL, expectedGeneration: 1 }),
      });
      expect(okRetry.status).toBe(200);
      const retryData = (await okRetry.json()) as { generation: number; status: string; stdout: string };
      expect(retryData.generation).toBe(2);
      expect(retryData.status).toBe("completed");
      expect(retryData.stdout).toBe(synthFixture.directStdout);
      expect((await hostProc!.getStats()).hostSpawnCount).toBe(spawnBefore + 2);

      // 4. 第二代拒绝旧代 expectedGeneration=1（409 GENERATION_CONFLICT）且不可再试第 2 代
      const staleGenRetry = await fetch(`${next.baseUrl}/api/status-sessions/${sessionId}/retry`, {
        method: "POST",
        headers: { cookie: cookieHeader, "content-type": "application/json" },
        body: JSON.stringify({ protocol: STATE_DELTA_V2_PROTOCOL, expectedGeneration: 1 }),
      });
      expect(staleGenRetry.status).toBe(409);
      expect(((await staleGenRetry.json()) as { error: { code: string } }).error.code).toBe("GENERATION_CONFLICT");

      const completedRetry = await fetch(`${next.baseUrl}/api/status-sessions/${sessionId}/retry`, {
        method: "POST",
        headers: { cookie: cookieHeader, "content-type": "application/json" },
        body: JSON.stringify({ protocol: STATE_DELTA_V2_PROTOCOL, expectedGeneration: 2 }),
      });
      expect(completedRetry.status).toBe(409);
      expect(((await completedRetry.json()) as { error: { code: string } }).error.code).toBe("SESSION_STATE_CONFLICT");

      // 5. 核对已完成会话占用实际 reserved_bytes（结算后缩至 logicalBytes）与 row_count
      const [completedRow] = await db
        .select()
        .from(schema.stateDeltaV2Session)
        .where(eq(schema.stateDeltaV2Session.id, sessionId));
      expect(completedRow?.reservedBytes).toBeGreaterThan(0);
      expect(completedRow?.reservedBytes).toBe(completedRow?.logicalBytes);
      const [quotaLive] = await db.select().from(schema.stateDeltaV2Quota).where(eq(schema.stateDeltaV2Quota.id, 1));
      expect(quotaLive?.reservedBytes).toBe(completedRow!.reservedBytes);
      expect(quotaLive?.rowCount).toBe(1);

      // 6. 过期后未清退前真实 Next.js GET 会话路由返回 410 SESSION_EXPIRED
      await sql.unsafe(
        "update public.state_delta_v2_session set expires_at = now() - interval '2 seconds' where id = $1::uuid",
        [sessionId],
      );
      const expiredGet = await fetch(`${next.baseUrl}/api/status-sessions/${sessionId}`, {
        headers: { cookie: cookieHeader },
      });
      expect(expiredGet.status).toBe(410);
      expect(((await expiredGet.json()) as { error: { code: string } }).error.code).toBe("SESSION_EXPIRED");

      // 7. 驱动执行清理（不经产品 API）：会话转墓碑、reserved_bytes 释放、row_count 保留、父档仍受 NO ACTION 约束
      const sweep1 = await cleanExpiredStateDeltaV2Staging(db);
      expect(sweep1.sessionsExpired).toBe(1);
      expect(sweep1.tombstonesRemoved).toBe(0);
      expect(sweep1.bytesReleased).toBe(completedRow!.reservedBytes);

      const [quotaTombstone] = await db.select().from(schema.stateDeltaV2Quota).where(eq(schema.stateDeltaV2Quota.id, 1));
      expect(quotaTombstone?.reservedBytes).toBe(0);
      expect(quotaTombstone?.rowCount).toBe(1);

      const tombReplayPost = await fetch(`${next.baseUrl}/api/saves/${owner.saveId}/status`, {
        method: "POST",
        headers: { cookie: cookieHeader, "content-type": "application/json" },
        body: JSON.stringify({
          protocol: STATE_DELTA_V2_PROTOCOL,
          saveId: owner.saveId,
          requestKey,
        }),
      });
      expect(tombReplayPost.status).toBe(410);
      expect(((await tombReplayPost.json()) as { error: { code: string } }).error.code).toBe("TOMBSTONE_REPLAY");

      const tombReplayGet = await fetch(`${next.baseUrl}/api/status-sessions/${sessionId}`, {
        headers: { cookie: cookieHeader },
      });
      expect(tombReplayGet.status).toBe(410);
      expect(((await tombReplayGet.json()) as { error: { code: string } }).error.code).toBe("SESSION_EXPIRED");

      // 墓碑保留期删除父档受 NO ACTION 外键（23503）保护
      let parentDeleteFkCode: string | undefined;
      try {
        await sql.unsafe("delete from public.save where id = $1::uuid", [owner.saveId]);
      } catch (err) {
        parentDeleteFkCode = (err as { code?: string }).code;
      }
      expect(parentDeleteFkCode).toBe("23503");

      // 8. 越过 24h retain_until 后再清退，row_count 归零，查会话 404 SESSION_UNKNOWN
      const futureAfterRetention = new Date(Date.now() + STATE_DELTA_V2_LIMITS.tombstoneRetentionMs + 5_000);
      const sweep2 = await cleanExpiredStateDeltaV2Staging(db, { now: futureAfterRetention });
      expect(sweep2.tombstonesRemoved).toBe(1);
      expect(sweep2.rowsReleased).toBe(1);

      const [quotaEmpty] = await db.select().from(schema.stateDeltaV2Quota).where(eq(schema.stateDeltaV2Quota.id, 1));
      expect(quotaEmpty?.reservedBytes).toBe(0);
      expect(quotaEmpty?.rowCount).toBe(0);

      const purgedGet = await fetch(`${next.baseUrl}/api/status-sessions/${sessionId}`, {
        headers: { cookie: cookieHeader },
      });
      expect(purgedGet.status).toBe(404);
      expect(((await purgedGet.json()) as { error: { code: string } }).error.code).toBe("FORBIDDEN");

      expect(await 采样业务五表(owner.saveId)).toBe(beforeTables);
    } finally {
      await hostProc!.setFaults({});
      await next.close();
    }
  }, 150_000);

  it("同一复跑驱动 verifyNextRouteFixtureStatus 在合成夹具与可选授权长档目录上走通真实 Next.js 路由", async () => {
    const synthDir = fs.mkdtempSync(path.join(os.tmpdir(), "xchao-next-driver-synth-"));
    try {
      for (const [relPath, content] of Object.entries(synthFixture.files)) {
        const dest = path.join(synthDir, relPath);
        fs.mkdirSync(path.dirname(dest), { recursive: true });
        fs.writeFileSync(dest, content);
      }
      const targetFixtureDir = process.env.XCHAO_V2_LONG_FIXTURE_DIR || synthDir;
      const report = await verifyNextRouteFixtureStatus({
        databaseUrl: LOOPBACK_DATABASE_URL!,
        fixtureDir: targetFixtureDir,
        artifactId: FROZEN_ARTIFACT_ID,
        pythonBin: PYTHON_BIN,
      });
      expect(report.stdoutMatchedDirectHost).toBe(true);
      expect(report.businessTablesZeroWrite).toBe(true);
      expect(report.hostSpawnCount).toBe(1);
      expect(report.leakedHostEnvKeys).toEqual([]);
      expect(report.elapsedMs).toBeLessThan(STATE_DELTA_V2_LIMITS.candidateEndToEndMs);
      expect(report.maxRequestJsonBytes).toBeLessThan(STATE_DELTA_V2_LIMITS.httpJsonBodyBytesExclusive);
      expect(report.maxResponseJsonBytes).toBeLessThan(STATE_DELTA_V2_LIMITS.httpJsonBodyBytesExclusive);
    } finally {
      fs.rmSync(synthDir, { recursive: true, force: true });
    }
  }, 90_000);

  it("R1 回归：同一隔离 PG 双库验证驱动目标不一致时三条候选路由均在接库造宿主前 404，正常回环库仍可执行", async () => {
    const { sql: adminSql } = 要求PG();
    const suffix = randomUUID().replace(/-/g, "").slice(0, 10);
    const guardDbName = `xchao200_guard_test_${suffix}`;
    const shadowDbName = `xchao200_review_shadow_${suffix}`;

    const 构造库连接串 = (dbName: string): string => {
      const url = new URL(LOOPBACK_DATABASE_URL!);
      url.pathname = `/${dbName}`;
      url.search = "";
      url.hash = "";
      return url.toString();
    };

    const 初始化指定测试库 = async (targetUrl: string): Promise<{
      saveId: string;
      signature: string;
    }> => {
      const dbSql = postgres(targetUrl, { max: 4, prepare: false });
      const dbOrm = drizzle(dbSql, { schema });
      try {
        await dbSql.unsafe("create schema if not exists public");
        const migrationsDir = path.resolve(process.cwd(), "drizzle");
        const files = fs.readdirSync(migrationsDir).filter((f) => f.endsWith(".sql")).sort();
        for (const f of files) {
          const sqlSrc = fs.readFileSync(path.join(migrationsDir, f), "utf8");
          for (const stmt of 拆分SQL(sqlSrc)) {
            try {
              await dbSql.unsafe(stmt);
            } catch (err) {
              const msg = err instanceof Error ? err.message : String(err);
              if (!/already exists/i.test(msg)) throw err;
            }
          }
        }

        await dbSql.unsafe(
          "insert into public.app_user (id,email,role,allowed) values ($1,$2,'admin',true) on conflict (id) do nothing",
          [DEFAULT_USER_ID, DEFAULT_USER_EMAIL],
        );
        const saveId = randomUUID();
        const manifest = getEngineManifest();
        const resolved = resolveArtifactExecution(FROZEN_ARTIFACT_ID, process.cwd(), manifest);
        await dbSql.unsafe(
          "insert into public.save (id,user_id,name,rules_version,version) values ($1,$2,'R1双库回归测试档',$3,0)",
          [saveId, DEFAULT_USER_ID, FROZEN_ARTIFACT_ID],
        );
        const worldBytes = synthFixture.files["world.json"]!;
        const worldText = worldBytes.toString("utf8");
        const binding = createSystemInitBinding({
          saveId,
          userId: DEFAULT_USER_ID,
          saveVersion: 0,
          worldBytes,
          npzBytes: synthFixture.files["abm_state.npz"] ?? null,
          artifact: resolved.artifact,
        });
        const bindingBytes = Buffer.from(JSON.stringify(binding), "utf8");
        const allFiles: Record<string, Buffer> = {
          ...synthFixture.files,
          "system/version_binding.json": bindingBytes,
        };
        for (const [relPath, content] of Object.entries(allFiles)) {
          await dbOrm.insert(schema.saveFile).values({
            saveId,
            path: relPath,
            content,
            size: content.byteLength,
            sha256: sha256Hex(content),
          });
        }
        await dbOrm.insert(schema.worldState).values({
          saveId,
          turn: 0,
          dateLabel: "崇祯元年正月上旬",
          worldText,
          worldJson: JSON.parse(worldText),
        });
        await dbOrm.transaction(async (tx) => {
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
        return { saveId, signature: binding.signature! };
      } finally {
        await dbSql.end({ timeout: 5 });
      }
    };

    const 采样指定库五表 = async (targetSql: Sql, saveId: string): Promise<string> => {
      const saveRows = await targetSql`select id, user_id, version, rules_version, updated_at from public.save where id = ${saveId}::uuid`;
      const fileRows = await targetSql`select path, size, sha256 from public.save_file where save_id = ${saveId}::uuid order by path`;
      const wsRows = await targetSql`select turn, date_label, md5(world_text) as world_md5, updated_at from public.world_state where save_id = ${saveId}::uuid`;
      const evRows = await targetSql`select count(*)::int as c from public.event_log where save_id = ${saveId}::uuid`;
      const trRows = await targetSql`select count(*)::int as c from public.tick_run where save_id = ${saveId}::uuid`;
      return JSON.stringify({ saveRows, fileRows, wsRows, evRows, trRows });
    };

    let guardSql: Sql | undefined;
    let shadowSql: Sql | undefined;
    let nextBlocked: LocalNextServerHandle | undefined;
    let nextClean: LocalNextServerHandle | undefined;

    try {
      await adminSql.unsafe(`create database "${guardDbName}"`);
      await adminSql.unsafe(`create database "${shadowDbName}"`);

      const guardDsn = 构造库连接串(guardDbName);
      const shadowDsn = 构造库连接串(shadowDbName);

      const guardSave = await 初始化指定测试库(guardDsn);
      const shadowSave = await 初始化指定测试库(shadowDsn);

      // 1. 路径指向 guard_test，但查询参数 ?database=... 企图将真实驱动切换到 shadow 库
      const overrideDsn = `${guardDsn}?database=${shadowDbName}`;
      nextBlocked = await 启动隔离Next({ DATABASE_URL: overrideDsn });
      const { cookieHeader: blockedCookie } = await loginViaRealNextLogin(nextBlocked.baseUrl, appPassword);
      const statsBeforeBlocked = await hostProc!.getStats();

      const fakeSessionId = randomUUID();
      const postRes = await fetch(`${nextBlocked.baseUrl}/api/saves/${shadowSave.saveId}/status`, {
        method: "POST",
        redirect: "manual",
        headers: { cookie: blockedCookie, "content-type": "application/json" },
        body: JSON.stringify({
          protocol: STATE_DELTA_V2_PROTOCOL,
          saveId: shadowSave.saveId,
          requestKey: randomUUID(),
        }),
      });
      const getRes = await fetch(`${nextBlocked.baseUrl}/api/status-sessions/${fakeSessionId}`, {
        redirect: "manual",
        headers: { cookie: blockedCookie },
      });
      const retryRes = await fetch(`${nextBlocked.baseUrl}/api/status-sessions/${fakeSessionId}/retry`, {
        method: "POST",
        redirect: "manual",
        headers: { cookie: blockedCookie, "content-type": "application/json" },
        body: JSON.stringify({ protocol: STATE_DELTA_V2_PROTOCOL, expectedGeneration: 1 }),
      });

      expect(postRes.status).toBe(404);
      expect(getRes.status).toBe(404);
      expect(retryRes.status).toBe(404);
      expect(await postRes.json()).toEqual({ error: "Not Found" });
      expect(await getRes.json()).toEqual({ error: "Not Found" });
      expect(await retryRes.json()).toEqual({ error: "Not Found" });

      const statsAfterBlocked = await hostProc!.getStats();
      expect(statsAfterBlocked.hostSpawnCount).toBe(statsBeforeBlocked.hostSpawnCount);
      expect(statsAfterBlocked.requestsCount).toBe(statsBeforeBlocked.requestsCount);

      const activityRows = await adminSql<{ datname: string; c: number }[]>`
        select datname, count(*)::int as c
        from pg_stat_activity
        where datname in (${guardDbName}, ${shadowDbName})
        group by datname
      `;
      expect(activityRows).toEqual([]);

      shadowSql = postgres(shadowDsn, { max: 2, prepare: false });
      const shadowSessions = await shadowSql`select count(*)::int as c from public.state_delta_v2_session`;
      expect(shadowSessions[0]?.c).toBe(0);

      await nextBlocked.close();
      nextBlocked = undefined;

      // 2. 使用干净、路径与驱动一致的回环测试库 DSN 时，三条路由链正常完成且只写入目标 guard 库
      guardSql = postgres(guardDsn, { max: 2, prepare: false });
      const [dbIdentity] = await guardSql<{ current_database: string }[]>`select current_database()`;
      expect(dbIdentity?.current_database).toBe(guardDbName);
      const beforeGuardTables = await 采样指定库五表(guardSql, guardSave.saveId);

      nextClean = await 启动隔离Next({ DATABASE_URL: guardDsn });
      const { cookieHeader: cleanCookie } = await loginViaRealNextLogin(nextClean.baseUrl, appPassword);
      const requestKey = randomUUID();
      const execRes = await fetch(`${nextClean.baseUrl}/api/saves/${guardSave.saveId}/status`, {
        method: "POST",
        redirect: "manual",
        headers: { cookie: cleanCookie, "content-type": "application/json" },
        body: JSON.stringify({
          protocol: STATE_DELTA_V2_PROTOCOL,
          saveId: guardSave.saveId,
          requestKey,
        }),
      });
      expect(execRes.status).toBe(200);
      const execJson = (await execRes.json()) as {
        status: string;
        sessionId: string;
        stdout: string;
      };
      expect(execJson.status).toBe("completed");
      expect(execJson.stdout).toBe(synthFixture.directStdout);

      const sessionRes = await fetch(`${nextClean.baseUrl}/api/status-sessions/${execJson.sessionId}`, {
        redirect: "manual",
        headers: { cookie: cleanCookie },
      });
      expect(sessionRes.status).toBe(200);

      const guardSessions = await guardSql`select count(*)::int as c from public.state_delta_v2_session`;
      const shadowSessionsAfter = await shadowSql`select count(*)::int as c from public.state_delta_v2_session`;
      expect(guardSessions[0]?.c).toBe(1);
      expect(shadowSessionsAfter[0]?.c).toBe(0);
      expect(await 采样指定库五表(guardSql, guardSave.saveId)).toBe(beforeGuardTables);
    } finally {
      await nextBlocked?.close().catch(() => {});
      await nextClean?.close().catch(() => {});
      await guardSql?.end({ timeout: 5 }).catch(() => {});
      await shadowSql?.end({ timeout: 5 }).catch(() => {});
      await adminSql.unsafe(
        "select pg_terminate_backend(pid) from pg_stat_activity where datname = any($1) and pid <> pg_backend_pid()",
        [[guardDbName, shadowDbName]],
      ).catch(() => {});
      await adminSql.unsafe(`drop database if exists "${guardDbName}"`).catch(() => {});
      await adminSql.unsafe(`drop database if exists "${shadowDbName}"`).catch(() => {});
    }
  }, 150_000);
});
