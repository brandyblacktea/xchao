/**
 * 「传口谕」界面的纯逻辑（C⑩）。
 *
 * 与后端状态机（T07 切片一）对应：
 * draft ──修改送审──► awaiting_review ──驳回──► rejected
 *   └────────撤回────────────┘
 * C⑩ 本无批准；T07 R10 起 approve 仅能在「预览拟执行 → 显式确认」后出现，
 * 且必须带 confirmation token。界面仍不出现「御览通过」这类误导文案。
 */

export const WORKFLOW_TITLE_MAX = 80;
export const WORKFLOW_ORACLE_TEXT_MAX = 1000;

export type WorkflowDraftStatus = "draft" | "awaiting_review" | "approved" | "rejected" | "withdrawn";

export const WORKFLOW_STATUS_LABEL: Record<string, string> = {
  draft: "草稿",
  awaiting_review: "待御览",
  approved: "已御览",
  rejected: "已驳回",
  withdrawn: "已撤回",
  voided: "已作废",
};

export function workflowStatusLabel(status: string): string {
  return WORKFLOW_STATUS_LABEL[status] ?? status;
}

export interface DraftActions {
  canEdit: boolean;
  canWithdraw: boolean;
  canReject: boolean;
}

/** 某状态下可用的操作；approved/withdrawn 没有任何操作。 */
export function draftActions(status: string): DraftActions {
  const editable = status === "draft" || status === "awaiting_review";
  return {
    canEdit: editable,
    canWithdraw: editable,
    canReject: status === "awaiting_review",
  };
}

export function titleValidationError(title: string): string | null {
  if (title.trim().length === 0) return "标题不能为空";
  if (title.length > WORKFLOW_TITLE_MAX) return `标题最多 ${WORKFLOW_TITLE_MAX} 字`;
  return null;
}

export function oracleValidationError(text: string): string | null {
  if (text.trim().length === 0) return "口谕原文不能为空";
  if (text.length > WORKFLOW_ORACLE_TEXT_MAX) return `口谕原文最多 ${WORKFLOW_ORACLE_TEXT_MAX} 字`;
  return null;
}

/** 驳回请求体：只允许 reject；类型层面就没有 approve。 */
export function rejectReviewBody(expectedRevision: number): { expectedRevision: number; action: "reject" } {
  return { expectedRevision, action: "reject" };
}

export interface WorkflowFailureInfo {
  kind: "conflict" | "not_configured" | "retryable" | "message";
  message: string;
  settingsPath?: string;
  reload?: boolean;
}

function reasonOf(body: { data?: unknown; details?: unknown } | null): string | null {
  for (const source of [body?.data, body?.details]) {
    if (source && typeof source === "object" && "reason" in source) {
      const reason = (source as { reason?: unknown }).reason;
      if (typeof reason === "string") return reason;
    }
  }
  return null;
}

/**
 * 把写接口失败映射成界面提示：
 * - 409（含 REVISION_CONFLICT）→「草稿已更新，请刷新」并重新载入；
 * - 503 code=4 且 reason=not_configured → 指向「设置 → 模型」；
 * - 其余 503 → 可重试；
 * - 400 → 按 message 显示；网络错误也按可重试处理。
 */
export function describeWorkflowFailure(
  status: number,
  body: { ok?: boolean; code?: number; error?: string; data?: unknown; details?: unknown } | null,
  network = false,
): WorkflowFailureInfo {
  const message = body?.error?.trim() || "";
  if (network || status === 0) {
    return { kind: "retryable", message: message || "网络异常，请重试" };
  }
  if (status === 409) {
    return { kind: "conflict", message: "草稿已更新，请刷新", reload: true };
  }
  if (status === 503) {
    if (body?.code === 4 && reasonOf(body) === "not_configured") {
      return {
        kind: "not_configured",
        message: message || "未配置「传口谕」模型，请前往「设置 → 模型」配置后再试。",
        settingsPath: "/settings/llm",
      };
    }
    return { kind: "retryable", message: message || "服务暂时不可用，请重试" };
  }
  if (status === 400) {
    return { kind: "message", message: message || "请求不合法" };
  }
  return { kind: "message", message: message || "操作失败" };
}
