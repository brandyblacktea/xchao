import fs from "node:fs";
import path from "node:path";
import { PGlite } from "@electric-sql/pglite";
import { asc, eq } from "drizzle-orm";
import { drizzle, type PgliteDatabase } from "drizzle-orm/pglite";
import { migrate } from "drizzle-orm/pglite/migrator";
import { drizzle as drizzlePostgres } from "drizzle-orm/postgres-js";
import postgres from "postgres";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({ db: null as unknown, userId: "" }));

vi.mock("@/db", () => ({ getDb: () => state.db }));
vi.mock("@/lib/api", async (original) => ({
  ...(await original<typeof import("@/lib/api")>()),
  apiUser: async () => ({ user: { id: state.userId } }),
}));

import { GET as getWorkflowDrafts } from "@/app/api/saves/[id]/workflow/route";
import * as schema from "@/db/schema";
import { appUser, conversation, governanceWorkflow, meetingSummary, message, resolutionDraft, save } from "@/db/schema";
import { listWorkflowDrafts, WorkflowReadError } from "@/lib/workflow/read";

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

const clients: PGlite[] = [];
afterEach(async () => {
  for (const client of clients.splice(0)) await client.close();
});

interface Fixture {
  userA: string;
  userB: string;
  saveA: string;
  saveB: string;
  convA: string;
  convB: string;
  draftA1: string;
  draftA2: string;
}

async function createFixture(db: PgliteDatabase<typeof schema>): Promise<Fixture> {
  const [uA] = await db.insert(appUser).values({ email: "read_a@example.com" }).returning();
  const [uB] = await db.insert(appUser).values({ email: "read_b@example.com" }).returning();
  const [sA] = await db.insert(save).values({ userId: uA!.id, name: "读接口档A", rulesVersion: "v1", version: 1 }).returning();
  const [sB] = await db.insert(save).values({ userId: uB!.id, name: "读接口档B", rulesVersion: "v1", version: 1 }).returning();

  const [convA] = await db.insert(conversation).values({
    userId: uA!.id, saveId: sA!.id, kind: "direct", characterId: "c_a", characterName: "甲", status: "active", summonNo: 1,
  }).returning();
  const [convB] = await db.insert(conversation).values({
    userId: uB!.id, saveId: sB!.id, kind: "direct", characterId: "c_b", characterName: "乙", status: "active", summonNo: 1,
  }).returning();

  const [mA1] = await db.insert(message).values({
    conversationId: convA!.id, userId: uA!.id, saveId: sA!.id, role: "player", body: "第一条", seq: 1, summonNo: 1, roundNo: 1,
    idempotencyKey: "read-m-a1", status: "done",
  }).returning();
  const [mA2] = await db.insert(message).values({
    conversationId: convA!.id, userId: uA!.id, saveId: sA!.id, role: "player", body: "第二条", seq: 2, summonNo: 1, roundNo: 2,
    idempotencyKey: "read-m-a2", status: "done",
  }).returning();
  const [mB] = await db.insert(message).values({
    conversationId: convB!.id, userId: uB!.id, saveId: sB!.id, role: "player", body: "别人的", seq: 1, summonNo: 1, roundNo: 1,
    idempotencyKey: "read-m-b", status: "done",
  }).returning();

  const [dA1] = await db.insert(governanceWorkflow).values({
    saveId: sA!.id, userId: uA!.id, sourceType: "chat", sourceMessageId: mA1!.id,
    title: "早稿", oracleText: "第一条口谕", status: "draft", revision: 1,
    updatedAt: new Date("2026-11-01T00:00:00Z"),
  }).returning();
  const [dA2] = await db.insert(governanceWorkflow).values({
    saveId: sA!.id, userId: uA!.id, sourceType: "chat", sourceMessageId: mA2!.id,
    title: "晚稿", oracleText: "第二条口谕", status: "awaiting_review", revision: 3,
    updatedAt: new Date("2026-11-01T01:00:00Z"),
  }).returning();
  await db.insert(governanceWorkflow).values({
    saveId: sB!.id, userId: uB!.id, sourceType: "chat", sourceMessageId: mB!.id,
    title: "别人的稿", oracleText: "别人的口谕", status: "draft", revision: 1,
  });

  return {
    userA: uA!.id, userB: uB!.id, saveA: sA!.id, saveB: sB!.id, convA: convA!.id, convB: convB!.id,
    draftA1: dA1!.id, draftA2: dA2!.id,
  };
}

describe("口谕草稿读取接口（只读、隔离、UUID 校验、字段派生）", { timeout: 60_000 }, () => {
  let client: PGlite;
  let db: PgliteDatabase<typeof schema>;
  let fix: Fixture;

  beforeEach(async () => {
    client = new PGlite();
    clients.push(client);
    db = drizzle(client, { schema });
    state.db = db;
    await migrate(db, { migrationsFolder: "drizzle" });
    fix = await createFixture(db);
    state.userId = fix.userA;
  });

  it("只返回本会话草稿，按 updatedAt 倒序，字段齐全", async () => {
    const drafts = await listWorkflowDrafts(fix.saveA, fix.userA, fix.convA);
    expect(drafts.map((d) => d.id)).toEqual([fix.draftA2, fix.draftA1]);
    expect(drafts[0]).toMatchObject({
      title: "晚稿",
      oracleText: "第二条口谕",
      status: "awaiting_review",
      revision: 3,
      sourceMessageId: expect.any(String),
      resolutionDraftId: null,
      protocolVersion: 1,
      routeMode: null,
      routeClass: "legacy",
      proposalKind: null,
      unverified: false,
      rejectReason: null,
      executed: false,
      executedVersion: null,
    });
    expect(typeof drafts[0]!.updatedAt).toBe("string");
  });

  it("跨用户/跨存档返回 404，不泄露存在性", async () => {
    await expect(listWorkflowDrafts(fix.saveA, fix.userB, fix.convA)).rejects.toMatchObject({ status: 404 });
    await expect(listWorkflowDrafts(fix.saveB, fix.userA, fix.convA)).rejects.toMatchObject({ status: 404 });
    await expect(listWorkflowDrafts(fix.saveB, fix.userA, fix.convB)).rejects.toMatchObject({ status: 404 });
  });

  it("conversationId 非 UUID 返回 400", async () => {
    await expect(listWorkflowDrafts(fix.saveA, fix.userA, "not-a-uuid")).rejects.toBeInstanceOf(WorkflowReadError);
    const response = await getWorkflowDrafts(
      new Request(`http://local/api/saves/${fix.saveA}/workflow?conversationId=not-a-uuid`),
      { params: Promise.resolve({ id: fix.saveA }) },
    );
    expect(response.status).toBe(400);
    const body = (await response.json()) as { ok: boolean; error?: string };
    expect(body.ok).toBe(false);
    expect(body.error).toContain("UUID");
  });

  it("缺少 conversationId 返回 400；跨用户会话经路由返回 404", async () => {
    const missing = await getWorkflowDrafts(
      new Request(`http://local/api/saves/${fix.saveA}/workflow`),
      { params: Promise.resolve({ id: fix.saveA }) },
    );
    expect(missing.status).toBe(400);

    state.userId = fix.userB;
    const cross = await getWorkflowDrafts(
      new Request(`http://local/api/saves/${fix.saveA}/workflow?conversationId=${fix.convA}`),
      { params: Promise.resolve({ id: fix.saveA }) },
    );
    expect(cross.status).toBe(404);
  });

  it("路由成功时返回 ok 与 drafts；调用前后不写库", async () => {
    const before = await db.select().from(governanceWorkflow).orderBy(asc(governanceWorkflow.id));
    const response = await getWorkflowDrafts(
      new Request(`http://local/api/saves/${fix.saveA}/workflow?conversationId=${fix.convA}`),
      { params: Promise.resolve({ id: fix.saveA }) },
    );
    expect(response.status).toBe(200);
    const body = (await response.json()) as { ok: boolean; data?: { drafts: { id: string }[] } };
    expect(body.ok).toBe(true);
    expect(body.data?.drafts.map((d) => d.id)).toEqual([fix.draftA2, fix.draftA1]);
    const after = await db.select().from(governanceWorkflow).orderBy(asc(governanceWorkflow.id));
    expect(after.length).toBe(before.length);
    expect(after.map((r) => [r.id, r.revision, r.status])).toEqual(before.map((r) => [r.id, r.revision, r.status]));
  });

  it("会议来源成旨草稿返回 resolutionDraftId 字段且与决议草稿关联一致", async () => {
    const [meetingConv] = await db.insert(conversation).values({
      userId: fix.userA,
      saveId: fix.saveA,
      kind: "meeting",
      title: "文华殿议政",
      status: "active",
      orgRevision: 1,
    }).returning();
    const [sum] = await db.insert(meetingSummary).values({
      saveId: fix.saveA,
      userId: fix.userA,
      meetingId: meetingConv!.id,
    }).returning();
    const [res] = await db.insert(resolutionDraft).values({
      saveId: fix.saveA,
      userId: fix.userA,
      meetingId: meetingConv!.id,
      summaryId: sum!.id,
      candidateId: "cand-read-1",
      title: "修堤案",
      body: "修长堤五万两",
      sourceMessageIds: [],
      version: 1,
    }).returning();
    const [wf] = await db.insert(governanceWorkflow).values({
      saveId: fix.saveA,
      userId: fix.userA,
      conversationId: meetingConv!.id,
      resolutionDraftId: res!.id,
      sourceMode: "meeting_resolution",
      sourceType: "chat",
      title: "修堤成旨草稿",
      oracleText: "拨帑银五万两",
      status: "awaiting_review",
      revision: 1,
    }).returning();

    const drafts = await listWorkflowDrafts(fix.saveA, fix.userA, meetingConv!.id);
    expect(drafts).toHaveLength(1);
    expect(drafts[0]).toMatchObject({
      id: wf!.id,
      title: "修堤成旨草稿",
      status: "awaiting_review",
      sourceMode: "meeting_resolution",
      resolutionDraftId: res!.id,
    });
  });

  it("含 edict_open proposal 的草稿派生 proposalKind='edict_open'", async () => {
    const [wfOpen] = await db.insert(governanceWorkflow).values({
      saveId: fix.saveA,
      userId: fix.userA,
      conversationId: fix.convA,
      sourceType: "chat",
      sourceMode: "summon",
      summonNo: 1,
      contextFingerprint: "fp-open-1",
      title: "开海草稿",
      oracleText: "准开海通商",
      status: "draft",
      actionPayload: {
        proposal: {
          kind: "edict_open",
          plan: { title: "开海", ops: [{ op: "project", name: "市舶司", kind: "工程", tier: "中" }] },
        },
      },
    }).returning();

    const drafts = await listWorkflowDrafts(fix.saveA, fix.userA, fix.convA);
    const target = drafts.find((d) => d.id === wfOpen!.id)!;
    expect(target).toBeDefined();
    expect(target.proposalKind).toBe("edict_open");
    expect(target.unverified).toBe(false);
    expect(target.rejectReason).toBeNull();
    expect(target.executed).toBe(false);
    expect(target.executedVersion).toBeNull();
    expect(target.needsActor).toBe(true);
  });

  it("needsActor 派生：开放旨意缺 actor 为 true，补齐 actor 为 false，非开放旨意为 false", async () => {
    const [wfNeedActor] = await db.insert(governanceWorkflow).values({
      saveId: fix.saveA,
      userId: fix.userA,
      conversationId: fix.convA,
      sourceType: "chat",
      sourceMode: "summon",
      summonNo: 1,
      contextFingerprint: "fp-need-actor",
      title: "缺主办人草稿",
      oracleText: "开放口谕",
      status: "draft",
      actionPayload: {
        proposal: {
          kind: "edict_open",
          needsActor: true,
          plan: { title: "开海", ops: [{ op: "project", name: "市舶司", kind: "工程", tier: "中" }] },
        },
      },
    }).returning();

    const [wfHasActor] = await db.insert(governanceWorkflow).values({
      saveId: fix.saveA,
      userId: fix.userA,
      conversationId: fix.convA,
      sourceType: "chat",
      sourceMode: "summon",
      summonNo: 2,
      contextFingerprint: "fp-has-actor",
      title: "有主办人草稿",
      oracleText: "开放口谕2",
      status: "draft",
      actionPayload: {
        proposal: {
          kind: "edict_open",
          plan: { title: "开海", actor: "温若兰", ops: [{ op: "project", name: "市舶司", kind: "工程", tier: "中" }] },
        },
      },
    }).returning();

    const [wfAct] = await db.insert(governanceWorkflow).values({
      saveId: fix.saveA,
      userId: fix.userA,
      conversationId: fix.convA,
      sourceType: "chat",
      sourceMode: "summon",
      summonNo: 3,
      contextFingerprint: "fp-act",
      title: "非开放草稿",
      oracleText: "拨款口谕",
      status: "draft",
      actionPayload: {
        proposal: {
          kind: "edict_act",
          type: "拨款",
        },
      },
    }).returning();

    const drafts = await listWorkflowDrafts(fix.saveA, fix.userA, fix.convA);
    const dNeed = drafts.find((d) => d.id === wfNeedActor!.id)!;
    const dHas = drafts.find((d) => d.id === wfHasActor!.id)!;
    const dAct = drafts.find((d) => d.id === wfAct!.id)!;

    expect(dNeed.needsActor).toBe(true);
    expect(dHas.needsActor).toBe(false);
    expect(dAct.needsActor).toBe(false);
  });

  it("unverified 派生：proposal.unverified=true 或 actionPayload.unverified=true 均派生 unverified=true", async () => {
    const [wfUnv1] = await db.insert(governanceWorkflow).values({
      saveId: fix.saveA,
      userId: fix.userA,
      conversationId: fix.convA,
      sourceType: "chat",
      sourceMode: "summon",
      summonNo: 1,
      contextFingerprint: "fp-unv-1",
      title: "未校验草稿1",
      oracleText: "未校验口谕1",
      status: "draft",
      actionPayload: { proposal: { kind: "edict_open", unverified: true } },
    }).returning();
    const [wfUnv2] = await db.insert(governanceWorkflow).values({
      saveId: fix.saveA,
      userId: fix.userA,
      conversationId: fix.convA,
      sourceType: "chat",
      sourceMode: "summon",
      summonNo: 2,
      contextFingerprint: "fp-unv-2",
      title: "未校验草稿2",
      oracleText: "未校验口谕2",
      status: "draft",
      actionPayload: { unverified: true, proposal: { kind: "edict_open" } },
    }).returning();

    const drafts = await listWorkflowDrafts(fix.saveA, fix.userA, fix.convA);
    const d1 = drafts.find((d) => d.id === wfUnv1!.id)!;
    const d2 = drafts.find((d) => d.id === wfUnv2!.id)!;
    expect(d1.unverified).toBe(true);
    expect(d2.unverified).toBe(true);
  });

  it("起草被拒：无 proposal、有 rejectReason 或 reject_reason 时派生 proposalKind=null 且正确保留拒绝原因（含 trim）", async () => {
    const [wfRej1] = await db.insert(governanceWorkflow).values({
      saveId: fix.saveA,
      userId: fix.userA,
      conversationId: fix.convA,
      sourceType: "chat",
      sourceMode: "summon",
      summonNo: 1,
      contextFingerprint: "fp-rej-1",
      title: "被拒草稿1",
      oracleText: "被拒口谕1",
      status: "draft",
      actionPayload: { rejectReason: "此旨不可办理：spend.src 仅支持 太仓/内帑/太仓粮。" },
    }).returning();
    const [wfRej2] = await db.insert(governanceWorkflow).values({
      saveId: fix.saveA,
      userId: fix.userA,
      conversationId: fix.convA,
      sourceType: "chat",
      sourceMode: "summon",
      summonNo: 2,
      contextFingerprint: "fp-rej-2",
      title: "被拒草稿2",
      oracleText: "被拒口谕2",
      status: "draft",
      actionPayload: { reject_reason: "引擎拒绝执行：国库空虚" },
    }).returning();
    const [wfRej3] = await db.insert(governanceWorkflow).values({
      saveId: fix.saveA,
      userId: fix.userA,
      conversationId: fix.convA,
      sourceType: "chat",
      sourceMode: "summon",
      summonNo: 3,
      contextFingerprint: "fp-rej-3",
      title: "被拒草稿3",
      oracleText: "被拒口谕3",
      status: "draft",
      actionPayload: { rejectReason: "   首尾空格拒绝原因   " },
    }).returning();
    const [wfRej4] = await db.insert(governanceWorkflow).values({
      saveId: fix.saveA,
      userId: fix.userA,
      conversationId: fix.convA,
      sourceType: "chat",
      sourceMode: "summon",
      summonNo: 4,
      contextFingerprint: "fp-rej-4",
      title: "被拒草稿4",
      oracleText: "被拒口谕4",
      status: "draft",
      actionPayload: { rejectReason: "   ", reject_reason: "下划线备选原因" },
    }).returning();

    const drafts = await listWorkflowDrafts(fix.saveA, fix.userA, fix.convA);
    const d1 = drafts.find((d) => d.id === wfRej1!.id)!;
    const d2 = drafts.find((d) => d.id === wfRej2!.id)!;
    const d3 = drafts.find((d) => d.id === wfRej3!.id)!;
    const d4 = drafts.find((d) => d.id === wfRej4!.id)!;

    expect(d1.proposalKind).toBeNull();
    expect(d1.rejectReason).toBe("此旨不可办理：spend.src 仅支持 太仓/内帑/太仓粮。");

    expect(d2.proposalKind).toBeNull();
    expect(d2.rejectReason).toBe("引擎拒绝执行：国库空虚");

    expect(d3.rejectReason).toBe("首尾空格拒绝原因");
    expect(d4.rejectReason).toBe("下划线备选原因");
  });

  it("执行状态：executedVersion 非空时派生 executed=true 与数字版本，未执行时派生 executed=false 与 null", async () => {
    const [wfExec] = await db.insert(governanceWorkflow).values({
      saveId: fix.saveA,
      userId: fix.userA,
      conversationId: fix.convA,
      sourceType: "chat",
      sourceMode: "summon",
      summonNo: 1,
      contextFingerprint: "fp-exec-1",
      title: "已执行草稿",
      oracleText: "已执行口谕",
      status: "approved",
      executedVersion: 12,
      actionPayload: { proposal: { kind: "edict_open" } },
    }).returning();

    const drafts = await listWorkflowDrafts(fix.saveA, fix.userA, fix.convA);
    const target = drafts.find((d) => d.id === wfExec!.id)!;
    expect(target.executed).toBe(true);
    expect(target.executedVersion).toBe(12);
    expect(typeof target.executedVersion).toBe("number");

    // 未执行草稿
    const unexecuted = drafts.find((d) => d.id === fix.draftA1)!;
    expect(unexecuted.executed).toBe(false);
    expect(unexecuted.executedVersion).toBeNull();
  });

  it("隔离性：不同 userId 无法读取他人草稿", async () => {
    const draftsA = await listWorkflowDrafts(fix.saveA, fix.userA, fix.convA);
    expect(draftsA.every((d) => d.id !== fix.userB)).toBe(true);

    // 用户B读用户A的草稿 -> 404
    await expect(listWorkflowDrafts(fix.saveA, fix.userB, fix.convA)).rejects.toMatchObject({ status: 404 });
  });

  it("隐私保护：返回对象与路由回包绝对不含 actionPayload 键", async () => {
    const drafts = await listWorkflowDrafts(fix.saveA, fix.userA, fix.convA);
    expect(drafts.length).toBeGreaterThan(0);
    for (const d of drafts) {
      expect(Object.keys(d)).not.toContain("actionPayload");
      expect("actionPayload" in d).toBe(false);
      expect((d as unknown as Record<string, unknown>).actionPayload).toBeUndefined();
    }

    const response = await getWorkflowDrafts(
      new Request(`http://local/api/saves/${fix.saveA}/workflow?conversationId=${fix.convA}`),
      { params: Promise.resolve({ id: fix.saveA }) },
    );
    const body = (await response.json()) as { ok: boolean; data?: { drafts: Record<string, unknown>[] } };
    expect(body.ok).toBe(true);
    expect(body.data?.drafts.length).toBeGreaterThan(0);
    for (const d of body.data!.drafts) {
      expect(Object.keys(d)).not.toContain("actionPayload");
      expect("actionPayload" in d).toBe(false);
      expect(d.actionPayload).toBeUndefined();
    }
  });

  it("源码契约：read.ts 保证只读，不含 insert/update/delete/transaction/forUpdate 等写操作与行锁", () => {
    const readSource = fs.readFileSync(path.resolve(__dirname, "../src/lib/workflow/read.ts"), "utf-8");
    // 不调用 Drizzle 写方法
    expect(readSource).not.toMatch(/\.(insert|update|delete)\s*\(/);
    // 不包含裸 SQL 写语句
    expect(readSource).not.toMatch(/\b(INSERT\s+INTO|UPDATE\s+\w+\s+SET|DELETE\s+FROM)\b/i);
    // 不开事务、不加行锁
    expect(readSource).not.toMatch(/\.transaction\s*\(/);
    expect(readSource).not.toMatch(/forUpdate/i);
  });
});

describe("真实 PostgreSQL 读取与字段派生（无库显式跳过）", { timeout: 60_000 }, () => {
  it.skipIf(!pgAvailable)(
    "真实 PostgreSQL：在真实库中读出新派生字段且无 actionPayload 泄露",
    async () => {
      const sqlClient = postgres(pgUrl, { max: 2 });
      const realUserId = "00000000-0000-0000-0000-000000000088";
      const realSaveId = "c0000000-0000-0000-0000-000000000001";
      const realConvId = "c0000000-0000-0000-0000-000000000002";
      const realMsg1 = "c0000000-0000-0000-0000-000000000003";
      const realMsg2 = "c0000000-0000-0000-0000-000000000004";
      const realWf1 = "c0000000-0000-0000-0000-000000000005";
      const realWf2 = "c0000000-0000-0000-0000-000000000006";

      const originalDb = state.db;
      const originalUserId = state.userId;

      try {
        await sqlClient`DELETE FROM governance_workflow WHERE save_id = ${realSaveId}`;
        await sqlClient`DELETE FROM message WHERE conversation_id = ${realConvId}`;
        await sqlClient`DELETE FROM conversation WHERE id = ${realConvId}`;
        await sqlClient`DELETE FROM save WHERE id = ${realSaveId}`;

        await sqlClient`INSERT INTO app_user (id, email) VALUES (${realUserId}, 'realpg-read@test.local') ON CONFLICT DO NOTHING`;
        await sqlClient`INSERT INTO save (id, user_id, name, rules_version, version) VALUES (${realSaveId}, ${realUserId}, 'PG Read Save', 'test', 1)`;
        await sqlClient`INSERT INTO conversation (id, save_id, user_id, kind, character_id, character_name, status, summon_no)
          VALUES (${realConvId}, ${realSaveId}, ${realUserId}, 'direct', 'c_test', '大臣', 'active', 1)`;
        await sqlClient`INSERT INTO message (id, conversation_id, save_id, user_id, seq, summon_no, round_no, idempotency_key, role, body, status)
          VALUES (${realMsg1}, ${realConvId}, ${realSaveId}, ${realUserId}, 1, 1, 1, 'k-real-read-1', 'player', '开海通商', 'done')`;
        await sqlClient`INSERT INTO message (id, conversation_id, save_id, user_id, seq, summon_no, round_no, idempotency_key, role, body, status)
          VALUES (${realMsg2}, ${realConvId}, ${realSaveId}, ${realUserId}, 2, 1, 2, 'k-real-read-2', 'player', '加税', 'done')`;

        const payloadOpen = {
          proposal: { kind: "edict_open", unverified: true, plan: { title: "开海" } },
          heavyData: "should_not_leak",
        };
        const payloadRejected = {
          rejectReason: "此旨不可办理",
          heavyData: "should_not_leak",
        };

        await sqlClient`INSERT INTO governance_workflow (
          id, save_id, user_id, source_type, source_message_id, source_mode, title, oracle_text,
          action_payload, status, revision, executed_version, updated_at
        ) VALUES (
          ${realWf1}, ${realSaveId}, ${realUserId}, 'chat', ${realMsg1}, 'single_message', '开海草稿', '准开海通商',
          ${JSON.stringify(payloadOpen)}::jsonb, 'awaiting_review', 1, 88, NOW()
        )`;

        await sqlClient`INSERT INTO governance_workflow (
          id, save_id, user_id, source_type, source_message_id, source_mode, title, oracle_text,
          action_payload, status, revision, executed_version, updated_at
        ) VALUES (
          ${realWf2}, ${realSaveId}, ${realUserId}, 'chat', ${realMsg2}, 'single_message', '加税草稿', '加税一成',
          ${JSON.stringify(payloadRejected)}::jsonb, 'draft', 1, NULL, NOW() - INTERVAL '1 hour'
        )`;

        state.db = drizzlePostgres(sqlClient, { schema });
        state.userId = realUserId;

        const drafts = await listWorkflowDrafts(realSaveId, realUserId, realConvId);
        expect(drafts).toHaveLength(2);

        const draftOpen = drafts.find((d) => d.id === realWf1)!;
        expect(draftOpen).toBeDefined();
        expect(draftOpen.proposalKind).toBe("edict_open");
        expect(draftOpen.unverified).toBe(true);
        expect(draftOpen.rejectReason).toBeNull();
        expect(draftOpen.executed).toBe(true);
        expect(draftOpen.executedVersion).toBe(88);
        expect(draftOpen.needsActor).toBe(true);
        expect(Object.keys(draftOpen)).not.toContain("actionPayload");
        expect((draftOpen as unknown as Record<string, unknown>).actionPayload).toBeUndefined();

        const draftRejected = drafts.find((d) => d.id === realWf2)!;
        expect(draftRejected).toBeDefined();
        expect(draftRejected.proposalKind).toBeNull();
        expect(draftRejected.unverified).toBe(false);
        expect(draftRejected.rejectReason).toBe("此旨不可办理");
        expect(draftRejected.executed).toBe(false);
        expect(draftRejected.executedVersion).toBeNull();
        expect(draftRejected.needsActor).toBe(false);
        expect(Object.keys(draftRejected)).not.toContain("actionPayload");
        expect((draftRejected as unknown as Record<string, unknown>).actionPayload).toBeUndefined();
      } finally {
        state.db = originalDb;
        state.userId = originalUserId;
        await sqlClient`DELETE FROM governance_workflow WHERE save_id = ${realSaveId}`.catch(() => {});
        await sqlClient`DELETE FROM message WHERE conversation_id = ${realConvId}`.catch(() => {});
        await sqlClient`DELETE FROM conversation WHERE id = ${realConvId}`.catch(() => {});
        await sqlClient`DELETE FROM save WHERE id = ${realSaveId}`.catch(() => {});
        await sqlClient.end({ timeout: 5 }).catch(() => {});
      }
    },
    60_000,
  );
});

