import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { and, eq } from "drizzle-orm";
import { drizzle } from "drizzle-orm/postgres-js";
import postgres, { type Sql } from "postgres";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";

import * as currentUserModule from "@/auth/current-user";
import { DEFAULT_USER_EMAIL, DEFAULT_USER_ID } from "@/auth/user";
import * as dbModule from "@/db";
import * as schema from "@/db/schema";
import { POST as postCos } from "@/app/api/saves/[id]/org/zonghui/cos/route";
import { writeDirDelta } from "@/engine-client/dir";
import { engineChildEnv } from "@/engine-client/child-env";
import { createSave, importWorld } from "@/engine-client/saves";
import {
  startReadOnlyStatusHostProcess,
  type ReadOnlyHostSubprocessHandle,
} from "@/engine-client/v2/cross-process";
import {
  generateEphemeralLoopbackTlsMaterial,
  generateOpaqueCredential,
} from "@/engine-client/v2/host-auth";
import {
  resolveLocalReadOnlyRouteConfig,
  toPublicV2ErrorResponse,
} from "@/engine-client/v2/local-route-runtime";
import { assertLoopbackTestDatabaseUrl } from "@/engine-client/v2/local-test-adapter";
import {
  STATE_DELTA_V2_PROTOCOL,
  STATE_DELTA_V2_STATUS_CAPABILITY,
  sha256Hex,
} from "@/engine-client/v2/protocol";
import {
  ProvenanceConfigError,
  buildCanonicalProvenancePayload,
  computeProvenanceAttestationMac,
  issueVersionBindingProvenanceInTx,
  parseProvenanceKeyring,
  requireProvenanceKeyring,
  revokeActiveVersionBindingProvenanceInTx,
  verifyProvenanceRecordSync,
  type ProvenanceKeyring,
} from "@/engine-client/v2/provenance";
import { createReadOnlyStatusService } from "@/engine-client/v2/status-service";
import { ambientSecrets, redactLog } from "@/lib/redact";
import { createSystemInitBinding } from "@/lib/versioning/binding";
import { checkReadOnlyVersionGate } from "@/lib/versioning/gate";
import { getEngineManifest, resolveArtifactExecution } from "@/lib/versioning/manifest";
import {
  runBackfillProvenance,
  runRevokeProvenance,
  runRotateProvenance,
} from "../scripts/v2-provenance-cli";
import {
  loginViaRealNextLogin,
  startLocalNextServer,
  type LocalNextServerHandle,
} from "./state-delta-v2-next-driver";

const DATABASE_URL = process.env.TEST_DATABASE_URL;
const LOOPBACK_DATABASE_URL = DATABASE_URL ? assertLoopbackTestDatabaseUrl(DATABASE_URL) : undefined;
const PYTHON_BIN = process.env.XCHAO_PYTHON_BIN || process.env.PYTHON_BIN || "python3";
const ARTIFACT_V14 = "v1.4-j2-4f3cf19";
const ARTIFACT_V15 = "v1.5-j1-aa0f6fa";
const ARTIFACT_V151 = "v1.5.1-evlog-9b72bec";

const PG描述 = LOOPBACK_DATABASE_URL ? describe : describe.skip;

function 拆分SQL(source: string): string[] {
  return source
    .split(/-->\s*statement-breakpoint/)
    .map((part) => part.trim())
    .filter(Boolean);
}

function 运行冻结InitAndStatus(
  artifactId: string,
  withZh = false,
): {
  files: Record<string, Buffer>;
  directStdout: string;
} {
  const manifest = getEngineManifest();
  const resolved = resolveArtifactExecution(artifactId, process.cwd(), manifest);
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "xchao-prov-synth-"));
  try {
    const worldPath = path.join(tmpDir, "world.json");
    const initProc = spawnSync(
      PYTHON_BIN,
      [path.join(resolved.artifactDir, "sim.py"), "--world", worldPath, "init"],
      { cwd: tmpDir, env: engineChildEnv(), encoding: "utf8" },
    );
    if (initProc.status !== 0) {
      throw new Error(`初始化 ${artifactId} 合成档失败：${initProc.stderr}`);
    }
    if (withZh) {
      const zhProc = spawnSync(
        PYTHON_BIN,
        [path.join(resolved.artifactDir, "sim.py"), "--world", worldPath, "zh", "on", "--by", "测试初始化开启总会"],
        { cwd: tmpDir, env: engineChildEnv(), encoding: "utf8" },
      );
      if (zhProc.status !== 0) {
        throw new Error(`初始化 ${artifactId} zh 失败：${zhProc.stderr}`);
      }
    }
    const statusProc = spawnSync(
      PYTHON_BIN,
      [path.join(resolved.artifactDir, "sim.py"), "--world", worldPath, "status"],
      { cwd: tmpDir, env: engineChildEnv(), encoding: "utf8" },
    );
    if (statusProc.status !== 0 || statusProc.stderr.length > 0) {
      throw new Error(`直接执行 ${artifactId} status 失败：${statusProc.stderr}`);
    }
    const abmPath = path.join(tmpDir, "abm_state.npz");
    const files: Record<string, Buffer> = {
      "world.json": fs.readFileSync(worldPath),
      ...(fs.existsSync(abmPath) ? { "abm_state.npz": fs.readFileSync(abmPath) } : {}),
    };
    return { files, directStdout: statusProc.stdout };
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

function 替换Db目标库名(baseDsn: string, dbName: string): string {
  const u = new URL(baseDsn);
  u.pathname = `/${dbName}`;
  u.search = "";
  return u.toString();
}

describe("J5-P1-V2 持久可信来源授权核心单测（keyring、规范化 HMAC-SHA256、7 项同步核验与脱敏）", () => {
  const savedEnv = { ...process.env };

  afterEach(() => {
    vi.restoreAllMocks();
    for (const key of Object.keys(process.env)) {
      if (!(key in savedEnv)) delete process.env[key];
    }
    Object.assign(process.env, savedEnv);
  });

  it("keyring 解析严格执行未配兼容 V1、半配/弱密钥/重名/复用站点密钥 fail-closed 与双密钥轮换窗口", () => {
    // 1. 四项全未设置时返回 null（用于保留 V1 行为）
    expect(parseProvenanceKeyring({})).toBeNull();
    expect(() => requireProvenanceKeyring({})).toThrow(ProvenanceConfigError);

    const k1Secret = "prov-k1-secret-must-be-at-least-32-bytes-long";
    const k2Secret = "prov-k2-secret-must-be-at-least-32-bytes-long";

    // 2. 半配 / 空串 / 首尾空白 / 非法 key_id / 短于 32 字节 均 fail-closed
    expect(() => parseProvenanceKeyring({ V2_PROVENANCE_KEY_ID: "k1" })).toThrow(ProvenanceConfigError);
    expect(() => parseProvenanceKeyring({ V2_PROVENANCE_SECRET: k1Secret })).toThrow(ProvenanceConfigError);
    expect(() =>
      parseProvenanceKeyring({ V2_PROVENANCE_KEY_ID: "bad key!", V2_PROVENANCE_SECRET: k1Secret }),
    ).toThrow(ProvenanceConfigError);
    expect(() =>
      parseProvenanceKeyring({ V2_PROVENANCE_KEY_ID: "k1", V2_PROVENANCE_SECRET: "too-short-secret" }),
    ).toThrow(ProvenanceConfigError);
    expect(() =>
      parseProvenanceKeyring({ V2_PROVENANCE_KEY_ID: "k1", V2_PROVENANCE_SECRET: ` ${k1Secret}` }),
    ).toThrow(ProvenanceConfigError);

    // 3. 禁止复用 APP_SECRET / ENGINE_TOKEN / CRON_SECRET
    for (const reusedVar of ["APP_SECRET", "ENGINE_TOKEN", "CRON_SECRET"] as const) {
      expect(() =>
        parseProvenanceKeyring({
          V2_PROVENANCE_KEY_ID: "k1",
          V2_PROVENANCE_SECRET: k1Secret,
          [reusedVar]: k1Secret,
        }),
      ).toThrow(ProvenanceConfigError);
    }

    // 4. PREV 缺失主密钥 / PREV 半配 / PREV 与主 key_id 重名 均 fail-closed
    expect(() =>
      parseProvenanceKeyring({
        V2_PROVENANCE_PREV_KEY_ID: "k0",
        V2_PROVENANCE_PREV_SECRET: k2Secret,
      }),
    ).toThrow(ProvenanceConfigError);
    expect(() =>
      parseProvenanceKeyring({
        V2_PROVENANCE_KEY_ID: "k1",
        V2_PROVENANCE_SECRET: k1Secret,
        V2_PROVENANCE_PREV_KEY_ID: "k0",
      }),
    ).toThrow(ProvenanceConfigError);
    expect(() =>
      parseProvenanceKeyring({
        V2_PROVENANCE_KEY_ID: "k1",
        V2_PROVENANCE_SECRET: k1Secret,
        V2_PROVENANCE_PREV_KEY_ID: "k1",
        V2_PROVENANCE_PREV_SECRET: k2Secret,
      }),
    ).toThrow(ProvenanceConfigError);

    // 5. 合法主备双密钥成功解析
    const dual = parseProvenanceKeyring({
      V2_PROVENANCE_KEY_ID: "k2",
      V2_PROVENANCE_SECRET: k2Secret,
      V2_PROVENANCE_PREV_KEY_ID: "k1",
      V2_PROVENANCE_PREV_SECRET: k1Secret,
    });
    expect(dual).not.toBeNull();
    expect(dual!.primary.keyId).toBe("k2");
    expect(dual!.prev?.keyId).toBe("k1");
  });

  it("纯同步 7 项联合校验拒绝非 active、篡改 MAC、错版本、错字节及移除 PREV 后旧 key_id", () => {
    const k1Secret = "prov-sync-k1-secret-must-exceed-32-bytes!!";
    const k2Secret = "prov-sync-k2-secret-must-exceed-32-bytes!!";
    const k1Ring = parseProvenanceKeyring({
      V2_PROVENANCE_KEY_ID: "k1",
      V2_PROVENANCE_SECRET: k1Secret,
    })!;
    const dualRing = parseProvenanceKeyring({
      V2_PROVENANCE_KEY_ID: "k2",
      V2_PROVENANCE_SECRET: k2Secret,
      V2_PROVENANCE_PREV_KEY_ID: "k1",
      V2_PROVENANCE_PREV_SECRET: k1Secret,
    })!;
    const k2OnlyRing = parseProvenanceKeyring({
      V2_PROVENANCE_KEY_ID: "k2",
      V2_PROVENANCE_SECRET: k2Secret,
    })!;

    const manifest = getEngineManifest();
    const resolved = resolveArtifactExecution(ARTIFACT_V151, process.cwd(), manifest);
    const userId = DEFAULT_USER_ID;
    const saveId = randomUUID();
    const rowId = randomUUID();
    const worldBytes = Buffer.from(JSON.stringify({ turn: 0, date: "崇祯元年正月上旬" }), "utf8");
    const binding = createSystemInitBinding({
      saveId,
      userId,
      saveVersion: 0,
      worldBytes,
      npzBytes: null,
      artifact: resolved.artifact,
    });
    const bindingBytes = Buffer.from(JSON.stringify(binding, null, 2), "utf8");
    const bindingSha256 = sha256Hex(bindingBytes);

    const canonical = buildCanonicalProvenancePayload({
      id: rowId,
      userId,
      saveId,
      artifactId: ARTIFACT_V151,
      originKind: "system_init",
      bindingSha256,
      bindingSignature: binding.signature!,
      boundAtSaveVersion: 0,
      boundStateDigest: binding.boundStateDigest,
      keyId: "k1",
    });
    expect(canonical.split("\n")[0]).toBe("xchao-v2-provenance-v1");
    expect(canonical.split("\n")).toHaveLength(11);

    const mac = computeProvenanceAttestationMac(
      {
        id: rowId,
        userId,
        saveId,
        artifactId: ARTIFACT_V151,
        originKind: "system_init",
        bindingSha256,
        bindingSignature: binding.signature!,
        boundAtSaveVersion: 0,
        boundStateDigest: binding.boundStateDigest,
        keyId: "k1",
      },
      k1Ring.primary.secretBytes,
    );

    const baseRow: typeof schema.versionBindingProvenance.$inferSelect = {
      id: rowId,
      userId,
      saveId,
      artifactId: ARTIFACT_V151,
      originKind: "system_init",
      bindingSha256,
      bindingSignature: binding.signature!,
      boundAtSaveVersion: 0,
      boundStateDigest: binding.boundStateDigest,
      keyId: "k1",
      attestationMac: mac,
      status: "active",
      issuedBy: "system_init",
      issuedAt: new Date(),
      supersedesId: null,
      supersededAt: null,
      revokedAt: null,
      revokedReason: null,
    };

    expect(
      verifyProvenanceRecordSync({
        keyring: k1Ring,
        grantRow: baseRow,
        binding,
        bindingBytes,
        ctx: { saveId, userId },
      }),
    ).toBe(true);

    // 双密钥轮换窗口内可凭 PREV 核验 k1；移除 PREV 后旧 k1 立即失效
    expect(
      verifyProvenanceRecordSync({
        keyring: dualRing,
        grantRow: baseRow,
        binding,
        bindingBytes,
        ctx: { saveId, userId },
      }),
    ).toBe(true);
    expect(
      verifyProvenanceRecordSync({
        keyring: k2OnlyRing,
        grantRow: baseRow,
        binding,
        bindingBytes,
        ctx: { saveId, userId },
      }),
    ).toBe(false);

    // 破坏第 1–7 项中的任一项均严格返回 false
    expect(
      verifyProvenanceRecordSync({
        keyring: k1Ring,
        grantRow: { ...baseRow, status: "revoked", revokedAt: new Date(), revokedReason: "revoked" },
        binding,
        bindingBytes,
        ctx: { saveId, userId },
      }),
    ).toBe(false);
    expect(
      verifyProvenanceRecordSync({
        keyring: k1Ring,
        grantRow: { ...baseRow, supersededAt: new Date() },
        binding,
        bindingBytes,
        ctx: { saveId, userId },
      }),
    ).toBe(false);
    expect(
      verifyProvenanceRecordSync({
        keyring: k1Ring,
        grantRow: { ...baseRow, artifactId: ARTIFACT_V15 },
        binding,
        bindingBytes,
        ctx: { saveId, userId },
      }),
    ).toBe(false);
    expect(
      verifyProvenanceRecordSync({
        keyring: k1Ring,
        grantRow: { ...baseRow, boundAtSaveVersion: 1 },
        binding,
        bindingBytes,
        ctx: { saveId, userId },
      }),
    ).toBe(false);
    expect(
      verifyProvenanceRecordSync({
        keyring: k1Ring,
        grantRow: baseRow,
        binding,
        bindingBytes: Buffer.from(`${bindingBytes.toString("utf8")} `, "utf8"),
        ctx: { saveId, userId },
      }),
    ).toBe(false);
    expect(
      verifyProvenanceRecordSync({
        keyring: k1Ring,
        grantRow: { ...baseRow, attestationMac: `hmac-sha256:${"0".repeat(64)}` },
        binding,
        bindingBytes,
        ctx: { saveId, userId },
      }),
    ).toBe(false);
  });

  it("ambientSecrets 与对外公开错误响应完全抹除 V2_PROVENANCE_SECRET / PREV_SECRET", async () => {
    const primarySecret = "super-sensitive-primary-provenance-secret-value-9988";
    const prevSecret = "super-sensitive-prev-provenance-secret-value-7766";
    process.env.V2_PROVENANCE_SECRET = primarySecret;
    process.env.V2_PROVENANCE_PREV_SECRET = prevSecret;

    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const leaked = new Error(`boom primary=${primarySecret} prev=${prevSecret}`);
    expect(redactLog(leaked, ambientSecrets())).not.toContain(primarySecret);
    expect(redactLog(leaked, ambientSecrets())).not.toContain(prevSecret);
    expect(redactLog(leaked, ambientSecrets())).not.toContain("9988");
    expect(redactLog(leaked, ambientSecrets())).not.toContain("7766");

    const res = toPublicV2ErrorResponse(leaked, "POST /api/saves/[id]/status");
    const json = (await res.json()) as { error: { code: string; message: string } };
    expect(res.status).toBe(502);
    expect(json.error.code).toBe("ENGINE_FAILED");
    expect(JSON.stringify(json)).not.toContain(primarySecret);
    expect(JSON.stringify(json)).not.toContain(prevSecret);
    expect(errSpy).toHaveBeenCalledTimes(1);
    const logged = String(errSpy.mock.calls[0]?.[0] ?? "");
    expect(logged).not.toContain(primarySecret);
    expect(logged).not.toContain(prevSecret);
    expect(logged).not.toContain("9988");
    expect(logged).not.toContain("7766");
  });
});

PG描述("J5-P1-V2 真 PG 迁移链、约束、双制品跨进程闭环、即时撤权、四类存档与密钥轮换", () => {
  let sqlClient!: Sql;
  let orm!: ReturnType<typeof drizzle<typeof schema>>;
  let hostProc!: ReadOnlyHostSubprocessHandle;
  let hostCaCertPem = "";
  let hostPeerId = "";
  let hostServiceToken = "";
  let tmpWorkDir = "";
  let caCertFile = "";
  let fixtureV14!: { files: Record<string, Buffer>; directStdout: string };
  let fixtureV15!: { files: Record<string, Buffer>; directStdout: string };
  let fixtureV151!: { files: Record<string, Buffer>; directStdout: string };

  const createdSaveIds: string[] = [];
  const createdUserIds: string[] = [];
  const appPassword = `prov-pg-pass-${randomUUID()}`;
  const appSecret = `prov-pg-app-secret-${randomUUID()}-${randomUUID()}`;
  const k1Id = "prov-pg-k1";
  const k1Secret = `prov-pg-k1-secret-${randomUUID()}-${randomUUID()}`;
  const k2Id = "prov-pg-k2";
  const k2Secret = `prov-pg-k2-secret-${randomUUID()}-${randomUUID()}`;

  const k1Keyring: ProvenanceKeyring = parseProvenanceKeyring({
    V2_PROVENANCE_KEY_ID: k1Id,
    V2_PROVENANCE_SECRET: k1Secret,
  })!;
  const dualKeyring: ProvenanceKeyring = parseProvenanceKeyring({
    V2_PROVENANCE_KEY_ID: k2Id,
    V2_PROVENANCE_SECRET: k2Secret,
    V2_PROVENANCE_PREV_KEY_ID: k1Id,
    V2_PROVENANCE_PREV_SECRET: k1Secret,
  })!;
  const k2OnlyRing: ProvenanceKeyring = parseProvenanceKeyring({
    V2_PROVENANCE_KEY_ID: k2Id,
    V2_PROVENANCE_SECRET: k2Secret,
  })!;

  const envBackup: Record<string, string | undefined> = {};

  function 清理来源环境变量(): void {
    delete process.env.V2_PROVENANCE_KEY_ID;
    delete process.env.V2_PROVENANCE_SECRET;
    delete process.env.V2_PROVENANCE_PREV_KEY_ID;
    delete process.env.V2_PROVENANCE_PREV_SECRET;
  }

  async function 采样业务五表(saveId: string): Promise<string> {
    const saveRows = await sqlClient`select id, user_id, version, rules_version, archived, updated_at from public.save where id = ${saveId}::uuid`;
    const fileRows = await sqlClient`select path, size, sha256 from public.save_file where save_id = ${saveId}::uuid order by path`;
    const wsRows = await sqlClient`select turn, date_label, md5(world_text) as world_md5, updated_at from public.world_state where save_id = ${saveId}::uuid`;
    const evRows = await sqlClient`select count(*)::int as c from public.event_log where save_id = ${saveId}::uuid`;
    const trRows = await sqlClient`select count(*)::int as c from public.tick_run where save_id = ${saveId}::uuid`;
    return JSON.stringify({ saveRows, fileRows, wsRows, evRows, trRows });
  }

  async function 建库种子档(options: {
    artifactId?: string;
    userId?: string;
    withBinding?: boolean;
    withActiveProvenance?: boolean;
    withZh?: boolean;
    archived?: boolean;
    keyring?: ProvenanceKeyring;
  } = {}) {
    const userId = options.userId ?? DEFAULT_USER_ID;
    const saveId = randomUUID();
    const artifactId = options.artifactId ?? ARTIFACT_V15;
    const manifest = getEngineManifest();
    const resolved = resolveArtifactExecution(artifactId, process.cwd(), manifest);
    const fixture =
      artifactId === ARTIFACT_V151
        ? fixtureV151
        : artifactId === ARTIFACT_V14
          ? fixtureV14
          : fixtureV15;

    if (userId === DEFAULT_USER_ID) {
      await sqlClient.unsafe(
        "insert into public.app_user (id,email,role,allowed) values ($1,$2,'admin',true) on conflict (id) do nothing",
        [DEFAULT_USER_ID, DEFAULT_USER_EMAIL],
      );
    } else {
      createdUserIds.push(userId);
      await sqlClient.unsafe(
        "insert into public.app_user (id,email,role,allowed) values ($1,$2,'player',true)",
        [userId, `prov-user-${userId}@example.test`],
      );
    }
    createdSaveIds.push(saveId);
    await sqlClient.unsafe(
      "insert into public.save (id,user_id,name,rules_version,version,archived) values ($1,$2,'持久来源测试档',$3,0,$4)",
      [saveId, userId, artifactId, options.archived === true],
    );

    const worldBytes = fixture.files["world.json"]!;
    const worldText = worldBytes.toString("utf8");
    const worldJson = JSON.parse(worldText) as Record<string, unknown>;
    const npzBytes = fixture.files["abm_state.npz"] ?? null;

    let bindingBytes: Buffer | null = null;
    const binding =
      options.withBinding !== false
        ? createSystemInitBinding({
            saveId,
            userId,
            saveVersion: 0,
            worldBytes,
            npzBytes,
            artifact: resolved.artifact,
          })
        : null;
    if (binding) {
      bindingBytes = Buffer.from(JSON.stringify(binding, null, 2), "utf8");
    }

    const files: Record<string, Buffer> = {
      ...fixture.files,
      "world.json": worldBytes,
      ...(bindingBytes ? { "system/version_binding.json": bindingBytes } : {}),
    };
    for (const [relPath, content] of Object.entries(files)) {
      await orm.insert(schema.saveFile).values({
        saveId,
        path: relPath,
        content,
        size: content.byteLength,
        sha256: sha256Hex(content),
      });
    }
    await orm.insert(schema.worldState).values({
      saveId,
      turn: typeof worldJson.turn === "number" ? worldJson.turn : 0,
      dateLabel: typeof worldJson.date === "string" ? worldJson.date : "崇祯元年正月上旬",
      worldText,
      worldJson,
    });

    if (options.withActiveProvenance && binding && bindingBytes) {
      await orm.transaction(async (tx) => {
        await issueVersionBindingProvenanceInTx(tx, {
          keyring: options.keyring ?? k1Keyring,
          userId,
          saveId,
          originKind: "system_init",
          issuedBy: "system_init",
          binding,
          bindingBytes: bindingBytes!,
        });
      });
    }

    return { saveId, userId, artifactId, binding, bindingBytes, worldBytes };
  }

  async function 启动Next(extraEnv: Record<string, string | undefined> = {}): Promise<LocalNextServerHandle> {
    return startLocalNextServer({
      env: {
        ...process.env,
        APP_PASSWORD: appPassword,
        APP_SECRET: appSecret,
        DATABASE_URL: LOOPBACK_DATABASE_URL!,
        XCHAO_V2_LOCAL_STATUS_ROUTES: "1",
        XCHAO_V2_LOCAL_HOST_BASE_URL: hostProc.baseUrl,
        XCHAO_V2_LOCAL_HOST_PEER_ID: hostPeerId,
        XCHAO_V2_LOCAL_HOST_SERVICE_TOKEN: hostServiceToken,
        XCHAO_V2_LOCAL_HOST_CA_CERT_FILE: caCertFile,
        V2_PROVENANCE_KEY_ID: k1Id,
        V2_PROVENANCE_SECRET: k1Secret,
        ...extraEnv,
      },
    });
  }

  beforeAll(async () => {
    for (const k of [
      "DATABASE_URL",
      "V2_PROVENANCE_KEY_ID",
      "V2_PROVENANCE_SECRET",
      "V2_PROVENANCE_PREV_KEY_ID",
      "V2_PROVENANCE_PREV_SECRET",
    ]) {
      envBackup[k] = process.env[k];
    }

    sqlClient = postgres(LOOPBACK_DATABASE_URL!, { max: 12, prepare: false });
    orm = drizzle(sqlClient, { schema });
    await sqlClient.unsafe("create schema if not exists public");
    const migrationsDir = path.resolve(process.cwd(), "drizzle");
    for (const f of fs
      .readdirSync(migrationsDir)
      .filter((x) => x.endsWith(".sql") && !x.endsWith("_down.sql"))
      .sort()) {
      for (const stmt of 拆分SQL(fs.readFileSync(path.join(migrationsDir, f), "utf8"))) {
        try {
          await sqlClient.unsafe(stmt);
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          if (!/already exists/i.test(msg)) throw err;
        }
      }
    }

    fixtureV14 = 运行冻结InitAndStatus(ARTIFACT_V14, true);
    fixtureV15 = 运行冻结InitAndStatus(ARTIFACT_V15);
    fixtureV151 = 运行冻结InitAndStatus(ARTIFACT_V151);

    tmpWorkDir = fs.mkdtempSync(path.join(os.tmpdir(), "xchao-v2-prov-suite-"));
    caCertFile = path.join(tmpWorkDir, "host-ca.pem");
    const tls = generateEphemeralLoopbackTlsMaterial();
    hostCaCertPem = tls.caCertPem;
    fs.writeFileSync(caCertFile, hostCaCertPem, "utf8");

    hostPeerId = `prov-suite-peer-${randomUUID()}`;
    hostServiceToken = generateOpaqueCredential();
    hostProc = await startReadOnlyStatusHostProcess({
      tls: { serverCertPem: tls.serverCertPem, serverKeyPem: tls.serverKeyPem },
      peerId: hostPeerId,
      serviceTokenSha256: sha256Hex(Buffer.from(hostServiceToken, "utf8")),
      allowedArtifactIds: [ARTIFACT_V15, ARTIFACT_V151],
      artifactCapabilities: {
        [ARTIFACT_V15]: [STATE_DELTA_V2_STATUS_CAPABILITY],
        [ARTIFACT_V151]: [STATE_DELTA_V2_STATUS_CAPABILITY],
      },
      pythonBin: PYTHON_BIN,
    });
  }, 60_000);

  afterEach(async () => {
    vi.restoreAllMocks();
    清理来源环境变量();
    process.env.DATABASE_URL = LOOPBACK_DATABASE_URL!;
    await hostProc.setFaults({});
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
  });

  afterAll(async () => {
    await hostProc?.close();
    await sqlClient?.end({ timeout: 5 });
    if (tmpWorkDir && fs.existsSync(tmpWorkDir)) {
      fs.rmSync(tmpWorkDir, { recursive: true, force: true });
    }
    for (const [k, v] of Object.entries(envBackup)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  });

  it("真 PG 从零（0000→0020）与从 0019 存量增量升级至 0020，并验证唯一活跃索引、状态一致性 CHECK 与 NO ACTION 外键", async () => {
    const suffix = randomUUID().replace(/-/g, "").slice(0, 10);
    const freshDbName = `xchao_prov_fresh_${suffix}`;
    const upgradeDbName = `xchao_prov_upg_${suffix}`;
    const adminSql = postgres(LOOPBACK_DATABASE_URL!, { max: 1, prepare: false });
    const migrationsDir = path.resolve(process.cwd(), "drizzle");
    const sqlFiles = fs
      .readdirSync(migrationsDir)
      .filter((f) => f.endsWith(".sql") && !f.endsWith("_down.sql"))
      .sort();

    try {
      await adminSql.unsafe(`create database "${freshDbName}"`);
      await adminSql.unsafe(`create database "${upgradeDbName}"`);

      // 1. 全新库从 0000 → 0020
      const freshSql = postgres(替换Db目标库名(LOOPBACK_DATABASE_URL!, freshDbName), { max: 2, prepare: false });
      try {
        for (const f of sqlFiles) {
          for (const stmt of 拆分SQL(fs.readFileSync(path.join(migrationsDir, f), "utf8"))) {
            await freshSql.unsafe(stmt);
          }
        }
        const idxRows = await freshSql<{ indexname: string }[]>`
          select indexname from pg_indexes
          where schemaname = 'public' and tablename = 'version_binding_provenance'
          order by indexname
        `;
        expect(idxRows.map((r) => r.indexname)).toEqual([
          "version_binding_provenance_active_unique",
          "version_binding_provenance_audit_idx",
          "version_binding_provenance_lookup_idx",
          "version_binding_provenance_pkey",
        ]);
      } finally {
        await freshSql.end({ timeout: 5 });
      }

      // 2. 0019 存量升级到 0020（带既有 save 与 0019 会话/墓碑）
      const upgDsn = 替换Db目标库名(LOOPBACK_DATABASE_URL!, upgradeDbName);
      const upgSql = postgres(upgDsn, { max: 2, prepare: false });
      const upgOrm = drizzle(upgSql, { schema });
      try {
        for (const f of sqlFiles.filter((name) => name <= "0019_state_delta_v2_staging.sql")) {
          for (const stmt of 拆分SQL(fs.readFileSync(path.join(migrationsDir, f), "utf8"))) {
            await upgSql.unsafe(stmt);
          }
        }
        await upgSql.unsafe(
          "insert into public.app_user (id,email,role,allowed) values ($1,$2,'admin',true)",
          [DEFAULT_USER_ID, DEFAULT_USER_EMAIL],
        );
        const preSaveId = randomUUID();
        await upgSql.unsafe(
          "insert into public.save (id,user_id,name,rules_version,version) values ($1,$2,'0019存量档',$3,0)",
          [preSaveId, DEFAULT_USER_ID, ARTIFACT_V15],
        );
        await upgSql.unsafe("insert into public.state_delta_v2_quota (id,reserved_bytes,row_count) values (1,0,1)");
        await upgSql.unsafe(
          `insert into public.state_delta_v2_tombstone (id,user_id,save_id,request_key,generation,expired_at,retain_until)
           values ($1,$2,$3,$4,1,now(),now() + interval '25 hours')`,
          [randomUUID(), DEFAULT_USER_ID, preSaveId, randomUUID()],
        );

        // 再增量跑 0020
        for (const stmt of 拆分SQL(fs.readFileSync(path.join(migrationsDir, "0020_version_binding_provenance.sql"), "utf8"))) {
          await upgSql.unsafe(stmt);
        }

        const binding = createSystemInitBinding({
          saveId: preSaveId,
          userId: DEFAULT_USER_ID,
          saveVersion: 0,
          worldBytes: fixtureV15.files["world.json"]!,
          npzBytes: fixtureV15.files["abm_state.npz"] ?? null,
          artifact: resolveArtifactExecution(ARTIFACT_V15, process.cwd(), getEngineManifest()).artifact,
        });
        const bindingBytes = Buffer.from(JSON.stringify(binding), "utf8");

        // 同档两条 active 被部分唯一索引以 23505 拒绝
        await upgOrm.transaction(async (tx) => {
          await issueVersionBindingProvenanceInTx(tx, {
            keyring: k1Keyring,
            userId: DEFAULT_USER_ID,
            saveId: preSaveId,
            originKind: "controlled_backfill",
            issuedBy: "operator_backfill",
            binding,
            bindingBytes,
          });
        });
        await expect(
          upgOrm.transaction(async (tx) => {
            await issueVersionBindingProvenanceInTx(tx, {
              keyring: k1Keyring,
              userId: DEFAULT_USER_ID,
              saveId: preSaveId,
              originKind: "controlled_backfill",
              issuedBy: "operator_backfill",
              binding,
              bindingBytes,
            });
          }),
        ).rejects.toMatchObject({ cause: { code: "23505" } });

        // 状态与时间不一致 CHECK 23514
        await expect(
          upgSql.unsafe(
            `insert into public.version_binding_provenance (
              user_id, save_id, artifact_id, origin_kind, binding_sha256, binding_signature,
              bound_at_save_version, bound_state_digest, key_id, attestation_mac,
              status, issued_by, revoked_at
            ) values ($1, $2, $3, 'system_init', $4, $5, 0, $6, 'k1', $7, 'active', 'test', now())`,
            [
              DEFAULT_USER_ID,
              preSaveId,
              ARTIFACT_V15,
              sha256Hex(bindingBytes),
              binding.signature!,
              binding.boundStateDigest,
              `hmac-sha256:${"a".repeat(64)}`,
            ],
          ),
        ).rejects.toMatchObject({ code: "23514" });

        // 自引用 supersedes_id = id CHECK 23514
        const selfId = randomUUID();
        await expect(
          upgSql.unsafe(
            `insert into public.version_binding_provenance (
              id, user_id, save_id, artifact_id, origin_kind, binding_sha256, binding_signature,
              bound_at_save_version, bound_state_digest, key_id, attestation_mac,
              status, issued_by, supersedes_id
            ) values ($1, $2, $3, $4, 'system_init', $5, $6, 0, $7, 'k1', $8, 'active', 'test', $1)`,
            [
              selfId,
              DEFAULT_USER_ID,
              preSaveId,
              ARTIFACT_V15,
              sha256Hex(bindingBytes),
              binding.signature!,
              binding.boundStateDigest,
              `hmac-sha256:${"b".repeat(64)}`,
            ],
          ),
        ).rejects.toMatchObject({ code: "23514" });

        // ON DELETE NO ACTION 外键阻止物理删 save（23503）
        await expect(
          upgSql.unsafe("delete from public.save where id = $1::uuid", [preSaveId]),
        ).rejects.toMatchObject({ code: "23503" });
      } finally {
        await upgSql.end({ timeout: 5 });
      }
    } finally {
      await adminSql.unsafe(`drop database if exists "${freshDbName}" with (force)`);
      await adminSql.unsafe(`drop database if exists "${upgradeDbName}" with (force)`);
      await adminSql.end({ timeout: 5 });
    }
  }, 60_000);

  it("跨进程闭环：独立进程 A createSave(v1.5.1-evlog-9b72bec) 签发 → 独立 Next.js + 回环 HTTPS 双制品通过 → 独立事务撤销触发 A1/A1b/换代拒单与 R3 复读", async () => {
    await sqlClient.unsafe(
      "insert into public.app_user (id,email,role,allowed) values ($1,$2,'admin',true) on conflict (id) do nothing",
      [DEFAULT_USER_ID, DEFAULT_USER_EMAIL],
    );

    // 1. 独立子进程 A 在已配置主密钥下运行 createSave → 同事务写入 system_init 持久授权
    const childScript = `
      import { drizzle } from "drizzle-orm/postgres-js";
      import postgres from "postgres";
      import * as schema from "./src/db/schema";
      import { createSave } from "./src/engine-client/saves";

      (async () => {
        const client = postgres(process.env.DATABASE_URL, { max: 2, prepare: false });
        try {
          const db = drizzle(client, { schema });
          const created = await db.transaction((tx) =>
            createSave(${JSON.stringify(DEFAULT_USER_ID)}, { name: "跨进程新开局v151" }, tx),
          );
          console.log(JSON.stringify(created));
        } finally {
          await client.end({ timeout: 5 });
        }
      })().catch((err) => {
        console.error(err);
        process.exit(1);
      });
    `;
    const spawnRes = spawnSync("npx", ["tsx", "-e", childScript], {
      cwd: process.cwd(),
      env: {
        ...process.env,
        DATABASE_URL: LOOPBACK_DATABASE_URL!,
        V2_PROVENANCE_KEY_ID: k1Id,
        V2_PROVENANCE_SECRET: k1Secret,
      },
      encoding: "utf8",
    });
    expect(spawnRes.status, `进程 A createSave 失败：\n${spawnRes.stderr}`).toBe(0);
    const createdV151 = JSON.parse(spawnRes.stdout.trim().split("\n").pop()!) as {
      id: string;
      name: string;
      version: number;
    };
    createdSaveIds.push(createdV151.id);

    const [provRowV151] = await orm
      .select()
      .from(schema.versionBindingProvenance)
      .where(
        and(
          eq(schema.versionBindingProvenance.saveId, createdV151.id),
          eq(schema.versionBindingProvenance.status, "active"),
        ),
      );
    expect(provRowV151).toMatchObject({
      userId: DEFAULT_USER_ID,
      saveId: createdV151.id,
      artifactId: ARTIFACT_V151,
      originKind: "system_init",
      keyId: k1Id,
      status: "active",
    });

    // 再播一个有授权的 v1.5 合成档（覆盖双制品）
    const saveV15 = await 建库种子档({ artifactId: ARTIFACT_V15, withActiveProvenance: true });

    // 2. 启动不覆写 XCHAO_V2_LOCAL_ALLOWED_ARTIFACTS 的本机 Next.js（验证默认白名单双覆盖 v1.5 与 v1.5.1）
    const next = await 启动Next();
    let lockConn: Awaited<ReturnType<typeof sqlClient.reserve>> | null = null;
    let lockActive = false;

    try {
      const { cookieHeader } = await loginViaRealNextLogin(next.baseUrl, appPassword);
      const beforeV151 = await 采样业务五表(createdV151.id);
      const beforeV15 = await 采样业务五表(saveV15.saveId);

      // 2a. 新局 v1.5.1-evlog-9b72bec 通过并逐字节匹配直跑 stdout
      const reqKeyV151 = randomUUID();
      const resV151 = await fetch(`${next.baseUrl}/api/saves/${createdV151.id}/status`, {
        method: "POST",
        headers: { cookie: cookieHeader, "content-type": "application/json" },
        body: JSON.stringify({
          protocol: STATE_DELTA_V2_PROTOCOL,
          saveId: createdV151.id,
          requestKey: reqKeyV151,
        }),
      });
      expect(resV151.status).toBe(200);
      const bodyV151 = (await resV151.json()) as { sessionId: string; artifactId: string; stdout: string };
      expect(bodyV151.artifactId).toBe(ARTIFACT_V151);
      expect(bodyV151.stdout).toBe(fixtureV151.directStdout);
      expect(await 采样业务五表(createdV151.id)).toBe(beforeV151);

      // 2b. 冻结 v1.5-j1-aa0f6fa 通过并逐字节匹配直跑 stdout
      const reqKeyV15 = randomUUID();
      const resV15 = await fetch(`${next.baseUrl}/api/saves/${saveV15.saveId}/status`, {
        method: "POST",
        headers: { cookie: cookieHeader, "content-type": "application/json" },
        body: JSON.stringify({
          protocol: STATE_DELTA_V2_PROTOCOL,
          saveId: saveV15.saveId,
          requestKey: reqKeyV15,
        }),
      });
      expect(resV15.status).toBe(200);
      const bodyV15 = (await resV15.json()) as { sessionId: string; artifactId: string; stdout: string };
      expect(bodyV15.artifactId).toBe(ARTIFACT_V15);
      expect(bodyV15.stdout).toBe(fixtureV15.directStdout);
      expect(await 采样业务五表(saveV15.saveId)).toBe(beforeV15);

      // 3. 经受控运维模块实时撤销 v1.5.1 授权（业务五表零写）
      const revokeOut = await runRevokeProvenance(orm, {
        userId: DEFAULT_USER_ID,
        saveId: createdV151.id,
        reason: "cross_process_revoke_audit",
      });
      expect(revokeOut.revoked).toBe(true);
      expect(await 采样业务五表(createdV151.id)).toBe(beforeV151);

      // A1：新建请求立刻 409 INVALID_BINDING、零宿主、零会话行、零配额增加
      const spawnBeforeA1 = (await hostProc.getStats()).hostSpawnCount;
      const a1ReqKey = randomUUID();
      const resA1 = await fetch(`${next.baseUrl}/api/saves/${createdV151.id}/status`, {
        method: "POST",
        headers: { cookie: cookieHeader, "content-type": "application/json" },
        body: JSON.stringify({
          protocol: STATE_DELTA_V2_PROTOCOL,
          saveId: createdV151.id,
          requestKey: a1ReqKey,
        }),
      });
      expect(resA1.status).toBe(409);
      expect(((await resA1.json()) as { error: { code: string } }).error.code).toBe("INVALID_BINDING");
      expect((await hostProc.getStats()).hostSpawnCount).toBe(spawnBeforeA1);
      const a1Sessions = await orm
        .select()
        .from(schema.stateDeltaV2Session)
        .where(eq(schema.stateDeltaV2Session.requestKey, a1ReqKey));
      expect(a1Sessions).toHaveLength(0);

      // R3：撤权后已完成且未过期原会话同键 POST 与 GET 仍返 200 replayed=true；过期后返 410
      const replayPost = await fetch(`${next.baseUrl}/api/saves/${createdV151.id}/status`, {
        method: "POST",
        headers: { cookie: cookieHeader, "content-type": "application/json" },
        body: JSON.stringify({
          protocol: STATE_DELTA_V2_PROTOCOL,
          saveId: createdV151.id,
          requestKey: reqKeyV151,
        }),
      });
      expect(replayPost.status).toBe(200);
      expect(((await replayPost.json()) as { replayed: boolean }).replayed).toBe(true);
      const replayGet = await fetch(`${next.baseUrl}/api/status-sessions/${bodyV151.sessionId}`, {
        headers: { cookie: cookieHeader },
      });
      expect(replayGet.status).toBe(200);
      expect(((await replayGet.json()) as { status: string }).status).toBe("completed");
      expect((await hostProc.getStats()).hostSpawnCount).toBe(spawnBeforeA1);

      await sqlClient.unsafe(
        "update public.state_delta_v2_session set expires_at = now() - interval '10 seconds' where id = $1::uuid",
        [bodyV151.sessionId],
      );
      const expiredGet = await fetch(`${next.baseUrl}/api/status-sessions/${bodyV151.sessionId}`, {
        headers: { cookie: cookieHeader },
      });
      expect(expiredGet.status).toBe(410);
      expect(((await expiredGet.json()) as { error: { code: string } }).error.code).toBe("SESSION_EXPIRED");

      // A1b：v1.5 执行至 staged（被 save 行锁挡住 finalize）时在 PG 撤权，finalize 捕获后落 conflict 且 result_summary=null、配额归零
      await hostProc.setFaults({ delayMs: 400 });
      const spawnBeforeA1b = (await hostProc.getStats()).hostSpawnCount;
      const a1bKey = randomUUID();
      const a1bPromise = fetch(`${next.baseUrl}/api/saves/${saveV15.saveId}/status`, {
        method: "POST",
        headers: { cookie: cookieHeader, "content-type": "application/json" },
        body: JSON.stringify({
          protocol: STATE_DELTA_V2_PROTOCOL,
          saveId: saveV15.saveId,
          requestKey: a1bKey,
        }),
      });
      let a1bSessionId = "";
      for (let i = 0; i < 80; i += 1) {
        const rows = await orm
          .select()
          .from(schema.stateDeltaV2Session)
          .where(eq(schema.stateDeltaV2Session.requestKey, a1bKey));
        if (rows[0]?.status === "running") {
          a1bSessionId = rows[0].id;
          break;
        }
        await new Promise((r) => setTimeout(r, 50));
      }
      expect(a1bSessionId).not.toBe("");

      lockConn = await sqlClient.reserve();
      await lockConn.unsafe("begin");
      lockActive = true;
      await lockConn.unsafe("select id from public.save where id = $1::uuid for update", [saveV15.saveId]);

      for (let i = 0; i < 100; i += 1) {
        const rows = await orm
          .select()
          .from(schema.stateDeltaV2Session)
          .where(eq(schema.stateDeltaV2Session.id, a1bSessionId));
        if (rows[0]?.status === "staged") break;
        await new Promise((r) => setTimeout(r, 50));
      }

      await runRevokeProvenance(orm, {
        userId: DEFAULT_USER_ID,
        saveId: saveV15.saveId,
        reason: "a1b_in_flight_revoke",
      });
      await lockConn.unsafe("commit");
      lockActive = false;
      lockConn.release();
      lockConn = null;

      const a1bRes = await a1bPromise;
      expect(a1bRes.status).toBe(409);
      expect(((await a1bRes.json()) as { error: { code: string } }).error.code).toBe("INVALID_BINDING");
      const [a1bRow] = await orm
        .select()
        .from(schema.stateDeltaV2Session)
        .where(eq(schema.stateDeltaV2Session.id, a1bSessionId));
      expect(a1bRow).toMatchObject({
        status: "conflict",
        resultSummary: null,
        retryable: false,
        reservedBytes: 0,
      });
      const a1bChunks = await orm
        .select()
        .from(schema.stateDeltaV2Chunk)
        .where(eq(schema.stateDeltaV2Chunk.sessionId, a1bSessionId));
      const a1bFiles = await orm
        .select()
        .from(schema.stateDeltaV2File)
        .where(eq(schema.stateDeltaV2File.sessionId, a1bSessionId));
      expect(a1bChunks).toHaveLength(0);
      expect(a1bFiles).toHaveLength(0);

      const [v15SessionRow] = await orm
        .select({ reservedBytes: schema.stateDeltaV2Session.reservedBytes })
        .from(schema.stateDeltaV2Session)
        .where(eq(schema.stateDeltaV2Session.id, bodyV15.sessionId));
      const quotaRows = await sqlClient<{ reserved_bytes: string }[]>`
        select reserved_bytes::text from public.state_delta_v2_quota where id = 1
      `;
      expect(Number(quotaRows[0]?.reserved_bytes ?? -1)).toBe(v15SessionRow?.reservedBytes ?? 0);
      expect((await hostProc.getStats()).hostSpawnCount).toBe(spawnBeforeA1b + 1);
      expect(await 采样业务五表(saveV15.saveId)).toBe(beforeV15);
    } finally {
      if (lockConn) {
        if (lockActive) await lockConn.unsafe("rollback").catch(() => {});
        lockConn.release();
      }
      await hostProc.setFaults({});
      await next.close();
    }
  }, 150_000);

  it("安全攻防与轮换：篡改 MAC/直插伪造行拒单、PREV 双密钥过渡 + rotate 换签 + 移除旧密钥后未轮换记录拒单", async () => {
    const saveWithK1 = await 建库种子档({ artifactId: ARTIFACT_V15, withActiveProvenance: true, keyring: k1Keyring });

    const serviceK1 = createReadOnlyStatusService({
      db: orm,
      transport: {
        hostCapabilities: [STATE_DELTA_V2_STATUS_CAPABILITY],
        executeReadOnlyStatus: async () => {
          throw new Error("should not reach host on invalid provenance");
        },
      },
      artifactCapabilities: { [ARTIFACT_V15]: [STATE_DELTA_V2_STATUS_CAPABILITY] },
      provenanceKeyring: k1Keyring,
    });

    // 1. 篡改数据库中 attestation_mac → 409 INVALID_BINDING（零宿主启动）
    await sqlClient.unsafe(
      "update public.version_binding_provenance set attestation_mac = $1 where save_id = $2::uuid",
      [`hmac-sha256:${"f".repeat(64)}`, saveWithK1.saveId],
    );
    await expect(
      serviceK1.executeReadOnlyStatus(
        { userId: DEFAULT_USER_ID },
        { protocol: STATE_DELTA_V2_PROTOCOL, saveId: saveWithK1.saveId, requestKey: randomUUID() },
      ),
    ).rejects.toMatchObject({ code: "INVALID_BINDING", status: 409 });

    // 直插无有效服务端密钥签章的伪造行 → 409 INVALID_BINDING
    const rawInsertedSave = await 建库种子档({ artifactId: ARTIFACT_V15, withActiveProvenance: false });
    await sqlClient.unsafe(
      `insert into public.version_binding_provenance (
        user_id, save_id, artifact_id, origin_kind, binding_sha256, binding_signature,
        bound_at_save_version, bound_state_digest, key_id, attestation_mac,
        status, issued_by
      ) values ($1, $2, $3, 'system_init', $4, $5, 0, $6, $7, $8, 'active', 'rogue_sql')`,
      [
        DEFAULT_USER_ID,
        rawInsertedSave.saveId,
        ARTIFACT_V15,
        sha256Hex(rawInsertedSave.bindingBytes!),
        rawInsertedSave.binding!.signature!,
        rawInsertedSave.binding!.boundStateDigest,
        k1Id,
        `hmac-sha256:${"e".repeat(64)}`,
      ],
    );
    await expect(
      serviceK1.executeReadOnlyStatus(
        { userId: DEFAULT_USER_ID },
        { protocol: STATE_DELTA_V2_PROTOCOL, saveId: rawInsertedSave.saveId, requestKey: randomUUID() },
      ),
    ).rejects.toMatchObject({ code: "INVALID_BINDING", status: 409 });
    await sqlClient.unsafe(
      "delete from public.version_binding_provenance where save_id = $1::uuid",
      [rawInsertedSave.saveId],
    );

    // 重置 saveWithK1 为合法 k1，然后再创建较新的 unrotatedK1（保证按 issued_at 升序优先轮换 saveWithK1）
    await sqlClient.unsafe("delete from public.version_binding_provenance where save_id = $1::uuid", [saveWithK1.saveId]);
    await orm.transaction((tx) =>
      issueVersionBindingProvenanceInTx(tx, {
        keyring: k1Keyring,
        userId: DEFAULT_USER_ID,
        saveId: saveWithK1.saveId,
        originKind: "system_init",
        issuedBy: "system_init",
        binding: saveWithK1.binding!,
        bindingBytes: saveWithK1.bindingBytes!,
        now: new Date(Date.now() - 5_000),
      }),
    );
    const unrotatedK1 = await 建库种子档({ artifactId: ARTIFACT_V15, withActiveProvenance: true, keyring: k1Keyring });

    // 2. 双密钥过渡期内先 dry-run 再真实 rotate，只轮换 saveWithK1 的旧行（limit=1），保留 unrotatedK1 为 k1
    const dryRotate = await runRotateProvenance(orm, {
      keyring: dualKeyring,
      oldKeyId: k1Id,
      dryRun: true,
    });
    expect(dryRotate.matched).toBeGreaterThanOrEqual(2);
    expect(dryRotate.rotated).toBe(0);

    const applyRotate = await runRotateProvenance(orm, {
      keyring: dualKeyring,
      oldKeyId: k1Id,
      dryRun: false,
      limit: 1,
    });
    expect(applyRotate.rotated).toBe(1);
    expect(applyRotate.remainingOldKeyActive).toBe(1);

    // 验证 supersedes_id 回指旧 superseded 行
    const historyRows = await orm
      .select()
      .from(schema.versionBindingProvenance)
      .where(eq(schema.versionBindingProvenance.saveId, saveWithK1.saveId));
    const oldRow = historyRows.find((r) => r.status === "superseded");
    const newRow = historyRows.find((r) => r.status === "active");
    expect(oldRow?.keyId).toBe(k1Id);
    expect(newRow?.keyId).toBe(k2Id);
    expect(newRow?.supersedesId).toBe(oldRow?.id);

    // 3. 移除 PREV 密钥后：已轮换的 saveWithK1（k2）可通过，未轮换的 unrotatedK1（k1）被 409 INVALID_BINDING 拒绝
    const nextK2Only = await 启动Next({
      V2_PROVENANCE_KEY_ID: k2Id,
      V2_PROVENANCE_SECRET: k2Secret,
    });
    try {
      const { cookieHeader } = await loginViaRealNextLogin(nextK2Only.baseUrl, appPassword);
      const okRotated = await fetch(`${nextK2Only.baseUrl}/api/saves/${saveWithK1.saveId}/status`, {
        method: "POST",
        headers: { cookie: cookieHeader, "content-type": "application/json" },
        body: JSON.stringify({
          protocol: STATE_DELTA_V2_PROTOCOL,
          saveId: saveWithK1.saveId,
          requestKey: randomUUID(),
        }),
      });
      expect(okRotated.status).toBe(200);

      const deniedOldKey = await fetch(`${nextK2Only.baseUrl}/api/saves/${unrotatedK1.saveId}/status`, {
        method: "POST",
        headers: { cookie: cookieHeader, "content-type": "application/json" },
        body: JSON.stringify({
          protocol: STATE_DELTA_V2_PROTOCOL,
          saveId: unrotatedK1.saveId,
          requestKey: randomUUID(),
        }),
      });
      expect(deniedOldKey.status).toBe(409);
      expect(((await deniedOldKey.json()) as { error: { code: string } }).error.code).toBe("INVALID_BINDING");
    } finally {
      await nextK2Only.close();
    }
  }, 120_000);

  it("四类存档准入、zonghui/cos 显式升级、受控 backfill（--dry-run 与正负例）及软归档 404 FORBIDDEN", async () => {
    await sqlClient.unsafe(
      "insert into public.app_user (id,email,role,allowed) values ($1,$2,'admin',true) on conflict (id) do nothing",
      [DEFAULT_USER_ID, DEFAULT_USER_EMAIL],
    );

    // 构造第 2a 类：持 active 授权的 v1.4 档 → zonghui/cos 兼容升级到 v1.5
    const saveUpgradeActive = await 建库种子档({
      artifactId: ARTIFACT_V14,
      withBinding: true,
      withActiveProvenance: true,
      withZh: true,
    });
    // 构造第 2b 类：已被 revoked 的 v1.4 档 → zonghui/cos V1 升级成功但不复活 V2 授权
    const saveUpgradeRevoked = await 建库种子档({
      artifactId: ARTIFACT_V14,
      withBinding: true,
      withActiveProvenance: true,
      withZh: true,
    });
    await orm.transaction((tx) =>
      revokeActiveVersionBindingProvenanceInTx(tx, {
        userId: DEFAULT_USER_ID,
        saveId: saveUpgradeRevoked.saveId,
        reason: "revoked_before_cos_upgrade",
      }),
    );
    // 构造第 3 类：0020 前既有绑定但无持久授权的 v1.5 档
    const pre0020BoundSave = await 建库种子档({
      artifactId: ARTIFACT_V15,
      withBinding: true,
      withActiveProvenance: false,
    });
    // 构造第 3b 类：world.json 损坏的绑定档（backfill 必须拦截）
    const corruptedSave = await 建库种子档({
      artifactId: ARTIFACT_V15,
      withBinding: true,
      withActiveProvenance: false,
    });
    await orm.transaction((tx) =>
      writeDirDelta(tx, corruptedSave.saveId, {
        upserts: { "world.json": Buffer.from("{bad json", "utf8") },
        deletes: [],
      }),
    );
    // 构造第 4 类：importWorld 导入档（无系统绑定、无持久授权）
    const imported = await importWorld(DEFAULT_USER_ID, "导入测试档", fixtureV15.files["world.json"]!);
    createdSaveIds.push(imported.id);
    // 构造第 5 类：已软归档存档（save.archived = true）
    const archivedSave = await 建库种子档({
      artifactId: ARTIFACT_V15,
      withBinding: true,
      withActiveProvenance: true,
      archived: true,
    });

    // zonghui/cos 路由直调前注入默认 DB / 用户上下文与主密钥
    vi.spyOn(dbModule, "getDb").mockReturnValue(orm as unknown as ReturnType<typeof dbModule.getDb>);
    vi.spyOn(currentUserModule, "getCurrentUser").mockResolvedValue({
      id: DEFAULT_USER_ID,
      email: DEFAULT_USER_EMAIL,
      displayName: "皇上",
      role: "admin",
    });
    process.env.DATABASE_URL = LOOPBACK_DATABASE_URL!;
    process.env.V2_PROVENANCE_KEY_ID = k1Id;
    process.env.V2_PROVENANCE_SECRET = k1Secret;

    for (const sid of [saveUpgradeActive.saveId, saveUpgradeRevoked.saveId]) {
      const cosRes = await postCos(
        new Request(`http://127.0.0.1/api/saves/${sid}/org/zonghui/cos`, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "idempotency-key": `cos-upg-${sid}`,
          },
          body: "{}",
        }),
        { params: Promise.resolve({ id: sid }) },
      );
      expect(cosRes.status).toBe(200);
    }

    // 检查 zonghui/cos 对两条存档的结果：active 原子换签 explicit_upgrade；revoked 绝不自动复活
    const activeAfterUpgrade = await orm
      .select()
      .from(schema.versionBindingProvenance)
      .where(eq(schema.versionBindingProvenance.saveId, saveUpgradeActive.saveId));
    const newUpgradeProv = activeAfterUpgrade.find((r) => r.status === "active");
    const supersededProv = activeAfterUpgrade.find((r) => r.status === "superseded");
    expect(newUpgradeProv?.originKind).toBe("explicit_upgrade");
    expect(newUpgradeProv?.artifactId).toBe(ARTIFACT_V15);
    expect(newUpgradeProv?.supersedesId).toBe(supersededProv?.id);

    const revokedAfterUpgrade = await orm
      .select()
      .from(schema.versionBindingProvenance)
      .where(eq(schema.versionBindingProvenance.saveId, saveUpgradeRevoked.saveId));
    expect(revokedAfterUpgrade.some((r) => r.status === "active")).toBe(false);

    // 验证受控 backfill 默认 dry-run 与显式补签正负例
    const dryReport = await runBackfillProvenance(orm, {
      keyring: k1Keyring,
      dryRun: true,
      saveId: pre0020BoundSave.saveId,
    });
    expect(dryReport.eligible).toBe(1);
    expect(dryReport.issued).toBe(0);
    expect(
      await orm
        .select()
        .from(schema.versionBindingProvenance)
        .where(eq(schema.versionBindingProvenance.saveId, pre0020BoundSave.saveId)),
    ).toHaveLength(0);

    const badDryReport = await runBackfillProvenance(orm, {
      keyring: k1Keyring,
      dryRun: true,
      saveId: corruptedSave.saveId,
    });
    expect(badDryReport.rejected).toBe(1);
    expect(badDryReport.items[0]?.outcome).toBe("rejected_invalid");

    const skippedRevokedBackfill = await runBackfillProvenance(orm, {
      keyring: k1Keyring,
      dryRun: false,
      saveId: saveUpgradeRevoked.saveId,
    });
    expect(skippedRevokedBackfill.issued).toBe(0);
    expect(skippedRevokedBackfill.items[0]?.outcome).toBe("skipped_revoked");

    const skippedUnboundBackfill = await runBackfillProvenance(orm, {
      keyring: k1Keyring,
      dryRun: false,
      saveId: imported.id,
    });
    expect(skippedUnboundBackfill.issued).toBe(0);
    expect(skippedUnboundBackfill.items[0]?.outcome).toBe("skipped_unbound");

    // 启动真实 Next.js 核验补签前 409 → 补签后 200，以及导入档 409、revoked 升级档 409、软归档 404
    const next = await 启动Next();
    try {
      const { cookieHeader } = await loginViaRealNextLogin(next.baseUrl, appPassword);
      const spawnBefore = (await hostProc.getStats()).hostSpawnCount;

      // 升级换签成功档可直接执行 V2 status
      const okUpgraded = await fetch(`${next.baseUrl}/api/saves/${saveUpgradeActive.saveId}/status`, {
        method: "POST",
        headers: { cookie: cookieHeader, "content-type": "application/json" },
        body: JSON.stringify({
          protocol: STATE_DELTA_V2_PROTOCOL,
          saveId: saveUpgradeActive.saveId,
          requestKey: randomUUID(),
        }),
      });
      expect(okUpgraded.status).toBe(200);

      // revoked 后经 zonghui/cos V1 升级仍拒绝进入 V2
      const deniedRevokedUpgrade = await fetch(
        `${next.baseUrl}/api/saves/${saveUpgradeRevoked.saveId}/status`,
        {
          method: "POST",
          headers: { cookie: cookieHeader, "content-type": "application/json" },
          body: JSON.stringify({
            protocol: STATE_DELTA_V2_PROTOCOL,
            saveId: saveUpgradeRevoked.saveId,
            requestKey: randomUUID(),
          }),
        },
      );
      expect(deniedRevokedUpgrade.status).toBe(409);
      expect(((await deniedRevokedUpgrade.json()) as { error: { code: string } }).error.code).toBe(
        "INVALID_BINDING",
      );

      // 导入档严格 409 INVALID_BINDING（V1 只读门槛仍兼容回落）
      const deniedImported = await fetch(`${next.baseUrl}/api/saves/${imported.id}/status`, {
        method: "POST",
        headers: { cookie: cookieHeader, "content-type": "application/json" },
        body: JSON.stringify({
          protocol: STATE_DELTA_V2_PROTOCOL,
          saveId: imported.id,
          requestKey: randomUUID(),
        }),
      });
      expect(deniedImported.status).toBe(409);
      expect(((await deniedImported.json()) as { error: { code: string } }).error.code).toBe("INVALID_BINDING");
      const v1Gate = checkReadOnlyVersionGate({
        "world.json": fixtureV15.files["world.json"]!,
      });
      expect(v1Gate.ok).toBe(true);

      // 软归档存档（save.archived = true）拒建新会话返 404 FORBIDDEN
      const deniedArchived = await fetch(`${next.baseUrl}/api/saves/${archivedSave.saveId}/status`, {
        method: "POST",
        headers: { cookie: cookieHeader, "content-type": "application/json" },
        body: JSON.stringify({
          protocol: STATE_DELTA_V2_PROTOCOL,
          saveId: archivedSave.saveId,
          requestKey: randomUUID(),
        }),
      });
      expect(deniedArchived.status).toBe(404);
      expect(((await deniedArchived.json()) as { error: { code: string } }).error.code).toBe("FORBIDDEN");

      // 0020 前既有绑定档：补签前 409（严禁读路径自动补签）→ 离线显式补签 controlled_backfill 后 200
      const deniedPre0020 = await fetch(`${next.baseUrl}/api/saves/${pre0020BoundSave.saveId}/status`, {
        method: "POST",
        headers: { cookie: cookieHeader, "content-type": "application/json" },
        body: JSON.stringify({
          protocol: STATE_DELTA_V2_PROTOCOL,
          saveId: pre0020BoundSave.saveId,
          requestKey: randomUUID(),
        }),
      });
      expect(deniedPre0020.status).toBe(409);
      expect((await hostProc.getStats()).hostSpawnCount).toBe(spawnBefore + 1);

      const appliedBackfill = await runBackfillProvenance(orm, {
        keyring: k1Keyring,
        dryRun: false,
        saveId: pre0020BoundSave.saveId,
      });
      expect(appliedBackfill.issued).toBe(1);

      const okAfterBackfill = await fetch(`${next.baseUrl}/api/saves/${pre0020BoundSave.saveId}/status`, {
        method: "POST",
        headers: { cookie: cookieHeader, "content-type": "application/json" },
        body: JSON.stringify({
          protocol: STATE_DELTA_V2_PROTOCOL,
          saveId: pre0020BoundSave.saveId,
          requestKey: randomUUID(),
        }),
      });
      expect(okAfterBackfill.status).toBe(200);
    } finally {
      await next.close();
    }

    // 验证半配来源密钥触发 createSave 整笔建档事务回滚（不留无授权新档）
    const saveCountBeforeRollback = await sqlClient<{ c: number }[]>`select count(*)::int as c from public.save`;
    process.env.V2_PROVENANCE_KEY_ID = k1Id;
    delete process.env.V2_PROVENANCE_SECRET;
    await expect(
      orm.transaction((tx) => createSave(DEFAULT_USER_ID, { name: "半配密钥应整笔回滚" }, tx)),
    ).rejects.toThrow(ProvenanceConfigError);
    const saveCountAfterRollback = await sqlClient<{ c: number }[]>`select count(*)::int as c from public.save`;
    expect(saveCountAfterRollback).toEqual(saveCountBeforeRollback);

    // 最后验证未配置主密钥时（V1 态）createSave 照常完成且不写授权表
    清理来源环境变量();
    const v1Save = await orm.transaction((tx) =>
      createSave(DEFAULT_USER_ID, { name: "V1无密钥兼容新档" }, tx),
    );
    createdSaveIds.push(v1Save.id);
    const v1ProvRows = await orm
      .select()
      .from(schema.versionBindingProvenance)
      .where(eq(schema.versionBindingProvenance.saveId, v1Save.id));
    expect(v1ProvRows).toHaveLength(0);

    // 验证本机路由 Gate 在未配置主密钥时直接 404（不因 V1 放行而开 V2）
    expect(
      resolveLocalReadOnlyRouteConfig({
        NODE_ENV: "development",
        XCHAO_V2_LOCAL_STATUS_ROUTES: "1",
        APP_PASSWORD: appPassword,
        APP_SECRET: appSecret,
        DATABASE_URL: LOOPBACK_DATABASE_URL!,
        XCHAO_V2_LOCAL_HOST_BASE_URL: hostProc.baseUrl,
        XCHAO_V2_LOCAL_HOST_PEER_ID: hostPeerId,
        XCHAO_V2_LOCAL_HOST_SERVICE_TOKEN: hostServiceToken,
        XCHAO_V2_LOCAL_HOST_CA_CERT_FILE: caCertFile,
      }),
    ).toBeNull();
  }, 150_000);
});
