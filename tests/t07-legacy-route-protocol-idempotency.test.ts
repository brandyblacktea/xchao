/**
 * #93 幂等回放 + protocol/route 复核（主理/Sol 复现：协议变更后同键不得 200 回放旧快照）。
 */
import { PGlite } from "@electric-sql/pglite";
import { eq, sql } from "drizzle-orm";
import { drizzle, type PgliteDatabase } from "drizzle-orm/pglite";
import { migrate } from "drizzle-orm/pglite/migrator";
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
vi.mock("@/ai/meta", () => ({ fetchEngineMeta: state.fetchEngineMeta }));
vi.mock("@/ai/runTask", () => ({
  runTask: state.runTask,
  routeAvailability: state.routeAvailability,
  TASK_KEYS: ["story_interpret"] as const,
}));
vi.mock("@/engine-client/client", async (original) => ({
  ...(await original<typeof import("@/engine-client/client")>()),
  callEngine: state.callEngine,
}));

import { PATCH as patchDraft } from "@/app/api/saves/[id]/workflow/[workflowId]/draft/route";
import { POST as postReview } from "@/app/api/saves/[id]/workflow/[workflowId]/review/route";
import { POST as postWithdraw } from "@/app/api/saves/[id]/workflow/[workflowId]/withdraw/route";
import { POST as postExecute } from "@/app/api/saves/[id]/workflow/[workflowId]/execute/route";
import * as schema from "@/db/schema";
import { appUser, governanceWorkflow, save } from "@/db/schema";
import { writeDir } from "@/engine-client/dir";
import { ROUTE_PROTOCOL_ERROR } from "@/lib/workflow/legacy-route-guard";

const clients: PGlite[] = [];
afterEach(async () => {
  for (const client of clients.splice(0)) await client.close();
});

function idParams(id: string, workflowId: string) {
  return { params: Promise.resolve({ id, workflowId }) };
}

function post(url: string, body: unknown, key: string): Request {
  return new Request(url, {
    method: "POST",
    headers: { "content-type": "application/json", "idempotency-key": key },
    body: JSON.stringify(body),
  });
}

function patch(url: string, body: unknown, key: string): Request {
  return new Request(url, {
    method: "PATCH",
    headers: { "content-type": "application/json", "idempotency-key": key },
    body: JSON.stringify(body),
  });
}

async function seedSave(db: PgliteDatabase<typeof schema>, userId: string) {
  const [s] = await db
    .insert(save)
    .values({ userId, name: "幂等回放档", rulesVersion: "v1", version: 1 })
    .returning();
  await db.transaction((tx) =>
    writeDir(tx, s!.id, {
      "world.json": Buffer.from(JSON.stringify({ org_ext: { revision: 0 } }), "utf8"),
    }),
  );
  return s!.id;
}

describe("legacy 协议隔离 · 幂等回放与 UPDATE CAS", () => {
  let db: PgliteDatabase<typeof schema>;
  let userId: string;
  let saveId: string;

  beforeEach(async () => {
    const client = new PGlite();
    clients.push(client);
    db = drizzle(client, { schema });
    state.db = db;
    await migrate(db, { migrationsFolder: "drizzle" });
    const [u] = await db.insert(appUser).values({ email: "idem-replay@test.local" }).returning();
    userId = u!.id;
    state.userId = userId;
    saveId = await seedSave(db, userId);
    state.callEngine.mockResolvedValue({ ok: true, persisted: true, version: 2 });
    state.fetchEngineMeta.mockResolvedValue({ rulesVersion: "v1" });
  });

  async function insertRow(
    extra: Partial<typeof governanceWorkflow.$inferInsert> = {},
  ): Promise<string> {
    const [row] = await db
      .insert(governanceWorkflow)
      .values({
        saveId,
        userId,
        sourceType: "chat",
        title: "幂等项",
        oracleText: "测试",
        actionPayload: { argv: ["act", "--type", "赏赐", "--target", "边军", "--amount", "0.1"] },
        status: "awaiting_review",
        revision: 1,
        ...extra,
      })
      .returning();
    return row!.id;
  }

  it("review reject 成功后模拟改 2/drafter，同键重放须 409 而非 200/replayed", async () => {
    const wfId = await insertRow();
    const key = "reject-once";
    const url = `http://local/api/saves/${saveId}/workflow/${wfId}/review`;

    const first = await postReview(post(url, { expectedRevision: 1, action: "reject" }, key), idParams(saveId, wfId));
    expect(first.status).toBe(200);
    const b1 = (await first.json()) as { data?: { replayed?: boolean; status?: string } };
    expect(b1.data?.replayed).toBe(false);
    expect(b1.data?.status).toBe("rejected");

    await db
      .update(governanceWorkflow)
      .set({ protocolVersion: 2, routeMode: "drafter" })
      .where(eq(governanceWorkflow.id, wfId));

    const replay = await postReview(post(url, { expectedRevision: 1, action: "reject" }, key), idParams(saveId, wfId));
    expect(replay.status).toBe(409);
    const b2 = (await replay.json()) as { data?: { errorCode?: string; replayed?: boolean } };
    expect(b2.data?.errorCode).toBe(ROUTE_PROTOCOL_ERROR.P2_ROUTE_REQUIRES_P2_ENTRY);
    expect(b2.data?.replayed).not.toBe(true);

    const [row] = await db.select().from(governanceWorkflow).where(eq(governanceWorkflow.id, wfId));
    expect(row!.protocolVersion).toBe(2);
    expect(row!.routeMode).toBe("drafter");
  });

  it("未变化 legacy 同键 review 重放仍 200 replayed:true", async () => {
    const wfId = await insertRow();
    const key = "reject-stable";
    const url = `http://local/api/saves/${saveId}/workflow/${wfId}/review`;
    const makeReq = () => post(url, { expectedRevision: 1, action: "reject" }, key);

    expect((await postReview(makeReq(), idParams(saveId, wfId))).status).toBe(200);
    const second = await postReview(makeReq(), idParams(saveId, wfId));
    expect(second.status).toBe(200);
    const body = (await second.json()) as { data?: { replayed?: boolean; status?: string } };
    expect(body.data?.replayed).toBe(true);
    expect(body.data?.status).toBe("rejected");
  });

  it("withdraw 幂等回放：协议变 P2 后同键 409", async () => {
    const wfId = await insertRow({ status: "draft", revision: 1 });
    const key = "withdraw-idem";
    const url = `http://local/api/saves/${saveId}/workflow/${wfId}/withdraw`;

    expect(
      (await postWithdraw(post(url, { expectedRevision: 1 }, key), idParams(saveId, wfId))).status,
    ).toBe(200);

    await db
      .update(governanceWorkflow)
      .set({ protocolVersion: 2, routeMode: "drafter" })
      .where(eq(governanceWorkflow.id, wfId));

    const replay = await postWithdraw(post(url, { expectedRevision: 1 }, key), idParams(saveId, wfId));
    expect(replay.status).toBe(409);
  });

  it("跨 scope 回放：存档不存在 404", async () => {
    const wfId = await insertRow();
    const fakeSave = "00000000-0000-4000-8000-000000000099";
    const res = await postReview(
      post(`http://local/api/saves/${fakeSave}/workflow/${wfId}/review`, { expectedRevision: 1, action: "reject" }, "k"),
      idParams(fakeSave, wfId),
    );
    expect(res.status).toBe(404);
  });

  it("UPDATE CAS：revision 不变仅改 protocol 时 PATCH draft 409 且 status 不变", async () => {
    const wfId = await insertRow({ status: "draft", revision: 1 });
    await db.execute(
      sql`update governance_workflow set protocol_version = 2, route_mode = 'drafter' where id = ${wfId}`,
    );

    const res = await patchDraft(
      patch(`http://local/api/saves/${saveId}/workflow/${wfId}/draft`, { expectedRevision: 1, title: "新标题" }, "patch-cas"),
      idParams(saveId, wfId),
    );
    expect(res.status).toBe(409);
    const [row] = await db.select().from(governanceWorkflow).where(eq(governanceWorkflow.id, wfId));
    expect(row!.title).toBe("幂等项");
    expect(row!.protocolVersion).toBe(2);
  });

  it("executor 回放：执行成功后改 P2，同请求重放 409 且不二次调引擎", async () => {
    const wfId = await insertRow({
      status: "approved",
      revision: 2,
      approvedPayloadFp: "placeholder",
      approvedOrgRevision: 0,
      approvedBy: "emperor",
      actionPayload: { argv: ["act", "--type", "赏赐", "--target", "边军", "--amount", "0.1"] },
    });
    // 使指纹校验通过：按库内载荷重算 fp
    const { payloadFingerprint } = await import("@/lib/api");
    const [before] = await db.select().from(governanceWorkflow).where(eq(governanceWorkflow.id, wfId));
    const fp = payloadFingerprint({
      oracleText: before!.oracleText,
      actionPayload: before!.actionPayload,
    });
    await db.update(governanceWorkflow).set({ approvedPayloadFp: fp }).where(eq(governanceWorkflow.id, wfId));

    const execUrl = `http://local/api/saves/${saveId}/workflow/${wfId}/execute`;
    const execReq = post(execUrl, { expectedRevision: 2 }, "exec-once");
    const first = await postExecute(execReq, idParams(saveId, wfId));
    if (first.status !== 200) {
      const errBody = await first.text();
      throw new Error(`execute failed ${first.status}: ${errBody}`);
    }
    expect(state.callEngine).toHaveBeenCalledTimes(1);

    await db
      .update(governanceWorkflow)
      .set({ protocolVersion: 2, routeMode: "drafter" })
      .where(eq(governanceWorkflow.id, wfId));

    state.callEngine.mockClear();
    const replay = await postExecute(execReq, idParams(saveId, wfId));
    expect(replay.status).toBe(409);
    expect(state.callEngine).not.toHaveBeenCalled();
  });

  /**
   * 双连接「读行后、UPDATE 前」并发改 protocol 需隔离真 PG 双 session + 行锁交错；
   * PGlite 单连接无法可靠模拟，端到端并发 CAS 见 scripts/check-t07-postgres-concurrency.ts（legacy 路径）。
   */
  it.todo("真 PG 双连接：legacy PATCH 与并发 protocol 变更交错（本环境未跑）");
});
