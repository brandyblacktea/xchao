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
vi.mock("@/engine-client/client", async (original) => ({
  ...(await original<typeof import("@/engine-client/client")>()),
  callEngine: state.callEngine,
}));

import { POST as postOralDecree } from "@/app/api/saves/[id]/workflow/oral-decree/route";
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
  idempotency,
  message,
  save,
  saveFile,
  worldState,
} from "@/db/schema";
import { loadFiles, writeDir } from "@/engine-client/dir";
import { payloadFingerprint } from "@/lib/api";
import { updateWorkflowDraft } from "@/lib/workflow/draft";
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

function plainPostRequest(url: string, body: unknown): Request {
  return new Request(url, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
}

/** R10：预览 → 确认 拿 token（proposal 已落库时 body 传空）。 */
async function previewAndConfirm(
  fix: Fixture,
  workflowId: string,
  expectedRevision: number,
): Promise<{ token: string; previewPayloadFp: string }> {
  const rPreview = await postPayload(
    plainPostRequest(
      `http://local/api/saves/${fix.saveA}/workflow/${workflowId}/payload`,
      { expectedRevision },
    ),
    idParams(fix.saveA, workflowId),
  );
  expect(rPreview.status).toBe(200);
  const bPreview = (await rPreview.json()) as any;

  const rConfirm = await postConfirm(
    plainPostRequest(
      `http://local/api/saves/${fix.saveA}/workflow/${workflowId}/payload/confirm`,
      { expectedRevision, previewPayloadFp: bPreview.data.previewPayloadFp },
    ),
    idParams(fix.saveA, workflowId),
  );
  expect(rConfirm.status).toBe(200);
  const bConfirm = (await rConfirm.json()) as any;
  return {
    token: bConfirm.data.confirmationToken as string,
    previewPayloadFp: bConfirm.data.previewPayloadFp as string,
  };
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
      cfgSpec: [{ name: "dedup_turns", type: "int", default: 3, min: 0, max: 100 }],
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
          argv: ["act", "--type", "赏赐", "--target", "边军", "--amount", "1000"],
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

    // R10：批准必须携带确认令牌（预览 → 确认）。
    const confirmation = await previewAndConfirm(fix, workflowId, 2);
    const rReview = await postReview(
      jsonRequest(
        `http://local/api/saves/${fix.saveA}/workflow/${workflowId}/review`,
        {
          expectedRevision: 2,
          action: "approve",
          confirmationToken: confirmation.token,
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
    const payload = { argv: ["act", "--type", "拨款", "--target", "太仆寺", "--amount", "999999"] };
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
    const payload = { argv: ["act", "--type", "拨款", "--target", "太仆寺", "--amount", "100"] };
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

  it("R1 校验（阻断）: 非法下旨命令与受保护旗标拦截（负例）且断言零写", async () => {
    // 准备基础存档与初始版本
    const [initialSave] = await db.select().from(save).where(eq(save.id, fix.saveA));
    const initialVersion = initialSave!.version;
    const initialFiles = await db.select().from(saveFile).where(eq(saveFile.saveId, fix.saveA));

    const illegalCases = [
      {
        desc: "非法子命令 undo 搭配 --force 试图绕过专用撤销预检",
        argv: ["undo", "--force"],
        expectedMsg: '子命令 "undo" 不在允许的下旨白名单中',
      },
      {
        desc: "受保护旗标 --force",
        argv: ["act", "--type", "拨款", "--force"],
        expectedMsg: "下旨接口严禁传入 --force 旗标",
      },
      {
        desc: "受保护旗标 --world",
        argv: ["act", "--type", "拨款", "--world=/etc/passwd"],
        expectedMsg: "--world 由服务端指定，调用方不要传",
      },
      {
        desc: "act 非法类型",
        argv: ["act", "--type", "非法类型"],
        expectedMsg: "不在合法类型列表中",
      },
      {
        desc: "act 未知参数旗标",
        argv: ["act", "--type", "拨款", "--unknown-flag", "1"],
        expectedMsg: '旗标 "--unknown-flag" 不在 act 允许的参数白名单中',
      },
      {
        desc: "缺少命令参数（空数组）",
        argv: [],
        expectedMsg: "缺少可执行的命令",
      },
      {
        desc: "含非字符串元素",
        argv: [123 as any],
        expectedMsg: "命令参数必须为非空字符串",
      },
    ];

    for (let i = 0; i < illegalCases.length; i++) {
      const c = illegalCases[i]!;
      const payload = { argv: c.argv, note: c.desc };
      const [wf] = await db
        .insert(governanceWorkflow)
        .values({
          saveId: fix.saveA,
          userId: fix.userA,
          sourceType: "chat",
          title: `非法测试 ${i}: ${c.desc}`,
          oracleText: `口谕 ${i}`,
          actionPayload: payload,
          status: "approved",
          revision: 1,
          approvedPayloadFp: payloadFingerprint({
            oracleText: `口谕 ${i}`,
            actionPayload: payload,
          }),
          approvedOrgRevision: 0,
          approvedBy: "emperor",
        })
        .returning();

      const res = await postExecute(
        jsonRequest(
          `http://local/api/saves/${fix.saveA}/workflow/${wf!.id}/execute`,
          { expectedRevision: 1 },
          `r1-neg-${i}`,
        ),
        idParams(fix.saveA, wf!.id),
      );

      expect(res.status).toBe(400);
      const body = (await res.json()) as any;
      expect(body.code).toBe(2);
      expect(body.error).toContain(c.expectedMsg);

      // 断言零写：save.version 不变、save_file 不变、wf.executedVersion 依然为空、status 依然为 approved
      const [saveNow] = await db.select().from(save).where(eq(save.id, fix.saveA));
      expect(saveNow!.version).toBe(initialVersion);

      const filesNow = await db.select().from(saveFile).where(eq(saveFile.saveId, fix.saveA));
      expect(filesNow.length).toBe(initialFiles.length);

      const [wfNow] = await db.select().from(governanceWorkflow).where(eq(governanceWorkflow.id, wf!.id));
      expect(wfNow!.executedVersion).toBeNull();
      expect(wfNow!.status).toBe("approved");
    }
  });

  it("R1 校验（正例）: 合法 act 与 roster 命令正常执行", async () => {
    // 正例 1: 合法 act 拨款
    const payloadAct = {
      argv: ["act", "--type", "拨款", "--target", "户部", "--amount", "1000"],
      note: "拔款给户部",
    };
    const [wfAct] = await db
      .insert(governanceWorkflow)
      .values({
        saveId: fix.saveA,
        userId: fix.userA,
        sourceType: "chat",
        title: "拨款户部",
        oracleText: "拨给户部一千两",
        actionPayload: payloadAct,
        status: "approved",
        revision: 1,
        approvedPayloadFp: payloadFingerprint({
          oracleText: "拨给户部一千两",
          actionPayload: payloadAct,
        }),
        approvedOrgRevision: 0,
        approvedBy: "emperor",
      })
      .returning();

    state.callEngine.mockResolvedValueOnce({
      code: 0,
      stdout: "【旨意结算】拨款户部成功\n",
      stderr: "",
      ms: 20,
      files: mockFiles({
        "world.json": { turn: 2, date: "1522-01-11", roster: [] },
        "log.md": "# 嘉靖元年春\n- 拨款户部\n",
        "backups/world-20261101000000000000-t0001.json": { turn: 1 },
      }),
    });

    const resAct = await postExecute(
      jsonRequest(
        `http://local/api/saves/${fix.saveA}/workflow/${wfAct!.id}/execute`,
        { expectedRevision: 1 },
        "legal-act-key",
      ),
      idParams(fix.saveA, wfAct!.id),
    );
    expect(resAct.status).toBe(200);
    const bodyAct = (await resAct.json()) as any;
    expect(bodyAct.data.ok).toBe(true);
    expect(bodyAct.data.workflow.executedVersion).toBe(2);

    // 正例 2: 合法 roster replace
    const payloadRoster = {
      argv: ["roster", "replace", "严嵩", "徐阶", "--by", "吏部"],
      note: "替换官员",
    };
    const [wfRoster] = await db
      .insert(governanceWorkflow)
      .values({
        saveId: fix.saveA,
        userId: fix.userA,
        sourceType: "chat",
        title: "吏部换人",
        oracleText: "以徐阶易严嵩",
        actionPayload: payloadRoster,
        status: "approved",
        revision: 1,
        approvedPayloadFp: payloadFingerprint({
          oracleText: "以徐阶易严嵩",
          actionPayload: payloadRoster,
        }),
        approvedOrgRevision: 0,
        approvedBy: "emperor",
      })
      .returning();

    state.callEngine.mockResolvedValueOnce({
      code: 0,
      stdout: "【旨意结算】以徐阶易严嵩成功\n",
      stderr: "",
      ms: 20,
      files: mockFiles({
        "world.json": { turn: 3, date: "1522-01-21", roster: [] },
        "log.md": "# 嘉靖元年春\n- 以徐阶易严嵩\n",
        "backups/world-20261101000000000001-t0002.json": { turn: 2 },
      }),
    });

    const resRoster = await postExecute(
      jsonRequest(
        `http://local/api/saves/${fix.saveA}/workflow/${wfRoster!.id}/execute`,
        { expectedRevision: 1 },
        "legal-roster-key",
      ),
      idParams(fix.saveA, wfRoster!.id),
    );
    expect(resRoster.status).toBe(200);
    const bodyRoster = (await resRoster.json()) as any;
    expect(bodyRoster.data.ok).toBe(true);
    expect(bodyRoster.data.workflow.executedVersion).toBe(3);
  });

  it("R2 阻断: 锁内核对版本与类型绑定，拦截 execute 等待锁时草稿修改或异类型切换", async () => {
    // 场景 A: 执行等待 save 锁时，草稿被修改并重新批准（版本号变更 r1 -> r3）
    const initialPayload = {
      argv: ["act", "--type", "拨款", "--target", "户部", "--amount", "100"],
    };
    const [wf] = await db
      .insert(governanceWorkflow)
      .values({
        saveId: fix.saveA,
        userId: fix.userA,
        sourceType: "chat",
        title: "初始方案",
        oracleText: "初版口谕",
        actionPayload: initialPayload,
        status: "approved",
        revision: 1,
        approvedPayloadFp: payloadFingerprint({
          oracleText: "初版口谕",
          actionPayload: initialPayload,
        }),
        approvedOrgRevision: 0,
        approvedBy: "emperor",
      })
      .returning();

    // 模拟并发更新：草稿修改为 r2，重新批准为 r3，载荷改变
    const newPayload = {
      argv: ["act", "--type", "拨款", "--target", "兵部", "--amount", "5000"],
    };
    await db
      .update(governanceWorkflow)
      .set({
        title: "修改后方案",
        oracleText: "修改后口谕",
        actionPayload: newPayload,
        revision: 3,
        approvedPayloadFp: payloadFingerprint({
          oracleText: "修改后口谕",
          actionPayload: newPayload,
        }),
      })
      .where(eq(governanceWorkflow.id, wf!.id));

    // 旧请求按 expectedRevision: 1 提交执行
    const resConflict = await postExecute(
      jsonRequest(
        `http://local/api/saves/${fix.saveA}/workflow/${wf!.id}/execute`,
        { expectedRevision: 1 },
        "r2-exec-key-1",
      ),
      idParams(fix.saveA, wf!.id),
    );
    expect(resConflict.status).toBe(409);
    const bodyConflict = (await resConflict.json()) as any;
    expect(bodyConflict.error).toContain("版本冲突");

    // 场景 B: 异类型切换（从 edict 切换为 org_change）
    // 假设某请求锁外读取了 edict 类型（revision=3），但并发修改将类型改为 org_change 并提升到 revision 4
    await db
      .update(governanceWorkflow)
      .set({
        intentType: "org_change",
        actionPayload: { ops: [{ op: "enable-org-ext" }] },
        revision: 4,
        approvedPayloadFp: payloadFingerprint({
          oracleText: "修改后口谕",
          actionPayload: { ops: [{ op: "enable-org-ext" }] },
        }),
      })
      .where(eq(governanceWorkflow.id, wf!.id));

    // 旧请求如果以 expectedRevision: 3（即锁外读到的 edict 版本）发起执行，必须在锁内核对版本和类型时拒绝
    const resTypeSwitch = await postExecute(
      jsonRequest(
        `http://local/api/saves/${fix.saveA}/workflow/${wf!.id}/execute`,
        { expectedRevision: 3 },
        "r2-exec-key-2",
      ),
      idParams(fix.saveA, wf!.id),
    );
    expect(resTypeSwitch.status).toBe(409);
    const bodyTypeSwitch = (await resTypeSwitch.json()) as any;
    expect(bodyTypeSwitch.error).toContain("版本冲突");

    // 断言数据库未执行
    const [wfAfter] = await db.select().from(governanceWorkflow).where(eq(governanceWorkflow.id, wf!.id));
    expect(wfAfter!.executedVersion).toBeNull();
  });

  it("R3 阻断: voided 状态严禁 PATCH 变回 awaiting_review，原子 CAS 防范并发作废并保留 executedVersion", async () => {
    // 1. 创建并执行一个工作流，然后模拟撤销将其置为 voided
    const [wf] = await db
      .insert(governanceWorkflow)
      .values({
        saveId: fix.saveA,
        userId: fix.userA,
        sourceType: "chat",
        title: "已执行事项",
        oracleText: "已执行台词",
        actionPayload: { argv: ["act", "--type", "拨款", "--target", "工部", "--amount", "200"] },
        status: "voided",
        revision: 3,
        executedVersion: 2,
        executedLedgerKey: ledgerKey(fix.saveA, 2),
      })
      .returning();

    // 2. 尝试直接 PATCH voided 工作流
    const resPatchVoided = await patchDraft(
      patchRequest(
        `http://local/api/saves/${fix.saveA}/workflow/${wf!.id}/draft`,
        {
          expectedRevision: 3,
          title: "试图复活作废工作流",
          oracleText: "新口谕",
        },
        "patch-voided-key",
      ),
      idParams(fix.saveA, wf!.id),
    );
    expect(resPatchVoided.status).toBe(409);
    const bodyPatchVoided = (await resPatchVoided.json()) as any;
    expect(bodyPatchVoided.code).toBe(409);
    expect(bodyPatchVoided.error).toContain("当前工作流状态（voided）不允许修改草稿");

    // 断言数据库记录未被篡改，executedVersion 严格保留
    const [wfAfterVoided] = await db.select().from(governanceWorkflow).where(eq(governanceWorkflow.id, wf!.id));
    expect(wfAfterVoided!.status).toBe("voided");
    expect(wfAfterVoided!.executedVersion).toBe(2);
    expect(wfAfterVoided!.revision).toBe(3);
    expect(wfAfterVoided!.title).toBe("已执行事项");

    // 3. 测试其他不可编辑状态（rejected / withdrawn / approved）
    for (const disallowedStatus of ["rejected", "withdrawn", "approved"] as const) {
      const [w] = await db
        .insert(governanceWorkflow)
        .values({
          saveId: fix.saveA,
          userId: fix.userA,
          sourceType: "chat",
          title: `状态 ${disallowedStatus} 事项`,
          oracleText: "口谕",
          status: disallowedStatus,
          revision: 1,
        })
        .returning();

      const res = await patchDraft(
        patchRequest(
          `http://local/api/saves/${fix.saveA}/workflow/${w!.id}/draft`,
          { expectedRevision: 1, title: "试图修改" },
          `patch-${disallowedStatus}-key`,
        ),
        idParams(fix.saveA, w!.id),
      );
      expect(res.status).toBe(409);
      const b = (await res.json()) as any;
      expect(b.error).toContain(`当前工作流状态（${disallowedStatus}）不允许修改草稿`);
    }

    // 4. 并发作废测试：在事务内 updateWorkflowDraft 执行时，若状态并发变为 voided，UPDATE WHERE 匹配 0 行并抛出 InvalidStateError
    const [wRace] = await db
      .insert(governanceWorkflow)
      .values({
        saveId: fix.saveA,
        userId: fix.userA,
        sourceType: "chat",
        title: "竞态事项",
        oracleText: "口谕",
        status: "draft",
        revision: 1,
      })
      .returning();

    // 模拟并发撤销：在更新前瞬间将状态改为 voided
    await db
      .update(governanceWorkflow)
      .set({ status: "voided", executedVersion: 5 })
      .where(eq(governanceWorkflow.id, wRace!.id));

    // updateWorkflowDraft 调用期望 revision 1，但状态已为 voided
    await expect(
      db.transaction(async (tx) =>
        updateWorkflowDraft(tx, {
          saveId: fix.saveA,
          userId: fix.userA,
          workflowId: wRace!.id,
          expectedRevision: 1,
          title: "并发修改",
        }),
      ),
    ).rejects.toThrow("不允许修改草稿");
  });

  it("Actor 核查与回归: 组织变更执行经手官员使用 actor，严禁传入 approvedBy（如 emperor），保护朝廷花名册与起居注", async () => {
    // 1. 初始化组织扩展 world.json（播种有效 org_ext，revision 为 0）
    const roster = [
      { name: "沈清漪", post: "尚宝司卿", fac: "司宝", org: "朝廷" },
      { name: "温在衡", post: "兵部尚书", fac: "文官", org: "朝廷" },
    ];
    const { ext } = seedOrgExt(fix.saveA, roster);
    const initialOrgWorld = {
      turn: 1,
      date: "1522-01-01",
      seed: 42,
      roster,
      loy: {
        沈清漪: [80, 80],
        温在衡: [70, 70],
      },
      active: [],
      org_ext: ext,
    };
    await writeDir(db as any, fix.saveA, {
      "world.json": Buffer.from(JSON.stringify(initialOrgWorld), "utf8"),
      "log.md": Buffer.from("# 嘉靖元年春\n", "utf8"),
    });

    // 2. 模拟受控组织变更操作（微调职权参数 dedup_turns）
    const ops = [{ op: "set-authority" as const, field: "dedup_turns", value: 5 }];
    const payload = { ops, note: "调整查重周期" };
    const [wfOrg] = await db
      .insert(governanceWorkflow)
      .values({
        saveId: fix.saveA,
        userId: fix.userA,
        sourceType: "chat",
        title: "调整查重周期草稿",
        oracleText: "允微调查重周期为五旬",
        actionPayload: payload,
        status: "approved",
        revision: 1,
        approvedPayloadFp: payloadFingerprint({
          oracleText: "允微调查重周期为五旬",
          actionPayload: payload,
        }),
        approvedOrgRevision: 0,
        approvedBy: "emperor", // 批准人是皇帝
      })
      .returning();

    // 3. 执行组织工作流
    const res = await postExecute(
      jsonRequest(
        `http://local/api/saves/${fix.saveA}/workflow/${wfOrg!.id}/execute`,
        { expectedRevision: 1 },
        "org-actor-exec-key",
      ),
      idParams(fix.saveA, wfOrg!.id),
    );
    const body = (await res.json()) as any;
    expect(res.status).toBe(200);
    expect(body.data.ok).toBe(true);

    // 4. 读出写回的 world.json 与 event_log，断言花名册未被 emperor 污染
    const [wfAfter] = await db.select().from(governanceWorkflow).where(eq(governanceWorkflow.id, wfOrg!.id));
    expect(wfAfter!.executedVersion).toBe(2);

    const files = await loadFiles(db as any, fix.saveA, ["world.json"]);
    expect(files["world.json"]).toBeDefined();
    const updatedWorld = JSON.parse(files["world.json"]!.toString("utf8"));

    // 关键断言：
    // ① 花名册/忠诚度表中绝对不能出现 "emperor"
    expect(updatedWorld.loy["emperor"]).toBeUndefined();
    // ② 经手官员为朝廷经手大臣 "沈清漪"
    expect(updatedWorld.loy["沈清漪"]).toBeDefined();
    // ③ 起居注/回执中记录的经手官员为沈清漪，而非 emperor
    expect(body.data.execution.logLine).toContain("据：沈清漪");
  });
});
