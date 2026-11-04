/**
 * T07-P2 §2.1B R01–R08：旧入口协议/route 隔离（#92 a36df74）。
 */
import { PGlite } from "@electric-sql/pglite";
import { eq } from "drizzle-orm";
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
  TASK_KEYS: ["story_interpret", "parse", "report", "open_parse", "npc_chat"] as const,
}));
vi.mock("@/engine-client/client", async (original) => ({
  ...(await original<typeof import("@/engine-client/client")>()),
  callEngine: state.callEngine,
}));

import { PATCH as patchDraft } from "@/app/api/saves/[id]/workflow/[workflowId]/draft/route";
import { POST as postPayload } from "@/app/api/saves/[id]/workflow/[workflowId]/payload/route";
import { POST as postConfirm } from "@/app/api/saves/[id]/workflow/[workflowId]/payload/confirm/route";
import { POST as postReview } from "@/app/api/saves/[id]/workflow/[workflowId]/review/route";
import { POST as postWithdraw } from "@/app/api/saves/[id]/workflow/[workflowId]/withdraw/route";
import { POST as postExecute } from "@/app/api/saves/[id]/workflow/[workflowId]/execute/route";
import * as schema from "@/db/schema";
import { appUser, governanceWorkflow, save } from "@/db/schema";
import { writeDir } from "@/engine-client/dir";
import {
  assertLegacyExecutorRoute,
  assertLegacyWorkflowRoute,
  RouteProtocolError,
  ROUTE_PROTOCOL_ERROR,
} from "@/lib/workflow/legacy-route-guard";
import { classifyWorkflowRoute } from "@/lib/workflow/route-protocol";

const clients: PGlite[] = [];
afterEach(async () => {
  for (const client of clients.splice(0)) await client.close();
});

interface Fixture {
  userA: string;
  saveA: string;
  convA: string;
}

function idParams(id: string, workflowId: string) {
  return { params: Promise.resolve({ id, workflowId }) };
}

function jsonPost(url: string, body: unknown, key?: string): Request {
  return new Request(url, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      ...(key ? { "idempotency-key": key } : {}),
    },
    body: JSON.stringify(body),
  });
}

function jsonPatch(url: string, body: unknown, key?: string): Request {
  return new Request(url, {
    method: "PATCH",
    headers: {
      "content-type": "application/json",
      ...(key ? { "idempotency-key": key } : {}),
    },
    body: JSON.stringify(body),
  });
}

async function createFixture(db: PgliteDatabase<typeof schema>): Promise<Fixture> {
  const [uA] = await db.insert(appUser).values({ email: "route-guard@example.com" }).returning();
  const [sA] = await db
    .insert(save)
    .values({ userId: uA!.id, name: "协议隔离档", rulesVersion: "v1", version: 1 })
    .returning();
  await db.transaction((tx) =>
    writeDir(tx, sA!.id, {
      "world.json": Buffer.from(JSON.stringify({ org_ext: { revision: 0 } }), "utf8"),
    }),
  );
  return { userA: uA!.id, saveA: sA!.id, convA: "00000000-0000-4000-8000-000000000001" };
}

describe("route-protocol 纯函数", () => {
  it("classifyWorkflowRoute：三类与 unknown", () => {
    expect(classifyWorkflowRoute({ protocolVersion: 1, routeMode: null })).toBe("legacy");
    expect(classifyWorkflowRoute({ protocolVersion: 2, routeMode: "drafter" })).toBe("p2_drafter");
    expect(classifyWorkflowRoute({ protocolVersion: 2, routeMode: "fast" })).toBe("p2_fast");
    expect(classifyWorkflowRoute({ protocolVersion: 2, routeMode: null })).toBe("unknown");
    expect(classifyWorkflowRoute({ protocolVersion: 1, routeMode: "drafter" })).toBe("unknown");
    expect(classifyWorkflowRoute({ protocolVersion: 3, routeMode: null })).toBe("unknown");
  });

  it("assertLegacyExecutorRoute：awaiting_seal 与误置 approved P2 drafter", () => {
    expect(() =>
      assertLegacyExecutorRoute({
        protocolVersion: 2,
        routeMode: "drafter",
        status: "approved",
      }),
    ).toThrow(RouteProtocolError);
    try {
      assertLegacyExecutorRoute({
        protocolVersion: 2,
        routeMode: "drafter",
        status: "approved",
      });
    } catch (e) {
      expect((e as RouteProtocolError).routeErrorCode).toBe(
        ROUTE_PROTOCOL_ERROR.P2_DRAFTER_NOT_EXECUTABLE,
      );
    }

    expect(() =>
      assertLegacyExecutorRoute({
        protocolVersion: 1,
        routeMode: null,
        status: "awaiting_seal",
      }),
    ).toThrow(RouteProtocolError);
  });
});

describe("旧入口协议隔离 R01–R08（PGlite）", () => {
  let db: PgliteDatabase<typeof schema>;
  let fix: Fixture;

  beforeEach(async () => {
    const client = new PGlite();
    clients.push(client);
    db = drizzle(client, { schema });
    state.db = db;
    await migrate(db, { migrationsFolder: "drizzle" });
    fix = await createFixture(db);
    state.userId = fix.userA;
    state.callEngine.mockResolvedValue({ ok: true, persisted: true, version: 2 });
    state.fetchEngineMeta.mockResolvedValue({ rulesVersion: "v1" });
  });

  async function insertWorkflow(values: Partial<typeof governanceWorkflow.$inferInsert>) {
    const [row] = await db
      .insert(governanceWorkflow)
      .values({
        saveId: fix.saveA,
        userId: fix.userA,
        sourceType: "chat",
        title: "隔离测试",
        oracleText: "测试口谕",
        actionPayload: {
          argv: ["act", "--type", "赏赐", "--target", "边军", "--amount", "0.1"],
        },
        status: "awaiting_review",
        revision: 1,
        ...values,
      })
      .returning();
    return row!;
  }

  async function snapshot(id: string) {
    const [row] = await db.select().from(governanceWorkflow).where(eq(governanceWorkflow.id, id));
    return row!;
  }

  it("R01/R02：P2 awaiting_review 旧 review approve/reject 零写", async () => {
    const row = await insertWorkflow({
      protocolVersion: 2,
      routeMode: "drafter",
      status: "awaiting_review",
    });
    const before = await snapshot(row.id);

    const rApprove = await postReview(
      jsonPost(
        `http://local/api/saves/${fix.saveA}/workflow/${row.id}/review`,
        { expectedRevision: 1, action: "approve", confirmationToken: "x".repeat(32) },
        "k-approve",
      ),
      idParams(fix.saveA, row.id),
    );
    expect(rApprove.status).toBe(409);
    const bApprove = (await rApprove.json()) as { data?: { errorCode?: string } };
    expect(bApprove.data?.errorCode).toBe(ROUTE_PROTOCOL_ERROR.P2_ROUTE_REQUIRES_P2_ENTRY);

    const rReject = await postReview(
      jsonPost(
        `http://local/api/saves/${fix.saveA}/workflow/${row.id}/review`,
        { expectedRevision: 1, action: "reject" },
        "k-reject",
      ),
      idParams(fix.saveA, row.id),
    );
    expect(rReject.status).toBe(409);

    const after = await snapshot(row.id);
    expect(after.status).toBe(before.status);
    expect(after.revision).toBe(before.revision);
    expect(after.approvedPayloadFp).toBe(before.approvedPayloadFp);
  });

  it("R03：P2 行 payload/confirm 拒绝且不签 token", async () => {
    const row = await insertWorkflow({ protocolVersion: 2, routeMode: "drafter" });
    const rPreview = await postPayload(
      jsonPost(`http://local/api/saves/${fix.saveA}/workflow/${row.id}/payload`, {}),
      idParams(fix.saveA, row.id),
    );
    expect(rPreview.status).toBe(409);

    const rConfirm = await postConfirm(
      jsonPost(`http://local/api/saves/${fix.saveA}/workflow/${row.id}/payload/confirm`, {
        previewPayloadFp: "deadbeef",
      }),
      idParams(fix.saveA, row.id),
    );
    expect(rConfirm.status).toBe(409);
    const body = (await rConfirm.json()) as { data?: { confirmationToken?: string } };
    expect(body.data?.confirmationToken).toBeUndefined();
  });

  it("R04：P2 行 draft/withdraw 零写", async () => {
    const row = await insertWorkflow({ protocolVersion: 2, routeMode: "drafter", status: "draft" });
    const before = await snapshot(row.id);

    const rPatch = await patchDraft(
      jsonPatch(
        `http://local/api/saves/${fix.saveA}/workflow/${row.id}/draft`,
        { expectedRevision: 1, title: "改标题" },
        "k-patch",
      ),
      idParams(fix.saveA, row.id),
    );
    expect(rPatch.status).toBe(409);

    const rWithdraw = await postWithdraw(
      jsonPost(
        `http://local/api/saves/${fix.saveA}/workflow/${row.id}/withdraw`,
        { expectedRevision: 1 },
        "k-withdraw",
      ),
      idParams(fix.saveA, row.id),
    );
    expect(rWithdraw.status).toBe(409);

    const after = await snapshot(row.id);
    expect(after.title).toBe(before.title);
    expect(after.status).toBe(before.status);
    expect(after.revision).toBe(before.revision);
  });

  it("R05：误置 P2 drafter approved 调 execute 不调引擎", async () => {
    const row = await insertWorkflow({
      protocolVersion: 2,
      routeMode: "drafter",
      status: "approved",
      revision: 2,
      approvedPayloadFp: "fake-fp",
      approvedOrgRevision: 0,
      approvedBy: "emperor",
    });

    const rExec = await postExecute(
      jsonPost(`http://local/api/saves/${fix.saveA}/workflow/${row.id}/execute`, {
        expectedRevision: 2,
      }),
      idParams(fix.saveA, row.id),
    );
    expect(rExec.status).toBe(409);
    const body = (await rExec.json()) as { data?: { errorCode?: string } };
    expect(body.data?.errorCode).toBe(ROUTE_PROTOCOL_ERROR.P2_DRAFTER_NOT_EXECUTABLE);
    expect(state.callEngine).not.toHaveBeenCalled();

    const after = await snapshot(row.id);
    expect(after.executedVersion).toBeNull();
  });

  it("R08：混合/未知 protocol/route 全部入口 ROUTE_PROTOCOL_UNKNOWN", async () => {
    const row = await insertWorkflow({ protocolVersion: 1, routeMode: "drafter" });
    expect(() => assertLegacyWorkflowRoute(row)).toThrow(RouteProtocolError);
    try {
      assertLegacyWorkflowRoute(row);
    } catch (e) {
      expect((e as RouteProtocolError).routeErrorCode).toBe(ROUTE_PROTOCOL_ERROR.ROUTE_PROTOCOL_UNKNOWN);
    }

    const rPreview = await postPayload(
      jsonPost(`http://local/api/saves/${fix.saveA}/workflow/${row.id}/payload`, {}),
      idParams(fix.saveA, row.id),
    );
    expect(rPreview.status).toBe(409);
  });

  it("R07：legacy protocol1 approved 仍可通过门禁（执行前预检）", () => {
    expect(() =>
      assertLegacyExecutorRoute({
        protocolVersion: 1,
        routeMode: null,
        status: "approved",
      }),
    ).not.toThrow();
  });

  it("只读 DTO routeClass 与服务端 classify 一致", async () => {
    const row = await insertWorkflow({ protocolVersion: 2, routeMode: "drafter" });
    const { routeClassificationDto } = await import("@/lib/workflow/route-protocol");
    const dto = routeClassificationDto(row);
    expect(dto.routeClass).toBe("p2_drafter");
    expect(classifyWorkflowRoute(row)).toBe(dto.routeClass);
  });
});
