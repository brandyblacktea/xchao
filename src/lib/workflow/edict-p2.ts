/**
 * T07-P2 拟旨 / fast 单项确认的 **C 线 UI DTO（提案，未与 A 接口接通）**。
 *
 * 本文件只有类型与纯判据，不发请求、不读库、不构成服务端授权。
 * A 线 P2 API 未合并前，界面只能用 mock 数据；服务端返回的 permissions/status
 * 才是唯一权限依据，界面标签不能反过来当授权。
 *
 * DTO/错误码清单见 `spec/提案_T07-P2_C线UI所需DTO与错误码_2026-11-01.md`。
 */

export type EdictP2RouteMode = "fast" | "drafter";

export type EdictP2Status =
  | "awaiting_drafter"
  | "awaiting_review"
  | "awaiting_seal"
  | "awaiting_dispatch"
  | "approved"
  | "rejected"
  | "withdrawn"
  | "voided";

export type EdictP2ErrorCode =
  | "DRAFTER_PERMISSION_REQUIRED"
  | "DRAFTER_PERMISSION_LOST"
  | "DRAFTER_CONFIG_MISSING"
  | "DRAFTER_MODEL_UNAVAILABLE"
  | "DRAFT_EMPTY"
  | "DRAFT_VERSION_CONFLICT"
  | "SOURCE_STALE"
  | "FAST_CONFIRM_REQUIRED"
  | "FAST_CONFIRM_STALE"
  | "FAST_NOT_SINGLE_ACTION"
  | "ROUTE_NOT_FAST"
  | "WORKFLOW_REVISION_CONFLICT"
  | "WORKFLOW_STATE_INVALID";

export interface EdictP2MissingItem {
  code: EdictP2ErrorCode;
  message: string;
}

export interface EdictP2Drafter {
  id: string;
  name: string;
  post?: string | null;
  /** 拟旨权来源/版本，仅用于展示；真实校验在服务端。 */
  authorityVersion?: string | null;
}

export interface EdictP2Model {
  configured: boolean;
  reason?: string | null;
}

export interface EdictP2DraftVersion {
  id: string;
  version: number;
  body: string;
  authorKind: "model" | "handwritten";
  authorName?: string | null;
  createdAt: string;
}

export interface EdictP2Draft {
  currentVersion: number;
  body: string;
  authorKind: "model" | "handwritten";
  versions: EdictP2DraftVersion[];
  updatedAt: string;
}

export interface EdictP2FastAction {
  /** 首期 fast 只允许单一简单拨款；赏赐/查案不在此列。 */
  type: "拨款";
  target: string;
  /** 玩家输入金额与单位；展示必须原样。 */
  amount: string;
  unit: "两" | "万两";
  engineAmount: string;
  engineUnit: "万两";
  actor: string | null;
  argv: string[];
  sourceTextFp: string;
  actionFp: string;
}

export interface EdictP2FastConfirmation {
  confirmedRevision: number;
  actionFp: string;
  confirmedAt?: string;
}

export interface EdictP2Approval {
  status: "awaiting_seal" | "awaiting_dispatch";
  approvedAt?: string;
  message?: string;
}

export interface EdictP2PermissionView {
  canDraft: boolean;
  canSubmit: boolean;
  canConfirmFast: boolean;
  canApprove: boolean;
  /** P2 drafter 批准后无执行资格；界面不提供执行入口。 */
  canExecute: false;
  missing: EdictP2MissingItem[];
}

export interface EdictP2View {
  workflowId: string;
  revision: number;
  routeMode: EdictP2RouteMode;
  status: EdictP2Status;
  sourceLabel: string;
  sourceVersion: string;
  title: string;
  oracleText: string;
  drafter: EdictP2Drafter | null;
  permissions: EdictP2PermissionView;
  model: EdictP2Model;
  draft: EdictP2Draft | null;
  generation?: {
    status: "idle" | "running" | "failed";
    attemptId?: string;
    message?: string;
  };
  fastAction?: EdictP2FastAction;
  fastConfirmation?: EdictP2FastConfirmation;
  approval?: EdictP2Approval;
  conflict?: {
    code: EdictP2ErrorCode;
    message: string;
    latestRevision?: number;
    latestDraftVersion?: number;
  };
}

/** 轻量正文指纹（仅用于确认框冻结/比较；服务端仍须以自身版本+载荷指纹 CAS）。 */
export function textFingerprint(text: string): string {
  let hash = 0x811c9dc5;
  for (let i = 0; i < text.length; i += 1) {
    hash ^= text.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash.toString(16).padStart(8, "0");
}

export interface EdictP2ActionResult {
  ok: boolean;
  revision?: number;
  draftVersion?: number;
  errorCode?: EdictP2ErrorCode | "CONFIRMATION_REQUIRED";
  message?: string;
}

export interface EdictP2Callbacks {
  onRetry?: () => void;
  onGenerate?: () => Promise<EdictP2ActionResult> | void;
  onSaveDraft?: (input: {
    workflowId: string;
    expectedRevision: number;
    body: string;
    baseDraftVersion: number;
  }) => Promise<EdictP2ActionResult>;
  onSubmitForReview?: (input: {
    workflowId: string;
    expectedRevision: number;
    draftVersion: number;
  }) => Promise<EdictP2ActionResult>;
  onConfirmFast?: (input: {
    workflowId: string;
    expectedRevision: number;
    actionFp: string;
  }) => Promise<EdictP2ActionResult>;
  onApprove?: (input: {
    workflowId: string;
    expectedRevision: number;
  }) => Promise<EdictP2ActionResult>;
}

/** 只有在服务端允许、route 为 fast 且有单一动作时才展示 fast 确认。 */
export function canShowFastConfirmation(view: EdictP2View): boolean {
  return view.routeMode === "fast" && view.permissions.canConfirmFast && Boolean(view.fastAction);
}

/** fast 确认必须绑定当前 revision + 当前动作指纹；任一变化旧确认失效。 */
export function isFastConfirmationCurrent(view: EdictP2View): boolean {
  const confirmation = view.fastConfirmation;
  if (!confirmation || !view.fastAction) return false;
  return confirmation.confirmedRevision === view.revision
    && confirmation.actionFp === view.fastAction.actionFp;
}

/** drafter 批准后的等待阶段：只能展示等待，不能给执行资格。 */
export function isAwaitingSealOrDispatch(view: EdictP2View): boolean {
  return view.status === "awaiting_seal"
    || view.status === "awaiting_dispatch"
    || Boolean(view.approval);
}

/** 稿件是否为空（只用于界面阻止空稿送审，不替代服务端校验）。 */
export function isBlankDraft(body: string): boolean {
  return body.trim().length === 0;
}

/** 把服务端 conflict 映射为可读提示；未知错误不猜测成功。 */
export function conflictMessage(code: EdictP2ErrorCode | "CONFIRMATION_REQUIRED", fallback?: string): string {
  switch (code) {
    case "DRAFTER_PERMISSION_REQUIRED":
      return "当前人物没有明确拟旨权，不能生成或手写拟旨稿。请先补齐拟旨职权。";
    case "DRAFTER_PERMISSION_LOST":
      return "拟旨权已变化（调职/撤权/授权范围不符），旧稿不能继续推进，请重新校验。";
    case "DRAFTER_CONFIG_MISSING":
      return "拟旨流程配置不完整，请先补齐拟旨人与流程节点。";
    case "DRAFTER_MODEL_UNAVAILABLE":
      return "未配置可用模型；可以改用手写稿件，仍按同一组织流程送审。";
    case "DRAFT_EMPTY":
      return "稿件不能为空。";
    case "DRAFT_VERSION_CONFLICT":
      return "稿件已被其他窗口更新；你的输入仍保留，请核对后重新保存。";
    case "SOURCE_STALE":
      return "来源或拟旨人已变化，请刷新后重新校验，不能沿用旧确认。";
    case "FAST_CONFIRM_REQUIRED":
      return "fast 拨款必须先明确确认「仅办这一项」。";
    case "FAST_CONFIRM_STALE":
      return "拟办内容或服务端版本已变化，旧确认失效，请重新确认。";
    case "FAST_NOT_SINGLE_ACTION":
      return "该口谕不是单一简单拨款，不能走 fast，需转入拟旨流程。";
    case "ROUTE_NOT_FAST":
      return "该事项不走 fast 路径。";
    case "WORKFLOW_REVISION_CONFLICT":
      return "工作流版本冲突，请刷新后再操作。";
    case "WORKFLOW_STATE_INVALID":
      return "当前状态不允许此操作。";
    case "CONFIRMATION_REQUIRED":
      return "操作前必须先完成服务端要求的确认。";
    default:
      return fallback ?? "操作失败，请重试。";
  }
}
