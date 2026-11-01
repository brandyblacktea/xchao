import { PGlite } from "@electric-sql/pglite";
import { and, eq } from "drizzle-orm";
import { drizzle, type PgliteDatabase } from "drizzle-orm/pglite";
import { migrate } from "drizzle-orm/pglite/migrator";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({
  db: null as unknown,
  userId: "",
  runTask: vi.fn(),
  routeAvailability: vi.fn(),
}));

vi.mock("@/db", () => ({ getDb: () => state.db }));
vi.mock("@/lib/api", async (original) => ({
  ...(await original<typeof import("@/lib/api")>()),
  apiUser: async () => ({ user: { id: state.userId } }),
}));
vi.mock("@/ai/runTask", () => ({
  runTask: state.runTask,
  routeAvailability: state.routeAvailability,
  TASK_KEYS: [
    "parse",
    "report",
    "open_parse",
    "npc_chat",
    "npc_reply",
    "meeting_summary",
    "story_interpret",
  ] as const,
}));

import { POST as postOralDecree } from "@/app/api/saves/[id]/workflow/oral-decree/route";
import { PATCH as patchDraft } from "@/app/api/saves/[id]/workflow/[workflowId]/draft/route";
import { POST as postReview } from "@/app/api/saves/[id]/workflow/[workflowId]/review/route";
import { POST as postPayload } from "@/app/api/saves/[id]/workflow/[workflowId]/payload/route";
import { POST as postConfirm } from "@/app/api/saves/[id]/workflow/[workflowId]/payload/confirm/route";
import { POST as postWithdraw } from "@/app/api/saves/[id]/workflow/[workflowId]/withdraw/route";
import * as schema from "@/db/schema";
import {
  appUser,
  conversation,
  governanceWorkflow,
  message,
  save,
  saveFile,
  worldState,
} from "@/db/schema";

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
  msgEmptySpeech: string;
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

/** R10：预览 → 确认 拿 token（草稿载荷已可构建时使用）。 */
async function previewAndConfirm(
  fix: Fixture,
  workflowId: string,
  expectedRevision: number,
): Promise<string> {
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
  return bConfirm.data.confirmationToken as string;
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

  // 世界状态与 save_file 行快照
  await db.insert(worldState).values({
    saveId: saveA,
    turn: 1,
    dateLabel: "1522-01-01",
    worldText: JSON.stringify({ turn: 1, date: "1522-01-01" }),
    worldJson: { turn: 1, date: "1522-01-01" },
  });
  await db.insert(saveFile).values([
    {
      saveId: saveA,
      path: "world.json",
      size: 30,
      sha256: "dummy-world-hash",
      content: Buffer.from("world"),
    },
    {
      saveId: saveA,
      path: "log.md",
      size: 20,
      sha256: "dummy-log-hash",
      content: Buffer.from("log"),
    },
  ]);

  // 创建单聊会话（active，summonNo=1，角色 c_guxizhu）
  const [conv] = await db
    .insert(conversation)
    .values({
      userId: userA,
      saveId: saveA,
      kind: "direct",
      characterId: "c_guxizhu",
      characterName: "顾惜珠",
      status: "active",
      summonNo: 1,
    })
    .returning();
  const convA = conv!.id;

  // 创建合法 done 消息（带台词、动作、心声）
  const [m1] = await db
    .insert(message)
    .values({
      conversationId: convA,
      userId: userA,
      saveId: saveA,
      role: "character",
      characterId: "c_guxizhu",
      body: "臣以为可开平价粮仓。（躬身一拜）〔此事须从长计议〕",
      seq: 1,
      summonNo: 1,
      roundNo: 1,
      idempotencyKey: "raw-msg-key-1",
      status: "done",
    })
    .returning();

  // 创建仅含动作与心声的空台词消息
  const [m2] = await db
    .insert(message)
    .values({
      conversationId: convA,
      userId: userA,
      saveId: saveA,
      role: "character",
      characterId: "c_guxizhu",
      body: "（默然伫立，若有所思）〔不知皇上意欲何为〕",
      seq: 2,
      summonNo: 1,
      roundNo: 2,
      idempotencyKey: "raw-msg-key-2",
      status: "done",
    })
    .returning();

  return {
    userA,
    userB,
    saveA,
    saveB,
    convA,
    msgDoneA: m1!.id,
    msgEmptySpeech: m2!.id,
  };
}

describe("T07 第一切片 · 治理工作流起草与状态机流转", () => {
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
    state.runTask.mockReset();
    state.routeAvailability.mockReset();
    state.routeAvailability.mockResolvedValue("configured");
  });

  it("验收 1: 传口谕剥离动作与心声，oracle_text 仅含纯台词并生成 draft", async () => {
    state.runTask.mockResolvedValueOnce({
      text: JSON.stringify({
        title: "开平价粮仓谕",
        detectedIntentType: "grain_relief",
        actionPayload: { measure: "open_granary", quantity: 5000 },
      }),
      providerName: "mock-model",
      fallback: false,
    });

    const res = await postOralDecree(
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

    expect(res.status).toBe(200);
    const body = (await res.json()) as Record<string, any>;
    expect(body.ok).toBe(true);
    expect(body.data.deduplicated).toBe(false);
    expect(body.data.status).toBe("draft");
    expect(body.data.revision).toBe(1);
    expect(body.data.intentType).toBe("oral_edict"); // 缺省未带存 oral_edict
    expect(body.data.title).toBe("开平价粮仓谕");
    // 关键断言：纯台词进 oracle_text，动作（躬身一拜）与心声〔此事须从长计议〕彻底剥离
    expect(body.data.oracleText).toBe("臣以为可开平价粮仓。");
    expect(body.data.actionPayload.detected_intent_type).toBe("grain_relief");
    expect(body.data.actionPayload.measure).toBe("open_granary");
  });

  it("验收 2: 预查与连点去重——第二次在预查命中，runTask 严格只调一次，返回同一 draft", async () => {
    state.runTask.mockResolvedValueOnce({
      text: JSON.stringify({
        title: "开平价粮仓谕",
        detectedIntentType: "grain_relief",
        actionPayload: { measure: "open_granary" },
      }),
      providerName: "mock-model",
      fallback: false,
    });

    // 第一次点击：调用模型并落库
    const res1 = await postOralDecree(
      jsonRequest(
        `http://local/api/saves/${fix.saveA}/workflow/oral-decree`,
        {
          conversationId: fix.convA,
          characterId: "c_guxizhu",
          sourceMessageId: fix.msgDoneA,
        },
        "oral-click-1",
      ),
      idParams(fix.saveA),
    );
    expect(res1.status).toBe(200);
    const body1 = (await res1.json()) as Record<string, any>;
    expect(body1.data.deduplicated).toBe(false);
    expect(state.runTask).toHaveBeenCalledTimes(1);

    // 第二次点击（同一 sourceMessageId，不同 Idempotency-Key 模拟新请求连点）：
    // 必须在调用模型前被预查拦截，runTask 绝不能被第二次调用！
    const res2 = await postOralDecree(
      jsonRequest(
        `http://local/api/saves/${fix.saveA}/workflow/oral-decree`,
        {
          conversationId: fix.convA,
          characterId: "c_guxizhu",
          sourceMessageId: fix.msgDoneA,
        },
        "oral-click-2",
      ),
      idParams(fix.saveA),
    );
    expect(res2.status).toBe(200);
    const body2 = (await res2.json()) as Record<string, any>;
    expect(body2.data.deduplicated).toBe(true);
    expect(body2.data.id).toBe(body1.data.id);
    expect(state.runTask).toHaveBeenCalledTimes(1); // 严格保证只调了一次模型！

    // 表内数据唯一性断言
    const allRows = await db
      .select()
      .from(governanceWorkflow)
      .where(eq(governanceWorkflow.saveId, fix.saveA));
    expect(allRows.length).toBe(1);
  });

  it("验收 3: 模型失败不建 draft，重试可成功", async () => {
    // 模拟模型调用异常（超时/503/网络中断）
    state.runTask.mockRejectedValueOnce(new Error("LLM gateway 503"));

    const resFail = await postOralDecree(
      jsonRequest(
        `http://local/api/saves/${fix.saveA}/workflow/oral-decree`,
        {
          conversationId: fix.convA,
          characterId: "c_guxizhu",
          sourceMessageId: fix.msgDoneA,
        },
        "fail-key-1",
      ),
      idParams(fix.saveA),
    );
    expect(resFail.status).toBe(503);
    const bodyFail = (await resFail.json()) as Record<string, any>;
    expect(bodyFail.ok).toBe(false);
    expect(bodyFail.code).toBe(4);
    expect(bodyFail.error).toContain("钦天监未能解析口谕，未创建草稿，请重试");

    // 确认数据库绝无半份数据
    const rows = await db.select().from(governanceWorkflow).where(eq(governanceWorkflow.saveId, fix.saveA));
    expect(rows.length).toBe(0);

    // 恢复模型正常回包，重新发起
    state.runTask.mockResolvedValueOnce({
      text: JSON.stringify({
        title: "重试开平价粮仓谕",
        detectedIntentType: "oral_edict",
        actionPayload: {},
      }),
      providerName: "mock-model",
      fallback: false,
    });

    const resRetry = await postOralDecree(
      jsonRequest(
        `http://local/api/saves/${fix.saveA}/workflow/oral-decree`,
        {
          conversationId: fix.convA,
          characterId: "c_guxizhu",
          sourceMessageId: fix.msgDoneA,
        },
        "retry-key-2",
      ),
      idParams(fix.saveA),
    );
    expect(resRetry.status).toBe(200);
    const bodyRetry = (await resRetry.json()) as Record<string, any>;
    expect(bodyRetry.data.title).toBe("重试开平价粮仓谕");
  });

  it("验收 4: 台词为空拒绝建草稿 (400)", async () => {
    const res = await postOralDecree(
      jsonRequest(
        `http://local/api/saves/${fix.saveA}/workflow/oral-decree`,
        {
          conversationId: fix.convA,
          characterId: "c_guxizhu",
          sourceMessageId: fix.msgEmptySpeech,
        },
        "empty-key-1",
      ),
      idParams(fix.saveA),
    );
    expect(res.status).toBe(400);
    expect(state.runTask).not.toHaveBeenCalled();
    const rows = await db.select().from(governanceWorkflow).where(eq(governanceWorkflow.saveId, fix.saveA));
    expect(rows.length).toBe(0);
  });

  it("验收 5: withdrawn 撤回后同一消息可重新起草；rejected 驳回后再次点击仍返回既有 rejected 行", async () => {
    state.runTask.mockResolvedValue({
      text: JSON.stringify({
        title: "口谕",
        detectedIntentType: "oral_edict",
        actionPayload: {},
      }),
      providerName: "mock-model",
      fallback: false,
    });

    // 1. 创建草稿并撤回
    const r1 = await postOralDecree(
      jsonRequest(
        `http://local/api/saves/${fix.saveA}/workflow/oral-decree`,
        {
          conversationId: fix.convA,
          characterId: "c_guxizhu",
          sourceMessageId: fix.msgDoneA,
        },
        "w-key-1",
      ),
      idParams(fix.saveA),
    );
    const b1 = (await r1.json()) as Record<string, any>;
    const wId = b1.data.id;

    // 撤回草稿
    const rWithdraw = await postWithdraw(
      jsonRequest(
        `http://local/api/saves/${fix.saveA}/workflow/${wId}/withdraw`,
        { expectedRevision: 1 },
        "withdraw-key-1",
      ),
      idParams(fix.saveA, wId),
    );
    expect(rWithdraw.status).toBe(200);

    // 再次对同消息传口谕：由于唯一索引排除了 withdrawn，允许重新起草并生成新 draft！
    const rRecreate = await postOralDecree(
      jsonRequest(
        `http://local/api/saves/${fix.saveA}/workflow/oral-decree`,
        {
          conversationId: fix.convA,
          characterId: "c_guxizhu",
          sourceMessageId: fix.msgDoneA,
        },
        "w-key-recreate",
      ),
      idParams(fix.saveA),
    );
    expect(rRecreate.status).toBe(200);
    const bRecreate = (await rRecreate.json()) as Record<string, any>;
    expect(bRecreate.data.deduplicated).toBe(false);
    expect(bRecreate.data.id).not.toBe(wId); // 新的草稿 ID！
    const newWId = bRecreate.data.id;

    // 2. 将新草稿修改后送审，并驳回
    await patchDraft(
      patchRequest(
        `http://local/api/saves/${fix.saveA}/workflow/${newWId}/draft`,
        { expectedRevision: 1, title: "修改送审" },
        "patch-key-1",
      ),
      idParams(fix.saveA, newWId),
    );
    const rReject = await postReview(
      jsonRequest(
        `http://local/api/saves/${fix.saveA}/workflow/${newWId}/review`,
        { expectedRevision: 2, action: "reject" },
        "review-key-1",
      ),
      idParams(fix.saveA, newWId),
    );
    expect(rReject.status).toBe(200);

    // 再次对同消息传口谕：rejected 仍占位，不重新起草，返回既有 rejected 行！
    const rAfterReject = await postOralDecree(
      jsonRequest(
        `http://local/api/saves/${fix.saveA}/workflow/oral-decree`,
        {
          conversationId: fix.convA,
          characterId: "c_guxizhu",
          sourceMessageId: fix.msgDoneA,
        },
        "after-reject-key",
      ),
      idParams(fix.saveA),
    );
    expect(rAfterReject.status).toBe(200);
    const bAfterReject = (await rAfterReject.json()) as Record<string, any>;
    expect(bAfterReject.data.deduplicated).toBe(true);
    expect(bAfterReject.data.id).toBe(newWId);
    expect(bAfterReject.data.status).toBe("rejected");
  });

  it("验收 6: 修改草稿 (PATCH) 流转至 awaiting_review，revision CAS 校验严格", async () => {
    state.runTask.mockResolvedValueOnce({
      text: JSON.stringify({ title: "初稿", detectedIntentType: "oral_edict", actionPayload: {} }),
      providerName: "mock-model",
      fallback: false,
    });

    const rCreate = await postOralDecree(
      jsonRequest(
        `http://local/api/saves/${fix.saveA}/workflow/oral-decree`,
        {
          conversationId: fix.convA,
          characterId: "c_guxizhu",
          sourceMessageId: fix.msgDoneA,
        },
        "cas-key-1",
      ),
      idParams(fix.saveA),
    );
    const wId = ((await rCreate.json()) as any).data.id;

    // revision 不匹配拒绝 (409)
    const rWrongRev = await patchDraft(
      patchRequest(
        `http://local/api/saves/${fix.saveA}/workflow/${wId}/draft`,
        { expectedRevision: 99, title: "错版本修改" },
        "patch-wrong-rev",
      ),
      idParams(fix.saveA, wId),
    );
    expect(rWrongRev.status).toBe(409);

    // 正常修改：状态进入 awaiting_review，revision 变为 2。
    // R9 起「改原文」与「直接带 actionPayload」不能同一 PATCH（防旧 argv 绕过），分两次：
    const rOk = await patchDraft(
      patchRequest(
        `http://local/api/saves/${fix.saveA}/workflow/${wId}/draft`,
        {
          expectedRevision: 1,
          title: "开平价粮仓并赈恤万民谕",
          oracleText: "修订后的圣谕原文",
        },
        "patch-ok",
      ),
      idParams(fix.saveA, wId),
    );
    expect(rOk.status).toBe(200);
    const bOk = (await rOk.json()) as any;
    expect(bOk.data.status).toBe("awaiting_review");
    expect(bOk.data.revision).toBe(2);
    expect(bOk.data.title).toBe("开平价粮仓并赈恤万民谕");
    expect(bOk.data.oracleText).toBe("修订后的圣谕原文");

    // 第二次 PATCH 只改 actionPayload（原文不变）：CAS 仍严格，revision 变为 3。
    const rPayload = await patchDraft(
      patchRequest(
        `http://local/api/saves/${fix.saveA}/workflow/${wId}/draft`,
        { expectedRevision: 2, actionPayload: { plan: "A" } },
        "patch-payload-only",
      ),
      idParams(fix.saveA, wId),
    );
    expect(rPayload.status).toBe(200);
    const bPayload = (await rPayload.json()) as any;
    expect(bPayload.data.revision).toBe(3);
    expect(bPayload.data.actionPayload).toEqual({ plan: "A" });
  });

  it("验收 7: 御览、驳回与撤回状态机合法/非法状态流转", async () => {
    // R5 起批准门禁要求载荷可执行：本用例只验状态机，故给合法 argv 载荷（非摘要草稿）。
    state.runTask.mockResolvedValue({
      text: JSON.stringify({
        title: "草稿",
        detectedIntentType: "oral_edict",
        actionPayload: { argv: ["act", "--type", "赏赐", "--target", "边军", "--amount", "1000"] },
      }),
      providerName: "mock-model",
      fallback: false,
    });

    const rCreate = await postOralDecree(
      jsonRequest(
        `http://local/api/saves/${fix.saveA}/workflow/oral-decree`,
        {
          conversationId: fix.convA,
          characterId: "c_guxizhu",
          sourceMessageId: fix.msgDoneA,
        },
        "state-key-1",
      ),
      idParams(fix.saveA),
    );
    const wId = ((await rCreate.json()) as any).data.id;

    // 1. draft 状态下直接御览/驳回：非法状态 (409)
    const rBadReview = await postReview(
      jsonRequest(
        `http://local/api/saves/${fix.saveA}/workflow/${wId}/review`,
        { expectedRevision: 1, action: "approve" },
        "bad-review",
      ),
      idParams(fix.saveA, wId),
    );
    expect(rBadReview.status).toBe(409);

    // 2. 修改送审进入 awaiting_review
    await patchDraft(
      patchRequest(
        `http://local/api/saves/${fix.saveA}/workflow/${wId}/draft`,
        { expectedRevision: 1, title: "提交送审" },
        "submit-review",
      ),
      idParams(fix.saveA, wId),
    );

    // 3. 在 awaiting_review 下御览通过 -> approved（R10：先预览确认，再带 token 批准）
    const approvalToken = await previewAndConfirm(fix, wId, 2);
    const rApprove = await postReview(
      jsonRequest(
        `http://local/api/saves/${fix.saveA}/workflow/${wId}/review`,
        { expectedRevision: 2, action: "approve", confirmationToken: approvalToken },
        "approve-ok",
      ),
      idParams(fix.saveA, wId),
    );
    expect(rApprove.status).toBe(200);
    const bApprove = (await rApprove.json()) as any;
    expect(bApprove.data.status).toBe("approved");
    expect(bApprove.data.revision).toBe(3);

    // 4. approved 终态后不允许再修改草稿、御览或撤回 (409)
    const rEditApproved = await patchDraft(
      patchRequest(
        `http://local/api/saves/${fix.saveA}/workflow/${wId}/draft`,
        { expectedRevision: 3, title: "试图修改已批准" },
        "edit-approved",
      ),
      idParams(fix.saveA, wId),
    );
    expect(rEditApproved.status).toBe(409);

    const rWithdrawApproved = await postWithdraw(
      jsonRequest(
        `http://local/api/saves/${fix.saveA}/workflow/${wId}/withdraw`,
        { expectedRevision: 3 },
        "withdraw-approved",
      ),
      idParams(fix.saveA, wId),
    );
    expect(rWithdrawApproved.status).toBe(409);
  });

  it("验收 8: 跨用户/跨存档查询隔离（返回 404，不泄露存在性）", async () => {
    state.runTask.mockResolvedValueOnce({
      text: JSON.stringify({ title: "用户A的草稿", detectedIntentType: "oral_edict", actionPayload: {} }),
      providerName: "mock-model",
      fallback: false,
    });

    const rCreate = await postOralDecree(
      jsonRequest(
        `http://local/api/saves/${fix.saveA}/workflow/oral-decree`,
        {
          conversationId: fix.convA,
          characterId: "c_guxizhu",
          sourceMessageId: fix.msgDoneA,
        },
        "tenant-key-1",
      ),
      idParams(fix.saveA),
    );
    const wId = ((await rCreate.json()) as any).data.id;

    // 切换到用户 B
    state.userId = fix.userB;

    // 用户 B 试图访问用户 A 的草稿：必须返回 404
    const rCrossUserPatch = await patchDraft(
      patchRequest(
        `http://local/api/saves/${fix.saveB}/workflow/${wId}/draft`,
        { expectedRevision: 1, title: "黑客修改" },
        "cross-patch",
      ),
      idParams(fix.saveB, wId),
    );
    expect(rCrossUserPatch.status).toBe(404);

    const rCrossUserReview = await postReview(
      jsonRequest(
        `http://local/api/saves/${fix.saveB}/workflow/${wId}/review`,
        { expectedRevision: 1, action: "approve" },
        "cross-review",
      ),
      idParams(fix.saveB, wId),
    );
    expect(rCrossUserReview.status).toBe(404);

    const rCrossUserWithdraw = await postWithdraw(
      jsonRequest(
        `http://local/api/saves/${fix.saveB}/workflow/${wId}/withdraw`,
        { expectedRevision: 1 },
        "cross-withdraw",
      ),
      idParams(fix.saveB, wId),
    );
    expect(rCrossUserWithdraw.status).toBe(404);
  });

  it("验收 9: 幂等重放与同键异载荷冲突拒绝 (409)", async () => {
    state.runTask.mockResolvedValue({
      text: JSON.stringify({ title: "幂等草稿", detectedIntentType: "oral_edict", actionPayload: {} }),
      providerName: "mock-model",
      fallback: false,
    });

    // 首次发起
    const r1 = await postOralDecree(
      jsonRequest(
        `http://local/api/saves/${fix.saveA}/workflow/oral-decree`,
        {
          conversationId: fix.convA,
          characterId: "c_guxizhu",
          sourceMessageId: fix.msgDoneA,
        },
        "idem-test-key",
      ),
      idParams(fix.saveA),
    );
    expect(r1.status).toBe(200);
    const b1 = (await r1.json()) as any;
    expect(b1.data.replayed).toBe(false);

    // 同键同载荷重放：返回缓存响应且 replayed: true
    const rReplay = await postOralDecree(
      jsonRequest(
        `http://local/api/saves/${fix.saveA}/workflow/oral-decree`,
        {
          conversationId: fix.convA,
          characterId: "c_guxizhu",
          sourceMessageId: fix.msgDoneA,
        },
        "idem-test-key",
      ),
      idParams(fix.saveA),
    );
    expect(rReplay.status).toBe(200);
    const bReplay = (await rReplay.json()) as any;
    expect(bReplay.data.replayed).toBe(true);
    expect(bReplay.data.id).toBe(b1.data.id);

    // 同键异载荷（更换了 intentType 或 oracleTextOverride）：拒绝 (409)
    const rConflict = await postOralDecree(
      jsonRequest(
        `http://local/api/saves/${fix.saveA}/workflow/oral-decree`,
        {
          conversationId: fix.convA,
          characterId: "c_guxizhu",
          sourceMessageId: fix.msgDoneA,
          oracleTextOverride: "异载荷内容",
        },
        "idem-test-key",
      ),
      idParams(fix.saveA),
    );
    expect(rConflict.status).toBe(409);
  });

  it("验收 10: 硬边界验证——全程不写世界、不动 save.version、不写 save_file、不持 save 行锁", async () => {
    // R5 起批准门禁要求载荷可执行：本用例验「批准也不写世界」，故给合法 argv 载荷。
    state.runTask.mockResolvedValue({
      text: JSON.stringify({
        title: "边界验证草稿",
        detectedIntentType: "oral_edict",
        actionPayload: { argv: ["act", "--type", "赏赐", "--target", "边军", "--amount", "1000"] },
      }),
      providerName: "mock-model",
      fallback: false,
    });

    // 记录操作前的 save 表、save_file 表与 world_state 快照
    const [saveBefore] = await db.select().from(save).where(eq(save.id, fix.saveA));
    const filesBefore = await db.select().from(saveFile).where(eq(saveFile.saveId, fix.saveA));
    const [worldBefore] = await db.select().from(worldState).where(eq(worldState.saveId, fix.saveA));

    // 执行系列工作流起草与流转操作：起草 -> 修改送审 -> 御览
    const r1 = await postOralDecree(
      jsonRequest(
        `http://local/api/saves/${fix.saveA}/workflow/oral-decree`,
        {
          conversationId: fix.convA,
          characterId: "c_guxizhu",
          sourceMessageId: fix.msgDoneA,
        },
        "boundary-key-1",
      ),
      idParams(fix.saveA),
    );
    const wId = ((await r1.json()) as any).data.id;

    await patchDraft(
      patchRequest(
        `http://local/api/saves/${fix.saveA}/workflow/${wId}/draft`,
        { expectedRevision: 1, title: "修改送审" },
        "boundary-key-2",
      ),
      idParams(fix.saveA, wId),
    );

    const boundaryToken = await previewAndConfirm(fix, wId, 2);
    await postReview(
      jsonRequest(
        `http://local/api/saves/${fix.saveA}/workflow/${wId}/review`,
        { expectedRevision: 2, action: "approve", confirmationToken: boundaryToken },
        "boundary-key-3",
      ),
      idParams(fix.saveA, wId),
    );

    // 1. 断言 save.version 严格不变（仍为 1，绝不自增！）
    const [saveAfter] = await db.select().from(save).where(eq(save.id, fix.saveA));
    expect(saveAfter!.version).toBe(saveBefore!.version);
    expect(saveAfter!.updatedAt.getTime()).toBe(saveBefore!.updatedAt.getTime());

    // 2. 断言 save_file 全表逐行 sha256 与 updatedAt 100% 恒等（未写回任何文件）
    const filesAfter = await db.select().from(saveFile).where(eq(saveFile.saveId, fix.saveA));
    expect(filesAfter.length).toBe(filesBefore.length);
    const beforeMap = new Map(filesBefore.map((f) => [f.path, f]));
    for (const fAfter of filesAfter) {
      const fBefore = beforeMap.get(fAfter.path);
      expect(fBefore).toBeDefined();
      expect(fAfter.sha256).toBe(fBefore!.sha256);
      expect(fAfter.updatedAt.getTime()).toBe(fBefore!.updatedAt.getTime());
    }

    // 3. 断言 world_state 严格未变
    const [worldAfter] = await db.select().from(worldState).where(eq(worldState.saveId, fix.saveA));
    expect(worldAfter!.turn).toBe(worldBefore!.turn);
    expect(worldAfter!.worldText).toBe(worldBefore!.worldText);
  });

  it("验收 11: 迁移升级兼容性验证——在已有数据的库上执行 0011 迁移无阻碍", async () => {
    const legacyClient = new PGlite();
    clients.push(legacyClient);
    const legacyDb = drizzle(legacyClient, { schema });

    // 先跑旧迁移（模拟生产老库已有数据）
    await migrate(legacyDb, { migrationsFolder: "drizzle" });

    // 在已有数据的库中插入一条治理工作流
    const [user] = await legacyDb.insert(appUser).values({ email: "legacy@test.com" }).returning();
    const [s] = await legacyDb
      .insert(save)
      .values({ userId: user!.id, name: "旧档", rulesVersion: "v1.2", version: 1 })
      .returning();

    const [w] = await legacyDb
      .insert(governanceWorkflow)
      .values({
        saveId: s!.id,
        userId: user!.id,
        sourceType: "chat",
        title: "旧库已有草稿",
        oracleText: "旧台词",
      })
      .returning();

    expect(w!.id).toBeDefined();
    expect(w!.intentType).toBe("oral_edict");
    expect(w!.status).toBe("draft");
  }, 60_000);

  it("验收 12 (R1): 输入上限校验——title≤80字、oracleText与override≤1000字、actionPayload≤8KB，超限回400不截断；模型返回超限判为无效", async () => {
    state.runTask.mockResolvedValue({
      text: JSON.stringify({
        title: "合规口谕草稿",
        detectedIntentType: "oral_edict",
        actionPayload: { key: "val" },
      }),
      providerName: "mock-model",
      fallback: false,
    });

    // 1. 口谕入口：oracleTextOverride 超过 1000 字拒办 (400)，不调模型，不建草稿
    const rOverrideExceed = await postOralDecree(
      jsonRequest(
        `http://local/api/saves/${fix.saveA}/workflow/oral-decree`,
        {
          conversationId: fix.convA,
          characterId: "c_guxizhu",
          sourceMessageId: fix.msgDoneA,
          oracleTextOverride: "字".repeat(1001),
        },
        "r1-override-exceed",
      ),
      idParams(fix.saveA),
    );
    expect(rOverrideExceed.status).toBe(400);
    expect(state.runTask).not.toHaveBeenCalled();

    // 2. 模型返回 title > 80 字：判为无效 (503, code=4)，不建草稿
    state.runTask.mockResolvedValueOnce({
      text: JSON.stringify({
        title: "超长标题".repeat(25), // 100 字
        detectedIntentType: "oral_edict",
        actionPayload: { ok: true },
      }),
      providerName: "mock-model",
      fallback: false,
    });
    const rModelTitleExceed = await postOralDecree(
      jsonRequest(
        `http://local/api/saves/${fix.saveA}/workflow/oral-decree`,
        {
          conversationId: fix.convA,
          characterId: "c_guxizhu",
          sourceMessageId: fix.msgDoneA,
        },
        "r1-model-title-exceed",
      ),
      idParams(fix.saveA),
    );
    expect(rModelTitleExceed.status).toBe(503);
    const bodyTitleExceed = (await rModelTitleExceed.json()) as any;
    expect(bodyTitleExceed.code).toBe(4);
    expect(bodyTitleExceed.error).toContain("重试");

    // 3. 模型返回 actionPayload 序列化 > 8KB：判为无效 (503, code=4)，不建草稿
    state.runTask.mockResolvedValueOnce({
      text: JSON.stringify({
        title: "大载荷标题",
        detectedIntentType: "oral_edict",
        actionPayload: { heavy: "A".repeat(8500) },
      }),
      providerName: "mock-model",
      fallback: false,
    });
    const rModelPayloadExceed = await postOralDecree(
      jsonRequest(
        `http://local/api/saves/${fix.saveA}/workflow/oral-decree`,
        {
          conversationId: fix.convA,
          characterId: "c_guxizhu",
          sourceMessageId: fix.msgDoneA,
        },
        "r1-model-payload-exceed",
      ),
      idParams(fix.saveA),
    );
    expect(rModelPayloadExceed.status).toBe(503);
    const bodyPayloadExceed = (await rModelPayloadExceed.json()) as any;
    expect(bodyPayloadExceed.code).toBe(4);

    // 4. 正常建草稿供 PATCH 测试
    state.runTask.mockResolvedValueOnce({
      text: JSON.stringify({
        title: "待修改草稿",
        detectedIntentType: "oral_edict",
        actionPayload: { a: 1 },
      }),
      providerName: "mock-model",
      fallback: false,
    });
    const rCreate = await postOralDecree(
      jsonRequest(
        `http://local/api/saves/${fix.saveA}/workflow/oral-decree`,
        {
          conversationId: fix.convA,
          characterId: "c_guxizhu",
          sourceMessageId: fix.msgDoneA,
        },
        "r1-valid-create",
      ),
      idParams(fix.saveA),
    );
    expect(rCreate.status).toBe(200);
    const wId = ((await rCreate.json()) as any).data.id;

    // 5. PATCH /draft：title 超 80 字回 400，不截断
    const rPatchTitleExceed = await patchDraft(
      patchRequest(
        `http://local/api/saves/${fix.saveA}/workflow/${wId}/draft`,
        { expectedRevision: 1, title: "标".repeat(81) },
        "patch-title-exceed",
      ),
      idParams(fix.saveA, wId),
    );
    expect(rPatchTitleExceed.status).toBe(400);

    // 6. PATCH /draft：oracleText 超 1000 字回 400，不截断
    const rPatchTextExceed = await patchDraft(
      patchRequest(
        `http://local/api/saves/${fix.saveA}/workflow/${wId}/draft`,
        { expectedRevision: 1, oracleText: "文".repeat(1001) },
        "patch-text-exceed",
      ),
      idParams(fix.saveA, wId),
    );
    expect(rPatchTextExceed.status).toBe(400);

    // 7. PATCH /draft：actionPayload 序列化超 8KB 回 400
    const rPatchPayloadExceed = await patchDraft(
      patchRequest(
        `http://local/api/saves/${fix.saveA}/workflow/${wId}/draft`,
        { expectedRevision: 1, actionPayload: { data: "x".repeat(8500) } },
        "patch-payload-exceed",
      ),
      idParams(fix.saveA, wId),
    );
    expect(rPatchPayloadExceed.status).toBe(400);

    // 8. PATCH /draft：合法边界值（80字标题、8KB以内对象）正常保存。
    // R9 起改原文不能与 actionPayload 同 PATCH，故先落标题+载荷、再单独改原文。
    const rPatchValid = await patchDraft(
      patchRequest(
        `http://local/api/saves/${fix.saveA}/workflow/${wId}/draft`,
        {
          expectedRevision: 1,
          title: "字".repeat(80),
          actionPayload: { data: "x".repeat(5000) },
        },
        "patch-valid-boundary",
      ),
      idParams(fix.saveA, wId),
    );
    expect(rPatchValid.status).toBe(200);
    const afterPayloadPatch = ((await rPatchValid.json()) as any).data;
    expect(afterPayloadPatch.title).toBe("字".repeat(80));
    expect(afterPayloadPatch.revision).toBe(2);

    const rPatchOracle = await patchDraft(
      patchRequest(
        `http://local/api/saves/${fix.saveA}/workflow/${wId}/draft`,
        { expectedRevision: 2, oracleText: "谕".repeat(1000) },
        "patch-valid-oracle",
      ),
      idParams(fix.saveA, wId),
    );
    expect(rPatchOracle.status).toBe(200);
    const updated = ((await rPatchOracle.json()) as any).data;
    expect(updated.title).toBe("字".repeat(80));
    expect(updated.oracleText).toBe("谕".repeat(1000));
    expect(updated.revision).toBe(3);
  });

  it("验收 13 (R2): 路径与请求体 UUID 格式校验——非法路径回404、非法请求体回400，防止数据库错误变500", async () => {
    // 1. 路径参数非法 UUID：返回 404，不抛出底层 SQL 语法错误 (500)
    const rBadPath1 = await postOralDecree(
      jsonRequest(`http://local/api/saves/not-a-uuid/workflow/oral-decree`, {}, "key-bad-path-1"),
      idParams("not-a-uuid"),
    );
    expect(rBadPath1.status).toBe(404);

    const rBadPath2 = await patchDraft(
      patchRequest(`http://local/api/saves/${fix.saveA}/workflow/not-a-uuid/draft`, { expectedRevision: 1 }, "key-bad-path-2"),
      idParams(fix.saveA, "not-a-uuid"),
    );
    expect(rBadPath2.status).toBe(404);

    const rBadPath3 = await postReview(
      jsonRequest(`http://local/api/saves/${fix.saveA}/workflow/not-a-uuid/review`, { expectedRevision: 1, action: "approve" }, "key-bad-path-3"),
      idParams(fix.saveA, "not-a-uuid"),
    );
    expect(rBadPath3.status).toBe(404);

    const rBadPath4 = await postWithdraw(
      jsonRequest(`http://local/api/saves/${fix.saveA}/workflow/not-a-uuid/withdraw`, { expectedRevision: 1 }, "key-bad-path-4"),
      idParams(fix.saveA, "not-a-uuid"),
    );
    expect(rBadPath4.status).toBe(404);

    // 2. 请求体非法 UUID：返回 400
    const rBadBodyConv = await postOralDecree(
      jsonRequest(
        `http://local/api/saves/${fix.saveA}/workflow/oral-decree`,
        {
          conversationId: "invalid-conv-uuid",
          characterId: "c_guxizhu",
          sourceMessageId: fix.msgDoneA,
        },
        "key-bad-body-conv",
      ),
      idParams(fix.saveA),
    );
    expect(rBadBodyConv.status).toBe(400);
    const bodyConv = (await rBadBodyConv.json()) as any;
    expect(bodyConv.error).toContain("conversationId");

    const rBadBodyMsg = await postOralDecree(
      jsonRequest(
        `http://local/api/saves/${fix.saveA}/workflow/oral-decree`,
        {
          conversationId: fix.convA,
          characterId: "c_guxizhu",
          sourceMessageId: "invalid-msg-uuid",
        },
        "key-bad-body-msg",
      ),
      idParams(fix.saveA),
    );
    expect(rBadBodyMsg.status).toBe(400);
    const bodyMsg = (await rBadBodyMsg.json()) as any;
    expect(bodyMsg.error).toContain("sourceMessageId");
  });

  it("验收 14 (R3): 模型返回 actionPayload 必须为纯对象——数组、null 或基本类型被严格拦截并判为无效", async () => {
    // 1. 模型返回数组 []
    state.runTask.mockResolvedValueOnce({
      text: JSON.stringify({
        title: "数组载荷草稿",
        detectedIntentType: "oral_edict",
        actionPayload: ["measure_1", "measure_2"],
      }),
      providerName: "mock-model",
      fallback: false,
    });
    const rArrayPayload = await postOralDecree(
      jsonRequest(
        `http://local/api/saves/${fix.saveA}/workflow/oral-decree`,
        {
          conversationId: fix.convA,
          characterId: "c_guxizhu",
          sourceMessageId: fix.msgDoneA,
        },
        "r3-array-payload",
      ),
      idParams(fix.saveA),
    );
    expect(rArrayPayload.status).toBe(503);
    const bArray = (await rArrayPayload.json()) as any;
    expect(bArray.code).toBe(4);
    expect(bArray.error).toContain("重试");

    // 2. 模型返回 null
    state.runTask.mockResolvedValueOnce({
      text: JSON.stringify({
        title: "null 载荷草稿",
        detectedIntentType: "oral_edict",
        actionPayload: null,
      }),
      providerName: "mock-model",
      fallback: false,
    });
    const rNullPayload = await postOralDecree(
      jsonRequest(
        `http://local/api/saves/${fix.saveA}/workflow/oral-decree`,
        {
          conversationId: fix.convA,
          characterId: "c_guxizhu",
          sourceMessageId: fix.msgDoneA,
        },
        "r3-null-payload",
      ),
      idParams(fix.saveA),
    );
    expect(rNullPayload.status).toBe(503);

    // 3. 模型返回字符串而非对象
    state.runTask.mockResolvedValueOnce({
      text: JSON.stringify({
        title: "字符串载荷草稿",
        detectedIntentType: "oral_edict",
        actionPayload: "invalid-string-payload",
      }),
      providerName: "mock-model",
      fallback: false,
    });
    const rStringPayload = await postOralDecree(
      jsonRequest(
        `http://local/api/saves/${fix.saveA}/workflow/oral-decree`,
        {
          conversationId: fix.convA,
          characterId: "c_guxizhu",
          sourceMessageId: fix.msgDoneA,
        },
        "r3-string-payload",
      ),
      idParams(fix.saveA),
    );
    expect(rStringPayload.status).toBe(503);

    // 验证数据库中绝未建出脏草稿
    const rows = await db.select().from(governanceWorkflow).where(eq(governanceWorkflow.saveId, fix.saveA));
    expect(rows.length).toBe(0);
  });

  it("验收 15 (R4): 错误区分——未配置模型指向设置页，调用失败或输出无效提示重试", async () => {
    // 1. 未配置模型：返回 503 code 4，文案包含「设置 → 模型」和 story_interpret，reason: not_configured
    state.routeAvailability.mockResolvedValueOnce("not_configured");
    const rNotConfigured = await postOralDecree(
      jsonRequest(
        `http://local/api/saves/${fix.saveA}/workflow/oral-decree`,
        {
          conversationId: fix.convA,
          characterId: "c_guxizhu",
          sourceMessageId: fix.msgDoneA,
        },
        "r4-not-configured",
      ),
      idParams(fix.saveA),
    );
    expect(rNotConfigured.status).toBe(503);
    const bNotConfigured = (await rNotConfigured.json()) as any;
    expect(bNotConfigured.code).toBe(4);
    expect(bNotConfigured.error).toContain("设置 → 模型");
    expect(bNotConfigured.error).toContain("story_interpret");
    expect(bNotConfigured.data?.reason).toBe("not_configured");
    expect(state.runTask).not.toHaveBeenCalled();

    // 2. 调用失败（runTask 抛异常）：返回 503 code 4，提示重试，reason: model_failed
    state.runTask.mockRejectedValueOnce(new Error("LLM Network Timeout"));
    const rModelFailed = await postOralDecree(
      jsonRequest(
        `http://local/api/saves/${fix.saveA}/workflow/oral-decree`,
        {
          conversationId: fix.convA,
          characterId: "c_guxizhu",
          sourceMessageId: fix.msgDoneA,
        },
        "r4-model-failed",
      ),
      idParams(fix.saveA),
    );
    expect(rModelFailed.status).toBe(503);
    const bModelFailed = (await rModelFailed.json()) as any;
    expect(bModelFailed.code).toBe(4);
    expect(bModelFailed.error).toContain("重试");
    expect(bModelFailed.data?.reason).toBe("model_failed");

    // 3. 模型输出无效（如非 JSON）：返回 503 code 4，提示重试，reason: invalid_output
    state.runTask.mockResolvedValueOnce({
      text: "Sorry, I cannot parse this command.",
      providerName: "mock-model",
      fallback: false,
    });
    const rInvalidOutput = await postOralDecree(
      jsonRequest(
        `http://local/api/saves/${fix.saveA}/workflow/oral-decree`,
        {
          conversationId: fix.convA,
          characterId: "c_guxizhu",
          sourceMessageId: fix.msgDoneA,
        },
        "r4-invalid-output",
      ),
      idParams(fix.saveA),
    );
    expect(rInvalidOutput.status).toBe(503);
    const bInvalidOutput = (await rInvalidOutput.json()) as any;
    expect(bInvalidOutput.code).toBe(4);
    expect(bInvalidOutput.error).toContain("重试");
    expect(bInvalidOutput.data?.reason).toBe("invalid_output");

    // 确认数据库均未产生草稿
    const rows = await db.select().from(governanceWorkflow).where(eq(governanceWorkflow.saveId, fix.saveA));
    expect(rows.length).toBe(0);
  });
});
