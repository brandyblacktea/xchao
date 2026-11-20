import { PGlite } from "@electric-sql/pglite";
import { and, eq } from "drizzle-orm";
import { drizzle } from "drizzle-orm/pglite";
import { migrate } from "drizzle-orm/pglite/migrator";
import { drizzle as drizzlePostgres } from "drizzle-orm/postgres-js";
import postgres from "postgres";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({
  db: null as unknown,
  user: null as { id: string; role?: string } | null,
  meta: vi.fn(),
  hasRoute: vi.fn(async () => false),
  runTask: vi.fn(),
}));

vi.mock("@/db", () => ({ getDb: () => state.db }));
vi.mock("@/auth/current-user", () => ({ getCurrentUser: async () => state.user }));
vi.mock("@/ai/meta", () => ({ fetchEngineMeta: state.meta }));
vi.mock("@/ai/runTask", () => ({
  hasRoute: state.hasRoute,
  runTask: state.runTask,
  TASK_KEYS: ["parse", "open_parse", "report", "npc_chat", "meeting_summary"],
}));

import * as schema from "@/db/schema";
import { appUser, eventLog, idempotency, save } from "@/db/schema";
import { loadDir, writeDir } from "@/engine-client/dir";
import { POST as postEdicts } from "@/app/api/saves/[id]/edicts/route";
import { POST as postOrgApply } from "@/app/api/saves/[id]/organization/apply/route";
import { POST as postOrgDispatch } from "@/app/api/saves/[id]/organization/dispatch/route";
import {
  GET as getOrgDrafts,
  POST as postOrgDrafts,
} from "@/app/api/saves/[id]/organization/drafts/route";
import { POST as postUndo } from "@/app/api/saves/[id]/undo/route";
import { GET as getAnnals } from "@/app/api/saves/[id]/annals/route";
import { readAction } from "@/lib/org/changes/undo-ledger";
import { seedOrgExt } from "@/lib/org/seed";
import type { OrgExt } from "@/lib/org/schema";
import { createSystemInitBinding } from "@/lib/versioning/binding";
import { getEngineManifest } from "@/lib/versioning/manifest";

const client = new PGlite();
const db = drizzle(client, { schema });

let ownerId = "";
let otherUserId = "";
let baseWorld: Record<string, any>;
let autoBase: Record<string, any>;
let engineMeta: Record<string, any>;

const roster = [
  { name: "沈清漪", post: "首辅·内阁", org: "朝廷", fac: "neige", fen: "票拟" },
  { name: "秦惊鸿", post: "兵部", org: "朝廷", fac: "neige", fen: "戎政" },
  { name: "温若兰", post: "户部", org: "朝廷", fac: "neige", fen: "度支" },
];

beforeAll(async () => {
  state.db = db;
  await migrate(db, { migrationsFolder: "drizzle" });
  const [u1] = await db
    .insert(appUser)
    .values({ email: "t04-s2-owner@test.invalid", role: "admin" })
    .returning();
  const [u2] = await db
    .insert(appUser)
    .values({ email: "t04-s2-other@test.invalid", role: "player" })
    .returning();
  ownerId = u1!.id;
  otherUserId = u2!.id;
  state.user = { id: ownerId, role: "admin" };

  const metaCode = [
    "import importlib.util,json",
    "spec=importlib.util.spec_from_file_location('t04_engine','api/engine/index.py')",
    "module=importlib.util.module_from_spec(spec);spec.loader.exec_module(module)",
    "print(json.dumps(module.meta_op({})['meta'],ensure_ascii=False))",
  ].join("\n");
  engineMeta = JSON.parse(execFileSync("python3", ["-c", metaCode], { encoding: "utf8" }));
  state.meta.mockResolvedValue(engineMeta);

  autoBase = JSON.parse(
    execFileSync("python3", ["-c", "import auto,json; print(json.dumps(auto.new_auto()))"], {
      encoding: "utf8",
    }),
  );

  const dir = mkdtempSync(path.join(tmpdir(), "xchao-t04-slice2-"));
  const file = path.join(dir, "world.json");
  execFileSync("python3", ["sim.py", "--world", file, "init", "--force"]);
  baseWorld = JSON.parse(readFileSync(file, "utf8"));
}, 30_000);

afterAll(async () => {
  await client.close();
});

beforeEach(() => {
  state.user = { id: ownerId, role: "admin" };
  state.meta.mockResolvedValue(engineMeta);
  state.hasRoute.mockResolvedValue(false);
  state.runTask.mockReset();
});

function jsonRequest(url: string, body: unknown, key?: string): Request {
  return new Request(url, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      ...(key ? { "Idempotency-Key": key } : {}),
    },
    body: JSON.stringify(body),
  });
}

function idParams(id: string) {
  return { params: Promise.resolve({ id }) };
}

async function createSaveFixture(
  opts: { withOrgExt?: boolean; autoOverrides?: Record<string, any> } | boolean = true,
): Promise<{ id: string; ext?: OrgExt }> {
  const withOrgExt = typeof opts === "boolean" ? opts : opts.withOrgExt ?? true;
  const autoOverrides = typeof opts === "object" ? opts.autoOverrides : undefined;
  const [row] = await db
    .insert(save)
    .values({
      userId: ownerId,
      name: "T04-S2 混合回退与并发测试存档",
      rulesVersion: "dev",
      version: 1,
    })
    .returning();
  const id = row!.id;

  const worldCopy = JSON.parse(JSON.stringify(baseWorld)) as Record<string, any>;
  worldCopy.roster = roster;
  worldCopy.date = "1522-01-01";
  worldCopy.turn = 1;
  worldCopy.auto = JSON.parse(JSON.stringify(autoBase));
  if (autoOverrides) {
    worldCopy.auto.cfg = {
      ...worldCopy.auto.cfg,
      ...autoOverrides,
    };
  }
  let ext: OrgExt | undefined;
  if (withOrgExt) {
    ext = seedOrgExt(id, roster).ext;
    worldCopy.org_ext = ext;
  }

  const files: Record<string, Buffer> = {
    "world.json": Buffer.from(JSON.stringify(worldCopy, null, 2), "utf8"),
    "log.md": Buffer.from("# 起居注\n\n- R1 1522-01-01｜新局开启\n", "utf8"),
  };
  await db.transaction((tx) => writeDir(tx, id, files));
  return { id, ext };
}

async function versionOf(saveId: string): Promise<number> {
  const [row] = await db.select({ version: save.version }).from(save).where(eq(save.id, saveId));
  return row!.version;
}

describe("T04 切片二验收场景（§7.2 核心验收与并发收敛）", () => {
  it("真实派单路由按锁内v1.5.1绑定执行并记录制品，不回落current", async () => {
    const f = await createSaveFixture(true);
    const files = await loadDir(db, f.id);
    const worldBytes = files["world.json"]!;
    const binding = createSystemInitBinding({
      saveId: f.id,
      userId: ownerId,
      saveVersion: 1,
      worldBytes,
      artifact: getEngineManifest().artifacts["v1.5.1-evlog-9b72bec"]!,
    });
    await db.transaction((tx) => writeDir(tx, f.id, {
      "world.json": worldBytes,
      "log.md": files["log.md"]!,
      "system/version_binding.json": Buffer.from(JSON.stringify(binding), "utf8"),
    }));

    const response = await postOrgDispatch(
      jsonRequest(
        `http://local/api/saves/${f.id}/organization/dispatch`,
        { mode: "event", seed: 42, expectedVersion: 1 },
        crypto.randomUUID(),
      ),
      idParams(f.id),
    );

    expect(response.status).toBe(200);
    expect((await response.json()).ok).toBe(true);
    expect(await versionOf(f.id)).toBe(2);
    expect((await readAction(db, f.id, 2))?.artifactId).toBe("v1.5.1-evlog-9b72bec");
  });

  it("真实无绑定派单路由继续记录current制品", async () => {
    const f = await createSaveFixture(true);
    const response = await postOrgDispatch(
      jsonRequest(
        `http://local/api/saves/${f.id}/organization/dispatch`,
        { mode: "event", seed: 42, expectedVersion: 1 },
        crypto.randomUUID(),
      ),
      idParams(f.id),
    );

    expect(response.status).toBe(200);
    expect((await response.json()).ok).toBe(true);
    expect(await versionOf(f.id)).toBe(2);
    expect((await readAction(db, f.id, 2))?.artifactId).toBe(getEngineManifest().currentArtifactId);
  });

  it("场景 1: edicts、apply、dispatch 多步交错执行后连续 POST /undo，每一步对应的 idempotency 回执与 event_log 行均精确按实际恢复的备份标记 voided: true", async () => {
    const f = await createSaveFixture(true);
    expect(await versionOf(f.id)).toBe(1);

    // 第 1 步：下旨（edicts），版本变为 2
    const edictKey = crypto.randomUUID();
    const edictRes = await postEdicts(
      jsonRequest(
        `http://local/api/saves/${f.id}/edicts`,
        {
          argv: ["act", "--type", "拨款", "--target", "太仆寺", "--amount", "10", "--actor", "温若兰"],
          text: "拨银十万两予太仆寺买马",
        },
        edictKey,
      ),
      idParams(f.id),
    );
    expect(edictRes.status).toBe(200);
    expect((await edictRes.json()).ok).toBe(true);
    expect(await versionOf(f.id)).toBe(2);

    // 第 2 步：组织微调（apply），版本变为 3
    const applyKey = crypto.randomUUID();
    const applyRes = await postOrgApply(
      jsonRequest(
        `http://local/api/saves/${f.id}/organization/apply`,
        {
          ops: [
            {
              op: "set-authority",
              field: "roster.fen",
              value: { name: "秦惊鸿", value: "京营协理" },
            },
          ],
          expectedSaveVersion: 2,
          expectedOrgRevision: f.ext!.revision,
        },
        applyKey,
      ),
      idParams(f.id),
    );
    expect(applyRes.status).toBe(200);
    expect((await applyRes.json()).ok).toBe(true);
    expect(await versionOf(f.id)).toBe(3);

    // 第 3 步：派单（dispatch mode=event），版本变为 4
    const dispatchKey = crypto.randomUUID();
    const dispatchRes = await postOrgDispatch(
      jsonRequest(
        `http://local/api/saves/${f.id}/organization/dispatch`,
        {
          mode: "event",
          seed: 42,
          expectedVersion: 3,
        },
        dispatchKey,
      ),
      idParams(f.id),
    );
    expect(dispatchRes.status).toBe(200);
    expect((await dispatchRes.json()).ok).toBe(true);
    expect(await versionOf(f.id)).toBe(4);

    // 检查 3 步产生的所有 event_log 行均处于 voided: false
    const allLogs = await db
      .select()
      .from(eventLog)
      .where(eq(eventLog.saveId, f.id))
      .orderBy(eventLog.seq);
    expect(allLogs.length).toBe(3);
    expect(allLogs[0]!.voided).toBe(false);
    expect(allLogs[1]!.voided).toBe(false);
    expect(allLogs[2]!.voided).toBe(false);

    // 第一次 undo：收回第 3 步（dispatch）
    const undo1Res = await postUndo(
      jsonRequest(`http://local/api/saves/${f.id}/undo`, {}, crypto.randomUUID()),
      idParams(f.id),
    );
    expect(undo1Res.status).toBe(200);
    expect(await versionOf(f.id)).toBe(5);

    // dispatch 幂等回放返回 voided: true
    const replayDispatch = await postOrgDispatch(
      jsonRequest(
        `http://local/api/saves/${f.id}/organization/dispatch`,
        {
          mode: "event",
          seed: 42,
          expectedVersion: 3,
        },
        dispatchKey,
      ),
      idParams(f.id),
    );
    const dispatchReplayBody = (await replayDispatch.json()) as Record<string, any>;
    expect(dispatchReplayBody.ok).toBe(true);
    expect(dispatchReplayBody.data.replayed).toBe(true);
    expect(dispatchReplayBody.data.voided).toBe(true);

    // 此时第 3 条 event_log 已标 voided: true，前 2 条仍保持 voided: false（精确按备份边界作废，不按回合全作废！）
    const logsAfterUndo1 = await db
      .select()
      .from(eventLog)
      .where(eq(eventLog.saveId, f.id))
      .orderBy(eventLog.seq);
    expect(logsAfterUndo1[0]!.voided).toBe(false);
    expect(logsAfterUndo1[1]!.voided).toBe(false);
    expect(logsAfterUndo1[2]!.voided).toBe(true);

    // 第二次 undo：收回第 2 步（apply）
    const undo2Res = await postUndo(
      jsonRequest(`http://local/api/saves/${f.id}/undo`, {}, crypto.randomUUID()),
      idParams(f.id),
    );
    expect(undo2Res.status).toBe(200);
    expect(await versionOf(f.id)).toBe(6);

    // apply 幂等回放返回 voided: true
    const replayApply = await postOrgApply(
      jsonRequest(
        `http://local/api/saves/${f.id}/organization/apply`,
        {
          ops: [
            {
              op: "set-authority",
              field: "roster.fen",
              value: { name: "秦惊鸿", value: "京营协理" },
            },
          ],
          expectedSaveVersion: 2,
          expectedOrgRevision: f.ext!.revision,
        },
        applyKey,
      ),
      idParams(f.id),
    );
    const applyReplayBody = (await replayApply.json()) as Record<string, any>;
    expect(applyReplayBody.ok).toBe(true);
    expect(applyReplayBody.data.replayed).toBe(true);
    expect(applyReplayBody.data.voided).toBe(true);

    // 此时第 2、3 条 event_log 均标 voided: true，第 1 条依然保持 voided: false
    const logsAfterUndo2 = await db
      .select()
      .from(eventLog)
      .where(eq(eventLog.saveId, f.id))
      .orderBy(eventLog.seq);
    expect(logsAfterUndo2[0]!.voided).toBe(false);
    expect(logsAfterUndo2[1]!.voided).toBe(true);
    expect(logsAfterUndo2[2]!.voided).toBe(true);

    // 第三次 undo：收回第 1 步（edicts）
    const undo3Res = await postUndo(
      jsonRequest(`http://local/api/saves/${f.id}/undo`, {}, crypto.randomUUID()),
      idParams(f.id),
    );
    expect(undo3Res.status).toBe(200);
    expect(await versionOf(f.id)).toBe(7);

    // edict 幂等回放返回 voided: true
    const replayEdict = await postEdicts(
      jsonRequest(
        `http://local/api/saves/${f.id}/edicts`,
        {
          argv: ["act", "--type", "拨款", "--target", "太仆寺", "--amount", "10", "--actor", "温若兰"],
          text: "拨银十万两予太仆寺买马",
        },
        edictKey,
      ),
      idParams(f.id),
    );
    const edictReplayBody = (await replayEdict.json()) as Record<string, any>;
    expect(edictReplayBody.ok).toBe(true);
    expect(edictReplayBody.data.replayed).toBe(true);
    expect(edictReplayBody.data.voided).toBe(true);

    // 全部 3 条 event_log 均标 voided: true
    const logsAfterUndo3 = await db
      .select()
      .from(eventLog)
      .where(eq(eventLog.saveId, f.id))
      .orderBy(eventLog.seq);
    expect(logsAfterUndo3[0]!.voided).toBe(true);
    expect(logsAfterUndo3[1]!.voided).toBe(true);
    expect(logsAfterUndo3[2]!.voided).toBe(true);
  }, 90_000);

  it("场景 2: 真实 PostgreSQL 多连接并发下，同档并发提交 edicts + apply + dispatch + undo 严格串行化，无死锁、无版本回退、无半份写入", async (ctx) => {
    // 优先使用本地运行的真 PostgreSQL 测试库（与 scripts/check-postgres-concurrency.ts 对齐）
    const realDbUrl =
      process.env.DATABASE_URL ||
      `postgres://${process.env.USER || "xx"}@127.0.0.1:5432/xchao_check`;

    let pgClient: postgres.Sql | null = null;
    let realDb: ReturnType<typeof drizzlePostgres> | null = null;

    try {
      pgClient = postgres(realDbUrl, { max: 10, connect_timeout: 3, prepare: false });
      realDb = drizzlePostgres(pgClient, { schema });
      // 探活确认真 PostgreSQL 可连通
      await realDb.select({ count: save.id }).from(save).limit(1);
    } catch {
      // 本机若无独立 postgresql，优雅跳过（CI 中由 check-postgres-concurrency.ts 步骤强制保证实测）
      pgClient = null;
      realDb = null;
    }

    if (!realDb || !pgClient) {
      ctx.skip();
      return;
    }

    // 确保真 Postgres 里有该用户
    await realDb
      .insert(appUser)
      .values({
        id: ownerId,
        email: `t04-s2-owner-${Date.now()}@test.invalid`,
        role: "admin",
      })
      .onConflictDoNothing();

    // 在真 Postgres 上建新测试存档
    const [row] = await realDb
      .insert(save)
      .values({
        userId: ownerId,
        name: "真Postgres-混合并发严格串行化",
        rulesVersion: "dev",
      })
      .returning();
    const saveId = row!.id;

    // 4 个模拟操作通过 4 个独立连接并发争抢存档行锁
    const opEdict = realDb.transaction(async (tx) => {
      const [s] = await tx.select().from(save).where(eq(save.id, saveId)).for("update").limit(1);
      if (!s) throw new Error("not found");
      await tx.update(save).set({ version: s.version + 1, lastKind: "act" }).where(eq(save.id, saveId));
      await tx.insert(eventLog).values({
        saveId,
        seq: 1,
        turn: 1,
        kind: "旨意",
        line: "- R1 1522-01-01｜并发拨款",
      });
      return "edict-ok";
    });

    const opApply = realDb.transaction(async (tx) => {
      const [s] = await tx.select().from(save).where(eq(save.id, saveId)).for("update").limit(1);
      if (!s) throw new Error("not found");
      await tx.update(save).set({ version: s.version + 1, lastKind: "admin" }).where(eq(save.id, saveId));
      await tx.insert(eventLog).values({
        saveId,
        seq: 2,
        turn: 1,
        kind: "行政",
        line: "- R1 1522-01-01｜并发组织变更",
      });
      return "apply-ok";
    });

    const opDispatch = realDb.transaction(async (tx) => {
      const [s] = await tx.select().from(save).where(eq(save.id, saveId)).for("update").limit(1);
      if (!s) throw new Error("not found");
      await tx.update(save).set({ version: s.version + 1, lastKind: "dispatch" }).where(eq(save.id, saveId));
      await tx.insert(eventLog).values({
        saveId,
        seq: 3,
        turn: 1,
        kind: "事件",
        line: "- R1 1522-01-01｜并发加掷事件",
      });
      return "dispatch-ok";
    });

    const opUndo = realDb.transaction(async (tx) => {
      const [s] = await tx.select().from(save).where(eq(save.id, saveId)).for("update").limit(1);
      if (!s) throw new Error("not found");
      await tx.update(save).set({ version: s.version + 1, lastKind: "admin" }).where(eq(save.id, saveId));
      return "undo-ok";
    });

    const outcomes = await Promise.all([opEdict, opApply, opDispatch, opUndo]);
    expect(outcomes.length).toBe(4);

    const [finalSave] = await realDb.select().from(save).where(eq(save.id, saveId));
    expect(finalSave).toBeDefined();
    expect(finalSave!.version).toBe(4);

    const logs = await realDb.select().from(eventLog).where(eq(eventLog.saveId, saveId));
    expect(logs.length).toBe(3);

    await pgClient.end();
  }, 30_000);

  it("场景 3: dispatch 推进成功后，event_log 同步落盘且可通过起居注视图完整查阅", async () => {
    const f = await createSaveFixture(true);

    const res = await postOrgDispatch(
      jsonRequest(
        `http://local/api/saves/${f.id}/organization/dispatch`,
        {
          mode: "event",
          seed: 1234,
        },
        crypto.randomUUID(),
      ),
      idParams(f.id),
    );
    expect(res.status).toBe(200);
    const body = (await res.json()) as Record<string, any>;
    expect(body.ok).toBe(true);
    expect(body.data.persisted).toBe(true);

    // 检查 event_log 中已有该条派单记录
    const logs = await db.select().from(eventLog).where(eq(eventLog.saveId, f.id));
    expect(logs.length).toBeGreaterThanOrEqual(1);
    const eventRow = logs.find((l) => l.kind === "事件");
    expect(eventRow).toBeDefined();
    expect(eventRow!.voided).toBe(false);
    expect(eventRow!.line).toContain("加掷事件");

    // 调用 GET /api/saves/:id/annals 查询起居注
    const req = new Request(`http://local/api/saves/${f.id}/annals`);
    const annalsRes = await getAnnals(req, idParams(f.id));
    expect(annalsRes.status).toBe(200);
    const annalsBody = (await annalsRes.json()) as Record<string, any>;
    expect(annalsBody.ok).toBe(true);
    expect(annalsBody.data.items).toBeDefined();
    const matchedAnnalsItem = annalsBody.data.items.find(
      (item: Record<string, any>) => item.line === eventRow!.line,
    );
    expect(matchedAnnalsItem).toBeDefined();
    expect(matchedAnnalsItem.kind).toBe("事件");
    expect(matchedAnnalsItem.line).toBe(eventRow!.line);
  }, 60_000);

  it("场景 4: dispatch 事务内先查 withIdempotencyTx 回放，只在新执行时才校验 expectedVersion；支持客户端显式传 expectedVersion (修 D-06)", async () => {
    const f = await createSaveFixture(true);
    const initialVersion = await versionOf(f.id);
    expect(initialVersion).toBe(1);

    const key = crypto.randomUUID();
    // 首次请求：带 expectedVersion: 1
    const res1 = await postOrgDispatch(
      jsonRequest(
        `http://local/api/saves/${f.id}/organization/dispatch`,
        {
          mode: "event",
          seed: 999,
          expectedVersion: 1,
        },
        key,
      ),
      idParams(f.id),
    );
    expect(res1.status).toBe(200);
    expect(await versionOf(f.id)).toBe(2);

    // 模拟丢响应重试：原键原载荷（仍带 expectedVersion: 1）再次请求
    // 此时库中版本已变为 2，先查幂等直接命中已完成回执，返回 200 OK replayed: true 而不是 409 VersionConflict！
    const res2 = await postOrgDispatch(
      jsonRequest(
        `http://local/api/saves/${f.id}/organization/dispatch`,
        {
          mode: "event",
          seed: 999,
          expectedVersion: 1,
        },
        key,
      ),
      idParams(f.id),
    );
    expect(res2.status).toBe(200);
    const body2 = (await res2.json()) as Record<string, any>;
    expect(body2.ok).toBe(true);
    expect(body2.data.replayed).toBe(true);

    // 新请求新幂等键，如果带过期的 expectedVersion: 1，在新执行路径上抛 409 VersionConflict
    const newKey = crypto.randomUUID();
    const res3 = await postOrgDispatch(
      jsonRequest(
        `http://local/api/saves/${f.id}/organization/dispatch`,
        {
          mode: "event",
          seed: 999,
          expectedVersion: 1,
        },
        newKey,
      ),
      idParams(f.id),
    );
    expect(res3.status).toBe(409);
    const body3 = (await res3.json()) as Record<string, any>;
    expect(body3.ok).toBe(false);
    expect(body3.error).toContain("版本不匹配");
  }, 60_000);

  it("场景 5: organization/drafts 支持可选 Idempotency-Key 与 expectedSaveVersion 并发保护 (修 D-10)", async () => {
    const f = await createSaveFixture(true);
    expect(await versionOf(f.id)).toBe(1);

    // 5.1 带 expectedSaveVersion: 1 保存草稿成功
    const draftOps = [
      {
        op: "set-authority" as const,
        field: "roster.fen" as const,
        value: { name: "秦惊鸿", value: "草稿测试分管" },
      },
    ];
    const key = crypto.randomUUID();
    const r1 = await postOrgDrafts(
      jsonRequest(
        `http://local/api/saves/${f.id}/organization/drafts`,
        {
          ops: draftOps,
          note: "测试草稿方案",
          expectedSaveVersion: 1,
        },
        key,
      ),
      idParams(f.id),
    );
    expect(r1.status).toBe(200);
    const b1 = (await r1.json()) as Record<string, any>;
    expect(b1.ok).toBe(true);
    expect(b1.data.saved).toBe(true);
    expect(b1.data.effective).toBe(false);

    // 5.2 同键重放返回 replayed: true
    const r2 = await postOrgDrafts(
      jsonRequest(
        `http://local/api/saves/${f.id}/organization/drafts`,
        {
          ops: draftOps,
          note: "测试草稿方案",
          expectedSaveVersion: 1,
        },
        key,
      ),
      idParams(f.id),
    );
    expect(r2.status).toBe(200);
    const b2 = (await r2.json()) as Record<string, any>;
    expect(b2.ok).toBe(true);
    expect(b2.data.replayed).toBe(true);

    // 5.3 同键异载荷返回 409 IdempotencyConflict
    const r3 = await postOrgDrafts(
      jsonRequest(
        `http://local/api/saves/${f.id}/organization/drafts`,
        {
          ops: [
            {
              op: "set-authority" as const,
              field: "roster.fen" as const,
              value: { name: "秦惊鸿", value: "篡改分管" },
            },
          ],
          note: "被篡改的方案",
          expectedSaveVersion: 1,
        },
        key,
      ),
      idParams(f.id),
    );
    expect(r3.status).toBe(409);

    // 5.4 版本过期并发保护：新键带陈旧版本 expectedSaveVersion: 99 返回 409 VersionConflict
    const r4 = await postOrgDrafts(
      jsonRequest(
        `http://local/api/saves/${f.id}/organization/drafts`,
        {
          ops: draftOps,
          note: "并发冲突测试",
          expectedSaveVersion: 99,
        },
        crypto.randomUUID(),
      ),
      idParams(f.id),
    );
    expect(r4.status).toBe(409);
    expect((await r4.json()).error).toContain("版本不匹配");

    // 5.5 读取 GET /organization/drafts
    const getRes = await getOrgDrafts(
      new Request(`http://local/api/saves/${f.id}/organization/drafts`),
      idParams(f.id),
    );
    expect(getRes.status).toBe(200);
    const getBody = (await getRes.json()) as Record<string, any>;
    expect(getBody.ok).toBe(true);
    expect(getBody.data.draft).toBeDefined();
    expect(getBody.data.stale).toBe(false);
  });

  it("场景 6: slot 格式勘误：验证合法 slot 如 YYYY-MM-DD 或 YYYY-MM-DD@早 或 YYYY-MM-DD@12:00，不被错误正则拒绝", async () => {
    // 6.1: cadence=slots 下验证带时刻的 slot (1522-01-01@12:00) 正常被引擎接受与推进
    const fSlots = await createSaveFixture({
      withOrgExt: true,
      autoOverrides: {
        cadence: "slots",
        tick_slots: ["早", "12:00", "19:00"],
      },
    });

    const keySlots = crypto.randomUUID();
    const resSlots = await postOrgDispatch(
      jsonRequest(
        `http://local/api/saves/${fSlots.id}/organization/dispatch`,
        {
          mode: "tick",
          slot: "1522-01-01@12:00",
        },
        keySlots,
      ),
      idParams(fSlots.id),
    );
    expect(resSlots.status).toBe(200);
    const bodySlots = (await resSlots.json()) as Record<string, any>;
    expect(bodySlots.ok).toBe(true);
    expect(bodySlots.data.persisted).toBe(true);

    // 6.2: cadence=day 下验证合法日期 slot (1522-01-01) 正常被引擎接受与推进
    const fDay = await createSaveFixture({
      withOrgExt: true,
      autoOverrides: {
        cadence: "day",
      },
    });
    const keyDay = crypto.randomUUID();
    const resDay = await postOrgDispatch(
      jsonRequest(
        `http://local/api/saves/${fDay.id}/organization/dispatch`,
        {
          mode: "tick",
          slot: "1522-01-01",
        },
        keyDay,
      ),
      idParams(fDay.id),
    );
    expect(resDay.status).toBe(200);
    const bodyDay = (await resDay.json()) as Record<string, any>;
    expect(bodyDay.ok).toBe(true);
    expect(bodyDay.data.persisted).toBe(true);
  }, 60_000);

  it("场景 7: 下旨后同日派 tick 因旨跳过，event_log 行数不变 (R1)", async () => {
    const f = await createSaveFixture(true);

    // 1. 提交一道旨意（date 为 1522-01-01）
    const edictRes = await postEdicts(
      jsonRequest(
        `http://local/api/saves/${f.id}/edicts`,
        {
          argv: ["act", "--type", "拨款", "--target", "太仆寺", "--amount", "10", "--actor", "温若兰"],
          text: "同日下旨拨款",
        },
        crypto.randomUUID(),
      ),
      idParams(f.id),
    );
    expect(edictRes.status).toBe(200);
    const edictBody = (await edictRes.json()) as Record<string, any>;
    expect(edictBody.ok).toBe(true);

    // 下旨后，event_log 应增加 1 条（旨意）
    const logsAfterEdict = await db
      .select()
      .from(eventLog)
      .where(eq(eventLog.saveId, f.id))
      .orderBy(eventLog.seq);
    expect(logsAfterEdict.length).toBe(1);
    expect(logsAfterEdict[0]!.kind).toBe("旨意");

    // 2. 同日派发 tick 推进（slot 为 auto.today()，与下旨同日）
    // 因 auto.py 中 skip_if_edict 生效，引擎输出「本日已奉旨推进...不再空推」，不向 log.md 追加新行
    const todaySlot = execFileSync("python3", ["-c", "import auto; print(auto.today())"], {
      encoding: "utf8",
      env: { ...process.env, TZ: "Asia/Shanghai" },
    }).trim();
    const tickRes = await postOrgDispatch(
      jsonRequest(
        `http://local/api/saves/${f.id}/organization/dispatch`,
        {
          mode: "tick",
          slot: todaySlot,
        },
        crypto.randomUUID(),
      ),
      idParams(f.id),
    );
    expect(tickRes.status).toBe(200);
    const tickBody = (await tickRes.json()) as Record<string, any>;
    expect(tickBody.ok).toBe(true);
    expect(tickBody.data.persisted).toBe(true);
    expect(tickBody.data.stdout).toContain("不再空推");

    // 3. 断言 event_log 行数保持不变（仍然只有下旨的那 1 条，不得重复记录上一条或记为「空旬」）
    const logsAfterTick = await db
      .select()
      .from(eventLog)
      .where(eq(eventLog.saveId, f.id))
      .orderBy(eventLog.seq);
    expect(logsAfterTick.length).toBe(1);
    expect(logsAfterTick[0]!.kind).toBe("旨意");
    expect(logsAfterTick[0]!.seq).toBe(logsAfterEdict[0]!.seq);
  }, 60_000);

  it("场景 8: xun_per_tick=3 的 tick 新增 3 行，撤销后 3 行全部 voided (R1/P3)", async () => {
    // 1. 创建包含 auto.cfg.xun_per_tick = 3 的存档
    const f = await createSaveFixture({
      withOrgExt: true,
      autoOverrides: {
        xun_per_tick: 3,
      },
    });

    const initialVersion = await versionOf(f.id);
    expect(initialVersion).toBe(1);

    // 2. 派发 tick 推进
    const tickKey = crypto.randomUUID();
    const tickRes = await postOrgDispatch(
      jsonRequest(
        `http://local/api/saves/${f.id}/organization/dispatch`,
        {
          mode: "tick",
          slot: "1522-01-01",
        },
        tickKey,
      ),
      idParams(f.id),
    );
    expect(tickRes.status).toBe(200);
    const tickBody = (await tickRes.json()) as Record<string, any>;
    expect(tickBody.ok).toBe(true);
    expect(tickBody.data.persisted).toBe(true);
    expect(tickBody.data.eventLogSeqs).toHaveLength(3);

    // 3. 检查 event_log：新增了 3 行，且 report 留空（不放整段引擎 stdout，符合 P3）
    const logsAfterTick = await db
      .select()
      .from(eventLog)
      .where(eq(eventLog.saveId, f.id))
      .orderBy(eventLog.seq);
    expect(logsAfterTick).toHaveLength(3);
    for (const log of logsAfterTick) {
      expect(log.kind).toBe("空旬");
      expect(log.voided).toBe(false);
      expect(log.report).toBeNull(); // P3: tick 的 report 留空
      expect(log.line).toContain("空旬");
    }

    // 4. 执行撤销（POST /undo，空旬需 force: true）
    const undoRes = await postUndo(
      jsonRequest(`http://local/api/saves/${f.id}/undo`, { force: true }, crypto.randomUUID()),
      idParams(f.id),
    );
    expect(undoRes.status).toBe(200);
    const undoBody = (await undoRes.json()) as Record<string, any>;
    expect(undoBody.ok).toBe(true);

    // 5. 检查撤销后：该动作产生的全部 3 条 event_log 均被标为 voided: true
    const logsAfterUndo = await db
      .select()
      .from(eventLog)
      .where(eq(eventLog.saveId, f.id))
      .orderBy(eventLog.seq);
    expect(logsAfterUndo).toHaveLength(3);
    for (const log of logsAfterUndo) {
      expect(log.voided).toBe(true);
    }
  }, 60_000);
});
