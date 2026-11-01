import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import path from "node:path";

import { PGlite } from "@electric-sql/pglite";
import { and, eq } from "drizzle-orm";
import { drizzle } from "drizzle-orm/pglite";
import { migrate } from "drizzle-orm/pglite/migrator";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({
  db: null as unknown,
  runTask: vi.fn(),
  hasRoute: vi.fn(),
}));

vi.mock("@/db", () => ({ getDb: () => state.db }));
vi.mock("@/ai/runTask", () => ({ runTask: state.runTask, hasRoute: state.hasRoute }));

import {
  DIRECTOR_TASK_FALLBACK_KEY,
  DIRECTOR_TASK_KEY,
  generateDirectorNoteAfterReply,
  parseDirectorOutput,
} from "@/lib/chat/director-service";
import {
  claimDirectorTrigger,
  completeDirectorTrigger,
  hasUnusedDirectorNote,
  takeDirectorNote,
  voidUnusedDirectorNotes,
} from "@/lib/chat/director-note-store";
import {
  DEFAULT_CHAT_SETTINGS,
  loadChatSettings,
  saveChatSettings,
} from "@/lib/chat/settings";
import { retryFailedReply, sendPlayerMessage } from "@/lib/chat/service";
import { appUser, conversation, directorNote, message, save, userChatSetting } from "@/db/schema";
import * as schema from "@/db/schema";
import { writeDir } from "@/engine-client/dir";
import { seedOrgExt } from "@/lib/org/seed";

/**
 * A⑨ 导演提示运行服务（SPEC §4.9「导演提示」第 1–7 条）。
 *
 * 用同进程 PGlite + 全量迁移（含 0013_director_note）；模型调用全部注入假函数，
 * 不连真模型、不碰线上库。覆盖：
 * - store：原子取用一次、跨用户/跨存档不命中、占位认领/完成、作废、级联删除；
 * - service：开关关/无触发/第 N 轮/停滞触发；合法 note 入库 unused；
 *   超长/非法 JSON/模型失败保持 used 占位且不留下可注入提示；
 * - 任务键：配置 director 用 director，未配置回退 npc_chat；
 * - 注入：unused 提示只进 npc_chat 的 system 一次，不进 user/历史；
 * - 关闭开关保存设置时作废未用提示。
 */

const client = new PGlite();
const db = drizzle(client, { schema });
let owner = "";
let other = "";

beforeAll(async () => {
  state.db = db;
  await migrate(db, { migrationsFolder: "drizzle" });
  const users = await db
    .insert(appUser)
    .values([{ email: "director-owner@test.invalid" }, { email: "director-other@test.invalid" }])
    .returning();
  owner = users[0]!.id;
  other = users[1]!.id;
}, 30_000);

afterAll(async () => {
  await client.close();
});

beforeEach(async () => {
  await db.delete(directorNote);
  await db.delete(userChatSetting);
  await db.delete(conversation);
  await db.delete(save);
  state.runTask.mockReset();
  state.hasRoute.mockReset();
  state.hasRoute.mockResolvedValue(true);
  state.runTask.mockResolvedValue(fakeNote("下一句可以问问户部的账。"));
});

function fakeAnswer(text: string) {
  return {
    text,
    model: "fake-model",
    inputTokens: 1,
    outputTokens: 1,
    ms: 1,
    fallback: false,
    providerName: "fake",
  };
}

function fakeNote(note: string) {
  return fakeAnswer(JSON.stringify({ note }));
}

async function newSave(userId = owner): Promise<string> {
  const [row] = await db
    .insert(save)
    .values({ userId, name: `导演档-${randomUUID().slice(0, 8)}`, rulesVersion: "test" })
    .returning();
  return row!.id;
}

async function newDirectConversation(
  saveId: string,
  userId = owner,
  characterName = "顾惜珠",
) {
  const [row] = await db
    .insert(conversation)
    .values({
      userId,
      saveId,
      kind: "direct",
      characterId: `char-${randomUUID().slice(0, 8)}`,
      characterName,
      status: "active",
      summonNo: 1,
    })
    .returning();
  return row!;
}

async function setDirectorSettings(
  userId: string,
  input: { enabled?: boolean; everyN?: number } = {},
) {
  await db.insert(userChatSetting).values({
    userId,
    directorEnabled: input.enabled ?? true,
    directorEveryN: input.everyN ?? 4,
  });
}

/**
 * 造 n 轮单聊：每轮一条玩家消息 + 一条角色回复（默认 done，最后一条的回复可指定状态）。
 * 返回最后一条角色回复 ID 与最后一条玩家消息 seq。
 */
async function seedRounds(
  conv: typeof conversation.$inferSelect,
  userId: string,
  n: number,
  opts: { playerBodies?: string[]; lastReplyStatus?: "done" | "failed" } = {},
): Promise<{ replyId: string; lastPlayerSeq: number }> {
  let seq = 1;
  let replyId = "";
  let lastPlayerSeq = 0;
  for (let i = 0; i < n; i += 1) {
    const roundNo = i + 1;
    const body = opts.playerBodies?.[i] ?? `第${roundNo}轮，臣想听听陛下的意思`;
    lastPlayerSeq = seq;
    await db.insert(message).values({
      conversationId: conv.id,
      userId,
      saveId: conv.saveId,
      role: "player",
      body,
      seq: seq++,
      summonNo: 1,
      roundNo,
      idempotencyKey: `player-${i}`,
      status: "done",
    });
    const status = i === n - 1 ? (opts.lastReplyStatus ?? "done") : "done";
    const [reply] = await db
      .insert(message)
      .values({
        conversationId: conv.id,
        userId,
        saveId: conv.saveId,
        role: "character",
        characterId: conv.characterId,
        body: status === "done" ? "臣在。" : "",
        seq: seq++,
        summonNo: 1,
        roundNo,
        idempotencyKey: `reply:player-${i}`,
        status,
      })
      .returning();
    replyId = reply!.id;
  }
  return { replyId, lastPlayerSeq };
}

async function seedUnusedNote(conv: typeof conversation.$inferSelect, userId = owner, note = "旧提示") {
  const [row] = await db
    .insert(directorNote)
    .values({
      conversationId: conv.id,
      saveId: conv.saveId,
      userId,
      note,
      status: "unused",
      triggerSeq: 1,
    })
    .returning();
  return row!;
}

function directorScope(conv: typeof conversation.$inferSelect, userId = owner) {
  return { conversationId: conv.id, saveId: conv.saveId, userId };
}

function noteRows(convId?: string) {
  return db.select().from(directorNote).where(convId ? eq(directorNote.conversationId, convId) : undefined);
}

// ── 存储层 ──────────────────────────────────────────────────

describe("director-note-store：原子取用与占位", () => {
  it("take 是一次原子取用：并发两次只有一个拿到，第二次 null，行被标为 used", async () => {
    const saveId = await newSave();
    const conv = await newDirectConversation(saveId);
    await seedUnusedNote(conv, owner, "下一句问问户部的账");

    const results = await Promise.all([
      takeDirectorNote(db, directorScope(conv)),
      takeDirectorNote(db, directorScope(conv)),
    ]);
    const taken = results.filter((r): r is { id: string; note: string } => r !== null);
    expect(taken).toHaveLength(1);
    expect(taken[0]!.note).toBe("下一句问问户部的账");

    const rows = await noteRows(conv.id);
    expect(rows).toHaveLength(1);
    expect(rows[0]!.status).toBe("used");
    expect(rows[0]!.usedAt).not.toBeNull();

    // 再取一次也为 null：同一提示不会注入两轮。
    expect(await takeDirectorNote(db, directorScope(conv))).toBeNull();
  });

  it("take 跨用户、跨存档都不命中，原提示保持 unused", async () => {
    const saveId = await newSave();
    const otherSaveId = await newSave();
    const conv = await newDirectConversation(saveId);
    await seedUnusedNote(conv);

    expect(await takeDirectorNote(db, { ...directorScope(conv), userId: other })).toBeNull();
    expect(await takeDirectorNote(db, { ...directorScope(conv), saveId: otherSaveId })).toBeNull();

    const rows = await noteRows(conv.id);
    expect(rows).toHaveLength(1);
    expect(rows[0]!.status).toBe("unused");
    expect(await hasUnusedDirectorNote(db, directorScope(conv))).toBe(true);
    expect(await hasUnusedDirectorNote(db, { ...directorScope(conv), userId: other })).toBe(false);
  });

  it("claim 占位是 used/空 note 且同一 trigger_seq 只能认领一次；complete 才变成可注入", async () => {
    const saveId = await newSave();
    const conv = await newDirectConversation(saveId);
    const scope = directorScope(conv);

    const claimed = await claimDirectorTrigger(db, { ...scope, triggerSeq: 3 });
    expect(claimed).not.toBeNull();
    const duplicate = await claimDirectorTrigger(db, { ...scope, triggerSeq: 3 });
    expect(duplicate).toBeNull();

    const placeholder = (await noteRows(conv.id))[0]!;
    expect(placeholder.status).toBe("used");
    expect(placeholder.note).toBe("");
    expect(placeholder.triggerSeq).toBe(3);
    expect(await hasUnusedDirectorNote(db, scope)).toBe(false);
    expect(await takeDirectorNote(db, scope)).toBeNull();

    const completed = await completeDirectorTrigger(db, {
      id: claimed!.id,
      userId: owner,
      saveId,
      note: " 下一句可问军饷 ",
    });
    expect(completed?.note).toBe(" 下一句可问军饷 ");
    const after = (await noteRows(conv.id))[0]!;
    expect(after.status).toBe("unused");
    expect(after.note).toBe(" 下一句可问军饷 ");
    expect(after.usedAt).toBeNull();
  });

  it("voidUnusedDirectorNotes 只作废本账号的未用提示", async () => {
    const saveId = await newSave();
    const otherSaveId = await newSave(other);
    const conv = await newDirectConversation(saveId);
    const otherConv = await newDirectConversation(otherSaveId, other);
    await seedUnusedNote(conv, owner, "甲");
    await seedUnusedNote(otherConv, other, "乙");
    // 已用的不会被作废。
    await db
      .insert(directorNote)
      .values({
        conversationId: conv.id,
        saveId,
        userId: owner,
        note: "已用",
        status: "used",
        triggerSeq: 2,
      });

    const voided = await voidUnusedDirectorNotes(db, owner);
    expect(voided).toBe(1);

    const rows = await noteRows(conv.id);
    expect(rows.find((r) => r.note === "甲")!.status).toBe("voided");
    expect(rows.find((r) => r.note === "甲")!.voidedAt).not.toBeNull();
    expect(rows.find((r) => r.note === "已用")!.status).toBe("used");
    expect((await noteRows(otherConv.id))[0]!.status).toBe("unused");
  });

  it("删除对话时导演提示级联删除", async () => {
    const saveId = await newSave();
    const conv = await newDirectConversation(saveId);
    await seedUnusedNote(conv);
    expect(await noteRows(conv.id)).toHaveLength(1);

    await db.delete(conversation).where(eq(conversation.id, conv.id));
    expect(await noteRows(conv.id)).toHaveLength(0);
  });
});

// ── 生成服务：触发时机 ──────────────────────────────────────

describe("generateDirectorNoteAfterReply：触发时机", () => {
  it("开关关闭：不触发、不调模型、不写任何提示", async () => {
    const saveId = await newSave();
    const conv = await newDirectConversation(saveId);
    await setDirectorSettings(owner, { enabled: false, everyN: 4 });
    const { replyId } = await seedRounds(conv, owner, 8);

    const out = await generateDirectorNoteAfterReply({
      conversationId: conv.id,
      saveId,
      userId: owner,
      replyMessageId: replyId,
    });
    expect(out).toEqual({ status: "skipped", reason: "disabled" });
    expect(state.runTask).not.toHaveBeenCalled();
    expect(await noteRows(conv.id)).toHaveLength(0);
  });

  it("未满 N 轮且不是连续三短：不触发", async () => {
    const saveId = await newSave();
    const conv = await newDirectConversation(saveId);
    await setDirectorSettings(owner, { enabled: true, everyN: 8 });
    // 玩家消息都不足 8 字会命中停滞分支，所以这里用长句。
    const long = "户部的账目到底如何了，请陛下示下";
    const { replyId } = await seedRounds(conv, owner, 3, { playerBodies: [long, long, long] });

    const out = await generateDirectorNoteAfterReply({
      conversationId: conv.id,
      saveId,
      userId: owner,
      replyMessageId: replyId,
    });
    expect(out).toEqual({ status: "skipped", reason: "no-trigger" });
    expect(state.runTask).not.toHaveBeenCalled();
    expect(await noteRows(conv.id)).toHaveLength(0);
  });

  it("满 N 轮触发：合法 note 写入 unused，trigger_seq 记该回复前的玩家 seq", async () => {
    const saveId = await newSave();
    const conv = await newDirectConversation(saveId);
    await setDirectorSettings(owner, { enabled: true, everyN: 4 });
    const { replyId, lastPlayerSeq } = await seedRounds(conv, owner, 4);

    const out = await generateDirectorNoteAfterReply({
      conversationId: conv.id,
      saveId,
      userId: owner,
      replyMessageId: replyId,
    });
    expect(out.status).toBe("generated");
    if (out.status !== "generated") return;
    expect(out.taskKey).toBe(DIRECTOR_TASK_KEY);
    expect(out.triggerSeq).toBe(lastPlayerSeq);
    expect(out.note).toBe("下一句可以问问户部的账。");

    const rows = await noteRows(conv.id);
    expect(rows).toHaveLength(1);
    expect(rows[0]!.status).toBe("unused");
    expect(rows[0]!.note).toBe("下一句可以问问户部的账。");
    expect(rows[0]!.triggerSeq).toBe(lastPlayerSeq);
    expect(rows[0]!.usedAt).toBeNull();

    const call = state.runTask.mock.calls[0]![0] as { taskKey: string; json?: boolean; system: string };
    expect(call.taskKey).toBe(DIRECTOR_TASK_KEY);
    expect(call.json).toBe(true);
    expect(call.system).toContain("导演");
  });

  it("连续三轮玩家消息不足 8 字视为停滞：未满 N 轮也触发", async () => {
    const saveId = await newSave();
    const conv = await newDirectConversation(saveId);
    await setDirectorSettings(owner, { enabled: true, everyN: 16 });
    const { replyId } = await seedRounds(conv, owner, 3, {
      playerBodies: ["嗯", "好", "对"],
    });

    const out = await generateDirectorNoteAfterReply({
      conversationId: conv.id,
      saveId,
      userId: owner,
      replyMessageId: replyId,
    });
    expect(out.status).toBe("generated");
    const rows = await noteRows(conv.id);
    expect(rows).toHaveLength(1);
    expect(rows[0]!.status).toBe("unused");
  });

  it("已有未使用提示：不触发、不调模型（同时最多一条未用）", async () => {
    const saveId = await newSave();
    const conv = await newDirectConversation(saveId);
    await setDirectorSettings(owner, { enabled: true, everyN: 4 });
    const { replyId } = await seedRounds(conv, owner, 8);
    const existing = await seedUnusedNote(conv, owner, "还没用掉的那条");

    const out = await generateDirectorNoteAfterReply({
      conversationId: conv.id,
      saveId,
      userId: owner,
      replyMessageId: replyId,
    });
    expect(out).toEqual({ status: "skipped", reason: "no-trigger" });
    expect(state.runTask).not.toHaveBeenCalled();
    const rows = await noteRows(conv.id);
    expect(rows).toHaveLength(1);
    expect(rows[0]!.id).toBe(existing.id);
    expect(rows[0]!.status).toBe("unused");
  });

  it("角色回复失败（failed）：跳过，不触发", async () => {
    const saveId = await newSave();
    const conv = await newDirectConversation(saveId);
    await setDirectorSettings(owner, { enabled: true, everyN: 4 });
    const { replyId } = await seedRounds(conv, owner, 4, { lastReplyStatus: "failed" });

    const out = await generateDirectorNoteAfterReply({
      conversationId: conv.id,
      saveId,
      userId: owner,
      replyMessageId: replyId,
    });
    expect(out).toEqual({ status: "skipped", reason: "reply-not-done" });
    expect(state.runTask).not.toHaveBeenCalled();
    expect(await noteRows(conv.id)).toHaveLength(0);
  });

  it("跨用户/跨存档的会话与回复都当不存在", async () => {
    const saveId = await newSave();
    const conv = await newDirectConversation(saveId);
    await setDirectorSettings(owner, { enabled: true, everyN: 4 });
    const { replyId } = await seedRounds(conv, owner, 4);

    expect(
      await generateDirectorNoteAfterReply({
        conversationId: conv.id,
        saveId,
        userId: other,
        replyMessageId: replyId,
      }),
    ).toEqual({ status: "skipped", reason: "conversation-not-found" });
    expect(state.runTask).not.toHaveBeenCalled();
  });

  it("会议会话（kind=meeting）不触发（本期只做单聊）", async () => {
    const saveId = await newSave();
    const [meeting] = await db
      .insert(conversation)
      .values({
        userId: owner,
        saveId,
        kind: "meeting",
        title: "御前会议",
        status: "active",
        summonNo: 1,
      })
      .returning();
    const { replyId } = await seedRounds(meeting!, owner, 8);

    const out = await generateDirectorNoteAfterReply({
      conversationId: meeting!.id,
      saveId,
      userId: owner,
      replyMessageId: replyId,
    });
    expect(out).toEqual({ status: "skipped", reason: "not-direct" });
    expect(state.runTask).not.toHaveBeenCalled();
  });
});

// ── 生成服务：产出与失败 ────────────────────────────────────

describe("generateDirectorNoteAfterReply：产出与失败", () => {
  it("超长 note 整条丢弃，占位保持 used，不留下可注入提示", async () => {
    const saveId = await newSave();
    const conv = await newDirectConversation(saveId);
    await setDirectorSettings(owner, { enabled: true, everyN: 4 });
    const { replyId } = await seedRounds(conv, owner, 4);
    state.runTask.mockResolvedValueOnce(fakeNote("字".repeat(121)));

    const out = await generateDirectorNoteAfterReply({
      conversationId: conv.id,
      saveId,
      userId: owner,
      replyMessageId: replyId,
    });
    expect(out.status).toBe("failed");
    if (out.status !== "failed") return;
    expect(out.reason).toBe("invalid-output");

    const rows = await noteRows(conv.id);
    expect(rows).toHaveLength(1);
    expect(rows[0]!.status).toBe("used");
    expect(rows[0]!.note).toBe("");
    expect(await hasUnusedDirectorNote(db, directorScope(conv))).toBe(false);

    // 失败不逐轮重试：同一回复再调不会再次调模型。
    const again = await generateDirectorNoteAfterReply({
      conversationId: conv.id,
      saveId,
      userId: owner,
      replyMessageId: replyId,
    });
    expect(again.status).toBe("skipped");
    expect(state.runTask).toHaveBeenCalledTimes(1);
  });

  it("非法 JSON / 空输出：跳过，占位保持 used", async () => {
    const saveId = await newSave();
    const conv = await newDirectConversation(saveId);
    await setDirectorSettings(owner, { enabled: true, everyN: 4 });
    const { replyId } = await seedRounds(conv, owner, 4);

    state.runTask.mockResolvedValueOnce(fakeAnswer("这不是 JSON"));
    const out = await generateDirectorNoteAfterReply({
      conversationId: conv.id,
      saveId,
      userId: owner,
      replyMessageId: replyId,
    });
    expect(out).toMatchObject({ status: "failed", reason: "invalid-output" });
    expect((await noteRows(conv.id))[0]!.status).toBe("used");
    expect((await noteRows(conv.id))[0]!.note).toBe("");
    expect(await hasUnusedDirectorNote(db, directorScope(conv))).toBe(false);
  });

  it("模型调用失败：吞掉错误、占位保持 used，不留下可注入提示", async () => {
    const saveId = await newSave();
    const conv = await newDirectConversation(saveId);
    await setDirectorSettings(owner, { enabled: true, everyN: 4 });
    const { replyId } = await seedRounds(conv, owner, 4);
    state.runTask.mockRejectedValueOnce(new Error("模型炸了"));

    const out = await generateDirectorNoteAfterReply({
      conversationId: conv.id,
      saveId,
      userId: owner,
      replyMessageId: replyId,
    });
    expect(out).toMatchObject({ status: "failed", reason: "model-failed" });
    expect((await noteRows(conv.id))[0]!.status).toBe("used");
    expect(await takeDirectorNote(db, directorScope(conv))).toBeNull();
  });

  it("已完成回复再调用时，占位与唯一约束保证只生成一次", async () => {
    const saveId = await newSave();
    const conv = await newDirectConversation(saveId);
    await setDirectorSettings(owner, { enabled: true, everyN: 4 });
    const { replyId } = await seedRounds(conv, owner, 4);

    const first = await generateDirectorNoteAfterReply({
      conversationId: conv.id,
      saveId,
      userId: owner,
      replyMessageId: replyId,
    });
    expect(first.status).toBe("generated");
    const second = await generateDirectorNoteAfterReply({
      conversationId: conv.id,
      saveId,
      userId: owner,
      replyMessageId: replyId,
    });
    // 触发点之后的玩家轮数归零，且已有未用提示：两种保护都让它不再触发。
    expect(second.status).toBe("skipped");
    expect(state.runTask).toHaveBeenCalledTimes(1);
    expect(await noteRows(conv.id)).toHaveLength(1);
  });

  it("director 未配置回退 npc_chat；配置了用 director（断言 taskKey）", async () => {
    const saveId = await newSave();
    const conv = await newDirectConversation(saveId);
    await setDirectorSettings(owner, { enabled: true, everyN: 4 });
    const { replyId } = await seedRounds(conv, owner, 4);

    state.hasRoute.mockImplementation(async (taskKey: string) => taskKey !== "director");
    await generateDirectorNoteAfterReply({
      conversationId: conv.id,
      saveId,
      userId: owner,
      replyMessageId: replyId,
    });
    expect((state.runTask.mock.calls[0]![0] as { taskKey: string }).taskKey).toBe(
      DIRECTOR_TASK_FALLBACK_KEY,
    );

    // 清掉上一轮产生的提示，换一场会话验证配置了 director 的情况。
    await db.delete(directorNote);
    const saveId2 = await newSave();
    const conv2 = await newDirectConversation(saveId2);
    const { replyId: replyId2 } = await seedRounds(conv2, owner, 4);
    state.hasRoute.mockResolvedValue(true);
    state.runTask.mockClear();
    await generateDirectorNoteAfterReply({
      conversationId: conv2.id,
      saveId: saveId2,
      userId: owner,
      replyMessageId: replyId2,
    });
    expect((state.runTask.mock.calls[0]![0] as { taskKey: string }).taskKey).toBe(DIRECTOR_TASK_KEY);
  });
});

// ── 注入 ────────────────────────────────────────────────────

const ROSTER = [{ name: "顾惜珠", post: "户部", org: "朝廷", fac: "neige", fen: "钱粮" }];

/** 造一个能走 readCharacter 的存档（世界文件里有名册与组织扩展）。 */
async function makeWorldSave(name: string) {
  const [row] = await db
    .insert(save)
    .values({ userId: owner, name, rulesVersion: "test" })
    .returning();
  const { ext } = seedOrgExt(row!.id, ROSTER);
  await db.transaction((tx) =>
    writeDir(tx, row!.id, {
      "world.json": Buffer.from(
        JSON.stringify({
          turn: 7,
          date: "嘉靖元年三月中旬",
          roster: ROSTER,
          org_ext: ext,
        }),
      ),
      "log.md": Buffer.from("测试起居注\n"),
    }),
  );
  return { id: row!.id, characterId: ext.characters[0]!.id };
}

describe("导演提示注入（service）", () => {
  it("unused 提示只进 npc_chat 的 system 一次，不进 user/历史；用后标 used", async () => {
    const a = await makeWorldSave("注入档");
    state.runTask.mockResolvedValue(fakeAnswer("臣在。"));

    const first = await sendPlayerMessage({
      saveId: a.id,
      userId: owner,
      key: a.characterId,
      text: "户部的账如何？",
      idempotencyKey: "inject-1",
    });
    expect(first.send.status).toBe("done");

    const [conv] = await db
      .select()
      .from(conversation)
      .where(and(eq(conversation.saveId, a.id), eq(conversation.kind, "direct")))
      .limit(1);
    const note = "下一句可以问问户部的亏空。";
    const [inserted] = await db
      .insert(directorNote)
      .values({
        conversationId: conv!.id,
        saveId: a.id,
        userId: owner,
        note,
        status: "unused",
        triggerSeq: 1,
      })
      .returning();

    state.runTask.mockClear();
    const second = await sendPlayerMessage({
      saveId: a.id,
      userId: owner,
      key: a.characterId,
      text: "再说说军饷。",
      idempotencyKey: "inject-2",
    });
    expect(second.send.status).toBe("done");
    expect(state.runTask).toHaveBeenCalledTimes(1);

    const call = state.runTask.mock.calls[0]![0] as { taskKey: string; system: string; user: string };
    expect(call.taskKey).toBe("npc_chat");
    // 只在 system：带明确分隔的旁白参考段，且位置在铁律与内容尺度之后。
    expect(call.system).toContain("【导演提示");
    expect(call.system).toContain(note);
    expect(call.system.indexOf("【导演提示")).toBeGreaterThan(call.system.indexOf("铁律"));
    expect(call.system.indexOf("【导演提示")).toBeGreaterThan(call.system.indexOf("内容尺度"));
    // 不进 user（user 里是身份、职权与历史对话）。
    expect(call.user).not.toContain(note);
    expect(call.user).not.toContain("【导演提示");
    // 接口响应（消息视图）不得携带导演提示正文。
    expect(JSON.stringify(second)).not.toContain(note);

    const [used] = await db.select().from(directorNote).where(eq(directorNote.id, inserted!.id));
    expect(used!.status).toBe("used");
    expect(used!.usedAt).not.toBeNull();

    // 下一轮不会再次注入。
    state.runTask.mockClear();
    await sendPlayerMessage({
      saveId: a.id,
      userId: owner,
      key: a.characterId,
      text: "朕知道了。",
      idempotencyKey: "inject-3",
    });
    const third = state.runTask.mock.calls[0]![0] as { system: string; user: string };
    expect(third.system).not.toContain(note);
    expect(third.user).not.toContain(note);
  });

  it("没有未用提示时不注入导演段落", async () => {
    const a = await makeWorldSave("无提示档");
    state.runTask.mockResolvedValue(fakeAnswer("臣在。"));
    await sendPlayerMessage({
      saveId: a.id,
      userId: owner,
      key: a.characterId,
      text: "在吗？",
      idempotencyKey: "no-note-1",
    });
    const call = state.runTask.mock.calls[0]![0] as { system: string };
    expect(call.system).not.toContain("【导演提示");
  });

  it("重试失败回复时同样注入一次：system 含 note、user 不含、用后标 used", async () => {
    const a = await makeWorldSave("重试注入档");
    state.runTask.mockRejectedValueOnce(new Error("模型故障"));
    const first = await sendPlayerMessage({
      saveId: a.id,
      userId: owner,
      key: a.characterId,
      text: "在吗？",
      idempotencyKey: "retry-inject-1",
    });
    expect(first.send.status).toBe("failed");

    const [conv] = await db
      .select()
      .from(conversation)
      .where(and(eq(conversation.saveId, a.id), eq(conversation.kind, "direct")))
      .limit(1);
    const note = "下一句可以问问陛下是否安寝。";
    await db.insert(directorNote).values({
      conversationId: conv!.id,
      saveId: a.id,
      userId: owner,
      note,
      status: "unused",
      triggerSeq: 1,
    });

    state.runTask.mockClear();
    state.runTask.mockResolvedValue(fakeAnswer("臣在。"));
    const retried = await retryFailedReply({
      saveId: a.id,
      userId: owner,
      key: a.characterId,
      messageId: first.send.replyMessageId,
    });
    expect(retried.retry.status).toBe("done");
    expect(state.runTask).toHaveBeenCalledTimes(1);
    const call = state.runTask.mock.calls[0]![0] as { system: string; user: string };
    expect(call.system).toContain("【导演提示");
    expect(call.system).toContain(note);
    expect(call.user).not.toContain(note);

    const rows = await db.select().from(directorNote).where(eq(directorNote.conversationId, conv!.id));
    expect(rows).toHaveLength(1);
    expect(rows[0]!.status).toBe("used");
  });
});

// ── 设置联动 / 纯函数 ───────────────────────────────────────

describe("关闭开关保存设置时作废未用提示", () => {
  it("saveChatSettings(directorEnabled=false) 之后未用提示 status=voided", async () => {
    const saveId = await newSave();
    const conv = await newDirectConversation(saveId);
    const note = await seedUnusedNote(conv);
    expect((await loadChatSettings(db, owner)).directorEnabled).toBe(true);

    await saveChatSettings({
      userId: owner,
      settings: { ...DEFAULT_CHAT_SETTINGS, directorEnabled: false, directorEveryN: 8 },
    });

    const [row] = await db.select().from(directorNote).where(eq(directorNote.id, note.id));
    expect(row!.status).toBe("voided");
    expect(row!.voidedAt).not.toBeNull();
    expect(await hasUnusedDirectorNote(db, directorScope(conv))).toBe(false);
    expect((await loadChatSettings(db, owner)).directorEnabled).toBe(false);
  });
});

describe("parseDirectorOutput", () => {
  it("合法 JSON 取 note 并 trim；空 note 视为本次不出提示", () => {
    expect(parseDirectorOutput(JSON.stringify({ note: " 问账 " }))).toBe("问账");
    expect(parseDirectorOutput(JSON.stringify({ note: "" }))).toBeNull();
    expect(parseDirectorOutput(JSON.stringify({ note: "   " }))).toBeNull();
  });

  it("非法 JSON / 缺 note / 非字符串 / 超长一律 null（不截断）", () => {
    expect(parseDirectorOutput("不是 JSON")).toBeNull();
    expect(parseDirectorOutput("")).toBeNull();
    expect(parseDirectorOutput("null")).toBeNull();
    expect(parseDirectorOutput(JSON.stringify({ other: "x" }))).toBeNull();
    expect(parseDirectorOutput(JSON.stringify({ note: 123 }))).toBeNull();
    expect(parseDirectorOutput(JSON.stringify({ note: "字".repeat(121) }))).toBeNull();
    // 恰好 120 字保留。
    expect(parseDirectorOutput(JSON.stringify({ note: "字".repeat(120) }))).toBe("字".repeat(120));
  });
});

describe("导演提示不得进入其它输入/导出/调试接口", () => {
  it("提示词与导出/LLM 调试源码里都不读取导演提示（源码契约）", () => {
    const story = readFileSync(
      path.join(process.cwd(), "src", "prompts", "story-interpret.ts"),
      "utf8",
    );
    expect(story).not.toContain("directorNote");
    expect(story).not.toContain("导演提示");

    const forbidden = [
      "src/app/api/llm/route.ts",
      "src/app/api/saves/[id]/export/route.ts",
      "src/app/api/saves/[id]/export/sessions/route.ts",
      "src/app/api/saves/[id]/export/sessions/[sessionId]/route.ts",
    ];
    for (const rel of forbidden) {
      const source = readFileSync(path.join(process.cwd(), rel), "utf8");
      expect(source, `${rel} 不得读取 director_note/导演提示`).not.toMatch(
        /director_note|directorNote|导演提示/,
      );
    }
  });
});
