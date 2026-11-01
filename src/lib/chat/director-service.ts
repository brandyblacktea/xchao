/**
 * 导演提示的生成服务（SPEC §4.9「导演提示」第 1–6 条；A⑨ 运行服务）。
 *
 * 回复**成功**之后由路由的 `after()` 调用：判断是否该触发 → 认领本次触发占位
 * （防并发重复生成、失败不逐轮重试）→ 让模型旁观一次 → 校验后落一条未用提示。
 *
 * 纪律：
 * - 只读对话/人设/设置，**不写 message、不改世界、不调引擎、不推进回合**；
 * - 提示只属于产生它的那场单聊，按 conversation + save + user 过滤；
 * - 任何失败（未配置、模型错、空输出、非法 JSON、超长、并发落库冲突）都吞掉并返回，
 *   不抛给请求；失败时占位保持 `used`，所以同一轮不会反复重试；
 * - 任务键：配置了 `director` 路由就用 `director`，否则回退 `npc_chat`（§4.9 第 6 条）；
 * - 产出只经 `director-note-store` 入库，不入 `message` 表，也不进任何意图识别输入。
 */

import { and, desc, eq, gt, lt, or, sql } from "drizzle-orm";

import { getDb, type Db } from "@/db";
import { conversation, directorNote, message } from "@/db/schema";
import { hasRoute as realHasRoute, runTask as realRunTask } from "@/ai/runTask";
import { loadNpcPersona } from "@/lib/chat/persona";
import { loadChatSettings } from "@/lib/chat/settings";
import {
  DIRECTOR_STAGNATION_ROUNDS,
  shouldRunDirector,
  validateDirectorNote,
} from "@/lib/chat/director-trigger";
import {
  DIRECTOR_HISTORY_LIMIT,
  buildDirectorPrompt,
  type DirectorHistoryItem,
} from "@/prompts/director";

import {
  claimDirectorTrigger,
  completeDirectorTrigger,
  hasUnusedDirectorNote,
} from "./director-note-store";

/** 生成导演提示可注入的模型调用；测试注入假实现，不连真模型。 */
export interface DirectorServiceDeps {
  runTask: typeof realRunTask;
  hasRoute: typeof realHasRoute;
}

export const defaultDirectorDeps: DirectorServiceDeps = {
  runTask: realRunTask,
  hasRoute: realHasRoute,
};

/** 独立的「导演」任务键；未配置时回退到角色对话。 */
export const DIRECTOR_TASK_KEY = "director" as const;
export const DIRECTOR_TASK_FALLBACK_KEY = "npc_chat" as const;
export type DirectorTaskKey = typeof DIRECTOR_TASK_KEY | typeof DIRECTOR_TASK_FALLBACK_KEY;

/** 跳过的原因（测试与排查用；不返回给玩家）。 */
export type DirectorSkipReason =
  | "conversation-not-found"
  | "not-direct"
  | "reply-not-done"
  | "disabled"
  | "no-trigger"
  | "no-player-message"
  | "already-claimed"
  | "error";

/** 已经认领触发后没产出可用提示的原因；占位保持 used。 */
export type DirectorFailureReason = "invalid-output" | "model-failed" | "complete-failed";

export type DirectorNoteOutcome =
  | { status: "skipped"; reason: DirectorSkipReason }
  | {
      status: "generated";
      taskKey: DirectorTaskKey;
      triggerSeq: number;
      noteId: string;
      note: string;
    }
  | {
      status: "failed";
      reason: DirectorFailureReason;
      taskKey: DirectorTaskKey;
      triggerSeq: number;
    };

export interface GenerateDirectorNoteInput {
  conversationId: string;
  saveId: string;
  userId: string;
  /** 刚刚成功的角色回复消息 ID（必须属于该会话、done） */
  replyMessageId: string;
}

/**
 * 解析模型输出：严格 JSON `{"note":"..."}`。
 *
 * 非法 JSON、缺 note、非字符串、空白、超长都返回 null（调用方跳过并保持占位）。
 * 空字符串 note 视为「本次不出提示」，同样返回 null，不写空提示。
 */
export function parseDirectorOutput(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const text = raw.trim();
  if (!text) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return null;
  }
  if (typeof parsed !== "object" || parsed === null) return null;
  const note = (parsed as { note?: unknown }).note;
  return validateDirectorNote(note);
}

/**
 * 回复成功后尝试生成一条导演提示。
 *
 * 幂等/并发由 DB 保证：
 * - `(conversation_id, trigger_seq)` 唯一 → 同一玩家轮次只有一次生成；
 * - `status='unused'` 部分唯一索引 → 每场单聊最多一条可注入提示。
 */
export async function generateDirectorNoteAfterReply(
  input: GenerateDirectorNoteInput,
  deps: DirectorServiceDeps = defaultDirectorDeps,
): Promise<DirectorNoteOutcome> {
  try {
    return await runGenerate(input, deps);
  } catch {
    // 生成侧永不向请求抛错：回复已经成功，导演提示失败只是本轮跳过。
    return { status: "skipped", reason: "error" };
  }
}

async function runGenerate(
  input: GenerateDirectorNoteInput,
  deps: DirectorServiceDeps,
): Promise<DirectorNoteOutcome> {
  const db = getDb();

  const [conv] = await db
    .select()
    .from(conversation)
    .where(
      and(
        eq(conversation.id, input.conversationId),
        eq(conversation.saveId, input.saveId),
        eq(conversation.userId, input.userId),
      ),
    )
    .limit(1);
  if (!conv) return { status: "skipped", reason: "conversation-not-found" };
  if (conv.kind !== "direct") return { status: "skipped", reason: "not-direct" };

  const [reply] = await db
    .select()
    .from(message)
    .where(
      and(
        eq(message.id, input.replyMessageId),
        eq(message.conversationId, conv.id),
        eq(message.saveId, input.saveId),
        eq(message.userId, input.userId),
        eq(message.role, "character"),
        eq(message.status, "done"),
      ),
    )
    .limit(1);
  if (!reply) return { status: "skipped", reason: "reply-not-done" };

  // 导演提示是账号级开关（SPEC §4.9 第 7 条）；关闭后不判断、不调模型。
  const settings = await loadChatSettings(db, input.userId);
  if (!settings.directorEnabled) return { status: "skipped", reason: "disabled" };

  const latestTriggerSeq = await loadLatestTriggerSeq(db, input);
  const turnsSinceLast = await countPlayerTurns(db, input, latestTriggerSeq);
  const recentPlayerLengths = await loadRecentPlayerLengths(db, input);
  const hasUnusedNote = await hasUnusedDirectorNote(db, input);

  const shouldRun = shouldRunDirector({
    enabled: settings.directorEnabled,
    everyN: settings.directorEveryN,
    hasUnusedNote,
    scene: "direct",
    turnsSinceLast,
    recentPlayerLengths,
  });
  if (!shouldRun) return { status: "skipped", reason: "no-trigger" };

  // 触发点 = 这条回复对应的玩家消息 seq（该 reply 之前最近的一条玩家消息）。
  const [triggerPlayer] = await db
    .select({ seq: message.seq })
    .from(message)
    .where(
      and(
        eq(message.conversationId, conv.id),
        eq(message.saveId, input.saveId),
        eq(message.userId, input.userId),
        eq(message.role, "player"),
        lt(message.seq, reply.seq),
      ),
    )
    .orderBy(desc(message.seq))
    .limit(1);
  if (!triggerPlayer) return { status: "skipped", reason: "no-player-message" };

  const triggerSeq = triggerPlayer.seq;
  const claimed = await claimDirectorTrigger(db, {
    conversationId: input.conversationId,
    saveId: input.saveId,
    userId: input.userId,
    triggerSeq,
  });
  if (!claimed) return { status: "skipped", reason: "already-claimed" };

  // 认领成功后才读人设与历史、再调模型；任何失败都只保留占位 used。
  let taskKey: DirectorTaskKey = DIRECTOR_TASK_FALLBACK_KEY;
  let note: string | null = null;
  try {
    const name = conv.characterName ?? "角色";
    const persona = await loadNpcPersona(db, input.saveId, name);
    const history = await loadDirectorHistory(db, input, reply.seq, name);
    const prompt = buildDirectorPrompt({
      persona: { name, persona: persona.persona, conduct: persona.conduct },
      scale: persona.scale,
      scaleNote: persona.scaleNote,
      history,
    });

    const directorConfigured = await deps.hasRoute(DIRECTOR_TASK_KEY);
    taskKey = directorConfigured ? DIRECTOR_TASK_KEY : DIRECTOR_TASK_FALLBACK_KEY;

    const out = await deps.runTask({
      taskKey,
      system: prompt.system,
      user: prompt.user,
      json: true,
      saveId: input.saveId,
      userId: input.userId,
    });
    note = parseDirectorOutput(out.text);
  } catch {
    return { status: "failed", reason: "model-failed", taskKey, triggerSeq };
  }
  if (!note) return { status: "failed", reason: "invalid-output", taskKey, triggerSeq };

  // 落库：部分唯一索引兜底（同时已有一条未用提示时这里失败，不会出现第二条）。
  try {
    const completed = await completeDirectorTrigger(db, {
      id: claimed.id,
      userId: input.userId,
      saveId: input.saveId,
      note,
    });
    if (!completed) return { status: "failed", reason: "complete-failed", taskKey, triggerSeq };
    return { status: "generated", taskKey, triggerSeq, noteId: completed.id, note: completed.note };
  } catch {
    return { status: "failed", reason: "complete-failed", taskKey, triggerSeq };
  }
}

/** 最近一次触发（任意状态）的玩家 seq；没有触发过返回 null。 */
async function loadLatestTriggerSeq(
  db: Db,
  input: GenerateDirectorNoteInput,
): Promise<number | null> {
  const [row] = await db
    .select({ triggerSeq: sql<number>`max(${directorNote.triggerSeq})::int` })
    .from(directorNote)
    .where(
      and(
        eq(directorNote.conversationId, input.conversationId),
        eq(directorNote.saveId, input.saveId),
        eq(directorNote.userId, input.userId),
      ),
    );
  const value = row?.triggerSeq;
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

/** 上一次触发之后的玩家消息数；从未触发则计本场全部玩家消息。 */
async function countPlayerTurns(
  db: Db,
  input: GenerateDirectorNoteInput,
  latestTriggerSeq: number | null,
): Promise<number> {
  const [row] = await db
    .select({ count: sql<number>`count(*)::int` })
    .from(message)
    .where(
      and(
        eq(message.conversationId, input.conversationId),
        eq(message.saveId, input.saveId),
        eq(message.userId, input.userId),
        eq(message.role, "player"),
        latestTriggerSeq === null ? undefined : gt(message.seq, latestTriggerSeq),
      ),
    );
  return Number(row?.count ?? 0);
}

/** 最近三条玩家消息正文（trim 后）的长度，按时间顺序。 */
async function loadRecentPlayerLengths(
  db: Db,
  input: GenerateDirectorNoteInput,
): Promise<number[]> {
  const rows = await db
    .select({ body: message.body })
    .from(message)
    .where(
      and(
        eq(message.conversationId, input.conversationId),
        eq(message.saveId, input.saveId),
        eq(message.userId, input.userId),
        eq(message.role, "player"),
      ),
    )
    .orderBy(desc(message.seq))
    .limit(DIRECTOR_STAGNATION_ROUNDS);
  return rows.reverse().map((row) => row.body.trim().length);
}

/** 围观材料：截至这条回复的最近 16 条对话（玩家 + 已完成的角色回复，正文非空）。 */
async function loadDirectorHistory(
  db: Db,
  input: GenerateDirectorNoteInput,
  beforeOrEqualSeq: number,
  characterName: string,
): Promise<DirectorHistoryItem[]> {
  const rows = await db
    .select({ role: message.role, body: message.body })
    .from(message)
    .where(
      and(
        eq(message.conversationId, input.conversationId),
        eq(message.saveId, input.saveId),
        eq(message.userId, input.userId),
        sql`${message.seq} <= ${beforeOrEqualSeq}`,
        sql`${message.body} <> ''`,
        or(eq(message.role, "player"), eq(message.status, "done")),
      ),
    )
    .orderBy(desc(message.seq))
    .limit(DIRECTOR_HISTORY_LIMIT);
  return rows.reverse().map((row) => ({
    speaker: row.role === "player" ? "皇上" : characterName,
    body: row.body,
  }));
}
