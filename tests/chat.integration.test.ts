import { PGlite } from "@electric-sql/pglite";
import { eq } from "drizzle-orm";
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
import { appUser, conversation, message, save } from "@/db/schema";
import * as schema from "@/db/schema";
import { loadDir, writeDir } from "@/engine-client/dir";
import {
  ChatIdempotencyConflict,
  ChatRoundLimitError,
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
 * - 6 轮上限与显式再次召见；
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

beforeEach(() => {
  state.user = { id: owner };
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

  it("一次召见满 6 轮后拒绝发送；显式再次召见后同一会话继续", async () => {
    const a = await makeSave("轮数");
    for (let i = 1; i <= 6; i += 1) {
      const out = await sendPlayerMessage({
        saveId: a.id, userId: owner, key: a.characterId, text: `第${i}轮`, idempotencyKey: `round-${i}`,
      });
      expect(out.rounds.used).toBe(i);
    }
    const sixth = await getOrCreateConversation(a.id, owner, a.characterId);
    expect(sixth!.rounds.mustSummonAgain).toBe(true);
    expect(state.runTask).toHaveBeenCalledTimes(6);

    await expect(sendPlayerMessage({
      saveId: a.id, userId: owner, key: a.characterId, text: "第七轮", idempotencyKey: "round-7",
    })).rejects.toBeInstanceOf(ChatRoundLimitError);
    expect(state.runTask).toHaveBeenCalledTimes(6);

    const next = await startNewSummon({
      saveId: a.id, userId: owner, key: a.characterId, expectedSummonNo: 1,
    });
    expect(next.conversation.id).toBe(sixth!.conversation.id);
    expect(next.conversation.summonNo).toBe(2);
    expect(next.rounds).toMatchObject({ summonNo: 2, used: 0, canSend: true });

    const seventh = await sendPlayerMessage({
      saveId: a.id, userId: owner, key: a.characterId, text: "第七轮", idempotencyKey: "round-7",
    });
    expect(seventh.rounds).toMatchObject({ summonNo: 2, used: 1, canSend: true });
    expect(seventh.messages).toHaveLength(14);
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
