/**
 * T07-P2 会议 → 拟旨 workflow 客户端接缝（B 线）。
 *
 * **A 的 workflow API 未合并前**：本模块只做 DTO 解析/映射与可注入写传输层；
 * 不得把 `MEETING_WORKFLOW_API_AVAILABLE` 当作已接通，也不在此注册或调用未交付的路由。
 *
 * ## 幂等与安全刷新（R3 + 网络不确定边界，与 `meeting-workflow-link` 对齐）
 *
 * - **原请求身份**（`buildMeetingWorkflowWriteIdentity`）：同一完整规范化 payload + 来源版本
 *   （scope、resolution、kind、expectedRevision、sourceResolutionVersion、前驱、修订 note）绑定
 *   一个缓存 Idempotency-Key；仅网络/5xx 等**结果未知**时复用同键重试，不得换键冒充新操作。
 * - 结果未知时保留 `pendingWrite`：玩家改 note/前驱/版本须先刷新对账或显式放弃原请求，禁止
 *   不同正文复用原键；409/修订冲突/幂等冲突则轮换键。
 * - 服务端 CAS 以 `expectedRevision` + 来源版本为准；迟到成功回包不得覆盖新 scope——UI 层用
 *   scope 代次 + 操作序号丢弃 DOM 更新，并提示「重新读取」；hook 层用 generation + actionSeq
 *   丢弃状态写回并返回 `{ stale: true }`。
 * - 只读投影（`workflowLinks`）刷新须带请求序号：旧 GET 不得覆盖新写后的列表（同 C⑩ R1）。
 *
 * A 合并后：会议详情 JSON 的 `workflowLinks` 经 `parseWorkflowLinksFromMeetingDetail` 映射为
 * `MeetingWorkflowLinkData`；写路径由 A 提供并在 `createMeetingWorkflowTransport` 中接线。
 */

import type {
  MeetingWorkflowActionData,
  MeetingWorkflowData,
  MeetingWorkflowErrorCode,
  MeetingWorkflowLinkData,
  MeetingWorkflowRouteMode,
  MeetingWorkflowStatus,
} from "@/app/court/[saveId]/characters/meeting-types";
import { newWorkflowIdempotencyKey } from "@/lib/workflow/client";
import { describeWorkflowFailure, type WorkflowFailureInfo } from "@/lib/workflow/ui";

/** A API 未交付；界面与 hook 不得假装已接通。 */
export const MEETING_WORKFLOW_API_AVAILABLE = false as const;

const WORKFLOW_STATUSES = [
  "draft",
  "awaiting_drafter",
  "awaiting_review",
  "approved",
  "awaiting_seal",
  "rejected",
  "withdrawn",
  "voided",
  "executed",
] as const satisfies readonly MeetingWorkflowStatus[];

const ROUTE_MODES = ["fast", "drafter"] as const satisfies readonly MeetingWorkflowRouteMode[];

const ACTION_KINDS = ["submit", "resubmit"] as const;

const EXECUTION_STATES = ["not_started", "waiting_seal", "waiting_dispatch", "executed", "voided"] as const;

/**
 * A 线会议 workflow 只读投影（wire JSON，camelCase 与现有 API 一致）。
 * 字段名与 B 线 UI DTO 对齐，便于 A 主理复审；合并前仅作类型与 zod 校验来源。
 */
export interface MeetingWorkflowSourceApiDto {
  type: "meeting_resolution";
  meetingId: string;
  meetingTitle: string;
  resolutionId: string;
  resolutionVersion: number;
  candidateId: string;
  summaryId: string;
}

export interface MeetingWorkflowActionApiDto {
  kind: (typeof ACTION_KINDS)[number];
  expectedRevision: number;
  enabled: boolean;
  disabledReason?: string | null;
}

export interface MeetingWorkflowPredecessorApiDto {
  workflowId: string;
  revision: number;
  status: MeetingWorkflowStatus;
  resolutionVersion: number;
  title?: string | null;
  reason?: string | null;
}

export interface MeetingWorkflowConflictApiDto {
  code: string;
  message: string;
  expectedRevision?: number | null;
  currentRevision?: number | null;
}

export interface MeetingWorkflowExecutionApiDto {
  state: (typeof EXECUTION_STATES)[number];
  message?: string | null;
}

export interface MeetingWorkflowApiDto {
  id: string;
  revision: number;
  status: MeetingWorkflowStatus;
  routeMode: MeetingWorkflowRouteMode;
  sourceType: "meeting_resolution";
  sourceResolutionVersion: number;
  drafter?: { characterId: string; name: string; post?: string | null } | null;
  predecessor?: MeetingWorkflowPredecessorApiDto | null;
  conflict?: MeetingWorkflowConflictApiDto | null;
  execution: MeetingWorkflowExecutionApiDto;
  approvedAt?: string | null;
  updatedAt?: string | null;
}

export interface MeetingWorkflowLinkApiDto {
  resolutionId: string;
  source: MeetingWorkflowSourceApiDto;
  workflow: MeetingWorkflowApiDto | null;
  actions: MeetingWorkflowActionApiDto[];
}

export type MeetingWorkflowLinksApiDto = Record<string, MeetingWorkflowLinkApiDto>;

/** 交拟旨写请求（A 复审后由服务端路由接收；本 PR 不绑定 URL）。 */
export interface MeetingWorkflowSubmitInput {
  saveId: string;
  meetingId: string;
  resolutionId: string;
  expectedRevision: number;
}

/** 修订后重提写请求。 */
export interface MeetingWorkflowResubmitInput extends MeetingWorkflowSubmitInput {
  predecessorWorkflowId: string;
  note: string;
}

export type MeetingWorkflowWriteResult =
  | { ok: true; link: MeetingWorkflowLinkData; deduplicated?: boolean }
  | {
      ok: false;
      status: number;
      code?: number;
      error: string;
      errorCode?: MeetingWorkflowErrorCode | string;
      network?: boolean;
      reload?: boolean;
    };

export interface MeetingWorkflowWriteTransport {
  submit(input: MeetingWorkflowSubmitInput, idempotencyKey: string): Promise<MeetingWorkflowWriteResult>;
  resubmit(input: MeetingWorkflowResubmitInput, idempotencyKey: string): Promise<MeetingWorkflowWriteResult>;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function readString(value: unknown): string | null {
  return typeof value === "string" ? value : null;
}

function readNumber(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function readOptionalString(value: unknown): string | null | undefined {
  if (value === null || value === undefined) return value as null | undefined;
  return readString(value);
}

function parseStatus(value: unknown): MeetingWorkflowStatus | null {
  return typeof value === "string" && (WORKFLOW_STATUSES as readonly string[]).includes(value)
    ? (value as MeetingWorkflowStatus)
    : null;
}

function parseRouteMode(value: unknown): MeetingWorkflowRouteMode | null {
  return typeof value === "string" && (ROUTE_MODES as readonly string[]).includes(value)
    ? (value as MeetingWorkflowRouteMode)
    : null;
}

function parseExecution(value: unknown): MeetingWorkflowExecutionApiDto | null {
  if (!isRecord(value)) return null;
  const state = value.state;
  if (typeof state !== "string" || !(EXECUTION_STATES as readonly string[]).includes(state)) return null;
  const message = readOptionalString(value.message);
  return { state: state as MeetingWorkflowExecutionApiDto["state"], message: message ?? null };
}

function parsePredecessor(value: unknown): MeetingWorkflowPredecessorApiDto | null {
  if (value === null || value === undefined) return null;
  if (!isRecord(value)) return null;
  const workflowId = readString(value.workflowId);
  const revision = readNumber(value.revision);
  const status = parseStatus(value.status);
  const resolutionVersion = readNumber(value.resolutionVersion);
  if (!workflowId || revision === null || !status || resolutionVersion === null) return null;
  return {
    workflowId,
    revision,
    status,
    resolutionVersion,
    title: readOptionalString(value.title) ?? null,
    reason: readOptionalString(value.reason) ?? null,
  };
}

function parseConflict(value: unknown): MeetingWorkflowConflictApiDto | null {
  if (value === null || value === undefined) return null;
  if (!isRecord(value)) return null;
  const code = readString(value.code);
  const message = readString(value.message);
  if (!code || !message) return null;
  return {
    code,
    message,
    expectedRevision: readNumber(value.expectedRevision),
    currentRevision: readNumber(value.currentRevision),
  };
}

function parseWorkflow(value: unknown): MeetingWorkflowApiDto | null {
  if (value === null || value === undefined) return null;
  if (!isRecord(value)) return null;
  const id = readString(value.id);
  const revision = readNumber(value.revision);
  const status = parseStatus(value.status);
  const routeMode = parseRouteMode(value.routeMode);
  const sourceType = value.sourceType;
  const sourceResolutionVersion = readNumber(value.sourceResolutionVersion);
  const execution = parseExecution(value.execution);
  if (!id || revision === null || !status || !routeMode || sourceType !== "meeting_resolution") return null;
  if (sourceResolutionVersion === null || !execution) return null;

  let drafter: MeetingWorkflowApiDto["drafter"] = null;
  if (value.drafter !== null && value.drafter !== undefined) {
    if (!isRecord(value.drafter)) return null;
    const characterId = readString(value.drafter.characterId);
    const name = readString(value.drafter.name);
    if (!characterId || !name) return null;
    drafter = {
      characterId,
      name,
      post: readOptionalString(value.drafter.post) ?? null,
    };
  }

  return {
    id,
    revision,
    status,
    routeMode,
    sourceType: "meeting_resolution",
    sourceResolutionVersion,
    drafter,
    predecessor: parsePredecessor(value.predecessor),
    conflict: parseConflict(value.conflict),
    execution,
    approvedAt: readOptionalString(value.approvedAt) ?? null,
    updatedAt: readOptionalString(value.updatedAt) ?? null,
  };
}

function parseAction(value: unknown): MeetingWorkflowActionApiDto | null {
  if (!isRecord(value)) return null;
  const kind = value.kind;
  const expectedRevision = readNumber(value.expectedRevision);
  const enabled = value.enabled;
  if (typeof kind !== "string" || !(ACTION_KINDS as readonly string[]).includes(kind)) return null;
  if (expectedRevision === null || typeof enabled !== "boolean") return null;
  return {
    kind: kind as MeetingWorkflowActionApiDto["kind"],
    expectedRevision,
    enabled,
    disabledReason: readOptionalString(value.disabledReason) ?? null,
  };
}

function parseSource(value: unknown): MeetingWorkflowSourceApiDto | null {
  if (!isRecord(value)) return null;
  if (value.type !== "meeting_resolution") return null;
  const meetingId = readString(value.meetingId);
  const meetingTitle = readString(value.meetingTitle);
  const resolutionId = readString(value.resolutionId);
  const resolutionVersion = readNumber(value.resolutionVersion);
  const candidateId = readString(value.candidateId);
  const summaryId = readString(value.summaryId);
  if (!meetingId || !meetingTitle || !resolutionId || resolutionVersion === null || !candidateId || !summaryId) {
    return null;
  }
  return {
    type: "meeting_resolution",
    meetingId,
    meetingTitle,
    resolutionId,
    resolutionVersion,
    candidateId,
    summaryId,
  };
}

/** 校验并解析单条 A 投影；失败返回 null（不抛，避免脏 JSON 拖垮会议页）。 */
export function parseMeetingWorkflowLinkApiDto(raw: unknown): MeetingWorkflowLinkApiDto | null {
  if (!isRecord(raw)) return null;
  const resolutionId = readString(raw.resolutionId);
  const source = parseSource(raw.source);
  if (!resolutionId || !source) return null;
  if (source.resolutionId !== resolutionId) return null;

  const workflow = raw.workflow === undefined ? null : parseWorkflow(raw.workflow);
  if (raw.workflow !== undefined && raw.workflow !== null && workflow === null) return null;

  if (!Array.isArray(raw.actions)) return null;
  const actions: MeetingWorkflowActionApiDto[] = [];
  for (const item of raw.actions) {
    const action = parseAction(item);
    if (!action) return null;
    actions.push(action);
  }

  return { resolutionId, source, workflow, actions };
}

/** A wire DTO → B UI props（字段 1:1，映射层保留以便 A 微调 wire 形状）。 */
export function mapMeetingWorkflowLinkToUi(dto: MeetingWorkflowLinkApiDto): MeetingWorkflowLinkData {
  const workflow: MeetingWorkflowData | null = dto.workflow
    ? {
        id: dto.workflow.id,
        revision: dto.workflow.revision,
        status: dto.workflow.status,
        routeMode: dto.workflow.routeMode,
        sourceType: dto.workflow.sourceType,
        sourceResolutionVersion: dto.workflow.sourceResolutionVersion,
        drafter: dto.workflow.drafter ?? null,
        predecessor: dto.workflow.predecessor ?? null,
        conflict: dto.workflow.conflict ?? null,
        execution: dto.workflow.execution,
        approvedAt: dto.workflow.approvedAt ?? null,
        updatedAt: dto.workflow.updatedAt ?? null,
      }
    : null;

  const actions: MeetingWorkflowActionData[] = dto.actions.map((action) => ({
    kind: action.kind,
    expectedRevision: action.expectedRevision,
    enabled: action.enabled,
    disabledReason: action.disabledReason ?? null,
  }));

  return {
    resolutionId: dto.resolutionId,
    source: { ...dto.source },
    workflow,
    actions,
  };
}

export interface ParseWorkflowLinksContext {
  /** 会议详情所属 meeting；与 link.source.meetingId 不一致的项丢弃，防跨会议串链。 */
  meetingId: string;
  saveId?: string;
}

/** 从会议详情 `data.workflowLinks` 解析；缺字段或非法项跳过整条 link。 */
export function parseWorkflowLinksFromMeetingDetail(
  raw: unknown,
  context?: ParseWorkflowLinksContext,
): Record<string, MeetingWorkflowLinkData> | undefined {
  if (raw === undefined || raw === null) return undefined;
  if (!isRecord(raw)) return undefined;
  const out: Record<string, MeetingWorkflowLinkData> = {};
  for (const [key, value] of Object.entries(raw)) {
    const dto = parseMeetingWorkflowLinkApiDto(value);
    if (!dto) continue;
    if (key !== dto.resolutionId) continue;
    if (key !== dto.source.resolutionId) continue;
    if (context && dto.source.meetingId !== context.meetingId) continue;
    out[key] = mapMeetingWorkflowLinkToUi(dto);
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

export function meetingWorkflowFailureInfo(result: Extract<MeetingWorkflowWriteResult, { ok: false }>): WorkflowFailureInfo {
  return describeWorkflowFailure(result.status, result, Boolean(result.network));
}

/** A 未合并时的默认写传输：零网络、可读错误。 */
export function createDisabledMeetingWorkflowTransport(): MeetingWorkflowWriteTransport {
  const reject = async (): Promise<MeetingWorkflowWriteResult> => ({
    ok: false,
    status: 503,
    code: 1,
    error: "会议拟旨 workflow API 尚未接入；当前仅为 UI 与契约预备。",
    errorCode: "MEETING_WORKFLOW_NOT_FOUND",
  });
  return { submit: reject, resubmit: reject };
}

export function createMeetingWorkflowTransport(
  impl: MeetingWorkflowWriteTransport | null | undefined,
): MeetingWorkflowWriteTransport {
  if (impl) return impl;
  return createDisabledMeetingWorkflowTransport();
}

export function newMeetingWorkflowIdempotencyKey(): string {
  return newWorkflowIdempotencyKey();
}

/** 修订说明规范化：前后空白与连续空白折叠，避免肉眼相同但键不同。 */
export function normalizeMeetingWorkflowNote(note: string): string {
  return note.trim().replace(/\s+/g, " ");
}

export interface MeetingWorkflowWriteIdentityInput {
  userId: string;
  saveId: string;
  meetingId: string;
  resolutionId: string;
  kind: (typeof ACTION_KINDS)[number];
  expectedRevision: number;
  /** 决议来源版本（A 投影 `source.resolutionVersion` 或草稿 version）。 */
  sourceResolutionVersion: number;
  predecessorWorkflowId?: string;
  note?: string;
}

/** 稳定原请求身份；同 identity 的网络重试可复用 Idempotency-Key。 */
export function buildMeetingWorkflowWriteIdentity(input: MeetingWorkflowWriteIdentityInput): string {
  const notePart = input.kind === "resubmit"
    ? normalizeMeetingWorkflowNote(input.note ?? "")
    : "";
  const predecessor = input.kind === "resubmit" ? (input.predecessorWorkflowId ?? "") : "";
  return [
    input.userId,
    input.saveId,
    input.meetingId,
    input.resolutionId,
    input.kind,
    String(input.expectedRevision),
    String(input.sourceResolutionVersion),
    predecessor,
    notePart,
  ].join("\u0001");
}

/** @deprecated 仅用于文档/测试摘要；缓存键请用 `buildMeetingWorkflowWriteIdentity`。 */
export function scopedMeetingWorkflowKeyId(
  resolutionId: string,
  kind: MeetingWorkflowActionApiDto["kind"],
  expectedRevision: number,
): string {
  return `${resolutionId}:${kind}:${expectedRevision}`;
}

export function meetingWorkflowWriteKeyId(identity: string): string {
  return identity;
}

/** 409 / 修订冲突后须轮换幂等键；网络重试同 identity 仍复用。 */
export function meetingWorkflowWriteRotatesIdempotencyKey(
  result: Extract<MeetingWorkflowWriteResult, { ok: false }>,
): boolean {
  if (result.status === 409) return true;
  if (result.errorCode === "MEETING_WORKFLOW_REVISION_CONFLICT") return true;
  if (result.errorCode === "MEETING_WORKFLOW_IDEMPOTENCY_CONFLICT") return true;
  return false;
}

/** 响应丢失/网络/5xx：服务端可能已提交，不得换键或当作安全失败。 */
export function meetingWorkflowWriteOutcomeUnknown(
  result: Extract<MeetingWorkflowWriteResult, { ok: false }>,
): boolean {
  if (meetingWorkflowWriteRotatesIdempotencyKey(result)) return false;
  if (result.network) return true;
  if (result.status >= 500) return true;
  return false;
}

export const MEETING_WORKFLOW_PENDING_UNKNOWN_HINT =
  "上次提交结果未知（可能已在服务端完成）。请先「重新读取」对账；若要修改说明或前驱后再提交，请先放弃上次请求，勿换幂等键冒充新操作。";

export const MEETING_WORKFLOW_IDENTITY_MISMATCH_MESSAGE =
  "仍有结果未知的原请求：修改说明、前驱或版本后不能复用原幂等键。请先重新读取对账，或显式放弃上次请求后再提交新内容。";
