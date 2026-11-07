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
  replayed?: boolean;
}

export interface MeetingOption {
  key: string;
  name: string;
  posts: string[];
}

export interface MeetingPlayerMessageResultData extends MeetingData {
  message: MeetingMessageData;
  startedRound?: {
    roundNo: number;
    maxCalls: number;
    queue: string[];
    status: string;
  };
  replayed?: boolean;
}


