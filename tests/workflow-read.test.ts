import { PGlite } from "@electric-sql/pglite";
import { asc, eq } from "drizzle-orm";
import { drizzle, type PgliteDatabase } from "drizzle-orm/pglite";
import { migrate } from "drizzle-orm/pglite/migrator";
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

describe("口谕草稿读取接口（只读、隔离、UUID 校验）", () => {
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
});
