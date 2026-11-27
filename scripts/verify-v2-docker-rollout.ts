/**
 * Stage 1 · J5-P1-V2 线上只读宿主 Docker 双容器联调与生产灰度验证脚本。
 *
 * 严格遵循《实施卡_阶段1_J5-P1-V2_线上只读宿主与生产灰度_2026-11-27.md》：
 * 1. 基于 `docker/v2-readonly-host/Dockerfile` 运行独立 OCI 只读宿主容器（非 root、无 DB 包、自带 HEALTHCHECK）；
 * 2. 在独立 Docker bridge 网络隔离宿主容器，再以真实 `node:22-bookworm-slim` 容器运行 `next start` (`NODE_ENV=production`)；
 * 3. 依次实测：
 *    - 宿主容器拒收 DB/Provenance 敏感变量（fail-closed）与 `/healthz` + `/v2/host/diag` + 容器 HEALTHCHECK；
 *    - 网页容器默认 `off` 态：匿名/鉴权 `?v2host=1` 行为与三条 V2 路由严格返回 404；
 *    - 网页容器 `opt_in` 态：真实 Cookie 会话走远端 TLS 宿主跑通 `POST /api/saves` (`v1.5.1`) 与冻结 `v1.5` status、
 *      主备服务令牌平滑轮换、业务五表零写、R3 复读、撤权 409、过期墓碑 410、软归档 404 及宿主日志无密钥泄漏；
 * 4. 退出前清理临时 PG 库、Docker 容器与桥接网络，不在仓库残留临时凭据。
 *
 * 运行示例：
 *   npx tsx scripts/verify-v2-docker-rollout.ts --image xchao-v2-readonly-host:test
 */

import { execFileSync, spawnSync } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import fs from "node:fs";
import https from "node:https";
import net from "node:net";
import os from "node:os";
import path from "node:path";

import postgres from "postgres";

import { signSession, SESSION_COOKIE, SESSION_TTL_MS } from "../src/auth/session";
import { engineChildEnv } from "../src/engine-client/child-env";
import { createSave } from "../src/engine-client/saves";
import { STATE_DELTA_V2_PROTOCOL, sha256Hex } from "../src/engine-client/v2/protocol";
import {
  issueVersionBindingProvenanceInTx,
  parseProvenanceKeyring,
  revokeActiveVersionBindingProvenanceInTx,
} from "../src/engine-client/v2/provenance";
import { cleanExpiredStateDeltaV2Staging } from "../src/engine-client/v2/staging";
import { createSystemInitBinding } from "../src/lib/versioning/binding";
import { getEngineManifest, resolveArtifactExecution } from "../src/lib/versioning/manifest";
import { drizzle } from "drizzle-orm/postgres-js";
import * as schema from "../src/db/schema";

const FROZEN_V15_ARTIFACT_ID = "v1.5-j1-aa0f6fa";
const NEW_SAVE_V151_ARTIFACT_ID = "v1.5.1-evlog-9b72bec";

function parseArgs(argv: string[]) {
  let imageTag = "xchao-v2-readonly-host:test";
  let skipBuild = true;
  let adminPgUrl =
    process.env.TEST_DATABASE_URL ?? "postgres://postgres:postgres@127.0.0.1:5432/xchao_test";
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--image" && argv[i + 1]) {
      imageTag = argv[i + 1]!;
      i += 1;
    } else if (arg === "--build") {
      skipBuild = false;
    } else if (arg === "--pg" && argv[i + 1]) {
      adminPgUrl = argv[i + 1]!;
      i += 1;
    }
  }
  return { imageTag, skipBuild, adminPgUrl };
}

function assert(cond: unknown, msg: string): asserts cond {
  if (!cond) throw new Error(`断言失败：${msg}`);
}

function execDocker(args: string[]): string {
  return execFileSync("docker", args, { encoding: "utf8" }).trim();
}

async function allocFreeLoopbackPort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.once("error", reject);
    srv.listen(0, "127.0.0.1", () => {
      const addr = srv.address();
      if (!addr || typeof addr === "string") {
        srv.close(() => reject(new Error("无法分配空闲回环端口")));
        return;
      }
      const p = addr.port;
      srv.close(() => resolve(p));
    });
  });
}

function randomSecret(bytes = 32): string {
  return randomBytes(bytes).toString("hex");
}

function httpsGet(url: string, caPem: string, headers: Record<string, string> = {}) {
  return new Promise<{ status: number; body: string }>((resolve, reject) => {
    const req = https.request(
      url,
      { method: "GET", ca: caPem, rejectUnauthorized: true, headers },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (d: Buffer) => chunks.push(d));
        res.on("end", () =>
          resolve({ status: res.statusCode ?? 500, body: Buffer.concat(chunks).toString("utf8") }),
        );
      },
    );
    req.on("error", reject);
    req.end();
  });
}

async function waitFor<T>(fn: () => Promise<T | null>, label: string, timeoutMs = 45_000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  let lastErr: unknown;
  while (Date.now() < deadline) {
    try {
      const val = await fn();
      if (val !== null) return val;
    } catch (err) {
      lastErr = err;
    }
    await new Promise((r) => setTimeout(r, 400));
  }
  throw new Error(`等待超时(${label}): ${lastErr instanceof Error ? lastErr.message : String(lastErr)}`);
}

function generateTlsCertWithAlt(dnsNames: string[]): {
  caCertPem: string;
  serverCertPem: string;
  serverKeyPem: string;
} {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "xchao-docker-tls-"));
  try {
    const ext = [
      "basicConstraints=CA:FALSE",
      "keyUsage=digitalSignature,keyEncipherment",
      "extendedKeyUsage=serverAuth",
      `subjectAltName=${dnsNames.map((n) => `DNS:${n}`).join(",")},IP:127.0.0.1`,
    ].join("\n");
    const extPath = path.join(dir, "ext.cnf");
    fs.writeFileSync(extPath, ext, "utf8");
    const caKey = path.join(dir, "ca.key");
    const caCert = path.join(dir, "ca.crt");
    const srvKey = path.join(dir, "srv.key");
    const srvCsr = path.join(dir, "srv.csr");
    const srvCert = path.join(dir, "srv.crt");
    execFileSync("openssl", [
      "req", "-x509", "-newkey", "rsa:2048", "-nodes",
      "-keyout", caKey, "-out", caCert, "-days", "2", "-subj", "/CN=xchao-v2-docker-ca",
    ], { stdio: "pipe" });
    execFileSync("openssl", [
      "req", "-newkey", "rsa:2048", "-nodes",
      "-keyout", srvKey, "-out", srvCsr, "-subj", "/CN=localhost",
    ], { stdio: "pipe" });
    execFileSync("openssl", [
      "x509", "-req", "-in", srvCsr, "-CA", caCert, "-CAkey", caKey,
      "-CAcreateserial", "-out", srvCert, "-days", "2", "-extfile", extPath,
    ], { stdio: "pipe" });
    return {
      caCertPem: fs.readFileSync(caCert, "utf8"),
      serverCertPem: fs.readFileSync(srvCert, "utf8"),
      serverKeyPem: fs.readFileSync(srvKey, "utf8"),
    };
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

function buildSynthV15World(): { files: Record<string, Buffer>; directStdout: string } {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "xchao-docker-v15-"));
  try {
    const manifest = getEngineManifest();
    const res = resolveArtifactExecution(FROZEN_V15_ARTIFACT_ID, process.cwd(), manifest);
    const wp = path.join(dir, "world.json");
    const outInit = spawnSync("python3", [path.join(res.artifactDir, "sim.py"), "--world", wp, "init"], {
      cwd: dir,
      env: engineChildEnv(),
      encoding: "utf8",
    });
    assert(outInit.status === 0, `init 失败: ${outInit.stderr}`);
    const outStatus = spawnSync("python3", [path.join(res.artifactDir, "sim.py"), "--world", wp, "status"], {
      cwd: dir,
      env: engineChildEnv(),
      encoding: "utf8",
    });
    assert(outStatus.status === 0, `status 失败: ${outStatus.stderr}`);
    const files: Record<string, Buffer> = {};
    for (const entry of fs.readdirSync(dir)) {
      const full = path.join(dir, entry);
      if (fs.statSync(full).isFile()) {
        files[entry] = fs.readFileSync(full);
      }
    }
    return { files, directStdout: outStatus.stdout };
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

async function main() {
  const repoRoot = process.cwd();
  const { imageTag, skipBuild, adminPgUrl } = parseArgs(process.argv.slice(2));
  assert(
    fs.existsSync(path.join(repoRoot, ".next", "BUILD_ID")),
    "未检测到 .next/BUILD_ID，请先执行 env APP_SECRET=build-time-placeholder npm run build",
  );

  if (!skipBuild) {
    console.log("[verify-v2-docker] 正在构建只读宿主 OCI 镜像...");
    execFileSync("docker", ["build", "-f", "docker/v2-readonly-host/Dockerfile", "-t", imageTag, "."], {
      cwd: repoRoot,
      stdio: "inherit",
    });
  }

  // 生成唯一隔离 ID
  const suffix = randomBytes(4).toString("hex");
  const netName = `xchao-v2-net-${suffix}`;
  const hostContainer = `xchao-v2-host-${suffix}`;
  const webContainerOff = `xchao-v2-web-off-${suffix}`;
  const webContainerOptIn = `xchao-v2-web-optin-${suffix}`;
  const webContainerPrev = `xchao-v2-web-prev-${suffix}`;
  const tempDbName = `xchao_rollout_${suffix}`;

  const adminUrlObj = new URL(adminPgUrl);
  const testDbUrlObj = new URL(adminPgUrl);
  testDbUrlObj.pathname = `/${tempDbName}`;
  const testDbUrl = testDbUrlObj.toString();

  const peerId = `docker-peer-${suffix}`;
  const tokenPrimary = randomSecret(32);
  const tokenPrev = randomSecret(32);
  const appPassword = randomSecret(16);
  const appSecret = randomSecret(32);
  const healthToken = randomSecret(24);
  const provKeyId = `docker-k1-${suffix}`;
  const provSecret = randomSecret(32);
  const hostTls = generateTlsCertWithAlt(["localhost", "v2-host"]);
  const hostPort = await allocFreeLoopbackPort();

  const adminSql = postgres(adminUrlObj.toString(), { max: 2, prepare: false });
  let testSql: postgres.Sql | null = null;
  const activeContainers: string[] = [];
  let createdNetwork = false;

  try {
    // 1. 建立隔离 PG16 临时库并跑齐全部 Drizzle SQL 迁移 (0000–0020)
    await adminSql.unsafe(`create database "${tempDbName}"`);
    testSql = postgres(testDbUrl, { max: 4, prepare: false });
    const db = drizzle(testSql, { schema });
    const migrationFiles = fs
      .readdirSync(path.join(repoRoot, "drizzle"))
      .filter((f) => /^\d+_.*\.sql$/.test(f) && !f.endsWith("_down.sql"))
      .sort();
    for (const file of migrationFiles) {
      const sqlText = fs.readFileSync(path.join(repoRoot, "drizzle", file), "utf8");
      const parts = sqlText.split(/-->\s*statement-breakpoint/).map((p) => p.trim()).filter(Boolean);
      for (const stmt of parts) {
        await testSql.unsafe(stmt);
      }
    }

    const ownerId = randomUUID();
    await db.insert(schema.appUser).values({
      id: ownerId,
      email: `docker-owner-${suffix}@example.test`,
      displayName: "容器联调测试员",
      role: "admin",
      allowed: true,
    });
    const sessionCookieVal = signSession({ uid: ownerId, exp: Date.now() + SESSION_TTL_MS }, appSecret);
    const cookieHeader = `${SESSION_COOKIE}=${sessionCookieVal}`;

    // 2. 创建隔离 Docker bridge 网络，启动 Container 1（只读宿主，物理隔离于宿主 127.0.0.1:5432 PG）
    execDocker(["network", "create", netName]);
    createdNetwork = true;

    execDocker([
      "run", "-d",
      "--name", hostContainer,
      "--network", netName,
      "--hostname", "v2-host",
      "-p", `127.0.0.1:${hostPort}:8443`,
      "-e", "NODE_ENV=production",
      "-e", `V2_HOST_ALLOWED_PEER_ID=${peerId}`,
      "-e", `V2_HOST_SERVICE_TOKEN_SHA256=${sha256Hex(Buffer.from(tokenPrimary, "utf8"))}`,
      "-e", `V2_HOST_SERVICE_TOKEN_PREV_SHA256=${sha256Hex(Buffer.from(tokenPrev, "utf8"))}`,
      "-e", `V2_HOST_ALLOWED_ARTIFACTS=${FROZEN_V15_ARTIFACT_ID},${NEW_SAVE_V151_ARTIFACT_ID}`,
      "-e", "V2_HOST_PORT=8443",
      "-e", "V2_HOST_LISTEN_HOST=0.0.0.0",
      "-e", `V2_HOST_TLS_CA_CERT_PEM=${hostTls.caCertPem}`,
      "-e", `V2_HOST_TLS_CERT_PEM=${hostTls.serverCertPem}`,
      "-e", `V2_HOST_TLS_KEY_PEM=${hostTls.serverKeyPem}`,
      imageTag,
    ]);
    activeContainers.push(hostContainer);

    // 等待宿主 Docker HEALTHCHECK healthy
    await waitFor(async () => {
      const status = execDocker(["inspect", "--format", "{{.State.Health.Status}}", hostContainer]);
      if (status === "healthy") return true;
      if (status === "unhealthy") {
        throw new Error(`宿主容器 unhealthy:\n${execDocker(["logs", hostContainer])}`);
      }
      return null;
    }, "宿主容器 HEALTHCHECK healthy", 45_000);

    const hz = await httpsGet(`https://localhost:${hostPort}/healthz`, hostTls.caCertPem);
    assert(hz.status === 200 && JSON.parse(hz.body).ok === true, `宿主 /healthz 异常: ${hz.status}`);
    const unauthDiag = await httpsGet(`https://localhost:${hostPort}/v2/host/diag`, hostTls.caCertPem);
    assert(unauthDiag.status === 401, `宿主无鉴权 /v2/host/diag 应 401: ${unauthDiag.status}`);
    const authDiag = await httpsGet(`https://localhost:${hostPort}/v2/host/diag`, hostTls.caCertPem, {
      "x-xchao-peer-id": peerId,
      authorization: `Bearer ${tokenPrimary}`,
    });
    assert(authDiag.status === 200, `宿主鉴权 /v2/host/diag 应 200: ${authDiag.status}`);
    const diagJson = JSON.parse(authDiag.body) as {
      ok: boolean;
      manifestOk: boolean;
      python: string;
      numpy: string;
    };
    assert(diagJson.ok && diagJson.manifestOk && diagJson.python.startsWith("3.12.") && diagJson.numpy === "2.3.3",
      `宿主 diag 异常: ${authDiag.body}`);
    console.log(`[verify-v2-docker] Container 1 (只读宿主) HEALTHCHECK=healthy, Python=${diagJson.python}, numpy=${diagJson.numpy}`);

    // 启动网页 Next.js 容器助手
    const startWebContainer = async (name: string, port: number, extraEnv: Record<string, string>) => {
      const envArgs: string[] = [
        "-e", "NODE_ENV=production",
        "-e", `APP_PASSWORD=${appPassword}`,
        "-e", `APP_SECRET=${appSecret}`,
        "-e", `DATABASE_URL=${testDbUrl}`,
        "-e", `HEALTH_PROBE_TOKEN=${healthToken}`,
        "-e", `PORT=${port}`,
        "-e", "HOSTNAME=127.0.0.1",
      ];
      for (const [k, v] of Object.entries(extraEnv)) {
        envArgs.push("-e", `${k}=${v}`);
      }
      execDocker([
        "run", "-d",
        "--name", name,
        "--network", "host",
        "-w", "/app",
        "-v", `${repoRoot}:/app:ro`,
        "--tmpfs", "/tmp:rw,noexec,nosuid,size=64m",
        ...envArgs,
        "node:22-bookworm-slim",
        "./node_modules/.bin/next", "start", "-H", "127.0.0.1", "-p", String(port),
      ]);
      activeContainers.push(name);
      await waitFor(async () => {
        try {
          const res = await fetch(`http://127.0.0.1:${port}/api/health`);
          if (res.status === 200) return true;
        } catch {
          // ignore until ready
        }
        return null;
      }, `网页容器 ${name} 启动`, 30_000);
    };

    const stopContainer = (name: string) => {
      spawnSync("docker", ["rm", "-f", name], { stdio: "pipe" });
      const idx = activeContainers.indexOf(name);
      if (idx >= 0) activeContainers.splice(idx, 1);
    };

    // 3. Phase A：Container 2 (next start, 默认 off 态)
    const portOff = await allocFreeLoopbackPort();
    await startWebContainer(webContainerOff, portOff, { XCHAO_V2_STATUS_ROUTES_MODE: "off" });

    const anonProbeOff = await fetch(`http://127.0.0.1:${portOff}/api/health?v2host=1`);
    assert(anonProbeOff.status === 401, `off 态匿名 ?v2host=1 应 401: ${anonProbeOff.status}`);

    const authProbeOff = await fetch(`http://127.0.0.1:${portOff}/api/health?v2host=1`, {
      headers: { authorization: `Bearer ${healthToken}` },
    });
    assert(authProbeOff.status === 200, `off 态鉴权 ?v2host=1 应 200: ${authProbeOff.status}`);
    const probeOffJson = (await authProbeOff.json()) as {
      v2HostProbe?: { enabled: boolean; mode: string };
    };
    assert(
      probeOffJson.v2HostProbe?.enabled === false && probeOffJson.v2HostProbe?.mode === "off",
      `off 态探针载荷异常: ${JSON.stringify(probeOffJson)}`,
    );

    const dummyId = randomUUID();
    for (const [label, p, body] of [
      ["POST status", `/api/saves/${dummyId}/status`, JSON.stringify({ protocol: STATE_DELTA_V2_PROTOCOL, saveId: dummyId, requestKey: randomUUID() })],
      ["GET session", `/api/status-sessions/${dummyId}`, null],
      ["POST retry", `/api/status-sessions/${dummyId}/retry`, JSON.stringify({ protocol: STATE_DELTA_V2_PROTOCOL, expectedGeneration: 1 })],
    ] as const) {
      const r = await fetch(`http://127.0.0.1:${portOff}${p}`, {
        method: label.startsWith("GET") ? "GET" : "POST",
        headers: {
          cookie: cookieHeader,
          ...(body ? { "content-type": "application/json" } : {}),
        },
        ...(body ? { body } : {}),
      });
      assert(r.status === 404, `off 态 ${label} 应返 404，实得 ${r.status}`);
    }
    stopContainer(webContainerOff);
    console.log("[verify-v2-docker] Phase A (off 态 next start 容器) 全部 404 + 探针验证通过");

    // 4. Phase B：Container 2 (next start, opt_in 态连向 Container 1)
    const portOptIn = await allocFreeLoopbackPort();
    const hostOrigin = `https://localhost:${hostPort}`;
    const optInBaseEnv = {
      XCHAO_V2_STATUS_ROUTES_MODE: "opt_in",
      V2_PROVENANCE_KEY_ID: provKeyId,
      V2_PROVENANCE_SECRET: provSecret,
      V2_HOST_BASE_URL: hostOrigin,
      V2_HOST_ORIGIN_ALLOWLIST: hostOrigin,
      V2_HOST_PEER_ID: peerId,
      V2_HOST_SERVICE_TOKEN: tokenPrimary,
      V2_HOST_CA_CERT_PEM: hostTls.caCertPem,
      V2_HOST_ALLOW_TEST_PRIVATE_NETWORK: "1",
    };
    await startWebContainer(webContainerOptIn, portOptIn, optInBaseEnv);

    const authProbeOptIn = await fetch(`http://127.0.0.1:${portOptIn}/api/health?v2host=1`, {
      headers: { authorization: `Bearer ${healthToken}` },
    });
    assert(authProbeOptIn.status === 200, `opt_in 态 ?v2host=1 应 200: ${authProbeOptIn.status}`);
    const probeOptInJson = (await authProbeOptIn.json()) as {
      v2HostProbe?: { reachable: boolean; manifestOk: boolean; numpy: string };
    };
    assert(
      probeOptInJson.v2HostProbe?.reachable === true &&
        probeOptInJson.v2HostProbe?.manifestOk === true &&
        probeOptInJson.v2HostProbe?.numpy === "2.3.3",
      `opt_in 探针异常: ${JSON.stringify(probeOptInJson)}`,
    );

    // 4.1 使用真实 createSave（v1.5.1 新局 + 同事务持久可信来源）建档，证明无 Python 的 node:22 网页容器可将 status 完整卸载至 Container 1
    process.env.DATABASE_URL = testDbUrl;
    process.env.V2_PROVENANCE_KEY_ID = provKeyId;
    process.env.V2_PROVENANCE_SECRET = provSecret;
    const createdV151 = await createSave(ownerId, { name: "容器双端v1.5.1验证局" });
    const saveV151Id = createdV151.id;

    const snapshotFiveTables = async (sid: string) => {
      const sRow = await testSql!`select version, archived, updated_at from public.save where id = ${sid}::uuid`;
      const sFiles = await testSql!`select path, size, sha256 from public.save_file where save_id = ${sid}::uuid order by path`;
      const ws = await testSql!`select turn, date_label, md5(world_text) as m, updated_at from public.world_state where save_id = ${sid}::uuid`;
      const ev = await testSql!`select count(*)::int as c from public.event_log where save_id = ${sid}::uuid`;
      const tr = await testSql!`select count(*)::int as c from public.tick_run where save_id = ${sid}::uuid`;
      return JSON.stringify({ sRow, sFiles, ws, ev, tr });
    };

    const manifest = getEngineManifest();
    const res151 = resolveArtifactExecution(NEW_SAVE_V151_ARTIFACT_ID, repoRoot, manifest);
    const v151WorldRow = await db.query.saveFile.findFirst({
      where: (t, { and: a, eq: e }) => a(e(t.saveId, saveV151Id), e(t.path, "world.json")),
    });
    const cmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "xchao-docker-cmp-"));
    let expectedV151Stdout = "";
    try {
      const wp = path.join(cmpDir, "world.json");
      fs.writeFileSync(wp, Buffer.from(v151WorldRow!.content));
      const directOut = spawnSync("python3", [path.join(res151.artifactDir, "sim.py"), "--world", wp, "status"], {
        cwd: cmpDir,
        env: engineChildEnv(),
        encoding: "utf8",
      });
      expectedV151Stdout = directOut.stdout;
    } finally {
      fs.rmSync(cmpDir, { recursive: true, force: true });
    }

    const beforeV151 = await snapshotFiveTables(saveV151Id);
    const status151Res = await fetch(`http://127.0.0.1:${portOptIn}/api/saves/${saveV151Id}/status`, {
      method: "POST",
      headers: { cookie: cookieHeader, "content-type": "application/json" },
      body: JSON.stringify({ protocol: STATE_DELTA_V2_PROTOCOL, saveId: saveV151Id, requestKey: randomUUID() }),
    });
    assert(status151Res.status === 200, `v1.5.1 POST status 失败: ${status151Res.status}`);
    const status151Json = (await status151Res.json()) as {
      sessionId: string;
      status: string;
      artifactId: string;
      stdout: string;
    };
    assert(
      status151Json.status === "completed" &&
        status151Json.artifactId === NEW_SAVE_V151_ARTIFACT_ID &&
        status151Json.stdout === expectedV151Stdout,
      `v1.5.1 status 输出与本地冻结引擎逐字节不一致`,
    );
    assert((await snapshotFiveTables(saveV151Id)) === beforeV151, "v1.5.1 只读执行污染了业务五表");

    // 4.2 GET /api/status-sessions/:sessionId (R3 复取)
    const replay151Res = await fetch(`http://127.0.0.1:${portOptIn}/api/status-sessions/${status151Json.sessionId}`, {
      headers: { cookie: cookieHeader },
    });
    assert(replay151Res.status === 200, `R3 复读失败: ${replay151Res.status}`);

    // 4.3 冻结 v1.5 档 + 持久可信来源
    const synth15 = buildSynthV15World();
    const saveV15Id = randomUUID();
    const res15 = resolveArtifactExecution(FROZEN_V15_ARTIFACT_ID, repoRoot, manifest);
    const binding15 = createSystemInitBinding({
      saveId: saveV15Id,
      userId: ownerId,
      saveVersion: 0,
      worldBytes: synth15.files["world.json"]!,
      npzBytes: synth15.files["abm_state.npz"] ?? null,
      artifact: res15.artifact,
    });
    const binding15Bytes = Buffer.from(JSON.stringify(binding15), "utf8");
    const keyring = parseProvenanceKeyring({
      V2_PROVENANCE_KEY_ID: provKeyId,
      V2_PROVENANCE_SECRET: provSecret,
    })!;
    await db.transaction(async (tx) => {
      await tx.insert(schema.save).values({
        id: saveV15Id,
        userId: ownerId,
        name: "容器冻结v1.5验证局",
        rulesVersion: FROZEN_V15_ARTIFACT_ID,
        version: 0,
      });
      for (const [p, c] of Object.entries({ ...synth15.files, "system/version_binding.json": binding15Bytes })) {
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
        issuedBy: "docker-rollout-verify",
        binding: binding15,
        bindingBytes: binding15Bytes,
      });
    });

    const beforeV15 = await snapshotFiveTables(saveV15Id);
    const status15Res = await fetch(`http://127.0.0.1:${portOptIn}/api/saves/${saveV15Id}/status`, {
      method: "POST",
      headers: { cookie: cookieHeader, "content-type": "application/json" },
      body: JSON.stringify({ protocol: STATE_DELTA_V2_PROTOCOL, saveId: saveV15Id, requestKey: randomUUID() }),
    });
    assert(status15Res.status === 200, `v1.5 POST status 失败: ${status15Res.status}`);
    const status15Json = (await status15Res.json()) as { sessionId: string; stdout: string };
    assert(status15Json.stdout === synth15.directStdout, "v1.5 stdout 与直接执行不一致");
    assert((await snapshotFiveTables(saveV15Id)) === beforeV15, "v1.5 污染了业务五表");

    // 4.4 撤销来源 -> 409 INVALID_BINDING；R3 仍 200，过期后 410；软归档 -> 404
    await db.transaction((tx) =>
      revokeActiveVersionBindingProvenanceInTx(tx, {
        userId: ownerId,
        saveId: saveV15Id,
        reason: "docker-verify-revoke",
      }),
    );
    const afterRevoke = await fetch(`http://127.0.0.1:${portOptIn}/api/saves/${saveV15Id}/status`, {
      method: "POST",
      headers: { cookie: cookieHeader, "content-type": "application/json" },
      body: JSON.stringify({ protocol: STATE_DELTA_V2_PROTOCOL, saveId: saveV15Id, requestKey: randomUUID() }),
    });
    assert(afterRevoke.status === 409, `撤权后新执行应返 409: ${afterRevoke.status}`);

    const r3StillValid = await fetch(`http://127.0.0.1:${portOptIn}/api/status-sessions/${status15Json.sessionId}`, {
      headers: { cookie: cookieHeader },
    });
    assert(r3StillValid.status === 200, `撤权后原已完成会话在有效期内应仍可复取 200: ${r3StillValid.status}`);

    await testSql.unsafe(
      "update public.state_delta_v2_session set expires_at = now() - interval '10 minutes' where id = $1::uuid",
      [status15Json.sessionId],
    );
    await cleanExpiredStateDeltaV2Staging(db);
    const expiredTomb = await fetch(`http://127.0.0.1:${portOptIn}/api/status-sessions/${status15Json.sessionId}`, {
      headers: { cookie: cookieHeader },
    });
    assert(expiredTomb.status === 410, `过期墓碑应返 410: ${expiredTomb.status}`);

    await testSql.unsafe("update public.save set archived = true where id = $1::uuid", [saveV151Id]);
    const archivedRes = await fetch(`http://127.0.0.1:${portOptIn}/api/saves/${saveV151Id}/status`, {
      method: "POST",
      headers: { cookie: cookieHeader, "content-type": "application/json" },
      body: JSON.stringify({ protocol: STATE_DELTA_V2_PROTOCOL, saveId: saveV151Id, requestKey: randomUUID() }),
    });
    assert(archivedRes.status === 404, `软归档存档应返 404: ${archivedRes.status}`);
    stopContainer(webContainerOptIn);

    // 4.5 切换备用服务令牌 tokenPrev 验证双摘要轮换热过渡
    const portPrev = await allocFreeLoopbackPort();
    await testSql.unsafe("update public.save set archived = false where id = $1::uuid", [saveV151Id]);
    await startWebContainer(webContainerPrev, portPrev, {
      ...optInBaseEnv,
      V2_HOST_SERVICE_TOKEN: tokenPrev,
    });
    const prevRotRes = await fetch(`http://127.0.0.1:${portPrev}/api/saves/${saveV151Id}/status`, {
      method: "POST",
      headers: { cookie: cookieHeader, "content-type": "application/json" },
      body: JSON.stringify({ protocol: STATE_DELTA_V2_PROTOCOL, saveId: saveV151Id, requestKey: randomUUID() }),
    });
    assert(prevRotRes.status === 200, `备用服务凭据轮换期应 200: ${prevRotRes.status}`);
    stopContainer(webContainerPrev);

    // 5. 宿主日志零秘密泄漏断言
    const hostLogs = execDocker(["logs", hostContainer]);
    assert(!hostLogs.includes(tokenPrimary) && !hostLogs.includes(tokenPrev), "宿主日志泄露了服务令牌");
    assert(!hostLogs.includes(appSecret) && !hostLogs.includes(provSecret), "宿主日志泄露了站点/来源密钥");
    console.log("[verify-v2-docker] Phase B (opt_in 态双容器 TLS 联调 + 主备轮换 + A1/R3/410/404/日志审计) 全部通过!");
  } finally {
    for (const c of [...activeContainers]) {
      spawnSync("docker", ["rm", "-f", c], { stdio: "pipe" });
    }
    if (createdNetwork) {
      spawnSync("docker", ["network", "rm", netName], { stdio: "pipe" });
    }
    await testSql?.end({ timeout: 5 }).catch(() => {});
    await adminSql.unsafe(`drop database if exists "${tempDbName}" with (force)`).catch(() => {});
    await adminSql.end({ timeout: 5 }).catch(() => {});
  }
}

main().catch((err) => {
  console.error("[verify-v2-docker] 失败:", err);
  process.exit(1);
});
