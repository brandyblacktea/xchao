/**
 * T07-P2 A2：拟旨领域核心类型与端口（未接 DB/生产）。
 *
 * 原子性说明：本模块假定「读-改-写」在真实系统中须由单条 DB 事务 + 行锁完成；
 * 内存假件仅串行模拟，不能证明 PostgreSQL 并发安全。
 */

export type DrafterWorkflowStatus =
  | "awaiting_drafter"
  | "awaiting_review"
  | "awaiting_seal"
  | "withdrawn";

export type AttemptStatus = "active" | "superseded" | "completed" | "failed";

export type DrafterWorkflowSnapshot = {
  workflowId: string;
  userId: string;
  saveId: string;
  status: DrafterWorkflowStatus;
  contentRevision: number;
  drafterCharacterId: string;
  drafterAppointmentId: string | null;
  orgRevision: number;
  sourceVersion: number;
  edictBody: string | null;
  routeMode: "drafter";
};

export type GenerationAttempt = {
  attemptId: string;
  workflowId: string;
  baseContentRevision: number;
  baseOrgRevision: number;
  baseSourceVersion: number;
  inputFingerprint: string;
  status: AttemptStatus;
  createdAtMs: number;
};

export type DrafterAuthorityNode = "draft_edict" | "handwrite" | "reassign" | "withdraw" | "approve_review";

export type DrafterAuthorityContext = {
  userId: string;
  saveId: string;
  workflowId: string;
  drafterCharacterId: string;
  drafterAppointmentId: string | null;
  orgRevision: number;
  node: DrafterAuthorityNode;
};

export type DrafterAuthorityPort = {
  check(ctx: DrafterAuthorityContext): Promise<{ ok: true } | { ok: false; reason: string }>;
};

export type ScopeKey = { userId: string; saveId: string };

export type DrafterStorePort = {
  getWorkflow(workflowId: string): Promise<DrafterWorkflowSnapshot | null>;
  /** 未来 DB：须 FOR UPDATE + 同事务内改 revision/attempt。 */
  updateWorkflow(
    workflowId: string,
    scope: ScopeKey,
    patch: Partial<
      Pick<
        DrafterWorkflowSnapshot,
        | "status"
        | "contentRevision"
        | "drafterCharacterId"
        | "drafterAppointmentId"
        | "orgRevision"
        | "sourceVersion"
        | "edictBody"
      >
    > & { expectedContentRevision: number },
  ): Promise<{ ok: true; row: DrafterWorkflowSnapshot } | { ok: false; reason: string }>;

  getActiveAttempt(workflowId: string): Promise<GenerationAttempt | null>;
  insertAttempt(attempt: GenerationAttempt): Promise<void>;
  supersedeActiveAttempts(workflowId: string, exceptAttemptId?: string): Promise<void>;
  markAttempt(
    attemptId: string,
    patch: { status: AttemptStatus },
  ): Promise<{ ok: true; attempt: GenerationAttempt } | { ok: false; reason: string }>;
  getAttempt(attemptId: string): Promise<GenerationAttempt | null>;
};

export type DrafterCoreErrorCode =
  | "SCOPE_MISMATCH"
  | "INVALID_STATE"
  | "AUTHORITY_DENIED"
  | "REVISION_MISMATCH"
  | "ATTEMPT_STALE"
  | "ATTEMPT_NOT_ACTIVE"
  | "GENERATION_IN_PROGRESS"
  | "NOT_FOUND";

export type DrafterCoreResult<T> =
  | { ok: true; value: T }
  | { ok: false; errorCode: DrafterCoreErrorCode; message: string };
