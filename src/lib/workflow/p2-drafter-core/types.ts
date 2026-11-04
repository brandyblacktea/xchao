/**
 * T07-P2 A2：拟旨领域核心类型与端口（未接 DB/生产）。
 *
 * 原子性说明：真实系统须单条 DB 事务 + 行锁；`InMemoryDrafterStore` 用进程内锁模拟
 * 原子边界，不能证明 PostgreSQL 并发安全（隔离 PG 验证为接线门槛）。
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

export type DrafterAuthorityNode =
  | "draft_edict"
  | "handwrite"
  | "reassign"
  | "withdraw"
  | "approve_review"
  | "submit_review";

export type DrafterAuthorityContext = {
  userId: string;
  saveId: string;
  workflowId: string;
  drafterCharacterId: string;
  drafterAppointmentId: string | null;
  orgRevision: number;
  node: DrafterAuthorityNode;
  /** submit_review：须与 workflow 当前 revision 一致 */
  contentRevision?: number;
  /** submit_review：须与 workflow 当前 sourceVersion 一致 */
  sourceVersion?: number;
  /** reassign：目标新拟旨人（操作者改派权与新人拟旨权分开校验） */
  nextDrafterCharacterId?: string;
  nextDrafterAppointmentId?: string | null;
};

export type DrafterAuthorityGrant = {
  /** 单次 check 签发序号；撤权须使 revalidate 失败 */
  issuanceId: number;
  /** 签发时 entitlement 可信 epoch；撤权/重授须单调递增，旧 epoch 签发不得复活 */
  entitlementEpoch: number;
  node: DrafterAuthorityNode;
  orgRevision: number;
  drafterCharacterId: string;
  drafterAppointmentId: string | null;
  contentRevision?: number;
  sourceVersion?: number;
};

export type DrafterAuthorityPort = {
  check(
    ctx: DrafterAuthorityContext,
  ): Promise<{ ok: true; grant: DrafterAuthorityGrant } | { ok: false; reason: string }>;
  /** 锁内同步复检 grant 未被撤且仍适用（R7/R9；真实 PG 须与 workflow 行同事务 FOR UPDATE 读 authority 源） */
  revalidateGrant(
    grant: DrafterAuthorityGrant,
    ctx: DrafterAuthorityContext,
  ): { ok: true } | { ok: false; reason: string };
};

/** 操作起点版本快照（R11：CAS 与复检基准，非 live 自适应） */
export type DrafterOperationBound = {
  contentRevision: number;
  orgRevision: number;
  sourceVersion?: number;
  nextDrafterCharacterId?: string;
  nextDrafterAppointmentId?: string | null;
  /** 改派新人 draft_edict  grant 拟旨人须与此一致（live 仍为旧人） */
  expectedDrafterCharacterId?: string;
  expectedDrafterAppointmentId?: string | null;
};

/** 事务 atomic 写前须绑定的 grant + 操作快照（R9/R11/R12） */
export type DrafterAtomicAuthorityBinding = {
  grant: DrafterAuthorityGrant;
  bound: DrafterOperationBound;
};

export type DrafterAtomicAuthorityDenied = {
  ok: false;
  reason: string;
  kind: "AUTHORITY_DENIED";
};

export type ScopeKey = { userId: string; saveId: string };

export type DrafterStorePort = {
  getWorkflow(workflowId: string): Promise<DrafterWorkflowSnapshot | null>;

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

  /**
   * 仅允许插入新 ID；禁止覆盖已有 attempt（R2）。
   * 服务层应优先使用 `tryInsertActiveAttempt` 等原子口。
   */
  insertAttempt(
    attempt: GenerationAttempt,
  ): Promise<{ ok: true } | { ok: false; reason: string }>;

  supersedeActiveAttempts(workflowId: string, exceptAttemptId?: string): Promise<void>;

  /**
   * 终态（completed/failed/superseded）不可再变更（R4）。
   */
  markAttempt(
    attemptId: string,
    patch: { status: AttemptStatus },
  ): Promise<{ ok: true; attempt: GenerationAttempt } | { ok: false; reason: string }>;

  getAttempt(attemptId: string): Promise<GenerationAttempt | null>;

  /**
   * 原子：在 workflow 锁内确认 scope/状态/revision 且无 active attempt 后插入（R4）。
   */
  tryInsertActiveAttempt(
    workflowId: string,
    scope: ScopeKey,
    guard: { expectedContentRevision: number; requiredStatus: DrafterWorkflowStatus },
    attempt: GenerationAttempt,
  ): Promise<
    | { ok: true; attempt: GenerationAttempt }
    | { ok: false; reason: string; kind: "NOT_FOUND" | "SCOPE_MISMATCH" | "INVALID_STATE" | "REVISION_MISMATCH" | "GENERATION_IN_PROGRESS" | "ATTEMPT_ID_CONFLICT" }
  >;

  /** 原子：supersede active attempts + CAS 写回正文/revision（R4）。 */
  atomicHandwriteEdict(
    workflowId: string,
    scope: ScopeKey,
    guard: { expectedContentRevision: number; requiredStatus: DrafterWorkflowStatus },
    body: string,
  ): Promise<
    | { ok: true; row: DrafterWorkflowSnapshot }
    | { ok: false; reason: string; kind: "NOT_FOUND" | "SCOPE_MISMATCH" | "INVALID_STATE" | "REVISION_MISMATCH" }
  >;

  /** 原子：改派 + 清失效正文 + supersede attempts（#84 §4.3 / R3）。 */
  atomicReassignClearDraft(
    workflowId: string,
    scope: ScopeKey,
    guard: { expectedContentRevision: number; requiredStatus: DrafterWorkflowStatus },
    next: {
      drafterCharacterId: string;
      drafterAppointmentId: string | null;
      orgRevision: number;
    },
  ): Promise<
    | { ok: true; row: DrafterWorkflowSnapshot }
    | { ok: false; reason: string; kind: "NOT_FOUND" | "SCOPE_MISMATCH" | "INVALID_STATE" | "REVISION_MISMATCH" }
  >;

  /**
   * 原子：workflow CAS 写回成功后方可将 attempt 标 completed；失败则 attempt 保持 active（R4）。
   */
  atomicCommitModelGeneration(
    workflowId: string,
    scope: ScopeKey,
    input: {
      attemptId: string;
      expectedContentRevision: number;
      body: string;
    },
  ): Promise<
    | { ok: true; row: DrafterWorkflowSnapshot; attempt: GenerationAttempt }
    | {
        ok: false;
        reason: string;
        kind: "NOT_FOUND" | "SCOPE_MISMATCH" | "INVALID_STATE" | "REVISION_MISMATCH" | "ATTEMPT_STALE" | "ATTEMPT_NOT_ACTIVE";
      }
  >;

  /**
   * 原子：送审 CAS — 锁内复检 scope/status/revision/source/正文且无 active，再 awaiting_review（R5）。
   */
  atomicSubmitForReview(
    workflowId: string,
    scope: ScopeKey,
    guard: { expectedContentRevision: number; expectedSourceVersion: number; expectedOrgRevision: number },
  ): Promise<
    | { ok: true; row: DrafterWorkflowSnapshot }
    | {
        ok: false;
        reason: string;
        kind:
          | "NOT_FOUND"
          | "SCOPE_MISMATCH"
          | "INVALID_STATE"
          | "REVISION_MISMATCH"
          | "GENERATION_IN_PROGRESS";
      }
  >;

  /**
   * 原子：撤回 — 锁内复检 scope/status/revision 后 supersede + withdrawn；失败零写入（R6）。
   */
  atomicWithdraw(
    workflowId: string,
    scope: ScopeKey,
    guard: {
      expectedContentRevision: number;
      expectedOrgRevision: number;
      allowedStatuses: DrafterWorkflowStatus[];
    },
  ): Promise<
    | { ok: true; row: DrafterWorkflowSnapshot }
    | {
        ok: false;
        reason: string;
        kind: "NOT_FOUND" | "SCOPE_MISMATCH" | "INVALID_STATE" | "REVISION_MISMATCH";
      }
  >;

  /**
   * 单一 workflow 事务：锁内 fn + 异常时回滚 workflow/attempt 快照（R8）。
   * `authority` 与 workflow 行须在真实 PG 同一事务内锁定；事务 atomic 口 **同步** 复检+CAS（R9）。
   */
  runInWorkflowTransaction<T>(
    workflowId: string,
    scope: ScopeKey,
    authority: DrafterAuthorityPort,
    fn: (tx: DrafterWorkflowTransaction) => Promise<T>,
  ): Promise<T>;
};

export type DrafterWorkflowTransaction = {
  readWorkflow(): Promise<DrafterWorkflowSnapshot | null>;
  getActiveAttempt(): Promise<GenerationAttempt | null>;
  tryInsertActiveAttempt(
    guard: { expectedContentRevision: number; requiredStatus: DrafterWorkflowStatus },
    attempt: GenerationAttempt,
    auth: DrafterAtomicAuthorityBinding,
  ): Promise<
    | { ok: true; attempt: GenerationAttempt }
    | {
        ok: false;
        reason: string;
        kind:
          | "NOT_FOUND"
          | "SCOPE_MISMATCH"
          | "INVALID_STATE"
          | "REVISION_MISMATCH"
          | "GENERATION_IN_PROGRESS"
          | "ATTEMPT_ID_CONFLICT"
          | "AUTHORITY_DENIED";
      }
  >;
  atomicHandwriteEdict(
    guard: { expectedContentRevision: number; requiredStatus: DrafterWorkflowStatus },
    body: string,
    auth: DrafterAtomicAuthorityBinding,
  ): Promise<
    | { ok: true; row: DrafterWorkflowSnapshot }
    | {
        ok: false;
        reason: string;
        kind: "NOT_FOUND" | "SCOPE_MISMATCH" | "INVALID_STATE" | "REVISION_MISMATCH" | "AUTHORITY_DENIED";
      }
  >;
  atomicReassignClearDraft(
    guard: { expectedContentRevision: number; requiredStatus: DrafterWorkflowStatus },
    next: {
      drafterCharacterId: string;
      drafterAppointmentId: string | null;
      orgRevision: number;
    },
    auth: { operator: DrafterAtomicAuthorityBinding; newDrafter: DrafterAtomicAuthorityBinding },
  ): Promise<
    | { ok: true; row: DrafterWorkflowSnapshot }
    | {
        ok: false;
        reason: string;
        kind: "NOT_FOUND" | "SCOPE_MISMATCH" | "INVALID_STATE" | "REVISION_MISMATCH" | "AUTHORITY_DENIED";
      }
  >;
  atomicCommitModelGeneration(
    input: {
      attemptId: string;
      expectedContentRevision: number;
      body: string;
    },
    auth: DrafterAtomicAuthorityBinding,
  ): Promise<
    | { ok: true; row: DrafterWorkflowSnapshot; attempt: GenerationAttempt }
    | {
        ok: false;
        reason: string;
        kind:
          | "NOT_FOUND"
          | "SCOPE_MISMATCH"
          | "INVALID_STATE"
          | "REVISION_MISMATCH"
          | "ATTEMPT_STALE"
          | "ATTEMPT_NOT_ACTIVE"
          | "AUTHORITY_DENIED";
      }
  >;
  atomicSubmitForReview(
    guard: {
      expectedContentRevision: number;
      expectedSourceVersion: number;
      expectedOrgRevision: number;
    },
    auth: DrafterAtomicAuthorityBinding,
  ): Promise<
    | { ok: true; row: DrafterWorkflowSnapshot }
    | {
        ok: false;
        reason: string;
        kind:
          | "NOT_FOUND"
          | "SCOPE_MISMATCH"
          | "INVALID_STATE"
          | "REVISION_MISMATCH"
          | "GENERATION_IN_PROGRESS"
          | "AUTHORITY_DENIED";
      }
  >;
  atomicWithdraw(
    guard: {
      expectedContentRevision: number;
      expectedOrgRevision: number;
      allowedStatuses: DrafterWorkflowStatus[];
    },
    auth: DrafterAtomicAuthorityBinding,
  ): Promise<
    | { ok: true; row: DrafterWorkflowSnapshot }
    | {
        ok: false;
        reason: string;
        kind: "NOT_FOUND" | "SCOPE_MISMATCH" | "INVALID_STATE" | "REVISION_MISMATCH" | "AUTHORITY_DENIED";
      }
  >;
  atomicApproveAwaitingSeal(
    guard: { expectedContentRevision: number },
    auth: DrafterAtomicAuthorityBinding,
  ): Promise<
    | { ok: true; row: DrafterWorkflowSnapshot }
    | {
        ok: false;
        reason: string;
        kind: "NOT_FOUND" | "SCOPE_MISMATCH" | "INVALID_STATE" | "REVISION_MISMATCH" | "AUTHORITY_DENIED";
      }
  >;
};

export type DrafterCoreErrorCode =
  | "SCOPE_MISMATCH"
  | "INVALID_STATE"
  | "AUTHORITY_DENIED"
  | "REVISION_MISMATCH"
  | "ATTEMPT_STALE"
  | "ATTEMPT_NOT_ACTIVE"
  | "ATTEMPT_ID_CONFLICT"
  | "GENERATION_IN_PROGRESS"
  | "NOT_FOUND";

export type DrafterCoreResult<T> =
  | { ok: true; value: T }
  | { ok: false; errorCode: DrafterCoreErrorCode; message: string };
