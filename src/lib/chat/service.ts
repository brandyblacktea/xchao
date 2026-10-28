import { createHash } from "node:crypto";

import { and, asc, desc, eq, isNull, or, sql } from "drizzle-orm";

import { getDb, type Db } from "@/db";
import { conversation, message, npcCard } from "@/db/schema";
import { ModelUnavailableError } from "@/ai/openai-compatible";
import { hasRoute as realHasRoute, runTask as realRunTask } from "@/ai/runTask";
import { readCharacter } from "@/lib/org/load";
import {
  buildNpcChatPrompt,
  type NpcChatContext,
  type NpcChatHistoryItem,
  type NpcChatPersona,
  type NpcChatPost,
  type NpcChatPower,
} from "@/prompts/npc-chat";

import {
  CHAT_HISTORY_LIMIT,
  SUMMON_ROUND_LIMIT,
  characterConversationKey,
  normalizeChatText,
  roundState,
  sameRequestPayload,
  type RoundState,
} from "./core";

/**
 * 角色单聊服务层（P2-1）。
 *
 * 纪律：
 * - **所有查询带 `user_id`（以及 `save_id`）**，跨用户/跨存档一律当作不存在；
 * - 同一存档同一稳定人物只有一个 `direct` 会话（数据库局部唯一索引兜底）；
 * - 玩家消息的幂等键存在消息行上：同键同载荷回放原结果，同键异载荷拒绝；
 * - 模型调用**不在存档行锁内**：这里从头到尾不锁 `save`，也不改 `world`／`save.version`；
 * - 生成失败只标记这条回复，重试只重试回复，不重新插入玩家消息。
 */

export const SETTINGS_PATH = "/settings/llm";

export interface ChatDeps {
  runTask: typeof realRunTask;
  hasRoute: typeof realHasRoute;
}

/** 真正的模型调用；测试可注入假的 runTask/hasRoute，不连任何模型。 */
export const defaultChatDeps: ChatDeps = {
  runTask: realRunTask,
  hasRoute: realHasRoute,
};

export class ChatError extends Error {
  constructor(
    message: string,
    readonly code = 3,
    readonly status = 400,
  ) {
    super(message);
    this.name = "ChatError";
  }
}

export class ChatNotFoundError extends ChatError {
  constructor(message = "找不到该人物或会话") {
    super(message, 1, 404);
    this.name = "ChatNotFoundError";
  }
}

export class ChatRoundLimitError extends ChatError {
  constructor() {
    super(
      `本次召见已满 ${SUMMON_ROUND_LIMIT} 轮，请先点「再次召见」再继续说话（同一会话，另起一段召见）`,
      3,
      409,
    );
    this.name = "ChatRoundLimitError";
  }
}

export class ChatIdempotencyConflict extends ChatError {
  constructor() {
    super("同一 Idempotency-Key 提交了不同消息；请换一个键（旧消息不会被覆盖）", 3, 409);
    this.name = "ChatIdempotencyConflict";
  }
}

export class ChatPendingError extends ChatError {
  constructor() {
    super("这条消息正在生成回复，请稍等；不要重复发送", 3, 409);
    this.name = "ChatPendingError";
  }
}

export class ChatVersionConflict extends ChatError {
  constructor(message: string) {
    super(message, 3, 409);
    this.name = "ChatVersionConflict";
  }
}

export interface ChatCharacterProfile {
  saveId: string;
  userId: string;
  /** 会话稳定键：稳定人物 ID，旧档为 `legacy:<姓名>` */
  key: string;
  /** 真正的稳定人物 ID；旧档为 null */
  stableCharacterId: string | null;
  name: string;
  turn: number;
  date: string;
  posts: NpcChatPost[];
  powers: NpcChatPower[];
  unconfigured: string[];
  conflicts: string[];
}

export interface PublicConversation {
  id: string;
  saveId: string;
  kind: string;
  characterId: string;
  characterName: string;
  status: string;
  summonNo: number;
  version: number;
  createdAt: string;
  updatedAt: string;
}

export interface PublicMessage {
  id: string;
  role: "player" | "character";
  characterId: string | null;
  body: string;
  seq: number;
  summonNo: number;
  roundNo: number;
  status: "pending" | "done" | "failed";
  error: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface ChatView {
  conversation: PublicConversation;
  character: {
    key: string;
    characterId: string | null;
    name: string;
    turn: number;
    posts: NpcChatPost[];
  };
  messages: PublicMessage[];
  rounds: RoundState;
  model: {
    configured: boolean;
    taskKey: "npc_chat";
    settingsPath: string;
  };
}

export interface ChatSendResult extends ChatView {
  send: {
    playerMessageId: string;
    replyMessageId: string;
    status: "done" | "failed";
    replayed: boolean;
    modelConfigured: boolean;
    error: string | null;
    notice: string | null;
    settingsPath: string;
  };
}

export interface ChatRetryResult extends ChatView {
  retry: {
    replyMessageId: string;
    status: "done" | "failed" | "already-done";
    modelConfigured: boolean;
    error: string | null;
    notice: string | null;
    settingsPath: string;
  };
}

type ConversationRow = typeof conversation.$inferSelect;
type MessageRow = typeof message.$inferSelect;
type Tx = Parameters<Parameters<Db["transaction"]>[0]>[0];

/** 从现有组织读取／权限派生得到聊天所需的身份资料。 */
export async function loadChatCharacter(
  saveId: string,
  userId: string,
  key: string,
): Promise<ChatCharacterProfile | null> {
  const c = await readCharacter(saveId, userId, key);
  if (!c) return null;
  return {
    saveId,
    userId,
    key: characterConversationKey({ characterId: c.characterId, name: c.name }),
    stableCharacterId: c.characterId,
    name: c.name,
    turn: c.turn,
    date: c.date,
    posts: c.rows.map((row) => ({
      post: row.post,
      org: row.org ?? "（归属待配置）",
      fen: row.fen,
      duty: row.duty,
      gone: row.gone,
    })),
    powers: (c.authority?.powers ?? []).map((power) => ({
      actions: power.actions,
      source: power.source,
      unitScope: power.unitScope,
      objectScope: power.objectScope,
      ledger: power.ledger,
      limitAmount: power.limitAmount,
      limitUnit: power.limitUnit,
      basis: power.basis,
    })),
    unconfigured: c.authority?.unconfigured ?? [],
    conflicts: c.authority?.conflicts ?? [],
  };
}

/** 幂等地取或建单聊会话；唯一索引兜住并发创建。 */
export async function ensureDirectConversation(profile: ChatCharacterProfile): Promise<ConversationRow> {
  const db = getDb();
  const [existing] = await db
    .select()
    .from(conversation)
    .where(
      and(
        eq(conversation.userId, profile.userId),
        eq(conversation.saveId, profile.saveId),
        eq(conversation.kind, "direct"),
        eq(conversation.characterId, profile.key),
      ),
    )
    .limit(1);

  if (existing) {
    if (existing.characterName !== profile.name) {
      // 姓名快照随现有组织资料更新；会话 ID 不变。
      await db
        .update(conversation)
        .set({ characterName: profile.name, updatedAt: sql`now()` })
        .where(and(eq(conversation.id, existing.id), eq(conversation.userId, profile.userId)));
    }
    return { ...existing, characterName: profile.name };
  }

  // 旧档先按 legacy:<姓名> 聊过、后来才启用组织扩展：把那条会话认领到稳定 ID，
  // 否则同一个人会在启用前后出现两个单聊。只改会话键与角色回复的人物 ID，
  // 不动消息内容、回合或存档。
  if (profile.stableCharacterId) {
    const [legacy] = await db
      .select()
      .from(conversation)
      .where(
        and(
          eq(conversation.userId, profile.userId),
          eq(conversation.saveId, profile.saveId),
          eq(conversation.kind, "direct"),
          eq(conversation.characterId, `legacy:${profile.name}`),
        ),
      )
      .limit(1);
    if (legacy) {
      const [adopted] = await db
        .update(conversation)
        .set({ characterId: profile.key, characterName: profile.name, updatedAt: sql`now()` })
        .where(and(eq(conversation.id, legacy.id), eq(conversation.userId, profile.userId)))
        .returning();
      if (adopted) {
        await db
          .update(message)
          .set({ characterId: profile.key, updatedAt: sql`now()` })
          .where(
            and(
              eq(message.conversationId, legacy.id),
              eq(message.userId, profile.userId),
              eq(message.role, "character"),
            ),
          );
        return adopted;
      }
    }
  }

  const [created] = await db
    .insert(conversation)
    .values({
      userId: profile.userId,
      saveId: profile.saveId,
      kind: "direct",
      characterId: profile.key,
      characterName: profile.name,
      status: "active",
      summonNo: 1,
    })
    .onConflictDoNothing()
    .returning();
  if (created) return created;

  // 并发创建撞上唯一索引：把赢家读回来。
  const [winner] = await db
    .select()
    .from(conversation)
    .where(
      and(
        eq(conversation.userId, profile.userId),
        eq(conversation.saveId, profile.saveId),
        eq(conversation.kind, "direct"),
        eq(conversation.characterId, profile.key),
      ),
    )
    .limit(1);
  if (!winner) throw new ChatError("会话创建冲突，请重试");
  return winner;
}

/** 取会话并组装界面视图；会话不存在或不属于该用户时返回 null。 */
export async function loadConversationView(
  conversationId: string,
  userId: string,
  deps: ChatDeps = defaultChatDeps,
  profile?: ChatCharacterProfile,
): Promise<ChatView | null> {
  const db = getDb();
  const [conv] = await db
    .select()
    .from(conversation)
    .where(and(eq(conversation.id, conversationId), eq(conversation.userId, userId)))
    .limit(1);
  if (!conv) return null;

  const messages = await db
    .select()
    .from(message)
    .where(and(eq(message.conversationId, conv.id), eq(message.userId, userId)))
    .orderBy(asc(message.seq));

  const configured = await deps.hasRoute("npc_chat");
  return assembleView(conv, messages, configured, profile);
}

/** 页面/接口入口：按存档、用户、人物稳定键取或建会话。 */
export async function getOrCreateConversation(
  saveId: string,
  userId: string,
  key: string,
  deps: ChatDeps = defaultChatDeps,
): Promise<ChatView | null> {
  const profile = await loadChatCharacter(saveId, userId, key);
  if (!profile) return null;
  const conv = await ensureDirectConversation(profile);
  return loadConversationView(conv.id, userId, deps, profile);
}

/**
 * 发送一条玩家消息并生成角色回复。
 *
 * 先在一个短事务里占轮次、写玩家消息与回复占位（拿会话行锁），提交后再调模型；
 * 模型期间**不持有存档行锁**。生成结束再用短事务落状态。
 */
export async function sendPlayerMessage(
  input: {
    saveId: string;
    userId: string;
    key: string;
    text: string;
    idempotencyKey: string;
  },
  deps: ChatDeps = defaultChatDeps,
): Promise<ChatSendResult> {
  const profile = await loadChatCharacter(input.saveId, input.userId, input.key);
  if (!profile) throw new ChatNotFoundError("找不到该人物");
  const text = normalizeChatText(input.text);
  if (!text) throw new ChatError("消息不能为空，且不超过 4000 字", 2, 400);

  const fingerprint = chatFingerprint(text);
  const conv = await ensureDirectConversation(profile);
  const db = getDb();

  const prepared = await db.transaction(async (tx) => {
    const [row] = await tx
      .select()
      .from(conversation)
      .where(
        and(
          eq(conversation.id, conv.id),
          eq(conversation.userId, input.userId),
          eq(conversation.saveId, input.saveId),
        ),
      )
      .for("update")
      .limit(1);
    if (!row) throw new ChatNotFoundError("会话不存在");

    // 先看幂等键：同键同载荷直接回放，不重复占轮次、不重复调模型。
    const [existing] = await tx
      .select()
      .from(message)
      .where(
        and(
          eq(message.conversationId, row.id),
          eq(message.userId, input.userId),
          eq(message.role, "player"),
          eq(message.idempotencyKey, input.idempotencyKey),
        ),
      )
      .limit(1);
    if (existing) {
      if (!sameRequestPayload(existing.requestFingerprint, fingerprint)) {
        throw new ChatIdempotencyConflict();
      }
      const [existingReply] = await tx
        .select()
        .from(message)
        .where(
          and(
            eq(message.conversationId, row.id),
            eq(message.userId, input.userId),
            eq(message.role, "character"),
            eq(message.idempotencyKey, `reply:${input.idempotencyKey}`),
          ),
        )
        .limit(1);
      if (existing.status === "pending" || existingReply?.status === "pending") {
        throw new ChatPendingError();
      }
      return { row, player: existing, reply: existingReply ?? null, history: [] as MessageRow[], replayed: true };
    }

    if (row.status !== "active") throw new ChatError("会话已结束，不能继续发送", 3, 409);

    const [countRow] = await tx
      .select({ count: sql<number>`count(*)::int` })
      .from(message)
      .where(
        and(
          eq(message.conversationId, row.id),
          eq(message.userId, input.userId),
          eq(message.role, "player"),
          eq(message.summonNo, row.summonNo),
        ),
      );
    const used = Number(countRow?.count ?? 0);
    if (used >= SUMMON_ROUND_LIMIT) throw new ChatRoundLimitError();

    const [maxRow] = await tx
      .select({ maxSeq: sql<number>`coalesce(max(${message.seq}), 0)::int` })
      .from(message)
      .where(and(eq(message.conversationId, row.id), eq(message.userId, input.userId)));
    const playerSeq = Number(maxRow?.maxSeq ?? 0) + 1;
    const replySeq = playerSeq + 1;
    const roundNo = used + 1;

    const [player] = await tx
      .insert(message)
      .values({
        conversationId: row.id,
        userId: input.userId,
        saveId: input.saveId,
        role: "player",
        characterId: null,
        body: text,
        seq: playerSeq,
        summonNo: row.summonNo,
        roundNo,
        idempotencyKey: input.idempotencyKey,
        requestFingerprint: fingerprint,
        status: "pending",
      })
      .returning();
    const [reply] = await tx
      .insert(message)
      .values({
        conversationId: row.id,
        userId: input.userId,
        saveId: input.saveId,
        role: "character",
        characterId: row.characterId,
        body: "",
        seq: replySeq,
        summonNo: row.summonNo,
        roundNo,
        idempotencyKey: `reply:${input.idempotencyKey}`,
        requestFingerprint: null,
        status: "pending",
      })
      .returning();
    if (!player || !reply) throw new ChatError("消息写入失败");

    await tx
      .update(conversation)
      .set({ version: sql`${conversation.version} + 1`, updatedAt: sql`now()` })
      .where(eq(conversation.id, row.id));

    const history = await loadHistory(tx, row.id, input.userId, replySeq);
    return { row, player, reply, history, replayed: false };
  });

  // 同键回放：不调模型，只回原结果。
  if (prepared.replayed) {
    const view = await loadConversationView(prepared.row.id, input.userId, deps, profile);
    if (!view) throw new ChatNotFoundError("会话不存在");
    const reply = prepared.reply;
    const failed = prepared.player.status === "failed" || reply?.status === "failed";
    return {
      ...view,
      send: {
        playerMessageId: prepared.player.id,
        replyMessageId: reply?.id ?? "",
        status: failed ? "failed" : "done",
        replayed: true,
        modelConfigured: view.model.configured,
        error: prepared.player.error ?? reply?.error ?? null,
        notice: failed
          ? "这条消息此前生成失败；请重试对应的角色回复，不要重复发送玩家消息。"
          : null,
        settingsPath: SETTINGS_PATH,
      },
    };
  }

  const reply = prepared.reply;
  if (!reply) throw new ChatError("角色回复占位缺失，请重试");

  const generation = await generateReply(profile, prepared.history, deps);

  await db.transaction(async (tx) => {
    if (generation.ok) {
      await tx
        .update(message)
        .set({ body: generation.text, status: "done", error: null, updatedAt: sql`now()` })
        .where(
          and(
            eq(message.id, reply.id),
            eq(message.userId, input.userId),
            eq(message.saveId, input.saveId),
          ),
        );
      await tx
        .update(message)
        .set({ status: "done", error: null, updatedAt: sql`now()` })
        .where(
          and(
            eq(message.id, prepared.player.id),
            eq(message.userId, input.userId),
            eq(message.saveId, input.saveId),
          ),
        );
    } else {
      await tx
        .update(message)
        .set({ body: "", status: "failed", error: generation.error, updatedAt: sql`now()` })
        .where(
          and(
            eq(message.id, reply.id),
            eq(message.userId, input.userId),
            eq(message.saveId, input.saveId),
          ),
        );
      await tx
        .update(message)
        .set({ status: "failed", error: generation.error, updatedAt: sql`now()` })
        .where(
          and(
            eq(message.id, prepared.player.id),
            eq(message.userId, input.userId),
            eq(message.saveId, input.saveId),
          ),
        );
    }
  });

  const view = await loadConversationView(prepared.row.id, input.userId, deps, profile);
  if (!view) throw new ChatNotFoundError("会话不存在");
  return {
    ...view,
    send: {
      playerMessageId: prepared.player.id,
      replyMessageId: reply.id,
      status: generation.ok ? "done" : "failed",
      replayed: false,
      modelConfigured: generation.modelConfigured,
      error: generation.ok ? null : generation.error,
      notice: generation.ok ? null : generation.notice,
      settingsPath: SETTINGS_PATH,
    },
  };
}

/**
 * 只重试一条失败的角色回复：不插入新的玩家消息、不推进游戏回合。
 *
 * 状态本身就是并发控制：只有 `failed → pending` 更新成功的那次请求去调模型。
 * 已经 `done` 的回复重复点重试不会再次调用模型。
 */
export async function retryFailedReply(
  input: {
    saveId: string;
    userId: string;
    key: string;
    messageId: string;
  },
  deps: ChatDeps = defaultChatDeps,
): Promise<ChatRetryResult> {
  const profile = await loadChatCharacter(input.saveId, input.userId, input.key);
  if (!profile) throw new ChatNotFoundError("找不到该人物");
  const conv = await ensureDirectConversation(profile);
  const db = getDb();

  const claimed = await db.transaction(async (tx) => {
    const [row] = await tx
      .select()
      .from(conversation)
      .where(
        and(
          eq(conversation.id, conv.id),
          eq(conversation.userId, input.userId),
          eq(conversation.saveId, input.saveId),
        ),
      )
      .for("update")
      .limit(1);
    if (!row) throw new ChatNotFoundError("会话不存在");

    const [reply] = await tx
      .select()
      .from(message)
      .where(
        and(
          eq(message.id, input.messageId),
          eq(message.conversationId, row.id),
          eq(message.userId, input.userId),
          eq(message.saveId, input.saveId),
          eq(message.role, "character"),
        ),
      )
      .limit(1);
    if (!reply) throw new ChatNotFoundError("找不到这条角色回复");
    if (reply.status === "pending") throw new ChatPendingError();
    if (reply.status === "done") {
      return { row, reply, player: null as MessageRow | null, history: [] as MessageRow[], already: true };
    }

    const [next] = await tx
      .update(message)
      .set({ status: "pending", error: null, updatedAt: sql`now()` })
      .where(and(eq(message.id, reply.id), eq(message.status, "failed")))
      .returning();
    if (!next) throw new ChatPendingError();

    const [player] = await tx
      .select()
      .from(message)
      .where(
        and(
          eq(message.conversationId, row.id),
          eq(message.role, "player"),
          eq(message.summonNo, reply.summonNo),
          eq(message.roundNo, reply.roundNo),
        ),
      )
      .limit(1);
    if (player) {
      await tx
        .update(message)
        .set({ status: "pending", error: null, updatedAt: sql`now()` })
        .where(eq(message.id, player.id));
    }

    const history = await loadHistory(tx, row.id, input.userId, reply.seq);
    return { row, reply: next, player: player ?? null, history, already: false };
  });

  if (claimed.already) {
    const view = await loadConversationView(claimed.row.id, input.userId, deps, profile);
    if (!view) throw new ChatNotFoundError("会话不存在");
    return {
      ...view,
      retry: {
        replyMessageId: claimed.reply.id,
        status: "already-done",
        modelConfigured: view.model.configured,
        error: null,
        notice: null,
        settingsPath: SETTINGS_PATH,
      },
    };
  }

  const generation = await generateReply(profile, claimed.history, deps);

  await db.transaction(async (tx) => {
    await tx
      .update(message)
      .set(
        generation.ok
          ? { body: generation.text, status: "done", error: null, updatedAt: sql`now()` }
          : { body: "", status: "failed", error: generation.error, updatedAt: sql`now()` },
      )
      .where(
        and(
          eq(message.id, claimed.reply.id),
          eq(message.userId, input.userId),
          eq(message.saveId, input.saveId),
        ),
      );
    if (claimed.player) {
      await tx
        .update(message)
        .set(
          generation.ok
            ? { status: "done", error: null, updatedAt: sql`now()` }
            : { status: "failed", error: generation.error, updatedAt: sql`now()` },
        )
        .where(
          and(
            eq(message.id, claimed.player.id),
            eq(message.userId, input.userId),
            eq(message.saveId, input.saveId),
          ),
        );
    }
  });

  const view = await loadConversationView(claimed.row.id, input.userId, deps, profile);
  if (!view) throw new ChatNotFoundError("会话不存在");
  return {
    ...view,
    retry: {
      replyMessageId: claimed.reply.id,
      status: generation.ok ? "done" : "failed",
      modelConfigured: generation.modelConfigured,
      error: generation.ok ? null : generation.error,
      notice: generation.ok ? null : generation.notice,
      settingsPath: SETTINGS_PATH,
    },
  };
}

/** 显式「再次召见」：同一会话里把召见段 +1，不新建人物会话。 */
export async function startNewSummon(
  input: {
    saveId: string;
    userId: string;
    key: string;
    expectedSummonNo?: number;
  },
  deps: ChatDeps = defaultChatDeps,
): Promise<ChatView> {
  const profile = await loadChatCharacter(input.saveId, input.userId, input.key);
  if (!profile) throw new ChatNotFoundError("找不到该人物");
  const conv = await ensureDirectConversation(profile);
  const db = getDb();

  const updated = await db.transaction(async (tx) => {
    const [row] = await tx
      .select()
      .from(conversation)
      .where(
        and(
          eq(conversation.id, conv.id),
          eq(conversation.userId, input.userId),
          eq(conversation.saveId, input.saveId),
        ),
      )
      .for("update")
      .limit(1);
    if (!row) throw new ChatNotFoundError("会话不存在");
    if (input.expectedSummonNo !== undefined && row.summonNo !== input.expectedSummonNo) {
      throw new ChatVersionConflict(
        `召见段已变（当前第 ${row.summonNo} 段，请求基于第 ${input.expectedSummonNo} 段），请刷新后再试`,
      );
    }
    const [next] = await tx
      .update(conversation)
      .set({
        summonNo: sql`${conversation.summonNo} + 1`,
        version: sql`${conversation.version} + 1`,
        updatedAt: sql`now()`,
      })
      .where(eq(conversation.id, row.id))
      .returning();
    if (!next) throw new ChatError("再次召见失败，请重试");
    return next;
  });

  const view = await loadConversationView(updated.id, input.userId, deps, profile);
  if (!view) throw new ChatNotFoundError("会话不存在");
  return view;
}

// ── 内部：视图、历史与生成 ─────────────────────────────────────

function assembleView(
  conv: ConversationRow,
  messages: MessageRow[],
  modelConfigured: boolean,
  profile?: ChatCharacterProfile,
): ChatView {
  const used = messages.filter(
    (m) => m.role === "player" && m.summonNo === conv.summonNo,
  ).length;
  return {
    conversation: {
      id: conv.id,
      saveId: conv.saveId,
      kind: conv.kind,
      characterId: conv.characterId,
      characterName: conv.characterName,
      status: conv.status,
      summonNo: conv.summonNo,
      version: conv.version,
      createdAt: conv.createdAt.toISOString(),
      updatedAt: conv.updatedAt.toISOString(),
    },
    character: {
      key: conv.characterId,
      characterId: profile?.stableCharacterId ?? (conv.characterId.startsWith("legacy:") ? null : conv.characterId),
      name: conv.characterName,
      turn: profile?.turn ?? 0,
      posts: profile?.posts ?? [],
    },
    messages: messages.map(publicMessage),
    rounds: roundState(conv.summonNo, used),
    model: {
      configured: modelConfigured,
      taskKey: "npc_chat",
      settingsPath: SETTINGS_PATH,
    },
  };
}

function publicMessage(row: MessageRow): PublicMessage {
  return {
    id: row.id,
    role: row.role === "character" ? "character" : "player",
    characterId: row.characterId,
    body: row.body,
    seq: row.seq,
    summonNo: row.summonNo,
    roundNo: row.roundNo,
    status: row.status === "done" ? "done" : row.status === "failed" ? "failed" : "pending",
    error: row.error,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

/**
 * 取生成要用的最近历史：包含玩家消息（即使它后来被标成 failed），
 * 只排除失败/空的角色回复。
 */
async function loadHistory(
  tx: Tx,
  conversationId: string,
  userId: string,
  beforeSeq: number,
): Promise<MessageRow[]> {
  const rows = await tx
    .select()
    .from(message)
    .where(
      and(
        eq(message.conversationId, conversationId),
        eq(message.userId, userId),
        sql`${message.seq} < ${beforeSeq}`,
        sql`${message.body} <> ''`,
        or(eq(message.role, "player"), eq(message.status, "done")),
      ),
    )
    .orderBy(desc(message.seq))
    .limit(CHAT_HISTORY_LIMIT);
  return rows.reverse();
}

async function loadPersona(db: Db, saveId: string, name: string): Promise<NpcChatPersona> {
  const [saveCard] = await db
    .select()
    .from(npcCard)
    .where(and(eq(npcCard.saveId, saveId), eq(npcCard.name, name)))
    .limit(1);
  const [globalCard] = saveCard
    ? []
    : await db
        .select()
        .from(npcCard)
        .where(and(isNull(npcCard.saveId), eq(npcCard.name, name)))
        .limit(1);
  const card = saveCard ?? globalCard;
  return {
    name,
    persona: card?.persona ?? null,
    voice: card?.voice ?? null,
    selfRef: card?.selfRef ?? null,
    examples: parseExamples(card?.examples),
  };
}

function parseExamples(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  return raw.filter((x): x is string => typeof x === "string" && x.trim().length > 0);
}

/** 玩家消息载荷指纹：只取规范化正文，UI 杂物不影响同键重试。 */
function chatFingerprint(text: string): string {
  return createHash("sha256").update(JSON.stringify({ text })).digest("hex").slice(0, 32);
}

type Generation =
  | { ok: true; text: string; modelConfigured: boolean; error: null; notice: null }
  | {
      ok: false;
      text: null;
      modelConfigured: boolean;
      error: string;
      notice: string;
    };

/**
 * 调 `npc_chat`。未配路由或模型全部失败都**不抛给页面**：
 * 调用方把这条回复标成 failed，保留玩家消息供重试。
 */
async function generateReply(
  profile: ChatCharacterProfile,
  historyRows: MessageRow[],
  deps: ChatDeps,
): Promise<Generation> {
  const configured = await deps.hasRoute("npc_chat");
  if (!configured) {
    return {
      ok: false,
      text: null,
      modelConfigured: false,
      error: "未配置「角色对话」模型",
      notice: `未配置「角色对话」模型：玩家消息已保留为草稿。请到 ${SETTINGS_PATH} 为 npc_chat 选择主模型或备用模型。`,
    };
  }

  const history: NpcChatHistoryItem[] = historyRows.map((row) => ({
    role: row.role === "character" ? "character" : "player",
    body: row.body,
    speaker: row.role === "character" ? profile.name : "皇上",
  }));

  try {
    const persona = await loadPersona(getDb(), profile.saveId, profile.name);
    const ctx: NpcChatContext = {
      persona,
      posts: profile.posts,
      powers: profile.powers,
      unconfigured: profile.unconfigured,
      conflicts: profile.conflicts,
      history,
      date: profile.date,
      turn: profile.turn,
    };
    const prompt = buildNpcChatPrompt(ctx);
    const out = await deps.runTask({
      taskKey: "npc_chat",
      system: prompt.system,
      user: prompt.user,
      saveId: profile.saveId,
      userId: profile.userId,
    });
    const text = out.text.trim().slice(0, 4000);
    if (!text) {
      return {
        ok: false,
        text: null,
        modelConfigured: true,
        error: "模型返回了空回复",
        notice: `角色回复为空：玩家消息已保留。请检查 ${SETTINGS_PATH} 的模型配置后重试这条回复。`,
      };
    }
    return { ok: true, text, modelConfigured: true, error: null, notice: null };
  } catch (error) {
    const detail = error instanceof ModelUnavailableError
      ? error.message
      : error instanceof Error
        ? error.message
        : String(error);
    return {
      ok: false,
      text: null,
      modelConfigured: true,
      error: detail,
      notice: `角色回复生成失败：玩家消息已保留。请检查 ${SETTINGS_PATH} 的模型配置后重试这条回复。`,
    };
  }
}
