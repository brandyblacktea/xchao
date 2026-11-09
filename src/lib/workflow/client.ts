/**
 * 「传口谕」客户端接口封装（C⑩）。
 *
 * 写状态接口（draft/withdraw/review/create）带 Idempotency-Key；键由调用方按动作生成，
 * 网络重试复用同一个键、新动作换新键。R10 的 payload 预览/确认是只读或短期签名，不带幂等键。
 */

import type { WorkflowFailureInfo } from "./ui";

export type OralDecreeSourceMode = "summon" | "single_message";

export interface WorkflowDraftProposalPlan {
  title?: string;
  actor?: string | null;
  ops?: Array<Record<string, unknown>>;
  [key: string]: unknown;
}

export interface WorkflowDraftProposal {
  kind?: string;
  plan?: WorkflowDraftProposalPlan;
  unverified?: boolean;
  checkStatus?: string;
  [key: string]: unknown;
}

export interface WorkflowDraftActionPayload {
  proposal?: WorkflowDraftProposal | null;
  rejectReason?: string | null;
  reject_reason?: string | null;
  unverified?: boolean;
  argv?: string[];
  ops?: unknown[];
  summary?: string;
  target?: string;
  details?: string;
  pendingNotice?: string | null;
  [key: string]: unknown;
}

export interface WorkflowExecutionResult {
  code: number;
  persisted: boolean;
  version: number;
  pendingNotice?: string;
  [key: string]: unknown;
}

export interface WorkflowDraft {
  id: string;
  title: string;
  oracleText: string;
  status: string;
  revision: number;
  sourceMessageId: string | null;
  updatedAt: string;
  /** A 线成谕 API 返回来源；旧库/旧接口没有时按 sourceMessageId 推断。 */
  sourceMode?: OralDecreeSourceMode | "meeting_resolution" | string | null;
  resolutionDraftId?: string | null;
  proposalKind?: string | null;
  unverified?: boolean;
  rejectReason?: string | null;
  executed?: boolean;
  executedVersion?: number | null;
  needsActor?: boolean;
  proposal?: {
    kind?: string;
    org?: string;
    op?: string;
    [key: string]: unknown;
  } | null;
  summary?: string | null;
}

export interface WorkflowApiFailure {
  ok: false;
  status: number;
  code?: number;
  error: string;
  data?: unknown;
  network?: boolean;
  /** 服务端 fail 的 data.errorCode（PAYLOAD_* / PREVIEW_STALE / CONFIRMATION_* 等）。 */
  errorCode?: string;
  missing?: string[];
  reason?: string;
}

export type WorkflowApiResult<T> = { ok: true; data: T } | WorkflowApiFailure;

function failureDetail(data: unknown, key: "errorCode" | "missing" | "reason"): unknown {
  if (!data || typeof data !== "object" || Array.isArray(data)) return undefined;
  return (data as Record<string, unknown>)[key];
}

interface Envelope<T> {
  ok: boolean;
  code?: number;
  error?: string;
  data?: T;
}

export function newWorkflowIdempotencyKey(): string {
  const bytes = new Uint8Array(8);
  if (typeof crypto !== "undefined" && typeof crypto.getRandomValues === "function") crypto.getRandomValues(bytes);
  else for (let i = 0; i < bytes.length; i += 1) bytes[i] = Math.floor(Math.random() * 256);
  return `wf-${[...bytes].map((b) => b.toString(16).padStart(2, "0")).join("")}`;
}

async function request<T>(
  url: string,
  init: RequestInit & { key?: string },
): Promise<WorkflowApiResult<T>> {
  try {
    const headers: Record<string, string> = { "content-type": "application/json" };
    if (init.key) headers["idempotency-key"] = init.key;
    const res = await fetch(url, { ...init, headers: { ...headers, ...(init.headers ?? {}) } });
    let body: Envelope<T> | null = null;
    try {
      body = (await res.json()) as Envelope<T>;
    } catch {
      body = null;
    }
    if (!res.ok || !body?.ok) {
      const errorCode = failureDetail(body?.data, "errorCode");
      const missing = failureDetail(body?.data, "missing");
      const reason = failureDetail(body?.data, "reason");
      return {
        ok: false,
        status: res.status,
        code: body?.code,
        error: body?.error ?? `请求失败（HTTP ${res.status}）`,
        data: body?.data,
        errorCode: typeof errorCode === "string" ? errorCode : undefined,
        missing: Array.isArray(missing) ? missing.filter((value): value is string => typeof value === "string") : undefined,
        reason: typeof reason === "string" ? reason : undefined,
      };
    }
    return { ok: true, data: body.data as T };
  } catch (err) {
    return {
      ok: false,
      status: 0,
      error: err instanceof Error ? err.message : String(err),
      network: true,
    };
  }
}

/** 只读：本场单聊的草稿列表。 */
export async function fetchWorkflowDrafts(
  saveId: string,
  conversationId: string,
): Promise<WorkflowApiResult<WorkflowDraft[]>> {
  const result = await request<{ drafts: WorkflowDraft[] }>(
    `/api/saves/${saveId}/workflow?conversationId=${encodeURIComponent(conversationId)}`,
    { method: "GET" },
  );
  if (!result.ok) return result;
  return { ok: true, data: result.data.drafts ?? [] };
}

export interface CreateOralDecreeInput {
  conversationId: string;
  characterId: string;
  /** 主入口（本场成谕）不传；次要入口「就本条成谕」传本条消息。 */
  sourceMessageId?: string;
  /**
   * `summon`：整段召见成谕（主「传口谕」）；`single_message`：仅本条（高级）。
   * 与 A 线 P1 API 约定；旧后端不认识该字段时由服务端返回可读原因。
   */
  mode: OralDecreeSourceMode;
}

export async function createOralDecree(
  saveId: string,
  input: CreateOralDecreeInput,
  key: string,
): Promise<WorkflowApiResult<WorkflowDraft & { deduplicated?: boolean }>> {
  return request(`/api/saves/${saveId}/workflow/oral-decree`, {
    method: "POST",
    key,
    body: JSON.stringify(input),
  });
}

export interface CreateMeetingDecreeInput {
  intentType?: string;
  acknowledgeRisk?: boolean;
  riskFingerprint?: string;
}

export interface DuplicateRiskItem {
  id: string;
  title: string;
  status: string;
  createdAt: string;
}

export interface MeetingDecreeSuccessData extends WorkflowDraft {
  resolutionDraftId?: string;
  deduplicated?: boolean;
  replayed?: boolean;
}

export async function createMeetingDecree(
  saveId: string,
  meetingId: string,
  resolutionId: string,
  key: string,
  input?: CreateMeetingDecreeInput,
): Promise<WorkflowApiResult<MeetingDecreeSuccessData>> {
  return request(`/api/saves/${saveId}/meetings/${meetingId}/resolutions/${resolutionId}/decree`, {
    method: "POST",
    key,
    body: JSON.stringify(input ?? {}),
  });
}

export interface UpdateWorkflowDraftInput {
  expectedRevision: number;
  title?: string;
  oracleText?: string;
  openActor?: string;
}

export async function updateWorkflowDraft(
  saveId: string,
  workflowId: string,
  input: UpdateWorkflowDraftInput,
  key: string,
): Promise<WorkflowApiResult<WorkflowDraft>> {
  return request(`/api/saves/${saveId}/workflow/${workflowId}/draft`, {
    method: "PATCH",
    key,
    body: JSON.stringify(input),
  });
}

export async function withdrawWorkflowDraft(
  saveId: string,
  workflowId: string,
  expectedRevision: number,
  key: string,
): Promise<WorkflowApiResult<WorkflowDraft>> {
  return request(`/api/saves/${saveId}/workflow/${workflowId}/withdraw`, {
    method: "POST",
    key,
    body: JSON.stringify({ expectedRevision }),
  });
}

/**
 * 驳回。界面只发 reject；函数签名里没有 approve。
 */
export async function rejectWorkflowDraft(
  saveId: string,
  workflowId: string,
  expectedRevision: number,
  key: string,
): Promise<WorkflowApiResult<WorkflowDraft>> {
  return request(`/api/saves/${saveId}/workflow/${workflowId}/review`, {
    method: "POST",
    key,
    body: JSON.stringify({ expectedRevision, action: "reject" }),
  });
}

export interface WorkflowOpenEstimate {
  cost: number;
  benefit: number;
  factor: number;
  verdict: string;
  dc: number;
  dc_parts?: Record<string, number>;
  pays?: [string, number][];
  hurt: string[];
  repeat: number;
  isExtreme?: boolean;
  isShiwai?: boolean;
  note?: string;
  cards?: number;
  cardCount?: number;
  [key: string]: unknown;
}

export interface WorkflowPayloadPreview {
  kind: "edict" | "apply";
  argv?: string[];
  ops?: unknown[];
  text: string;
  input?: { amount: string; unit: "两" | "万两" };
  engine?: { amount: string; unit: "万两" };
  actor?: string | null;
  actorSource?: "payload" | "argv" | "engine_default" | "none";
  notes?: string[];
  estimate?: WorkflowOpenEstimate;
  estimateVersion?: number;
  trialRun?: {
    ok: boolean;
    rc?: number;
    text: string;
    host?: string | null;
    cosigner?: string | null;
    unreachable?: boolean;
    unverified?: boolean;
    error?: string | null;
    undoBlocked?: boolean;
  };
  undoBlocked?: boolean;
  host?: string | null;
  cosigner?: string | null;
  unverified?: boolean;
}

export interface WorkflowPayloadPreviewData {
  workflowId: string;
  revision: number;
  kind: "edict" | "apply";
  preview: WorkflowPayloadPreview;
  actionPayload: Record<string, unknown>;
  previewPayloadFp: string;
  estimate?: WorkflowOpenEstimate;
  estimateVersion?: number;
  trialRun?: WorkflowPayloadPreview["trialRun"];
  undoBlocked?: boolean;
}

export interface WorkflowPayloadConfirmData extends WorkflowPayloadPreviewData {
  confirmationToken: string;
  expiresAt: number;
}

/** R10 预览（只读）：返回拟执行内容与 previewPayloadFp。 */
export async function previewWorkflowPayload(
  saveId: string,
  workflowId: string,
  expectedRevision?: number,
): Promise<WorkflowApiResult<WorkflowPayloadPreviewData>> {
  return request(`/api/saves/${saveId}/workflow/${workflowId}/payload`, {
    method: "POST",
    body: JSON.stringify(expectedRevision === undefined ? {} : { expectedRevision }),
  });
}

/** R10 显式确认：带预览指纹换取绑定 revision/原文/载荷的短期 token。 */
export async function confirmWorkflowPayload(
  saveId: string,
  workflowId: string,
  expectedRevision: number,
  previewPayloadFp: string,
): Promise<WorkflowApiResult<WorkflowPayloadConfirmData>> {
  return request(`/api/saves/${saveId}/workflow/${workflowId}/payload/confirm`, {
    method: "POST",
    body: JSON.stringify({ expectedRevision, previewPayloadFp }),
  });
}

/**
 * R10 批准：必须携带确认 token。
 * 无 token 直接 fail closed，不发请求（界面亦不得出现未确认的批准入口）。
 */
export async function approveWorkflowDraft(
  saveId: string,
  workflowId: string,
  expectedRevision: number,
  confirmationToken: string,
  key: string,
): Promise<WorkflowApiResult<WorkflowDraft>> {
  if (!confirmationToken || confirmationToken.trim().length === 0) {
    return {
      ok: false,
      status: 400,
      code: 2,
      error: "批准前必须确认拟执行内容（缺少确认令牌）。请先预览并确认。",
      errorCode: "CONFIRMATION_REQUIRED",
    };
  }
  return request(`/api/saves/${saveId}/workflow/${workflowId}/review`, {
    method: "POST",
    key,
    body: JSON.stringify({ expectedRevision, action: "approve", confirmationToken }),
  });
}

export interface ExecuteWorkflowSuccessData {
  replayed: boolean;
  workflow: WorkflowDraft;
  execution: WorkflowExecutionResult;
}

/** 执行已批准工作流 */
export async function executeWorkflowDraft(
  saveId: string,
  workflowId: string,
  expectedRevision?: number,
  actor?: string,
  key?: string,
): Promise<WorkflowApiResult<ExecuteWorkflowSuccessData>> {
  return request(`/api/saves/${saveId}/workflow/${workflowId}/execute`, {
    method: "POST",
    ...(key ? { key } : {}),
    body: JSON.stringify({
      ...(expectedRevision !== undefined ? { expectedRevision } : {}),
      ...(actor ? { actor } : {}),
    }),
  });
}

export type { WorkflowFailureInfo };
