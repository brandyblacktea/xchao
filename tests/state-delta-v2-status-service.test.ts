import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";

import { eq } from "drizzle-orm";
import { drizzle } from "drizzle-orm/postgres-js";
import postgres, { type Sql } from "postgres";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import * as schema from "@/db/schema";
import { engineChildEnv } from "@/engine-client/child-env";
import {
  assertReadOnlyStatusCapabilities,
  verifyReadOnlyStatusBinding,
} from "@/engine-client/v2/binding";
import {
  decodeStateDeltaV2SealedPayload,
  encodeStateDeltaV2SealedPayload,
} from "@/engine-client/v2/directory";
import {
  assertLoopbackHttpUrl,
  assertLoopbackTestDatabaseUrl,
  createLoopbackReadOnlyStatusTransport,
  runFrozenStatusProcess,
  startLocalReadOnlyStatusTestHost,
  verifyAuthorizedLongFixtureStatus,
  type LocalReadOnlyStatusTestHost,
} from "@/engine-client/v2/local-test-adapter";
import {
  STATE_DELTA_V2_LIMITS,
  STATE_DELTA_V2_PROTOCOL,
  STATE_DELTA_V2_STATUS_CAPABILITY,
  StateDeltaV2Error,
  sha256Hex,
} from "@/engine-client/v2/protocol";
import {
  completeReadOnlyStateDeltaV2Session,
  markStateDeltaV2AttemptFailed,
  readStateDeltaV2InputPayload,
  writeStateDeltaV2Chunk,
} from "@/engine-client/v2/staging";
import {
  createReadOnlyStatusService,
  parseReadOnlyStatusRequest,
  type ReadOnlyStatusServiceOptions,
} from "@/engine-client/v2/status-service";
import { createSystemInitBinding, signVersionBinding } from "@/lib/versioning/binding";
import { getEngineManifest, resolveArtifactExecution } from "@/lib/versioning/manifest";
import type { ProvenanceVerifier } from "@/lib/versioning/schema";

const DATABASE_URL = process.env.TEST_DATABASE_URL;
const LOOPBACK_DATABASE_URL = DATABASE_URL
  ? assertLoopbackTestDatabaseUrl(DATABASE_URL)
  : undefined;

const PG描述 = LOOPBACK_DATABASE_URL ? describe : describe.skip;

const DEFAULT_ARTIFACT_ID = "v1.5-j1-aa0f6fa";
const PYTHON_BIN =
  process.env.XCHAO_PYTHON_BIN ||
  (fs.existsSync("/home/antigravity/.venvs/xchao-py312/bin/python3")
    ? "/home/antigravity/.venvs/xchao-py312/bin/python3"
    : process.env.PYTHON_BIN || "python3");

function 捕获错误(fn: () => unknown): StateDeltaV2Error {
  try {
    fn();
  } catch (err) {
    if (err instanceof StateDeltaV2Error) return err;
    throw err;
  }
  throw new Error("预期抛出 StateDeltaV2Error，但调用成功");
}

function 拆分SQL(source: string): string[] {
  return source
    .split(/-->\s*statement-breakpoint/)
    .map((part) => part.trim())
    .filter(Boolean);
}

/** 用仓库内冻结制品 v1.5-j1-aa0f6fa 的 sim.py init 生成真实合成小档与基准 stdout。 */
function 生成真实合成小档(artifactId = DEFAULT_ARTIFACT_ID): {
  files: Record<string, Buffer>;
  directStdout: string;
} {
  const manifest = getEngineManifest();
  const resolved = resolveArtifactExecution(artifactId, process.cwd(), manifest);
  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), "xchao-v2-synth-"));
  try {
    const worldPath = path.join(workDir, "world.json");
    const init = spawnSync(
      PYTHON_BIN,
      [path.join(resolved.artifactDir, "sim.py"), "--world", worldPath, "init"],
      { cwd: workDir, env: engineChildEnv(), encoding: "utf8" },
    );
    if (init.status !== 0) {
      throw new Error(`冻结宿主 init 失败：${init.stderr || init.stdout}`);
    }
    const status = spawnSync(
      PYTHON_BIN,
      [path.join(resolved.artifactDir, "sim.py"), "--world", worldPath, "status"],
      { cwd: workDir, env: engineChildEnv() },
    );
    if (status.status !== 0 || status.stderr.byteLength > 0) {
      throw new Error(`冻结宿主基准 status 失败：code=${status.status}`);
    }
    const files: Record<string, Buffer> = {};
    const walk = (dir: string, prefix = "") => {
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) walk(full, rel);
        else if (entry.isFile()) files[rel] = fs.readFileSync(full);
      }
    };
    walk(workDir);
    return {
      files,
      directStdout: new TextDecoder("utf-8", { fatal: true }).decode(status.stdout),
    };
  } finally {
    fs.rmSync(workDir, { recursive: true, force: true });
  }
}

describe("state_delta_v2 只读 status 服务纯契约与离线核验", () => {
  it("外层请求严格只接受 protocol/saveId/requestKey，拒绝未知协议与多余控制字段（无 V1 回落）", () => {
    const valid = parseReadOnlyStatusRequest({
      protocol: STATE_DELTA_V2_PROTOCOL,
      saveId: randomUUID(),
      requestKey: randomUUID(),
    });
    expect(valid.protocol).toBe("state_delta_v2");

    expect(
      捕获错误(() =>
        parseReadOnlyStatusRequest({
          protocol: "state_delta_v1",
          saveId: randomUUID(),
          requestKey: randomUUID(),
        }),
      ),
    ).toMatchObject({ code: "UNKNOWN_PROTOCOL", status: 400 });

    expect(
      捕获错误(() =>
        parseReadOnlyStatusRequest({
          protocol: STATE_DELTA_V2_PROTOCOL,
          saveId: randomUUID(),
          requestKey: randomUUID(),
          command: "step",
        }),
      ),
    ).toMatchObject({ code: "INVALID_REQUEST", status: 400 });

    for (const extraField of ["userId", "argv", "dir", "hostUrl", "artifactId"]) {
      expect(
        捕获错误(() =>
          parseReadOnlyStatusRequest({
            protocol: STATE_DELTA_V2_PROTOCOL,
            saveId: randomUUID(),
            requestKey: randomUUID(),
            [extraField]: "forbidden",
          }),
        ),
      ).toMatchObject({ code: "INVALID_REQUEST", status: 400 });
    }

    expect(
      捕获错误(() =>
        parseReadOnlyStatusRequest({
          protocol: STATE_DELTA_V2_PROTOCOL,
          saveId: "not-a-uuid",
          requestKey: randomUUID(),
        }),
      ),
    ).toMatchObject({ code: "INVALID_REQUEST", status: 400 });
  });

  it("本机测试适配器只允许回环 127.0.0.1 HTTP 与本机隔离测试库，拒绝外部目标与任意路径", () => {
    expect(assertLoopbackHttpUrl("http://127.0.0.1:43210").hostname).toBe("127.0.0.1");
    for (const bad of [
      "http://example.com:8080",
      "https://127.0.0.1:8080",
      "http://user:pass@127.0.0.1:8080",
      "http://127.0.0.1:8080/custom/path",
      "http://0.0.0.0:8080",
    ]) {
      expect(捕获错误(() => assertLoopbackHttpUrl(bad))).toMatchObject({
        code: "INVALID_REQUEST",
        status: 400,
      });
    }

    expect(
      捕获错误(() => assertLoopbackTestDatabaseUrl("postgres://user:pass@db.prod.example.com/xchao")),
    ).toMatchObject({ code: "INVALID_REQUEST", status: 400 });
    expect(
      捕获错误(() => assertLoopbackTestDatabaseUrl("postgres://user:pass@127.0.0.1:5432/xchao_prod")),
    ).toMatchObject({ code: "INVALID_REQUEST", status: 400 });
  });

  it("封存载荷编解码往返一致，并拒绝魔数损坏、越界路径、截断与尾部残留", () => {
    const files = {
      "world.json": Buffer.from('{"turn":1}', "utf8"),
      "nested/a.bin": Buffer.from([0, 1, 2, 255]),
    };
    const packed = encodeStateDeltaV2SealedPayload(files);
    const decoded = decodeStateDeltaV2SealedPayload(packed);
    expect(Object.keys(decoded).sort()).toEqual(["nested/a.bin", "world.json"]);
    expect(decoded["world.json"]?.equals(files["world.json"])).toBe(true);
    expect(decoded["nested/a.bin"]?.equals(files["nested/a.bin"])).toBe(true);

    expect(捕获错误(() => decodeStateDeltaV2SealedPayload(Buffer.from("BADMAGIC1234")))).toMatchObject({
      code: "INVALID_REQUEST",
      status: 400,
    });
    expect(
      捕获错误(() => decodeStateDeltaV2SealedPayload(Buffer.concat([packed, Buffer.from([1])]))),
    ).toMatchObject({ code: "INVALID_REQUEST", status: 400 });
    expect(
      捕获错误(() => decodeStateDeltaV2SealedPayload(packed.subarray(0, packed.byteLength - 2))),
    ).toMatchObject({ code: "INVALID_REQUEST", status: 400 });
    expect(
      捕获错误(() => encodeStateDeltaV2SealedPayload({ "../escape.json": Buffer.from("x") })),
    ).toMatchObject({ code: "INVALID_REQUEST", status: 400 });
  });

  it("版本绑定与双侧能力离线核验：拒缺绑定、坏签名、伪造身份、不可信来源、篡改树摘要与单侧缺能力", () => {
    const manifest = getEngineManifest();
    const artifact = manifest.artifacts[DEFAULT_ARTIFACT_ID]!;
    const userId = randomUUID();
    const saveId = randomUUID();
    const worldBytes = Buffer.from('{"turn":0}', "utf8");
    const validBinding = createSystemInitBinding({
      saveId,
      userId,
      saveVersion: 0,
      worldBytes,
      artifact,
    });
    const validBytes = Buffer.from(JSON.stringify(validBinding), "utf8");

    const okVerifier: ProvenanceVerifier = (record, ctx) =>
      record.saveId === saveId &&
      record.userId === userId &&
      ctx.saveId === saveId &&
      ctx.userId === userId &&
      record.signature === validBinding.signature;

    // 合法绑定即使存档版本号推进（历史 boundStateDigest）也应通过核验。
    const ok = verifyReadOnlyStatusBinding({
      saveId,
      userId,
      saveVersion: 5,
      bindingBytes: validBytes,
      manifest,
      provenanceVerifier: okVerifier,
    });
    expect(ok.artifact.artifactId).toBe(DEFAULT_ARTIFACT_ID);
    expect(ok.bindingSha256).toBe(sha256Hex(validBytes));

    // R1：缺验证器、返回 false、返回 Promise/字符串/数字/对象或抛异常均必须 409 INVALID_BINDING 拒绝
    expect(
      捕获错误(() =>
        verifyReadOnlyStatusBinding({ saveId, userId, saveVersion: 0, bindingBytes: validBytes, manifest }),
      ),
    ).toMatchObject({ code: "INVALID_BINDING", status: 409 });

    const invalidVerifiers: ProvenanceVerifier[] = [
      () => false,
      (() => Promise.resolve(true)) as unknown as ProvenanceVerifier,
      (() => "true") as unknown as ProvenanceVerifier,
      (() => 1) as unknown as ProvenanceVerifier,
      (() => ({ ok: true })) as unknown as ProvenanceVerifier,
      () => {
        throw new Error("来源验证器异常");
      },
    ];
    for (const badVerifier of invalidVerifiers) {
      expect(
        捕获错误(() =>
          verifyReadOnlyStatusBinding({
            saveId,
            userId,
            saveVersion: 0,
            bindingBytes: validBytes,
            manifest,
            provenanceVerifier: badVerifier,
          }),
        ),
      ).toMatchObject({ code: "INVALID_BINDING", status: 409 });
    }

    // 缺绑定
    expect(
      捕获错误(() =>
        verifyReadOnlyStatusBinding({
          saveId,
          userId,
          saveVersion: 0,
          bindingBytes: null,
          manifest,
          provenanceVerifier: okVerifier,
        }),
      ),
    ).toMatchObject({ code: "INVALID_BINDING", status: 409 });

    // 坏签名
    const badSig = Buffer.from(
      JSON.stringify({ ...validBinding, signature: `sha256:${"0".repeat(64)}` }),
      "utf8",
    );
    expect(
      捕获错误(() =>
        verifyReadOnlyStatusBinding({
          saveId,
          userId,
          saveVersion: 0,
          bindingBytes: badSig,
          manifest,
          provenanceVerifier: okVerifier,
        }),
      ),
    ).toMatchObject({ code: "INVALID_BINDING", status: 409 });

    // 归属伪造（其他 saveId）
    expect(
      捕获错误(() =>
        verifyReadOnlyStatusBinding({
          saveId: randomUUID(),
          userId,
          saveVersion: 0,
          bindingBytes: validBytes,
          manifest,
          provenanceVerifier: okVerifier,
        }),
      ),
    ).toMatchObject({ code: "INVALID_BINDING", status: 409 });

    // 伪造的 manifest pythonTreeDigest 与磁盘真实文件不符
    const tamperedManifest = structuredClone(manifest);
    tamperedManifest.artifacts[DEFAULT_ARTIFACT_ID]!.pythonTreeDigest = `sha256:${"f".repeat(64)}`;
    const resigned = signVersionBinding({
      ...validBinding,
      pythonTreeDigest: tamperedManifest.artifacts[DEFAULT_ARTIFACT_ID]!.pythonTreeDigest,
    });
    expect(
      捕获错误(() =>
        verifyReadOnlyStatusBinding({
          saveId,
          userId,
          saveVersion: 0,
          bindingBytes: Buffer.from(JSON.stringify(resigned), "utf8"),
          manifest: tamperedManifest,
          provenanceVerifier: (r) => r.signature === resigned.signature,
        }),
      ),
    ).toMatchObject({ code: "INVALID_BINDING", status: 409 });

    // 双侧能力任一缺失均 409 拒绝
    expect(
      捕获错误(() =>
        assertReadOnlyStatusCapabilities({
          artifactId: DEFAULT_ARTIFACT_ID,
          hostCapabilities: [],
          artifactCapabilities: { [DEFAULT_ARTIFACT_ID]: [STATE_DELTA_V2_STATUS_CAPABILITY] },
        }),
      ),
    ).toMatchObject({ code: "CAPABILITY_UNSUPPORTED", status: 409 });
    expect(
      捕获错误(() =>
        assertReadOnlyStatusCapabilities({
          artifactId: DEFAULT_ARTIFACT_ID,
          hostCapabilities: [STATE_DELTA_V2_STATUS_CAPABILITY],
          artifactCapabilities: {},
        }),
      ),
    ).toMatchObject({ code: "CAPABILITY_UNSUPPORTED", status: 409 });
  });
});

PG描述("state_delta_v2 网页只读 status 服务（隔离 PG15/0019 + 真实回环 HTTP + 冻结宿主）", () => {
  let admin: Sql | undefined;
  let scoped: Sql | undefined;
  let db: ReturnType<typeof drizzle<typeof schema>> | undefined;
  let host: LocalReadOnlyStatusTestHost | undefined;
  let synthFixture: { files: Record<string, Buffer>; directStdout: string };
  let userIds: string[] = [];
  let saveIds: string[] = [];
  const trustedBindingSignatures = new Map<string, string>();

  const ARTIFACT_CAPS = { [DEFAULT_ARTIFACT_ID]: [STATE_DELTA_V2_STATUS_CAPABILITY] };

  /** 测试入口显式提供的同步布尔可信来源验证器（绑定到建档时登记的签名与归属）。 */
  const 测试可信来源核验: ProvenanceVerifier = (binding, ctx) => {
    if (!ctx.saveId || !ctx.userId) return false;
    if (binding.saveId !== ctx.saveId || binding.userId !== ctx.userId) return false;
    return trustedBindingSignatures.get(`${ctx.saveId}:${ctx.userId}`) === binding.signature;
  };

  function 建测试服务(overrides: Partial<ReadOnlyStatusServiceOptions> = {}) {
    const { orm } = 要求PG();
    return createReadOnlyStatusService({
      db: orm,
      transport: host!.transport,
      artifactCapabilities: ARTIFACT_CAPS,
      provenanceVerifier: 测试可信来源核验,
      ...overrides,
    });
  }

  function 要求PG(): { sql: Sql; orm: NonNullable<typeof db> } {
    if (!scoped || !db) throw new Error("本地隔离 PG15 尚未就绪");
    return { sql: scoped, orm: db };
  }

  async function 查询配额(): Promise<{ bytes: number; rows: number }> {
    const { sql: client } = 要求PG();
    const rows = await client<{ reserved_bytes: string; row_count: number }[]>`
      select reserved_bytes::text, row_count from state_delta_v2_quota where id = 1
    `;
    return { bytes: Number(rows[0]?.reserved_bytes ?? 0), rows: Number(rows[0]?.row_count ?? 0) };
  }

  async function 建绑定存档(options: {
    withBinding?: boolean;
    corruptBinding?: boolean;
    evolveWorldAfterBinding?: boolean;
    saveVersion?: number;
  } = {}): Promise<{ userId: string; saveId: string; bindingBytes: Buffer | null }> {
    const { sql: client, orm } = 要求PG();
    const userId = randomUUID();
    const saveId = randomUUID();
    const saveVersion = options.saveVersion ?? 0;

    await client.unsafe(
      "insert into public.app_user (id,email,role,allowed) values ($1,$2,'player',true)",
      [userId, `v2-status-svc-${userId}@example.test`],
    );
    await client.unsafe(
      "insert into public.save (id,user_id,name,rules_version,version) values ($1,$2,'v2只读status测试档',$3,$4)",
      [saveId, userId, DEFAULT_ARTIFACT_ID, saveVersion],
    );
    userIds.push(userId);
    saveIds.push(saveId);

    const manifest = getEngineManifest();
    const artifact = manifest.artifacts[DEFAULT_ARTIFACT_ID]!;
    const initialWorldBytes = synthFixture.files["world.json"]!;
    const npzBytes = synthFixture.files["abm_state.npz"] ?? null;

    let bindingBytes: Buffer | null = null;
    if (options.withBinding !== false) {
      const binding = createSystemInitBinding({
        saveId,
        userId,
        saveVersion: 0,
        worldBytes: initialWorldBytes,
        npzBytes,
        artifact,
      });
      if (!options.corruptBinding && binding.signature) {
        trustedBindingSignatures.set(`${saveId}:${userId}`, binding.signature);
      }
      bindingBytes = options.corruptBinding
        ? Buffer.from(JSON.stringify({ ...binding, signature: `sha256:${"0".repeat(64)}` }), "utf8")
        : Buffer.from(JSON.stringify(binding), "utf8");
    }

    const seedFiles: Record<string, Buffer> = {
      ...synthFixture.files,
      // 模拟历史未发送归档与旧备份，验证只读 status 不会把未选文件当作删除或改写。
      "events/arch-0-1.jsonl": Buffer.from('{"seq":1,"kind":"init"}\n', "utf8"),
      "backups/world-20261101-t0.json": Buffer.from('{"old_backup":true}', "utf8"),
    };

    if (options.evolveWorldAfterBinding) {
      // 模拟建档后 world.json 已经过演化，验证历史 boundStateDigest 不替代当前封存目录哈希。
      const evolved = JSON.parse(initialWorldBytes.toString("utf8")) as Record<string, unknown>;
      evolved.turn = Number(evolved.turn ?? 0) + 1;
      seedFiles["world.json"] = Buffer.from(JSON.stringify(evolved), "utf8");
    }
    if (bindingBytes) {
      seedFiles["system/version_binding.json"] = bindingBytes;
    }

    for (const [relPath, content] of Object.entries(seedFiles)) {
      await orm.insert(schema.saveFile).values({
        saveId,
        path: relPath,
        content,
        size: content.byteLength,
        sha256: sha256Hex(content),
      });
    }

    const worldText = seedFiles["world.json"]!.toString("utf8");
    const worldObj = JSON.parse(worldText) as Record<string, unknown>;
    await orm.insert(schema.worldState).values({
      saveId,
      turn: typeof worldObj.turn === "number" ? worldObj.turn : 0,
      dateLabel: typeof worldObj.date === "string" ? worldObj.date : "崇祯元年正月上旬",
      worldText,
      worldJson: worldObj,
    });
    await orm.insert(schema.eventLog).values({
      saveId,
      seq: 1,
      turn: 0,
      kind: "init",
      line: "开局基线记录",
    });
    await orm.insert(schema.tickRun).values({
      saveId,
      slot: "2026-11-21@早",
      status: "done",
      turnFrom: 0,
      turnTo: 0,
    });

    return { userId, saveId, bindingBytes };
  }

  async function 采样业务五表(saveId: string): Promise<string> {
    const { sql: client } = 要求PG();
    const saveRow = await client`select id, user_id, version, updated_at from public.save where id = ${saveId}::uuid`;
    const saveFiles = await client`select path, size, sha256 from public.save_file where save_id = ${saveId}::uuid order by path`;
    const ws = await client`select turn, date_label, md5(world_text) as world_md5, updated_at from public.world_state where save_id = ${saveId}::uuid`;
    const ev = await client`select seq, turn, kind, line from public.event_log where save_id = ${saveId}::uuid order by seq`;
    const tr = await client`select slot, status, turn_from, turn_to from public.tick_run where save_id = ${saveId}::uuid order by slot`;
    return JSON.stringify({ saveRow, saveFiles, ws, ev, tr });
  }

  beforeAll(async () => {
    const url = LOOPBACK_DATABASE_URL;
    if (!url) throw new Error("必须设置 TEST_DATABASE_URL 指向本机隔离测试库");
    synthFixture = 生成真实合成小档(DEFAULT_ARTIFACT_ID);
    admin = postgres(url, { max: 2, prepare: false });
    scoped = postgres(url, { max: 16, prepare: false });
    db = drizzle(scoped, { schema });
    // 确保 0019 暂存表存在（幂等检查）
    const existing = await admin<{ name: string | null }[]>`
      select to_regclass('public.state_delta_v2_session')::text as name
    `;
    if (!existing[0]?.name) {
      const upSql = fs.readFileSync(
        path.join(process.cwd(), "drizzle/0019_state_delta_v2_staging.sql"),
        "utf8",
      );
      for (const stmt of 拆分SQL(upSql)) await admin.unsafe(stmt);
    }
    host = await startLocalReadOnlyStatusTestHost({
      pythonBin: PYTHON_BIN,
      hostCapabilities: [STATE_DELTA_V2_STATUS_CAPABILITY],
    });
  }, 30_000);

  beforeEach(async () => {
    if (!scoped) return;
    host?.setFaults({});
    await scoped.unsafe(
      "truncate table state_delta_v2_chunk, state_delta_v2_file, state_delta_v2_session, state_delta_v2_tombstone",
    );
    await scoped.unsafe("insert into state_delta_v2_quota (id) values (1) on conflict (id) do nothing");
    await scoped.unsafe("update state_delta_v2_quota set reserved_bytes = 0, row_count = 0 where id = 1");
  });

  afterAll(async () => {
    if (host) await host.close();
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

  it("授权及能力：无受信身份、跨用户访问、单侧缺能力、缺绑定/坏绑定和无注入适配器均在执行前拒绝且无 V1 回落", async () => {
    const { orm } = 要求PG();
    const owner = await 建绑定存档();
    const other = await 建绑定存档();
    const noBinding = await 建绑定存档({ withBinding: false });
    const badBinding = await 建绑定存档({ corruptBinding: true });

    const service = 建测试服务();

    const beforeSpawns = host!.getStats().hostSpawnCount;

    // 1. 无受信身份 -> 401
    await expect(
      service.executeReadOnlyStatus(null, {
        protocol: STATE_DELTA_V2_PROTOCOL,
        saveId: owner.saveId,
        requestKey: randomUUID(),
      }),
    ).rejects.toMatchObject({ code: "UNAUTHORIZED", status: 401 });

    // 2. 跨用户启动 -> 404
    await expect(
      service.executeReadOnlyStatus(
        { userId: other.userId },
        { protocol: STATE_DELTA_V2_PROTOCOL, saveId: owner.saveId, requestKey: randomUUID() },
      ),
    ).rejects.toMatchObject({ code: "FORBIDDEN", status: 404 });

    // 3. 缺绑定 / 坏绑定 -> 409 INVALID_BINDING，零配额占用
    await expect(
      service.executeReadOnlyStatus(
        { userId: noBinding.userId },
        { protocol: STATE_DELTA_V2_PROTOCOL, saveId: noBinding.saveId, requestKey: randomUUID() },
      ),
    ).rejects.toMatchObject({ code: "INVALID_BINDING", status: 409 });
    await expect(
      service.executeReadOnlyStatus(
        { userId: badBinding.userId },
        { protocol: STATE_DELTA_V2_PROTOCOL, saveId: badBinding.saveId, requestKey: randomUUID() },
      ),
    ).rejects.toMatchObject({ code: "INVALID_BINDING", status: 409 });

    // 4. 制品侧缺能力 -> 409 CAPABILITY_UNSUPPORTED
    const noArtifactCapSvc = 建测试服务({ artifactCapabilities: {} });
    await expect(
      noArtifactCapSvc.executeReadOnlyStatus(
        { userId: owner.userId },
        { protocol: STATE_DELTA_V2_PROTOCOL, saveId: owner.saveId, requestKey: randomUUID() },
      ),
    ).rejects.toMatchObject({ code: "CAPABILITY_UNSUPPORTED", status: 409 });

    // 5. 宿主侧缺能力（含未注入传输适配器默认封闭）-> 409 CAPABILITY_UNSUPPORTED
    const noHostCapSvc = 建测试服务({
      transport: {
        hostCapabilities: [],
        executeReadOnlyStatus: host!.transport.executeReadOnlyStatus,
      },
    });
    await expect(
      noHostCapSvc.executeReadOnlyStatus(
        { userId: owner.userId },
        { protocol: STATE_DELTA_V2_PROTOCOL, saveId: owner.saveId, requestKey: randomUUID() },
      ),
    ).rejects.toMatchObject({ code: "CAPABILITY_UNSUPPORTED", status: 409 });

    const noTransportSvc = createReadOnlyStatusService({
      db: orm,
      artifactCapabilities: ARTIFACT_CAPS,
      provenanceVerifier: 测试可信来源核验,
    });
    await expect(
      noTransportSvc.executeReadOnlyStatus(
        { userId: owner.userId },
        { protocol: STATE_DELTA_V2_PROTOCOL, saveId: owner.saveId, requestKey: randomUUID() },
      ),
    ).rejects.toMatchObject({ code: "CAPABILITY_UNSUPPORTED", status: 409 });

    // 默认完全无注入的服务（缺可信来源验证器与宿主）同样封闭拒绝（409）
    const defaultClosedSvc = createReadOnlyStatusService({ db: orm });
    await expect(
      defaultClosedSvc.executeReadOnlyStatus(
        { userId: owner.userId },
        { protocol: STATE_DELTA_V2_PROTOCOL, saveId: owner.saveId, requestKey: randomUUID() },
      ),
    ).rejects.toMatchObject({ code: "INVALID_BINDING", status: 409 });

    expect(host!.getStats().hostSpawnCount).toBe(beforeSpawns);
    expect(await 查询配额()).toEqual({ bytes: 0, rows: 0 });

    // 6. 合法用户完成后，另一用户无法按 sessionId 读取结果（404）
    const okResult = await service.executeReadOnlyStatus(
      { userId: owner.userId },
      { protocol: STATE_DELTA_V2_PROTOCOL, saveId: owner.saveId, requestKey: randomUUID() },
    );
    expect(okResult.status).toBe("completed");
    await expect(
      service.getStatusSession({ userId: other.userId }, okResult.sessionId),
    ).rejects.toMatchObject({ code: "FORBIDDEN", status: 404 });
  });

  it("真实只读：合成小档经 PG15/0019 + 回环 HTTP + 冻结宿主返回逐字节一致 stdout、每文件核对通过且业务五表零写入", async () => {
    const { orm } = 要求PG();
    const owner = await 建绑定存档();
    const beforeTables = await 采样业务五表(owner.saveId);

    const service = createReadOnlyStatusService({
      db: orm,
      transport: host!.transport,
      artifactCapabilities: ARTIFACT_CAPS,
      provenanceVerifier: 测试可信来源核验,
    });
    const result = await service.executeReadOnlyStatus(
      { userId: owner.userId },
      { protocol: STATE_DELTA_V2_PROTOCOL, saveId: owner.saveId, requestKey: randomUUID() },
    );

    expect(result.protocol).toBe(STATE_DELTA_V2_PROTOCOL);
    expect(result.capability).toBe(STATE_DELTA_V2_STATUS_CAPABILITY);
    expect(result.status).toBe("completed");
    expect(result.sealedVersion).toBe("0");
    expect(result.artifactId).toBe(DEFAULT_ARTIFACT_ID);
    expect(result.replayed).toBe(false);
    expect(result.stdout).toBe(synthFixture.directStdout);
    expect(result.proof.bindingSha256).toBe(sha256Hex(owner.bindingBytes!));

    // 核对所有回环 HTTP JSON 报文严格小于 3,000,000 B
    const stats = host!.getStats();
    expect(stats.maxRequestJsonBytes).toBeGreaterThan(0);
    expect(stats.maxRequestJsonBytes).toBeLessThan(STATE_DELTA_V2_LIMITS.httpJsonBodyBytesExclusive);
    expect(stats.maxResponseJsonBytes).toBeGreaterThan(0);
    expect(stats.maxResponseJsonBytes).toBeLessThan(STATE_DELTA_V2_LIMITS.httpJsonBodyBytesExclusive);

    // 核对暂存输入与输出文件清单逐项一致
    const stagedFiles = await orm
      .select()
      .from(schema.stateDeltaV2File)
      .where(eq(schema.stateDeltaV2File.sessionId, result.sessionId));
    const inputFiles = stagedFiles.filter((r) => r.direction === "input");
    const outputFiles = stagedFiles.filter((r) => r.direction === "output");
    expect(inputFiles.length).toBeGreaterThan(0);
    expect(outputFiles.map((r) => ({ path: r.path, size: r.byteLength, sha256: r.sha256 }))).toEqual(
      inputFiles.map((r) => ({ path: r.path, size: r.byteLength, sha256: r.sha256 })),
    );

    // 核对业务五表前后逐项相等（含未发送的 events/ 与 backups/）
    const afterTables = await 采样业务五表(owner.saveId);
    expect(afterTables).toBe(beforeTables);

    // 另验演化后的存档（历史 boundStateDigest 不等于当前 world.json）仍通过当前封存目录哈希完成只读 status
    const evolvedOwner = await 建绑定存档({ evolveWorldAfterBinding: true, saveVersion: 3 });
    const evolvedResult = await service.executeReadOnlyStatus(
      { userId: evolvedOwner.userId },
      { protocol: STATE_DELTA_V2_PROTOCOL, saveId: evolvedOwner.saveId, requestKey: randomUUID() },
    );
    expect(evolvedResult.status).toBe("completed");
    expect(evolvedResult.sealedVersion).toBe("3");

    // 另验可配置长档复跑入口 verifyAuthorizedLongFixtureStatus 在真实磁盘夹具上端到端通过
    const tempFixtureDir = fs.mkdtempSync(path.join(os.tmpdir(), "xchao-v2-runner-check-"));
    try {
      for (const [relPath, content] of Object.entries(synthFixture.files)) {
        const dest = path.join(tempFixtureDir, ...relPath.split("/"));
        fs.mkdirSync(path.dirname(dest), { recursive: true });
        fs.writeFileSync(dest, content);
      }
      const report = await verifyAuthorizedLongFixtureStatus({
        databaseUrl: LOOPBACK_DATABASE_URL!,
        fixtureDir: tempFixtureDir,
        artifactId: DEFAULT_ARTIFACT_ID,
        pythonBin: PYTHON_BIN,
      });
      expect(report.stdoutMatchedDirectHost).toBe(true);
      expect(report.businessTablesZeroWrite).toBe(true);
      expect(report.maxRequestJsonBytes).toBeLessThan(STATE_DELTA_V2_LIMITS.httpJsonBodyBytesExclusive);
      expect(report.maxResponseJsonBytes).toBeLessThan(STATE_DELTA_V2_LIMITS.httpJsonBodyBytesExclusive);
    } finally {
      fs.rmSync(tempFixtureDir, { recursive: true, force: true });
    }
  });

  it("回环 HTTP 正文达到 3,000,000 B 时严格返回 413 拒绝且不提交 completed", async () => {
    const { orm } = 要求PG();
    const owner = await 建绑定存档();

    // 1. 直接向回环测试宿主发送恰好 3,000,000 B 请求正文 -> 413
    const exactLimitOverhead = Buffer.byteLength('{"x":""}', "utf8");
    const exact3mBody = Buffer.from(
      `{"x":"${"a".repeat(STATE_DELTA_V2_LIMITS.httpJsonBodyBytesExclusive - exactLimitOverhead)}"}`,
      "utf8",
    );
    expect(exact3mBody.byteLength).toBe(STATE_DELTA_V2_LIMITS.httpJsonBodyBytesExclusive);
    const httpStatus = await new Promise<number>((resolve, reject) => {
      const req = http.request(
        `${host!.baseUrl}/v2/test-host/jobs`,
        {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "content-length": String(exact3mBody.byteLength),
          },
        },
        (res) => {
          res.resume();
          res.on("end", () => resolve(res.statusCode ?? 0));
        },
      );
      req.on("error", reject);
      req.end(exact3mBody);
    });
    expect(httpStatus).toBe(413);

    // 2. 回环宿主响应超限 -> 413 LIMIT_EXCEEDED，不提交 completed
    host!.setFaults({ oversizeControlResponse: true });
    const service = createReadOnlyStatusService({
      db: orm,
      transport: host!.transport,
      artifactCapabilities: ARTIFACT_CAPS,
      provenanceVerifier: 测试可信来源核验,
    });
    await expect(
      service.executeReadOnlyStatus(
        { userId: owner.userId },
        { protocol: STATE_DELTA_V2_PROTOCOL, saveId: owner.saveId, requestKey: randomUUID() },
      ),
    ).rejects.toMatchObject({ code: "LIMIT_EXCEEDED", status: 413 });
  });

  it("幂等及并发：两个独立服务实例并发同键只启动一次宿主，完成后跨新实例重放返回原结果", async () => {
    const { orm } = 要求PG();
    const owner = await 建绑定存档();
    const requestKey = randomUUID();
    const beforeSpawns = host!.getStats().hostSpawnCount;

    let enteredHost!: () => void;
    let releaseHost!: () => void;
    const hostStarted = new Promise<void>((r) => { enteredHost = r; });
    const hostGate = new Promise<void>((r) => { releaseHost = r; });

    host!.setFaults({
      onBeforeHostSpawn: async () => {
        enteredHost();
        await hostGate;
      },
    });

    // 两个彼此独立的服务实例，模拟双进程/双连接并发同 requestKey
    const svcA = createReadOnlyStatusService({
      db: orm,
      transport: host!.transport,
      artifactCapabilities: ARTIFACT_CAPS,
      provenanceVerifier: 测试可信来源核验,
    });
    const svcB = createReadOnlyStatusService({
      db: orm,
      transport: host!.transport,
      artifactCapabilities: ARTIFACT_CAPS,
      provenanceVerifier: 测试可信来源核验,
    });

    const req = { protocol: STATE_DELTA_V2_PROTOCOL, saveId: owner.saveId, requestKey };
    const pA = svcA.executeReadOnlyStatus({ userId: owner.userId }, req);
    await hostStarted;
    // A 正在执行宿主时，独立实例 B 以同一 requestKey 发起请求
    const pB = svcB.executeReadOnlyStatus({ userId: owner.userId }, req);

    await expect(pB).rejects.toMatchObject({ code: "SESSION_STATE_CONFLICT", status: 409 });
    releaseHost();
    const winner = await pA;
    expect(winner.status).toBe("completed");
    expect(host!.getStats().hostSpawnCount - beforeSpawns).toBe(1);

    // 完成后由第三个全新实例重放同键，直接返回原封存版本和原结果，且不重跑宿主
    host!.setFaults({});
    const svcC = createReadOnlyStatusService({
      db: orm,
      transport: host!.transport,
      artifactCapabilities: ARTIFACT_CAPS,
      provenanceVerifier: 测试可信来源核验,
    });
    const replayed = await svcC.executeReadOnlyStatus({ userId: owner.userId }, req);
    expect(replayed.replayed).toBe(true);
    expect(replayed.sessionId).toBe(winner.sessionId);
    expect(replayed.sealedVersion).toBe("0");
    expect(replayed.stdout).toBe(winner.stdout);
    expect(host!.getStats().hostSpawnCount - beforeSpawns).toBe(1);

    // 另测 4 个独立服务实例无错峰真同时竞态同一新 requestKey，验证 PG 事务锁保证宿主绝对只启动 1 次
    const ownerRace = await 建绑定存档();
    const raceKey = randomUUID();
    const spawnsBeforeRace = host!.getStats().hostSpawnCount;
    const raceServices = Array.from({ length: 4 }, () =>
      createReadOnlyStatusService({
        db: orm,
        transport: host!.transport,
        artifactCapabilities: ARTIFACT_CAPS,
        provenanceVerifier: 测试可信来源核验,
      }),
    );
    const raceOutcomes = await Promise.allSettled(
      raceServices.map((svc) =>
        svc.executeReadOnlyStatus(
          { userId: ownerRace.userId },
          { protocol: STATE_DELTA_V2_PROTOCOL, saveId: ownerRace.saveId, requestKey: raceKey },
        ),
      ),
    );
    const raceFulfilled = raceOutcomes.filter((r) => r.status === "fulfilled");
    expect(raceFulfilled.length).toBeGreaterThanOrEqual(1);
    expect(host!.getStats().hostSpawnCount - spawnsBeforeRace).toBe(1);
    for (const r of raceOutcomes) {
      if (r.status === "rejected") {
        expect(r.reason).toMatchObject({ code: "SESSION_STATE_CONFLICT", status: 409 });
      }
    }

    // 直接向回环测试宿主发送含任意 command/argv/artifactDir 字段的非法请求，断言 HTTP 400 拒绝
    const badHostResp = await new Promise<{ status: number; code?: string }>((resolve, reject) => {
      const body = Buffer.from(
        JSON.stringify({
          protocol: STATE_DELTA_V2_PROTOCOL,
          sessionId: randomUUID(),
          generation: 1,
          artifactId: DEFAULT_ARTIFACT_ID,
          inputChunkCount: 1,
          inputManifestSha256: "0".repeat(64),
          inputManifest: [],
          command: "step",
          artifactDir: "/tmp/evil",
        }),
        "utf8",
      );
      const reqHttp = http.request(
        `${host!.baseUrl}/v2/test-host/jobs`,
        {
          method: "POST",
          headers: { "content-type": "application/json", "content-length": String(body.byteLength) },
        },
        (res) => {
          const chunks: Buffer[] = [];
          res.on("data", (c: Buffer) => chunks.push(c));
          res.on("end", () => {
            const parsed = JSON.parse(Buffer.concat(chunks).toString("utf8")) as {
              error?: { code?: string };
            };
            resolve({ status: res.statusCode ?? 0, code: parsed.error?.code });
          });
        },
      );
      reqHttp.on("error", reject);
      reqHttp.end(body);
    });
    expect(badHostResp).toEqual({ status: 400, code: "INVALID_REQUEST" });
  });

  it("断线提交前无成功终态；显式换代重试成功后旧代迟到被 409 拒绝，且不允许第三代", async () => {
    const { orm } = 要求PG();
    const owner = await 建绑定存档();
    const requestKey = randomUUID();
    const service = createReadOnlyStatusService({
      db: orm,
      transport: host!.transport,
      artifactCapabilities: ARTIFACT_CAPS,
      provenanceVerifier: 测试可信来源核验,
    });

    // 1. 提交前断线 -> 502 ENGINE_FAILED，无 completed 终态
    host!.setFaults({ abortBeforeExecuteResponse: true });
    await expect(
      service.executeReadOnlyStatus(
        { userId: owner.userId },
        { protocol: STATE_DELTA_V2_PROTOCOL, saveId: owner.saveId, requestKey },
      ),
    ).rejects.toMatchObject({ code: "ENGINE_FAILED", status: 502 });

    const [failedRow] = await orm
      .select()
      .from(schema.stateDeltaV2Session)
      .where(eq(schema.stateDeltaV2Session.saveId, owner.saveId));
    expect(failedRow).toMatchObject({ status: "failed", generation: 1, retryable: true });
    const viewBeforeRetry = await service.getStatusSession({ userId: owner.userId }, failedRow!.id);
    expect(viewBeforeRetry.status).toBe("failed");
    expect(viewBeforeRetry.result).toBeNull();

    // 2. 清除断线故障，显式换代到 generation 2 并成功完成
    host!.setFaults({});
    const retried = await service.retryStatusSession(
      { userId: owner.userId },
      { sessionId: failedRow!.id, expectedGeneration: 1 },
    );
    expect(retried.status).toBe("completed");
    expect(retried.generation).toBe(2);
    expect(retried.stdout).toBe(synthFixture.directStdout);

    // 3. 迟到的 generation 1 写片被 409 GENERATION_CONFLICT 拒绝
    const lateChunk = Buffer.from("旧代迟到分片");
    await expect(
      writeStateDeltaV2Chunk(orm, {
        userId: owner.userId,
        sessionId: failedRow!.id,
        generation: 1,
        direction: "output",
        index: 0,
        body: lateChunk,
        sha256: sha256Hex(lateChunk),
      }),
    ).rejects.toMatchObject({ code: "GENERATION_CONFLICT", status: 409 });

    // 4. 另起一档连败两代，确认不允许进入第三代（409 SESSION_STATE_CONFLICT）
    const owner2 = await 建绑定存档();
    host!.setFaults({ abortBeforeExecuteResponse: true });
    await expect(
      service.executeReadOnlyStatus(
        { userId: owner2.userId },
        { protocol: STATE_DELTA_V2_PROTOCOL, saveId: owner2.saveId, requestKey: randomUUID() },
      ),
    ).rejects.toMatchObject({ code: "ENGINE_FAILED", status: 502 });
    const [row2] = await orm
      .select()
      .from(schema.stateDeltaV2Session)
      .where(eq(schema.stateDeltaV2Session.saveId, owner2.saveId));
    await expect(
      service.retryStatusSession(
        { userId: owner2.userId },
        { sessionId: row2!.id, expectedGeneration: 1 },
      ),
    ).rejects.toMatchObject({ code: "ENGINE_FAILED", status: 502 });
    await expect(
      service.retryStatusSession(
        { userId: owner2.userId },
        { sessionId: row2!.id, expectedGeneration: 2 },
      ),
    ).rejects.toMatchObject({ code: "SESSION_STATE_CONFLICT", status: 409 });
  });

  it("提交后丢响应与服务实例重启：全新实例按同键/同会话返回原封存版本和原结果，宿主不重跑", async () => {
    const { orm, sql: client } = 要求PG();
    const owner = await 建绑定存档();
    const requestKey = randomUUID();
    const beforeSpawns = host!.getStats().hostSpawnCount;
    let committedSessionId = "";

    const svcBeforeRestart = createReadOnlyStatusService({
      db: orm,
      transport: host!.transport,
      artifactCapabilities: ARTIFACT_CAPS,
      provenanceVerifier: 测试可信来源核验,
      onPhase: (phase, info) => {
        if (phase === "committed") {
          committedSessionId = info.sessionId;
          throw new Error("模拟提交后回包网络中断");
        }
      },
    });

    await expect(
      svcBeforeRestart.executeReadOnlyStatus(
        { userId: owner.userId },
        { protocol: STATE_DELTA_V2_PROTOCOL, saveId: owner.saveId, requestKey },
      ),
    ).rejects.toThrow("模拟提交后回包网络中断");
    expect(committedSessionId).not.toBe("");
    expect(host!.getStats().hostSpawnCount - beforeSpawns).toBe(1);

    // 模拟提交后存档推进到 version = 1，再重启创建全新服务实例
    await client`update public.save set version = 1 where id = ${owner.saveId}::uuid`;

    const svcAfterRestart = createReadOnlyStatusService({
      db: orm,
      transport: host!.transport,
      artifactCapabilities: ARTIFACT_CAPS,
      provenanceVerifier: 测试可信来源核验,
    });

    // 按原 sessionId 查询 -> 返回原 sealedVersion="0" 与原 stdout
    const byId = await svcAfterRestart.getStatusSession({ userId: owner.userId }, committedSessionId);
    expect(byId.status).toBe("completed");
    expect(byId.sealedVersion).toBe("0");
    expect(byId.result?.stdout).toBe(synthFixture.directStdout);

    // 按原 requestKey 重放 -> 同样返回原 sealedVersion="0" 与原 stdout，宿主不重跑
    const byKey = await svcAfterRestart.executeReadOnlyStatus(
      { userId: owner.userId },
      { protocol: STATE_DELTA_V2_PROTOCOL, saveId: owner.saveId, requestKey },
    );
    expect(byKey.replayed).toBe(true);
    expect(byKey.sessionId).toBe(committedSessionId);
    expect(byKey.sealedVersion).toBe("0");
    expect(byKey.stdout).toBe(synthFixture.directStdout);
    expect(host!.getStats().hostSpawnCount - beforeSpawns).toBe(1);
  });

  it("已发出当代请求失去进程后保留真实 running 状态：重启后新实例拒绝凭缺失进程内状态擅自重跑", async () => {
    const { orm } = 要求PG();
    const owner = await 建绑定存档();
    const requestKey = randomUUID();
    const beforeSpawns = host!.getStats().hostSpawnCount;
    let lostSessionId = "";

    const crashedSvc = createReadOnlyStatusService({
      db: orm,
      transport: host!.transport,
      artifactCapabilities: ARTIFACT_CAPS,
      provenanceVerifier: 测试可信来源核验,
      onPhase: (phase, info) => {
        if (phase === "claimed") {
          lostSessionId = info.sessionId;
          throw Object.assign(new Error("模拟工作进程崩溃"), { simulateProcessLoss: true });
        }
      },
    });

    await expect(
      crashedSvc.executeReadOnlyStatus(
        { userId: owner.userId },
        { protocol: STATE_DELTA_V2_PROTOCOL, saveId: owner.saveId, requestKey },
      ),
    ).rejects.toThrow("模拟工作进程崩溃");

    // 确认 PG 仍保留真实 running 状态，且重启后的新实例拒绝擅自重跑宿主
    const freshSvc = createReadOnlyStatusService({
      db: orm,
      transport: host!.transport,
      artifactCapabilities: ARTIFACT_CAPS,
      provenanceVerifier: 测试可信来源核验,
    });
    const view = await freshSvc.getStatusSession({ userId: owner.userId }, lostSessionId);
    expect(view.status).toBe("running");
    expect(view.result).toBeNull();

    await expect(
      freshSvc.executeReadOnlyStatus(
        { userId: owner.userId },
        { protocol: STATE_DELTA_V2_PROTOCOL, saveId: owner.saveId, requestKey },
      ),
    ).rejects.toMatchObject({ code: "SESSION_STATE_CONFLICT", status: 409 });
    expect(host!.getStats().hostSpawnCount - beforeSpawns).toBe(0);
  });

  it("finalize 前存档版本竞争推进或版本绑定字节变化均落 conflict 并释放配额，不提交 completed", async () => {
    const { orm, sql: client } = 要求PG();

    // 场景 A：竞争推进 save.version
    const ownerVersion = await 建绑定存档();
    let sessionA = "";
    const svcVersion = createReadOnlyStatusService({
      db: orm,
      transport: host!.transport,
      artifactCapabilities: ARTIFACT_CAPS,
      provenanceVerifier: 测试可信来源核验,
      onPhase: async (phase, info) => {
        if (phase === "staged") {
          sessionA = info.sessionId;
          await client`update public.save set version = version + 1 where id = ${ownerVersion.saveId}::uuid`;
        }
      },
    });
    await expect(
      svcVersion.executeReadOnlyStatus(
        { userId: ownerVersion.userId },
        { protocol: STATE_DELTA_V2_PROTOCOL, saveId: ownerVersion.saveId, requestKey: randomUUID() },
      ),
    ).rejects.toMatchObject({ code: "SESSION_STATE_CONFLICT", status: 409 });
    const [rowA] = await orm
      .select()
      .from(schema.stateDeltaV2Session)
      .where(eq(schema.stateDeltaV2Session.id, sessionA));
    expect(rowA).toMatchObject({ status: "conflict", reservedBytes: 0, resultSummary: null });
    expect(await 查询配额()).toEqual({ bytes: 0, rows: 1 });

    // 场景 B：不改 save.version，但 finalize 前篡改 system/version_binding.json 字节
    const ownerBinding = await 建绑定存档();
    let sessionB = "";
    const svcBinding = createReadOnlyStatusService({
      db: orm,
      transport: host!.transport,
      artifactCapabilities: ARTIFACT_CAPS,
      provenanceVerifier: 测试可信来源核验,
      onPhase: async (phase, info) => {
        if (phase === "staged") {
          sessionB = info.sessionId;
          const altered = Buffer.from(
            JSON.stringify({
              ...JSON.parse(ownerBinding.bindingBytes!.toString("utf8")),
              signature: `sha256:${"e".repeat(64)}`,
            }),
            "utf8",
          );
          await client`
            update public.save_file
            set content = ${altered}, size = ${altered.byteLength}, sha256 = ${sha256Hex(altered)}
            where save_id = ${ownerBinding.saveId}::uuid and path = 'system/version_binding.json'
          `;
        }
      },
    });
    await expect(
      svcBinding.executeReadOnlyStatus(
        { userId: ownerBinding.userId },
        { protocol: STATE_DELTA_V2_PROTOCOL, saveId: ownerBinding.saveId, requestKey: randomUUID() },
      ),
    ).rejects.toMatchObject({ code: "SESSION_STATE_CONFLICT", status: 409 });
    const [rowB] = await orm
      .select()
      .from(schema.stateDeltaV2Session)
      .where(eq(schema.stateDeltaV2Session.id, sessionB));
    expect(rowB).toMatchObject({ status: "conflict", reservedBytes: 0, resultSummary: null });
    const chunksB = await orm
      .select()
      .from(schema.stateDeltaV2Chunk)
      .where(eq(schema.stateDeltaV2Chunk.sessionId, sessionB));
    expect(chunksB).toHaveLength(0);
    expect(await 查询配额()).toEqual({ bytes: 0, rows: 2 });

    // 场景 C：绑定字节未变，但 finalize 前可信来源撤销（provenanceVerifier 变 false），锁内复查独立拦截并落 conflict
    const ownerRevoked = await 建绑定存档();
    let provenanceValid = true;
    let sessionC = "";
    const svcRevoked = createReadOnlyStatusService({
      db: orm,
      transport: host!.transport,
      artifactCapabilities: ARTIFACT_CAPS,
      provenanceVerifier: () => provenanceValid,
      onPhase: (phase, info) => {
        if (phase === "staged") {
          sessionC = info.sessionId;
          provenanceValid = false;
        }
      },
    });
    await expect(
      svcRevoked.executeReadOnlyStatus(
        { userId: ownerRevoked.userId },
        { protocol: STATE_DELTA_V2_PROTOCOL, saveId: ownerRevoked.saveId, requestKey: randomUUID() },
      ),
    ).rejects.toMatchObject({ code: "INVALID_BINDING", status: 409 });
    const [rowC] = await orm
      .select()
      .from(schema.stateDeltaV2Session)
      .where(eq(schema.stateDeltaV2Session.id, sessionC));
    expect(rowC).toMatchObject({ status: "conflict", reservedBytes: 0, resultSummary: null });
    expect(await 查询配额()).toEqual({ bytes: 0, rows: 3 });
  });

  it("[测试时钟] 300 秒绝对 TTL 到期释放正文与额度，墓碑期 410，过 24 小时清理转 404", async () => {
    const { orm } = 要求PG();
    const owner = await 建绑定存档();
    const other = await 建绑定存档();
    const requestKey = randomUUID();
    let fakeNow = new Date("2026-11-21T00:00:00.000Z");

    const service = createReadOnlyStatusService({
      db: orm,
      transport: host!.transport,
      artifactCapabilities: ARTIFACT_CAPS,
      provenanceVerifier: 测试可信来源核验,
      clockNow: () => fakeNow,
    });

    const completed = await service.executeReadOnlyStatus(
      { userId: owner.userId },
      { protocol: STATE_DELTA_V2_PROTOCOL, saveId: owner.saveId, requestKey },
    );
    expect(completed.status).toBe("completed");
    expect((await 查询配额()).bytes).toBeGreaterThan(0);

    // 推进测试时钟至 300 秒 TTL 到期
    fakeNow = new Date(fakeNow.getTime() + STATE_DELTA_V2_LIMITS.absoluteTtlMs + 1);
    const cleaned = await service.cleanExpiredSessions(fakeNow);
    expect(cleaned.sessionsExpired).toBe(1);
    expect(await 查询配额()).toEqual({ bytes: 0, rows: 1 });

    // 本用户查询返回 410 SESSION_EXPIRED，重放同键返回 410 TOMBSTONE_REPLAY，跨用户仍返回 404
    await expect(
      service.getStatusSession({ userId: owner.userId }, completed.sessionId),
    ).rejects.toMatchObject({ code: "SESSION_EXPIRED", status: 410 });
    await expect(
      service.executeReadOnlyStatus(
        { userId: owner.userId },
        { protocol: STATE_DELTA_V2_PROTOCOL, saveId: owner.saveId, requestKey },
      ),
    ).rejects.toMatchObject({ code: "TOMBSTONE_REPLAY", status: 410 });
    await expect(
      service.getStatusSession({ userId: other.userId }, completed.sessionId),
    ).rejects.toMatchObject({ code: "FORBIDDEN", status: 404 });

    // 推进测试时钟至 24 小时墓碑保留期满，清理后彻底回收行配额
    fakeNow = new Date(fakeNow.getTime() + STATE_DELTA_V2_LIMITS.tombstoneRetentionMs + 1);
    const purged = await service.cleanExpiredSessions(fakeNow);
    expect(purged.tombstonesRemoved).toBe(1);
    expect(await 查询配额()).toEqual({ bytes: 0, rows: 0 });
    await expect(
      service.getStatusSession({ userId: owner.userId }, completed.sessionId),
    ).rejects.toMatchObject({ code: "FORBIDDEN", status: 404 });
  });

  it("事务同步栅栏：证明冻结宿主执行期间第二条独立 PG 连接可立即取得 save FOR UPDATE NOWAIT 行锁", async () => {
    const { orm } = 要求PG();
    const owner = await 建绑定存档();
    const probeConn = postgres(LOOPBACK_DATABASE_URL!, { max: 1, prepare: false });
    let acquiredSaveLockDuringHostRun = false;

    try {
      host!.setFaults({
        onDuringHostRun: async () => {
          // 冻结宿主子进程正在执行期间，第二条真实 PG 连接尝试立即锁定同一存档行（NOWAIT）。
          await probeConn.begin(async (tx) => {
            const rows = await tx<{ id: string; version: number }[]>`
              select id, version from public.save where id = ${owner.saveId}::uuid for update nowait
            `;
            if (rows.length === 1 && rows[0]!.id === owner.saveId) {
              acquiredSaveLockDuringHostRun = true;
            }
          });
        },
      });

      const service = createReadOnlyStatusService({
        db: orm,
        transport: host!.transport,
        artifactCapabilities: ARTIFACT_CAPS,
        provenanceVerifier: 测试可信来源核验,
      });
      const result = await service.executeReadOnlyStatus(
        { userId: owner.userId },
        { protocol: STATE_DELTA_V2_PROTOCOL, saveId: owner.saveId, requestKey: randomUUID() },
      );
      expect(acquiredSaveLockDuringHostRun).toBe(true);
      expect(result.status).toBe("completed");
      expect(result.stdout).toBe(synthFixture.directStdout);
    } finally {
      await probeConn.end({ timeout: 5 });
    }
  });

  it("坏片、缺片、宿主改写/新增/删除文件、非零退出码、非空 stderr 与非法 UTF-8 均拒绝且业务表零写入", async () => {
    const { orm } = 要求PG();
    const owner = await 建绑定存档();
    const beforeTables = await 采样业务五表(owner.saveId);
    const service = createReadOnlyStatusService({
      db: orm,
      transport: host!.transport,
      artifactCapabilities: ARTIFACT_CAPS,
      provenanceVerifier: 测试可信来源核验,
    });

    const cases: Array<{
      name: string;
      faults: Parameters<LocalReadOnlyStatusTestHost["setFaults"]>[0];
      expectedCode: string;
      expectedStatus: number;
    }> = [
      {
        name: "输出分片 SHA 损坏",
        faults: { corruptOutputChunkIndex: 0 },
        expectedCode: "SHA_MISMATCH",
        expectedStatus: 400,
      },
      {
        name: "输出分片缺失",
        faults: { omitOutputChunkIndex: 0 },
        expectedCode: "MISSING_CHUNK",
        expectedStatus: 400,
      },
      {
        name: "宿主改写 world.json 字节",
        faults: { mutateOutputFile: { path: "world.json", content: Buffer.from('{"tampered":true}') } },
        expectedCode: "READ_ONLY_VIOLATION",
        expectedStatus: 422,
      },
      {
        name: "宿主新增脏文件",
        faults: { addExtraOutputFile: { path: "stray.log", content: Buffer.from("dirty") } },
        expectedCode: "READ_ONLY_VIOLATION",
        expectedStatus: 422,
      },
      {
        name: "宿主删除选中文件",
        faults: { dropOutputFile: "world.json" },
        expectedCode: "READ_ONLY_VIOLATION",
        expectedStatus: 422,
      },
      {
        name: "冻结宿主非零退出码",
        faults: { overrideExitCode: 2 },
        expectedCode: "ENGINE_FAILED",
        expectedStatus: 502,
      },
      {
        name: "冻结宿主非空 stderr",
        faults: { overrideStderr: Buffer.from("unexpected stderr\n", "utf8") },
        expectedCode: "ENGINE_FAILED",
        expectedStatus: 502,
      },
      {
        name: "冻结宿主非法 UTF-8 stdout",
        faults: { overrideStdoutBytes: Buffer.from([0xff, 0xfe, 0xfd]) },
        expectedCode: "ENGINE_FAILED",
        expectedStatus: 502,
      },
    ];

    for (const item of cases) {
      // 每次故障测试前清空暂存表（不动业务五表），验证均不得产生 completed
      await 要求PG().sql.unsafe(
        "truncate table state_delta_v2_chunk, state_delta_v2_file, state_delta_v2_session, state_delta_v2_tombstone",
      );
      await 要求PG().sql.unsafe("update state_delta_v2_quota set reserved_bytes = 0, row_count = 0 where id = 1");

      host!.setFaults(item.faults);
      await expect(
        service.executeReadOnlyStatus(
          { userId: owner.userId },
          { protocol: STATE_DELTA_V2_PROTOCOL, saveId: owner.saveId, requestKey: randomUUID() },
        ),
        item.name,
      ).rejects.toMatchObject({ code: item.expectedCode, status: item.expectedStatus });

      const sessions = await orm
        .select()
        .from(schema.stateDeltaV2Session)
        .where(eq(schema.stateDeltaV2Session.saveId, owner.saveId));
      expect(sessions, `${item.name} 应存在失败会话记录`).toHaveLength(1);
      expect(sessions[0]!.status, `${item.name} 不得提交 completed`).toBe("failed");
      expect(sessions[0]!.resultSummary, `${item.name} 不得写入成功摘要`).toBeNull();
      expect(await 采样业务五表(owner.saveId), `${item.name} 业务五表必须零写入`).toBe(beforeTables);
    }

    // 顺带验证单调截止预算超时（收紧候选预算为 80ms + 宿主延迟 200ms -> 504 ATTEMPT_DEADLINE）
    await 要求PG().sql.unsafe(
      "truncate table state_delta_v2_chunk, state_delta_v2_file, state_delta_v2_session, state_delta_v2_tombstone",
    );
    await 要求PG().sql.unsafe("update state_delta_v2_quota set reserved_bytes = 0, row_count = 0 where id = 1");
    host!.setFaults({ delayMs: 250 });
    const tightBudgetSvc = createReadOnlyStatusService({
      db: orm,
      transport: host!.transport,
      artifactCapabilities: ARTIFACT_CAPS,
      provenanceVerifier: 测试可信来源核验,
      budgetLimits: { candidateMs: 120 },
    });
    await expect(
      tightBudgetSvc.executeReadOnlyStatus(
        { userId: owner.userId },
        { protocol: STATE_DELTA_V2_PROTOCOL, saveId: owner.saveId, requestKey: randomUUID() },
      ),
    ).rejects.toMatchObject({ code: "ATTEMPT_DEADLINE", status: 504 });
    expect(await 采样业务五表(owner.saveId)).toBe(beforeTables);
  });

  it("R1 回归：新执行缺少可信来源验证器、返回非同步布尔 true 或抛异常均在认领与宿主前 409 拒绝且宿主启动数为零", async () => {
    const { orm } = 要求PG();
    const owner = await 建绑定存档();
    const beforeSpawns = host!.getStats().hostSpawnCount;

    // 即使绑定完整且双侧能力俱备，未提供 provenanceVerifier 仍必须 409 INVALID_BINDING 拒绝
    const noVerifierSvc = createReadOnlyStatusService({
      db: orm,
      transport: host!.transport,
      artifactCapabilities: ARTIFACT_CAPS,
    });
    await expect(
      noVerifierSvc.executeReadOnlyStatus(
        { userId: owner.userId },
        { protocol: STATE_DELTA_V2_PROTOCOL, saveId: owner.saveId, requestKey: randomUUID() },
      ),
    ).rejects.toMatchObject({ code: "INVALID_BINDING", status: 409 });

    const rejectedVerifiers: Array<{ label: string; verifier: ProvenanceVerifier }> = [
      { label: "返回 false", verifier: () => false },
      {
        label: "返回 Promise.resolve(true)",
        verifier: (() => Promise.resolve(true)) as unknown as ProvenanceVerifier,
      },
      {
        label: "返回字符串 'true'",
        verifier: (() => "true") as unknown as ProvenanceVerifier,
      },
      {
        label: "返回数字 1",
        verifier: (() => 1) as unknown as ProvenanceVerifier,
      },
      {
        label: "验证器抛出异常",
        verifier: () => {
          throw new Error("来源校验异常");
        },
      },
    ];

    for (const item of rejectedVerifiers) {
      const svc = createReadOnlyStatusService({
        db: orm,
        transport: host!.transport,
        artifactCapabilities: ARTIFACT_CAPS,
        provenanceVerifier: item.verifier,
      });
      await expect(
        svc.executeReadOnlyStatus(
          { userId: owner.userId },
          { protocol: STATE_DELTA_V2_PROTOCOL, saveId: owner.saveId, requestKey: randomUUID() },
        ),
        item.label,
      ).rejects.toMatchObject({ code: "INVALID_BINDING", status: 409 });
    }

    expect(host!.getStats().hostSpawnCount - beforeSpawns).toBe(0);
    expect(await 查询配额()).toEqual({ bytes: 0, rows: 0 });
  });

  it("R2 回归：显式重试在单短事务锁内先重查归属/版本/绑定字节/可信来源/能力；撤销来源、推进版本、绑定漂移或失能力时原代次保持且宿主零启动", async () => {
    const { orm, sql: client } = 要求PG();
    const owner = await 建绑定存档();
    const other = await 建绑定存档();
    let provenanceAllowed = true;

    const svc = 建测试服务({
      provenanceVerifier: (binding, ctx) => provenanceAllowed && 测试可信来源核验(binding, ctx),
    });

    // 第一代断线进入可重试 failed（generation=1）
    host!.setFaults({ abortBeforeExecuteResponse: true });
    await expect(
      svc.executeReadOnlyStatus(
        { userId: owner.userId },
        { protocol: STATE_DELTA_V2_PROTOCOL, saveId: owner.saveId, requestKey: randomUUID() },
      ),
    ).rejects.toMatchObject({ code: "ENGINE_FAILED", status: 502 });
    host!.setFaults({});

    const [failedRow] = await orm
      .select()
      .from(schema.stateDeltaV2Session)
      .where(eq(schema.stateDeltaV2Session.saveId, owner.saveId));
    expect(failedRow).toMatchObject({ status: "failed", generation: 1, retryable: true });
    const sessionId = failedRow!.id;
    const spawnsAfterGen1 = host!.getStats().hostSpawnCount;

    // 负例 0：跨用户重试 -> 404 FORBIDDEN，代次与宿主计数保持原值
    await expect(
      svc.retryStatusSession({ userId: other.userId }, { sessionId, expectedGeneration: 1 }),
    ).rejects.toMatchObject({ code: "FORBIDDEN", status: 404 });

    // 负例 1：撤销可信来源 -> 409 INVALID_BINDING，代次保持 1，宿主零启动
    provenanceAllowed = false;
    await expect(
      svc.retryStatusSession({ userId: owner.userId }, { sessionId, expectedGeneration: 1 }),
    ).rejects.toMatchObject({ code: "INVALID_BINDING", status: 409 });
    provenanceAllowed = true;

    // 负例 2：存档版本推进 -> 409 SESSION_STATE_CONFLICT，代次保持 1，宿主零启动
    await client`update public.save set version = 1 where id = ${owner.saveId}::uuid`;
    await expect(
      svc.retryStatusSession({ userId: owner.userId }, { sessionId, expectedGeneration: 1 }),
    ).rejects.toMatchObject({ code: "SESSION_STATE_CONFLICT", status: 409 });
    await client`update public.save set version = 0 where id = ${owner.saveId}::uuid`;

    // 负例 3：版本绑定字节漂移 -> 409 SESSION_STATE_CONFLICT，代次保持 1，宿主零启动
    const drifted = Buffer.from(
      JSON.stringify({
        ...JSON.parse(owner.bindingBytes!.toString("utf8")),
        priorDeclaredRef: "tampered-drift",
      }),
      "utf8",
    );
    await client`
      update public.save_file
      set content = ${drifted}, size = ${drifted.byteLength}, sha256 = ${sha256Hex(drifted)}
      where save_id = ${owner.saveId}::uuid and path = 'system/version_binding.json'
    `;
    await expect(
      svc.retryStatusSession({ userId: owner.userId }, { sessionId, expectedGeneration: 1 }),
    ).rejects.toMatchObject({ code: "SESSION_STATE_CONFLICT", status: 409 });
    await client`
      update public.save_file
      set content = ${owner.bindingBytes!}, size = ${owner.bindingBytes!.byteLength}, sha256 = ${sha256Hex(owner.bindingBytes!)}
      where save_id = ${owner.saveId}::uuid and path = 'system/version_binding.json'
    `;

    // 负例 4：宿主侧缺失能力 -> 409 CAPABILITY_UNSUPPORTED，代次保持 1，宿主零启动
    const noHostCapRetrySvc = 建测试服务({
      transport: {
        hostCapabilities: [],
        executeReadOnlyStatus: host!.transport.executeReadOnlyStatus,
      },
    });
    await expect(
      noHostCapRetrySvc.retryStatusSession({ userId: owner.userId }, { sessionId, expectedGeneration: 1 }),
    ).rejects.toMatchObject({ code: "CAPABILITY_UNSUPPORTED", status: 409 });

    // 验证上述全部负例后，数据库内原代次仍为 1、状态仍为 failed/retryable，且宿主零启动
    const [stillGen1] = await orm
      .select()
      .from(schema.stateDeltaV2Session)
      .where(eq(schema.stateDeltaV2Session.id, sessionId));
    expect(stillGen1).toMatchObject({ status: "failed", generation: 1, retryable: true, attemptCount: 1 });
    expect(host!.getStats().hostSpawnCount).toBe(spawnsAfterGen1);

    // 恢复全部前置条件后，显式重试成功进入 generation=2 并完成
    const retried = await svc.retryStatusSession(
      { userId: owner.userId },
      { sessionId, expectedGeneration: 1 },
    );
    expect(retried.status).toBe("completed");
    expect(retried.generation).toBe(2);
    expect(retried.stdout).toBe(synthFixture.directStdout);
    expect(host!.getStats().hostSpawnCount).toBe(spawnsAfterGen1 + 1);
  });

  it("R3 回归：已完成且未过期的原会话在无宿主/无能力/绑定变化的新实例上按同键与同会话直接复取同一结果，且不重跑、跨用户拒绝", async () => {
    const { orm, sql: client } = 要求PG();
    const owner = await 建绑定存档();
    const other = await 建绑定存档();
    const requestKey = randomUUID();
    const beforeSpawns = host!.getStats().hostSpawnCount;

    const svc = 建测试服务();
    const completed = await svc.executeReadOnlyStatus(
      { userId: owner.userId },
      { protocol: STATE_DELTA_V2_PROTOCOL, saveId: owner.saveId, requestKey },
    );
    expect(completed.status).toBe("completed");
    expect(completed.sealedVersion).toBe("0");
    expect(host!.getStats().hostSpawnCount - beforeSpawns).toBe(1);

    // 模拟完成后宿主不可用、存档推进版本且绑定文件已被改写/删除
    await client`update public.save set version = 2 where id = ${owner.saveId}::uuid`;
    await client`delete from public.save_file where save_id = ${owner.saveId}::uuid and path = 'system/version_binding.json'`;

    // 全新无宿主、无能力表、无来源验证器的服务实例
    const hostlessRestartedSvc = createReadOnlyStatusService({ db: orm });

    // 同一拥有者按 sessionId 与按原 requestKey 均直接复取完全一致的原封存版本与结果
    const byId = await hostlessRestartedSvc.getStatusSession({ userId: owner.userId }, completed.sessionId);
    const byKey = await hostlessRestartedSvc.executeReadOnlyStatus(
      { userId: owner.userId },
      { protocol: STATE_DELTA_V2_PROTOCOL, saveId: owner.saveId, requestKey },
    );
    expect(byId.status).toBe("completed");
    expect(byId.result).toEqual(byKey);
    expect(byKey.replayed).toBe(true);
    expect(byKey.sessionId).toBe(completed.sessionId);
    expect(byKey.sealedVersion).toBe("0");
    expect(byKey.stdout).toBe(synthFixture.directStdout);
    expect(host!.getStats().hostSpawnCount - beforeSpawns).toBe(1);

    // 跨用户按 sessionId 与原 requestKey 均被 404 FORBIDDEN 拒绝
    await expect(
      hostlessRestartedSvc.getStatusSession({ userId: other.userId }, completed.sessionId),
    ).rejects.toMatchObject({ code: "FORBIDDEN", status: 404 });
    await expect(
      hostlessRestartedSvc.executeReadOnlyStatus(
        { userId: other.userId },
        { protocol: STATE_DELTA_V2_PROTOCOL, saveId: owner.saveId, requestKey },
      ),
    ).rejects.toMatchObject({ code: "FORBIDDEN", status: 404 });

    // 同一无宿主/无来源验证器实例发起新 requestKey 仍严格受 R1 拦截（409），绝不放行新执行
    await expect(
      hostlessRestartedSvc.executeReadOnlyStatus(
        { userId: owner.userId },
        { protocol: STATE_DELTA_V2_PROTOCOL, saveId: owner.saveId, requestKey: randomUUID() },
      ),
    ).rejects.toMatchObject({ code: "INVALID_BINDING", status: 409 });
    expect(host!.getStats().hostSpawnCount - beforeSpawns).toBe(1);
  });

  it("R4 回归：回环持续分段收包在绝对单调预算处主动取消并返回 504 ATTEMPT_DEADLINE，清理不续时且不提交 completed", async () => {
    const { orm } = 要求PG();
    const owner = await 建绑定存档();
    const beforeTables = await 采样业务五表(owner.saveId);

    // 场景 1：独立原生回环 HTTP 探针，在 250ms 总预算下以 45ms 间隔持续发送合法 JSON 片段（总计 ~630ms），
    // 若客户端错误使用空闲超时会拖到 ~630ms+；绝对单调截止必须在 ~250ms 主动取消。
    const probeServer = http.createServer((req, res) => {
      const urlPath = (req.url ?? "/").split("?")[0] ?? "/";
      req.resume();
      req.on("end", () => {
        if (req.method === "POST" && urlPath === "/v2/test-host/jobs") {
          const b = Buffer.from(JSON.stringify({ protocol: STATE_DELTA_V2_PROTOCOL, jobId: "probe-1" }), "utf8");
          res.writeHead(200, { "content-type": "application/json", "content-length": String(b.byteLength) });
          res.end(b);
          return;
        }
        if (req.method === "PUT" && urlPath.includes("/input/")) {
          const b = Buffer.from(JSON.stringify({ protocol: STATE_DELTA_V2_PROTOCOL, accepted: true }), "utf8");
          res.writeHead(200, { "content-type": "application/json", "content-length": String(b.byteLength) });
          res.end(b);
          return;
        }
        if (req.method === "POST" && urlPath.endsWith("/execute")) {
          const payload = Buffer.from(
            JSON.stringify({
              protocol: STATE_DELTA_V2_PROTOCOL,
              exitCode: 0,
              stdoutBase64: Buffer.from("trickle-status", "utf8").toString("base64"),
              stderrBase64: "",
              outputChunkCount: 0,
              outputManifest: [],
            }),
            "utf8",
          );
          res.writeHead(200, {
            "content-type": "application/json",
            "content-length": String(payload.byteLength),
          });
          const pieces = 14;
          const step = Math.max(1, Math.ceil(payload.byteLength / pieces));
          let idx = 0;
          const writeNext = () => {
            if (res.destroyed || res.writableEnded) return;
            const start = idx * step;
            if (start >= payload.byteLength) {
              res.end();
              return;
            }
            res.write(payload.subarray(start, Math.min(payload.byteLength, start + step)));
            idx += 1;
            if (idx * step < payload.byteLength) {
              const t = setTimeout(writeNext, 45);
              res.once("close", () => clearTimeout(t));
            } else {
              res.end();
            }
          };
          writeNext();
          return;
        }
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ protocol: STATE_DELTA_V2_PROTOCOL, deleted: true }));
      });
    });

    await new Promise<void>((resolve) => probeServer.listen(0, "127.0.0.1", resolve));
    const probeAddr = probeServer.address();
    if (!probeAddr || typeof probeAddr === "string") throw new Error("无法获取探针端口");
    const probeTransport = createLoopbackReadOnlyStatusTransport({
      baseUrl: `http://127.0.0.1:${probeAddr.port}`,
      hostCapabilities: [STATE_DELTA_V2_STATUS_CAPABILITY],
    });

    try {
      const probeSvc = createReadOnlyStatusService({
        db: orm,
        transport: probeTransport,
        artifactCapabilities: ARTIFACT_CAPS,
        provenanceVerifier: 测试可信来源核验,
        budgetLimits: { candidateMs: 250 },
      });

      const t0 = performance.now();
      await expect(
        probeSvc.executeReadOnlyStatus(
          { userId: owner.userId },
          { protocol: STATE_DELTA_V2_PROTOCOL, saveId: owner.saveId, requestKey: randomUUID() },
        ),
      ).rejects.toMatchObject({ code: "ATTEMPT_DEADLINE", status: 504 });
      const elapsedMs = performance.now() - t0;

      // 250ms 总预算必须准时收口（远小于分段总时长 ~630ms 与旧 2000ms 清理超时）
      expect(elapsedMs).toBeGreaterThanOrEqual(220);
      expect(elapsedMs).toBeLessThan(430);

      const sessions = await orm
        .select()
        .from(schema.stateDeltaV2Session)
        .where(eq(schema.stateDeltaV2Session.saveId, owner.saveId));
      expect(sessions).toHaveLength(1);
      expect(sessions[0]!.status).not.toBe("completed");
      expect(sessions[0]!.resultSummary).toBeNull();
    } finally {
      await new Promise<void>((resolve) => probeServer.close(() => resolve()));
    }

    // 场景 2：真实测试宿主持续分段回包（trickleExecuteResponse），同样在 250ms 预算内主动取消且零写业务表
    await 要求PG().sql.unsafe(
      "truncate table state_delta_v2_chunk, state_delta_v2_file, state_delta_v2_session, state_delta_v2_tombstone",
    );
    await 要求PG().sql.unsafe("update state_delta_v2_quota set reserved_bytes = 0, row_count = 0 where id = 1");

    host!.setFaults({ trickleExecuteResponse: { chunks: 14, intervalMs: 45 } });
    const trickleSvc = 建测试服务({ budgetLimits: { candidateMs: 250 } });
    const t1 = performance.now();
    await expect(
      trickleSvc.executeReadOnlyStatus(
        { userId: owner.userId },
        { protocol: STATE_DELTA_V2_PROTOCOL, saveId: owner.saveId, requestKey: randomUUID() },
      ),
    ).rejects.toMatchObject({ code: "ATTEMPT_DEADLINE", status: 504 });
    const elapsedHostMs = performance.now() - t1;
    expect(elapsedHostMs).toBeGreaterThanOrEqual(220);
    expect(elapsedHostMs).toBeLessThan(430);

    const hostSessions = await orm
      .select()
      .from(schema.stateDeltaV2Session)
      .where(eq(schema.stateDeltaV2Session.saveId, owner.saveId));
    expect(hostSessions).toHaveLength(1);
    expect(hostSessions[0]!.status).not.toBe("completed");
    expect(hostSessions[0]!.resultSummary).toBeNull();
    expect(await 采样业务五表(owner.saveId)).toBe(beforeTables);
  });

  it("冻结子进程直跑只读 status 与隔离目录路径保护核验", async () => {
    const manifest = getEngineManifest();
    const resolved = resolveArtifactExecution(DEFAULT_ARTIFACT_ID, process.cwd(), manifest);
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "xchao-v2-proc-"));
    try {
      fs.writeFileSync(path.join(dir, "world.json"), synthFixture.files["world.json"]!);
      if (synthFixture.files["abm_state.npz"]) {
        fs.writeFileSync(path.join(dir, "abm_state.npz"), synthFixture.files["abm_state.npz"]!);
      }
      const out = await runFrozenStatusProcess({
        pythonBin: PYTHON_BIN,
        artifactDir: resolved.artifactDir,
        workDir: dir,
        timeoutMs: 15_000,
      });
      expect(out.exitCode).toBe(0);
      expect(out.stderrBytes.byteLength).toBe(0);
      expect(new TextDecoder("utf-8", { fatal: true }).decode(out.stdoutBytes)).toBe(
        synthFixture.directStdout,
      );
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  async function 持独立PG行锁(runLock: (tx: postgres.TransactionSql) => Promise<void>) {
    const lockConn = postgres(LOOPBACK_DATABASE_URL!, { max: 1, prepare: false });
    let acquired!: () => void;
    let release!: () => void;
    const acquiredPromise = new Promise<void>((resolve) => {
      acquired = resolve;
    });
    const releasePromise = new Promise<void>((resolve) => {
      release = resolve;
    });
    const task = lockConn.begin(async (tx) => {
      await runLock(tx);
      acquired();
      await releasePromise;
    });
    await acquiredPromise;
    return {
      release: async () => {
        release();
        await task;
        await lockConn.end({ timeout: 5 });
      },
    };
  }

  async function 等待PG出现真实锁等待(
    timeoutMs = 2_000,
    predicate?: (row: { pid: number; state: string; wait_event_type: string | null; query: string }) => boolean,
  ): Promise<void> {
    const { sql: client } = 要求PG();
    const started = Date.now();
    let last: unknown;
    while (Date.now() - started < timeoutMs) {
      const rows = await client<{ pid: number; state: string; wait_event_type: string | null; query: string }[]>`
        select pid, state, wait_event_type, query from pg_stat_activity
        where datname = current_database() and pid <> pg_backend_pid()
      `;
      last = rows;
      if (
        rows.some((row) =>
          row.wait_event_type === "Lock" && (!predicate || predicate(row)),
        )
      ) {
        return;
      }
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    throw new Error(`未在 PostgreSQL 观察到真实 Lock 等待：${JSON.stringify(last)}`);
  }

  function 跟踪结算<T>(promise: Promise<T>): Promise<{ ok: true; value: T } | { ok: false; error: unknown }> {
    return promise.then(
      (value) => ({ ok: true as const, value }),
      (error: unknown) => ({ ok: false as const, error }),
    );
  }

  it("R3b 回归：[测试时钟] 完成态按同键或会话 ID 复取在真实 PG 等锁期间跨过绝对 TTL 时一律拒绝（410），同时保留未过期脱宿主复取、原版本、零重跑与当前归属", async () => {
    const { orm, sql: client } = 要求PG();
    const owner = await 建绑定存档();
    const owner2 = await 建绑定存档();
    const other = await 建绑定存档();
    const requestKey = randomUUID();
    const requestKey2 = randomUUID();
    const beforeSpawns = host!.getStats().hostSpawnCount;

    const baseTime = new Date("2026-11-21T08:00:00.000Z");
    let fakeNow = new Date(baseTime.getTime());

    const svc = 建测试服务({ clockNow: () => fakeNow });
    const completed1 = await svc.executeReadOnlyStatus(
      { userId: owner.userId },
      { protocol: STATE_DELTA_V2_PROTOCOL, saveId: owner.saveId, requestKey },
    );
    const completed2 = await svc.executeReadOnlyStatus(
      { userId: owner2.userId },
      { protocol: STATE_DELTA_V2_PROTOCOL, saveId: owner2.saveId, requestKey: requestKey2 },
    );
    expect(completed1.status).toBe("completed");
    expect(completed2.status).toBe("completed");
    expect(host!.getStats().hostSpawnCount - beforeSpawns).toBe(2);

    // 模拟完成后存档版本推进、绑定被清除、且查询走无宿主/无能力/无验证器实例
    await client`update public.save set version = 5 where id = ${owner.saveId}::uuid`;
    await client`delete from public.save_file where save_id = ${owner.saveId}::uuid and path = 'system/version_binding.json'`;
    await client`update public.save set version = 5 where id = ${owner2.saveId}::uuid`;
    await client`delete from public.save_file where save_id = ${owner2.saveId}::uuid and path = 'system/version_binding.json'`;

    const hostlessSvc = createReadOnlyStatusService({
      db: orm,
      clockNow: () => fakeNow,
    });

    // 1. 尚余 150 ms（未过期）：脱宿主按同键与按会话 ID 均返回原版本 "0" 与原结果，宿主零重跑，跨用户 404
    fakeNow = new Date(baseTime.getTime() + STATE_DELTA_V2_LIMITS.absoluteTtlMs - 150);
    const unexpiredByKey = await hostlessSvc.executeReadOnlyStatus(
      { userId: owner.userId },
      { protocol: STATE_DELTA_V2_PROTOCOL, saveId: owner.saveId, requestKey },
    );
    const unexpiredById = await hostlessSvc.getStatusSession({ userId: owner.userId }, completed1.sessionId);
    expect(unexpiredByKey.replayed).toBe(true);
    expect(unexpiredByKey.sealedVersion).toBe("0");
    expect(unexpiredByKey.stdout).toBe(synthFixture.directStdout);
    expect(unexpiredById.result).toEqual(unexpiredByKey);
    await expect(
      hostlessSvc.getStatusSession({ userId: other.userId }, completed1.sessionId),
    ).rejects.toMatchObject({ code: "FORBIDDEN", status: 404 });
    await expect(
      hostlessSvc.executeReadOnlyStatus(
        { userId: other.userId },
        { protocol: STATE_DELTA_V2_PROTOCOL, saveId: owner.saveId, requestKey },
      ),
    ).rejects.toMatchObject({ code: "FORBIDDEN", status: 404 });
    expect(host!.getStats().hostSpawnCount - beforeSpawns).toBe(2);

    // 2. 场景 A（配额行锁）：尚余 100 ms 时发起同键复取，等待真实 PG 配额行锁期间将时钟推进到到期后 1 ms 再放锁
    fakeNow = new Date(baseTime.getTime() + STATE_DELTA_V2_LIMITS.absoluteTtlMs - 100);
    const quotaLock = await 持独立PG行锁(async (tx) => {
      await tx`select id from state_delta_v2_quota where id = 1 for update`;
    });
    const replayQuotaSettled = 跟踪结算(
      hostlessSvc.executeReadOnlyStatus(
        { userId: owner.userId },
        { protocol: STATE_DELTA_V2_PROTOCOL, saveId: owner.saveId, requestKey },
      ),
    );
    try {
      await 等待PG出现真实锁等待();
      fakeNow = new Date(baseTime.getTime() + STATE_DELTA_V2_LIMITS.absoluteTtlMs + 1);
    } finally {
      await quotaLock.release();
    }
    const replayQuotaOutcome = await replayQuotaSettled;
    expect(replayQuotaOutcome.ok).toBe(false);
    if (!replayQuotaOutcome.ok) {
      expect(replayQuotaOutcome.error).toMatchObject({ status: 410 });
    }
    await expect(
      hostlessSvc.getStatusSession({ userId: owner.userId }, completed1.sessionId),
    ).rejects.toMatchObject({ code: "SESSION_EXPIRED", status: 410 });
    await expect(
      hostlessSvc.getStatusSession({ userId: other.userId }, completed1.sessionId),
    ).rejects.toMatchObject({ code: "FORBIDDEN", status: 404 });
    expect(host!.getStats().hostSpawnCount - beforeSpawns).toBe(2);

    // 3. 场景 B（存档行锁）：配额清理在未过期时已通过，随后在 save FOR UPDATE 等锁期间跨过 TTL，读取原会话后重查时钟必须拒绝（410 SESSION_EXPIRED）
    fakeNow = new Date(baseTime.getTime() + STATE_DELTA_V2_LIMITS.absoluteTtlMs - 100);
    const saveLock = await 持独立PG行锁(async (tx) => {
      await tx`select id from public.save where id = ${owner2.saveId}::uuid for update`;
    });
    const replaySaveSettled = 跟踪结算(
      hostlessSvc.executeReadOnlyStatus(
        { userId: owner2.userId },
        { protocol: STATE_DELTA_V2_PROTOCOL, saveId: owner2.saveId, requestKey: requestKey2 },
      ),
    );
    try {
      await 等待PG出现真实锁等待();
      fakeNow = new Date(baseTime.getTime() + STATE_DELTA_V2_LIMITS.absoluteTtlMs + 1);
    } finally {
      await saveLock.release();
    }
    const replaySaveOutcome = await replaySaveSettled;
    expect(replaySaveOutcome.ok).toBe(false);
    if (!replaySaveOutcome.ok) {
      expect(replaySaveOutcome.error).toMatchObject({ code: "SESSION_EXPIRED", status: 410 });
    }
    expect(host!.getStats().hostSpawnCount - beforeSpawns).toBe(2);

    // 4. 场景 C（按会话 ID 等锁读期间推进测试时钟）：进入 getStatusSession 时尚未到期，真实 PG 读操作开始等锁后再跨过 TTL -> 410 SESSION_EXPIRED
    const owner3 = await 建绑定存档();
    const baseTime3 = new Date("2026-11-21T09:00:00.000Z");
    let fakeNow3 = new Date(baseTime3.getTime());
    const svc3 = 建测试服务({ clockNow: () => fakeNow3 });
    const completed3 = await svc3.executeReadOnlyStatus(
      { userId: owner3.userId },
      { protocol: STATE_DELTA_V2_PROTOCOL, saveId: owner3.saveId, requestKey: randomUUID() },
    );
    fakeNow3 = new Date(baseTime3.getTime() + STATE_DELTA_V2_LIMITS.absoluteTtlMs - 100);
    const hostlessReadSvc3 = createReadOnlyStatusService({
      db: orm,
      clockNow: () => fakeNow3,
    });
    const sessionTableLock = await 持独立PG行锁(async (tx) => {
      await tx.unsafe("lock table state_delta_v2_session in access exclusive mode");
    });
    const byIdSettled = 跟踪结算(
      hostlessReadSvc3.getStatusSession({ userId: owner3.userId }, completed3.sessionId),
    );
    try {
      await 等待PG出现真实锁等待(
        2_000,
        (row) => row.wait_event_type === "Lock" && /state_delta_v2_session/i.test(row.query),
      );
      fakeNow3 = new Date(baseTime3.getTime() + STATE_DELTA_V2_LIMITS.absoluteTtlMs + 1);
    } finally {
      await sessionTableLock.release();
    }
    const byIdOutcome = await byIdSettled;
    expect(byIdOutcome.ok).toBe(false);
    if (!byIdOutcome.ok) {
      expect(byIdOutcome.error).toMatchObject({ code: "SESSION_EXPIRED", status: 410 });
    }
    expect(host!.getStats().hostSpawnCount - beforeSpawns).toBe(3);
  });

  it("R4b 回归：两条独立 PG 连接先后持配额行锁与存档行锁，累计等待沿同一 250 ms 单调预算及时中止并回滚（覆盖准备/换代/封存/失败清理）", async () => {
    const { orm, sql: client } = 要求PG();
    const owner = await 建绑定存档();
    const beforeTables = await 采样业务五表(owner.saveId);
    const beforeSpawns = host!.getStats().hostSpawnCount;

    // 场景 1（准备阶段 prepare）：总预算 250 ms，conn1 持配额锁 ~160 ms，conn2 持存档锁 ~380 ms。
    // 若 lock_timeout 未随剩余预算刷新，会拖到 380 ms+；刷新后必须在 ~250 ms 以 504 ATTEMPT_DEADLINE 退出且零宿主启动、零会话落库。
    const quotaLock1 = await 持独立PG行锁(async (tx) => {
      await tx`select id from state_delta_v2_quota where id = 1 for update`;
    });
    const saveLock1 = await 持独立PG行锁(async (tx) => {
      await tx`select id from public.save where id = ${owner.saveId}::uuid for update`;
    });
    try {
      const budgetSvc = 建测试服务({ budgetLimits: { candidateMs: 250 } });
      const t0 = performance.now();
      const attemptSettled = 跟踪结算(
        budgetSvc.executeReadOnlyStatus(
          { userId: owner.userId },
          { protocol: STATE_DELTA_V2_PROTOCOL, saveId: owner.saveId, requestKey: randomUUID() },
        ),
      );

      await 等待PG出现真实锁等待();
      await new Promise((resolve) => setTimeout(resolve, 160));
      await quotaLock1.release();

      // 释放配额锁后应立即在 save FOR UPDATE 再次进入锁等待，但剩余预算仅 ~90 ms，应在 ~250 ms 总耗时内被 PG lock_timeout 中止
      const attemptOutcome = await attemptSettled;
      const elapsedMs = performance.now() - t0;
      expect(attemptOutcome.ok).toBe(false);
      if (!attemptOutcome.ok) {
        expect(attemptOutcome.error).toMatchObject({ code: "ATTEMPT_DEADLINE", status: 504 });
      }
      expect(elapsedMs).toBeGreaterThanOrEqual(220);
      expect(elapsedMs).toBeLessThan(340);

      expect(host!.getStats().hostSpawnCount - beforeSpawns).toBe(0);
      expect(await 查询配额()).toEqual({ bytes: 0, rows: 0 });
      const sessionsAfterPrepareTimeout = await orm
        .select()
        .from(schema.stateDeltaV2Session)
        .where(eq(schema.stateDeltaV2Session.saveId, owner.saveId));
      expect(sessionsAfterPrepareTimeout).toHaveLength(0);
      expect(await 采样业务五表(owner.saveId)).toBe(beforeTables);
    } finally {
      await saveLock1.release();
    }

    // 场景 2（正常双锁交接但累计仍在预算内）：总预算 2,500 ms，配额锁 40 ms + 存档锁 40 ms -> 保留原锁序并正常完成
    const quotaLockOk = await 持独立PG行锁(async (tx) => {
      await tx`select id from state_delta_v2_quota where id = 1 for update`;
    });
    const saveLockOk = await 持独立PG行锁(async (tx) => {
      await tx`select id from public.save where id = ${owner.saveId}::uuid for update`;
    });
    const okReqKey = randomUUID();
    const okSvc = 建测试服务({ budgetLimits: { candidateMs: 2_500 } });
    const okSettled = 跟踪结算(
      okSvc.executeReadOnlyStatus(
        { userId: owner.userId },
        { protocol: STATE_DELTA_V2_PROTOCOL, saveId: owner.saveId, requestKey: okReqKey },
      ),
    );
    await 等待PG出现真实锁等待();
    await new Promise((resolve) => setTimeout(resolve, 40));
    await quotaLockOk.release();
    await new Promise((resolve) => setTimeout(resolve, 40));
    await saveLockOk.release();
    const okOutcome = await okSettled;
    expect(okOutcome.ok).toBe(true);
    if (okOutcome.ok) {
      expect(okOutcome.value.status).toBe("completed");
      expect(okOutcome.value.stdout).toBe(synthFixture.directStdout);
    }

    // 场景 3（换代 retry、失败清理 markFailed、封存 finalize 边界双锁累计 250 ms 预算）
    await client.unsafe(
      "truncate table state_delta_v2_chunk, state_delta_v2_file, state_delta_v2_session, state_delta_v2_tombstone",
    );
    await client.unsafe("update state_delta_v2_quota set reserved_bytes = 0, row_count = 0 where id = 1");

    host!.setFaults({ abortBeforeExecuteResponse: true });
    const gen1Svc = 建测试服务();
    await expect(
      gen1Svc.executeReadOnlyStatus(
        { userId: owner.userId },
        { protocol: STATE_DELTA_V2_PROTOCOL, saveId: owner.saveId, requestKey: randomUUID() },
      ),
    ).rejects.toMatchObject({ code: "ENGINE_FAILED", status: 502 });
    host!.setFaults({});

    const [failedRow] = await orm
      .select()
      .from(schema.stateDeltaV2Session)
      .where(eq(schema.stateDeltaV2Session.saveId, owner.saveId));
    expect(failedRow).toMatchObject({ status: "failed", generation: 1, retryable: true });
    const sessionId = failedRow!.id;
    const spawnsBeforeRetry = host!.getStats().hostSpawnCount;

    // 3a. retryStatusSession 双锁（配额锁 160 ms + 存档锁 380 ms，预算 250 ms）
    const quotaLockRetry = await 持独立PG行锁(async (tx) => {
      await tx`select id from state_delta_v2_quota where id = 1 for update`;
    });
    const saveLockRetry = await 持独立PG行锁(async (tx) => {
      await tx`select id from public.save where id = ${owner.saveId}::uuid for update`;
    });
    try {
      const retryBudgetSvc = 建测试服务({ budgetLimits: { candidateMs: 250 } });
      const tRetry = performance.now();
      const retrySettled = 跟踪结算(
        retryBudgetSvc.retryStatusSession(
          { userId: owner.userId },
          { sessionId, expectedGeneration: 1 },
        ),
      );
      await 等待PG出现真实锁等待();
      await new Promise((resolve) => setTimeout(resolve, 160));
      await quotaLockRetry.release();

      const retryOutcome = await retrySettled;
      const retryElapsed = performance.now() - tRetry;
      expect(retryOutcome.ok).toBe(false);
      if (!retryOutcome.ok) {
        expect(retryOutcome.error).toMatchObject({ code: "ATTEMPT_DEADLINE", status: 504 });
      }
      expect(retryElapsed).toBeGreaterThanOrEqual(220);
      expect(retryElapsed).toBeLessThan(340);
      expect(host!.getStats().hostSpawnCount).toBe(spawnsBeforeRetry);
      const [stillFailed] = await orm
        .select()
        .from(schema.stateDeltaV2Session)
        .where(eq(schema.stateDeltaV2Session.id, sessionId));
      expect(stillFailed).toMatchObject({ status: "failed", generation: 1, retryable: true });
    } finally {
      await saveLockRetry.release();
    }

    // 3b. 正常进入 generation=2 并写入输出分片与清单进入 staged，再测封存 finalize 与失败清理 markFailed 双锁累计 250 ms
    const ownerFinalize = await 建绑定存档();
    const beforeFinalizeTables = await 采样业务五表(ownerFinalize.saveId);
    await client.unsafe(
      "truncate table state_delta_v2_chunk, state_delta_v2_file, state_delta_v2_session, state_delta_v2_tombstone",
    );
    await client.unsafe("update state_delta_v2_quota set reserved_bytes = 0, row_count = 0 where id = 1");

    let stagedSessionId = "";
    const stageOnlySvc = 建测试服务({
      onPhase: (phase, info) => {
        if (phase === "staged") {
          stagedSessionId = info.sessionId;
          throw Object.assign(new Error("停在 staged 供双锁 finalize 验证"), { simulateProcessLoss: true });
        }
      },
    });
    await expect(
      stageOnlySvc.executeReadOnlyStatus(
        { userId: ownerFinalize.userId },
        { protocol: STATE_DELTA_V2_PROTOCOL, saveId: ownerFinalize.saveId, requestKey: randomUUID() },
      ),
    ).rejects.toThrow("停在 staged");
    expect(stagedSessionId).not.toBe("");

    // 先测失败清理 markStateDeltaV2AttemptFailed 双锁（配额锁 160 ms + 会话锁 380 ms，预算 250 ms）
    const quotaLockFail = await 持独立PG行锁(async (tx) => {
      await tx`select id from state_delta_v2_quota where id = 1 for update`;
    });
    const sessionLockFail = await 持独立PG行锁(async (tx) => {
      await tx`select id from state_delta_v2_session where id = ${stagedSessionId}::uuid for update`;
    });
    try {
      const tFail = performance.now();
      const failSettled = 跟踪结算(
        markStateDeltaV2AttemptFailed(orm, {
          userId: ownerFinalize.userId,
          sessionId: stagedSessionId,
          generation: 1,
          retryable: true,
          monotonicDeadlineMs: performance.now() + 250,
          monotonicNow: () => performance.now(),
        }),
      );
      await 等待PG出现真实锁等待();
      await new Promise((resolve) => setTimeout(resolve, 160));
      await quotaLockFail.release();

      const failOutcome = await failSettled;
      const failElapsed = performance.now() - tFail;
      expect(failOutcome.ok).toBe(false);
      if (!failOutcome.ok) {
        expect(failOutcome.error).toMatchObject({ code: "ATTEMPT_DEADLINE", status: 504 });
      }
      expect(failElapsed).toBeGreaterThanOrEqual(220);
      expect(failElapsed).toBeLessThan(340);
      const [stillStaged] = await orm
        .select()
        .from(schema.stateDeltaV2Session)
        .where(eq(schema.stateDeltaV2Session.id, stagedSessionId));
      expect(stillStaged).toMatchObject({ status: "staged", resultSummary: null });
    } finally {
      await sessionLockFail.release();
    }

    // 再测封存 finalize（completeReadOnlyStateDeltaV2Session）双锁（配额锁 160 ms + 存档锁 380 ms，预算 250 ms）
    const inputPayload = await orm
      .select()
      .from(schema.stateDeltaV2Chunk)
      .where(eq(schema.stateDeltaV2Chunk.sessionId, stagedSessionId));
    const inputRaw = Buffer.concat(
      inputPayload
        .filter((c) => c.direction === "input")
        .sort((a, b) => a.chunkIndex - b.chunkIndex)
        .map((c) => Buffer.from(c.body)),
    );
    const decodedInputFiles = decodeStateDeltaV2SealedPayload(inputRaw);

    const quotaLockFin = await 持独立PG行锁(async (tx) => {
      await tx`select id from state_delta_v2_quota where id = 1 for update`;
    });
    const saveLockFin = await 持独立PG行锁(async (tx) => {
      await tx`select id from public.save where id = ${ownerFinalize.saveId}::uuid for update`;
    });
    try {
      const tFin = performance.now();
      const finSettled = 跟踪结算(
        completeReadOnlyStateDeltaV2Session(orm, {
          userId: ownerFinalize.userId,
          sessionId: stagedSessionId,
          expectedGeneration: 1,
          statusStdout: synthFixture.directStdout,
          actualInputFiles: decodedInputFiles,
          outputFiles: decodedInputFiles,
          monotonicDeadlineMs: performance.now() + 250,
          monotonicNow: () => performance.now(),
        }),
      );
      await 等待PG出现真实锁等待();
      await new Promise((resolve) => setTimeout(resolve, 160));
      await quotaLockFin.release();

      const finOutcome = await finSettled;
      const finElapsed = performance.now() - tFin;
      expect(finOutcome.ok).toBe(false);
      if (!finOutcome.ok) {
        expect(finOutcome.error).toMatchObject({ code: "ATTEMPT_DEADLINE", status: 504 });
      }
      expect(finElapsed).toBeGreaterThanOrEqual(220);
      expect(finElapsed).toBeLessThan(340);
      const [stillStaged2] = await orm
        .select()
        .from(schema.stateDeltaV2Session)
        .where(eq(schema.stateDeltaV2Session.id, stagedSessionId));
      expect(stillStaged2).toMatchObject({ status: "staged", resultSummary: null });
      expect(await 采样业务五表(ownerFinalize.saveId)).toBe(beforeFinalizeTables);
    } finally {
      await saveLockFin.release();
    }
  });

  it("R4c 回归：认领后 readStateDeltaV2InputPayload 与其余同步 PG 预读/取回共用同一单调绝对截止，分片表锁下 SELECT 入等后在原预算处主动取消、零宿主启动、无完成态且无遗留等待", async () => {
    const { orm, sql: client } = 要求PG();
    const owner = await 建绑定存档();
    const other = await 建绑定存档();
    const beforeTables = await 采样业务五表(owner.saveId);
    const beforeSpawns = host!.getStats().hostSpawnCount;

    // 场景 1：完全复现第三轮阻塞情景 —— budget=1000 ms，claimed 后由维护连接持 state_delta_v2_chunk 表锁 1600 ms。
    // 必须观测到 chunk SELECT 进入 PG Lock 等待，验证读期间不持 save 行锁，并在 ~1000 ms 主动取消、零宿主启动、无完成态、PG 无遗留等待。
    const lockConn = postgres(LOOPBACK_DATABASE_URL!, { max: 1, prepare: false });
    let holdLockTask: Promise<void> | undefined;
    let releaseLockEarly: (() => void) | undefined;
    let lockHoldTimer: ReturnType<typeof setTimeout> | undefined;
    let saveLockFreeDuringChunkRead = false;
    let observedChunkSelectWait = false;
    let claimedSessionId = "";

    try {
      const budgetSvc = 建测试服务({
        budgetLimits: { candidateMs: 1_000 },
        onPhase: async (phase, info) => {
          if (phase !== "claimed") return;
          claimedSessionId = info.sessionId;
          let lockAcquired!: () => void;
          const acquiredPromise = new Promise<void>((resolve) => {
            lockAcquired = resolve;
          });
          const releasePromise = new Promise<void>((resolve) => {
            releaseLockEarly = resolve;
            lockHoldTimer = setTimeout(resolve, 1_600);
          });
          holdLockTask = lockConn.begin(async (tx) => {
            await tx.unsafe("lock table state_delta_v2_chunk in access exclusive mode");
            lockAcquired();
            await releasePromise;
          });
          await acquiredPromise;
        },
      });

      const t0 = performance.now();
      const attemptSettled = 跟踪结算(
        budgetSvc.executeReadOnlyStatus(
          { userId: owner.userId },
          { protocol: STATE_DELTA_V2_PROTOCOL, saveId: owner.saveId, requestKey: randomUUID() },
        ),
      );

      // 明确观测分片 SELECT 已在 PG 进入 Lock 等待
      await 等待PG出现真实锁等待(
        2_000,
        (row) =>
          row.wait_event_type === "Lock" &&
          /select/i.test(row.query) &&
          /state_delta_v2_chunk/i.test(row.query),
      );
      observedChunkSelectWait = true;

      // 同时证明 readStateDeltaV2InputPayload 阻塞读分片期间并不持有业务 save 行锁
      const saveProbeConn = postgres(LOOPBACK_DATABASE_URL!, { max: 1, prepare: false });
      try {
        await saveProbeConn.begin(async (tx) => {
          const rows = await tx<{ id: string }[]>`
            select id from public.save where id = ${owner.saveId}::uuid for update nowait
          `;
          saveLockFreeDuringChunkRead = rows.length === 1;
        });
      } finally {
        await saveProbeConn.end({ timeout: 5 });
      }

      const attemptOutcome = await attemptSettled;
      const elapsedMs = performance.now() - t0;

      // 维护表锁尚在持有期（未到 1600 ms）时，核对 PG 已无任何未退场的 state_delta_v2_chunk 读等待会话
      const lingeringRows = await client<{ pid: number; state: string; wait_event_type: string | null; query: string }[]>`
        select pid, state, wait_event_type, query from pg_stat_activity
        where datname = current_database()
          and pid <> pg_backend_pid()
          and state <> 'idle'
          and query ~* 'state_delta_v2_chunk'
          and not (query ~* 'lock table')
      `;
      expect(lingeringRows).toHaveLength(0);

      expect(observedChunkSelectWait).toBe(true);
      expect(saveLockFreeDuringChunkRead).toBe(true);
      expect(attemptOutcome.ok).toBe(false);
      if (!attemptOutcome.ok) {
        expect(attemptOutcome.error).toMatchObject({ code: "ATTEMPT_DEADLINE", status: 504 });
      }
      expect(elapsedMs).toBeGreaterThanOrEqual(850);
      expect(elapsedMs).toBeLessThan(1_300);

      expect(host!.getStats().hostSpawnCount - beforeSpawns).toBe(0);
      expect(claimedSessionId).not.toBe("");
      const [sessionRow] = await orm
        .select()
        .from(schema.stateDeltaV2Session)
        .where(eq(schema.stateDeltaV2Session.id, claimedSessionId));
      expect(sessionRow).toBeDefined();
      expect(sessionRow!.status).not.toBe("completed");
      expect(sessionRow!.resultSummary).toBeNull();
      expect(await 采样业务五表(owner.saveId)).toBe(beforeTables);
    } finally {
      if (lockHoldTimer) clearTimeout(lockHoldTimer);
      releaseLockEarly?.();
      if (holdLockTask) await holdLockTask.catch(() => {});
      await lockConn.end({ timeout: 5 });
    }

    // 场景 2：预算充足时保留 readStateDeltaV2InputPayload 的正常读取、归属与绝对 TTL（[测试时钟] 等锁期跨过 TTL -> 410）
    await client.unsafe(
      "truncate table state_delta_v2_chunk, state_delta_v2_file, state_delta_v2_session, state_delta_v2_tombstone",
    );
    await client.unsafe("update state_delta_v2_quota set reserved_bytes = 0, row_count = 0 where id = 1");

    const baseTime = new Date("2026-11-21T10:00:00.000Z");
    let fakeNow = new Date(baseTime.getTime());
    const preparedOnly = 建测试服务({
      clockNow: () => fakeNow,
      onPhase: (phase) => {
        if (phase === "claimed") {
          throw Object.assign(new Error("停在 claimed 以验证 readStateDeltaV2InputPayload 边界"), {
            simulateProcessLoss: true,
          });
        }
      },
    });
    await expect(
      preparedOnly.executeReadOnlyStatus(
        { userId: owner.userId },
        { protocol: STATE_DELTA_V2_PROTOCOL, saveId: owner.saveId, requestKey: randomUUID() },
      ),
    ).rejects.toThrow("停在 claimed");
    const [runningSession] = await orm
      .select()
      .from(schema.stateDeltaV2Session)
      .where(eq(schema.stateDeltaV2Session.saveId, owner.saveId));
    expect(runningSession).toBeDefined();

    // 2a. 跨用户拒绝（404 FORBIDDEN）
    await expect(
      readStateDeltaV2InputPayload(orm, {
        userId: other.userId,
        sessionId: runningSession!.id,
        clockNow: () => fakeNow,
        monotonicDeadlineMs: performance.now() + 2_000,
        monotonicNow: () => performance.now(),
      }),
    ).rejects.toMatchObject({ code: "FORBIDDEN", status: 404 });

    // 2b. 未过期时正常读出完整输入清单与分片并校验摘要
    const payload = await readStateDeltaV2InputPayload(orm, {
      userId: owner.userId,
      sessionId: runningSession!.id,
      clockNow: () => fakeNow,
      monotonicDeadlineMs: performance.now() + 2_000,
      monotonicNow: () => performance.now(),
    });
    expect(payload.chunks.length).toBeGreaterThanOrEqual(1);
    expect(payload.manifest.length).toBeGreaterThanOrEqual(1);

    // 2c. 等待分片表锁期间跨过绝对 TTL -> 410 SESSION_EXPIRED
    fakeNow = new Date(baseTime.getTime() + STATE_DELTA_V2_LIMITS.absoluteTtlMs - 100);
    const ttlChunkLock = await 持独立PG行锁(async (tx) => {
      await tx.unsafe("lock table state_delta_v2_chunk in access exclusive mode");
    });
    const ttlSettled = 跟踪结算(
      readStateDeltaV2InputPayload(orm, {
        userId: owner.userId,
        sessionId: runningSession!.id,
        clockNow: () => fakeNow,
        monotonicDeadlineMs: performance.now() + 2_000,
        monotonicNow: () => performance.now(),
      }),
    );
    try {
      await 等待PG出现真实锁等待(
        2_000,
        (row) => row.wait_event_type === "Lock" && /state_delta_v2_chunk/i.test(row.query),
      );
      fakeNow = new Date(baseTime.getTime() + STATE_DELTA_V2_LIMITS.absoluteTtlMs + 1);
    } finally {
      await ttlChunkLock.release();
    }
    const ttlOutcome = await ttlSettled;
    expect(ttlOutcome.ok).toBe(false);
    if (!ttlOutcome.ok) {
      expect(ttlOutcome.error).toMatchObject({ code: "SESSION_EXPIRED", status: 410 });
    }

    // 场景 3：其余同步 PG 预读及完成后取回（getStatusSession、markFailed 预读、finalize 预读、retry 预读）
    // 在 state_delta_v2_session 表锁持锁 600 ms 下，250 ms 单调预算均在 ~250 ms 主动取消且 PG 无遗留等待。
    fakeNow = new Date(baseTime.getTime() + 10_000);
    await client.unsafe(
      "truncate table state_delta_v2_chunk, state_delta_v2_file, state_delta_v2_session, state_delta_v2_tombstone",
    );
    await client.unsafe("update state_delta_v2_quota set reserved_bytes = 0, row_count = 0 where id = 1");

    const okSvc = 建测试服务();
    const completed = await okSvc.executeReadOnlyStatus(
      { userId: owner.userId },
      { protocol: STATE_DELTA_V2_PROTOCOL, saveId: owner.saveId, requestKey: randomUUID() },
    );
    expect(completed.status).toBe("completed");

    const boundedChecks: Array<{
      name: string;
      run: () => Promise<unknown>;
    }> = [
      {
        name: "getStatusSession（readStateDeltaV2Session）",
        run: () =>
          createReadOnlyStatusService({
            db: orm,
            budgetLimits: { candidateMs: 250 },
          }).getStatusSession({ userId: owner.userId }, completed.sessionId),
      },
      {
        name: "markStateDeltaV2AttemptFailed 预读",
        run: () =>
          markStateDeltaV2AttemptFailed(orm, {
            userId: owner.userId,
            sessionId: completed.sessionId,
            generation: 1,
            retryable: true,
            monotonicDeadlineMs: performance.now() + 250,
            monotonicNow: () => performance.now(),
          }),
      },
      {
        name: "completeReadOnlyStateDeltaV2Session 预读",
        run: () =>
          completeReadOnlyStateDeltaV2Session(orm, {
            userId: owner.userId,
            sessionId: completed.sessionId,
            expectedGeneration: 1,
            statusStdout: synthFixture.directStdout,
            actualInputFiles: {},
            outputFiles: {},
            monotonicDeadlineMs: performance.now() + 250,
            monotonicNow: () => performance.now(),
          }),
      },
      {
        name: "retryStatusSession 预读",
        run: () =>
          createReadOnlyStatusService({
            db: orm,
            transport: host!.transport,
            artifactCapabilities: ARTIFACT_CAPS,
            provenanceVerifier: 测试可信来源核验,
            budgetLimits: { candidateMs: 250 },
          }).retryStatusSession({ userId: owner.userId }, { sessionId: completed.sessionId, expectedGeneration: 1 }),
      },
    ];

    for (const check of boundedChecks) {
      const sessionLockConn = postgres(LOOPBACK_DATABASE_URL!, { max: 1, prepare: false });
      let releaseSessionLock: (() => void) | undefined;
      let sessionLockTimer: ReturnType<typeof setTimeout> | undefined;
      let sessionLockTask: Promise<void> | undefined;
      try {
        let locked!: () => void;
        const lockedPromise = new Promise<void>((resolve) => {
          locked = resolve;
        });
        const releasePromise = new Promise<void>((resolve) => {
          releaseSessionLock = resolve;
          sessionLockTimer = setTimeout(resolve, 600);
        });
        sessionLockTask = sessionLockConn.begin(async (tx) => {
          await tx.unsafe("lock table state_delta_v2_session in access exclusive mode");
          locked();
          await releasePromise;
        });
        await lockedPromise;

        const startedAt = performance.now();
        const settled = 跟踪结算(check.run());
        await 等待PG出现真实锁等待(
          2_000,
          (row) => row.wait_event_type === "Lock" && /state_delta_v2_session/i.test(row.query),
        );
        const outcome = await settled;
        const elapsed = performance.now() - startedAt;

        const lingeringSessionWaits = await client<{ pid: number; state: string; wait_event_type: string | null; query: string }[]>`
          select pid, state, wait_event_type, query from pg_stat_activity
          where datname = current_database()
            and pid <> pg_backend_pid()
            and state <> 'idle'
            and query ~* 'state_delta_v2_session'
            and not (query ~* 'lock table')
        `;
        expect(lingeringSessionWaits, `${check.name} 不应留有 PG 等锁查询`).toHaveLength(0);
        expect(outcome.ok, `${check.name} 应主动超时中止`).toBe(false);
        if (!outcome.ok) {
          expect(outcome.error, check.name).toMatchObject({ code: "ATTEMPT_DEADLINE", status: 504 });
        }
        expect(elapsed, check.name).toBeGreaterThanOrEqual(210);
        expect(elapsed, check.name).toBeLessThan(380);
      } finally {
        if (sessionLockTimer) clearTimeout(sessionLockTimer);
        releaseSessionLock?.();
        if (sessionLockTask) await sessionLockTask.catch(() => {});
        await sessionLockConn.end({ timeout: 5 });
      }
    }
  });
});
