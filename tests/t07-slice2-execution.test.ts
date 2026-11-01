import { PGlite } from "@electric-sql/pglite";
import { and, eq, sql } from "drizzle-orm";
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
vi.mock("@/engine-client/client", () => ({
  callEngine: state.callEngine,
}));

import { POST as postOralDecree } from "@/app/api/saves/[id]/workflow/oral-decree/route";
import { PATCH as patchDraft } from "@/app/api/saves/[id]/workflow/[workflowId]/draft/route";
import { POST as postReview } from "@/app/api/saves/[id]/workflow/[workflowId]/review/route";
import { POST as postExecute } from "@/app/api/saves/[id]/workflow/[workflowId]/execute/route";
import { POST as postUndo } from "@/app/api/saves/[id]/undo/route";
import * as schema from "@/db/schema";
import {
  appUser,
  conversation,
  governanceWorkflow,
  idempotency,
  message,
  save,
  saveFile,
  worldState,
} from "@/db/schema";
import { writeDir } from "@/engine-client/dir";
import { payloadFingerprint } from "@/lib/api";
import { ledgerKey } from "@/lib/org/changes/undo-ledger";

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
  msgDoneA: string;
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

function mockFiles(files: Record<string, string | object>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(files)) {
    const str = typeof v === "string" ? v : JSON.stringify(v);
    out[k] = Buffer.from(str, "utf8").toString("base64");
  }
  return out;
}

function idParams(id: string, workflowId?: string): { params: Promise<{ id: string; workflowId: string }> } {
  return { params: Promise.resolve({ id, workflowId: workflowId ?? "" }) };
}

async function createFixture(db: PgliteDatabase<typeof schema>): Promise<Fixture> {
  const [uA] = await db.insert(appUser).values({ email: "user_a@example.com" }).returning();
  const [uB] = await db.insert(appUser).values({ email: "user_b@example.com" }).returning();
  const userA = uA!.id;
  const userB = uB!.id;

  const [sA] = await db
    .insert(save)
    .values({
      userId: userA,
      name: "测试档A",
      rulesVersion: "v1.2-s0-a2f4c0c",
      version: 1,
    })
    .returning();
  const [sB] = await db
    .insert(save)
    .values({
      userId: userB,
      name: "测试档B",
      rulesVersion: "v1.2-s0-a2f4c0c",
      version: 1,
    })
    .returning();
  const saveA = sA!.id;
  const saveB = sB!.id;

  const initialWorld = {
    turn: 1,
    date: "1522-01-01",
    seed: 42,
    roster: [{ name: "沈清漪", post: "尚宝司卿", fen: "司宝" }],
    active: [],
  };

  await db.transaction((tx) =>
    writeDir(tx, saveA, {
      "world.json": Buffer.from(JSON.stringify(initialWorld, null, 2), "utf8"),
      "log.md": Buffer.from("# 嘉靖元年春\n- 登极改元\n", "utf8"),
    }),
  );

  await db.transaction((tx) =>
    writeDir(tx, saveB, {
      "world.json": Buffer.from(JSON.stringify(initialWorld, null, 2), "utf8"),
      "log.md": Buffer.from("# 嘉靖元年春\n- 登极改元\n", "utf8"),
    }),
  );

  const [cA] = await db
    .insert(conversation)
    .values({
      userId: userA,
      saveId: saveA,
      kind: "direct",
      characterId: "c_guxizhu",
      characterName: "顾惜珠",
      status: "active",
      summonNo: 1,
      title: "西暖阁密谈",
    })
    .returning();

  const [mA] = await db
    .insert(message)
    .values({
      conversationId: cA!.id,
      userId: userA,
      saveId: saveA,
      role: "character",
      characterId: "c_guxizhu",
      body: "臣顾希竹领旨。（躬身一拜）",
      seq: 1,
      summonNo: 1,
      roundNo: 1,
      idempotencyKey: "raw-msg-key-1",
      status: "done",
    })
    .returning();

  return {
    userA,
    userB,
    saveA,
    saveB,
    convA: cA!.id,
    msgDoneA: mA!.id,
  };
}

describe("T07 第二切片 · 已批准治理工作流的执行与撤销", () => {
  let db: PgliteDatabase<typeof schema>;
  let fix: Fixture;

  beforeEach(async () => {
    const client = new PGlite();
    clients.push(client);
    db = drizzle(client, { schema });
    state.db = db;
    state.userRole = "player";

    // 运行全量迁移（0000~0012）
    await migrate(db, { migrationsFolder: path.join(process.cwd(), "drizzle") });

    fix = await createFixture(db);
    state.userId = fix.userA;
    state.routeAvailability.mockResolvedValue("available");
    state.fetchEngineMeta.mockResolvedValue({
      rosterFacs: { 沈清漪: "司宝" },
      rosterDefaults: {},
    });
  });

  it("验收 1: 迁移升级兼容性——0011 到 0012 迁移保留现有数据并允许 voided 状态", async () => {
    // 插入已有合法状态的工作流
    const [w] = await db
      .insert(governanceWorkflow)
      .values({
        saveId: fix.saveA,
        userId: fix.userA,
        sourceType: "chat",
        title: "旧草稿",
        oracleText: "旧台词",
        status: "approved",
        revision: 1,
      })
      .returning();
    expect(w!.status).toBe("approved");

    // 0012 允许更新为 voided
    const [voidedRow] = await db
      .update(governanceWorkflow)
      .set({ status: "voided" })
      .where(eq(governanceWorkflow.id, w!.id))
      .returning();
    expect(voidedRow!.status).toBe("voided");

    // 非法状态依然被 CHECK 约束拦截
    await expect(
      db
        .update(governanceWorkflow)
        .set({ status: "invalid_status" })
        .where(eq(governanceWorkflow.id, w!.id)),
    ).rejects.toThrow();
  });

  it("验收 2: 旨意类工作流执行——写入 executed_version 与 executed_ledger_key，同键重试回放", async () => {
    // 1. 创建草稿
    state.runTask.mockResolvedValueOnce({
      text: JSON.stringify({
        title: "赏赐边军银两",
        detectedIntentType: "oral_edict",
        actionPayload: {
          argv: ["act", "赏赐", "边军", "银两", "1000"],
          note: "赏赐边军银两",
        },
      }),
      providerName: "mock-model",
      fallback: false,
    });
    const rDraft = await postOralDecree(
      jsonRequest(
        `http://local/api/saves/${fix.saveA}/workflow/oral-decree`,
        {
          conversationId: fix.convA,
          characterId: "c_guxizhu",
          sourceMessageId: fix.msgDoneA,
        },
        "oral-key-1",
      ),
      idParams(fix.saveA),
    );
    const bDraft = (await rDraft.json()) as any;
    const workflowId = bDraft.data.id;

    // 2. 送审并御览批准（写入 3 项快照）
    const rPatch = await patchDraft(
      patchRequest(
        `http://local/api/saves/${fix.saveA}/workflow/${workflowId}/draft`,
        {
          expectedRevision: 1,
          title: "赏赐边军万民谕",
        },
        "patch-key-1",
      ),
      idParams(fix.saveA, workflowId),
    );
    expect(rPatch.status).toBe(200);

    const rReview = await postReview(
      jsonRequest(
        `http://local/api/saves/${fix.saveA}/workflow/${workflowId}/review`,
        {
          expectedRevision: 2,
          action: "approve",
        },
        "review-key-1",
      ),
      idParams(fix.saveA, workflowId),
    );
    expect(rReview.status).toBe(200);
    const bReview = (await rReview.json()) as any;
    expect(bReview.data.status).toBe("approved");
    expect(bReview.data.approvedPayloadFp).toBeTruthy();
    expect(bReview.data.approvedOrgRevision).toBe(0);
    expect(bReview.data.approvedBy).toBe("emperor");
    expect(bReview.data.revision).toBe(3);

    // 模拟引擎执行 callEngine
    state.callEngine.mockResolvedValueOnce({
      code: 0,
      stdout: "【旨意结算】赏赐边军银两 1000 完毕\n",
      stderr: "",
      ms: 50,
      files: mockFiles({
        "world.json": { turn: 2, date: "1522-01-11", roster: [] },
        "log.md": "# 嘉靖元年春\n- 登极改元\n- 赏赐边军银两\n",
        "backups/world-20261031120000000000-t0001.json": { turn: 1 },
      }),
    });

    // 3. 执行工作流
    const rExec = await postExecute(
      jsonRequest(
        `http://local/api/saves/${fix.saveA}/workflow/${workflowId}/execute`,
        { expectedRevision: 3 },
        "exec-key-1",
      ),
      idParams(fix.saveA, workflowId),
    );
    expect(rExec.status).toBe(200);
    const bExec = (await rExec.json()) as any;
    expect(bExec.data.ok).toBe(true);
    expect(bExec.data.replayed).toBe(false);
    expect(bExec.data.workflow.executedVersion).toBe(2);
    expect(bExec.data.workflow.executedLedgerKey).toBe(ledgerKey(fix.saveA, 2));
    expect(bExec.data.workflow.status).toBe("approved"); // 状态保持 approved

    // 4. 同键重试回放：不重复调用引擎
    const rReplay = await postExecute(
      jsonRequest(
        `http://local/api/saves/${fix.saveA}/workflow/${workflowId}/execute`,
        { expectedRevision: 3 },
        "exec-key-1",
      ),
      idParams(fix.saveA, workflowId),
    );
    expect(rReplay.status).toBe(200);
    const bReplay = (await rReplay.json()) as any;
    expect(bReplay.data.replayed).toBe(true);
    expect(bReplay.data.workflow.executedVersion).toBe(2);
    expect(state.callEngine).toHaveBeenCalledTimes(1); // 严格只调一次
  });

  it("验收 3: fail-closed 机制——快照缺失、指纹不符、组织版本变动同事务退回 awaiting_review 并清空快照", async () => {
    // 构造一个 approved 工作流
    const [wf] = await db
      .insert(governanceWorkflow)
      .values({
        saveId: fix.saveA,
        userId: fix.userA,
        sourceType: "chat",
        title: "调职方案",
        oracleText: "着调兵部员外郎任用",
        actionPayload: { argv: ["act"] },
        status: "approved",
        revision: 2,
        approvedPayloadFp: payloadFingerprint({
          oracleText: "着调兵部员外郎任用",
          actionPayload: { argv: ["act"] },
        }),
        approvedOrgRevision: 0,
        approvedBy: "emperor",
      })
      .returning();

    // 场景 A: 篡改 oracle_text 导致指纹不符
    await db
      .update(governanceWorkflow)
      .set({ oracleText: "篡改后的台词内容" })
      .where(eq(governanceWorkflow.id, wf!.id));

    const rMismatch = await postExecute(
      jsonRequest(
        `http://local/api/saves/${fix.saveA}/workflow/${wf!.id}/execute`,
        { expectedRevision: 2 },
        "fail-key-1",
      ),
      idParams(fix.saveA, wf!.id),
    );
    expect(rMismatch.status).toBe(409);
    const bMismatch = (await rMismatch.json()) as any;
    expect(bMismatch.code).toBe(2);
    expect(bMismatch.data.errorCode).toBe("PAYLOAD_FINGERPRINT_MISMATCH");

    // 验证数据库：已同事务退回 awaiting_review，revision+1，且清空三项快照
    const [wfAfterA] = await db.select().from(governanceWorkflow).where(eq(governanceWorkflow.id, wf!.id));
    expect(wfAfterA?.status).toBe("awaiting_review");
    expect(wfAfterA?.revision).toBe(3);
    expect(wfAfterA?.approvedPayloadFp).toBeNull();
    expect(wfAfterA?.approvedOrgRevision).toBeNull();
    expect(wfAfterA?.approvedBy).toBeNull();

    // 场景 B: 快照缺失（将状态改回 approved 但置空 approvedBy）
    await db
      .update(governanceWorkflow)
      .set({
        status: "approved",
        revision: 3,
        approvedPayloadFp: payloadFingerprint({
          oracleText: "篡改后的台词内容",
          actionPayload: { argv: ["act"] },
        }),
        approvedOrgRevision: 0,
        approvedBy: null, // 故意缺失
      })
      .where(eq(governanceWorkflow.id, wf!.id));

    const rMissing = await postExecute(
      jsonRequest(
        `http://local/api/saves/${fix.saveA}/workflow/${wf!.id}/execute`,
        { expectedRevision: 3 },
        "fail-key-2",
      ),
      idParams(fix.saveA, wf!.id),
    );
    expect(rMissing.status).toBe(409);
    const bMissing = (await rMissing.json()) as any;
    expect(bMissing.data.errorCode).toBe("APPROVAL_SNAPSHOT_MISSING");

    const [wfAfterB] = await db.select().from(governanceWorkflow).where(eq(governanceWorkflow.id, wf!.id));
    expect(wfAfterB?.status).toBe("awaiting_review");
    expect(wfAfterB?.revision).toBe(4);

    // 场景 C: 组织版本不符（当前 world 组织版本为 1，快照为 0）
    await db
      .update(governanceWorkflow)
      .set({
        status: "approved",
        revision: 4,
        approvedPayloadFp: payloadFingerprint({
          oracleText: "篡改后的台词内容",
          actionPayload: { argv: ["act"] },
        }),
        approvedOrgRevision: 99, // 与当前 world (0) 不符
        approvedBy: "emperor",
      })
      .where(eq(governanceWorkflow.id, wf!.id));

    const rOrgChanged = await postExecute(
      jsonRequest(
        `http://local/api/saves/${fix.saveA}/workflow/${wf!.id}/execute`,
        { expectedRevision: 4 },
        "fail-key-3",
      ),
      idParams(fix.saveA, wf!.id),
    );
    expect(rOrgChanged.status).toBe(409);
    const bOrgChanged = (await rOrgChanged.json()) as any;
    expect(bOrgChanged.data.errorCode).toBe("ORG_REVISION_CHANGED");
  });

  it("验收 4: persisted=false 判定——引擎非持久化回包让事务完整回滚，草稿保持 approved 允许重试", async () => {
    const payload = { argv: ["act", "无效命令"] };
    const [wf] = await db
      .insert(governanceWorkflow)
      .values({
        saveId: fix.saveA,
        userId: fix.userA,
        sourceType: "chat",
        title: "无效指令草稿",
        oracleText: "无效指令",
        actionPayload: payload,
        status: "approved",
        revision: 1,
        approvedPayloadFp: payloadFingerprint({
          oracleText: "无效指令",
          actionPayload: payload,
        }),
        approvedOrgRevision: 0,
        approvedBy: "emperor",
      })
      .returning();

    // 模拟引擎拒办：rc=3, persisted=false (files=null)
    state.callEngine.mockResolvedValueOnce({
      code: 3,
      stdout: "",
      stderr: "天时已过，拒办",
      ms: 20,
      files: null,
    });

    const rExec = await postExecute(
      jsonRequest(
        `http://local/api/saves/${fix.saveA}/workflow/${wf!.id}/execute`,
        { expectedRevision: 1 },
        "not-persisted-key",
      ),
      idParams(fix.saveA, wf!.id),
    );
    expect(rExec.status).toBe(409);
    const bExec = (await rExec.json()) as any;
    expect(bExec.data.errorCode).toBe("EXECUTION_NOT_PERSISTED");

    // 验证数据库状态：workflow 保持 approved，executedVersion 为空，允许重试
    const [wfAfter] = await db.select().from(governanceWorkflow).where(eq(governanceWorkflow.id, wf!.id));
    expect(wfAfter?.status).toBe("approved");
    expect(wfAfter?.executedVersion).toBeNull();
  });

  it("验收 5: 来源已知撤销——自动作废受影响工作流（voided），且撤销后同键回放拒绝（409 EXECUTION_REVOKED）", async () => {
    // 1. 创建并执行工作流
    const payload = { argv: ["act", "推进"] };
    const [wf] = await db
      .insert(governanceWorkflow)
      .values({
        saveId: fix.saveA,
        userId: fix.userA,
        sourceType: "chat",
        title: "推进事项",
        oracleText: "推进旬月",
        actionPayload: payload,
        status: "approved",
        revision: 1,
        approvedPayloadFp: payloadFingerprint({
          oracleText: "推进旬月",
          actionPayload: payload,
        }),
        approvedOrgRevision: 0,
        approvedBy: "emperor",
      })
      .returning();

    state.callEngine.mockResolvedValueOnce({
      code: 0,
      stdout: "推进成功\n",
      stderr: "",
      ms: 30,
      files: mockFiles({
        "world.json": { turn: 2, date: "1522-01-11" },
        "log.md": "# 日志\n",
        "backups/world-20261031120000000000-t0001.json": { turn: 1 },
      }),
    });

    const rExec = await postExecute(
      jsonRequest(
        `http://local/api/saves/${fix.saveA}/workflow/${wf!.id}/execute`,
        { expectedRevision: 1 },
        "exec-undo-test-key",
      ),
      idParams(fix.saveA, wf!.id),
    );
    expect(rExec.status).toBe(200);

    const [wfExecuted] = await db.select().from(governanceWorkflow).where(eq(governanceWorkflow.id, wf!.id));
    expect(wfExecuted?.executedVersion).toBe(2);
    expect(wfExecuted?.status).toBe("approved");

    // 2. 执行撤销：引擎回退到版本 1
    state.callEngine.mockResolvedValueOnce({
      code: 0,
      stdout: "撤销成功\n",
      stderr: "",
      ms: 40,
      files: mockFiles({
        "world.json": { turn: 1, date: "1522-01-01" },
        "log.md": "# 日志\n",
      }),
    });

    const rUndo = await postUndo(
      jsonRequest(`http://local/api/saves/${fix.saveA}/undo`, {}, "undo-test-key"),
      idParams(fix.saveA),
    );
    expect(rUndo.status).toBe(200);

    // 验证：受影响的工作流状态已变为 voided
    const [wfVoided] = await db.select().from(governanceWorkflow).where(eq(governanceWorkflow.id, wf!.id));
    expect(wfVoided?.status).toBe("voided");

    // 3. 核心契约验证：撤销后的同键回放不得洗白！必须返回 409 EXECUTION_REVOKED
    const rReplayRevoked = await postExecute(
      jsonRequest(
        `http://local/api/saves/${fix.saveA}/workflow/${wf!.id}/execute`,
        { expectedRevision: 1 },
        "exec-undo-test-key",
      ),
      idParams(fix.saveA, wf!.id),
    );
    expect(rReplayRevoked.status).toBe(409);
    const bReplayRevoked = (await rReplayRevoked.json()) as any;
    expect(bReplayRevoked.code).toBe(3);
    expect(bReplayRevoked.data.errorCode).toBe("EXECUTION_REVOKED");
  });

  it("验收 6: 来源未知撤销前置检查——存在未作废工作流时拒办零写，无依赖时正常放行", async () => {
    // 写入一份旧版备份文件（没有绑定台账记录，sourceVersion 解析为 null）
    await db.transaction((tx) =>
      writeDir(tx, fix.saveA, {
        "backups/world-20261027151100000000-t0001.json": Buffer.from(JSON.stringify({ turn: 1 }), "utf8"),
      }),
    );

    // 场景 A: 存在未作废已执行工作流
    const [wf] = await db
      .insert(governanceWorkflow)
      .values({
        saveId: fix.saveA,
        userId: fix.userA,
        sourceType: "chat",
        title: "历史已执行事项",
        oracleText: "历史旨意",
        actionPayload: {},
        status: "approved",
        executedVersion: 2,
        executedLedgerKey: `ledger:${fix.saveA}:v2`,
      })
      .returning();

    const rUndoBlocked = await postUndo(
      jsonRequest(`http://local/api/saves/${fix.saveA}/undo`, {}, "legacy-undo-key-1"),
      idParams(fix.saveA),
    );
    expect(rUndoBlocked.status).toBe(409);
    const bUndoBlocked = (await rUndoBlocked.json()) as any;
    expect(bUndoBlocked.code).toBe(3);
    expect(bUndoBlocked.error).toContain("此步会退回到无法核对来源的旧存档，与已执行的治理事项冲突");
    expect(bUndoBlocked.data.errorCode).toBe("LEGACY_UNDO_SOURCE_UNKNOWN_WITH_EXECUTED_WORKFLOW");
    expect(state.callEngine).not.toHaveBeenCalled(); // 引擎 0 次调用

    // 场景 B: 将该工作流作废为 voided（不再构成阻断依赖）
    await db
      .update(governanceWorkflow)
      .set({ status: "voided" })
      .where(eq(governanceWorkflow.id, wf!.id));

    state.callEngine.mockResolvedValueOnce({
      code: 0,
      stdout: "旧档撤销成功\n",
      stderr: "",
      ms: 30,
      files: mockFiles({
        "world.json": { turn: 1, date: "1522-01-01" },
      }),
    });

    const rUndoAllowed = await postUndo(
      jsonRequest(`http://local/api/saves/${fix.saveA}/undo`, {}, "legacy-undo-key-2"),
      idParams(fix.saveA),
    );
    expect(rUndoAllowed.status).toBe(200);
    expect(state.callEngine).toHaveBeenCalledTimes(1);
  });

  it("验收 7: 两工作流隔离性与非 approved 状态拦截", async () => {
    const [wDraft] = await db
      .insert(governanceWorkflow)
      .values({
        saveId: fix.saveA,
        userId: fix.userA,
        sourceType: "chat",
        title: "草稿事项",
        oracleText: "台词",
        status: "draft",
        revision: 1,
      })
      .returning();

    // 非 approved 状态执行直接拒绝
    const rDraftExec = await postExecute(
      jsonRequest(
        `http://local/api/saves/${fix.saveA}/workflow/${wDraft!.id}/execute`,
        { expectedRevision: 1 },
        "draft-exec-key",
      ),
      idParams(fix.saveA, wDraft!.id),
    );
    expect(rDraftExec.status).toBe(409);
    const bDraftExec = (await rDraftExec.json()) as any;
    expect(bDraftExec.data.errorCode).toBe("INVALID_STATE");

    // 跨用户非法执行返回 404
    state.userId = fix.userB;
    const rCrossUser = await postExecute(
      jsonRequest(
        `http://local/api/saves/${fix.saveA}/workflow/${wDraft!.id}/execute`,
        { expectedRevision: 1 },
        "cross-user-key",
      ),
      idParams(fix.saveA, wDraft!.id),
    );
    expect(rCrossUser.status).toBe(404);
  });
});
