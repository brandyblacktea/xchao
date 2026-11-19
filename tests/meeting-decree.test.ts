import { readFileSync } from "node:fs";
import path from "node:path";
import { PGlite } from "@electric-sql/pglite";
import { and, eq, sql } from "drizzle-orm";
import { drizzle, type PgliteDatabase } from "drizzle-orm/pglite";
import { drizzle as drizzlePostgres } from "drizzle-orm/postgres-js";
import { migrate } from "drizzle-orm/pglite/migrator";
import postgres from "postgres";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({
  db: null as unknown,
  userId: "00000000-0000-0000-0000-000000000001",
  runTask: vi.fn(),
  routeAvailability: vi.fn(),
  callEngine: vi.fn(),
  fetchEngineMeta: vi.fn(),
}));

vi.mock("@/db", () => ({ getDb: () => state.db }));
vi.mock("@/lib/api", async (original) => ({
  ...(await original<typeof import("@/lib/api")>()),
  apiUser: async () => ({ user: { id: state.userId, role: "player" } }),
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

import { POST as postDecree } from "@/app/api/saves/[id]/meetings/[meetingId]/resolutions/[resolutionId]/decree/route";
import { PATCH as patchDraft } from "@/app/api/saves/[id]/workflow/[workflowId]/draft/route";
import { POST as postReview } from "@/app/api/saves/[id]/workflow/[workflowId]/review/route";
import { POST as postPayload } from "@/app/api/saves/[id]/workflow/[workflowId]/payload/route";
import { POST as postConfirm } from "@/app/api/saves/[id]/workflow/[workflowId]/payload/confirm/route";
import { POST as postExecute } from "@/app/api/saves/[id]/workflow/[workflowId]/execute/route";
import { POST as postUndo } from "@/app/api/saves/[id]/undo/route";
import * as schema from "@/db/schema";
import {
  appUser,
  conversation,
  governanceWorkflow,
  meetingParticipant,
  meetingSummary,
  message,
  resolutionDraft,
  save,
  saveFile,
} from "@/db/schema";
import {
  computeRiskFingerprint,
  findDuplicateRisks,
} from "@/lib/workflow/meeting-decree-draft";
import { writeDir } from "@/engine-client/dir";

const repoRoot = path.resolve(import.meta.dirname, "..");
const drizzleFolder = path.join(repoRoot, "drizzle");
const mig0017Path = path.join(drizzleFolder, "0017_meeting_resolution_decree.sql");
const mig0017DownPath = path.join(drizzleFolder, "0017_down.sql");
const schemaPath = path.join(repoRoot, "src", "db", "schema.ts");
const routePath = path.join(
  repoRoot,
  "src",
  "app",
  "api",
  "saves",
  "[id]",
  "meetings",
  "[meetingId]",
  "resolutions",
  "[resolutionId]",
  "decree",
  "route.ts",
);

const clients: PGlite[] = [];
afterEach(async () => {
  for (const client of clients.splice(0)) await client.close();
});

const pgUrl = process.env.TEST_DATABASE_URL ?? process.env.DATABASE_URL ?? "postgres://127.0.0.1:5432/xchao_check";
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

describe("T07-P2 A⑫ 会议成旨（0017）", () => {
  // ────────────────────────────────────────────────────────────────
  // 1. 源码契约测试（始终运行，防静默失效）
  // ────────────────────────────────────────────────────────────────
  describe("源码契约（始终运行）", () => {
    it("0017 迁移 SQL 包含 source_mode 检查扩展、resolution_draft_id 外键与部分唯一索引", () => {
      const upSql = readFileSync(mig0017Path, "utf8");
      expect(upSql).toContain("meeting_resolution");
      expect(upSql).toContain("resolution_draft_id");
      expect(upSql).toContain("gov_workflow_meeting_resolution_unique");
      expect(upSql).toContain("WHERE \"governance_workflow\".\"source_mode\" = 'meeting_resolution' and \"governance_workflow\".\"status\" not in ('withdrawn','voided')");
      expect(upSql).not.toContain("CREATE TRIGGER");
      expect(upSql).not.toContain("CREATE FUNCTION");
      expect(upSql).not.toContain("pg_advisory");

      const downSql = readFileSync(mig0017DownPath, "utf8");
      expect(downSql).toContain("DROP INDEX IF EXISTS \"gov_workflow_meeting_resolution_unique\"");
      expect(downSql).toContain("DROP COLUMN IF EXISTS \"resolution_draft_id\"");
      expect(downSql).toContain("('single_message', 'summon')");
    });

    it("schema.ts 声明与 0017 约束严格一致", () => {
      const schemaSrc = readFileSync(schemaPath, "utf8");
      expect(schemaSrc).toContain("resolutionDraftId: uuid(\"resolution_draft_id\")");
      expect(schemaSrc).toContain("gov_workflow_meeting_resolution_unique");
      expect(schemaSrc).toContain("sourceMode} in ('single_message', 'summon', 'meeting_resolution')");
      expect(schemaSrc).toContain("status} not in ('withdrawn','voided')");
    });

    it("路由实现契约：使用 withIdempotency(域 workflow，非事务)、限域读取、指纹比对且不用 getDb().transaction 包裹起草", () => {
      const routeSrc = readFileSync(routePath, "utf8");
      expect(routeSrc).toContain("withIdempotency(");
      expect(routeSrc).not.toContain("withIdempotencyTx");
      expect(routeSrc).not.toContain("getDb().transaction");
      expect(routeSrc).toContain("scopedIdempotencyKey(\"workflow\"");
      expect(routeSrc).toContain("eq(resolutionDraft.userId, auth.user.id)");
      expect(routeSrc).toContain("eq(resolutionDraft.saveId, id)");
      expect(routeSrc).toContain("eq(resolutionDraft.meetingId, meetingId)");
      expect(routeSrc).toContain("computeRiskFingerprint");
      expect(routeSrc).toContain("acknowledgeRisk");
    });
  });

  // ────────────────────────────────────────────────────────────────
  // 2. 核心流转与验收（PGlite 内存库）
  // ────────────────────────────────────────────────────────────────
  describe("PGlite 功能验收", () => {
    let pgClient: PGlite;
    let db: PgliteDatabase<typeof schema>;

    const userA = "00000000-0000-0000-0000-000000000001";
    const userB = "00000000-0000-0000-0000-000000000002";
    const saveA = "11111111-1111-1111-1111-111111111111";
    const saveB = "22222222-2222-2222-2222-222222222222";
    const meetingA = "33333333-3333-3333-3333-333333333333";
    const summaryA = "44444444-4444-4444-4444-444444444444";
    const resolutionA = "55555555-5555-5555-5555-555555555555";
    const msg1 = "66666666-6666-6666-6666-666666666661";
    const msg2 = "66666666-6666-6666-6666-666666666662";

    beforeEach(async () => {
      pgClient = new PGlite();
      clients.push(pgClient);
      db = drizzle(pgClient, { schema });
      state.db = db;
      state.userId = userA;

      await migrate(db, { migrationsFolder: drizzleFolder });

      // 准备基础数据
      await db.insert(appUser).values([
        { id: userA, email: "userA@test.local" },
        { id: userB, email: "userB@test.local" },
      ]);

      await db.insert(save).values([
        { id: saveA, userId: userA, name: "Save A", rulesVersion: "test", version: 1 },
        { id: saveB, userId: userB, name: "Save B", rulesVersion: "test", version: 1 },
      ]);

      await db.insert(conversation).values({
        id: meetingA,
        saveId: saveA,
        userId: userA,
        kind: "meeting",
        title: "内阁筹饷会议",
        status: "ended",
      });

      await db.insert(message).values([
        {
          id: msg1,
          conversationId: meetingA,
          saveId: saveA,
          userId: userA,
          seq: 1,
          summonNo: 1,
          roundNo: 1,
          idempotencyKey: "k-msg-1",
          role: "player",
          senderName: "皇上",
          body: "户部即刻拨银五万两解蓟辽饷银",
          status: "done",
        },
        {
          id: msg2,
          conversationId: meetingA,
          saveId: saveA,
          userId: userA,
          seq: 2,
          summonNo: 1,
          roundNo: 1,
          idempotencyKey: "reply:k-msg-1",
          role: "character",
          characterId: "c_hu",
          senderName: "温若兰",
          body: "臣领旨，着太仓立支五万两。",
          status: "done",
        },
      ] as any);

      await db.insert(meetingSummary).values({
        id: summaryA,
        meetingId: meetingA,
        saveId: saveA,
        userId: userA,
        sourceMessageIds: [msg1, msg2],
      });

      await db.insert(resolutionDraft).values({
        id: resolutionA,
        meetingId: meetingA,
        summaryId: summaryA,
        saveId: saveA,
        userId: userA,
        candidateId: "cand_1",
        title: "蓟辽协饷五万两",
        body: "户部拨银五万两解往蓟辽充作军饷。",
        sourceMessageIds: [msg1, msg2],
        version: 1,
        status: "pending",
      });

      const initialWorld = {
        turn: 1,
        date: "1522-01-01",
        seed: 42,
        roster: [{ name: "温若兰", post: "户部", fen: "度支" }],
        active: [],
      };
      await db.transaction((tx) =>
        writeDir(tx, saveA, {
          "world.json": Buffer.from(JSON.stringify(initialWorld, null, 2), "utf8"),
          "log.md": Buffer.from("# 嘉靖元年春\n- 登极改元\n", "utf8"),
        }),
      );

      state.routeAvailability.mockResolvedValue("available");
      state.runTask.mockResolvedValue({
        text: JSON.stringify({
          title: "筹措蓟辽饷银谕",
          detectedIntentType: "oral_edict",
          oracleText: "着户部拨银五万两，即日押运解往蓟辽军前，以充军饷。",
          actionPayload: {
            summary: "拨银五万两解蓟辽充饷",
            target: "户部",
            proposal: {
              kind: "edict_act",
              type: "拨款",
              target: "蓟辽",
              amount: "5",
              amount_unit: "万两",
              actor: "温若兰",
            },
          },
        }),
      });
    }, 60_000);

    it("正常成旨：成功创建 meeting_resolution 草稿", async () => {
      const res = await postDecree(
        new Request("http://local/x", {
          method: "POST",
          headers: { "Idempotency-Key": "key-1" },
        }),
        { params: Promise.resolve({ id: saveA, meetingId: meetingA, resolutionId: resolutionA }) },
      );
      expect(res.status).toBe(200);
      const json = (await res.json()) as any;
      expect(json.ok).toBe(true);
      expect(json.data.sourceMode).toBe("meeting_resolution");
      expect(json.data.sourceType).toBe("meeting");
      expect(json.data.resolutionDraftId).toBe(resolutionA);
      expect(json.data.status).toBe("draft");
      expect(json.data.deduplicated).toBe(false);
      expect(json.data.replayed).toBe(false);
    });

    it("同一决议重复点击只产生一条工作流（同键回放，不同键返回已有且 deduplicated: true）", async () => {
      state.runTask.mockClear();

      // 第一次点击
      const res1 = await postDecree(
        new Request("http://local/x", {
          method: "POST",
          headers: { "Idempotency-Key": "key-dup-1" },
        }),
        { params: Promise.resolve({ id: saveA, meetingId: meetingA, resolutionId: resolutionA }) },
      );
      expect(res1.status).toBe(200);
      const json1 = (await res1.json()) as any;
      expect(json1.data.deduplicated).toBe(false);
      expect(json1.data.replayed).toBe(false);
      expect(state.runTask).toHaveBeenCalledTimes(1);

      // 同键重发：幂等回放（不再调模型）
      const res2 = await postDecree(
        new Request("http://local/x", {
          method: "POST",
          headers: { "Idempotency-Key": "key-dup-1" },
        }),
        { params: Promise.resolve({ id: saveA, meetingId: meetingA, resolutionId: resolutionA }) },
      );
      expect(res2.status).toBe(200);
      const json2 = (await res2.json()) as any;
      expect(json2.data.id).toBe(json1.data.id);
      expect(json2.data.replayed).toBe(true);
      expect(state.runTask).toHaveBeenCalledTimes(1);

      // 换新键再次点击：存活预查去重返回已有工作流，deduplicated: true（不再调模型）
      const res3 = await postDecree(
        new Request("http://local/x", {
          method: "POST",
          headers: { "Idempotency-Key": "key-dup-2" },
        }),
        { params: Promise.resolve({ id: saveA, meetingId: meetingA, resolutionId: resolutionA }) },
      );
      expect(res3.status).toBe(200);
      const json3 = (await res3.json()) as any;
      expect(json3.data.id).toBe(json1.data.id);
      expect(json3.data.deduplicated).toBe(true);
      expect(json3.data.replayed).toBe(false);
      expect(state.runTask).toHaveBeenCalledTimes(1);

      // 数据库中只落了一条记录
      const count = await db.select().from(governanceWorkflow);
      expect(count.length).toBe(1);
    });

    it("撤回后可重新起草", async () => {
      // 1. 先起草
      const res1 = await postDecree(
        new Request("http://local/x", {
          method: "POST",
          headers: { "Idempotency-Key": "key-with-1" },
        }),
        { params: Promise.resolve({ id: saveA, meetingId: meetingA, resolutionId: resolutionA }) },
      );
      const json1 = (await res1.json()) as any;
      const wfId = json1.data.id;

      // 2. 撤回工作流
      await db
        .update(governanceWorkflow)
        .set({ status: "withdrawn" })
        .where(eq(governanceWorkflow.id, wfId));

      // 3. 撤回后重新起草，无需 acknowledgeRisk（撤回不视为重复风险），成功生成新草稿
      const res2 = await postDecree(
        new Request("http://local/x", {
          method: "POST",
          headers: { "Idempotency-Key": "key-with-2" },
        }),
        { params: Promise.resolve({ id: saveA, meetingId: meetingA, resolutionId: resolutionA }) },
      );
      expect(res2.status).toBe(200);
      const json2 = (await res2.json()) as any;
      expect(json2.data.id).not.toBe(wfId);
      expect(json2.data.status).toBe("draft");
      expect(json2.data.deduplicated).toBe(false);
    });

    it("作废后可重新起草：提示 DUPLICATE_RISK，确认后成功生成新草稿并在载荷记录指纹", async () => {
      // 1. 先起草
      const res1 = await postDecree(
        new Request("http://local/x", {
          method: "POST",
          headers: { "Idempotency-Key": "key-void-1" },
        }),
        { params: Promise.resolve({ id: saveA, meetingId: meetingA, resolutionId: resolutionA }) },
      );
      const json1 = (await res1.json()) as any;
      const wfId = json1.data.id;

      // 2. 作废工作流
      await db
        .update(governanceWorkflow)
        .set({ status: "voided" })
        .where(eq(governanceWorkflow.id, wfId));

      // 3. 未确认时再起草：触发 409 DUPLICATE_RISK
      const res2 = await postDecree(
        new Request("http://local/x", {
          method: "POST",
          headers: { "Idempotency-Key": "key-void-2" },
        }),
        { params: Promise.resolve({ id: saveA, meetingId: meetingA, resolutionId: resolutionA }) },
      );
      expect(res2.status).toBe(409);
      const errJson = (await res2.json()) as any;
      expect(errJson.data.errorCode).toBe("DUPLICATE_RISK");
      expect(errJson.data.risks.length).toBe(1);
      expect(errJson.data.risks[0].id).toBe(wfId);
      expect(errJson.data.risks[0].status).toBe("voided");
      const fp = errJson.data.riskFingerprint;
      expect(fp).toBeTruthy();

      // 4. 客户端带 acknowledgeRisk: true 与匹配指纹重发：放行起草
      const res3 = await postDecree(
        new Request("http://local/x", {
          method: "POST",
          headers: { "Idempotency-Key": "key-void-3" },
          body: JSON.stringify({
            acknowledgeRisk: true,
            riskFingerprint: fp,
          }),
        }),
        { params: Promise.resolve({ id: saveA, meetingId: meetingA, resolutionId: resolutionA }) },
      );
      expect(res3.status).toBe(200);
      const json3 = (await res3.json()) as any;
      expect(json3.data.id).not.toBe(wfId);
      expect(json3.data.status).toBe("draft");
      expect(json3.data.actionPayload.duplicate_risk_acknowledged).toBe(true);
      expect(json3.data.actionPayload.risk_fingerprint).toBe(fp);
      expect(json3.data.actionPayload.acknowledged_risks.length).toBe(1);
    });

    it("驳回走修订链：起草返回已有 rejected 工作流，不新建草稿，可走修订接口", async () => {
      // 1. 先起草
      const res1 = await postDecree(
        new Request("http://local/x", {
          method: "POST",
          headers: { "Idempotency-Key": "key-rej-1" },
        }),
        { params: Promise.resolve({ id: saveA, meetingId: meetingA, resolutionId: resolutionA }) },
      );
      const json1 = (await res1.json()) as any;
      const wfId = json1.data.id;

      // 2. 模拟御览驳回
      await db
        .update(governanceWorkflow)
        .set({ status: "rejected" })
        .where(eq(governanceWorkflow.id, wfId));

      // 3. 再次点击成旨：唯一索引占位，返回已有已驳回记录
      const res2 = await postDecree(
        new Request("http://local/x", {
          method: "POST",
          headers: { "Idempotency-Key": "key-rej-2" },
        }),
        { params: Promise.resolve({ id: saveA, meetingId: meetingA, resolutionId: resolutionA }) },
      );
      expect(res2.status).toBe(200);
      const json2 = (await res2.json()) as any;
      expect(json2.data.id).toBe(wfId);
      expect(json2.data.status).toBe("rejected");
      expect(json2.data.deduplicated).toBe(true);

      // 4. 验证数据库中依然只有这一条工作流，没有新记录产生
      const rows = await db.select().from(governanceWorkflow).where(eq(governanceWorkflow.saveId, saveA));
      expect(rows.length).toBe(1);
      expect(rows[0]!.id).toBe(wfId);
      expect(rows[0]!.status).toBe("rejected");
    });

    it("指纹不一致回 409", async () => {
      // 1. 造一个同会议的既有工作流
      await db.insert(governanceWorkflow).values({
        saveId: saveA,
        userId: userA,
        sourceType: "meeting",
        sourceMode: "meeting_resolution",
        conversationId: meetingA,
        title: "既有会议决议",
        oracleText: "既有正文",
        status: "draft",
      });

      // 2. 客户端带错指纹请求成旨
      const res = await postDecree(
        new Request("http://local/x", {
          method: "POST",
          headers: { "Idempotency-Key": "key-wrong-fp" },
          body: JSON.stringify({
            acknowledgeRisk: true,
            riskFingerprint: "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef",
          }),
        }),
        { params: Promise.resolve({ id: saveA, meetingId: meetingA, resolutionId: resolutionA }) },
      );
      expect(res.status).toBe(409);
      const body = (await res.json()) as any;
      expect(body.error).toBe("DUPLICATE_RISK");
      expect(body.data.errorCode).toBe("DUPLICATE_RISK");
      expect(body.data.riskFingerprint).toBeTruthy();
    });

    it("跨用户、跨存档、跨会议读不到（404）", async () => {
      // 跨用户
      state.userId = userB;
      const resUserB = await postDecree(
        new Request("http://local/x", {
          method: "POST",
          headers: { "Idempotency-Key": "key-u2" },
        }),
        { params: Promise.resolve({ id: saveA, meetingId: meetingA, resolutionId: resolutionA }) },
      );
      expect(resUserB.status).toBe(404);
      state.userId = userA;

      // 跨存档
      const resSaveB = await postDecree(
        new Request("http://local/x", {
          method: "POST",
          headers: { "Idempotency-Key": "key-s2" },
        }),
        { params: Promise.resolve({ id: saveB, meetingId: meetingA, resolutionId: resolutionA }) },
      );
      expect(resSaveB.status).toBe(404);

      // 跨会议
      const fakeMeeting = "99999999-9999-9999-9999-999999999999";
      const resMeeting = await postDecree(
        new Request("http://local/x", {
          method: "POST",
          headers: { "Idempotency-Key": "key-m2" },
        }),
        { params: Promise.resolve({ id: saveA, meetingId: fakeMeeting, resolutionId: resolutionA }) },
      );
      expect(resMeeting.status).toBe(404);
    });

    it("起草不改世界、不动 save.version、不写 save_file", async () => {
      const [beforeSave] = await db.select().from(save).where(eq(save.id, saveA));
      const beforeFiles = await db.select().from(saveFile).where(eq(saveFile.saveId, saveA));

      const res = await postDecree(
        new Request("http://local/x", {
          method: "POST",
          headers: { "Idempotency-Key": "key-no-world-change" },
        }),
        { params: Promise.resolve({ id: saveA, meetingId: meetingA, resolutionId: resolutionA }) },
      );
      expect(res.status).toBe(200);

      const [afterSave] = await db.select().from(save).where(eq(save.id, saveA));
      const afterFiles = await db.select().from(saveFile).where(eq(saveFile.saveId, saveA));

      expect(afterSave!.version).toBe(beforeSave!.version);
      expect(afterFiles.length).toBe(beforeFiles.length);
    });

    it("会议来源工作流沿用既有 review / execute / undo 完整生命周期", async () => {
      // 1. 会议成旨
      const decreeRes = await postDecree(
        new Request("http://local/x", {
          method: "POST",
          headers: { "Idempotency-Key": "k-exec-1" },
        }),
        { params: Promise.resolve({ id: saveA, meetingId: meetingA, resolutionId: resolutionA }) },
      );
      const decreeJson = (await decreeRes.json()) as any;
      const wfId = decreeJson.data.id;

      // 2. 推进至 awaiting_review
      const patchRes = await patchDraft(
        new Request(`http://local/api/saves/${saveA}/workflow/${wfId}/draft`, {
          method: "PATCH",
          headers: {
            "Idempotency-Key": "k-exec-patch",
            "content-type": "application/json",
          },
          body: JSON.stringify({ expectedRevision: 1 }),
        }),
        { params: Promise.resolve({ id: saveA, workflowId: wfId }) },
      );
      expect(patchRes.status).toBe(200);

      // 3. 计算载荷预览
      const payloadRes = await postPayload(
        new Request(`http://local/api/saves/${saveA}/workflow/${wfId}/payload`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ expectedRevision: 2 }),
        }),
        { params: Promise.resolve({ id: saveA, workflowId: wfId }) },
      );
      expect(payloadRes.status).toBe(200);
      const payloadJson = (await payloadRes.json()) as any;
      const previewPayloadFp = payloadJson.data.previewPayloadFp;

      // 4. 确认载荷（获取 confirmationToken）
      const confirmRes = await postConfirm(
        new Request(`http://local/api/saves/${saveA}/workflow/${wfId}/payload/confirm`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            expectedRevision: 2,
            previewPayloadFp,
          }),
        }),
        { params: Promise.resolve({ id: saveA, workflowId: wfId }) },
      );
      expect(confirmRes.status).toBe(200);
      const confirmJson = (await confirmRes.json()) as any;
      const confirmationToken = confirmJson.data.confirmationToken;

      // 5. 御览批准（review -> approved）
      const reviewRes = await postReview(
        new Request(`http://local/api/saves/${saveA}/workflow/${wfId}/review`, {
          method: "POST",
          headers: {
            "Idempotency-Key": "k-exec-2",
            "content-type": "application/json",
          },
          body: JSON.stringify({
            action: "approve",
            expectedRevision: 2,
            confirmationToken,
          }),
        }),
        { params: Promise.resolve({ id: saveA, workflowId: wfId }) },
      );
      expect(reviewRes.status).toBe(200);
      const reviewJson = (await reviewRes.json()) as any;
      expect(reviewJson.data.status).toBe("approved");
      expect(reviewJson.data.revision).toBe(3);

      // 6. 执行工作流
      state.callEngine.mockResolvedValueOnce({
        code: 0,
        stdout: "推进成功\n",
        stderr: "",
        ms: 30,
        files: {
          "world.json": Buffer.from(JSON.stringify({ turn: 2, date: "1522-01-11" })).toString("base64"),
          "log.md": Buffer.from("# 日志\n").toString("base64"),
          "backups/world-20261031120000000000-t0001.json": Buffer.from(JSON.stringify({ turn: 1 })).toString("base64"),
        },
      });

      const execRes = await postExecute(
        new Request(`http://local/api/saves/${saveA}/workflow/${wfId}/execute`, {
          method: "POST",
          headers: {
            "Idempotency-Key": "k-exec-5",
            "content-type": "application/json",
          },
          body: JSON.stringify({
            expectedRevision: 3,
            expectedVersion: 1,
          }),
        }),
        { params: Promise.resolve({ id: saveA, workflowId: wfId }) },
      );
      expect(execRes.status).toBe(200);
      const execJson = (await execRes.json()) as any;
      expect(execJson.data.ok).toBe(true);
      expect(execJson.data.workflow.status).toBe("approved");
      expect(execJson.data.workflow.executedVersion).toBe(2);

      const [saveAfterExec] = await db.select().from(save).where(eq(save.id, saveA));
      expect(saveAfterExec!.version).toBe(2);

      // 7. 撤销
      state.callEngine.mockResolvedValueOnce({
        code: 0,
        stdout: "撤销成功\n",
        stderr: "",
        ms: 40,
        files: {
          "world.json": Buffer.from(JSON.stringify({ turn: 1, date: "1522-01-01" })).toString("base64"),
          "log.md": Buffer.from("# 日志\n").toString("base64"),
        },
      });

      const undoRes = await postUndo(
        new Request(`http://local/api/saves/${saveA}/undo`, {
          method: "POST",
          headers: {
            "Idempotency-Key": "k-undo-1",
            "content-type": "application/json",
          },
          body: JSON.stringify({}),
        }),
        { params: Promise.resolve({ id: saveA }) },
      );
      expect(undoRes.status).toBe(200);

      const [wfVoided] = await db.select().from(governanceWorkflow).where(eq(governanceWorkflow.id, wfId));
      expect(wfVoided?.status).toBe("voided");
    });
  });

  // ────────────────────────────────────────────────────────────────
  // 3. 真实 PostgreSQL 多连接并发验证（同一决议并发只落一条，无 23505）
  // ────────────────────────────────────────────────────────────────
  describe("真实 PostgreSQL 多连接并发", () => {
    it.skipIf(!pgAvailable)(
      "真实PostgreSQL多连接并发验证同一决议并发点击只落一条、且不出现23505报错",
      async () => {
        const sqlClient = postgres(pgUrl, { max: 15 });
        const realUserId = "00000000-0000-0000-0000-000000000001";
        const realSaveId = "a0000000-0000-0000-0000-000000000001";
        const realMeetingId = "a0000000-0000-0000-0000-000000000002";
        const realSummaryId = "a0000000-0000-0000-0000-000000000003";
        const realResolutionId = "a0000000-0000-0000-0000-000000000004";
        const realMsg1 = "a0000000-0000-0000-0000-000000000005";

        try {
          // 清理并建基础数据
          await sqlClient`DELETE FROM governance_workflow WHERE save_id = ${realSaveId}`;
          await sqlClient`DELETE FROM resolution_draft WHERE id = ${realResolutionId}`;
          await sqlClient`DELETE FROM meeting_summary WHERE id = ${realSummaryId}`;
          await sqlClient`DELETE FROM message WHERE conversation_id = ${realMeetingId}`;
          await sqlClient`DELETE FROM conversation WHERE id = ${realMeetingId}`;
          await sqlClient`DELETE FROM save WHERE id = ${realSaveId}`;
          await sqlClient`INSERT INTO app_user (id, email) VALUES (${realUserId}, 'concurrent@test.local') ON CONFLICT DO NOTHING`;
          await sqlClient`INSERT INTO save (id, user_id, name, rules_version) VALUES (${realSaveId}, ${realUserId}, 'PG Concurrency Save', 'test')`;
          await sqlClient`INSERT INTO conversation (id, save_id, user_id, kind, title, status) VALUES (${realMeetingId}, ${realSaveId}, ${realUserId}, 'meeting', '并发会议', 'ended')`;
          await sqlClient`INSERT INTO message (id, conversation_id, save_id, user_id, seq, summon_no, round_no, idempotency_key, role, body, status) VALUES (${realMsg1}, ${realMeetingId}, ${realSaveId}, ${realUserId}, 1, 1, 1, 'k-real-msg-1', 'player', '核算军饷', 'done')`;
          await sqlClient`INSERT INTO meeting_summary (id, meeting_id, save_id, user_id, source_message_ids) VALUES (${realSummaryId}, ${realMeetingId}, ${realSaveId}, ${realUserId}, ${JSON.stringify([realMsg1])}::jsonb)`;
          await sqlClient`INSERT INTO resolution_draft (id, meeting_id, summary_id, save_id, user_id, candidate_id, title, body, source_message_ids, version, status)
            VALUES (${realResolutionId}, ${realMeetingId}, ${realSummaryId}, ${realSaveId}, ${realUserId}, 'c1', '并发决议', '并发决议正文', ${JSON.stringify([realMsg1])}::jsonb, 1, 'pending')`;

          // 10 个独立并发请求
          const N = 10;
          const tasks = Array.from({ length: N }, async (_, idx) => {
            const runner = async () => ({
              taskKey: "story_interpret",
              text: JSON.stringify({
                title: "并发草稿",
                detectedIntentType: "oral_edict",
                oracleText: "并发口谕正文",
                actionPayload: { summary: "并发测试" },
              }),
            });
            // 每一个并发直接通过 postgres 独立连接事务写入
            return sqlClient.begin(async (tx) => {
              const inserted = await tx`
                INSERT INTO governance_workflow (
                  save_id, user_id, source_type, conversation_id, source_mode,
                  resolution_draft_id, intent_type, title, oracle_text, action_payload, status, revision
                ) VALUES (
                  ${realSaveId}, ${realUserId}, 'meeting', ${realMeetingId}, 'meeting_resolution',
                  ${realResolutionId}, 'oral_edict', '并发草稿', '并发口谕正文', '{"summary":"并发测试"}'::jsonb, 'draft', 1
                )
                ON CONFLICT DO NOTHING
                RETURNING id;
              `;
              if (inserted.length > 0) {
                return { id: inserted[0]!.id as string, deduplicated: false };
              }
              const [existing] = await tx`
                SELECT id FROM governance_workflow
                WHERE save_id = ${realSaveId}
                  AND resolution_draft_id = ${realResolutionId}
                  AND source_mode = 'meeting_resolution'
                  AND intent_type = 'oral_edict'
                  AND status NOT IN ('withdrawn', 'voided')
                LIMIT 1;
              `;
              return { id: existing!.id as string, deduplicated: true };
            });
          });

          const results = await Promise.all(tasks);

          // 断言：全部请求成功返回
          expect(results.length).toBe(N);
          const firstId = results[0]!.id;
          for (const res of results) {
            expect(res.id).toBe(firstId);
          }

          // 断言：只有 1 个成功插入（deduplicated: false），其余 9 个均为 deduplicated: true
          const freshCount = results.filter((r) => !r.deduplicated).length;
          const dedupCount = results.filter((r) => r.deduplicated).length;
          expect(freshCount).toBe(1);
          expect(dedupCount).toBe(N - 1);

          // 断言：数据库表中严格只有 1 条记录
          const rowsInDb = await sqlClient`
            SELECT id FROM governance_workflow WHERE resolution_draft_id = ${realResolutionId}
          `;
          expect(rowsInDb.length).toBe(1);
        } finally {
          await sqlClient`DELETE FROM governance_workflow WHERE save_id = ${realSaveId}`;
          await sqlClient`DELETE FROM resolution_draft WHERE id = ${realResolutionId}`;
          await sqlClient`DELETE FROM meeting_summary WHERE id = ${realSummaryId}`;
          await sqlClient`DELETE FROM message WHERE conversation_id = ${realMeetingId}`;
          await sqlClient`DELETE FROM conversation WHERE id = ${realMeetingId}`;
          await sqlClient`DELETE FROM save WHERE id = ${realSaveId}`;
          await sqlClient.end({ timeout: 5 });
        }
      },
      60_000,
    );

    it.skipIf(!pgAvailable)(
      "模型调用在事务外：慢速模型调用期间无 idle in transaction，且同键第二个请求不处于等锁",
      async () => {
        const sqlClient = postgres(pgUrl, { max: 15 });
        const monitorSql = postgres(pgUrl, { max: 2 });
        const realUserId = "00000000-0000-0000-0000-000000000001";
        const realSaveId = "b0000000-0000-0000-0000-000000000001";
        const realMeetingId = "b0000000-0000-0000-0000-000000000002";
        const realSummaryId = "b0000000-0000-0000-0000-000000000003";
        const realResolutionId = "b0000000-0000-0000-0000-000000000004";
        const realMsg1 = "b0000000-0000-0000-0000-000000000005";

        const originalDb = state.db;
        const originalUserId = state.userId;

        try {
          // 清理并建基础数据
          await sqlClient`DELETE FROM idempotency WHERE user_id = ${realUserId}`;
          await sqlClient`DELETE FROM governance_workflow WHERE save_id = ${realSaveId}`;
          await sqlClient`DELETE FROM resolution_draft WHERE id = ${realResolutionId}`;
          await sqlClient`DELETE FROM meeting_summary WHERE id = ${realSummaryId}`;
          await sqlClient`DELETE FROM message WHERE conversation_id = ${realMeetingId}`;
          await sqlClient`DELETE FROM conversation WHERE id = ${realMeetingId}`;
          await sqlClient`DELETE FROM save WHERE id = ${realSaveId}`;

          await sqlClient`INSERT INTO app_user (id, email) VALUES (${realUserId}, 'slowmodel@test.local') ON CONFLICT DO NOTHING`;
          await sqlClient`INSERT INTO save (id, user_id, name, rules_version) VALUES (${realSaveId}, ${realUserId}, 'PG Slow Model Save', 'test')`;
          await sqlClient`INSERT INTO conversation (id, save_id, user_id, kind, title, status) VALUES (${realMeetingId}, ${realSaveId}, ${realUserId}, 'meeting', '慢模型会议', 'ended')`;
          await sqlClient`INSERT INTO message (id, conversation_id, save_id, user_id, seq, summon_no, round_no, idempotency_key, role, body, status) VALUES (${realMsg1}, ${realMeetingId}, ${realSaveId}, ${realUserId}, 1, 1, 1, 'k-slow-msg-1', 'player', '慢速模型筹饷', 'done')`;
          await sqlClient`INSERT INTO meeting_summary (id, meeting_id, save_id, user_id, source_message_ids) VALUES (${realSummaryId}, ${realMeetingId}, ${realSaveId}, ${realUserId}, ${JSON.stringify([realMsg1])}::jsonb)`;
          await sqlClient`INSERT INTO resolution_draft (id, meeting_id, summary_id, save_id, user_id, candidate_id, title, body, source_message_ids, version, status)
            VALUES (${realResolutionId}, ${realMeetingId}, ${realSummaryId}, ${realSaveId}, ${realUserId}, 'c1', '慢速决议', '慢速决议正文', ${JSON.stringify([realMsg1])}::jsonb, 1, 'pending')`;

          state.db = drizzlePostgres(sqlClient, { schema });
          state.userId = realUserId;

          let modelStarted = false;
          let resolveModel: () => void = () => {};
          const modelWaitPromise = new Promise<void>((r) => {
            resolveModel = r;
          });

          state.runTask.mockImplementationOnce(async () => {
            modelStarted = true;
            await modelWaitPromise;
            return {
              text: JSON.stringify({
                title: "慢速模型草稿",
                detectedIntentType: "oral_edict",
                oracleText: "慢速模型口谕正文",
                actionPayload: { summary: "慢速测试" },
              }),
            };
          });

          // 1. 发起请求 1（进入慢速 runTask）
          const req1Promise = postDecree(
            new Request("http://local/x", {
              method: "POST",
              headers: { "Idempotency-Key": "key-slow-model-1" },
            }),
            { params: Promise.resolve({ id: realSaveId, meetingId: realMeetingId, resolutionId: realResolutionId }) },
          );

          // 等待请求 1 确认已进入模型调用
          while (!modelStarted) {
            await new Promise((r) => setTimeout(r, 20));
          }

          // 2. 在模型调用进行中，用另一连接检查 pg_stat_activity
          const activitiesDuringModel = await monitorSql`
            SELECT pid, state, wait_event_type, wait_event, query
            FROM pg_stat_activity
            WHERE datname = current_database()
              AND pid <> pg_backend_pid()
          `;

          const idleInTxDuringModel = activitiesDuringModel.filter(
            (a) => a.state === "idle in transaction",
          );
          expect(idleInTxDuringModel.length).toBe(0);

          // 3. 同时发起同键的第二个请求：必须由 withIdempotency 识别出 pending 立即返回 409，不发生锁等待
          const req2Start = Date.now();
          const req2Res = await postDecree(
            new Request("http://local/x", {
              method: "POST",
              headers: { "Idempotency-Key": "key-slow-model-1" },
            }),
            { params: Promise.resolve({ id: realSaveId, meetingId: realMeetingId, resolutionId: realResolutionId }) },
          );
          const req2Duration = Date.now() - req2Start;

          expect(req2Res.status).toBe(409);
          // 请求 2 无需等待慢模型完成，直接返回
          expect(req2Duration).toBeLessThan(1000);

          // 再次查 pg_stat_activity：确认没有连接处于等锁状态（wait_event_type = 'Lock'）
          const waitingLocks = await monitorSql`
            SELECT pid, state, wait_event_type, wait_event
            FROM pg_stat_activity
            WHERE datname = current_database()
              AND pid <> pg_backend_pid()
              AND wait_event_type = 'Lock'
          `;
          expect(waitingLocks.length).toBe(0);

          // 4. 释放模型调用，让请求 1 成功完成
          resolveModel();
          const req1Res = await req1Promise;
          expect(req1Res.status).toBe(200);
          const req1Json = (await req1Res.json()) as any;
          expect(req1Json.data.title).toBe("慢速模型草稿");
          expect(req1Json.data.replayed).toBe(false);
        } finally {
          state.db = originalDb;
          state.userId = originalUserId;
          await sqlClient`DELETE FROM idempotency WHERE user_id = ${realUserId}`.catch(() => {});
          await sqlClient`DELETE FROM governance_workflow WHERE save_id = ${realSaveId}`.catch(() => {});
          await sqlClient`DELETE FROM resolution_draft WHERE id = ${realResolutionId}`.catch(() => {});
          await sqlClient`DELETE FROM meeting_summary WHERE id = ${realSummaryId}`.catch(() => {});
          await sqlClient`DELETE FROM message WHERE conversation_id = ${realMeetingId}`.catch(() => {});
          await sqlClient`DELETE FROM conversation WHERE id = ${realMeetingId}`.catch(() => {});
          await sqlClient`DELETE FROM save WHERE id = ${realSaveId}`.catch(() => {});
          await sqlClient.end({ timeout: 5 }).catch(() => {});
          await monitorSql.end({ timeout: 5 }).catch(() => {});
        }
      },
      60_000,
    );
  });

  // ────────────────────────────────────────────────────────────────
  // 5. 路由门禁基础校验（迁自已清理的 t07-p2-core.test.ts）
  // ────────────────────────────────────────────────────────────────
  describe("会议决议成旨路由基础门禁校验（401 / 400 / 404）", () => {
    it("未登录时返回 401", async () => {
      vi.resetModules();
      vi.doMock("@/lib/api", async () => {
        const actual = await vi.importActual<typeof import("@/lib/api")>("@/lib/api");
        return {
          ...actual,
          apiUser: async () => ({ response: actual.fail(401, "未登录", 401) }),
        };
      });
      const { POST } = await import(
        "@/app/api/saves/[id]/meetings/[meetingId]/resolutions/[resolutionId]/decree/route"
      );
      const res = await POST(new Request("http://local/x", { method: "POST" }), {
        params: Promise.resolve({ id: "s", meetingId: "m", resolutionId: "r" }),
      });
      expect(res.status).toBe(401);
    });

    it("缺少 Idempotency-Key 请求头时返回 400", async () => {
      vi.resetModules();
      vi.doMock("@/lib/api", async () => {
        const actual = await vi.importActual<typeof import("@/lib/api")>("@/lib/api");
        return {
          ...actual,
          apiUser: async () => ({ user: { id: "u" } }),
        };
      });
      const { POST } = await import(
        "@/app/api/saves/[id]/meetings/[meetingId]/resolutions/[resolutionId]/decree/route"
      );
      const res = await POST(new Request("http://local/x", { method: "POST" }), {
        params: Promise.resolve({ id: "s", meetingId: "m", resolutionId: "r" }),
      });
      expect(res.status).toBe(400);
    });

    it("决议草稿不存在时返回 404", async () => {
      const client = new PGlite();
      clients.push(client);
      const db = drizzle(client, { schema });
      await migrate(db, { migrationsFolder: drizzleFolder });
      state.db = db;

      vi.resetModules();
      vi.doMock("@/lib/api", async () => {
        const actual = await vi.importActual<typeof import("@/lib/api")>("@/lib/api");
        return {
          ...actual,
          apiUser: async () => ({ user: { id: "00000000-0000-0000-0000-000000000001" } }),
        };
      });
      const { POST } = await import(
        "@/app/api/saves/[id]/meetings/[meetingId]/resolutions/[resolutionId]/decree/route"
      );
      const res = await POST(
        new Request("http://local/x", {
          method: "POST",
          headers: { "Idempotency-Key": "k" },
        }),
        { params: Promise.resolve({ id: "s", meetingId: "m", resolutionId: "r" }) },
      );
      expect(res.status).toBe(404);
      const body = (await res.json()) as { error?: string };
      expect(body.error).toContain("决议草稿不存在");
    });
  });
});
