import { createHash, randomUUID } from "node:crypto";

import { and, asc, eq, inArray, isNull, lt, or, sql } from "drizzle-orm";

import { getDb } from "@/db";
import {
  conversation,
  meetingParticipant,
  meetingRound,
  meetingSummary,
  message,
  resolutionDraft,
} from "@/db/schema";
import { hasRoute as realHasRoute, runTask as realRunTask } from "@/ai/runTask";
import { characterConversationKey, sameRequestPayload } from "@/lib/chat/core";
import { parseStageDirections } from "@/lib/chat/stage-directions";
import { loadNpcPersona } from "@/lib/chat/persona";
import { TONE_TEMPERATURE, loadChatSettings } from "@/lib/chat/settings";
import { loadChatCharacter, type ChatCharacterProfile } from "@/lib/chat/service";
import { readOrg, type OrgReadResult } from "@/lib/org/load";
import { loadFiles } from "@/engine-client/dir";
import { isUuid } from "@/lib/workflow/draft";
import {
  buildMeetingSpeechPrompt,
  buildMeetingSummaryPrompt,
  type MeetingVisibleSpeech,
} from "@/prompts/meeting";

import {
  buildRoundQueue,
  dedupeKeys,
  findCandidate,
  isMeetingTerminal,
  parseMeetingSummary,
  roundStatusAfterGeneration,
  type MeetingPost,
  type MeetingSummaryCandidate,
  type MeetingSummaryItem,
  type MeetingSummaryOutput,
} from "./core";
import { historyForSpeaker, summarySpeeches } from "./stage-views";

/**
 * 会议服务层（P2-2）。
 *
 * 关键纪律：
 * - 会议复用 conversation(kind='meeting') 与 message；参会关系、轮次、纪要、决议草稿另表；
 * - 所有查询带 user_id + save_id；跨用户/跨存档当作不存在；
 * - 模型调用不持锁：先短事务推进游标并落 pending，再调用，最后短事务落状态；
 * - 结束/取消/暂停后晚到的回复不写入正文、不续开会议；
 * - 本轮只产生「决议草稿（pending／待办理）」，不执行、不掷骰、不调用 Python 引擎。
 */

export const MEETING_SETTINGS_PATH = "/settings/llm";
export const MEETING_HISTORY_LIMIT = 20;

/** 一次会议发言生成持有的租约；过期 generating 视为断线，可回收。 */
export const MEETING_GENERATION_LEASE_MS = 5 * 60 * 1000;
export const MEETING_STALE_GENERATION_ERROR = "生成中断，可重试";

function meetingLeaseFromNow(now = Date.now()): Date {
  return new Date(now + MEETING_GENERATION_LEASE_MS);
}

export interface MeetingDeps {
  runTask: typeof realRunTask;
  hasRoute: typeof realHasRoute;
}

export const defaultMeetingDeps: MeetingDeps = {
  runTask: realRunTask,
  hasRoute: realHasRoute,
};

export class MeetingError extends Error {
  constructor(
    message: string,
    readonly code = 3,
    readonly status = 400,
  ) {
    super(message);
    this.name = "MeetingError";
  }
}

export class MeetingNotFoundError extends MeetingError {
  constructor(message = "找不到该会议") {
    super(message, 1, 404);
    this.name = "MeetingNotFoundError";
  }
}

export class MeetingConflictError extends MeetingError {
  constructor(message: string) {
    super(message, 3, 409);
    this.name = "MeetingConflictError";
  }
}

export class MeetingBusyError extends MeetingError {
  constructor() {
    super("上一位正在生成发言，请稍后再试", 3, 409);
    this.name = "MeetingBusyError";
  }
}

export interface MeetingParticipantView {
  id: string;
  characterId: string;
  characterName: string;
  posts: MeetingPost[];
  orgRevision: number | null;
  status: "joined" | "left";
  joinedAt: string;
  leftAt: string | null;
  /** 当前任职（与入会快照分开；用于提示调职/去职） */
  currentPosts: MeetingPost[];
  departed: boolean;
}

export interface MeetingRoundView {
  id: string;
  roundNo: number;
  status: string;
  queue: string[];
  cursor: number;
  maxCalls: number;
  remaining: number;
  createdAt: string;
  updatedAt: string;
}

export interface MeetingMessageView {
  id: string;
  role: "character" | "player";
  characterId: string | null;
  characterName: string | null;
  body: string;
  seq: number;
  roundNo: number;
  status: "pending" | "done" | "failed";
  error: string | null;
  createdAt: string;
}

export interface MeetingSummaryView {
  id: string;
  sourceMessageIds: string[];
  sourceSeq: number;
  opinions: MeetingSummaryItem[];
  disagreements: MeetingSummaryItem[];
  todos: MeetingSummaryItem[];
  candidates: MeetingSummaryCandidate[];
  model: string | null;
  createdAt: string;
  /** 之后又有发言 = 纪要已落后 */
  stale: boolean;
}

export interface ResolutionDraftView {
  id: string;
  meetingId: string;
  summaryId: string;
  candidateId: string;
  title: string;
  body: string;
  sourceMessageIds: string[];
  version: number;
  status: "pending";
  createdAt: string;
  notice: string;
}

export interface MeetingView {
  /** 写接口幂等回放标记；只作回执，不参与业务状态 */
  replayed?: boolean;
  meeting: {
    id: string;
    saveId: string;
    kind: "meeting";
    title: string;
    agenda: string | null;
    orgRevision: number | null;
    status: string;
    version: number;
    createdAt: string;
    updatedAt: string;
  };
  participants: MeetingParticipantView[];
  rounds: MeetingRoundView[];
  messages: MeetingMessageView[];
  summary: MeetingSummaryView | null;
  resolutions: ResolutionDraftView[];
  currentRound: MeetingRoundView | null;
  model: {
    npcChat: boolean;
    meetingSummary: boolean;
    settingsPath: string;
  };
}

export interface MeetingRoundStartResult extends MeetingView {
  startedRound: {
    roundNo: number;
    maxCalls: number;
    queue: string[];
    status: string;
  };
}

export interface MeetingSpeechResult extends MeetingView {
  speech: {
    messageId: string;
    characterId: string;
    characterName: string;
    roundNo: number;
    seq: number;
    status: "done" | "failed";
    body: string;
    error: string | null;
    notice: string | null;
    discarded: boolean;
    settingsPath: string;
  } | null;
}

export interface MeetingSummaryResult extends MeetingView {
  summaryRequest: {
    status: "done" | "replayed" | "unavailable" | "invalid" | "failed";
    modelConfigured: boolean;
    error: string | null;
    notice: string | null;
    settingsPath: string;
  };
}

export interface MeetingResolutionResult extends MeetingView {
  resolution: ResolutionDraftView;
  replayed: boolean;
}

export interface SendMeetingPlayerMessageInput {
  saveId: string;
  meetingId: string;
  userId: string;
  text: unknown;
  respondentIds?: unknown;
  expectedVersion?: unknown;
  idempotencyKey: string;
}

export interface MeetingPlayerMessageResult extends MeetingView {
  message: MeetingMessageView;
  replayed?: boolean;
  startedRound?: {
    roundNo: number;
    maxCalls: number;
    queue: string[];
    status: string;
  };
}

/**
 * 校验皇上发言文本与格式（沿用单聊玩家消息，SPEC §4.9 / §4.13）：
 * - 消息不能为空，去首尾空白，不超过 4000 字；
 * - 动作用全角圆括号，最多一处，不超过约 30 字；
 * - 心理活动用〔〕，最多一处，不超过约 30 字。
 */
export function validatePlayerSpeechFormat(raw: unknown): string {
  if (typeof raw !== "string") {
    throw new MeetingError("消息正文必须是字符串", 2, 400);
  }
  const text = raw.trim();
  if (!text || text.length > 4000) {
    throw new MeetingError("消息不能为空，且不超过 4000 字", 2, 400);
  }
  const segments = parseStageDirections(text);
  const actions = segments.filter((s) => s.kind === "action");
  const inners = segments.filter((s) => s.kind === "inner");
  if (actions.length > 1) {
    throw new MeetingError("动作最多一处", 2, 400);
  }
  if (actions.some((a) => a.text.length > 30)) {
    throw new MeetingError("动作不得超过 30 字", 2, 400);
  }
  if (inners.length > 1) {
    throw new MeetingError("心理活动最多一处", 2, 400);
  }
  if (inners.some((i) => i.text.length > 30)) {
    throw new MeetingError("心理活动不得超过 30 字", 2, 400);
  }
  return text;
}

interface ResolvedParticipant {
  characterId: string;
  characterName: string;
  posts: MeetingPost[];
  orgRevision: number | null;
}

function normalizeText(raw: unknown, field: string, max: number): string {
  if (typeof raw !== "string") throw new MeetingError(`${field}必须是字符串`, 2, 400);
  const text = raw.trim();
  if (!text) throw new MeetingError(`${field}不能为空`, 2, 400);
  if (text.length > max) throw new MeetingError(`${field}不能超过 ${max} 字`, 2, 400);
  return text;
}

function optionalText(raw: unknown, field: string, max: number): string | null {
  if (raw === undefined || raw === null || raw === "") return null;
  if (typeof raw !== "string") throw new MeetingError(`${field}必须是字符串`, 2, 400);
  const text = raw.trim();
  if (!text) return null;
  if (text.length > max) throw new MeetingError(`${field}不能超过 ${max} 字`, 2, 400);
  return text;
}

function asArray<T>(value: unknown): T[] {
  return Array.isArray(value) ? (value as T[]) : [];
}

function messageStatus(raw: string): "pending" | "done" | "failed" {
  return raw === "done" ? "done" : raw === "failed" ? "failed" : "pending";
}

/**
 * 回收过期 generating 轮次（进程中断/请求丢失）。
 *
 * 只回收本轮 pending 的那条发言，把轮次标 failed 并清空 token/租约；
 * 不碰其它轮次、不碰已成功发言。玩家之后可单独重试这条发言。
 */
export async function recoverStaleMeetingGenerations(
  meetingId: string,
  userId: string,
  saveId: string,
  now: Date = new Date(),
): Promise<number> {
  const db = getDb();
  const stale = await db
    .select()
    .from(meetingRound)
    .where(and(
      eq(meetingRound.meetingId, meetingId),
      eq(meetingRound.userId, userId),
      eq(meetingRound.saveId, saveId),
      eq(meetingRound.status, "generating"),
      or(isNull(meetingRound.leaseUntil), lt(meetingRound.leaseUntil, now)),
    ));
  let recovered = 0;
  for (const round of stale) {
    const changed = await db.transaction(async (tx) => {
      const [current] = await tx
        .select()
        .from(meetingRound)
        .where(and(eq(meetingRound.id, round.id), eq(meetingRound.status, "generating")))
        .for("update")
        .limit(1);
      if (!current) return false;
      if (current.leaseUntil && current.leaseUntil >= now) return false;
      await tx
        .update(message)
        .set({ status: "failed", error: MEETING_STALE_GENERATION_ERROR, updatedAt: sql`now()` })
        .where(and(
          eq(message.conversationId, meetingId),
          eq(message.userId, userId),
          eq(message.saveId, saveId),
          eq(message.roundNo, round.roundNo),
          eq(message.role, "character"),
          eq(message.status, "pending"),
        ));
      await tx
        .update(meetingRound)
        .set({
          status: "failed",
          generationEpoch: sql`${meetingRound.generationEpoch} + 1`,
          generationToken: null,
          generationMessageId: null,
          leaseUntil: null,
          updatedAt: sql`now()`,
        })
        .where(eq(meetingRound.id, round.id));
      return true;
    });
    if (changed) recovered += 1;
  }
  return recovered;
}

function postView(row: {
  positionId?: string;
  appointmentId?: string;
  unitId?: string;
  post: string;
  org: string;
  fen?: string;
  duty?: string;
}): MeetingPost {
  return {
    positionId: row.positionId ?? null,
    appointmentId: row.appointmentId ?? null,
    unitId: row.unitId ?? null,
    post: row.post,
    org: row.org,
    fen: row.fen ?? null,
    duty: row.duty ?? null,
  };
}

/** 从现有组织读取里把一个人解析成会议参会快照；找不到就明确报错。 */
function resolveOne(org: OrgReadResult, key: string): ResolvedParticipant {
  if (org.ext) {
    const hits = org.ext.characters.filter((c) => c.id === key || c.engineName === key);
    if (hits.length !== 1) {
      throw new MeetingError(`找不到人物：${key}（或重名冲突，需指定稳定 ID）`, 3, 404);
    }
    const character = hits[0]!;
    const rows = (org.view.members.get(character.engineName) ?? []).filter((row) => !!row.appointmentId);
    return {
      characterId: character.id,
      characterName: character.engineName,
      posts: rows.map(postView),
      orgRevision: org.ext.revision,
    };
  }
  const rows = org.view.members.get(key);
  if (!rows) throw new MeetingError(`找不到人物：${key}`, 3, 404);
  return {
    characterId: characterConversationKey({ characterId: null, name: key }),
    characterName: key,
    posts: rows.filter((row) => !row.gone).map(postView),
    orgRevision: null,
  };
}

async function resolveParticipants(
  org: OrgReadResult,
  keys: string[],
): Promise<ResolvedParticipant[]> {
  const out = new Map<string, ResolvedParticipant>();
  for (const key of dedupeKeys(keys)) {
    const resolved = resolveOne(org, key);
    // 同一人用稳定 ID 与旧姓名各点一次时，按稳定键只留一份。
    if (!out.has(resolved.characterId)) out.set(resolved.characterId, resolved);
  }
  if (out.size === 0) throw new MeetingError("会议至少需要一位参会人", 2, 400);
  return [...out.values()];
}

/**
 * 所有会议写操作的前置闸：同一 meetingId 必须属于当前用户**且**属于 URL 里的存档。
 * 只按 user_id 过滤会让「自己的另一个存档」被当成同一个会议，跨存档校验就漏了。
 */
async function assertMeetingInSave(
  meetingId: string,
  userId: string,
  saveId: string,
): Promise<void> {
  const db = getDb();
  const [meeting] = await db
    .select({ id: conversation.id })
    .from(conversation)
    .where(
      and(
        eq(conversation.id, meetingId),
        eq(conversation.userId, userId),
        eq(conversation.saveId, saveId),
        eq(conversation.kind, "meeting"),
      ),
    )
    .limit(1);
  if (!meeting) throw new MeetingNotFoundError();
}

/** 召开会议：主题/议题 + 参会人快照 + 组织版本；同人兼多职只入会一次。 */
export async function createMeeting(input: {
  saveId: string;
  userId: string;
  topic: unknown;
  agenda?: unknown;
  participantIds: unknown;
}): Promise<MeetingView> {
  const topic = normalizeText(input.topic, "会议主题", 200);
  const agenda = optionalText(input.agenda, "会议议题", 2000);
  if (!Array.isArray(input.participantIds)) {
    throw new MeetingError("participantIds 必须是数组", 2, 400);
  }
  const org = await readOrg(input.saveId, input.userId);
  if (!org) throw new MeetingNotFoundError("找不到该存档");
  const participants = await resolveParticipants(
    org,
    input.participantIds.filter((x): x is string => typeof x === "string"),
  );

  const db = getDb();
  const meeting = await db.transaction(async (tx) => {
    const [row] = await tx
      .insert(conversation)
      .values({
        userId: input.userId,
        saveId: input.saveId,
        kind: "meeting",
        characterId: null,
        characterName: null,
        title: topic,
        agenda,
        orgRevision: org.ext?.revision ?? null,
        status: "active",
        summonNo: 1,
      })
      .returning();
    if (!row) throw new MeetingError("会议创建失败，请重试");
    await tx.insert(meetingParticipant).values(
      participants.map((participant) => ({
        meetingId: row.id,
        userId: input.userId,
        saveId: input.saveId,
        characterId: participant.characterId,
        characterName: participant.characterName,
        posts: participant.posts,
        orgRevision: participant.orgRevision,
        status: "joined",
      })),
    );
    return row;
  });

  const view = await loadMeetingView(meeting.id, input.userId, input.saveId);
  if (!view) throw new MeetingNotFoundError("会议创建后读取失败");
  return view;
}

/** 会议列表：只列自己的存档、自己的会议。 */
export async function listMeetings(saveId: string, userId: string): Promise<MeetingView[]> {
  const db = getDb();
  const rows = await db
    .select()
    .from(conversation)
    .where(
      and(
        eq(conversation.userId, userId),
        eq(conversation.saveId, saveId),
        eq(conversation.kind, "meeting"),
      ),
    )
    .orderBy(asc(conversation.createdAt));
  const out: MeetingView[] = [];
  for (const row of rows) {
    const view = await loadMeetingView(row.id, userId, saveId);
    if (view) out.push(view);
  }
  return out;
}

/** 会议详情：参会人、轮次、发言、纪要、决议草稿与模型状态。 */
export async function loadMeetingView(
  meetingId: string,
  userId: string,
  saveId: string,
  deps: MeetingDeps = defaultMeetingDeps,
): Promise<MeetingView | null> {
  const db = getDb();
  const [meeting] = await db
    .select()
    .from(conversation)
    .where(
      and(
        eq(conversation.id, meetingId),
        eq(conversation.userId, userId),
        eq(conversation.saveId, saveId),
        eq(conversation.kind, "meeting"),
      ),
    )
    .limit(1);
  if (!meeting) return null;

  // 进程中断留下的 generating 轮次：先回收，否则界面会永久卡在「生成中」。
  await recoverStaleMeetingGenerations(meeting.id, userId, saveId);

  const [participants, rounds, messages, summaries, resolutions] = await Promise.all([
    db
      .select()
      .from(meetingParticipant)
      .where(and(
        eq(meetingParticipant.meetingId, meeting.id),
        eq(meetingParticipant.userId, userId),
        eq(meetingParticipant.saveId, saveId),
      ))
      .orderBy(asc(meetingParticipant.joinedAt)),
    db
      .select()
      .from(meetingRound)
      .where(and(
        eq(meetingRound.meetingId, meeting.id),
        eq(meetingRound.userId, userId),
        eq(meetingRound.saveId, saveId),
      ))
      .orderBy(asc(meetingRound.roundNo)),
    db
      .select()
      .from(message)
      .where(and(
        eq(message.conversationId, meeting.id),
        eq(message.userId, userId),
        eq(message.saveId, saveId),
      ))
      .orderBy(asc(message.seq)),
    db
      .select()
      .from(meetingSummary)
      .where(and(
        eq(meetingSummary.meetingId, meeting.id),
        eq(meetingSummary.userId, userId),
        eq(meetingSummary.saveId, saveId),
      ))
      .limit(1),
    db
      .select()
      .from(resolutionDraft)
      .where(and(
        eq(resolutionDraft.meetingId, meeting.id),
        eq(resolutionDraft.userId, userId),
        eq(resolutionDraft.saveId, saveId),
      ))
      .orderBy(asc(resolutionDraft.createdAt)),
  ]);

  const org = await readOrg(meeting.saveId, userId);
  const participantViews = participants.map((participant) => {
    const current = org?.view.members.get(participant.characterName) ?? [];
    const currentPosts = current.filter((row) => !row.gone).map(postView);
    const extCharacter = org?.ext?.characters.find((c) => c.id === participant.characterId);
    const departed = extCharacter
      ? extCharacter.status !== "active" || currentPosts.length === 0
      : current.length > 0 && currentPosts.length === 0;
    return {
      id: participant.id,
      characterId: participant.characterId,
      characterName: participant.characterName,
      posts: asArray<MeetingPost>(participant.posts),
      orgRevision: participant.orgRevision,
      status: participant.status === "left" ? "left" : "joined",
      joinedAt: participant.joinedAt.toISOString(),
      leftAt: participant.leftAt?.toISOString() ?? null,
      currentPosts,
      departed,
    } satisfies MeetingParticipantView;
  });

  const nameById = new Map(participantViews.map((p) => [p.characterId, p.characterName]));
  const messageViews: MeetingMessageView[] = messages.map((row) => {
    const characterId = row.characterId;
    return {
      id: row.id,
      role: row.role === "player" ? "player" : "character",
      characterId,
      characterName:
        row.role === "player"
          ? "皇上"
          : (characterId ? nameById.get(characterId) ?? row.characterId : null),
      body: row.body,
      seq: row.seq,
      roundNo: row.roundNo,
      status: messageStatus(row.status),
      error: row.error,
      createdAt: row.createdAt.toISOString(),
    };
  });

  const roundViews: MeetingRoundView[] = rounds.map((row) => {
    const queue = asArray<string>(row.queue);
    return {
      id: row.id,
      roundNo: row.roundNo,
      status: row.status,
      queue,
      cursor: row.cursor,
      maxCalls: row.maxCalls,
      remaining: Math.max(0, queue.length - row.cursor),
      createdAt: row.createdAt.toISOString(),
      updatedAt: row.updatedAt.toISOString(),
    };
  });

  const summaryRow = summaries[0];
  const maxSeq = messages
    .filter((row) => (row.role === "character" || row.role === "player") && row.status === "done")
    .reduce((max, row) => Math.max(max, row.seq), 0);
  const summaryView: MeetingSummaryView | null = summaryRow
    ? {
        id: summaryRow.id,
        sourceMessageIds: asArray<string>(summaryRow.sourceMessageIds),
        sourceSeq: summaryRow.sourceSeq,
        opinions: asArray<MeetingSummaryItem>(summaryRow.opinions),
        disagreements: asArray<MeetingSummaryItem>(summaryRow.disagreements),
        todos: asArray<MeetingSummaryItem>(summaryRow.todos),
        candidates: asArray<MeetingSummaryCandidate>(summaryRow.candidates),
        model: summaryRow.model,
        createdAt: summaryRow.createdAt.toISOString(),
        stale: maxSeq > summaryRow.sourceSeq,
      }
    : null;

  const [npcChat, meetingSummaryConfigured] = await Promise.all([
    deps.hasRoute("npc_chat"),
    deps.hasRoute("meeting_summary"),
  ]);

  return {
    meeting: {
      id: meeting.id,
      saveId: meeting.saveId,
      kind: "meeting",
      title: meeting.title ?? "",
      agenda: meeting.agenda,
      orgRevision: meeting.orgRevision,
      status: meeting.status,
      version: meeting.version,
      createdAt: meeting.createdAt.toISOString(),
      updatedAt: meeting.updatedAt.toISOString(),
    },
    participants: participantViews,
    rounds: roundViews,
    messages: messageViews,
    summary: summaryView,
    resolutions: resolutions.map((row) => ({
      id: row.id,
      meetingId: row.meetingId,
      summaryId: row.summaryId,
      candidateId: row.candidateId,
      title: row.title,
      body: row.body,
      sourceMessageIds: asArray<string>(row.sourceMessageIds),
      version: row.version,
      status: "pending" as const,
      createdAt: row.createdAt.toISOString(),
      notice: "待办理，尚未执行",
    })),
    currentRound: roundViews.at(-1) ?? null,
    model: {
      npcChat,
      meetingSummary: meetingSummaryConfigured,
      settingsPath: MEETING_SETTINGS_PATH,
    },
  };
}

/**
 * 在事务中开启一轮（核心逻辑抽出供普通开轮与皇上点名开轮共享）。
 * 入参 meeting 必须已由调用方加行锁（FOR UPDATE）。
 */
export async function startMeetingRoundTx(
  tx: Parameters<Parameters<ReturnType<typeof getDb>["transaction"]>[0]>[0],
  input: {
    meeting: typeof conversation.$inferSelect;
    userId: string;
    saveId: string;
    speakerIds?: string[];
    expectedVersion?: number;
    incrementVersion?: boolean;
  },
): Promise<{ round: typeof meetingRound.$inferSelect; queue: string[] }> {
  const meeting = input.meeting;
  if (meeting.status !== "active") {
    throw new MeetingConflictError("会议当前不是进行中，不能开启新一轮");
  }
  if (input.expectedVersion !== undefined && meeting.version !== input.expectedVersion) {
    throw new MeetingConflictError(
      `会议版本已变（当前 ${meeting.version}，请求基于 ${input.expectedVersion}），请刷新`,
    );
  }

  const participants = await tx
    .select()
    .from(meetingParticipant)
    .where(and(
      eq(meetingParticipant.meetingId, meeting.id),
      eq(meetingParticipant.userId, input.userId),
      eq(meetingParticipant.saveId, input.saveId),
    ))
    .orderBy(asc(meetingParticipant.joinedAt));
  // 点名既接受稳定 ID，也接受当前姓名；统一归到稳定键再建队列。
  const normalizedRequested = input.speakerIds?.map(
    (value) => participants.find((p) => p.characterId === value || p.characterName === value)?.characterId ?? value,
  );
  const built = buildRoundQueue(participants, normalizedRequested);
  if (built.unknown.length > 0 || built.notJoined.length > 0) {
    throw new MeetingError("点名名单里有不在会或已离开的人，请刷新名单", 3, 409);
  }
  if (built.queue.length === 0) throw new MeetingError("本轮没有可发言的人", 3, 400);

  const existingRounds = await tx
    .select()
    .from(meetingRound)
    .where(and(
      eq(meetingRound.meetingId, meeting.id),
      eq(meetingRound.userId, input.userId),
      eq(meetingRound.saveId, input.saveId),
    ));
  if (existingRounds.some((r) => ["running", "generating", "paused"].includes(r.status))) {
    throw new MeetingConflictError("已有一轮尚未结束；请先继续/暂停/结束它，再开新一轮");
  }
  const roundNo = existingRounds.reduce((max, r) => Math.max(max, r.roundNo), 0) + 1;
  const [round] = await tx
    .insert(meetingRound)
    .values({
      meetingId: meeting.id,
      userId: input.userId,
      saveId: meeting.saveId,
      roundNo,
      status: "running",
      queue: built.queue,
      cursor: 0,
      maxCalls: built.queue.length,
    })
    .returning();
  if (!round) throw new MeetingError("轮次创建失败，请重试");
  if (input.incrementVersion !== false) {
    await tx
      .update(conversation)
      .set({ version: sql`${conversation.version} + 1`, updatedAt: sql`now()` })
      .where(eq(conversation.id, meeting.id));
  }
  return { round, queue: built.queue };
}

/** 开启一轮。`speakerIds` 给定时按点名顺序；不传则全体 joined 依次发言。 */
export async function startMeetingRound(
  input: {
    meetingId: string;
    userId: string;
    saveId: string;
    speakerIds?: unknown;
    expectedVersion?: unknown;
  },
  deps: MeetingDeps = defaultMeetingDeps,
): Promise<MeetingRoundStartResult> {
  await assertMeetingInSave(input.meetingId, input.userId, input.saveId);
  await recoverStaleMeetingGenerations(input.meetingId, input.userId, input.saveId);
  if (input.speakerIds !== undefined && !Array.isArray(input.speakerIds)) {
    throw new MeetingError("speakerIds 必须是数组", 2, 400);
  }
  if (
    input.expectedVersion !== undefined
    && (!Number.isInteger(input.expectedVersion) || (input.expectedVersion as number) < 0)
  ) {
    throw new MeetingError("expectedVersion 必须是非负整数", 2, 400);
  }
  const requested = Array.isArray(input.speakerIds)
    ? input.speakerIds.filter((x): x is string => typeof x === "string")
    : undefined;
  const db = getDb();

  const started = await db.transaction(async (tx) => {
    const [meeting] = await tx
      .select()
      .from(conversation)
      .where(
        and(
          eq(conversation.id, input.meetingId),
          eq(conversation.userId, input.userId),
          eq(conversation.saveId, input.saveId),
          eq(conversation.kind, "meeting"),
        ),
      )
      .for("update")
      .limit(1);
    if (!meeting) throw new MeetingNotFoundError();
    return startMeetingRoundTx(tx, {
      meeting,
      userId: input.userId,
      saveId: input.saveId,
      speakerIds: requested,
      expectedVersion: typeof input.expectedVersion === "number" ? input.expectedVersion : undefined,
    });
  });

  const view = await loadMeetingView(input.meetingId, input.userId, input.saveId, deps);
  if (!view) throw new MeetingNotFoundError();
  return {
    ...view,
    startedRound: {
      roundNo: started.round.roundNo,
      maxCalls: started.round.maxCalls,
      queue: started.queue,
      status: started.round.status,
    },
  };
}

/**
 * 发送一条会议皇上发言（SPEC §4.13 / 委员会裁决 2026-11-06）。
 *
 * 关键实现：
 * - 单事务同一锁序：锁会议行（conversation FOR UPDATE）→ 锁内取号 seq=max+1 → 插入 role='player'、character_id=NULL、status='done' 消息 → conversation.version+1；
 * - 不锁存档，不碰轮次状态/游标/队列/租约；
 * - 点名回应（respondentIds 非空）：若有未结束轮次直接 409 且零写入；若无则原子开轮；
 * - 幂等：按 message_player_idem_key 唯一索引与请求指纹回放。
 */
export async function sendMeetingPlayerMessage(
  input: SendMeetingPlayerMessageInput,
  deps: MeetingDeps = defaultMeetingDeps,
): Promise<MeetingPlayerMessageResult> {
  if (!isUuid(input.saveId) || !isUuid(input.meetingId)) {
    throw new MeetingNotFoundError();
  }
  await assertMeetingInSave(input.meetingId, input.userId, input.saveId);

  const validatedText = validatePlayerSpeechFormat(input.text);

  if (input.respondentIds !== undefined && !Array.isArray(input.respondentIds)) {
    throw new MeetingError("respondentIds 必须是数组", 2, 400);
  }
  if (
    input.expectedVersion !== undefined
    && (!Number.isInteger(input.expectedVersion) || (input.expectedVersion as number) < 0)
  ) {
    throw new MeetingError("expectedVersion 必须是非负整数", 2, 400);
  }

  const requestedRespondents = Array.isArray(input.respondentIds)
    ? input.respondentIds.filter((x): x is string => typeof x === "string")
    : undefined;
  const hasRespondents = requestedRespondents !== undefined && requestedRespondents.length > 0;

  const fingerprint = createHash("sha256")
    .update(JSON.stringify({ text: validatedText, respondentIds: requestedRespondents ?? null }))
    .digest("hex");

  const db = getDb();
  const prepared = await db.transaction(async (tx) => {
    // 1. 锁会议行（conversation FOR UPDATE）
    const [meeting] = await tx
      .select()
      .from(conversation)
      .where(
        and(
          eq(conversation.id, input.meetingId),
          eq(conversation.userId, input.userId),
          eq(conversation.saveId, input.saveId),
          eq(conversation.kind, "meeting"),
        ),
      )
      .for("update")
      .limit(1);
    if (!meeting) throw new MeetingNotFoundError();

    // 2. 幂等检查：同键回放返回已有消息，不重复写、不重复开轮
    const [existing] = await tx
      .select()
      .from(message)
      .where(
        and(
          eq(message.conversationId, meeting.id),
          eq(message.userId, input.userId),
          eq(message.role, "player"),
          eq(message.idempotencyKey, input.idempotencyKey),
        ),
      )
      .limit(1);
    if (existing) {
      if (!sameRequestPayload(existing.requestFingerprint, fingerprint)) {
        throw new MeetingConflictError("同键不同载荷");
      }
      return {
        meeting,
        playerMessage: existing,
        replayed: true,
        startedRound: null as { roundNo: number; maxCalls: number; queue: string[]; status: string } | null,
      };
    }

    // 3. 会议非进行中（结束/取消/暂停）拒绝
    if (meeting.status !== "active") {
      throw new MeetingConflictError("会议当前不是进行中，不能发言");
    }

    // 4. 旧 expectedVersion 返回 409
    if (input.expectedVersion !== undefined && meeting.version !== input.expectedVersion) {
      throw new MeetingConflictError(
        `会议版本已变（当前 ${meeting.version}，请求基于 ${input.expectedVersion}），请刷新`,
      );
    }

    // 查询已有轮次
    const existingRounds = await tx
      .select()
      .from(meetingRound)
      .where(
        and(
          eq(meetingRound.meetingId, meeting.id),
          eq(meetingRound.userId, input.userId),
          eq(meetingRound.saveId, input.saveId),
        ),
      );

    // 5. 若点名：先检查是否有未结束轮次及校验参会人，有未结束轮次直接 409 且零写入
    if (hasRespondents) {
      if (existingRounds.some((r) => ["running", "generating", "paused"].includes(r.status))) {
        throw new MeetingConflictError("已有一轮尚未结束；请先继续/暂停/结束它，再开新一轮");
      }
      const participants = await tx
        .select()
        .from(meetingParticipant)
        .where(
          and(
            eq(meetingParticipant.meetingId, meeting.id),
            eq(meetingParticipant.userId, input.userId),
            eq(meetingParticipant.saveId, input.saveId),
          ),
        )
        .orderBy(asc(meetingParticipant.joinedAt));
      const normalizedRequested = requestedRespondents.map(
        (value) => participants.find((p) => p.characterId === value || p.characterName === value)?.characterId ?? value,
      );
      const built = buildRoundQueue(participants, normalizedRequested);
      if (built.unknown.length > 0 || built.notJoined.length > 0) {
        throw new MeetingError("点名名单里有不在会或已离开的人，请刷新名单", 3, 409);
      }
      if (built.queue.length === 0) throw new MeetingError("本轮没有可发言的人", 3, 400);

      // 6. 在锁内取号 seq = max+1
      const [maxSeqRow] = await tx
        .select({ maxSeq: sql<number>`coalesce(max(${message.seq}), 0)::int` })
        .from(message)
        .where(eq(message.conversationId, meeting.id));
      const seq = (maxSeqRow?.maxSeq ?? 0) + 1;

      // round_no 取当前最大轮次号，没有轮次取 1
      const currentMaxRoundNo = existingRounds.reduce((max, r) => Math.max(max, r.roundNo), 0);
      const messageRoundNo = currentMaxRoundNo > 0 ? currentMaxRoundNo : 1;

      // 插入皇上发言
      const [playerMessage] = await tx
        .insert(message)
        .values({
          conversationId: meeting.id,
          userId: input.userId,
          saveId: meeting.saveId,
          role: "player",
          characterId: null,
          summonNo: 1,
          roundNo: messageRoundNo,
          seq,
          body: validatedText,
          status: "done",
          idempotencyKey: input.idempotencyKey,
          requestFingerprint: fingerprint,
        })
        .returning();
      if (!playerMessage) throw new MeetingError("发言保存失败，请重试");

      // 开回应轮
      const newRoundNo = currentMaxRoundNo + 1;
      const [round] = await tx
        .insert(meetingRound)
        .values({
          meetingId: meeting.id,
          userId: input.userId,
          saveId: meeting.saveId,
          roundNo: newRoundNo,
          status: "running",
          queue: built.queue,
          cursor: 0,
          maxCalls: built.queue.length,
        })
        .returning();
      if (!round) throw new MeetingError("轮次创建失败，请重试");

      await tx
        .update(conversation)
        .set({ version: sql`${conversation.version} + 1`, updatedAt: sql`now()` })
        .where(eq(conversation.id, meeting.id));

      return {
        meeting,
        playerMessage,
        replayed: false,
        startedRound: {
          roundNo: round.roundNo,
          maxCalls: round.maxCalls,
          queue: built.queue,
          status: round.status,
        },
      };
    } else {
      // 6. 在锁内取号 seq = max+1
      const [maxSeqRow] = await tx
        .select({ maxSeq: sql<number>`coalesce(max(${message.seq}), 0)::int` })
        .from(message)
        .where(eq(message.conversationId, meeting.id));
      const seq = (maxSeqRow?.maxSeq ?? 0) + 1;

      const currentMaxRoundNo = existingRounds.reduce((max, r) => Math.max(max, r.roundNo), 0);
      const messageRoundNo = currentMaxRoundNo > 0 ? currentMaxRoundNo : 1;

      // 插入皇上发言（不碰轮次）
      const [playerMessage] = await tx
        .insert(message)
        .values({
          conversationId: meeting.id,
          userId: input.userId,
          saveId: meeting.saveId,
          role: "player",
          characterId: null,
          summonNo: 1,
          roundNo: messageRoundNo,
          seq,
          body: validatedText,
          status: "done",
          idempotencyKey: input.idempotencyKey,
          requestFingerprint: fingerprint,
        })
        .returning();
      if (!playerMessage) throw new MeetingError("发言保存失败，请重试");

      await tx
        .update(conversation)
        .set({ version: sql`${conversation.version} + 1`, updatedAt: sql`now()` })
        .where(eq(conversation.id, meeting.id));

      return {
        meeting,
        playerMessage,
        replayed: false,
        startedRound: null,
      };
    }
  });

  const view = await loadMeetingView(input.meetingId, input.userId, input.saveId, deps);
  if (!view) throw new MeetingNotFoundError();

  return {
    ...view,
    message: {
      id: prepared.playerMessage.id,
      role: "player",
      characterId: null,
      characterName: "皇上",
      body: prepared.playerMessage.body,
      seq: prepared.playerMessage.seq,
      roundNo: prepared.playerMessage.roundNo,
      status: messageStatus(prepared.playerMessage.status),
      error: prepared.playerMessage.error,
      createdAt: prepared.playerMessage.createdAt.toISOString(),
    },
    ...(prepared.replayed ? { replayed: true } : {}),
    ...(prepared.startedRound ? { startedRound: prepared.startedRound } : {}),
  };
}

/** 生成轮次里的下一位发言。先推进游标并落 pending，再在锁外调模型。 */
export async function generateNextSpeech(
  input: { meetingId: string; userId: string; saveId: string; roundNo: number; speakerId?: unknown },
  deps: MeetingDeps = defaultMeetingDeps,
): Promise<MeetingSpeechResult> {
  await assertMeetingInSave(input.meetingId, input.userId, input.saveId);
  await recoverStaleMeetingGenerations(input.meetingId, input.userId, input.saveId);
  const db = getDb();
  const prepared = await db.transaction(async (tx) => {
    const [meeting] = await tx
      .select()
      .from(conversation)
      .where(
        and(
          eq(conversation.id, input.meetingId),
          eq(conversation.userId, input.userId),
          eq(conversation.saveId, input.saveId),
          eq(conversation.kind, "meeting"),
        ),
      )
      .for("update")
      .limit(1);
    if (!meeting) throw new MeetingNotFoundError();
    if (meeting.status !== "active") throw new MeetingConflictError("会议已暂停/结束，不能继续发言");

    const [round] = await tx
      .select()
      .from(meetingRound)
      .where(
        and(
          eq(meetingRound.meetingId, meeting.id),
          eq(meetingRound.userId, input.userId),
          eq(meetingRound.saveId, input.saveId),
          eq(meetingRound.roundNo, input.roundNo),
        ),
      )
      .for("update")
      .limit(1);
    if (!round) throw new MeetingNotFoundError("找不到这一轮");
    if (round.status === "generating") throw new MeetingBusyError();
    if (round.status !== "running") {
      throw new MeetingConflictError("这一轮不是可继续状态");
    }
    let queue = asArray<string>(round.queue);
    if (round.cursor >= queue.length) throw new MeetingConflictError("这一轮已经结束");

    const participants = await tx
      .select()
      .from(meetingParticipant)
      .where(and(
        eq(meetingParticipant.meetingId, meeting.id),
        eq(meetingParticipant.userId, input.userId),
        eq(meetingParticipant.saveId, input.saveId),
      ));

    let speakerId = queue[round.cursor]!;
    if (input.speakerId !== undefined) {
      if (typeof input.speakerId !== "string" || !input.speakerId.trim()) {
        throw new MeetingError("speakerId 必须是非空字符串", 2, 400);
      }
      const named = participants.find(
        (p) => p.characterId === input.speakerId || p.characterName === input.speakerId,
      );
      if (!named || named.status !== "joined") {
        throw new MeetingConflictError("点名的人不在会，请刷新名单");
      }
      const index = queue.indexOf(named.characterId);
      if (index < 0) {
        throw new MeetingConflictError("点名的人不在本轮队列；请先开一轮包含他");
      }
      if (index < round.cursor) {
        throw new MeetingConflictError("这位在本轮已经发过言；每人每轮至多一次");
      }
      if (index !== round.cursor) {
        // 把点名的人换到当前游标；队列长度不变，仍保证本轮每人一次。
        queue = [...queue];
        queue.splice(index, 1);
        queue.splice(round.cursor, 0, named.characterId);
      }
      speakerId = named.characterId;
    }

    const participant = participants.find(
      (p) => p.characterId === speakerId && p.status === "joined",
    );
    if (!participant) throw new MeetingConflictError("发言人已不在会，请刷新名单");

    const [maxRow] = await tx
      .select({ maxSeq: sql<number>`coalesce(max(${message.seq}), 0)::int` })
      .from(message)
      .where(and(
        eq(message.conversationId, meeting.id),
        eq(message.userId, input.userId),
        eq(message.saveId, input.saveId),
      ));
    const seq = Number(maxRow?.maxSeq ?? 0) + 1;
    const generationToken = randomUUID();
    const generationEpoch = round.generationEpoch + 1;
    const leaseUntil = meetingLeaseFromNow();
    const [speech] = await tx
      .insert(message)
      .values({
        conversationId: meeting.id,
        userId: input.userId,
        saveId: meeting.saveId,
        role: "character",
        characterId: participant.characterId,
        body: "",
        seq,
        summonNo: 1,
        roundNo: round.roundNo,
        idempotencyKey: `meeting:${round.id}:${round.cursor}:${participant.characterId}`,
        requestFingerprint: null,
        status: "pending",
        generationAttempt: generationEpoch,
        generationToken,
        leaseUntil,
      })
      .returning();
    if (!speech) throw new MeetingError("发言写入失败，请重试");
    const [nextRound] = await tx
      .update(meetingRound)
      .set({
        queue,
        cursor: round.cursor + 1,
        status: "generating",
        generationEpoch,
        generationToken,
        generationMessageId: speech.id,
        leaseUntil,
        updatedAt: sql`now()`,
      })
      .where(eq(meetingRound.id, round.id))
      .returning();
    if (!nextRound) throw new MeetingError("轮次状态写入失败，请重试");
    await tx
      .update(conversation)
      .set({ version: sql`${conversation.version} + 1`, updatedAt: sql`now()` })
      .where(eq(conversation.id, meeting.id));

    const history = await loadMeetingHistory(tx, meeting.id, input.userId, input.saveId, seq);
    return {
      meeting,
      round: nextRound,
      participant,
      participants,
      speech,
      history,
      generationToken,
      generationEpoch,
    };
  });

  const generated = await generateSpeechText(prepared, deps);
  const finalized = await finalizeSpeech({
    meetingId: input.meetingId,
    userId: input.userId,
    saveId: input.saveId,
    roundNo: input.roundNo,
    speechId: prepared.speech.id,
    generationToken: prepared.generationToken,
    generationEpoch: prepared.generationEpoch,
    generated,
  }, deps);
  return finalized;
}

/** 重试单条失败发言；不重跑同轮中已成功的其他人。 */
export async function retryMeetingSpeech(
  input: { meetingId: string; userId: string; saveId: string; messageId: string },
  deps: MeetingDeps = defaultMeetingDeps,
): Promise<MeetingSpeechResult> {
  await assertMeetingInSave(input.meetingId, input.userId, input.saveId);
  await recoverStaleMeetingGenerations(input.meetingId, input.userId, input.saveId);
  const db = getDb();
  const prepared = await db.transaction(async (tx) => {
    const [meeting] = await tx
      .select()
      .from(conversation)
      .where(
        and(
          eq(conversation.id, input.meetingId),
          eq(conversation.userId, input.userId),
          eq(conversation.saveId, input.saveId),
          eq(conversation.kind, "meeting"),
        ),
      )
      .for("update")
      .limit(1);
    if (!meeting) throw new MeetingNotFoundError();
    if (meeting.status !== "active") throw new MeetingConflictError("会议已暂停/结束，不能重试发言");

    const [speech] = await tx
      .select()
      .from(message)
      .where(
        and(
          eq(message.id, input.messageId),
          eq(message.conversationId, meeting.id),
          eq(message.userId, input.userId),
          eq(message.saveId, input.saveId),
        ),
      )
      .limit(1);
    if (!speech) throw new MeetingNotFoundError("找不到这条发言");
    if (speech.role === "player") {
      throw new MeetingConflictError("皇上发言无需重试");
    }
    if (speech.role !== "character") {
      throw new MeetingNotFoundError("找不到这条发言");
    }

    const [round] = await tx
      .select()
      .from(meetingRound)
      .where(
        and(
          eq(meetingRound.meetingId, meeting.id),
          eq(meetingRound.userId, input.userId),
          eq(meetingRound.saveId, input.saveId),
          eq(meetingRound.roundNo, speech.roundNo),
        ),
      )
      .for("update")
      .limit(1);
    if (!round) throw new MeetingNotFoundError("找不到这条发言所属轮次");
    if (round.status === "generating") throw new MeetingBusyError();
    if (speech.status === "pending") throw new MeetingBusyError();
    if (speech.status === "done") {
      const [participant] = await tx
        .select()
        .from(meetingParticipant)
        .where(
          and(
            eq(meetingParticipant.meetingId, meeting.id),
            eq(meetingParticipant.userId, input.userId),
            eq(meetingParticipant.characterId, speech.characterId ?? ""),
          ),
        )
        .limit(1);
      return { done: true as const, meeting, round, speech, participant: participant ?? null };
    }
    if (round.status === "paused" || round.status === "canceled") {
      throw new MeetingConflictError("会议已暂停/取消，不能重试这条发言");
    }

    const generationToken = randomUUID();
    const generationEpoch = round.generationEpoch + 1;
    const leaseUntil = meetingLeaseFromNow();
    const [claimed] = await tx
      .update(message)
      .set({
        status: "pending",
        error: null,
        generationAttempt: generationEpoch,
        generationToken,
        leaseUntil,
        updatedAt: sql`now()`,
      })
      .where(and(eq(message.id, speech.id), eq(message.status, "failed")))
      .returning();
    if (!claimed) throw new MeetingBusyError();
    const [claimedRound] = await tx
      .update(meetingRound)
      .set({
        status: "generating",
        generationEpoch,
        generationToken,
        generationMessageId: claimed.id,
        leaseUntil,
        updatedAt: sql`now()`,
      })
      .where(eq(meetingRound.id, round.id))
      .returning();
    if (!claimedRound) throw new MeetingBusyError();

    const participants = await tx
      .select()
      .from(meetingParticipant)
      .where(and(
        eq(meetingParticipant.meetingId, meeting.id),
        eq(meetingParticipant.userId, input.userId),
        eq(meetingParticipant.saveId, input.saveId),
      ));
    const participant = participants.find((p) => p.characterId === claimed.characterId);
    if (!participant) throw new MeetingConflictError("发言人已不在会，请刷新名单");
    const history = await loadMeetingHistory(tx, meeting.id, input.userId, input.saveId, claimed.seq);
    return {
      done: false as const,
      meeting,
      round: claimedRound,
      speech: claimed,
      participant,
      participants,
      history,
      generationToken,
      generationEpoch,
    };
  });

  if (prepared.done) {
    const view = await loadMeetingView(input.meetingId, input.userId, input.saveId, deps);
    if (!view) throw new MeetingNotFoundError();
    return {
      ...view,
      speech: {
        messageId: prepared.speech.id,
        characterId: prepared.speech.characterId ?? "",
        characterName: prepared.participant?.characterName ?? "",
        roundNo: prepared.speech.roundNo,
        seq: prepared.speech.seq,
        status: "done",
        body: prepared.speech.body,
        error: null,
        notice: "这条发言已经成功，无需重试",
        discarded: false,
        settingsPath: MEETING_SETTINGS_PATH,
      },
    };
  }

  const generated = await generateSpeechText(prepared, deps);
  return finalizeSpeech({
    meetingId: input.meetingId,
    userId: input.userId,
    saveId: input.saveId,
    roundNo: prepared.round.roundNo,
    speechId: prepared.speech.id,
    generationToken: prepared.generationToken,
    generationEpoch: prepared.generationEpoch,
    generated,
  }, deps);
}

type PreparedSpeech = {
  meeting: typeof conversation.$inferSelect;
  round: typeof meetingRound.$inferSelect;
  participant: typeof meetingParticipant.$inferSelect;
  participants: (typeof meetingParticipant.$inferSelect)[];
  speech: typeof message.$inferSelect;
  history: (typeof message.$inferSelect)[];
  participantName?: string;
  generationToken: string;
  generationEpoch: number;
};

type Generated = {
  ok: boolean;
  text: string;
  modelConfigured: boolean;
  error: string | null;
  notice: string | null;
  discarded: boolean;
};

/** 调模型，不持有任何数据库锁。 */
async function generateSpeechText(
  prepared: PreparedSpeech,
  deps: MeetingDeps,
): Promise<Generated> {
  const configured = await deps.hasRoute("npc_chat");
  if (!configured) {
    return {
      ok: false,
      text: "",
      modelConfigured: false,
      error: "未配置「角色对话」模型",
      notice: `未配置「角色对话」模型：发言已保留为失败态。请到 ${MEETING_SETTINGS_PATH} 配置 npc_chat。`,
      discarded: false,
    };
  }

  try {
    const profile = await loadChatCharacter(
      prepared.meeting.saveId,
      prepared.meeting.userId,
      prepared.participant.characterId.startsWith("legacy:")
        ? prepared.participant.characterName
        : prepared.participant.characterId,
    );
    const current: ChatCharacterProfile = profile ?? {
      saveId: prepared.meeting.saveId,
      userId: prepared.meeting.userId,
      key: prepared.participant.characterId,
      stableCharacterId: prepared.participant.characterId.startsWith("legacy:")
        ? null
        : prepared.participant.characterId,
      name: prepared.participant.characterName,
      turn: 0,
      date: "",
      posts: asArray<MeetingPost>(prepared.participant.posts),
      powers: [],
      unconfigured: ["人物已不在当前组织数据中，只能按入会快照发言"],
      conflicts: [],
    };
    const participants = prepared.participants.map((p) => ({
      name: p.characterName,
      post: asArray<MeetingPost>(p.posts)[0]?.post ?? null,
    }));
    // 心声是私密的：别人发言里的〔〕去掉，只留台词与动作；自己的发言原样保留（SPEC §4.9 会议款）。
    const history: MeetingVisibleSpeech[] = historyForSpeaker(
      prepared.history.map((row) => ({
        messageId: row.id,
        roundNo: row.roundNo,
        speaker:
          row.role === "player"
            ? "皇上"
            : (prepared.participants.find((p) => p.characterId === row.characterId)?.characterName
               ?? row.characterId
               ?? "未知"),
        characterId: row.characterId,
        body: row.body,
      })),
      prepared.participant.characterId,
    );
    const settings = await loadChatSettings(getDb(), prepared.meeting.userId);
    let world: Record<string, any> | null = null;
    if (current.posts.some((p) => p.org === "总会")) {
      try {
        const files = await loadFiles(getDb(), prepared.meeting.saveId, ["world.json"]);
        if (files["world.json"]) {
          world = JSON.parse(files["world.json"].toString("utf8"));
        }
      } catch {
        world = null;
      }
    }
    const prompt = buildMeetingSpeechPrompt({
      persona: await loadNpcPersona(getDb(), prepared.meeting.saveId, current.name),
      posts: current.posts,
      powers: current.powers,
      unconfigured: current.unconfigured,
      conflicts: current.conflicts,
      topic: prepared.meeting.title ?? "",
      agenda: prepared.meeting.agenda,
      participants,
      history,
      roundNo: prepared.round.roundNo,
      date: current.date,
      turn: current.turn,
      length: settings.length,
      world,
    });
    const out = await deps.runTask({
      taskKey: "npc_chat",
      system: prompt.system,
      user: prompt.user,
      // 会议发言同样用账号设置的用词温度；会议纪要/其它任务不动。
      temperature: TONE_TEMPERATURE[settings.tone],
      saveId: prepared.meeting.saveId,
      userId: prepared.meeting.userId,
    });
    const text = out.text.trim().slice(0, 4000);
    if (!text) throw new Error("模型返回了空发言");
    return { ok: true, text, modelConfigured: true, error: null, notice: null, discarded: false };
  } catch (error) {
    return {
      ok: false,
      text: "",
      modelConfigured: true,
      error: error instanceof Error ? error.message : String(error),
      notice: `发言生成失败：这条发言已保留。请检查 ${MEETING_SETTINGS_PATH} 后重试该条。`,
      discarded: false,
    };
  }

}

/** 把生成结果落库。先校验会议/轮次仍在生成，否则丢弃晚到正文。 */
async function finalizeSpeech(input: {
  meetingId: string;
  userId: string;
  saveId: string;
  roundNo: number;
  speechId: string;
  generationToken: string;
  generationEpoch: number;
  generated: Generated;
}, deps: MeetingDeps): Promise<MeetingSpeechResult> {
  const db = getDb();
  const result = await db.transaction(async (tx) => {
    const [meeting] = await tx
      .select()
      .from(conversation)
      .where(and(
        eq(conversation.id, input.meetingId),
        eq(conversation.userId, input.userId),
        eq(conversation.saveId, input.saveId),
      ))
      .for("update")
      .limit(1);
    if (!meeting) throw new MeetingNotFoundError();
    const [round] = await tx
      .select()
      .from(meetingRound)
      .where(
        and(
          eq(meetingRound.meetingId, input.meetingId),
          eq(meetingRound.userId, input.userId),
          eq(meetingRound.saveId, input.saveId),
          eq(meetingRound.roundNo, input.roundNo),
        ),
      )
      .for("update")
      .limit(1);
    if (!round) throw new MeetingNotFoundError("找不到这一轮");

    // 只有当轮次仍由**本次生成**持有（token + epoch + messageId 全匹配）才可收尾。
    // 暂停/结束会清空 token；新一轮 B 会写入自己的 messageId；旧 A 晚到一律丢弃。
    const holdsCurrent =
      meeting.status === "active"
      && round.status === "generating"
      && round.generationToken === input.generationToken
      && round.generationEpoch === input.generationEpoch
      && round.generationMessageId === input.speechId;
    const discarded = !holdsCurrent;
    // 同一发言已被新 attempt 接管：旧 attempt 连这条消息都不能改。
    const newerAttemptOnSameSpeech =
      round.generationMessageId === input.speechId
      && round.generationToken !== input.generationToken;

    let status: "done" | "failed";
    let error: string | null;
    let body: string;
    if (holdsCurrent) {
      status = input.generated.ok ? "done" : "failed";
      error = input.generated.ok ? null : (input.generated.error ?? "生成失败");
      body = input.generated.ok ? input.generated.text : "";
      const [saved] = await tx
        .update(message)
        .set({ body, status, error, updatedAt: sql`now()` })
        .where(and(
          eq(message.id, input.speechId),
          eq(message.userId, input.userId),
          eq(message.saveId, input.saveId),
          eq(message.status, "pending"),
          eq(message.generationToken, input.generationToken),
          eq(message.generationAttempt, input.generationEpoch),
        ))
        .returning();
      if (!saved) {
        // 消息已被别的 attempt 接管；轮次也不能由本次改。
        return { discarded: true, status: "failed" as const, body: "", error: MEETING_STALE_GENERATION_ERROR };
      }

      const failedRows = await tx
        .select({ count: sql<number>`count(*)::int` })
        .from(message)
        .where(
          and(
            eq(message.conversationId, meeting.id),
            eq(message.userId, input.userId),
            eq(message.saveId, input.saveId),
            eq(message.roundNo, input.roundNo),
            eq(message.role, "character"),
            eq(message.status, "failed"),
          ),
        );
      const queue = asArray<string>(round.queue);
      const nextStatus = roundStatusAfterGeneration({
        cursor: round.cursor,
        queueLength: queue.length,
        anyFailed: Number(failedRows[0]?.count ?? 0) > 0,
      });
      await tx
        .update(meetingRound)
        .set({
          status: nextStatus,
          generationToken: null,
          generationMessageId: null,
          leaseUntil: null,
          updatedAt: sql`now()`,
        })
        .where(and(
          eq(meetingRound.id, round.id),
          eq(meetingRound.generationToken, input.generationToken),
          eq(meetingRound.generationEpoch, input.generationEpoch),
        ));
    } else {
      status = "failed";
      body = "";
      error = "会议已暂停/结束/新一轮已开始，晚到回复已丢弃";
      if (!newerAttemptOnSameSpeech) {
        await tx
          .update(message)
          .set({ body: "", status: "failed", error, updatedAt: sql`now()` })
          .where(and(
            eq(message.id, input.speechId),
            eq(message.userId, input.userId),
            eq(message.saveId, input.saveId),
            eq(message.status, "pending"),
          ));
      }
    }

    return { discarded, status, body, error };
  });

  const view = await loadMeetingView(input.meetingId, input.userId, input.saveId, deps);
  if (!view) throw new MeetingNotFoundError();
  const speech = view.messages.find((m) => m.id === input.speechId) ?? null;
  return {
    ...view,
    speech: speech
      ? {
          messageId: speech.id,
          characterId: speech.characterId ?? "",
          characterName: speech.characterName ?? "",
          roundNo: speech.roundNo,
          seq: speech.seq,
          status: speech.status === "done" ? "done" : "failed",
          body: speech.body,
          error: speech.error,
          notice: result.discarded
            ? "会议已暂停/结束，晚到的回复已丢弃"
            : input.generated.ok
              ? null
              : input.generated.notice,
          discarded: result.discarded,
          settingsPath: MEETING_SETTINGS_PATH,
        }
      : null,
  };
}

/** 暂停 / 恢复 / 结束 / 取消。终态后晚到回复由 finalizeSpeech 丢弃。 */
export async function updateMeetingStatus(
  input: {
    meetingId: string;
    userId: string;
    saveId: string;
    status: unknown;
    expectedVersion?: unknown;
  },
  deps: MeetingDeps = defaultMeetingDeps,
): Promise<MeetingView> {
  await assertMeetingInSave(input.meetingId, input.userId, input.saveId);
  const target = input.status;
  if (target !== "active" && target !== "paused" && target !== "ended" && target !== "canceled") {
    throw new MeetingError("status 只能是 active/paused/ended/canceled", 2, 400);
  }
  const db = getDb();
  await db.transaction(async (tx) => {
    const [meeting] = await tx
      .select()
      .from(conversation)
      .where(
        and(
          eq(conversation.id, input.meetingId),
          eq(conversation.userId, input.userId),
          eq(conversation.saveId, input.saveId),
          eq(conversation.kind, "meeting"),
        ),
      )
      .for("update")
      .limit(1);
    if (!meeting) throw new MeetingNotFoundError();
    if (isMeetingTerminal(meeting.status) && target !== meeting.status) {
      throw new MeetingConflictError("会议已结束/取消，不能改状态");
    }
    if (
      input.expectedVersion !== undefined
      && meeting.version !== input.expectedVersion
    ) {
      throw new MeetingConflictError(
        `会议版本已变（当前 ${meeting.version}），请刷新`,
      );
    }
    const rounds = await tx
      .select()
      .from(meetingRound)
      .where(and(
        eq(meetingRound.meetingId, meeting.id),
        eq(meetingRound.userId, input.userId),
        eq(meetingRound.saveId, input.saveId),
      ));
    if (target === "active") {
      if (meeting.status === "ended" || meeting.status === "canceled") {
        throw new MeetingConflictError("会议已结束/取消，不能恢复");
      }
      for (const round of rounds) {
        if (round.status === "paused") {
          const queue = asArray<string>(round.queue);
          await tx
            .update(meetingRound)
            .set({
              status: round.cursor >= queue.length ? "done" : "running",
              generationEpoch: sql`${meetingRound.generationEpoch} + 1`,
              generationToken: null,
              generationMessageId: null,
              leaseUntil: null,
              updatedAt: sql`now()`,
            })
            .where(eq(meetingRound.id, round.id));
        }
      }
    } else if (target === "paused") {
      for (const round of rounds) {
        if (round.status === "running" || round.status === "generating") {
          await tx
            .update(meetingRound)
            .set({
              status: "paused",
              generationEpoch: sql`${meetingRound.generationEpoch} + 1`,
              generationToken: null,
              generationMessageId: null,
              leaseUntil: null,
              updatedAt: sql`now()`,
            })
            .where(eq(meetingRound.id, round.id));
        }
      }
    } else {
      for (const round of rounds) {
        if (["running", "generating", "paused"].includes(round.status)) {
          await tx
            .update(meetingRound)
            .set({
              status: "canceled",
              generationEpoch: sql`${meetingRound.generationEpoch} + 1`,
              generationToken: null,
              generationMessageId: null,
              leaseUntil: null,
              updatedAt: sql`now()`,
            })
            .where(eq(meetingRound.id, round.id));
        }
      }
      await tx
        .update(meetingParticipant)
        .set({ status: "left", leftAt: sql`now()` })
        .where(and(
        eq(meetingParticipant.meetingId, meeting.id),
        eq(meetingParticipant.userId, input.userId),
        eq(meetingParticipant.saveId, input.saveId),
      ));
    }
    // 暂停/结束/取消后，本轮未完成的发言立即标失败：即使进程同时中断，
    // 也不会留下永久 pending。晚到的旧回复随后只会命中「非 pending」条件。
    if (target !== "active") {
      await tx
        .update(message)
        .set({
          status: "failed",
          body: "",
          error: "会议已暂停/结束，晚到回复已丢弃",
          updatedAt: sql`now()`,
        })
        .where(and(
          eq(message.conversationId, meeting.id),
          eq(message.userId, input.userId),
          eq(message.saveId, input.saveId),
          eq(message.role, "character"),
          eq(message.status, "pending"),
        ));
    }
    await tx
      .update(conversation)
      .set({ status: target, version: sql`${conversation.version} + 1`, updatedAt: sql`now()` })
      .where(eq(conversation.id, meeting.id));
    // 结束与取消都落到同一个终态规则；保留不同状态供界面区分。
    if (target === "ended" || target === "canceled") {
      await tx
        .update(meetingRound)
        .set({
          status: "canceled",
          generationEpoch: sql`${meetingRound.generationEpoch} + 1`,
          generationToken: null,
          generationMessageId: null,
          leaseUntil: null,
          updatedAt: sql`now()`,
        })
        .where(
          and(
            eq(meetingRound.meetingId, meeting.id),
            eq(meetingRound.userId, input.userId),
            eq(meetingRound.saveId, input.saveId),
            sql`${meetingRound.status} in ('running','generating','paused')`,
          ),
        );
    }
  });

  const view = await loadMeetingView(input.meetingId, input.userId, input.saveId, deps);
  if (!view) throw new MeetingNotFoundError();
  return view;
}

/** 生成纪要：只在短事务外调模型；纪要来源固定为生成时的已完成发言。 */
export async function generateMeetingSummary(
  input: { meetingId: string; userId: string; saveId: string },
  deps: MeetingDeps = defaultMeetingDeps,
): Promise<MeetingSummaryResult> {
  await assertMeetingInSave(input.meetingId, input.userId, input.saveId);
  const db = getDb();
  const [meeting] = await db
    .select()
    .from(conversation)
    .where(
      and(
        eq(conversation.id, input.meetingId),
        eq(conversation.userId, input.userId),
        eq(conversation.kind, "meeting"),
      ),
    )
    .limit(1);
  if (!meeting) throw new MeetingNotFoundError();
  const existingView = await loadMeetingView(input.meetingId, input.userId, input.saveId, deps);
  if (!existingView) throw new MeetingNotFoundError();
  if (existingView.summary) {
    return {
      ...existingView,
      summaryRequest: {
        status: "replayed",
        modelConfigured: existingView.model.meetingSummary,
        error: null,
        notice: "已有纪要；本期不自动覆盖",
        settingsPath: MEETING_SETTINGS_PATH,
      },
    };
  }

  const speeches = await db
    .select()
    .from(message)
    .where(
      and(
        eq(message.conversationId, meeting.id),
        eq(message.userId, input.userId),
        inArray(message.role, ["character", "player"]),
        eq(message.status, "done"),
      ),
    )
    .orderBy(asc(message.seq));
  if (speeches.length === 0) {
    throw new MeetingError("还没有已完成的发言，无法生成纪要", 3, 400);
  }
  const sourceMessageIds = speeches.map((speech) => speech.id);
  const sourceSeq = speeches[speeches.length - 1]!.seq;
  const participants = await db
    .select()
    .from(meetingParticipant)
    .where(and(
        eq(meetingParticipant.meetingId, meeting.id),
        eq(meetingParticipant.userId, input.userId),
        eq(meetingParticipant.saveId, input.saveId),
      ));
  const nameById = new Map(participants.map((p) => [p.characterId, p.characterName]));
  const context = {
    topic: meeting.title ?? "",
    agenda: meeting.agenda,
    participants: participants.map((p) => ({
      name: p.characterName,
      post: asArray<MeetingPost>(p.posts)[0]?.post ?? null,
    })),
    // 纪要与决议只看台词：动作与心理活动都不进书记官的输入（SPEC §4.9 会议款）。
    speeches: summarySpeeches(
      speeches.map((speech) => ({
        messageId: speech.id,
        roundNo: speech.roundNo,
        speaker:
          speech.role === "player"
            ? "皇上"
            : ((speech.characterId ? nameById.get(speech.characterId) : undefined) ?? "未知"),
        characterId: speech.characterId,
        body: speech.body,
      })),
    ),
  };

  const configured = await deps.hasRoute("meeting_summary");
  if (!configured) {
    return {
      ...existingView,
      summaryRequest: {
        status: "unavailable",
        modelConfigured: false,
        error: "未配置「会议纪要」模型",
        notice: `未配置「会议纪要」模型。请到 ${MEETING_SETTINGS_PATH} 为 meeting_summary 选择主模型或备用模型。`,
        settingsPath: MEETING_SETTINGS_PATH,
      },
    };
  }

  const prompt = buildMeetingSummaryPrompt(context);
  let out;
  try {
    out = await deps.runTask({
      taskKey: "meeting_summary",
      system: prompt.system,
      user: prompt.user,
      json: true,
      saveId: meeting.saveId,
      userId: input.userId,
    });
  } catch (error) {
    return {
      ...existingView,
      summaryRequest: {
        status: "failed",
        modelConfigured: true,
        error: error instanceof Error ? error.message : String(error),
        notice: `纪要生成失败。请检查 ${MEETING_SETTINGS_PATH} 后重试。`,
        settingsPath: MEETING_SETTINGS_PATH,
      },
    };
  }

  let parsed: MeetingSummaryOutput;
  try {
    parsed = parseMeetingSummary(out.text, sourceMessageIds);
  } catch (firstError) {
    // 结构不合格：按 SPEC §5.7 重试一次，把上一稿不合格原因带回去。
    try {
      const retry = await deps.runTask({
        taskKey: "meeting_summary",
        system: prompt.system,
        user: `${prompt.user}\n\n上一稿不合格：${
          firstError instanceof Error ? firstError.message : String(firstError)
        }\n请只输出符合格式的 JSON。`,
        json: true,
        saveId: meeting.saveId,
        userId: input.userId,
      });
      parsed = parseMeetingSummary(retry.text, sourceMessageIds);
      out = retry;
    } catch (error) {
      return {
        ...existingView,
        summaryRequest: {
          status: "invalid",
          modelConfigured: true,
          error: error instanceof Error ? error.message : String(error),
          notice: "纪要结构与来源校验未通过，未写入；可重试生成。",
          settingsPath: MEETING_SETTINGS_PATH,
        },
      };
    }
  }

  const [summary] = await db
    .insert(meetingSummary)
    .values({
      meetingId: meeting.id,
      userId: input.userId,
      saveId: meeting.saveId,
      sourceMessageIds,
      sourceSeq,
      opinions: parsed.opinions,
      disagreements: parsed.disagreements,
      todos: parsed.todos,
      candidates: parsed.candidates,
      model: out.model,
    })
    .onConflictDoNothing()
    .returning();
  if (!summary) {
    const view = await loadMeetingView(input.meetingId, input.userId, input.saveId, deps);
    if (!view) throw new MeetingNotFoundError();
    return {
      ...view,
      summaryRequest: {
        status: "replayed",
        modelConfigured: true,
        error: null,
        notice: "已有纪要；本期不自动覆盖",
        settingsPath: MEETING_SETTINGS_PATH,
      },
    };
  }
  const view = await loadMeetingView(input.meetingId, input.userId, input.saveId, deps);
  if (!view) throw new MeetingNotFoundError();
  return {
    ...view,
    summaryRequest: {
      status: "done",
      modelConfigured: true,
      error: null,
      notice: null,
      settingsPath: MEETING_SETTINGS_PATH,
    },
  };
}

/** 把候选确认为决议草稿（待办理）；不执行、不掷骰、不调引擎。 */
export async function createResolutionDraft(
  input: {
    meetingId: string;
    userId: string;
    saveId: string;
    candidateId: unknown;
    body?: unknown;
  },
  deps: MeetingDeps = defaultMeetingDeps,
): Promise<MeetingResolutionResult> {
  await assertMeetingInSave(input.meetingId, input.userId, input.saveId);
  const candidateId = normalizeText(input.candidateId, "candidateId", 100);
  const db = getDb();
  const [meeting] = await db
    .select()
    .from(conversation)
    .where(
      and(
        eq(conversation.id, input.meetingId),
        eq(conversation.userId, input.userId),
        eq(conversation.kind, "meeting"),
      ),
    )
    .limit(1);
  if (!meeting) throw new MeetingNotFoundError();
  const [summary] = await db
    .select()
    .from(meetingSummary)
    .where(and(
      eq(meetingSummary.meetingId, meeting.id),
      eq(meetingSummary.userId, input.userId),
      eq(meetingSummary.saveId, input.saveId),
    ))
    .limit(1);
  if (!summary) throw new MeetingError("还没有纪要，不能确认决议候选", 3, 400);
  const candidates = asArray<MeetingSummaryCandidate>(summary.candidates);
  const candidate = findCandidate({ candidates }, candidateId);
  if (!candidate) throw new MeetingError("纪要里没有这个候选", 3, 404);

  const [existing] = await db
    .select()
    .from(resolutionDraft)
    .where(
      and(
        eq(resolutionDraft.meetingId, meeting.id),
        eq(resolutionDraft.userId, input.userId),
        eq(resolutionDraft.saveId, input.saveId),
        eq(resolutionDraft.candidateId, candidate.id),
      ),
    )
    .limit(1);
  if (existing) {
    const view = await loadMeetingView(input.meetingId, input.userId, input.saveId, deps);
    if (!view) throw new MeetingNotFoundError();
    return {
      ...view,
      resolution: toResolutionView(existing),
      replayed: true,
    };
  }

  const allowed = new Set(asArray<string>(summary.sourceMessageIds));
  if (candidate.sourceMessageIds.some((id) => !allowed.has(id))) {
    throw new MeetingError("候选引用的发言不属于本次纪要，拒绝创建草稿", 3, 400);
  }
  const body = optionalText(input.body, "决议正文", 4000) ?? candidate.body;
  if (!body.trim()) throw new MeetingError("决议正文不能为空", 3, 400);

  const created = await db.transaction(async (tx) => {
    const [locked] = await tx
      .select()
      .from(conversation)
      .where(and(
        eq(conversation.id, meeting.id),
        eq(conversation.userId, input.userId),
        eq(conversation.saveId, input.saveId),
      ))
      .for("update")
      .limit(1);
    if (!locked) throw new MeetingNotFoundError();
    const [again] = await tx
      .select()
      .from(resolutionDraft)
      .where(
        and(
          eq(resolutionDraft.meetingId, meeting.id),
          eq(resolutionDraft.userId, input.userId),
          eq(resolutionDraft.saveId, input.saveId),
          eq(resolutionDraft.candidateId, candidate.id),
        ),
      )
      .limit(1);
    if (again) return { row: again, replayed: true };
    const version = locked.version + 1;
    await tx
      .update(conversation)
      .set({ version, updatedAt: sql`now()` })
      .where(eq(conversation.id, locked.id));
    const [row] = await tx
      .insert(resolutionDraft)
      .values({
        meetingId: meeting.id,
        summaryId: summary.id,
        userId: input.userId,
        saveId: meeting.saveId,
        candidateId: candidate.id,
        title: candidate.title,
        body,
        sourceMessageIds: candidate.sourceMessageIds,
        version,
        status: "pending",
      })
      .returning();
    if (!row) throw new MeetingError("决议草稿创建失败，请重试");
    return { row, replayed: false };
  });

  const view = await loadMeetingView(input.meetingId, input.userId, input.saveId, deps);
  if (!view) throw new MeetingNotFoundError();
  return {
    ...view,
    resolution: toResolutionView(created.row),
    replayed: created.replayed,
  };
}

function toResolutionView(row: typeof resolutionDraft.$inferSelect): ResolutionDraftView {
  return {
    id: row.id,
    meetingId: row.meetingId,
    summaryId: row.summaryId,
    candidateId: row.candidateId,
    title: row.title,
    body: row.body,
    sourceMessageIds: asArray<string>(row.sourceMessageIds),
    version: row.version,
    status: "pending",
    createdAt: row.createdAt.toISOString(),
    notice: "待办理，尚未执行",
  };
}

/** 会议历史只取本会已完成的角色发言与皇上发言；私聊消息不在这里。 */
async function loadMeetingHistory(
  tx: Parameters<Parameters<ReturnType<typeof getDb>["transaction"]>[0]>[0],
  meetingId: string,
  userId: string,
  saveId: string,
  beforeSeq: number,
): Promise<(typeof message.$inferSelect)[]> {
  const rows = await tx
    .select()
    .from(message)
    .where(
      and(
        eq(message.conversationId, meetingId),
        eq(message.userId, userId),
        eq(message.saveId, saveId),
        inArray(message.role, ["character", "player"]),
        eq(message.status, "done"),
        sql`${message.seq} < ${beforeSeq}`,
      ),
    )
    .orderBy(asc(message.seq));
  return rows.slice(-MEETING_HISTORY_LIMIT);
}
