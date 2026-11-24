import { z } from "zod";

import { validateMeetingSummaryOutput } from "@/prompts/meeting";

/**
 * 会议纯逻辑（P2-2）。
 *
 * 这里不查库、不调模型，只放能在单测里直接验证的规则：
 * - 参会人稳定键去重（同一人兼多职只入会一次）；
 * - 一轮的发言人队列与游标推进；
 * - 轮次结束状态；
 * - 纪要 JSON 的解析与来源发言校验。
 *
 * **不包含任何掷骰、成功率、主办/协办/督办权重**：这些属于 W5c/P3，
 * 本期只到「决议草稿：待办理」。
 */

export const MEETING_STATUSES = ["active", "paused", "ended", "canceled", "closed"] as const;
export type MeetingStatus = (typeof MEETING_STATUSES)[number];

export const ROUND_STATUSES = [
  "running",
  "generating",
  "paused",
  "done",
  "failed",
  "canceled",
] as const;
export type RoundStatus = (typeof ROUND_STATUSES)[number];

export interface MeetingPost {
  positionId?: string | null;
  appointmentId?: string | null;
  unitId?: string | null;
  post: string;
  org: string;
  fen?: string | null;
  duty?: string | null;
}

export interface ParticipantCandidate {
  characterId: string;
  status?: string;
}

/** 会议状态是否已经不能继续生成发言。 */
export function isMeetingTerminal(status: string): boolean {
  return status === "ended" || status === "canceled" || status === "closed";
}

/** 去重但保留首次出现顺序；跨部门名单靠它做到同人只一次。 */
export function dedupeKeys(ids: string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of ids) {
    const key = raw.trim();
    if (!key || seen.has(key)) continue;
    seen.add(key);
    out.push(key);
  }
  return out;
}

/**
 * 生成本轮队列。
 *
 * - 不传 `requested`：按参会关系顺序取所有仍 `joined` 的人（一轮依次发言）。
 * - 传 `requested`：按玩家点名的顺序，但只允许仍 `joined` 的人；重复点名只算一次。
 */
export function buildRoundQueue(
  participants: ParticipantCandidate[],
  requested?: string[],
): { queue: string[]; unknown: string[]; notJoined: string[] } {
  const joined = participants.filter((p) => (p.status ?? "joined") === "joined").map((p) => p.characterId);
  const joinedSet = new Set(joined);
  const allSet = new Set(participants.map((p) => p.characterId));
  const wanted = requested && requested.length > 0 ? dedupeKeys(requested) : joined;
  const queue = dedupeKeys(wanted).filter((id) => joinedSet.has(id));
  return {
    queue,
    unknown: wanted.filter((id) => !allSet.has(id)),
    notJoined: wanted.filter((id) => allSet.has(id) && !joinedSet.has(id)),
  };
}

/** 一次生成结束后，轮次应该落成什么状态。 */
export function roundStatusAfterGeneration(input: {
  cursor: number;
  queueLength: number;
  anyFailed: boolean;
}): RoundStatus {
  if (input.anyFailed) return "failed";
  if (input.cursor >= input.queueLength) return "done";
  return "running";
}

export interface MeetingSummaryItem {
  text: string;
  sourceMessageIds: string[];
  speaker?: string;
  topic?: string;
  owner?: string;
}

export interface MeetingSummaryCandidate {
  id: string;
  title: string;
  body: string;
  sourceMessageIds: string[];
}

export interface MeetingSummaryOutput {
  opinions: MeetingSummaryItem[];
  disagreements: MeetingSummaryItem[];
  todos: MeetingSummaryItem[];
  candidates: MeetingSummaryCandidate[];
}

export class MeetingSummaryFormatError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "MeetingSummaryFormatError";
  }
}

const sourceIds = z.array(z.string().min(1)).max(200);
const itemSchema = z
  .object({
    text: z.string().min(1),
    sourceMessageIds: sourceIds.default([]),
    speaker: z.string().optional(),
    topic: z.string().optional(),
    owner: z.string().optional(),
  })
  .strict();
const candidateSchema = z
  .object({
    id: z.string().optional(),
    title: z.string().min(1),
    body: z.string().min(1),
    sourceMessageIds: sourceIds.default([]),
  })
  .strict();
const summarySchema = z
  .object({
    opinions: z.array(itemSchema).default([]),
    disagreements: z.array(itemSchema).default([]),
    todos: z.array(itemSchema).default([]),
    candidates: z.array(candidateSchema).default([]),
  })
  .strict();

/** 取模型输出里的第一个 JSON 对象；解析不了就明确报格式错误。 */
export function extractFirstJsonObject(raw: string): unknown {
  const start = raw.indexOf("{");
  const end = raw.lastIndexOf("}");
  if (start < 0 || end <= start) throw new MeetingSummaryFormatError("纪要输出里没有 JSON 对象");
  try {
    return JSON.parse(raw.slice(start, end + 1)) as unknown;
  } catch {
    throw new MeetingSummaryFormatError("纪要输出不是合法 JSON");
  }
}

/**
 * 解析并校验纪要。
 *
 * 每条候选必须引用**本轮纪要允许的来源发言 ID**；缺失来源时用全部来源补齐，
 * 保证决议草稿总能绑定到具体发言，而不是凭空生成一份无出处正文。
 */
export function parseMeetingSummary(raw: string, allowedSourceIds: string[]): MeetingSummaryOutput {
  const allowed = new Set(allowedSourceIds);
  const parsed = summarySchema.safeParse(extractFirstJsonObject(raw));
  if (!parsed.success) {
    const reason = parsed.error.issues.map((i) => i.message).slice(0, 3).join("；");
    throw new MeetingSummaryFormatError(`纪要结构不合格：${reason}`);
  }

  const clean = (items: z.infer<typeof itemSchema>[]): MeetingSummaryItem[] =>
    items.map((item) => ({
      ...item,
      sourceMessageIds: dedupeKeys(item.sourceMessageIds).filter((id) => allowed.has(id)),
    }));

  const seen = new Set<string>();
  const candidates = parsed.data.candidates.map((candidate, index) => {
    let id = candidate.id?.trim() || `cand_${index + 1}`;
    while (seen.has(id)) id = `${id}_${index + 1}`;
    seen.add(id);
    const sources = dedupeKeys(candidate.sourceMessageIds).filter((source) => allowed.has(source));
    if (sources.length === 0) {
      throw new MeetingSummaryFormatError(`候选「${candidate.title}」没有可追溯的来源发言`);
    }
    return {
      id,
      title: candidate.title.trim(),
      body: candidate.body.trim(),
      sourceMessageIds: sources,
    };
  });

  const result: MeetingSummaryOutput = {
    opinions: clean(parsed.data.opinions),
    disagreements: clean(parsed.data.disagreements),
    todos: clean(parsed.data.todos),
    candidates,
  };

  // 接入授权与未执行表述护栏（SPEC §4.13 / §5.7）：禁止把皇上发言写成“已批准/已决定/已下旨”或把候选写成已执行命令。
  const guard = validateMeetingSummaryOutput(result);
  if (!guard.valid) {
    throw new MeetingSummaryFormatError(guard.errors.slice(0, 3).join("；"));
  }

  return result;
}

/** 从纪要里找候选；找不到返回 null，不猜。 */
export function findCandidate(
  summary: MeetingSummaryOutput | { candidates: MeetingSummaryCandidate[] },
  candidateId: string,
): MeetingSummaryCandidate | null {
  return summary.candidates.find((candidate) => candidate.id === candidateId) ?? null;
}
