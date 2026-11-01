/**
 * T07 第二切片 · R4：执行请求指纹绑定「有效经手人 actor」。
 *
 * 契约：spec/执行契约_T07第二切片_批准后执行与撤销_2026-10-31.md §3（R4 修订）。
 * 覆盖：同 actor 回放、异 actor 409 零写、默认/显式同名、空白归一、
 * 载荷 actor 覆盖请求 actor、正式组织判定（intentType 与 ops 两条入口）、
 * 旨意类 actor 恒 null、旧格式幂等记录 409 且记录保留不重执行。
 */
import { PGlite } from "@electric-sql/pglite";
import { eq } from "drizzle-orm";
import { drizzle, type PgliteDatabase } from "drizzle-orm/pglite";
import { migrate } from "drizzle-orm/pglite/migrator";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({
  db: null as unknown,
  userId: "",
  userRole: "player" as "admin" | "player",
  runTask: vi.fn(),
  routeAvailability: vi.fn(),
  callEngine: vi.fn(),
  fetchEngineMeta: vi.fn(),
}));

vi.mock("@/db", () => ({ getDb: () => state.db }));
vi.mock("@/lib/api", async (original) => ({
  ...(await original<typeof import("@/lib/api")>()),
  apiUser: async () => ({ user: { id: state.userId, role: state.userRole } }),
}));
vi.mock("@/ai/meta", () => ({
  fetchEngineMeta: state.fetchEngineMeta,
}));
vi.mock("@/ai/runTask", () => ({
  runTask: state.runTask,
  routeAvailability: state.routeAvailability,
  TASK_KEYS: ["story_interpret", "parse", "report", "open_parse", "npc_chat"] as const,
}));
vi.mock("@/engine-client/client", async (original) => ({
  ...(await original<typeof import("@/engine-client/client")>()),
  callEngine: state.callEngine,
}));

import { POST as postExecute } from "@/app/api/saves/[id]/workflow/[workflowId]/execute/route";
import * as schema from "@/db/schema";
import {
  appUser,
  eventLog,
  governanceWorkflow,
  idempotency,
  save,
  saveFile,
} from "@/db/schema";
import { loadFiles, writeDir } from "@/engine-client/dir";
import { scopedIdempotencyKey } from "@/engine-client/run";
import { payloadFingerprint } from "@/lib/api";
import { ledgerKey } from "@/lib/org/changes/undo-ledger";
import { seedOrgExt } from "@/lib/org/seed";

const clients: PGlite[] = [];
afterEach(async () => {
  for (const client of clients.splice(0)) await client.close();
});

interface Fixture {
  userA: string;
  userB: string;
  saveA: string;
  saveB: string;
}

const ROSTER = [
  { name: "沈清漪", post: "尚宝司卿", fac: "司宝", org: "朝廷" },
  { name: "温在衡", post: "兵部尚书", fac: "文官", org: "朝廷" },
];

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

function idParams(
  id: string,
  workflowId?: string,
): { params: Promise<{ id: string; workflowId: string }> } {
  return { params: Promise.resolve({ id, workflowId: workflowId ?? "" }) };
}

function mockFiles(files: Record<string, string | object>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(files)) {
    const str = typeof v === "string" ? v : JSON.stringify(v);
    out[k] = Buffer.from(str, "utf8").toString("base64");
  }
  return out;
}

async function createFixture(db: PgliteDatabase<typeof schema>): Promise<Fixture> {
  const [uA] = await db.insert(appUser).values({ email: "r4_user_a@example.com" }).returning();
  const [uB] = await db.insert(appUser).values({ email: "r4_user_b@example.com" }).returning();
  const userA = uA!.id;
  const userB = uB!.id;

  const [sA] = await db
    .insert(save)
    .values({ userId: userA, name: "测试档A", rulesVersion: "v1.2-s0-a2f4c0c", version: 1 })
    .returning();
  const [sB] = await db
    .insert(save)
    .values({ userId: userB, name: "测试档B", rulesVersion: "v1.2-s0-a2f4c0c", version: 1 })
    .returning();
  const saveA = sA!.id;
  const saveB = sB!.id;

  // 播种 org_ext（revision 0），让组织类执行有可用的组织现状
  const { ext } = seedOrgExt(saveA, ROSTER);
  const orgWorld = {
    turn: 1,
    date: "1522-01-01",
    seed: 42,
    roster: ROSTER.map((r) => ({ name: r.name, post: r.post, fac: r.fac, org: r.org })),
    loy: { 沈清漪: [80, 80], 温在衡: [70, 70] },
    active: [],
    org_ext: ext,
  };

  await db.transaction((tx) =>
    writeDir(tx, saveA, {
      "world.json": Buffer.from(JSON.stringify(orgWorld, null, 1), "utf8"),
      "log.md": Buffer.from("# 嘉靖元年春\n- 登极改元\n", "utf8"),
    }),
  );
  await db.transaction((tx) =>
    writeDir(tx, saveB, {
      "world.json": Buffer.from(
        JSON.stringify({ turn: 1, date: "1522-01-01", seed: 42, roster: [], active: [] }, null, 1),
        "utf8",
      ),
      "log.md": Buffer.from("# 嘉靖元年春\n- 登极改元\n", "utf8"),
    }),
  );

  return { userA, userB, saveA, saveB };
}

// ── 通用辅助 ─────────────────────────────────────────────────────────

async function execute(
  fix: Fixture,
  workflowId: string,
  body: Record<string, unknown> = {},
  key?: string,
): Promise<Response> {
  return postExecute(
    jsonRequest(
      `http://local/api/saves/${fix.saveA}/workflow/${workflowId}/execute`,
      body,
      key,
    ),
    idParams(fix.saveA, workflowId),
  );
}

async function readWorld(db: PgliteDatabase<typeof schema>, saveId: string) {
  const files = await loadFiles(db as never, saveId, ["world.json"]);
  return JSON.parse(files["world.json"]!.toString("utf8")) as Record<string, any>;
}

/** 读世界快照：save.version / save_file 行数 / event_log 行数 / world 与 log 原文。 */
async function worldSnapshot(db: PgliteDatabase<typeof schema>, saveId: string) {
  const [saveRow] = await db.select().from(save).where(eq(save.id, saveId));
  const files = await db.select().from(saveFile).where(eq(saveFile.saveId, saveId));
  const events = await db.select().from(eventLog).where(eq(eventLog.saveId, saveId));
  const loaded = await loadFiles(db as never, saveId, ["world.json", "log.md"]);
  return {
    version: saveRow!.version,
    fileRows: files.length,
    eventRows: events.length,
    world: loaded["world.json"]!.toString("utf8"),
    log: loaded["log.md"]?.toString("utf8") ?? "",
  };
}

async function currentOrgRevision(
  db: PgliteDatabase<typeof schema>,
  saveId: string,
): Promise<number> {
  const world = await readWorld(db, saveId);
  return (world.org_ext?.revision as number | undefined) ?? 0;
}

/** 插入一份已批准的「组织微调」工作流（set-authority dedup_turns，走 apply 写路径）。 */
async function insertApplyWorkflow(
  db: PgliteDatabase<typeof schema>,
  fix: Fixture,
  opts: { intentType?: string; payloadActor?: string; oracleText?: string } = {},
) {
  const approvedOrgRevision = await currentOrgRevision(db, fix.saveA);
  const actionPayload: Record<string, unknown> = {
    ops: [{ op: "set-authority", field: "dedup_turns", value: 5 }],
    note: "调整查重周期",
  };
  if (opts.payloadActor !== undefined) actionPayload.actor = opts.payloadActor;
  const oracleText = opts.oracleText ?? "允微调查重周期为五旬";

  const [wf] = await db
    .insert(governanceWorkflow)
    .values({
      saveId: fix.saveA,
      userId: fix.userA,
      sourceType: "chat",
      intentType: opts.intentType ?? "oral_edict",
      title: "调整查重周期草稿",
      oracleText,
      actionPayload,
      status: "approved",
      revision: 1,
      approvedPayloadFp: payloadFingerprint({ oracleText, actionPayload }),
      approvedOrgRevision,
      approvedBy: "emperor",
    })
    .returning();
  return wf!;
}

/** 插入一份已批准的旨意类工作流（合法 act 拨款）。 */
async function insertEdictWorkflow(db: PgliteDatabase<typeof schema>, fix: Fixture) {
  const approvedOrgRevision = await currentOrgRevision(db, fix.saveA);
  const actionPayload = {
    argv: ["act", "--type", "拨款", "--target", "户部", "--amount", "1000"],
    note: "拨给户部一千两",
  };
  const oracleText = "拨给户部一千两";
  const [wf] = await db
    .insert(governanceWorkflow)
    .values({
      saveId: fix.saveA,
      userId: fix.userA,
      sourceType: "chat",
      title: "拨款户部",
      oracleText,
      actionPayload,
      status: "approved",
      revision: 1,
      approvedPayloadFp: payloadFingerprint({ oracleText, actionPayload }),
      approvedOrgRevision,
      approvedBy: "emperor",
    })
    .returning();
  return wf!;
}

describe("T07 第二切片 R4 · 执行指纹绑定有效经手人 actor", () => {
  let db: PgliteDatabase<typeof schema>;
  let fix: Fixture;

  beforeEach(async () => {
    const client = new PGlite();
    clients.push(client);
    db = drizzle(client, { schema });
    state.db = db;
    state.userRole = "player";
    state.callEngine.mockReset();
    state.runTask.mockReset();

    // 运行全量迁移（0000~0012）
    await migrate(db, { migrationsFolder: path.join(process.cwd(), "drizzle") });

    fix = await createFixture(db);
    state.userId = fix.userA;
    state.routeAvailability.mockResolvedValue("available");
    state.fetchEngineMeta.mockResolvedValue({
      rosterFacs: { 沈清漪: "司宝", 温在衡: "文官" },
      rosterDefaults: {},
      cfgSpec: [{ name: "dedup_turns", type: "int", default: 3, min: 0, max: 100 }],
    });
  });

  it("a) 组织工作流同一有效 actor 重试回放：引擎/写世界只发生一次", async () => {
    const wf = await insertApplyWorkflow(db, fix);

    const r1 = await execute(fix, wf.id, { actor: "温在衡" }, "r4-a-key");
    expect(r1.status).toBe(200);
    const b1 = (await r1.json()) as any;
    expect(b1.data.ok).toBe(true);
    expect(b1.data.replayed).toBe(false);
    // 走的是组织写路径（applyOrganizationTx 返回 kind: "change"）
    expect(b1.data.execution.kind).toBe("change");
    expect(b1.data.workflow.executedVersion).toBe(2);
    expect(b1.data.workflow.executedLedgerKey).toBe(ledgerKey(fix.saveA, 2));
    expect(b1.data.execution.logLine).toContain("据：温在衡");

    const afterFirst = await worldSnapshot(db, fix.saveA);
    expect(afterFirst.version).toBe(2);

    const r2 = await execute(fix, wf.id, { actor: "温在衡" }, "r4-a-key");
    expect(r2.status).toBe(200);
    const b2 = (await r2.json()) as any;
    expect(b2.data.replayed).toBe(true);
    expect(b2.data.workflow.executedVersion).toBe(2);

    const afterReplay = await worldSnapshot(db, fix.saveA);
    // 写世界只发生一次：版本、文件、起居注、正文全部未变
    expect(afterReplay).toEqual(afterFirst);
    expect(state.callEngine).not.toHaveBeenCalled();
  });

  it("b) 甲执行成功后乙重试：409，引擎不增、save.version/save_file/executed_version 不变、幂等记录保留", async () => {
    const wf = await insertApplyWorkflow(db, fix);

    const r1 = await execute(fix, wf.id, { actor: "温在衡" }, "r4-b-key");
    expect(r1.status).toBe(200);

    const before = await worldSnapshot(db, fix.saveA);
    const [wfBefore] = await db
      .select()
      .from(governanceWorkflow)
      .where(eq(governanceWorkflow.id, wf.id));
    expect(wfBefore!.executedVersion).toBe(2);

    // 只取本工作流执行键的那条幂等记录（同表还存 ledger/ledger-backup 等其它键）
    const execScopedKey = scopedIdempotencyKey(
      "apply",
      fix.userA,
      fix.saveA,
      `wf:${wf.id}:r1`,
    );
    const recordsBefore = await db
      .select()
      .from(idempotency)
      .where(eq(idempotency.key, execScopedKey));
    expect(recordsBefore.length).toBe(1);
    const fpBefore = (recordsBefore[0]!.response as any).fp;
    expect(typeof fpBefore).toBe("string");

    // 乙（另一个经手人）用同一工作流 + revision 重试：必须 409，零写、不回放
    const r2 = await execute(fix, wf.id, { actor: "沈清漪" }, "r4-b-key");
    expect(r2.status).toBe(409);
    const b2 = (await r2.json()) as any;
    expect(b2.ok).toBe(false);
    expect(b2.code).toBe(409);

    const after = await worldSnapshot(db, fix.saveA);
    expect(after).toEqual(before);
    expect(state.callEngine).not.toHaveBeenCalled();

    const [wfAfter] = await db
      .select()
      .from(governanceWorkflow)
      .where(eq(governanceWorkflow.id, wf.id));
    expect(wfAfter!.executedVersion).toBe(2);
    expect(wfAfter!.status).toBe("approved");
    expect(wfAfter!.executedLedgerKey).toBe(wfBefore!.executedLedgerKey);

    // 幂等记录保留：未被删除、未被新旧结果覆盖
    const recordsAfter = await db
      .select()
      .from(idempotency)
      .where(eq(idempotency.key, execScopedKey));
    expect(recordsAfter.length).toBe(1);
    // 已完成记录（新格式）：pending 不再为 true，fp 未被覆盖
    expect((recordsAfter[0]!.response as any).pending).not.toBe(true);
    expect((recordsAfter[0]!.response as any).fp).toBe(fpBefore);
  });

  it("c) 默认 actor 与显式「沈清漪」（含首尾空白）视为同一 actor 回放", async () => {
    const wf = await insertApplyWorkflow(db, fix);

    // 请求不带 actor，载荷也无 actor → 默认经手人 沈清漪
    const r1 = await execute(fix, wf.id, {}, "r4-c-key");
    expect(r1.status).toBe(200);
    const b1 = (await r1.json()) as any;
    expect(b1.data.execution.logLine).toContain("据：沈清漪");

    const afterFirst = await worldSnapshot(db, fix.saveA);

    // 显式传「 沈清漪 」（首尾空白）→ trim 后与默认值相同，回放不重写
    const r2 = await execute(fix, wf.id, { actor: " 沈清漪 " }, "r4-c-key");
    expect(r2.status).toBe(200);
    const b2 = (await r2.json()) as any;
    expect(b2.data.replayed).toBe(true);
    expect(b2.data.workflow.executedVersion).toBe(2);

    const afterReplay = await worldSnapshot(db, fix.saveA);
    expect(afterReplay).toEqual(afterFirst);
    expect(state.callEngine).not.toHaveBeenCalled();
  });

  it("d) 空白等价未提供（不再 400），载荷 actor 覆盖请求 actor", async () => {
    // d1: 载荷 actor 固定为温在衡；两个不同请求 actor 都应回放（载荷优先）
    const wfPayloadActor = await insertApplyWorkflow(db, fix, { payloadActor: "温在衡" });
    const r1 = await execute(fix, wfPayloadActor.id, { actor: "李四" }, "r4-d1-key");
    expect(r1.status).toBe(200);
    const b1 = (await r1.json()) as any;
    // 实际经手人是载荷指定的温在衡，不是请求体的李四
    expect(b1.data.execution.logLine).toContain("据：温在衡");
    const afterFirst = await worldSnapshot(db, fix.saveA);

    const r2 = await execute(fix, wfPayloadActor.id, { actor: "王五" }, "r4-d1-key");
    expect(r2.status).toBe(200);
    const b2 = (await r2.json()) as any;
    expect(b2.data.replayed).toBe(true);
    expect(await worldSnapshot(db, fix.saveA)).toEqual(afterFirst);

    // d2: 请求 actor 全为空白 → 视为未提供（不再 400），按默认经手人归一
    const wfBlank = await insertApplyWorkflow(db, fix);
    const r3 = await execute(fix, wfBlank.id, { actor: "   " }, "r4-d2-key");
    expect(r3.status).toBe(200);
    const b3 = (await r3.json()) as any;
    expect(b3.data.execution.logLine).toContain("据：沈清漪");
    const afterBlank = await worldSnapshot(db, fix.saveA);

    const r4 = await execute(fix, wfBlank.id, { actor: "沈清漪" }, "r4-d2-key");
    expect(r4.status).toBe(200);
    const b4 = (await r4.json()) as any;
    expect(b4.data.replayed).toBe(true);
    expect(await worldSnapshot(db, fix.saveA)).toEqual(afterBlank);

    // d3: actor 为非字符串仍 400，且零写
    const wfTypeError = await insertApplyWorkflow(db, fix);
    const snapshotBefore = await worldSnapshot(db, fix.saveA);
    const r5 = await execute(fix, wfTypeError.id, { actor: 123 }, "r4-d3-key");
    expect(r5.status).toBe(400);
    expect(await worldSnapshot(db, fix.saveA)).toEqual(snapshotBefore);
    const [wfTypeErrorAfter] = await db
      .select()
      .from(governanceWorkflow)
      .where(eq(governanceWorkflow.id, wfTypeError.id));
    expect(wfTypeErrorAfter!.executedVersion).toBeNull();
  });

  it("e) 正式组织判定：intentType=org_change 与仅 ops 非空都走 apply 且 actor 进指纹", async () => {
    // 两条入口分别建工作流（逐条执行，approve 的组织 revision 随现状递增）
    const cases = [
      { name: "intentType=org_change", intentType: "org_change" },
      { name: "intentType 非 org_change 但 payload.ops 非空", intentType: "oral_edict" },
    ];

    for (const c of cases) {
      const wf = await insertApplyWorkflow(db, fix, { intentType: c.intentType });

      const r1 = await execute(fix, wf.id, { actor: "温在衡" }, `r4-e-${c.intentType}-1`);
      expect(r1.status).toBe(200);
      const b1 = (await r1.json()) as any;
      // 走 applyOrganizationTx（返回 kind: "change"），不是旨意类
      expect(b1.data.execution.kind).toBe("change");
      expect(b1.data.workflow.executedVersion).not.toBeNull();

      // 不同有效 actor 重试 → 409（证明 actor 进指纹，而不是只比 revision/载荷）
      const before = await worldSnapshot(db, fix.saveA);
      const r2 = await execute(fix, wf.id, { actor: "沈清漪" }, `r4-e-${c.intentType}-1`);
      expect(r2.status).toBe(409);
      expect(await worldSnapshot(db, fix.saveA)).toEqual(before);
    }

    expect(state.callEngine).not.toHaveBeenCalled();
  });

  it("f) 旨意类 effective actor 恒 null：两次执行请求带不同 actor 仍回放（引擎只调一次）", async () => {
    const wf = await insertEdictWorkflow(db, fix);
    // 引擎回包保留 org_ext 等组织事实（否则会被只读闸拦下）
    const initialWorld = await readWorld(db, fix.saveA);

    state.callEngine.mockResolvedValueOnce({
      code: 0,
      stdout: "【旨意结算】拨款户部成功\n",
      stderr: "",
      ms: 20,
      files: mockFiles({
        "world.json": { ...initialWorld, turn: 2, date: "1522-01-11" },
        "log.md": "# 嘉靖元年春\n- 拨款户部\n",
        "backups/world-20261101120000000000-t0001.json": { turn: 1 },
      }),
    });

    const r1 = await execute(fix, wf.id, { actor: "李四" }, "r4-f-key");
    expect(r1.status).toBe(200);
    const b1 = (await r1.json()) as any;
    expect(b1.data.ok).toBe(true);
    expect(b1.data.replayed).toBe(false);
    expect(b1.data.execution.persisted).toBe(true);
    expect(state.callEngine).toHaveBeenCalledTimes(1);

    const afterFirst = await worldSnapshot(db, fix.saveA);

    // 换一个请求 actor：旨意类 actor 不进指纹 → 仍是同一执行请求，回放
    const r2 = await execute(fix, wf.id, { actor: "王五" }, "r4-f-key");
    expect(r2.status).toBe(200);
    const b2 = (await r2.json()) as any;
    expect(b2.data.replayed).toBe(true);
    expect(b2.data.workflow.executedVersion).toBe(b1.data.workflow.executedVersion);
    expect(state.callEngine).toHaveBeenCalledTimes(1); // 引擎只调一次
    expect(await worldSnapshot(db, fix.saveA)).toEqual(afterFirst);
  });

  it("g) 旧格式幂等记录兼容：409、记录保留、引擎零调用、世界零写、不重复执行", async () => {
    const wf = await insertApplyWorkflow(db, fix);

    // 按旧格式（无 effective_actor 字段）构造已完成记录：pending:false + 旧 fp
    const scopedKey = scopedIdempotencyKey(
      "apply",
      fix.userA,
      fix.saveA,
      `wf:${wf.id}:r1`,
    );
    const legacyFp = payloadFingerprint({
      saveId: fix.saveA,
      workflowId: wf.id,
      revision: 1,
      approved_payload_fp: wf.approvedPayloadFp,
      approved_org_revision: wf.approvedOrgRevision,
    });
    const newFp = payloadFingerprint({
      saveId: fix.saveA,
      workflowId: wf.id,
      revision: 1,
      approved_payload_fp: wf.approvedPayloadFp,
      approved_org_revision: wf.approvedOrgRevision,
      effective_actor: "沈清漪",
    });
    expect(legacyFp).not.toBe(newFp);

    await db.insert(idempotency).values({
      key: scopedKey,
      userId: fix.userA,
      response: {
        pending: false,
        fp: legacyFp,
        ok: true,
        replayed: false,
        workflow: { id: wf.id },
        execution: { code: 0, persisted: true, version: 2 },
      } as never,
    });

    const before = await worldSnapshot(db, fix.saveA);

    // 新代码按新指纹重试：旧记录 fp 不等 → 409，不回放、不重执行
    const res = await execute(fix, wf.id, {}, "r4-g-key");
    expect(res.status).toBe(409);
    const body = (await res.json()) as any;
    expect(body.ok).toBe(false);
    expect(body.code).toBe(409);

    // 世界零写
    expect(await worldSnapshot(db, fix.saveA)).toEqual(before);
    expect(state.callEngine).not.toHaveBeenCalled();

    const [wfAfter] = await db
      .select()
      .from(governanceWorkflow)
      .where(eq(governanceWorkflow.id, wf.id));
    expect(wfAfter!.executedVersion).toBeNull();
    expect(wfAfter!.status).toBe("approved");

    // 旧格式记录保留：仍在、pending 仍为 false、fp 未被覆盖
    const records = await db
      .select()
      .from(idempotency)
      .where(eq(idempotency.userId, fix.userA));
    expect(records.length).toBe(1);
    expect(records[0]!.key).toBe(scopedKey);
    expect((records[0]!.response as any).pending).toBe(false);
    expect((records[0]!.response as any).fp).toBe(legacyFp);
  });
});
