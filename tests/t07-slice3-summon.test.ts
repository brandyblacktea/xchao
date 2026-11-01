import { PGlite } from "@electric-sql/pglite";
import { eq } from "drizzle-orm";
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
  TASK_KEYS: ["story_interpret"] as const,
}));

import { POST as postOralDecree } from "@/app/api/saves/[id]/workflow/oral-decree/route";
import * as schema from "@/db/schema";
import { appUser, conversation, directorNote, governanceWorkflow, message, save } from "@/db/schema";
import { listWorkflowDrafts } from "@/lib/workflow/read";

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
  characterId: string;
  characterName: string;
}

function idParams(id: string): { params: Promise<{ id: string }> } {
  return { params: Promise.resolve({ id }) };
}

function jsonRequest(url: string, body: unknown, key: string): Request {
  return new Request(url, {
    method: "POST",
    headers: { "content-type": "application/json", "idempotency-key": key },
    body: JSON.stringify(body),
  });
}

async function createFixture(db: PgliteDatabase<typeof schema>): Promise<Fixture> {
  const [uA] = await db.insert(appUser).values({ email: "summon_a@example.com" }).returning();
  const [uB] = await db.insert(appUser).values({ email: "summon_b@example.com" }).returning();
  const [sA] = await db
    .insert(save)
    .values({ userId: uA!.id, name: "召见成谕档A", rulesVersion: "v1.2-s0-a2f4c0c", version: 1 })
    .returning();
  const [sB] = await db
    .insert(save)
    .values({ userId: uB!.id, name: "召见成谕档B", rulesVersion: "v1.2-s0-a2f4c0c", version: 1 })
    .returning();
  const characterId = "c_guxizhu";
  const characterName = "顾惜珠";
  const [conv] = await db
    .insert(conversation)
    .values({
      userId: uA!.id,
      saveId: sA!.id,
      kind: "direct",
      characterId,
      characterName,
      status: "active",
      summonNo: 1,
    })
    .returning();

  return {
    userA: uA!.id,
    userB: uB!.id,
    saveA: sA!.id,
    saveB: sB!.id,
    convA: conv!.id,
    characterId,
    characterName,
  };
}

async function addMessage(
  db: PgliteDatabase<typeof schema>,
  fix: Fixture,
  input: {
    seq: number;
    roundNo: number;
    role: "player" | "character";
    body: string;
    status?: "pending" | "done" | "failed";
    summonNo?: number;
    key?: string;
  },
): Promise<string> {
  const [row] = await db
    .insert(message)
    .values({
      conversationId: fix.convA,
      userId: fix.userA,
      saveId: fix.saveA,
      role: input.role,
      characterId: input.role === "character" ? fix.characterId : null,
      body: input.body,
      seq: input.seq,
      summonNo: input.summonNo ?? 1,
      roundNo: input.roundNo,
      idempotencyKey: input.key ?? `summon-msg-${input.seq}-${input.role}`,
      status: input.status ?? "done",
    })
    .returning();
  return row!.id;
}

function summonRequest(
  fix: Fixture,
  body: Record<string, unknown>,
  key: string,
): Request {
  return jsonRequest(
    `http://local/api/saves/${fix.saveA}/workflow/oral-decree`,
    { mode: "summon", conversationId: fix.convA, characterId: fix.characterId, ...body },
    key,
  );
}

function validModelReply(summary = "着工部疏浚会通河，拨银二十万两，王杲督工，不得克扣。") {
  return {
    text: JSON.stringify({
      title: "疏浚会通河并拨银谕",
      detectedIntentType: "oral_edict",
      sufficient: true,
      actionPayload: {
        summary,
        target: "工部",
        details: "王杲督工，不得克扣。",
      },
    }),
    providerName: "mock-model",
    fallback: false,
  };
}

describe("T07 第三切片 P1 · 整段召见成谕（A 线服务/API/只读）", () => {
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

  it("多轮召见：只把全部 speechOnly 台词按序送模型，导演提示/动作/心声不进 prompt，oracleText 取模型 summary", async () => {
    // 先在库里放一条导演提示，验证它不会混进成谕上下文。
    await db.insert(directorNote).values({
      conversationId: fix.convA,
      saveId: fix.saveA,
      userId: fix.userA,
      note: "导演提示：本场务必提到河工银两。",
      status: "unused",
      triggerSeq: 1,
    });

    await addMessage(db, fix, { seq: 1, roundNo: 1, role: "player", body: "朕意欲疏浚会通河，拨银二十万两。" });
    await addMessage(db, fix, {
      seq: 2,
      roundNo: 1,
      role: "character",
      body: "臣领旨。（躬身一揖）〔陛下此举恐动国本〕",
    });
    await addMessage(db, fix, { seq: 3, roundNo: 2, role: "player", body: "着工部主事王杲督工，不得克扣。" });
    // 失败/未完成的模型回复不得进入上下文。
    await addMessage(db, fix, {
      seq: 4,
      roundNo: 3,
      role: "character",
      body: "failed-secret 这句不该进 prompt",
      status: "failed",
    });

    const summary = "着工部疏浚会通河，拨银二十万两，王杲督工，不得克扣。";
    state.runTask.mockResolvedValueOnce(validModelReply(summary));

    const res = await postOralDecree(summonRequest(fix, {}, "summon-multi-1"), idParams(fix.saveA));
    expect(res.status).toBe(200);
    const body = (await res.json()) as any;

    // runTask 只调一次，且 prompt 是 story_interpret
    expect(state.runTask).toHaveBeenCalledTimes(1);
    const taskInput = state.runTask.mock.calls[0]![0] as { taskKey: string; system: string; user: string };
    expect(taskInput.taskKey).toBe("story_interpret");
    expect(taskInput.user).toContain("皇上：朕意欲疏浚会通河，拨银二十万两。");
    expect(taskInput.user).toContain("顾惜珠：臣领旨。");
    expect(taskInput.user).toContain("皇上：着工部主事王杲督工，不得克扣。");
    // 顺序按 seq
    expect(taskInput.user.indexOf("朕意欲")).toBeLessThan(taskInput.user.indexOf("臣领旨"));
    expect(taskInput.user.indexOf("臣领旨")).toBeLessThan(taskInput.user.indexOf("王杲督工"));
    // 动作、心声、导演提示、失败消息都不进 prompt
    expect(taskInput.user).not.toContain("躬身一揖");
    expect(taskInput.user).not.toContain("陛下此举恐动国本");
    expect(taskInput.user).not.toContain("导演提示：本场务必提到河工银两");
    expect(taskInput.user).not.toContain("failed-secret");

    // 落库结果：整段召见草稿 + 模型 summary 作为口谕正文（不等于任何一条原始气泡）
    expect(body.ok).toBe(true);
    expect(body.data.deduplicated).toBe(false);
    expect(body.data.oracleText).toBe(summary);
    expect(body.data.oracleText).not.toBe("朕意欲疏浚会通河，拨银二十万两。");
    expect(body.data.oracleText).not.toBe("臣领旨。");
    expect(body.data.sourceMode).toBe("summon");
    expect(body.data.conversationId).toBe(fix.convA);
    expect(body.data.summonNo).toBe(1);
    expect(body.data.sourceMessageId).toBeNull();
    expect(body.data.status).toBe("draft");
    expect(body.data.revision).toBe(1);
    expect(body.data.contextFingerprint).toMatch(/^[0-9a-f]{32}$/);
    expect(body.data.title).toBe("疏浚会通河并拨银谕");

    const rows = await db.select().from(governanceWorkflow).where(eq(governanceWorkflow.saveId, fix.saveA));
    expect(rows.length).toBe(1);
    expect(rows[0]!.sourceMode).toBe("summon");
    expect(rows[0]!.sourceMessageId).toBeNull();
    expect(rows[0]!.contextFingerprint).toBe(body.data.contextFingerprint);
    // sufficient 元字段不落库
    expect(rows[0]!.actionPayload).not.toHaveProperty("sufficient");
    expect(rows[0]!.actionPayload).toMatchObject({ summary });
  });

  it("fail closed：仅「去办/遵旨」等填充台词 → 400 INSUFFICIENT_CONTEXT，不调模型不建行", async () => {
    await addMessage(db, fix, { seq: 1, roundNo: 1, role: "player", body: "去办。" });
    await addMessage(db, fix, { seq: 2, roundNo: 1, role: "character", body: "臣遵旨。（叩首）" });
    await addMessage(db, fix, { seq: 3, roundNo: 2, role: "player", body: "遵旨，嗯。" });

    const res = await postOralDecree(summonRequest(fix, {}, "summon-filler-1"), idParams(fix.saveA));
    expect(res.status).toBe(400);
    const body = (await res.json()) as any;
    expect(body.ok).toBe(false);
    expect(body.code).toBe(2);
    expect(body.error).toContain("没有可交办的具体事项");
    expect(body.data?.errorCode).toBe("INSUFFICIENT_CONTEXT");

    expect(state.runTask).not.toHaveBeenCalled();
    const rows = await db.select().from(governanceWorkflow).where(eq(governanceWorkflow.saveId, fix.saveA));
    expect(rows.length).toBe(0);
  });

  it("fail closed：模型自报 sufficient=false（顶层或 actionPayload）也 400 零行，不落脏草稿", async () => {
    await addMessage(db, fix, { seq: 1, roundNo: 1, role: "player", body: "修缮文华殿，拨银五千两。" });

    state.runTask.mockResolvedValueOnce({
      text: JSON.stringify({
        title: "修缮文华殿",
        detectedIntentType: "oral_edict",
        sufficient: false,
        actionPayload: { summary: "模型认为信息不足" },
      }),
      providerName: "mock-model",
      fallback: false,
    });
    const resTop = await postOralDecree(summonRequest(fix, {}, "summon-insufficient-top"), idParams(fix.saveA));
    expect(resTop.status).toBe(400);
    expect(((await resTop.json()) as any).data?.errorCode).toBe("INSUFFICIENT_CONTEXT");
    expect(state.runTask).toHaveBeenCalledTimes(1);

    state.runTask.mockResolvedValueOnce({
      text: JSON.stringify({
        title: "修缮文华殿",
        detectedIntentType: "oral_edict",
        actionPayload: { sufficient: false, summary: "模型认为信息不足" },
      }),
      providerName: "mock-model",
      fallback: false,
    });
    const resPayload = await postOralDecree(
      summonRequest(fix, {}, "summon-insufficient-payload"),
      idParams(fix.saveA),
    );
    expect(resPayload.status).toBe(400);
    expect(((await resPayload.json()) as any).data?.errorCode).toBe("INSUFFICIENT_CONTEXT");

    expect(state.runTask).toHaveBeenCalledTimes(2);
    const rows = await db.select().from(governanceWorkflow).where(eq(governanceWorkflow.saveId, fix.saveA));
    expect(rows.length).toBe(0);
  });

  it("去重：同召见第二次调用不调模型；withdrawn 后重建；rejected 继续占位", async () => {
    await addMessage(db, fix, { seq: 1, roundNo: 1, role: "player", body: "命户部清查太仓积弊。" });
    state.runTask.mockResolvedValue(validModelReply("命户部清查太仓积弊。"));

    const r1 = await postOralDecree(summonRequest(fix, {}, "summon-dedupe-1"), idParams(fix.saveA));
    expect(r1.status).toBe(200);
    const b1 = (await r1.json()) as any;
    expect(b1.data.deduplicated).toBe(false);
    expect(state.runTask).toHaveBeenCalledTimes(1);

    // 同一召见第二次点击（不同幂等键）：预查命中，绝不再调模型
    const r2 = await postOralDecree(summonRequest(fix, {}, "summon-dedupe-2"), idParams(fix.saveA));
    expect(r2.status).toBe(200);
    const b2 = (await r2.json()) as any;
    expect(b2.data.deduplicated).toBe(true);
    expect(b2.data.id).toBe(b1.data.id);
    expect(state.runTask).toHaveBeenCalledTimes(1);

    // withdrawn 后可重建
    await db
      .update(governanceWorkflow)
      .set({ status: "withdrawn", revision: 2, updatedAt: new Date() })
      .where(eq(governanceWorkflow.id, b1.data.id));

    const r3 = await postOralDecree(summonRequest(fix, {}, "summon-dedupe-3"), idParams(fix.saveA));
    expect(r3.status).toBe(200);
    const b3 = (await r3.json()) as any;
    expect(b3.data.deduplicated).toBe(false);
    expect(b3.data.id).not.toBe(b1.data.id);
    expect(state.runTask).toHaveBeenCalledTimes(2);

    // rejected 仍占位：返回既有行，不再调模型
    await db
      .update(governanceWorkflow)
      .set({ status: "rejected", revision: 2, updatedAt: new Date() })
      .where(eq(governanceWorkflow.id, b3.data.id));

    const r4 = await postOralDecree(summonRequest(fix, {}, "summon-dedupe-4"), idParams(fix.saveA));
    expect(r4.status).toBe(200);
    const b4 = (await r4.json()) as any;
    expect(b4.data.deduplicated).toBe(true);
    expect(b4.data.id).toBe(b3.data.id);
    expect(b4.data.status).toBe("rejected");
    expect(state.runTask).toHaveBeenCalledTimes(2);

    const rows = await db.select().from(governanceWorkflow).where(eq(governanceWorkflow.saveId, fix.saveA));
    expect(rows.length).toBe(2);
  });

  it("mode 校验：非法 mode 400；single_message 显式走旧路径；summon 缺 conversationId/characterId 400", async () => {
    // 非法 mode
    const rBadMode = await postOralDecree(
      jsonRequest(
        `http://local/api/saves/${fix.saveA}/workflow/oral-decree`,
        { mode: "whole_conversation", conversationId: fix.convA, characterId: fix.characterId },
        "summon-bad-mode",
      ),
      idParams(fix.saveA),
    );
    expect(rBadMode.status).toBe(400);
    expect(((await rBadMode.json()) as any).error).toContain("mode");
    expect(state.runTask).not.toHaveBeenCalled();

    // 显式 single_message：沿用旧逻辑，oracleText 取本条台词而非模型 summary
    const singleMsgId = await addMessage(db, fix, {
      seq: 1,
      roundNo: 1,
      role: "player",
      body: "着户部拨银修河。（挥手）〔不必再议〕",
    });
    state.runTask.mockResolvedValueOnce(validModelReply("模型摘要不该用于单条路径"));
    const rSingle = await postOralDecree(
      jsonRequest(
        `http://local/api/saves/${fix.saveA}/workflow/oral-decree`,
        {
          mode: "single_message",
          conversationId: fix.convA,
          characterId: fix.characterId,
          sourceMessageId: singleMsgId,
        },
        "summon-single-mode",
      ),
      idParams(fix.saveA),
    );
    expect(rSingle.status).toBe(200);
    const bSingle = (await rSingle.json()) as any;
    expect(bSingle.data.sourceMode).toBe("single_message");
    expect(bSingle.data.sourceMessageId).toBe(singleMsgId);
    expect(bSingle.data.oracleText).toBe("着户部拨银修河。");
    expect(bSingle.data.conversationId).toBeNull();
    expect(state.runTask).toHaveBeenCalledTimes(1);

    // summon 缺 conversationId
    const rNoConv = await postOralDecree(
      jsonRequest(
        `http://local/api/saves/${fix.saveA}/workflow/oral-decree`,
        { mode: "summon", characterId: fix.characterId },
        "summon-no-conv",
      ),
      idParams(fix.saveA),
    );
    expect(rNoConv.status).toBe(400);
    expect(((await rNoConv.json()) as any).error).toContain("conversationId");

    // summon 缺 characterId
    const rNoChar = await postOralDecree(
      jsonRequest(
        `http://local/api/saves/${fix.saveA}/workflow/oral-decree`,
        { mode: "summon", conversationId: fix.convA },
        "summon-no-char",
      ),
      idParams(fix.saveA),
    );
    expect(rNoChar.status).toBe(400);
    expect(((await rNoChar.json()) as any).error).toContain("characterId");
  });

  it("上下文变化：新增消息并撤回旧稿后重建，contextFingerprint 随之变化", async () => {
    await addMessage(db, fix, { seq: 1, roundNo: 1, role: "player", body: "命工部修葺皇城。" });
    state.runTask.mockResolvedValueOnce(validModelReply("命工部修葺皇城。"));

    const r1 = await postOralDecree(summonRequest(fix, {}, "summon-fp-1"), idParams(fix.saveA));
    const b1 = (await r1.json()) as any;
    const fp1 = b1.data.contextFingerprint as string;

    await db
      .update(governanceWorkflow)
      .set({ status: "withdrawn", revision: 2, updatedAt: new Date() })
      .where(eq(governanceWorkflow.id, b1.data.id));

    await addMessage(db, fix, { seq: 2, roundNo: 2, role: "player", body: "再拨银三万两，限三月完工。" });
    state.runTask.mockResolvedValueOnce(validModelReply("命工部修葺皇城，再拨银三万两，限三月完工。"));

    const r2 = await postOralDecree(summonRequest(fix, {}, "summon-fp-2"), idParams(fix.saveA));
    expect(r2.status).toBe(200);
    const b2 = (await r2.json()) as any;
    expect(b2.data.deduplicated).toBe(false);
    expect(b2.data.id).not.toBe(b1.data.id);
    expect(b2.data.contextFingerprint).not.toBe(fp1);
    expect(state.runTask).toHaveBeenCalledTimes(2);
    expect((state.runTask.mock.calls[1]![0] as { user: string }).user).toContain("再拨银三万两");
  });

  it("只读草稿栏：listWorkflowDrafts 能列出整段召见草稿并返回 sourceMode/summonNo", async () => {
    await addMessage(db, fix, { seq: 1, roundNo: 1, role: "player", body: "着都察院纠劾贪墨官员。" });
    state.runTask.mockResolvedValueOnce(validModelReply("着都察院纠劾贪墨官员。"));

    const r = await postOralDecree(summonRequest(fix, {}, "summon-read-1"), idParams(fix.saveA));
    const created = ((await r.json()) as any).data;
    expect(created.id).toBeDefined();

    const drafts = await listWorkflowDrafts(fix.saveA, fix.userA, fix.convA);
    expect(drafts.map((d) => d.id)).toContain(created.id);
    const summonDraft = drafts.find((d) => d.id === created.id)!;
    expect(summonDraft.sourceMode).toBe("summon");
    expect(summonDraft.summonNo).toBe(1);
    expect(summonDraft.sourceMessageId).toBeNull();
    expect(summonDraft.title).toBe("疏浚会通河并拨银谕");

    // 跨用户仍不可见
    await expect(listWorkflowDrafts(fix.saveA, fix.userB, fix.convA)).rejects.toMatchObject({ status: 404 });
  });
});
