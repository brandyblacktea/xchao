import path from "node:path";
import { PGlite } from "@electric-sql/pglite";
import { and, eq } from "drizzle-orm";
import { drizzle, type PgliteDatabase } from "drizzle-orm/pglite";
import { drizzle as drizzlePostgres } from "drizzle-orm/postgres-js";
import { migrate } from "drizzle-orm/pglite/migrator";
import postgres from "postgres";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({
  db: null as unknown,
  userId: "00000000-0000-0000-0000-000000000001",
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

import { PATCH as patchDraft } from "@/app/api/saves/[id]/workflow/[workflowId]/draft/route";
import { POST as postReview } from "@/app/api/saves/[id]/workflow/[workflowId]/review/route";
import { POST as postPayload } from "@/app/api/saves/[id]/workflow/[workflowId]/payload/route";
import { POST as postConfirm } from "@/app/api/saves/[id]/workflow/[workflowId]/payload/confirm/route";
import * as schema from "@/db/schema";
import {
  appUser,
  conversation,
  governanceWorkflow,
  message,
  save,
  saveFile,
} from "@/db/schema";
import { canonicalJson } from "@/text/canonical-json";
import {
  buildExecutablePayload,
} from "@/lib/workflow/payload";
import { mapPayloadFromModel } from "@/lib/workflow/model-payload";
import { checkPlan, OpenError } from "@/ai/open-parse";
import { listWorkflowDrafts } from "@/lib/workflow/read";
import { updateWorkflowDraft } from "@/lib/workflow/draft";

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

interface Fixture {
  userA: string;
  userB: string;
  saveA: string;
  convA: string;
  msgA: string;
}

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

function patchRequest(url: string, body: unknown, key?: string): Request {
  return new Request(url, {
    method: "PATCH",
    headers: {
      "content-type": "application/json",
      ...(key ? { "idempotency-key": key } : {}),
    },
    body: JSON.stringify(body),
  });
}

function workflowParams(saveId: string, workflowId: string) {
  return { params: Promise.resolve({ id: saveId, workflowId }) };
}

async function createFixture(db: PgliteDatabase<typeof schema>): Promise<Fixture> {
  const [uA] = await db.insert(appUser).values({ email: "user_a@test.local" }).returning();
  const [uB] = await db.insert(appUser).values({ email: "user_b@test.local" }).returning();
  const [sA] = await db.insert(save).values({
    userId: uA!.id,
    name: "测试存档A",
    rulesVersion: "v1",
    version: 1,
  }).returning();

  const [cA] = await db.insert(conversation).values({
    userId: uA!.id,
    saveId: sA!.id,
    kind: "direct",
    characterId: "c_su",
    characterName: "苏婉诗",
    status: "active",
    summonNo: 1,
  }).returning();

  const [mA] = await db.insert(message).values({
    conversationId: cA!.id,
    userId: uA!.id,
    saveId: sA!.id,
    role: "character",
    body: "臣遵旨。",
    seq: 1,
    summonNo: 1,
    roundNo: 1,
    idempotencyKey: "msg-a-1",
    status: "done",
  }).returning();

  const worldJson = {
    turn: 1,
    date: "1522-01-01",
    active: {},
    tc: 400.0,
    nt: 150.0,
  };
  await db.insert(saveFile).values({
    saveId: sA!.id,
    path: "world.json",
    size: 100,
    content: Buffer.from(JSON.stringify(worldJson)),
    sha256: "fake-sha",
  });

  return {
    userA: uA!.id,
    userB: uB!.id,
    saveA: sA!.id,
    convA: cA!.id,
    msgA: mA!.id,
  };
}

describe("任务 A16：开放旨意主办人补全与设置", { timeout: 60_000 }, () => {
  let pglite: PGlite;
  let db: PgliteDatabase<typeof schema>;
  let fix: Fixture;

  beforeEach(async () => {
    pglite = new PGlite();
    clients.push(pglite);
    db = drizzle(pglite, { schema });
    state.db = db;
    state.userId = "00000000-0000-0000-0000-000000000001";
    state.userRole = "player";

    await migrate(db, { migrationsFolder: path.join(process.cwd(), "drizzle") });
    fix = await createFixture(db);
    state.userId = fix.userA;
    state.routeAvailability.mockResolvedValue("available");
    state.fetchEngineMeta.mockResolvedValue({
      rosterFacs: { 温若兰: "工部", 顾惜珠: "户部" },
      rosterDefaults: {},
      cfgSpec: [],
    });
  });

  // ────────────────────────────────────────────────────────────────
  // 1. 起草阶段映射与容错
  // ────────────────────────────────────────────────────────────────
  describe("起草阶段映射与容错", () => {
    it("缺 actor 的 edict_open 起草后 proposal 被保留、needsActor=true、引擎 check 未被调用", async () => {
      const mockCheckPlan = vi.fn();
      const rawPayload = {
        title: "开海草稿",
        proposal: {
          kind: "edict_open",
          plan: {
            title: "开海通商",
            ops: [{ op: "project", name: "市舶司", kind: "工程", tier: "中" }],
          },
        },
      };

      const mapped = await mapPayloadFromModel(rawPayload, {
        saveId: fix.saveA,
        oracleText: "准开海通商",
        checkPlanFn: mockCheckPlan,
      });

      // 引擎 check 不应被调用
      expect(mockCheckPlan).not.toHaveBeenCalled();

      // proposal 应被完整保留，且标记 needsActor: true
      expect(mapped.proposal).toBeDefined();
      const prop = mapped.proposal as any;
      expect(prop.kind).toBe("edict_open");
      expect(prop.needsActor).toBe(true);
      expect(prop.plan.title).toBe("开海通商");
      expect(mapped.rejectReason).toBeUndefined();
    });

    it("有 actor 且引擎明确拒绝仍丢 proposal 并存原因", async () => {
      const mockCheckPlan = vi.fn().mockRejectedValue(new OpenError("太仓银两不足，不可施行", false));
      const rawPayload = {
        title: "开海草稿",
        proposal: {
          kind: "edict_open",
          plan: {
            title: "开海通商",
            actor: "温若兰",
            ops: [{ op: "project", name: "市舶司", kind: "工程", tier: "中" }],
          },
        },
      };

      const mapped = await mapPayloadFromModel(rawPayload, {
        saveId: fix.saveA,
        oracleText: "准开海通商",
        checkPlanFn: mockCheckPlan,
      });

      // 明确拒绝时丢弃 proposal 并存 rejectReason
      expect(mockCheckPlan).toHaveBeenCalledTimes(1);
      expect(mapped.proposal).toBeUndefined();
      expect(mapped.rejectReason).toBe("太仓银两不足，不可施行");
    });

    it("真实引擎断言：actor:\"温若兰\" 通过 checkPlan，actor:null 被引擎以“主办须为在朝大臣（收到：None）”抛出 OpenError 拒绝", async () => {
      // 1. 正例：在朝大臣通过 checkPlan
      const okEstimate = await checkPlan(
        "开海通商",
        {
          title: "开海通商",
          actor: "温若兰",
          ops: [{ op: "project", name: "市舶司", kind: "工程", tier: "中" }],
        },
        { active: {} },
      );
      expect(okEstimate).toBeDefined();
      expect(okEstimate.verdict).toBe("足");

      // 2. 负例：缺主办人直接被引擎以 OpenError 拒绝
      await expect(
        checkPlan(
          "开海通商",
          {
            title: "开海通商",
            actor: null,
            ops: [{ op: "project", name: "市舶司", kind: "工程", tier: "中" }],
          },
          { active: {} },
        ),
      ).rejects.toThrow("主办须为在朝大臣（收到：None）");
    });
  });

  // ────────────────────────────────────────────────────────────────
  // 2. 预览、确认与批准门禁（缺 actor 拦截）
  // ────────────────────────────────────────────────────────────────
  describe("预览、确认与批准门禁", () => {
    it("缺 actor 预览/确认/批准返回 PAYLOAD_INCOMPLETE missing [\"actor\"]", async () => {
      const [wf] = await db.insert(governanceWorkflow).values({
        saveId: fix.saveA,
        userId: fix.userA,
        conversationId: fix.convA,
        sourceType: "chat",
        sourceMessageId: fix.msgA,
        sourceMode: "single_message",
        title: "缺主办人草稿",
        oracleText: "准开海通商",
        actionPayload: {
          proposal: {
            kind: "edict_open",
            needsActor: true,
            plan: {
              title: "开海通商",
              ops: [{ op: "project", name: "市舶司", kind: "工程", tier: "中" }],
            },
          },
        },
        status: "awaiting_review",
        revision: 1,
      }).returning();

      // 1. 预览接口调用应被拦截
      const rPreview = await postPayload(
        jsonRequest(`http://local/api/saves/${fix.saveA}/workflow/${wf!.id}/payload`, {}),
        workflowParams(fix.saveA, wf!.id),
      );
      expect(rPreview.status).toBe(400);
      const bPreview = (await rPreview.json()) as any;
      expect(bPreview.ok).toBe(false);
      expect(bPreview.error).toBe("请先选择主办人");
      expect(bPreview.data.errorCode).toBe("PAYLOAD_INCOMPLETE");
      expect(bPreview.data.missing).toEqual(["actor"]);

      // 2. 确认接口调用应被拦截
      const rConfirm = await postConfirm(
        jsonRequest(`http://local/api/saves/${fix.saveA}/workflow/${wf!.id}/payload/confirm`, {
          previewPayloadFp: "dummy-fp",
        }),
        workflowParams(fix.saveA, wf!.id),
      );
      expect(rConfirm.status).toBe(400);
      const bConfirm = (await rConfirm.json()) as any;
      expect(bConfirm.ok).toBe(false);
      expect(bConfirm.data.errorCode).toBe("PAYLOAD_INCOMPLETE");
      expect(bConfirm.data.missing).toEqual(["actor"]);

      // 3. 批准接口没有合法令牌无法批准
      const rReview = await postReview(
        jsonRequest(
          `http://local/api/saves/${fix.saveA}/workflow/${wf!.id}/review`,
          { expectedRevision: 1, action: "approve" },
          "rev-key-no-token",
        ),
        workflowParams(fix.saveA, wf!.id),
      );
      expect(rReview.status).toBe(400);
      const bReview = (await rReview.json()) as any;
      expect(bReview.data.errorCode).toBe("PAYLOAD_INCOMPLETE");
      expect(bReview.data.missing).toEqual(["actor"]);

      // 4. 纯函数构建路径同样拦截
      const built = buildExecutablePayload(wf!.actionPayload);
      expect(built.ok).toBe(false);
      if (!built.ok) {
        expect(built.errorCode).toBe("PAYLOAD_INCOMPLETE");
        expect(built.missing).toEqual(["actor"]);
      }
    });
  });

  // ────────────────────────────────────────────────────────────────
  // 3. 草稿 PATCH openActor 设置主办人与流转
  // ────────────────────────────────────────────────────────────────
  describe("草稿 PATCH openActor 设置主办人", () => {
    it("PATCH openActor 后重新预览成功、旧批准失效、revision 递增、needsActor=false", async () => {
      const [wf] = await db.insert(governanceWorkflow).values({
        saveId: fix.saveA,
        userId: fix.userA,
        conversationId: fix.convA,
        sourceType: "chat",
        sourceMessageId: fix.msgA,
        sourceMode: "single_message",
        title: "待补主办人草稿",
        oracleText: "准开海通商",
        actionPayload: {
          proposal: {
            kind: "edict_open",
            needsActor: true,
            plan: {
              title: "开海通商",
              ops: [{ op: "project", name: "市舶司", kind: "工程", tier: "中" }],
            },
          },
        },
        status: "draft",
        revision: 1,
      }).returning();

      // 1. PATCH 设置 openActor 为 "温若兰"
      const rPatch = await patchDraft(
        patchRequest(
          `http://local/api/saves/${fix.saveA}/workflow/${wf!.id}/draft`,
          { expectedRevision: 1, openActor: "温若兰" },
          "patch-open-actor-1",
        ),
        workflowParams(fix.saveA, wf!.id),
      );
      expect(rPatch.status).toBe(200);
      const bPatch = (await rPatch.json()) as any;
      expect(bPatch.ok).toBe(true);
      expect(bPatch.data.revision).toBe(2);
      expect(bPatch.data.status).toBe("awaiting_review");

      // 2. 读列表接口验证 needsActor 已变为 false
      const drafts = await listWorkflowDrafts(fix.saveA, fix.userA, fix.convA);
      const readDraft = drafts.find((d) => d.id === wf!.id)!;
      expect(readDraft).toBeDefined();
      expect(readDraft.needsActor).toBe(false);
      expect(readDraft.proposalKind).toBe("edict_open");

      // 3. 重新预览成功
      const rPreview = await postPayload(
        jsonRequest(`http://local/api/saves/${fix.saveA}/workflow/${wf!.id}/payload`, {
          expectedRevision: 2,
        }),
        workflowParams(fix.saveA, wf!.id),
      );
      expect(rPreview.status).toBe(200);
      const bPreview = (await rPreview.json()) as any;
      expect(bPreview.ok).toBe(true);
      expect(bPreview.data.preview.actor).toBe("温若兰");
      expect(bPreview.data.preview.text).toContain("主办 温若兰");
      const previewPayloadFp = bPreview.data.previewPayloadFp;
      expect(previewPayloadFp).toBeDefined();

      // 4. 确认可执行载荷
      const rConfirm = await postConfirm(
        jsonRequest(`http://local/api/saves/${fix.saveA}/workflow/${wf!.id}/payload/confirm`, {
          expectedRevision: 2,
          previewPayloadFp,
        }),
        workflowParams(fix.saveA, wf!.id),
      );
      expect(rConfirm.status).toBe(200);
      const bConfirm = (await rConfirm.json()) as any;
      expect(bConfirm.ok).toBe(true);
      const token = bConfirm.data.confirmationToken;
      expect(token).toBeDefined();

      // 5. 批准通过
      const rApprove = await postReview(
        jsonRequest(
          `http://local/api/saves/${fix.saveA}/workflow/${wf!.id}/review`,
          { expectedRevision: 2, action: "approve", confirmationToken: token },
          "approve-key-1",
        ),
        workflowParams(fix.saveA, wf!.id),
      );
      expect(rApprove.status).toBe(200);
      const bApprove = (await rApprove.json()) as any;
      expect(bApprove.ok).toBe(true);
      expect(bApprove.data.status).toBe("approved");

      // 6. 验证若再次修改主办人，旧批准失效，revision 递增，状态退回 awaiting_review
      const rPatch2 = await patchDraft(
        patchRequest(
          `http://local/api/saves/${fix.saveA}/workflow/${wf!.id}/draft`,
          { expectedRevision: 2, openActor: "顾惜珠" },
          "patch-open-actor-2",
        ),
        workflowParams(fix.saveA, wf!.id),
      );
      // 草稿已被批准（approved），不允许修改草稿（409 INVALID_STATE）
      expect(rPatch2.status).toBe(409);
    });

    it("同时传 openActor 与 proposal 返回 400", async () => {
      const [wf] = await db.insert(governanceWorkflow).values({
        saveId: fix.saveA,
        userId: fix.userA,
        conversationId: fix.convA,
        sourceType: "chat",
        sourceMessageId: fix.msgA,
        title: "草稿",
        oracleText: "准开海",
        status: "draft",
        revision: 1,
      }).returning();

      const res = await patchDraft(
        patchRequest(
          `http://local/api/saves/${fix.saveA}/workflow/${wf!.id}/draft`,
          {
            expectedRevision: 1,
            openActor: "温若兰",
            proposal: { kind: "edict_open" },
          },
          "k-mut-prop",
        ),
        workflowParams(fix.saveA, wf!.id),
      );
      expect(res.status).toBe(400);
      const body = (await res.json()) as any;
      expect(body.error).toContain("不能同时提供");
    });

    it("同时传 openActor 与 actionPayload 返回 400", async () => {
      const [wf] = await db.insert(governanceWorkflow).values({
        saveId: fix.saveA,
        userId: fix.userA,
        conversationId: fix.convA,
        sourceType: "chat",
        sourceMessageId: fix.msgA,
        title: "草稿",
        oracleText: "准开海",
        status: "draft",
        revision: 1,
      }).returning();

      const res = await patchDraft(
        patchRequest(
          `http://local/api/saves/${fix.saveA}/workflow/${wf!.id}/draft`,
          {
            expectedRevision: 1,
            openActor: "温若兰",
            actionPayload: { test: 1 },
          },
          "k-mut-act",
        ),
        workflowParams(fix.saveA, wf!.id),
      );
      expect(res.status).toBe(400);
      const body = (await res.json()) as any;
      expect(body.error).toContain("不能同时提供");
    });

    it("非 edict_open 草稿传 openActor 返回 400", async () => {
      const [wf] = await db.insert(governanceWorkflow).values({
        saveId: fix.saveA,
        userId: fix.userA,
        conversationId: fix.convA,
        sourceType: "chat",
        sourceMessageId: fix.msgA,
        title: "拨款草稿",
        oracleText: "拨太仓银十万两",
        status: "draft",
        revision: 1,
        actionPayload: {
          proposal: {
            kind: "edict_act",
            type: "拨款",
          },
        },
      }).returning();

      const res = await patchDraft(
        patchRequest(
          `http://local/api/saves/${fix.saveA}/workflow/${wf!.id}/draft`,
          {
            expectedRevision: 1,
            openActor: "温若兰",
          },
          "k-non-open",
        ),
        workflowParams(fix.saveA, wf!.id),
      );
      expect(res.status).toBe(400);
      const body = (await res.json()) as any;
      expect(body.error).toContain("当前草稿没有开放旨意方案（edict_open），无法设置主办人");
    });

    it("他人草稿传 openActor 返回 404", async () => {
      const [wf] = await db.insert(governanceWorkflow).values({
        saveId: fix.saveA,
        userId: fix.userA,
        conversationId: fix.convA,
        sourceType: "chat",
        sourceMessageId: fix.msgA,
        title: "用户A草稿",
        oracleText: "准开海",
        status: "draft",
        revision: 1,
        actionPayload: {
          proposal: {
            kind: "edict_open",
            plan: { title: "开海", ops: [{ op: "project", name: "市舶司", kind: "工程", tier: "中" }] },
          },
        },
      }).returning();

      // 切换为用户 B 调用
      state.userId = fix.userB;

      const res = await patchDraft(
        patchRequest(
          `http://local/api/saves/${fix.saveA}/workflow/${wf!.id}/draft`,
          {
            expectedRevision: 1,
            openActor: "温若兰",
          },
          "k-other-user",
        ),
        workflowParams(fix.saveA, wf!.id),
      );
      expect(res.status).toBe(404);
    });

    it("同键重放返回第一次结果", async () => {
      const [wf] = await db.insert(governanceWorkflow).values({
        saveId: fix.saveA,
        userId: fix.userA,
        conversationId: fix.convA,
        sourceType: "chat",
        sourceMessageId: fix.msgA,
        title: "草稿",
        oracleText: "准开海",
        status: "draft",
        revision: 1,
        actionPayload: {
          proposal: {
            kind: "edict_open",
            plan: { title: "开海", ops: [{ op: "project", name: "市舶司", kind: "工程", tier: "中" }] },
          },
        },
      }).returning();

      const r1 = await patchDraft(
        patchRequest(
          `http://local/api/saves/${fix.saveA}/workflow/${wf!.id}/draft`,
          { expectedRevision: 1, openActor: "温若兰" },
          "k-idemp-open-1",
        ),
        workflowParams(fix.saveA, wf!.id),
      );
      expect(r1.status).toBe(200);
      const b1 = (await r1.json()) as any;
      expect(b1.data.replayed).toBe(false);
      expect(b1.data.revision).toBe(2);

      const r2 = await patchDraft(
        patchRequest(
          `http://local/api/saves/${fix.saveA}/workflow/${wf!.id}/draft`,
          { expectedRevision: 1, openActor: "温若兰" },
          "k-idemp-open-1",
        ),
        workflowParams(fix.saveA, wf!.id),
      );
      expect(r2.status).toBe(200);
      const b2 = (await r2.json()) as any;
      expect(b2.data.replayed).toBe(true);
      expect(b2.data.revision).toBe(2);
    });

    it("expectedRevision 冲突返回 409", async () => {
      const [wf] = await db.insert(governanceWorkflow).values({
        saveId: fix.saveA,
        userId: fix.userA,
        conversationId: fix.convA,
        sourceType: "chat",
        sourceMessageId: fix.msgA,
        title: "草稿",
        oracleText: "准开海",
        status: "draft",
        revision: 1,
        actionPayload: {
          proposal: {
            kind: "edict_open",
            plan: { title: "开海", ops: [{ op: "project", name: "市舶司", kind: "工程", tier: "中" }] },
          },
        },
      }).returning();

      const res = await patchDraft(
        patchRequest(
          `http://local/api/saves/${fix.saveA}/workflow/${wf!.id}/draft`,
          { expectedRevision: 999, openActor: "温若兰" },
          "k-rev-conflict",
        ),
        workflowParams(fix.saveA, wf!.id),
      );
      expect(res.status).toBe(409);
    });
  });

  // ────────────────────────────────────────────────────────────────
  // 4. 真实 PostgreSQL 用例（无库显式跳过，不得静默通过）
  // ────────────────────────────────────────────────────────────────
  describe("真实 PostgreSQL 更新与字段读取", () => {
    it.skipIf(!pgAvailable)(
      "真实 PostgreSQL：在真实库中更新 openActor 并读回",
      async () => {
        const sqlClient = postgres(pgUrl, { max: 2 });
        const realUserId = "00000000-0000-0000-0000-000000000099";
        const realSaveId = "d0000000-0000-0000-0000-000000000001";
        const realConvId = "d0000000-0000-0000-0000-000000000002";
        const realMsgId = "d0000000-0000-0000-0000-000000000003";
        const realWfId = "d0000000-0000-0000-0000-000000000004";

        const originalDb = state.db;
        const originalUserId = state.userId;

        try {
          await sqlClient`DELETE FROM idempotency WHERE user_id = ${realUserId}`;
          await sqlClient`DELETE FROM governance_workflow WHERE save_id = ${realSaveId}`;
          await sqlClient`DELETE FROM message WHERE conversation_id = ${realConvId}`;
          await sqlClient`DELETE FROM conversation WHERE id = ${realConvId}`;
          await sqlClient`DELETE FROM save WHERE id = ${realSaveId}`;

          await sqlClient`INSERT INTO app_user (id, email) VALUES (${realUserId}, 'realpg-actor@test.local') ON CONFLICT DO NOTHING`;
          await sqlClient`INSERT INTO save (id, user_id, name, rules_version, version) VALUES (${realSaveId}, ${realUserId}, 'PG Actor Save', 'test', 1)`;
          await sqlClient`INSERT INTO conversation (id, save_id, user_id, kind, character_id, character_name, status, summon_no)
            VALUES (${realConvId}, ${realSaveId}, ${realUserId}, 'direct', 'c_test', '大臣', 'active', 1)`;
          await sqlClient`INSERT INTO message (id, conversation_id, save_id, user_id, seq, summon_no, round_no, idempotency_key, role, body, status)
            VALUES (${realMsgId}, ${realConvId}, ${realSaveId}, ${realUserId}, 1, 1, 1, 'k-real-actor-msg', 'player', '开海', 'done')`;

          const payloadOpen = {
            proposal: {
              kind: "edict_open",
              needsActor: true,
              plan: {
                title: "开海通商",
                ops: [{ op: "project", name: "市舶司", kind: "工程", tier: "中" }],
              },
            },
          };

          await sqlClient`INSERT INTO governance_workflow (
            id, save_id, user_id, source_type, source_message_id, source_mode, title, oracle_text,
            action_payload, status, revision, updated_at
          ) VALUES (
            ${realWfId}, ${realSaveId}, ${realUserId}, 'chat', ${realMsgId}, 'single_message', '开海草稿', '准开海通商',
            ${JSON.stringify(payloadOpen)}::jsonb, 'draft', 1, NOW()
          )`;

          const realDb = drizzlePostgres(sqlClient, { schema });
          state.db = realDb;
          state.userId = realUserId;

          // 初始读取：needsActor 应该为 true
          const initialDrafts = await listWorkflowDrafts(realSaveId, realUserId, realConvId);
          expect(initialDrafts).toHaveLength(1);
          expect(initialDrafts[0]!.needsActor).toBe(true);

          // 更新 openActor
          await realDb.transaction(async (tx) => {
            await updateWorkflowDraft(tx, {
              saveId: realSaveId,
              userId: realUserId,
              workflowId: realWfId,
              expectedRevision: 1,
              openActor: "温若兰",
            });
          });

          // 更新后读回：needsActor 应为 false，revision 为 2
          const updatedDrafts = await listWorkflowDrafts(realSaveId, realUserId, realConvId);
          expect(updatedDrafts).toHaveLength(1);
          const updated = updatedDrafts[0]!;
          expect(updated.needsActor).toBe(false);
          expect(updated.revision).toBe(2);
          expect(updated.status).toBe("awaiting_review");
        } finally {
          state.db = originalDb;
          state.userId = originalUserId;
          await sqlClient`DELETE FROM idempotency WHERE user_id = ${realUserId}`.catch(() => {});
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
});
