/**
 * 「传口谕」客户端接口封装（C⑩）。
 *
 * 四个写接口都必须带 Idempotency-Key；键由调用方（hook）按动作生成，
 * 网络重试复用同一个键、新动作换新键。
 */

import type { WorkflowFailureInfo } from "./ui";

export interface WorkflowDraft {
  id: string;
  title: string;
  oracleText: string;
  status: string;
  revision: number;
  sourceMessageId: string | null;
  updatedAt: string;
}

export type WorkflowApiResult<T> =
  | { ok: true; data: T }
  | { ok: false; status: number; code?: number; error: string; data?: unknown; network?: boolean };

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
      return {
        ok: false,
        status: res.status,
        code: body?.code,
        error: body?.error ?? `请求失败（HTTP ${res.status}）`,
        data: body?.data,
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
  sourceMessageId: string;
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

export async function updateWorkflowDraft(
  saveId: string,
  workflowId: string,
  input: { expectedRevision: number; title: string; oracleText: string },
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

export type { WorkflowFailureInfo };
