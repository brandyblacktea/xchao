import { PGlite } from "@electric-sql/pglite";
import { and, eq } from "drizzle-orm";
import { drizzle, type PgliteDatabase } from "drizzle-orm/pglite";
import { drizzle as drizzlePostgres } from "drizzle-orm/postgres-js";
import { migrate } from "drizzle-orm/pglite/migrator";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import postgres from "postgres";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({
  db: null as unknown,
  userId: "",
  userRole: "player" as "admin" | "player",
}));

vi.mock("@/db", () => ({ getDb: () => state.db }));
vi.mock("@/lib/api", async (original) => ({
  ...(await original<typeof import("@/lib/api")>()),
  apiUser: async () => ({ user: { id: state.userId, role: state.userRole } }),
}));

import * as schema from "@/db/schema";
import { appUser, eventLog, governanceWorkflow, save, saveFile } from "@/db/schema";
import { loadDir, loadFiles, writeDir } from "@/engine-client/dir";
import * as engineRun from "@/engine-client/run";
import { createSave } from "@/engine-client/saves";
import { listActions, readAction, recordAction } from "@/lib/org/changes/undo-ledger";
import { resolveUndoSource } from "@/engine-client/run";
import { readVersionBindingFromDir } from "@/lib/versioning/gate";
import { createSystemInitBinding } from "@/lib/versioning/binding";
import { getEngineManifest } from "@/lib/versioning/manifest";
import type { VersionBindingRecord } from "@/lib/versioning/schema";
import { parseZhArgvStrict, ZH_FIXED_BY } from "@/engine-client/argv-whitelist";
import { zonghuiModule, summarizeZonghui } from "@/lib/org-ops/zonghui";
import { buildExecutablePayload, describeOrgArgv } from "@/lib/workflow/payload";
import { GET as getCos, POST as postCos } from "@/app/api/saves/[id]/org/zonghui/cos/route";
import { POST as postUndo } from "@/app/api/saves/[id]/undo/route";
import { POST as postNewSave } from "@/app/api/saves/route";

const clients: PGlite[] = [];
afterEach(async () => {
  for (const client of clients.splice(0)) await client.close();
});

const pgUrl =
  process.env.TEST_DATABASE_URL ??
  process.env.DATABASE_URL ??
  "postgres://antigravity@127.0.0.1:5432/xchao_check";
const isLocalPg = pgUrl.includes("127.0.0.1") || pgUrl.includes("localhost");

async function probePg(): Promise<boolean> {
  if (!isLocalPg) return false;
  let probeSql: postgres.Sql | null = null;
  try {
    probeSql = postgres(pgUrl, { max: 1, connect_timeout: 1 });
    await probeSql`SELECT 1`;
    return true;
  } catch {
    return false;
  } finally {
    if (probeSql) {
      await probeSql.end({ timeout: 1 }).catch(() => {});
    }
  }
}

const pgAvailable = await probePg();

let baseWorldWithZh: Record<string, any>;

beforeAll(async () => {
  const dir = mkdtempSync(path.join(tmpdir(), "xchao-test-cos-"));
  try {
    const file = path.join(dir, "world.json");
    execFileSync("python3", ["sim.py", "--world", file, "init", "--force", "--p4"]);
    execFileSync("python3", ["sim.py", "--world", file, "zh", "on", "--by", "测试初始化开启总会"]);
    baseWorldWithZh = JSON.parse(readFileSync(file, "utf8")) as Record<string, any>;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}, 30_000);

function jsonRequest(url: string, body: unknown, key?: string): Request {
  return new Request(url, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      ...(key ? { "idempotency-key": key } : {}),
    },
    body: JSON.stringify(body),
  });
}

function getRequest(url: string): Request {
  return new Request(url, { method: "GET" });
}

function idParams(saveId: string) {
  return { params: Promise.resolve({ id: saveId }) };
}

describe("总会投资商号 Z6：白名单解析与组织模块契约", () => {
  it("parseZhArgvStrict 严格支持 co invest 与 co divest 封闭白名单", () => {
    // 1. invest
    const inv = parseZhArgvStrict(["zh", "co", "invest", "C01", "10"]);
    expect(inv.canonicalArgv).toEqual(["zh", "co", "invest", "C01", "10", "--by", ZH_FIXED_BY]);
    expect(inv.op).toBe("co_invest");
    expect(inv.coId).toBe("C01");
    expect(inv.pct).toBe(10);

    // 2. divest
    const div = parseZhArgvStrict(["zh", "co", "divest", "C02", "25.5"]);
    expect(div.canonicalArgv).toEqual(["zh", "co", "divest", "C02", "25.5", "--by", ZH_FIXED_BY]);
    expect(div.op).toBe("co_divest");
    expect(div.coId).toBe("C02");
    expect(div.pct).toBe(25.5);

    // 3. 带服务端固定出处允许重验
    const reInv = parseZhArgvStrict(["zh", "co", "invest", "C01", "10", "--by", ZH_FIXED_BY]);
    expect(reInv.canonicalArgv).toEqual(["zh", "co", "invest", "C01", "10", "--by", ZH_FIXED_BY]);
  });

  it("parseZhArgvStrict 严格拒绝 co on 与 co show 及非法子命令", () => {
    // co on 只能走专用路由，不进口谕白名单
    expect(() => parseZhArgvStrict(["zh", "co", "on"])).toThrow(
      "zh co on 只能通过商号开启接口执行，不进口谕白名单",
    );
    // co show 未开放
    expect(() => parseZhArgvStrict(["zh", "co", "show"])).toThrow("zh co show 命令未开放");
    // 未知操作
    expect(() => parseZhArgvStrict(["zh", "co", "add"])).toThrow(
      '不允许的 zh co 操作 "add"（仅允许 invest, divest）',
    );
    // 缺操作
    expect(() => parseZhArgvStrict(["zh", "co"])).toThrow("缺少 zh co 操作");
  });

  it("parseZhArgvStrict 严格校验商号编号格式与股数范围", () => {
    // 商号 ID 必须符合 C\d{2}
    expect(() => parseZhArgvStrict(["zh", "co", "invest", "101", "10"])).toThrow(
      "商号编号格式必须为 C 加两位数字",
    );
    expect(() => parseZhArgvStrict(["zh", "co", "invest", "C1", "10"])).toThrow(
      "商号编号格式必须为 C 加两位数字",
    );
    expect(() => parseZhArgvStrict(["zh", "co", "invest", "C001", "10"])).toThrow(
      "商号编号格式必须为 C 加两位数字",
    );

    // invest 股数范围 1–49
    expect(() => parseZhArgvStrict(["zh", "co", "invest", "C01", "0"])).toThrow(
      "股数（%）须在 1–49 之间",
    );
    expect(() => parseZhArgvStrict(["zh", "co", "invest", "C01", "50"])).toThrow(
      "股数（%）须在 1–49 之间",
    );

    // divest 股数范围 0.1–100
    expect(() => parseZhArgvStrict(["zh", "co", "divest", "C01", "0"])).toThrow(
      "股数（%）须在 0.1–100 之间",
    );
    expect(() => parseZhArgvStrict(["zh", "co", "divest", "C01", "101"])).toThrow(
      "股数（%）须在 0.1–100 之间",
    );

    // 拒绝客户端自传 --by
    expect(() => parseZhArgvStrict(["zh", "co", "invest", "C01", "10", "--by", "自定义"])).toThrow(
      "--by 由服务端指定，不接受客户端传入",
    );

    // 拒绝多余或未知旗标
    expect(() =>
      parseZhArgvStrict(["zh", "co", "invest", "C01", "10", "--extra", "bad"]),
    ).toThrow('zh co 不支持旗标 "--extra"');
  });

  it("zonghuiModule 登记项 co_invest 与 co_divest 静态元数据与 isEnabled 校验", () => {
    const invOp = zonghuiModule.ops.find((o) => o.key === "co_invest");
    const divOp = zonghuiModule.ops.find((o) => o.key === "co_divest");
    expect(invOp).toBeDefined();
    expect(divOp).toBeDefined();

    // 元数据检查
    expect(invOp!.label).toBe("投资商号");
    expect(invOp!.requiredPosts).toEqual(["CIO"]);
    expect(invOp!.cosign).toBe(true);
    expect(invOp!.buildArgv({ coId: "C01", pct: 15 })).toEqual(["zh", "co", "invest", "C01", "15"]);

    expect(divOp!.label).toBe("撤资");
    expect(divOp!.requiredPosts).toEqual(["CIO"]);
    expect(divOp!.cosign).toBe(false);
    expect(divOp!.buildArgv({ coId: "C02", pct: 10 })).toEqual(["zh", "co", "divest", "C02", "10"]);

    // resolveHost
    const mockWorld = {
      zh: {},
      roster: [
        { name: "林知夏", fen: "CIO" },
        { name: "苏婉诗", fen: "总裁" },
      ],
    };
    expect(invOp!.resolveHost(mockWorld)).toBe("林知夏");
    expect(divOp!.resolveHost(mockWorld)).toBe("林知夏");

    // isEnabled 在无 cos 时返回 readable reason
    expect(invOp!.isEnabled!({})).toEqual({ enabled: false, reason: "请先开启商号名册" });
    expect(invOp!.isEnabled!({ zh: {} })).toEqual({ enabled: false, reason: "请先开启商号名册" });
    expect(invOp!.isEnabled!({ zh: {}, cos: { list: [] } })).toBe(true);

    expect(divOp!.isEnabled!({})).toEqual({ enabled: false, reason: "请先开启商号名册" });
    expect(divOp!.isEnabled!({ zh: {}, cos: { list: [] } })).toBe(true);
  });

  it("buildExecutablePayload 遵循世界服务端显式传入契约：载荷夹带 world/_world 字段不得影响结果，服务端无 cos 世界时 co_invest/co_divest 不可构建", () => {
    const worldWithoutCos = { zh: { cash: 100 } };
    const worldWithCos = { zh: { cash: 100 }, cos: { v: 1, list: [] } };

    // 1. 服务端显式传入无 cos 世界时，co_invest 与 co_divest 均不可构建
    const builtNoCosInvest = buildExecutablePayload(
      {},
      {
        kind: "edict_org",
        org: "zonghui",
        op: "co_invest",
        params: { coId: "C01", pct: 10 },
      },
      { world: worldWithoutCos },
    );
    expect(builtNoCosInvest.ok).toBe(false);
    if (!builtNoCosInvest.ok) {
      expect(builtNoCosInvest.message).toContain("请先开启商号名册");
    }

    const builtNoCosDivest = buildExecutablePayload(
      {},
      {
        kind: "edict_org",
        org: "zonghui",
        op: "co_divest",
        params: { coId: "C01", pct: 10 },
      },
      { world: worldWithoutCos },
    );
    expect(builtNoCosDivest.ok).toBe(false);
    if (!builtNoCosDivest.ok) {
      expect(builtNoCosDivest.message).toContain("请先开启商号名册");
    }

    // 2. 客户端载荷夹带伪造 world / _world 字段，不得影响服务端校验结果
    // 即使客户端在 params/proposal/actionPayload 中伪造了已开启 cos 的世界，只要服务端传入 worldWithoutCos，绝不放行
    const fakeClientPayloadWithCos = {
      world: worldWithCos,
      _world: { cos: {} },
      proposal: {
        world: worldWithCos,
        _world: { cos: {} },
      },
    };
    const builtAttackerBypass = buildExecutablePayload(
      fakeClientPayloadWithCos,
      {
        kind: "edict_org",
        org: "zonghui",
        op: "co_invest",
        params: {
          coId: "C01",
          pct: 10,
          world: worldWithCos,
          _world: { cos: {} },
        },
        _world: { cos: {} },
      },
      { world: worldWithoutCos },
    );
    expect(builtAttackerBypass.ok).toBe(false);
    if (!builtAttackerBypass.ok) {
      expect(builtAttackerBypass.message).toContain("请先开启商号名册");
    }

    // 3. 客户端载荷夹带无 cos 的 world / _world，但服务端传入合法开启 cos 的世界，构建成功（不受客户端污染）
    const fakeClientPayloadNoCos = {
      world: worldWithoutCos,
      _world: worldWithoutCos,
    };
    const builtClientPollution = buildExecutablePayload(
      fakeClientPayloadNoCos,
      {
        kind: "edict_org",
        org: "zonghui",
        op: "co_invest",
        params: {
          coId: "C01",
          pct: 10,
          world: worldWithoutCos,
          _world: worldWithoutCos,
        },
      },
      { world: worldWithCos },
    );
    expect(builtClientPollution.ok).toBe(true);
    if (builtClientPollution.ok) {
      expect(builtClientPollution.preview.text).toContain("总会投资商号：商号 C01，股数 10%");
      expect(builtClientPollution.preview.text).toContain("预计价银由引擎试跑给出");
    }

    // 4. 服务端未传入世界（undefined），找不到世界时不在此拦截，交由后续引擎试跑与执行时校验
    // 即使载荷里夹带无 cos 的世界，也不被静态构建拦截
    const builtNoServerWorld = buildExecutablePayload(
      fakeClientPayloadNoCos,
      {
        kind: "edict_org",
        org: "zonghui",
        op: "co_invest",
        params: {
          coId: "C01",
          pct: 10,
          world: worldWithoutCos,
          _world: worldWithoutCos,
        },
      },
      undefined,
    );
    expect(builtNoServerWorld.ok).toBe(true);
  });

  it("describeOrgArgv 正确格式化投资与撤资人话描述", () => {
    const textInv = describeOrgArgv(zonghuiModule, ["zh", "co", "invest", "C01", "20"]);
    expect(textInv).toBe("总会投资商号：商号 C01，股数 20%（预计价银由引擎试跑给出）");

    const textDiv = describeOrgArgv(zonghuiModule, ["zh", "co", "divest", "C02", "15.5"]);
    expect(textDiv).toBe("总会撤资：商号 C02，股数 15.5%（预计得银由引擎试跑给出）");
  });

  it("summarizeZonghui 仅引用已发生事实且追加商号与持股统计", () => {
    const w = {
      zh: {
        cash: 50.0,
        reserve: 20.0,
        assets: [{ id: "Z01" }],
        pipe: [],
        leases: [],
        stakes: [{ co: "C01", pct: 10 }],
      },
      cos: {
        list: [
          { id: "C01", status: "在营" },
          { id: "C02", status: "在营" },
          { id: "C03", status: "倒闭" },
        ],
      },
    };
    const summary = summarizeZonghui(w);
    expect(summary).toContain("银库 50.0 万两");
    expect(summary).toContain("商号：在营 2 家、倒闭 1 家，总会参股 1 家。");
  });
});

describe("总会开启商号路由 POST 与 GET 契约测试", () => {
  let db: PgliteDatabase<typeof schema>;
  let userId: string;
  let saveId: string;

  beforeEach(async () => {
    const client = new PGlite();
    clients.push(client);
    db = drizzle(client, { schema });
    await migrate(db, { migrationsFolder: "./drizzle" });

    state.db = db;
    const [u] = await db
      .insert(appUser)
      .values({ email: "tester@xchao.test", role: "player" })
      .returning();
    userId = u!.id;
    state.userId = userId;

    const [s] = await db
      .insert(save)
      .values({
        userId,
        name: "商号测试存档",
        rulesVersion: "v1.2-s0-test",
        version: 1,
      })
      .returning();
    saveId = s!.id;
  });

  it("网页新局由服务端选择并事务绑定v1.5.1，客户端不能指定其他制品", async () => {
    const result = await postNewSave(
      jsonRequest("http://local/api/saves", { name: "新制品测试", artifactId: "v1.5-j1-aa0f6fa" }, "new-save-v151"),
    );
    expect(result.status).toBe(200);
    const body = (await result.json()) as any;
    expect(body.ok).toBe(true);
    const createdId = body.data.id as string;
    const files = await loadFiles(db, createdId, ["world.json", "abm_state.npz", "system/version_binding.json"]);
    const binding = readVersionBindingFromDir(files);
    expect(binding?.originKind).toBe("system_init");
    expect(binding?.artifactId).toBe("v1.5.1-evlog-9b72bec");
    expect(binding?.boundAtSaveVersion).toBe(body.data.version);
    expect(binding?.boundStateDigest).toBe(
      createSystemInitBinding({
        saveId: createdId,
        userId,
        saveVersion: body.data.version,
        worldBytes: files["world.json"]!,
        npzBytes: files["abm_state.npz"],
        artifact: getEngineManifest().artifacts["v1.5.1-evlog-9b72bec"]!,
      }).boundStateDigest,
    );
    expect(binding?.signature).toMatch(/^sha256:[0-9a-f]{64}$/);

    const replay = await postNewSave(
      jsonRequest("http://local/api/saves", { name: "新制品测试", artifactId: "v1.5-j1-aa0f6fa" }, "new-save-v151"),
    );
    expect(replay.status).toBe(200);
    const replayBody = (await replay.json()) as any;
    expect(replayBody.data.replayed).toBe(true);
    expect(replayBody.data.id).toBe(createdId);
  });

  it("无外部事务的新局在init结果缺失world时整体回滚", async () => {
    const run = vi.spyOn(engineRun, "runInSave").mockResolvedValue({
      code: 0,
      stdout: "{}",
      stderr: "",
      version: 2,
      persisted: true,
      ms: 1,
      artifactId: "v1.5.1-evlog-9b72bec",
      logLine: undefined,
      dirtyOnError: false,
    });
    try {
      await expect(createSave(userId, { name: "应回滚的隔离建档" })).rejects.toThrow("初始化结果缺少 world.json");
      const rows = await db.select().from(save).where(eq(save.userId, userId));
      expect(rows.map((row) => row.name)).toEqual(["商号测试存档"]);
    } finally {
      run.mockRestore();
    }
  });

  it("绑定v1.5.1的存档由自身制品显示并开启商号，不改写绑定", async () => {
    const artifact = getEngineManifest().artifacts["v1.5.1-evlog-9b72bec"]!;
    const worldBytes = Buffer.from(JSON.stringify(baseWorldWithZh, null, 2), "utf8");
    const binding = createSystemInitBinding({
      saveId,
      userId,
      saveVersion: 1,
      worldBytes,
      artifact,
    });
    const bindingBytes = Buffer.from(JSON.stringify(binding, null, 2), "utf8");
    await db.transaction((tx) => writeDir(tx, saveId, {
      "world.json": worldBytes,
      "log.md": Buffer.from("# 嘉靖三十五年\n- 登极\n", "utf8"),
      "system/version_binding.json": bindingBytes,
    }));

    const getRes = await getCos(getRequest(`http://local/api/saves/${saveId}/org/zonghui/cos`), idParams(saveId));
    expect(getRes.status).toBe(200);
    const getBody = (await getRes.json()) as any;
    expect(getBody.data.upgradeRequired).toBe(false);
    expect(getBody.data.boundArtifactId).toBe(artifact.artifactId);
    expect(getBody.data.enabled).toBe(false);

    const postRes = await postCos(
      jsonRequest(`http://local/api/saves/${saveId}/org/zonghui/cos`, {}, "k-v151-open"),
      idParams(saveId),
    );
    expect(postRes.status).toBe(200);
    const after = await loadFiles(db, saveId, ["system/version_binding.json", "world.json"]);
    expect(after["system/version_binding.json"]!.equals(bindingBytes)).toBe(true);
    const action = await readAction(db, saveId, 2);
    expect(action?.artifactId).toBe(artifact.artifactId);
    expect(JSON.parse(after["world.json"]!.toString("utf8")).cos.list).toHaveLength(10);

    const undoRes = await postUndo(
      jsonRequest(`http://local/api/saves/${saveId}/undo`, {}, "k-v151-undo"),
      idParams(saveId),
    );
    expect(undoRes.status).toBe(200);
    const afterUndo = await loadFiles(db, saveId, ["system/version_binding.json", "world.json"]);
    expect(afterUndo["system/version_binding.json"]!.equals(bindingBytes)).toBe(true);
    expect(JSON.parse(afterUndo["world.json"]!.toString("utf8")).cos).toBeUndefined();
    expect((await readAction(db, saveId, 3))?.artifactId).toBe(artifact.artifactId);

    const getAfterUndoRes = await getCos(getRequest(`http://local/api/saves/${saveId}/org/zonghui/cos`), idParams(saveId));
    const getAfterUndoBody = (await getAfterUndoRes.json()) as any;
    expect(getAfterUndoBody.data.enabled).toBe(false);
    const reOpenRes = await postCos(
      jsonRequest(`http://local/api/saves/${saveId}/org/zonghui/cos`, {}, "k-v151-reopen"),
      idParams(saveId),
    );
    expect(reOpenRes.status).toBe(200);
    const getReopened = await getCos(getRequest(`http://local/api/saves/${saveId}/org/zonghui/cos`), idParams(saveId));
    const getReopenedBody = (await getReopened.json()) as any;
    expect(getReopenedBody.data.enabled).toBe(true);
    expect(getReopenedBody.data.upgradeRequired).toBe(false);
    expect(getReopenedBody.data.boundArtifactId).toBe(artifact.artifactId);
  });

  it("绑定现行v1.5的存档继续原地使用v1.5开启商号", async () => {
    const artifact = getEngineManifest().artifacts["v1.5-j1-aa0f6fa"]!;
    const worldBytes = Buffer.from(JSON.stringify(baseWorldWithZh, null, 2), "utf8");
    const binding = createSystemInitBinding({ saveId, userId, saveVersion: 1, worldBytes, artifact });
    const bindingBytes = Buffer.from(JSON.stringify(binding, null, 2), "utf8");
    await db.transaction((tx) => writeDir(tx, saveId, {
      "world.json": worldBytes,
      "log.md": Buffer.from("# 嘉靖三十五年\n- 登极\n", "utf8"),
      "system/version_binding.json": bindingBytes,
    }));

    const getRes = await getCos(getRequest(`http://local/api/saves/${saveId}/org/zonghui/cos`), idParams(saveId));
    const getBody = (await getRes.json()) as any;
    expect(getBody.data.upgradeRequired).toBe(false);
    const postRes = await postCos(
      jsonRequest(`http://local/api/saves/${saveId}/org/zonghui/cos`, {}, "k-v15-open"),
      idParams(saveId),
    );
    expect(postRes.status).toBe(200);
    const files = await loadFiles(db, saveId, ["system/version_binding.json"]);
    expect(files["system/version_binding.json"]!.equals(bindingBytes)).toBe(true);
    expect((await readAction(db, saveId, 2))?.artifactId).toBe(artifact.artifactId);
  });

  it("场景一：绑定旧制品 v1.2-s0-a2f4c0c 升级为当前制品并成功开启商号", async () => {
    const targetArtifactId = getEngineManifest().currentArtifactId;
    const oldBinding: VersionBindingRecord = {
      schemaVersion: "v1",
      saveId,
      userId,
      originKind: "system_init",
      boundAtSaveVersion: 1,
      boundAtTurn: 0,
      priorDeclaredRef: null,
      artifactId: "v1.2-s0-a2f4c0c",
      commitSha: "a2f4c0cf1b223963402e66ad599b7730202d6387",
      pythonTreeDigest: "sha256:ed0490091e9639012deff8775a18e2ad4a0056f34aee8447d8e5b01de7a71d42",
      tsAdapterId: "ts-org-v1b2-s0",
      tsAdapterDigest: "sha256:bf134458cfb6e2b27e0fe8630df234e1db5898ac7d3ffa59f4414f46d6cdd033",
      configDigest: "sha256:2c8ac66cc0117c105f6f32edf9dce3e571669bb3f29b37d019f263a18a9a5c02",
      boundStateDigest: "sha256:oldstate",
      signature: "sha256:oldsig",
    };

    await db.transaction((tx) =>
      writeDir(tx, saveId, {
        "world.json": Buffer.from(JSON.stringify(baseWorldWithZh, null, 2), "utf8"),
        "log.md": Buffer.from("# 嘉靖三十五年\n- 登极\n", "utf8"),
        "system/version_binding.json": Buffer.from(JSON.stringify(oldBinding, null, 2), "utf8"),
      }),
    );

    // 1. 先用 GET 查询，商号未开，upgradeRequired 为 false（因为在 compatibleFrom 内）
    const getRes1 = await getCos(getRequest(`http://local/api/saves/${saveId}/org/zonghui/cos`), idParams(saveId));
    expect(getRes1.status).toBe(200);
    const getBody1 = (await getRes1.json()) as any;
    expect(getBody1.ok).toBe(true);
    expect(getBody1.data.enabled).toBe(false);
    expect(getBody1.data.upgradeRequired).toBe(false);
    expect(getBody1.data.boundArtifactId).toBe("v1.2-s0-a2f4c0c");
    expect(getBody1.data.list).toEqual([]);
    expect(getBody1.data.stakes).toEqual([]);

    // 2. 调用 POST 开启商号并触发兼容升级
    const postRes = await postCos(
      jsonRequest(`http://local/api/saves/${saveId}/org/zonghui/cos`, {}, "k-open-cos-1"),
      idParams(saveId),
    );
    expect(postRes.status).toBe(200);
    const postBody = (await postRes.json()) as any;
    expect(postBody.ok).toBe(true);
    expect(postBody.data.enabled).toBe(true);
    expect(postBody.data.version).toBe(2);
    expect(Array.isArray(postBody.data.cos?.list)).toBe(true);
    expect(postBody.data.cos.list.length).toBe(10); // 10 家预设种子

    // 3. 验证数据库中版本绑定已改写为新制品
    const files = await loadFiles(db, saveId, [
      "system/version_binding.json",
      "world.json",
      "log.md",
    ]);
    const upgradedBinding = readVersionBindingFromDir(files);
    expect(upgradedBinding).not.toBeNull();
    expect(upgradedBinding!.artifactId).toBe(targetArtifactId);
    expect(upgradedBinding!.originKind).toBe("explicit_upgrade");
    expect(upgradedBinding!.priorDeclaredRef).toBe("v1.2-s0-a2f4c0c");
    expect(upgradedBinding!.boundAtSaveVersion).toBe(1);
    expect(upgradedBinding!.signature).toMatch(/^sha256:[0-9a-f]{64}$/);
    expect(upgradedBinding!.boundStateDigest).toMatch(/^sha256:[0-9a-f]{64}$/);

    // 4. 验证世界与台账及起居注
    const updatedWorld = JSON.parse(files["world.json"]!.toString("utf8"));
    expect(updatedWorld.cos).toBeDefined();
    expect(updatedWorld.zh.stakes).toEqual([]);

    const [savedSave] = await db.select().from(save).where(eq(save.id, saveId));
    expect(savedSave?.version).toBe(2);

    const action = await readAction(db, saveId, 2);
    expect(action).not.toBeNull();
    expect(action?.actionKind).toBe("admin");

    const logRows = await db.select().from(eventLog).where(eq(eventLog.saveId, saveId));
    expect(logRows.length).toBe(1);
    expect(logRows[0]?.line).toContain("商号名册入档");
    expect(logRows[0]?.kind).toBe("行政");

    // 5. 再次 GET 查询：返回已开启数据，且剔除 hist
    const getRes2 = await getCos(getRequest(`http://local/api/saves/${saveId}/org/zonghui/cos`), idParams(saveId));
    const getBody2 = (await getRes2.json()) as any;
    expect(getBody2.data.enabled).toBe(true);
    expect(getBody2.data.boundArtifactId).toBe(targetArtifactId);
    expect(getBody2.data.list.length).toBe(10);
    // 剔除 hist 内部历史字段
    expect(getBody2.data.list[0].hist).toBeUndefined();
    expect(getBody2.data.list[0].id).toBe("C01");
    expect(getBody2.data.list[0].name).toBeDefined();
    expect(getBody2.data.list[0].sector).toBeDefined();
  });

  it("场景一点五：旧绑定已带有 priorDeclaredRef（如经过一次升级），开启商号后新绑定的 priorDeclaredRef 等于旧绑定的 artifactId 而非沿用旧 priorDeclaredRef", async () => {
    const targetArtifactId = getEngineManifest().currentArtifactId;
    const oldBindingWithPriorRef: VersionBindingRecord = {
      schemaVersion: "v1",
      saveId,
      userId,
      originKind: "explicit_upgrade",
      boundAtSaveVersion: 1,
      boundAtTurn: 0,
      priorDeclaredRef: "v1.0-legacy-origin",
      artifactId: "v1.2-s0-a2f4c0c",
      commitSha: "a2f4c0cf1b223963402e66ad599b7730202d6387",
      pythonTreeDigest: "sha256:ed0490091e9639012deff8775a18e2ad4a0056f34aee8447d8e5b01de7a71d42",
      tsAdapterId: "ts-org-v1b2-s0",
      tsAdapterDigest: "sha256:bf134458cfb6e2b27e0fe8630df234e1db5898ac7d3ffa59f4414f46d6cdd033",
      configDigest: "sha256:2c8ac66cc0117c105f6f32edf9dce3e571669bb3f29b37d019f263a18a9a5c02",
      boundStateDigest: "sha256:oldstate",
      signature: "sha256:oldsig",
    };

    await db.transaction((tx) =>
      writeDir(tx, saveId, {
        "world.json": Buffer.from(JSON.stringify(baseWorldWithZh, null, 2), "utf8"),
        "log.md": Buffer.from("# 嘉靖三十五年\n- 登极\n", "utf8"),
        "system/version_binding.json": Buffer.from(
          JSON.stringify(oldBindingWithPriorRef, null, 2),
          "utf8",
        ),
      }),
    );

    const postRes = await postCos(
      jsonRequest(`http://local/api/saves/${saveId}/org/zonghui/cos`, {}, "k-open-cos-prior-ref"),
      idParams(saveId),
    );
    expect(postRes.status).toBe(200);

    const files = await loadFiles(db, saveId, ["system/version_binding.json"]);
    const upgradedBinding = readVersionBindingFromDir(files);
    expect(upgradedBinding).not.toBeNull();
    expect(upgradedBinding!.artifactId).toBe(targetArtifactId);
    expect(upgradedBinding!.originKind).toBe("explicit_upgrade");
    expect(upgradedBinding!.priorDeclaredRef).toBe("v1.2-s0-a2f4c0c");
    expect(upgradedBinding!.priorDeclaredRef).not.toBe("v1.0-legacy-origin");

    const action = await readAction(db, saveId, 2);
    expect(action?.bindingUpgrade).toEqual({
      fromArtifactId: "v1.2-s0-a2f4c0c",
      toArtifactId: targetArtifactId,
      priorDeclaredRef: "v1.2-s0-a2f4c0c",
    });
  });

  it("场景一点六：绑定上一代制品 v1.3-z6-210cda4 兼容升级为当前 v1.4 制品并成功开启商号", async () => {
    const manifest = getEngineManifest();
    const targetArtifactId = manifest.currentArtifactId;
    const v13Art = manifest.artifacts["v1.3-z6-210cda4"]!;
    const v13Binding: VersionBindingRecord = {
      schemaVersion: "v1",
      saveId,
      userId,
      originKind: "system_init",
      boundAtSaveVersion: 1,
      boundAtTurn: 0,
      priorDeclaredRef: null,
      artifactId: "v1.3-z6-210cda4",
      commitSha: v13Art.commitSha,
      pythonTreeDigest: v13Art.pythonTreeDigest,
      tsAdapterId: v13Art.tsAdapter.id,
      tsAdapterDigest: v13Art.tsAdapter.digest,
      configDigest: v13Art.configDigest,
      boundStateDigest: "sha256:oldstate",
      signature: "sha256:oldsig",
    };

    await db.transaction((tx) =>
      writeDir(tx, saveId, {
        "world.json": Buffer.from(JSON.stringify(baseWorldWithZh, null, 2), "utf8"),
        "log.md": Buffer.from("# 嘉靖三十五年\n- 登极\n", "utf8"),
        "system/version_binding.json": Buffer.from(JSON.stringify(v13Binding, null, 2), "utf8"),
      }),
    );

    const postRes = await postCos(
      jsonRequest(`http://local/api/saves/${saveId}/org/zonghui/cos`, {}, "k-open-cos-v13-upgrade"),
      idParams(saveId),
    );
    expect(postRes.status).toBe(200);
    const postBody = (await postRes.json()) as any;
    expect(postBody.ok).toBe(true);
    expect(postBody.data.enabled).toBe(true);

    const files = await loadFiles(db, saveId, ["system/version_binding.json"]);
    const upgradedBinding = readVersionBindingFromDir(files);
    expect(upgradedBinding).not.toBeNull();
    expect(upgradedBinding!.artifactId).toBe(targetArtifactId);
    expect(upgradedBinding!.originKind).toBe("explicit_upgrade");
    expect(upgradedBinding!.priorDeclaredRef).toBe("v1.3-z6-210cda4");

    const action = await readAction(db, saveId, 2);
    expect(action?.bindingUpgrade).toEqual({
      fromArtifactId: "v1.3-z6-210cda4",
      toArtifactId: targetArtifactId,
      priorDeclaredRef: "v1.3-z6-210cda4",
    });
  });

  it("场景一点七：绑定上一代制品 v1.4-j2-4f3cf19 兼容升级为当前 v1.5 制品并成功开启商号", async () => {
    const manifest = getEngineManifest();
    const targetArtifactId = manifest.currentArtifactId;
    const v14Art = manifest.artifacts["v1.4-j2-4f3cf19"]!;
    const v14Binding: VersionBindingRecord = {
      schemaVersion: "v1",
      saveId,
      userId,
      originKind: "system_init",
      boundAtSaveVersion: 1,
      boundAtTurn: 0,
      priorDeclaredRef: null,
      artifactId: "v1.4-j2-4f3cf19",
      commitSha: v14Art.commitSha,
      pythonTreeDigest: v14Art.pythonTreeDigest,
      tsAdapterId: v14Art.tsAdapter.id,
      tsAdapterDigest: v14Art.tsAdapter.digest,
      configDigest: v14Art.configDigest,
      boundStateDigest: "sha256:oldstate",
      signature: "sha256:oldsig",
    };

    await db.transaction((tx) =>
      writeDir(tx, saveId, {
        "world.json": Buffer.from(JSON.stringify(baseWorldWithZh, null, 2), "utf8"),
        "log.md": Buffer.from("# 嘉靖三十五年\n- 登极\n", "utf8"),
        "system/version_binding.json": Buffer.from(JSON.stringify(v14Binding, null, 2), "utf8"),
      }),
    );

    const postRes = await postCos(
      jsonRequest(`http://local/api/saves/${saveId}/org/zonghui/cos`, {}, "k-open-cos-v14-upgrade"),
      idParams(saveId),
    );
    expect(postRes.status).toBe(200);
    const postBody = (await postRes.json()) as any;
    expect(postBody.ok).toBe(true);
    expect(postBody.data.enabled).toBe(true);

    const files = await loadFiles(db, saveId, ["system/version_binding.json"]);
    const upgradedBinding = readVersionBindingFromDir(files);
    expect(upgradedBinding).not.toBeNull();
    expect(upgradedBinding!.artifactId).toBe(targetArtifactId);
    expect(upgradedBinding!.originKind).toBe("explicit_upgrade");
    expect(upgradedBinding!.priorDeclaredRef).toBe("v1.4-j2-4f3cf19");

    const action = await readAction(db, saveId, 2);
    expect(action?.bindingUpgrade).toEqual({
      fromArtifactId: "v1.4-j2-4f3cf19",
      toArtifactId: targetArtifactId,
      priorDeclaredRef: "v1.4-j2-4f3cf19",
    });
  });

  it("场景一点八：绑定上一代制品 v1.4.1-j9-f1bfc0f 兼容升级为当前 v1.5 制品并成功开启商号", async () => {
    const manifest = getEngineManifest();
    const targetArtifactId = manifest.currentArtifactId;
    expect(Object.keys(manifest.artifacts)).toContain("v1.4.1-j9-f1bfc0f");
    expect(targetArtifactId).toMatch(/^v1\.5-j1-[0-9a-f]{7}$/);
    const v141Art = manifest.artifacts["v1.4.1-j9-f1bfc0f"]!;
    const v141Binding: VersionBindingRecord = {
      schemaVersion: "v1",
      saveId,
      userId,
      originKind: "system_init",
      boundAtSaveVersion: 1,
      boundAtTurn: 0,
      priorDeclaredRef: null,
      artifactId: "v1.4.1-j9-f1bfc0f",
      commitSha: v141Art.commitSha,
      pythonTreeDigest: v141Art.pythonTreeDigest,
      tsAdapterId: v141Art.tsAdapter.id,
      tsAdapterDigest: v141Art.tsAdapter.digest,
      configDigest: v141Art.configDigest,
      boundStateDigest: "sha256:oldstate",
      signature: "sha256:oldsig",
    };

    await db.transaction((tx) =>
      writeDir(tx, saveId, {
        "world.json": Buffer.from(JSON.stringify(baseWorldWithZh, null, 2), "utf8"),
        "log.md": Buffer.from("# 嘉靖三十五年\n- 登极\n", "utf8"),
        "system/version_binding.json": Buffer.from(JSON.stringify(v141Binding, null, 2), "utf8"),
      }),
    );

    const postRes = await postCos(
      jsonRequest(`http://local/api/saves/${saveId}/org/zonghui/cos`, {}, "k-open-cos-v141-upgrade"),
      idParams(saveId),
    );
    expect(postRes.status).toBe(200);
    const postBody = (await postRes.json()) as any;
    expect(postBody.ok).toBe(true);
    expect(postBody.data.enabled).toBe(true);

    const files = await loadFiles(db, saveId, ["system/version_binding.json"]);
    const upgradedBinding = readVersionBindingFromDir(files);
    expect(upgradedBinding).not.toBeNull();
    expect(upgradedBinding!.artifactId).toBe(targetArtifactId);
    expect(upgradedBinding!.originKind).toBe("explicit_upgrade");
    expect(upgradedBinding!.priorDeclaredRef).toBe("v1.4.1-j9-f1bfc0f");

    const action = await readAction(db, saveId, 2);
    expect(action?.bindingUpgrade).toEqual({
      fromArtifactId: "v1.4.1-j9-f1bfc0f",
      toArtifactId: targetArtifactId,
      priorDeclaredRef: "v1.4.1-j9-f1bfc0f",
    });
  });

  it("场景二：无绑定老存档开启商号，成功开启且保持 unbound", async () => {
    // 存档无 system/version_binding.json
    await db.transaction((tx) =>
      writeDir(tx, saveId, {
        "world.json": Buffer.from(JSON.stringify(baseWorldWithZh, null, 2), "utf8"),
        "log.md": Buffer.from("# 嘉靖三十五年\n- 登极\n", "utf8"),
      }),
    );

    const postRes = await postCos(
      jsonRequest(`http://local/api/saves/${saveId}/org/zonghui/cos`, {}, "k-open-cos-unbound"),
      idParams(saveId),
    );
    expect(postRes.status).toBe(200);
    const postBody = (await postRes.json()) as any;
    expect(postBody.ok).toBe(true);
    expect(postBody.data.enabled).toBe(true);
    expect(postBody.data.version).toBe(2);

    // 验证数据库中依然无 binding
    const files = await loadFiles(db, saveId, [
      "system/version_binding.json",
      "world.json",
    ]);
    const binding = readVersionBindingFromDir(files);
    expect(binding).toBeNull();

    const world = JSON.parse(files["world.json"]!.toString("utf8"));
    expect(world.cos).toBeDefined();
  });

  it("场景三：绑定不在 compatibleFrom 的制品，拒绝开启并提示 需要规则版本升级，零写库", async () => {
    const incompatibleBinding: VersionBindingRecord = {
      schemaVersion: "v1",
      saveId,
      userId,
      originKind: "system_init",
      boundAtSaveVersion: 1,
      boundAtTurn: 0,
      priorDeclaredRef: null,
      artifactId: "v1.0-unsupported-old",
      commitSha: "deadbeef",
      pythonTreeDigest: "sha256:dummy",
      tsAdapterId: "ts-v1",
      tsAdapterDigest: "sha256:dummy",
      configDigest: "sha256:dummy",
      boundStateDigest: "sha256:dummy",
      signature: "sha256:dummy",
    };

    await db.transaction((tx) =>
      writeDir(tx, saveId, {
        "world.json": Buffer.from(JSON.stringify(baseWorldWithZh, null, 2), "utf8"),
        "log.md": Buffer.from("# 嘉靖三十五年\n- 登极\n", "utf8"),
        "system/version_binding.json": Buffer.from(JSON.stringify(incompatibleBinding, null, 2), "utf8"),
      }),
    );

    // GET 查询显示 upgradeRequired: true
    const getRes = await getCos(getRequest(`http://local/api/saves/${saveId}/org/zonghui/cos`), idParams(saveId));
    const getBody = (await getRes.json()) as any;
    expect(getBody.data.upgradeRequired).toBe(true);

    // POST 开启商号被拒绝
    const postRes = await postCos(
      jsonRequest(`http://local/api/saves/${saveId}/org/zonghui/cos`, {}, "k-open-incompatible"),
      idParams(saveId),
    );
    expect(postRes.status).toBe(400);
    const postBody = (await postRes.json()) as any;
    expect(postBody.ok).toBe(false);
    expect(postBody.error).toBe("需要规则版本升级");

    // 验证存档零修改、版本未递增
    const [savedSave] = await db.select().from(save).where(eq(save.id, saveId));
    expect(savedSave?.version).toBe(1);

    const files = await loadFiles(db, saveId, ["system/version_binding.json", "world.json"]);
    const currentBinding = readVersionBindingFromDir(files);
    expect(currentBinding?.artifactId).toBe("v1.0-unsupported-old");
    const currentWorld = JSON.parse(files["world.json"]!.toString("utf8"));
    expect(currentWorld.cos).toBeUndefined();
  });

  it("场景四：总会未开启（无 world.zh）时拒绝开启商号，零写入", async () => {
    const worldWithoutZh = { ...baseWorldWithZh };
    delete worldWithoutZh.zh;

    await db.transaction((tx) =>
      writeDir(tx, saveId, {
        "world.json": Buffer.from(JSON.stringify(worldWithoutZh, null, 2), "utf8"),
        "log.md": Buffer.from("# 嘉靖三十五年\n- 登极\n", "utf8"),
      }),
    );

    const postRes = await postCos(
      jsonRequest(`http://local/api/saves/${saveId}/org/zonghui/cos`, {}, "k-open-no-zh"),
      idParams(saveId),
    );
    expect(postRes.status).toBe(400);
    const postBody = (await postRes.json()) as any;
    expect(postBody.ok).toBe(false);
    expect(postBody.error).toBe("总会尚未开启，需先开启总会");

    // 零写库
    const [savedSave] = await db.select().from(save).where(eq(save.id, saveId));
    expect(savedSave?.version).toBe(1);
  });

  it("场景五：商号已开启时再次调用，幂等返回当前状态，不重复调用引擎且版本不变", async () => {
    // 准备已开商号的世界
    const worldWithCos = {
      ...baseWorldWithZh,
      cos: { v: 1, list: [{ id: "C01", name: "福盛粮行", status: "在营" }] },
      zh: { ...baseWorldWithZh.zh, stakes: [] },
    };

    await db.transaction((tx) =>
      writeDir(tx, saveId, {
        "world.json": Buffer.from(JSON.stringify(worldWithCos, null, 2), "utf8"),
        "log.md": Buffer.from("# 嘉靖三十五年\n- 登极\n", "utf8"),
      }),
    );

    const postRes = await postCos(
      jsonRequest(`http://local/api/saves/${saveId}/org/zonghui/cos`, {}, "k-already-open"),
      idParams(saveId),
    );
    expect(postRes.status).toBe(200);
    const postBody = (await postRes.json()) as any;
    expect(postBody.ok).toBe(true);
    expect(postBody.data.message).toBe("商号名册已开启");
    expect(postBody.data.version).toBe(1); // 版本不变
    expect(postBody.data.cos.list[0].id).toBe("C01");

    // 数据库版本不变
    const [savedSave] = await db.select().from(save).where(eq(save.id, saveId));
    expect(savedSave?.version).toBe(1);
  });

  it("场景五点五：J1 默认 init 的新局已自带 zh 与 10 家商号，调 POST /cos 幂等返回 enabled: true", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "xchao-j1-cos-idemp-"));
    let j1World: Record<string, any>;
    let j1Log: string;
    try {
      const wfile = path.join(dir, "world.json");
      execFileSync("python3", ["sim.py", "--world", wfile, "init", "--force"]);
      j1World = JSON.parse(readFileSync(wfile, "utf8")) as Record<string, any>;
      j1Log = readFileSync(path.join(dir, "log.md"), "utf8");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }

    expect(j1World.zh).toBeDefined();
    expect(j1World.zh.stakes).toEqual([]);
    expect(j1World.cos?.list).toHaveLength(10);

    await db.transaction((tx) =>
      writeDir(tx, saveId, {
        "world.json": Buffer.from(JSON.stringify(j1World, null, 2), "utf8"),
        "log.md": Buffer.from(j1Log, "utf8"),
      }),
    );

    const postRes = await postCos(
      jsonRequest(`http://local/api/saves/${saveId}/org/zonghui/cos`, {}, "k-j1-already-open"),
      idParams(saveId),
    );
    expect(postRes.status).toBe(200);
    const postBody = (await postRes.json()) as any;
    expect(postBody.ok).toBe(true);
    expect(postBody.data.enabled).toBe(true);
    expect(postBody.data.cos.list).toHaveLength(10);
    expect(postBody.data.version).toBe(1);

    const [savedSave] = await db.select().from(save).where(eq(save.id, saveId));
    expect(savedSave?.version).toBe(1);
  });

  it("场景六：中间引擎报错时整体回滚，不残留脏改写", async () => {
    const oldBinding: VersionBindingRecord = {
      schemaVersion: "v1",
      saveId,
      userId,
      originKind: "system_init",
      boundAtSaveVersion: 1,
      boundAtTurn: 0,
      priorDeclaredRef: null,
      artifactId: "v1.2-s0-a2f4c0c",
      commitSha: "a2f4c0cf1b223963402e66ad599b7730202d6387",
      pythonTreeDigest: "sha256:ed0490091e9639012deff8775a18e2ad4a0056f34aee8447d8e5b01de7a71d42",
      tsAdapterId: "ts-org-v1b2-s0",
      tsAdapterDigest: "sha256:bf134458cfb6e2b27e0fe8630df234e1db5898ac7d3ffa59f4414f46d6cdd033",
      configDigest: "sha256:2c8ac66cc0117c105f6f32edf9dce3e571669bb3f29b37d019f263a18a9a5c02",
      boundStateDigest: "sha256:oldstate",
      signature: "sha256:oldsig",
    };

    // 故意在 world.json 损坏 zh 结构使其不能通过引擎执行
    const corruptWorld = { ...baseWorldWithZh, zh: "not-an-object" };

    await db.transaction((tx) =>
      writeDir(tx, saveId, {
        "world.json": Buffer.from(JSON.stringify(corruptWorld, null, 2), "utf8"),
        "log.md": Buffer.from("# 嘉靖三十五年\n- 登极\n", "utf8"),
        "system/version_binding.json": Buffer.from(JSON.stringify(oldBinding, null, 2), "utf8"),
      }),
    );

    const postRes = await postCos(
      jsonRequest(`http://local/api/saves/${saveId}/org/zonghui/cos`, {}, "k-engine-fail"),
      idParams(saveId),
    );
    expect(postRes.status).toBe(400);
    const postBody = (await postRes.json()) as any;
    expect(postBody.ok).toBe(false);
    expect(postBody.error).toBe("开启商号名册失败，请稍后重试");
    expect(postBody.error).not.toContain("Traceback");

    // 验证绑定未被修改（事务回滚保护）
    const files = await loadFiles(db, saveId, ["system/version_binding.json", "world.json"]);
    const currentBinding = readVersionBindingFromDir(files);
    expect(currentBinding?.artifactId).toBe("v1.2-s0-a2f4c0c");
    expect(currentBinding?.originKind).toBe("system_init");

    const [savedSave] = await db.select().from(save).where(eq(save.id, saveId));
    expect(savedSave?.version).toBe(1);
  });

  it("场景七：同键幂等重放返回原结果", async () => {
    await db.transaction((tx) =>
      writeDir(tx, saveId, {
        "world.json": Buffer.from(JSON.stringify(baseWorldWithZh, null, 2), "utf8"),
        "log.md": Buffer.from("# 嘉靖三十五年\n- 登极\n", "utf8"),
      }),
    );

    const res1 = await postCos(
      jsonRequest(`http://local/api/saves/${saveId}/org/zonghui/cos`, {}, "k-replay-test"),
      idParams(saveId),
    );
    expect(res1.status).toBe(200);
    const body1 = (await res1.json()) as any;
    expect(body1.data.replayed).toBe(false);
    expect(body1.data.version).toBe(2);

    // 相同 Idempotency-Key 重放
    const res2 = await postCos(
      jsonRequest(`http://local/api/saves/${saveId}/org/zonghui/cos`, {}, "k-replay-test"),
      idParams(saveId),
    );
    expect(res2.status).toBe(200);
    const body2 = (await res2.json()) as any;
    expect(body2.data.replayed).toBe(true);
    expect(body2.data.version).toBe(2);
  });

  it("场景八：撤销语义验证：撤销 zh co on 将世界还原为无 cos，但绑定仍为新制品且后续推进正常", async () => {
    const oldBinding: VersionBindingRecord = {
      schemaVersion: "v1",
      saveId,
      userId,
      originKind: "system_init",
      boundAtSaveVersion: 1,
      boundAtTurn: 0,
      priorDeclaredRef: null,
      artifactId: "v1.2-s0-a2f4c0c",
      commitSha: "a2f4c0cf1b223963402e66ad599b7730202d6387",
      pythonTreeDigest: "sha256:ed0490091e9639012deff8775a18e2ad4a0056f34aee8447d8e5b01de7a71d42",
      tsAdapterId: "ts-org-v1b2-s0",
      tsAdapterDigest: "sha256:bf134458cfb6e2b27e0fe8630df234e1db5898ac7d3ffa59f4414f46d6cdd033",
      configDigest: "sha256:2c8ac66cc0117c105f6f32edf9dce3e571669bb3f29b37d019f263a18a9a5c02",
      boundStateDigest: "sha256:oldstate",
      signature: "sha256:oldsig",
    };

    await db.transaction((tx) =>
      writeDir(tx, saveId, {
        "world.json": Buffer.from(JSON.stringify(baseWorldWithZh, null, 2), "utf8"),
        "log.md": Buffer.from("# 嘉靖三十五年\n- 登极\n", "utf8"),
        "system/version_binding.json": Buffer.from(JSON.stringify(oldBinding, null, 2), "utf8"),
      }),
    );

    // 1. 开启商号（版本 1 -> 2）
    const targetArtifactId = getEngineManifest().currentArtifactId;
    const openRes = await postCos(
      jsonRequest(`http://local/api/saves/${saveId}/org/zonghui/cos`, {}, "k-undo-open"),
      idParams(saveId),
    );
    expect(openRes.status).toBe(200);

    const filesAfterOpen = await loadFiles(db, saveId, ["system/version_binding.json"]);
    const bindingAfterOpen = readVersionBindingFromDir(filesAfterOpen);
    expect(bindingAfterOpen?.artifactId).toBe(targetArtifactId);
    expect(bindingAfterOpen?.originKind).toBe("explicit_upgrade");
    expect(bindingAfterOpen?.boundAtSaveVersion).toBe(1);
    expect(bindingAfterOpen?.priorDeclaredRef).toBe("v1.2-s0-a2f4c0c");

    // 2. 撤销前：断言 resolveUndoSource 能够解析出已知的 sourceVersion（即 2）
    const filesBeforeUndo = await loadDir(db, saveId);
    const [saveRowBeforeUndo] = await db.select().from(save).where(eq(save.id, saveId));
    const resolvedBeforeUndo = await db.transaction((tx) =>
      resolveUndoSource(tx, saveId, userId, filesBeforeUndo, saveRowBeforeUndo!.version),
    );
    expect(resolvedBeforeUndo.sourceVersion).toBe(2);
    expect(resolvedBeforeUndo.restorePath).not.toBeNull();

    // 3. 执行 undo（版本 2 -> 3）
    const undoRes = await postUndo(
      jsonRequest(`http://local/api/saves/${saveId}/undo`, {}, "k-undo-action"),
      idParams(saveId),
    );
    expect(undoRes.status).toBe(200);

    // 断言：开启那一步的台账行已被标记为已还原（voided: true，voidedByVersion: 3）
    const openActionAfterUndo = await readAction(db, saveId, 2);
    expect(openActionAfterUndo).not.toBeNull();
    expect(openActionAfterUndo?.voided).toBe(true);
    expect(openActionAfterUndo?.voidedByVersion).toBe(3);

    // 4. 验证撤销后世界回到无 cos 状态，但绑定保持新制品
    const filesAfterUndo = await loadFiles(db, saveId, [
      "world.json",
      "system/version_binding.json",
    ]);
    const worldAfterUndo = JSON.parse(filesAfterUndo["world.json"]!.toString("utf8"));
    expect(worldAfterUndo.cos).toBeUndefined(); // cos 已被撤销

    const bindingAfterUndo = readVersionBindingFromDir(filesAfterUndo);
    expect(bindingAfterUndo?.artifactId).toBe(targetArtifactId); // 绑定保持新制品！
    expect(bindingAfterUndo?.originKind).toBe("explicit_upgrade");
    expect(bindingAfterUndo?.boundAtSaveVersion).toBe(1);

    // 5. 在无 cos 但绑定新制品的世界下，调用开启商号（撤销后再开启，版本 3 -> 4）
    const reOpenRes = await postCos(
      jsonRequest(`http://local/api/saves/${saveId}/org/zonghui/cos`, {}, "k-undo-reopen"),
      idParams(saveId),
    );
    expect(reOpenRes.status).toBe(200);
    const reOpenBody = (await reOpenRes.json()) as any;
    expect(reOpenBody.data.enabled).toBe(true);
    expect(reOpenBody.data.cos.list.length).toBe(10);

    // 断言：「撤销后再开启」时绑定已是当前制品，跳过改写，没有被再写一次（originKind、boundAtSaveVersion 不变）
    const filesAfterReopen = await loadFiles(db, saveId, ["system/version_binding.json"]);
    const bindingAfterReopen = readVersionBindingFromDir(filesAfterReopen);
    expect(bindingAfterReopen?.artifactId).toBe(targetArtifactId);
    expect(bindingAfterReopen?.originKind).toBe("explicit_upgrade");
    expect(bindingAfterReopen?.boundAtSaveVersion).toBe(1); // 不变！未被改写为 3
    expect(bindingAfterReopen?.priorDeclaredRef).toBe("v1.2-s0-a2f4c0c");

    // 台账中版本 4 的记录因未发生绑定改写，无 bindingUpgrade
    const actionAfterReopen = await readAction(db, saveId, 4);
    expect(actionAfterReopen).not.toBeNull();
    expect(actionAfterReopen?.upgradeFromArtifactId).toBeUndefined();
    expect(actionAfterReopen?.bindingUpgrade).toBeUndefined();
  });

  it("场景八点五：存档里有一条已执行的工作流时，撤销「开启商号」仍能成功", async () => {
    const oldBinding: VersionBindingRecord = {
      schemaVersion: "v1",
      saveId,
      userId,
      originKind: "system_init",
      boundAtSaveVersion: 1,
      boundAtTurn: 0,
      priorDeclaredRef: null,
      artifactId: "v1.2-s0-a2f4c0c",
      commitSha: "a2f4c0cf1b223963402e66ad599b7730202d6387",
      pythonTreeDigest: "sha256:ed0490091e9639012deff8775a18e2ad4a0056f34aee8447d8e5b01de7a71d42",
      tsAdapterId: "ts-org-v1b2-s0",
      tsAdapterDigest: "sha256:bf134458cfb6e2b27e0fe8630df234e1db5898ac7d3ffa59f4414f46d6cdd033",
      configDigest: "sha256:2c8ac66cc0117c105f6f32edf9dce3e571669bb3f29b37d019f263a18a9a5c02",
      boundStateDigest: "sha256:oldstate",
      signature: "sha256:oldsig",
    };

    await db.transaction((tx) =>
      writeDir(tx, saveId, {
        "world.json": Buffer.from(JSON.stringify(baseWorldWithZh, null, 2), "utf8"),
        "log.md": Buffer.from("# 嘉靖三十五年\n- 登极\n", "utf8"),
        "system/version_binding.json": Buffer.from(JSON.stringify(oldBinding, null, 2), "utf8"),
      }),
    );

    // 0. 在存档中记录已执行工作流与对应业务台账（版本 1）
    await db.transaction(async (tx) => {
      await recordAction(tx, userId, {
        saveId,
        versionAfter: 1,
        actionKind: "edict",
        idempotencyKey: "wf-exec-1",
        preDigest: "sha256:init",
        postDigest: "sha256:post-init",
        turnBefore: 0,
        turnAfter: 0,
        backupPaths: [],
        artifactId: "v1.2-s0-a2f4c0c",
      });
      await tx.insert(governanceWorkflow).values({
        saveId,
        userId,
        sourceType: "chat",
        title: "已执行的历史治理工作流",
        oracleText: "户部拨款",
        actionPayload: { argv: ["act", "--type", "拨款", "--target", "户部", "--amount", "10", "--actor", "徐阶"] },
        status: "approved",
        revision: 1,
        executedVersion: 1,
      });
    });

    // 1. 开启商号（版本 1 -> 2）
    const targetArtifactId = getEngineManifest().currentArtifactId;
    const openRes = await postCos(
      jsonRequest(`http://local/api/saves/${saveId}/org/zonghui/cos`, {}, "k-undo-open-wf"),
      idParams(saveId),
    );
    expect(openRes.status).toBe(200);

    // 2. 验证台账：绑定改写写进版本 2 的这笔 actionRecord 里，不另起一条
    const actionAfterOpen = await readAction(db, saveId, 2);
    expect(actionAfterOpen).not.toBeNull();
    expect(actionAfterOpen?.actionKind).toBe("admin");
    expect(actionAfterOpen?.artifactId).toBe(targetArtifactId);
    expect(actionAfterOpen?.upgradeFromArtifactId).toBe("v1.2-s0-a2f4c0c");
    expect(actionAfterOpen?.bindingUpgrade).toEqual({
      fromArtifactId: "v1.2-s0-a2f4c0c",
      toArtifactId: targetArtifactId,
      priorDeclaredRef: "v1.2-s0-a2f4c0c",
    });
    // 检查总台账条数：版本 1 一条，版本 2 一条，绝无另起多余台账行
    const allActions = await listActions(db, saveId);
    expect(allActions.map((a) => a.versionAfter).sort()).toEqual([1, 2]);

    // 3. 验证 resolveUndoSource 能够解析出已知的 sourceVersion（即 2）
    const currentFiles = await loadDir(db, saveId);
    const [saveRow] = await db.select().from(save).where(eq(save.id, saveId));
    const resolvedSource = await db.transaction((tx) =>
      resolveUndoSource(tx, saveId, userId, currentFiles, saveRow!.version),
    );
    expect(resolvedSource.sourceVersion).toBe(2);
    expect(resolvedSource.restorePath).not.toBeNull();

    // 4. 执行撤销（版本 2 -> 3）：
    // 若 resolveUndoSource 返回 null，由于存在 executedVersion 的工作流，
    // workflowUndoPreflightTx 将拒绝撤销抛出 UndoExecutedWorkflowUnknownSource (409)；
    // 解析出已知 sourceVersion 时必须 200 成功撤销。
    const undoRes = await postUndo(
      jsonRequest(`http://local/api/saves/${saveId}/undo`, {}, "k-undo-with-wf"),
      idParams(saveId),
    );
    expect(undoRes.status).toBe(200);
    const undoBody = (await undoRes.json()) as any;
    expect(undoBody.ok).toBe(true);

    // 5. 验证撤销结果：世界无 cos，绑定保持新制品，且已执行工作流不受影响
    const filesAfterUndo = await loadFiles(db, saveId, [
      "world.json",
      "system/version_binding.json",
    ]);
    const worldAfterUndo = JSON.parse(filesAfterUndo["world.json"]!.toString("utf8"));
    expect(worldAfterUndo.cos).toBeUndefined();

    const bindingAfterUndo = readVersionBindingFromDir(filesAfterUndo);
    expect(bindingAfterUndo?.artifactId).toBe(targetArtifactId);

    const [wfAfter] = await db
      .select()
      .from(governanceWorkflow)
      .where(eq(governanceWorkflow.saveId, saveId));
    expect(wfAfter?.executedVersion).toBe(1);
  });

  it("场景九：安全守卫：无 Idempotency-Key 返回 400，跨用户或非法 UUID 返回 404", async () => {
    // 缺少 Idempotency-Key
    const reqNoKey = new Request(`http://local/api/saves/${saveId}/org/zonghui/cos`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({}),
    });
    const resNoKey = await postCos(reqNoKey, idParams(saveId));
    expect(resNoKey.status).toBe(400);

    // 非法 UUID
    const resBadUuid = await postCos(
      jsonRequest("http://local/api/saves/not-a-uuid/org/zonghui/cos", {}, "k-bad-uuid"),
      idParams("not-a-uuid"),
    );
    expect(resBadUuid.status).toBe(404);

    // 跨用户访问
    state.userId = "00000000-0000-0000-0000-000000000099";
    const resCrossUser = await postCos(
      jsonRequest(`http://local/api/saves/${saveId}/org/zonghui/cos`, {}, "k-cross-user"),
      idParams(saveId),
    );
    expect(resCrossUser.status).toBe(404);

    const getCrossUser = await getCos(
      getRequest(`http://local/api/saves/${saveId}/org/zonghui/cos`),
      idParams(saveId),
    );
    expect(getCrossUser.status).toBe(404);
  });
});

describe("真 PostgreSQL 15 多连接与并发事务验证", () => {
  it.skipIf(!pgAvailable)(
    "在真实 PG 15 中端到端执行绑定升级、开启商号、只读查询与并发开启互斥",
    async () => {
      const sqlClient = postgres(pgUrl, { max: 5 });
      const realUserId = "00000000-0000-0000-0000-000000000091";
      const realSaveId = "e0000000-0000-0000-0000-000000000081";

      const originalDb = state.db;
      const originalUserId = state.userId;

      try {
        await sqlClient`DELETE FROM idempotency WHERE user_id = ${realUserId}`;
        await sqlClient`DELETE FROM event_log WHERE save_id = ${realSaveId}`;
        await sqlClient`DELETE FROM save_file WHERE save_id = ${realSaveId}`;
        await sqlClient`DELETE FROM save WHERE id = ${realSaveId}`;
        await sqlClient`DELETE FROM app_user WHERE id = ${realUserId}`;

        await sqlClient`INSERT INTO app_user (id, email) VALUES (${realUserId}, 'realpg-cos@test.local') ON CONFLICT DO NOTHING`;
        await sqlClient`INSERT INTO save (id, user_id, name, rules_version, version) VALUES (${realSaveId}, ${realUserId}, 'PG COS Save', 'test', 1)`;

        const realDb = drizzlePostgres(sqlClient, { schema });
        state.db = realDb;
        state.userId = realUserId;

        const oldBinding: VersionBindingRecord = {
          schemaVersion: "v1",
          saveId: realSaveId,
          userId: realUserId,
          originKind: "system_init",
          boundAtSaveVersion: 1,
          boundAtTurn: 0,
          priorDeclaredRef: null,
          artifactId: "v1.2-s0-a2f4c0c",
          commitSha: "a2f4c0cf1b223963402e66ad599b7730202d6387",
          pythonTreeDigest: "sha256:ed0490091e9639012deff8775a18e2ad4a0056f34aee8447d8e5b01de7a71d42",
          tsAdapterId: "ts-org-v1b2-s0",
          tsAdapterDigest: "sha256:bf134458cfb6e2b27e0fe8630df234e1db5898ac7d3ffa59f4414f46d6cdd033",
          configDigest: "sha256:2c8ac66cc0117c105f6f32edf9dce3e571669bb3f29b37d019f263a18a9a5c02",
          boundStateDigest: "sha256:oldstate",
          signature: "sha256:oldsig",
        };

        await realDb.transaction((tx) =>
          writeDir(tx, realSaveId, {
            "world.json": Buffer.from(JSON.stringify(baseWorldWithZh, null, 2), "utf8"),
            "log.md": Buffer.from("# 嘉靖三十五年\n- 登极\n", "utf8"),
            "system/version_binding.json": Buffer.from(JSON.stringify(oldBinding, null, 2), "utf8"),
          }),
        );

        // 并发 2 个不同 key 的开启请求
        const [p1, p2] = await Promise.all([
          postCos(
            jsonRequest(`http://local/api/saves/${realSaveId}/org/zonghui/cos`, {}, "k-pg-conc-1"),
            idParams(realSaveId),
          ),
          postCos(
            jsonRequest(`http://local/api/saves/${realSaveId}/org/zonghui/cos`, {}, "k-pg-conc-2"),
            idParams(realSaveId),
          ),
        ]);

        expect(p1.status).toBe(200);
        expect(p2.status).toBe(200);
        const b1 = (await p1.json()) as any;
        const b2 = (await p2.json()) as any;
        expect(b1.ok).toBe(true);
        expect(b2.ok).toBe(true);

        // 验证真实 PG 中的 save 最终版本为 2（恰好执行一次开启，另一个幂等返回）
        const [savedSave] = await sqlClient`SELECT version FROM save WHERE id = ${realSaveId}`;
        expect(savedSave?.version).toBe("2");

        // 验证 binding 升级为新制品
        const targetArtifactId = getEngineManifest().currentArtifactId;
        const files = await loadFiles(realDb, realSaveId, ["system/version_binding.json"]);
        const binding = readVersionBindingFromDir(files);
        expect(binding?.artifactId).toBe(targetArtifactId);
        expect(binding?.originKind).toBe("explicit_upgrade");
        expect(binding?.priorDeclaredRef).toBe("v1.2-s0-a2f4c0c");

        // GET 接口验证
        const getRes = await getCos(
          getRequest(`http://local/api/saves/${realSaveId}/org/zonghui/cos`),
          idParams(realSaveId),
        );
        expect(getRes.status).toBe(200);
        const getBody = (await getRes.json()) as any;
        expect(getBody.data.enabled).toBe(true);
        expect(getBody.data.boundArtifactId).toBe(targetArtifactId);
        expect(getBody.data.list.length).toBe(10);
      } finally {
        state.db = originalDb;
        state.userId = originalUserId;
        await sqlClient`DELETE FROM idempotency WHERE user_id = ${realUserId}`.catch(() => {});
        await sqlClient`DELETE FROM event_log WHERE save_id = ${realSaveId}`.catch(() => {});
        await sqlClient`DELETE FROM save_file WHERE save_id = ${realSaveId}`.catch(() => {});
        await sqlClient`DELETE FROM save WHERE id = ${realSaveId}`.catch(() => {});
        await sqlClient`DELETE FROM app_user WHERE id = ${realUserId}`.catch(() => {});
        await sqlClient.end({ timeout: 5 }).catch(() => {});
      }
    },
  );
});
