/**
 * 角色页会议面板使用的接口形状（客户端专用，不 import 服务端模块）。
 * 与服务端 `src/lib/meeting/service.ts` 的公开字段保持一致；多出的 `replayed`
 * 只是写接口回执，界面可忽略。
 */

export interface MeetingPostView {
  positionId?: string | null;
  appointmentId?: string | null;
  unitId?: string | null;
  post: string;
  org: string;
  fen?: string | null;
  duty?: string | null;
}

export interface MeetingParticipantData {
  id: string;
  characterId: string;
  characterName: string;
  posts: MeetingPostView[];
  orgRevision: number | null;
  status: "joined" | "left";
  joinedAt: string;
  leftAt: string | null;
  currentPosts: MeetingPostView[];
  departed: boolean;
}

export interface MeetingRoundData {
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

export interface MeetingMessageData {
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

export interface MeetingSummaryItemData {
  text: string;
  sourceMessageIds: string[];
  speaker?: string;
  topic?: string;
  owner?: string;
}

export interface MeetingCandidateData {
  id: string;
  title: string;
  body: string;
  sourceMessageIds: string[];
}

export interface MeetingSummaryData {
  id: string;
  sourceMessageIds: string[];
  sourceSeq: number;
  opinions: MeetingSummaryItemData[];
  disagreements: MeetingSummaryItemData[];
  todos: MeetingSummaryItemData[];
  candidates: MeetingCandidateData[];
  model: string | null;
  createdAt: string;
  stale: boolean;
}

export interface ResolutionDraftData {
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

export interface MeetingData {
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
  participants: MeetingParticipantData[];
  rounds: MeetingRoundData[];
  messages: MeetingMessageData[];
  summary: MeetingSummaryData | null;
  resolutions: ResolutionDraftData[];
  currentRound: MeetingRoundData | null;
  model: {
    npcChat: boolean;
    meetingSummary: boolean;
    settingsPath: string;
  };
  startedRound?: {
    roundNo: number;
    maxCalls: number;
    queue: string[];
    status: string;
  };
  speech?: {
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
  summaryRequest?: {
    status: "done" | "replayed" | "unavailable" | "invalid" | "failed";
    modelConfigured: boolean;
    error: string | null;
    notice: string | null;
    settingsPath: string;
  };
  resolution?: ResolutionDraftData;
  /** A 的 P2 只读投影；未合并前不存在，不当作已接通。 */
  workflowLinks?: Record<string, MeetingWorkflowLinkData>;
  replayed?: boolean;
}

export interface MeetingOption {
  key: string;
  name: string;
  posts: string[];
}

/**
 * T07-P2 会议转拟旨 UI 所需 DTO（B 线提出的只读投影契约）。
 *
 * **尚未接入**：A 的 workflow API/DTO 未合并前，本文件只定义 UI 形状；
 * 组件不自行发请求、不推导服务端可用动作，也不把 status 当执行资格。
 * A 确认/合并后由会议详情接口返回 `workflowLinks`，或由 B 的集成层注入。
 */
export type MeetingWorkflowStatus =
  | "draft"
  | "awaiting_drafter"
  | "awaiting_review"
  | "approved"
  | "awaiting_seal"
  | "rejected"
  | "withdrawn"
  | "voided"
  | "executed";

export type MeetingWorkflowRouteMode = "fast" | "drafter";

/** 服务端给出的、当前可执行的 UI 动作；客户端不得自行补动作。 */
export type MeetingWorkflowActionKind = "submit" | "resubmit";

export interface MeetingWorkflowActionData {
  kind: MeetingWorkflowActionKind;
  expectedRevision: number;
  enabled: boolean;
  disabledReason?: string | null;
}

export interface MeetingWorkflowSourceData {
  type: "meeting_resolution";
  meetingId: string;
  meetingTitle: string;
  resolutionId: string;
  /** 原决议草稿的不可变版本；不得用 workflow revision 替代。 */
  resolutionVersion: number;
  candidateId: string;
  summaryId: string;
}

export interface MeetingWorkflowPredecessorData {
  workflowId: string;
  revision: number;
  status: MeetingWorkflowStatus;
  resolutionVersion: number;
  title?: string | null;
  reason?: string | null;
}

export interface MeetingWorkflowConflictData {
  /** 例如 MEETING_WORKFLOW_STALE / WORKFLOW_REVISION_CONFLICT。 */
  code: string;
  message: string;
  expectedRevision?: number | null;
  currentRevision?: number | null;
}

export interface MeetingWorkflowExecutionData {
  /** drafter 批准后只能等待；P2 不执行、不扣费、不推进。 */
  state: "not_started" | "waiting_seal" | "waiting_dispatch" | "executed" | "voided";
  message?: string | null;
}

export interface MeetingWorkflowData {
  id: string;
  revision: number;
  status: MeetingWorkflowStatus;
  routeMode: MeetingWorkflowRouteMode;
  sourceType: "meeting_resolution";
  sourceResolutionVersion: number;
  drafter?: { characterId: string; name: string; post?: string | null } | null;
  predecessor?: MeetingWorkflowPredecessorData | null;
  conflict?: MeetingWorkflowConflictData | null;
  execution: MeetingWorkflowExecutionData;
  approvedAt?: string | null;
  updatedAt?: string | null;
}

export interface MeetingWorkflowLinkData {
  resolutionId: string;
  source: MeetingWorkflowSourceData;
  /** null = 尚未交拟旨；有值时必须按服务端 revision/status 原样展示。 */
  workflow: MeetingWorkflowData | null;
  /** 服务端允许的下一步；空数组 = 不可操作（含已作废）。 */
  actions: MeetingWorkflowActionData[];
}

/** A 线建议错误码（UI 端只按 code 显示冲突/权限/重试提示，不自行解释成功）。 */
export type MeetingWorkflowErrorCode =
  | "MEETING_WORKFLOW_STALE"
  | "MEETING_WORKFLOW_REVISION_CONFLICT"
  | "MEETING_WORKFLOW_REJECTED_LOCKED"
  | "MEETING_WORKFLOW_VOIDED_LOCKED"
  | "MEETING_WORKFLOW_DRAFTER_AUTHORITY_MISSING"
  | "MEETING_WORKFLOW_MODEL_NOT_CONFIGURED"
  | "MEETING_WORKFLOW_IDEMPOTENCY_CONFLICT"
  | "MEETING_WORKFLOW_NOT_FOUND"
  | "MEETING_RESOLUTION_NOT_PENDING"
  | "MEETING_WORKFLOW_EXECUTION_NOT_ELIGIBLE";
