import { PGlite } from "@electric-sql/pglite";
import { and, eq } from "drizzle-orm";
import { drizzle } from "drizzle-orm/pglite";
import { migrate } from "drizzle-orm/pglite/migrator";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({
  db: null as unknown,
  user: null as { id: string } | null,
  runTask: vi.fn(),
  hasRoute: vi.fn(),
}));

vi.mock("@/db", () => ({ getDb: () => state.db }));
vi.mock("@/auth/current-user", () => ({ getCurrentUser: async () => state.user }));
vi.mock("@/ai/runTask", () => ({ runTask: state.runTask, hasRoute: state.hasRoute }));

import { ModelUnavailableError } from "@/ai/openai-compatible";
import { GET as conversationGet } from "@/app/api/saves/[id]/characters/[characterId]/conversation/route";
import { POST as messagesPost } from "@/app/api/saves/[id]/characters/[characterId]/conversation/messages/route";
import { appUser, conversation, message, save, userChatSetting } from "@/db/schema";
import * as schema from "@/db/schema";
import { loadDir, writeDir } from "@/engine-client/dir";
import {
  ChatIdempotencyConflict,
  ChatPendingError,
  getOrCreateConversation,
  retryFailedReply,
  sendPlayerMessage,
  startNewSummon,
} from "@/lib/chat/service";
import { seedOrgExt } from "@/lib/org/seed";

/**
 * P2-1 单聊的数据库集成验收。
 *
 * 用同进程 PGlite（与现有 *.integration.test.ts 一致），模型调用全部注入假函数：
 * 不连真模型、不碰线上库。覆盖：
 * - 跨用户/跨存档拒绝；
 * - 同一人物兼任多部门仍同一会话；
 * - 同键同载荷回放、同键异载荷拒绝；
 * - 超过旧上限连续发送与历史召见段兼容；
 * - 失败回复单独重试，不重发玩家消息、不推进存档；
 * - 未配 npc_chat 时保留玩家消息并返回设置入口。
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
    .values([{ email: "chat-owner@test.invalid" }, { email: "chat-other@test.invalid" }])
    .returning();
  owner = users[0]!.id;
  other = users[1]!.id;
}, 30_000);

afterAll(async () => {
  await client.close();
});

beforeEach(async () => {
  state.user = { id: owner };
  await db.delete(userChatSetting);
  state.runTask.mockReset();
  state.hasRoute.mockReset();
  state.hasRoute.mockResolvedValue(true);
  state.runTask.mockResolvedValue(fakeAnswer("臣在。"));
});

const ROSTER = [
  { name: "顾惜珠", post: "户部", org: "朝廷", fac: "neige", fen: "钱粮" },
  { name: "顾惜珠", post: "兵部", org: "朝廷", fac: "neige", fen: "军需" },
];

async function makeSave(name: string, userId = owner) {
  const [row] = await db
    .insert(save)
    .values({ userId, name, rulesVersion: "test" })
    .returning();
  const { ext } = seedOrgExt(row!.id, ROSTER);
  // 加一条常设权力，验证提示词确实用现有权限派生，而不是在模板里另编。
  ext.positions[0]!.powerIds = ["pw_ledger"];
  ext.powers.push({
    id: "pw_ledger",
    positionId: ext.positions[0]!.id,
    actions: ["拨款", "查账"],
    unitScope: ["*"],
    objectScope: ["*"],
    ledger: "太仓",
    limitAmount: 50,
    limitUnit: "万两",
    basis: "户部常设",
  });
  await db.transaction((tx) =>
    writeDir(tx, row!.id, {
      "world.json": Buffer.from(JSON.stringify({
        turn: 7,
        date: "嘉靖元年三月中旬",
        roster: ROSTER,
        org_ext: ext,
      })),
      "log.md": Buffer.from("测试起居注\n"),
    }),
  );
  return { id: row!.id, ext, characterId: ext.characters[0]!.id };
}


/** 旧档：只有名册，没有 org_ext、没有稳定人物 ID。 */
async function makeLegacySave(name: string) {
  const [row] = await db
    .insert(save)
    .values({ userId: owner, name, rulesVersion: "test" })
    .returning();
  await db.transaction((tx) =>
    writeDir(tx, row!.id, {
      "world.json": Buffer.from(JSON.stringify({
        turn: 7,
        date: "嘉靖元年三月中旬",
        roster: ROSTER,
      })),
      "log.md": Buffer.from("旧档起居注\n"),
    }),
  );
  return { id: row!.id };
}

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

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((r) => { resolve = r; });
  return { promise, resolve };
}

async function messagesOf(saveId: string) {
  return db
    .select()
    .from(message)
    .where(eq(message.saveId, saveId))
    .orderBy(message.seq);
}

describe("会话归属与唯一性", () => {
  it("同一人物兼任两个部门仍只有一个单聊会话，稳定 ID 与旧姓名入口一致", async () => {
    const a = await makeSave("同一人物");
    const byId = await getOrCreateConversation(a.id, owner, a.characterId);
    const byName = await getOrCreateConversation(a.id, owner, "顾惜珠");
    expect(byId).not.toBeNull();
    expect(byName!.conversation.id).toBe(byId!.conversation.id);
    expect(byName!.character.posts).toHaveLength(2);
    const rows = await db.select().from(conversation).where(eq(conversation.saveId, a.id));
    expect(rows).toHaveLength(1);
    expect(rows[0]!.characterId).toBe(a.characterId);
  });

  it("跨用户、跨存档都拿不到原会话", async () => {
    const a = await makeSave("归属 A");
    const b = await makeSave("归属 B");
    await getOrCreateConversation(a.id, owner, a.characterId);
    expect(await getOrCreateConversation(a.id, other, a.characterId)).toBeNull();
    const second = await getOrCreateConversation(b.id, owner, b.characterId);
    const first = await getOrCreateConversation(a.id, owner, a.characterId);
    expect(second!.conversation.id).not.toBe(first!.conversation.id);
    expect(await getOrCreateConversation(b.id, owner, a.characterId)).toBeNull();
    const rows = await db.select().from(conversation).where(eq(conversation.userId, other));
    expect(rows).toHaveLength(0);
  });

  it("路由层拒绝跨用户/未登录，不泄露会话", async () => {
    const a = await makeSave("接口归属");
    await getOrCreateConversation(a.id, owner, a.characterId);

    state.user = { id: other };
    const denied = await conversationGet(
      new Request("http://local.invalid"),
      { params: Promise.resolve({ id: a.id, characterId: a.characterId }) },
    );
    expect(denied.status).toBe(404);

    const deniedSend = await messagesPost(
      new Request("http://local.invalid", {
        method: "POST",
        headers: { "content-type": "application/json", "idempotency-key": "k-other" },
        body: JSON.stringify({ text: "偷看" }),
      }),
      { params: Promise.resolve({ id: a.id, characterId: a.characterId }) },
    );
    expect(deniedSend.status).toBe(404);

    state.user = null;
    const anonymous = await conversationGet(
      new Request("http://local.invalid"),
      { params: Promise.resolve({ id: a.id, characterId: a.characterId }) },
    );
    expect(anonymous.status).toBe(401);
  });
});

  it("旧档先聊过、后来启用组织扩展：会话认领到稳定 ID，不出现第二份单聊", async () => {
    const a = await makeLegacySave("旧档认领");
    const legacy = await getOrCreateConversation(a.id, owner, "顾惜珠");
    expect(legacy!.conversation.characterId).toBe("legacy:顾惜珠");
    await sendPlayerMessage({
      saveId: a.id, userId: owner, key: "顾惜珠", text: "旧档里的一句话", idempotencyKey: "legacy-1",
    });

    const { ext } = seedOrgExt(a.id, ROSTER);
    const before = await loadDir(db, a.id);
    await db.transaction((tx) =>
      writeDir(tx, a.id, {
        ...before,
        "world.json": Buffer.from(JSON.stringify({
          turn: 7,
          date: "嘉靖元年三月中旬",
          roster: ROSTER,
          org_ext: ext,
        })),
      }),
    );

    const stableId = ext.characters[0]!.id;
    const adopted = await getOrCreateConversation(a.id, owner, stableId);
    expect(adopted!.conversation.id).toBe(legacy!.conversation.id);
    expect(adopted!.conversation.characterId).toBe(stableId);
    const rows = await db.select().from(conversation).where(eq(conversation.saveId, a.id));
    expect(rows).toHaveLength(1);
    const replies = (await db.select().from(message).where(eq(message.conversationId, legacy!.conversation.id)))
      .filter((m) => m.role === "character");
    expect(replies).toHaveLength(1);
    expect(replies[0]!.characterId).toBe(stableId);
  });

describe("发送、幂等与轮数", () => {
  it("发送走 npc_chat，提示词带任职/职权/历史，聊天不改存档与世界", async () => {
    const a = await makeSave("发送");
    const beforeDir = await loadDir(db, a.id);
    const [beforeSave] = await db.select().from(save).where(eq(save.id, a.id));

    const result = await sendPlayerMessage({
      saveId: a.id,
      userId: owner,
      key: a.characterId,
      text: "  户部账目如何？  ",
      idempotencyKey: "send-1",
    });

    expect(result.send.status).toBe("done");
    expect(result.messages.map((m) => m.role)).toEqual(["player", "character"]);
    expect(result.messages[0]!.body).toBe("户部账目如何？");
    expect(result.messages[1]!.body).toBe("臣在。");
    expect(result.rounds).toMatchObject({ summonNo: 1, used: 1, canSend: true });

    const call = state.runTask.mock.calls[0]![0] as {
      taskKey: string;
      system: string;
      user: string;
    };
    expect(call.taskKey).toBe("npc_chat");
    expect(call.system).toContain("顾惜珠");
    expect(call.system).toContain("嘉靖元年三月中旬");
    expect(call.user).toContain("朝廷 · 户部");
    expect(call.user).toContain("拨款／查账");
    expect(call.user).toContain("皇上：户部账目如何？");

    expect(await loadDir(db, a.id)).toEqual(beforeDir);
    const [afterSave] = await db.select().from(save).where(eq(save.id, a.id));
    expect(afterSave!.version).toBe(beforeSave!.version);
  });

  it("同键同载荷回放原结果；同键异载荷拒绝且不覆盖旧消息", async () => {
    const a = await makeSave("幂等");
    const first = await sendPlayerMessage({
      saveId: a.id, userId: owner, key: a.characterId, text: "第一句", idempotencyKey: "same-key",
    });
    const calls = state.runTask.mock.calls.length;

    const replay = await sendPlayerMessage({
      saveId: a.id, userId: owner, key: a.characterId, text: "第一句", idempotencyKey: "same-key",
    });
    expect(replay.send.replayed).toBe(true);
    expect(replay.send.playerMessageId).toBe(first.send.playerMessageId);
    expect(replay.messages).toHaveLength(2);
    expect(state.runTask).toHaveBeenCalledTimes(calls);

    await expect(sendPlayerMessage({
      saveId: a.id, userId: owner, key: a.characterId, text: "换了内容", idempotencyKey: "same-key",
    })).rejects.toBeInstanceOf(ChatIdempotencyConflict);

    const rows = await db.select().from(message).where(eq(message.conversationId, first.conversation.id));
    expect(rows).toHaveLength(2);
    expect(rows.find((m) => m.role === "player")!.body).toBe("第一句");
  });

  it("同一会话连续超过 6 轮无需再次召见，重放不重复调用模型", async () => {
    const a = await makeSave("轮数不限");
    let conversationId: string | undefined;
    for (let i = 1; i <= 8; i += 1) {
      const out = await sendPlayerMessage({
        saveId: a.id, userId: owner, key: a.characterId, text: `第${i}轮`, idempotencyKey: `round-${i}`,
      });
      conversationId ??= out.conversation.id;
      expect(out.conversation.id).toBe(conversationId);
      expect(out.rounds).toMatchObject({ summonNo: 1, used: i, limit: null, canSend: true, mustSummonAgain: false });
      expect(out.messages).toHaveLength(i * 2);
    }
    expect(state.runTask).toHaveBeenCalledTimes(8);
    const replay = await sendPlayerMessage({
      saveId: a.id, userId: owner, key: a.characterId, text: "第7轮", idempotencyKey: "round-7",
    });
    expect(replay.conversation.id).toBe(conversationId);
    expect(replay.rounds.used).toBe(8);
    expect(replay.messages).toHaveLength(16);
    expect(state.runTask).toHaveBeenCalledTimes(8);

    const next = await startNewSummon({
      saveId: a.id, userId: owner, key: a.characterId, expectedSummonNo: 1,
    });
    expect(next.conversation.id).toBe(conversationId);
    expect(next.rounds).toMatchObject({ summonNo: 2, used: 0, canSend: true, mustSummonAgain: false });
    expect(next.messages).toHaveLength(16);
  });
});

describe("失败与重试", () => {
  it("模型失败只标失败并保留玩家消息；重试只重试回复，不新增玩家消息、不再调用引擎", async () => {
    const a = await makeSave("重试");
    state.runTask.mockRejectedValueOnce(new ModelUnavailableError("模型不可用：测试故障"));

    const first = await sendPlayerMessage({
      saveId: a.id, userId: owner, key: a.characterId, text: "在吗？", idempotencyKey: "retry-1",
    });
    expect(first.send.status).toBe("failed");
    expect(first.messages).toHaveLength(2);
    expect(first.messages.every((m) => m.status === "failed")).toBe(true);
    expect(first.messages[1]!.body).toBe("");
    expect(first.send.notice).toContain("/settings/llm");

    state.runTask.mockResolvedValueOnce(fakeAnswer("臣在。"));
    const retried = await retryFailedReply({
      saveId: a.id, userId: owner, key: a.characterId, messageId: first.send.replyMessageId,
    });
    expect(retried.retry.status).toBe("done");
    expect(retried.messages).toHaveLength(2);
    expect(retried.messages.map((m) => m.status)).toEqual(["done", "done"]);
    expect(retried.messages[1]!.body).toBe("臣在。");
    expect(retried.rounds.used).toBe(1);
    expect(state.runTask).toHaveBeenCalledTimes(2);

    const again = await retryFailedReply({
      saveId: a.id, userId: owner, key: a.characterId, messageId: first.send.replyMessageId,
    });
    expect(again.retry.status).toBe("already-done");
    expect(state.runTask).toHaveBeenCalledTimes(2);
  });

  it("未配置 npc_chat：保存玩家消息为失败态，返回设置入口，不崩溃", async () => {
    const a = await makeSave("未配模型");
    state.hasRoute.mockResolvedValue(false);
    const out = await sendPlayerMessage({
      saveId: a.id, userId: owner, key: a.characterId, text: "先说一句", idempotencyKey: "no-model",
    });
    expect(out.send.status).toBe("failed");
    expect(out.send.modelConfigured).toBe(false);
    expect(out.send.notice).toContain("/settings/llm");
    expect(out.messages).toHaveLength(2);
    expect(out.messages[0]!.body).toBe("先说一句");
    expect(out.messages[0]!.status).toBe("failed");
    expect(out.messages[1]!.status).toBe("failed");
    expect(state.runTask).not.toHaveBeenCalled();

    // 路由层同样返回 code=4 且带 data，界面才能拿到失败回复 ID 去重试。
    const route = await messagesPost(
      new Request("http://local.invalid", {
        method: "POST",
        headers: { "content-type": "application/json", "idempotency-key": "no-model-route" },
        body: JSON.stringify({ text: "再说一句" }),
      }),
      { params: Promise.resolve({ id: a.id, characterId: a.characterId }) },
    );
    const body = await route.json() as {
      ok: boolean; code: number; data?: { send: { replyMessageId: string; settingsPath: string } };
    };
    expect(route.status).toBe(200);
    expect(body.ok).toBe(false);
    expect(body.code).toBe(4);
    expect(body.data!.send.settingsPath).toBe("/settings/llm");
    expect(body.data!.send.replyMessageId).toBeTruthy();
    expect(state.runTask).not.toHaveBeenCalled();
  });

  it("跨存档重试失败回复被拒绝", async () => {
    const a = await makeSave("重试归属 A");
    state.hasRoute.mockResolvedValue(false);
    const first = await sendPlayerMessage({
      saveId: a.id, userId: owner, key: a.characterId, text: "甲档", idempotencyKey: "cross-save",
    });
    const b = await makeSave("重试归属 B");
    await expect(retryFailedReply({
      saveId: b.id,
      userId: owner,
      key: a.characterId,
      messageId: first.send.replyMessageId,
    })).rejects.toThrow();
  });
});

/**
 * F09：生成准备/模型失败/进程中断都不能留下永久 pending。
 *
 * 复现的根因是 `hasRoute` 在 generateReply 的 try 之外：配置查询一抛错，
 * 玩家消息与回复占位就永远停在 pending。这里同时钉住租约回收与
 * attempt/token 的迟到写入保护。
 */
describe("F09：生成中断、租约与迟到尝试", () => {
  it("配置读取失败：不留 pending，玩家原文保留，可单独重试回复", async () => {
    const a = await makeSave("配置读失败");
    state.hasRoute.mockRejectedValueOnce(new Error("配置查询瞬断"));

    const out = await sendPlayerMessage({
      saveId: a.id, userId: owner, key: a.characterId, text: "请回话", idempotencyKey: "cfg-fail",
    });
    expect(out.send.status).toBe("failed");
    const rows = await messagesOf(a.id);
    expect(rows).toHaveLength(2);
    expect(rows.some((m) => m.status === "pending")).toBe(false);
    expect(rows.find((m) => m.role === "player")!.body).toBe("请回话");
    expect(rows.find((m) => m.role === "player")!.status).toBe("failed");
    expect(rows.find((m) => m.role === "character")!.status).toBe("failed");

    // 同一回复可以单独重试，不重新插入玩家消息。
    state.runTask.mockResolvedValueOnce(fakeAnswer("臣在。"));
    const retried = await retryFailedReply({
      saveId: a.id, userId: owner, key: a.characterId, messageId: out.send.replyMessageId,
    });
    expect(retried.retry.status).toBe("done");
    expect((await messagesOf(a.id))).toHaveLength(2);
  });

  it("模型失败：不留 pending，玩家原文与失败原因都在", async () => {
    const a = await makeSave("模型失败无pending");
    state.runTask.mockRejectedValueOnce(new ModelUnavailableError("模型不可用：测试故障"));
    const out = await sendPlayerMessage({
      saveId: a.id, userId: owner, key: a.characterId, text: "在吗", idempotencyKey: "model-fail",
    });
    expect(out.send.status).toBe("failed");
    const rows = await messagesOf(a.id);
    expect(rows.some((m) => m.status === "pending")).toBe(false);
    expect(rows.find((m) => m.role === "player")!.body).toBe("在吗");
    expect(rows.find((m) => m.role === "character")!.error).toContain("模型不可用");
  });

  it("过期 pending 被读取/重发时回收为 failed，玩家原文保留", async () => {
    const a = await makeSave("过期pending");
    const pending = deferred<ReturnType<typeof fakeAnswer>>();
    const entered = deferred<void>();
    state.runTask.mockImplementationOnce(() => { entered.resolve(); return pending.promise; });
    const sending = sendPlayerMessage({
      saveId: a.id, userId: owner, key: a.characterId, text: "断线前的话", idempotencyKey: "stale-1",
    });
    await entered.promise;

    await db
      .update(message)
      .set({ leaseUntil: new Date(Date.now() - 1000) })
      .where(and(eq(message.saveId, a.id), eq(message.status, "pending")));

    const view = await getOrCreateConversation(a.id, owner, a.characterId);
    expect(view!.messages.every((m) => m.status === "failed")).toBe(true);
    expect(view!.messages.find((m) => m.role === "player")!.body).toBe("断线前的话");

    // 同键重发不再报「处理中」，而是回放失败结果，提示去重试回复。
    const replay = await sendPlayerMessage({
      saveId: a.id, userId: owner, key: a.characterId, text: "断线前的话", idempotencyKey: "stale-1",
    });
    expect(replay.send.replayed).toBe(true);
    expect(replay.send.status).toBe("failed");

    // 旧请求晚到：token 相同但状态已不是 pending，条件收尾 0 行，不覆盖回收结果。
    pending.resolve(fakeAnswer("迟到的旧回复"));
    await sending;
    const rows = await messagesOf(a.id);
    expect(rows.find((m) => m.role === "character")!.body).toBe("");
    expect(rows.every((m) => m.status === "failed")).toBe(true);
  });

  it("并发重试只允许一次调用模型", async () => {
    const a = await makeSave("并发重试");
    state.runTask.mockRejectedValueOnce(new ModelUnavailableError("首次失败"));
    const first = await sendPlayerMessage({
      saveId: a.id, userId: owner, key: a.characterId, text: "重试一次", idempotencyKey: "concurrent-1",
    });
    expect(first.send.status).toBe("failed");

    const pending = deferred<ReturnType<typeof fakeAnswer>>();
    const entered = deferred<void>();
    state.runTask.mockImplementationOnce(() => { entered.resolve(); return pending.promise; });
    const retryA = retryFailedReply({
      saveId: a.id, userId: owner, key: a.characterId, messageId: first.send.replyMessageId,
    });
    await entered.promise;
    await expect(retryFailedReply({
      saveId: a.id, userId: owner, key: a.characterId, messageId: first.send.replyMessageId,
    })).rejects.toBeInstanceOf(ChatPendingError);
    expect(state.runTask).toHaveBeenCalledTimes(2); // 首次失败 + 唯一一次重试

    pending.resolve(fakeAnswer("唯一回复"));
    const done = await retryA;
    expect(done.retry.status).toBe("done");
    expect((await messagesOf(a.id)).find((m) => m.role === "character")!.body).toBe("唯一回复");
  });

  it("旧 attempt 晚到不覆盖新尝试", async () => {
    const a = await makeSave("旧尝试晚到");
    const oldAttempt = deferred<ReturnType<typeof fakeAnswer>>();
    const newAttempt = deferred<ReturnType<typeof fakeAnswer>>();
    const enteredOld = deferred<void>();
    const enteredNew = deferred<void>();
    state.runTask
      .mockImplementationOnce(() => { enteredOld.resolve(); return oldAttempt.promise; })
      .mockImplementationOnce(() => { enteredNew.resolve(); return newAttempt.promise; });

    const sending = sendPlayerMessage({
      saveId: a.id, userId: owner, key: a.characterId, text: "先说一句", idempotencyKey: "late-1",
    });
    await enteredOld.promise;
    const [playerRow] = (await messagesOf(a.id)).filter((m) => m.role === "player");
    const [replyRow] = (await messagesOf(a.id)).filter((m) => m.role === "character");

    // 模拟第一次生成超时：只把租约改到过去，让 retry 的回收逻辑接管。
    await db
      .update(message)
      .set({ leaseUntil: new Date(Date.now() - 1000) })
      .where(and(eq(message.saveId, a.id), eq(message.status, "pending")));

    const retry = retryFailedReply({
      saveId: a.id, userId: owner, key: a.characterId, messageId: replyRow!.id,
    });
    await enteredNew.promise;

    // 旧请求先返回：token/attempt 已不是当前持有者，不能写回。
    oldAttempt.resolve(fakeAnswer("旧回复"));
    const oldResult = await sending;
    expect(oldResult.send.status).toBe("failed");

    // 新请求返回：只有它能把回复改成 done。
    newAttempt.resolve(fakeAnswer("新回复"));
    const newResult = await retry;
    expect(newResult.retry.status).toBe("done");

    const rows = await messagesOf(a.id);
    const finalReply = rows.find((m) => m.id === replyRow!.id)!;
    const finalPlayer = rows.find((m) => m.id === playerRow!.id)!;
    expect(finalReply.body).toBe("新回复");
    expect(finalReply.status).toBe("done");
    expect(finalPlayer.status).toBe("done");
    expect(finalReply.generationAttempt).toBe(2);
    expect(finalReply.generationToken).not.toBe(replyRow!.generationToken);
  });
});


/**
 * 对话设置接入（SPEC §4.9）：
 * - 用词档的温度真的传到 runTask（0.5／0.7／0.9）；
 * - 篇幅档真的写进提示词；
 * - 记忆条数按设置改变带进提示词的历史条数（12／24／40）。
 */
describe("对话设置：篇幅、温度与历史条数", () => {
  async function setChatSettings(input: { length: "简短" | "适中" | "详尽"; historyLimit: 12 | 24 | 40; tone: "稳重" | "平衡" | "多变" }) {
    await db
      .insert(userChatSetting)
      .values({ userId: owner, ...input })
      .onConflictDoUpdate({
        target: userChatSetting.userId,
        set: input,
      });
  }

  it("默认（未设置）按 适中/24/平衡：温度 0.7，提示词是适中篇幅", async () => {
    const a = await makeSave("设置默认");
    await sendPlayerMessage({ saveId: a.id, userId: owner, key: a.characterId, text: "在吗", idempotencyKey: "settings-default" });
    const call = state.runTask.mock.calls[0]![0] as { temperature?: number; system: string };
    expect(call.temperature).toBe(0.7);
    expect(call.system).toContain("篇幅：适中");
  });

  it("用词多变传 0.9、详尽档写进提示词；稳重传 0.5", async () => {
    await setChatSettings({ length: "详尽", historyLimit: 24, tone: "多变" });
    const a = await makeSave("设置多变");
    await sendPlayerMessage({ saveId: a.id, userId: owner, key: a.characterId, text: "说说利弊", idempotencyKey: "settings-0" });
    const first = state.runTask.mock.calls[0]![0] as { temperature?: number; system: string };
    expect(first.temperature).toBe(0.9);
    expect(first.system).toContain("篇幅：详尽");

    state.runTask.mockClear();
    await setChatSettings({ length: "简短", historyLimit: 24, tone: "稳重" });
    await sendPlayerMessage({ saveId: a.id, userId: owner, key: a.characterId, text: "简单说", idempotencyKey: "settings-1" });
    const second = state.runTask.mock.calls[0]![0] as { temperature?: number; system: string };
    expect(second.temperature).toBe(0.5);
    expect(second.system).toContain("篇幅：简短");
  });

  it("记忆条数 12：只带最近 12 条；改成 40 后带得更多", async () => {
    await setChatSettings({ length: "适中", historyLimit: 12, tone: "平衡" });
    const a = await makeSave("设置历史");
    await sendPlayerMessage({ saveId: a.id, userId: owner, key: a.characterId, text: "起始", idempotencyKey: "hist-0" });

    const [conv] = await db.select().from(conversation).where(eq(conversation.saveId, a.id));
    const rows = Array.from({ length: 20 }, (_, index) => ({
      conversationId: conv!.id,
      userId: owner,
      saveId: a.id,
      role: "player" as const,
      characterId: null,
      body: `旧${index + 3}`,
      seq: index + 3,
      summonNo: conv!.summonNo,
      roundNo: 1,
      idempotencyKey: `old-${index + 3}`,
      status: "done" as const,
    }));
    await db.insert(message).values(rows);

    state.runTask.mockClear();
    await sendPlayerMessage({ saveId: a.id, userId: owner, key: a.characterId, text: "现在", idempotencyKey: "hist-1" });
    const limited = state.runTask.mock.calls[0]![0] as { user: string };
    // 新玩家消息 seq=23，reply=24；最近 12 条 = seq 12..23，即旧12 及以后。
    expect(limited.user).toContain("皇上：旧12");
    expect(limited.user).not.toContain("皇上：旧11");

    await setChatSettings({ length: "适中", historyLimit: 40, tone: "平衡" });
    state.runTask.mockClear();
    await sendPlayerMessage({ saveId: a.id, userId: owner, key: a.characterId, text: "再往前看", idempotencyKey: "hist-2" });
    const wider = state.runTask.mock.calls[0]![0] as { user: string };
    expect(wider.user).toContain("皇上：旧3");
  });
});
