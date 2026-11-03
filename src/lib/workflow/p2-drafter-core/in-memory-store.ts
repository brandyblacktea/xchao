/**
 * 内存假件：进程内锁模拟原子边界，**非**真实 PostgreSQL 事务/权限验证。
 */

import type {
  DrafterAuthorityPort,
  DrafterAtomicAuthorityBinding,
  DrafterStorePort,
  DrafterWorkflowSnapshot,
  DrafterWorkflowStatus,
  DrafterWorkflowTransaction,
  GenerationAttempt,
  ScopeKey,
} from "@/lib/workflow/p2-drafter-core/types";
import {
  revalidateForAtomicWrite,
  validateActiveAttemptPortBinding,
  validateAtomicPortBinding,
  validateAtomicReassignPort,
} from "@/lib/workflow/p2-drafter-core/authority-grant";

function isTerminalAttemptStatus(status: GenerationAttempt["status"]): boolean {
  return status === "completed" || status === "failed" || status === "superseded";
}

export class InMemoryDrafterStore implements DrafterStorePort {
  private workflows = new Map<string, DrafterWorkflowSnapshot>();
  private attempts = new Map<string, GenerationAttempt>();
  private lockChain: Promise<void> = Promise.resolve();

  seed(workflow: DrafterWorkflowSnapshot): void {
    this.workflows.set(workflow.workflowId, { ...workflow });
  }

  private async withLock<T>(fn: () => Promise<T> | T): Promise<T> {
    let release!: () => void;
    const gate = new Promise<void>((r) => {
      release = r;
    });
    const prev = this.lockChain;
    this.lockChain = prev.then(() => gate);
    await prev;
    try {
      return await fn();
    } finally {
      release();
    }
  }

  private loadWorkflow(workflowId: string, scope: ScopeKey):
    | { ok: true; row: DrafterWorkflowSnapshot }
    | { ok: false; kind: "NOT_FOUND" | "SCOPE_MISMATCH"; reason: string } {
    const row = this.workflows.get(workflowId);
    if (!row) return { ok: false, kind: "NOT_FOUND", reason: "NOT_FOUND" };
    if (row.userId !== scope.userId || row.saveId !== scope.saveId) {
      return { ok: false, kind: "SCOPE_MISMATCH", reason: "SCOPE_MISMATCH" };
    }
    return { ok: true, row };
  }

  async getWorkflow(workflowId: string): Promise<DrafterWorkflowSnapshot | null> {
    const row = this.workflows.get(workflowId);
    return row ? { ...row } : null;
  }

  async updateWorkflow(
    workflowId: string,
    scope: ScopeKey,
    patch: Parameters<DrafterStorePort["updateWorkflow"]>[2],
  ): Promise<{ ok: true; row: DrafterWorkflowSnapshot } | { ok: false; reason: string }> {
    return this.withLock(() => {
      const loaded = this.loadWorkflow(workflowId, scope);
      if (!loaded.ok) return { ok: false, reason: loaded.reason };
      const row = loaded.row;
      if (row.contentRevision !== patch.expectedContentRevision) {
        return { ok: false, reason: "REVISION_MISMATCH" };
      }
      const { expectedContentRevision: _, ...rest } = patch;
      const nextRev = rest.contentRevision ?? row.contentRevision + 1;
      const next: DrafterWorkflowSnapshot = {
        ...row,
        ...rest,
        contentRevision: nextRev,
      };
      this.workflows.set(workflowId, next);
      return { ok: true, row: { ...next } };
    });
  }

  async getActiveAttempt(workflowId: string): Promise<GenerationAttempt | null> {
    for (const a of this.attempts.values()) {
      if (a.workflowId === workflowId && a.status === "active") return { ...a };
    }
    return null;
  }

  async insertAttempt(
    attempt: GenerationAttempt,
  ): Promise<{ ok: true } | { ok: false; reason: string }> {
    return this.withLock(() => {
      if (this.attempts.has(attempt.attemptId)) {
        return { ok: false, reason: "ATTEMPT_ID_CONFLICT" };
      }
      this.attempts.set(attempt.attemptId, { ...attempt });
      return { ok: true };
    });
  }

  private supersedeActiveAttemptsUnlocked(workflowId: string, exceptAttemptId?: string): void {
    for (const [id, a] of this.attempts) {
      if (a.workflowId === workflowId && a.status === "active" && id !== exceptAttemptId) {
        this.attempts.set(id, { ...a, status: "superseded" });
      }
    }
  }

  async supersedeActiveAttempts(workflowId: string, exceptAttemptId?: string): Promise<void> {
    await this.withLock(() => {
      this.supersedeActiveAttemptsUnlocked(workflowId, exceptAttemptId);
    });
  }

  async markAttempt(
    attemptId: string,
    patch: { status: GenerationAttempt["status"] },
  ): Promise<{ ok: true; attempt: GenerationAttempt } | { ok: false; reason: string }> {
    return this.withLock(() => {
      const a = this.attempts.get(attemptId);
      if (!a) return { ok: false, reason: "NOT_FOUND" };
      if (isTerminalAttemptStatus(a.status)) {
        return { ok: false, reason: "ATTEMPT_TERMINAL" };
      }
      if (a.status !== "active" && patch.status === "completed") {
        return { ok: false, reason: "ATTEMPT_NOT_ACTIVE" };
      }
      const next = { ...a, ...patch };
      this.attempts.set(attemptId, next);
      return { ok: true, attempt: { ...next } };
    });
  }

  async getAttempt(attemptId: string): Promise<GenerationAttempt | null> {
    const a = this.attempts.get(attemptId);
    return a ? { ...a } : null;
  }

  async tryInsertActiveAttempt(
    workflowId: string,
    scope: ScopeKey,
    guard: { expectedContentRevision: number; requiredStatus: DrafterWorkflowStatus },
    attempt: GenerationAttempt,
  ): Promise<
    | { ok: true; attempt: GenerationAttempt }
    | {
        ok: false;
        reason: string;
        kind: "NOT_FOUND" | "SCOPE_MISMATCH" | "INVALID_STATE" | "REVISION_MISMATCH" | "GENERATION_IN_PROGRESS" | "ATTEMPT_ID_CONFLICT";
      }
  > {
    return this.withLock(() => {
      const loaded = this.loadWorkflow(workflowId, scope);
      if (!loaded.ok) return { ok: false, reason: loaded.reason, kind: loaded.kind };
      const row = loaded.row;
      if (row.status !== guard.requiredStatus) {
        return { ok: false, reason: "INVALID_STATE", kind: "INVALID_STATE" };
      }
      if (row.contentRevision !== guard.expectedContentRevision) {
        return { ok: false, reason: "REVISION_MISMATCH", kind: "REVISION_MISMATCH" };
      }
      for (const a of this.attempts.values()) {
        if (a.workflowId === workflowId && a.status === "active") {
          return { ok: false, reason: "GENERATION_IN_PROGRESS", kind: "GENERATION_IN_PROGRESS" };
        }
      }
      if (this.attempts.has(attempt.attemptId)) {
        return { ok: false, reason: "ATTEMPT_ID_CONFLICT", kind: "ATTEMPT_ID_CONFLICT" };
      }
      this.attempts.set(attempt.attemptId, { ...attempt });
      return { ok: true, attempt: { ...attempt } };
    });
  }

  async atomicHandwriteEdict(
    workflowId: string,
    scope: ScopeKey,
    guard: { expectedContentRevision: number; requiredStatus: DrafterWorkflowStatus },
    body: string,
  ): Promise<
    | { ok: true; row: DrafterWorkflowSnapshot }
    | { ok: false; reason: string; kind: "NOT_FOUND" | "SCOPE_MISMATCH" | "INVALID_STATE" | "REVISION_MISMATCH" }
  > {
    return this.withLock(() => {
      const loaded = this.loadWorkflow(workflowId, scope);
      if (!loaded.ok) return { ok: false, reason: loaded.reason, kind: loaded.kind };
      const row = loaded.row;
      if (row.status !== guard.requiredStatus) {
        return { ok: false, reason: "INVALID_STATE", kind: "INVALID_STATE" };
      }
      if (row.contentRevision !== guard.expectedContentRevision) {
        return { ok: false, reason: "REVISION_MISMATCH", kind: "REVISION_MISMATCH" };
      }
      this.supersedeActiveAttemptsUnlocked(workflowId);
      const next: DrafterWorkflowSnapshot = {
        ...row,
        edictBody: body,
        contentRevision: row.contentRevision + 1,
      };
      this.workflows.set(workflowId, next);
      return { ok: true, row: { ...next } };
    });
  }

  async atomicReassignClearDraft(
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
  > {
    return this.withLock(() => {
      const loaded = this.loadWorkflow(workflowId, scope);
      if (!loaded.ok) return { ok: false, reason: loaded.reason, kind: loaded.kind };
      const row = loaded.row;
      if (row.status !== guard.requiredStatus) {
        return { ok: false, reason: "INVALID_STATE", kind: "INVALID_STATE" };
      }
      if (row.contentRevision !== guard.expectedContentRevision) {
        return { ok: false, reason: "REVISION_MISMATCH", kind: "REVISION_MISMATCH" };
      }
      this.supersedeActiveAttemptsUnlocked(workflowId);
      const updated: DrafterWorkflowSnapshot = {
        ...row,
        drafterCharacterId: next.drafterCharacterId,
        drafterAppointmentId: next.drafterAppointmentId,
        orgRevision: next.orgRevision,
        edictBody: null,
        contentRevision: row.contentRevision + 1,
      };
      this.workflows.set(workflowId, updated);
      return { ok: true, row: { ...updated } };
    });
  }

  private getActiveAttemptUnlocked(workflowId: string): GenerationAttempt | null {
    for (const a of this.attempts.values()) {
      if (a.workflowId === workflowId && a.status === "active") return a;
    }
    return null;
  }

  private atomicSubmitForReviewUnlocked(
    workflowId: string,
    scope: ScopeKey,
    guard: { expectedContentRevision: number; expectedSourceVersion: number; expectedOrgRevision: number },
  ):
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
      } {
    const loaded = this.loadWorkflow(workflowId, scope);
    if (!loaded.ok) return { ok: false, reason: loaded.reason, kind: loaded.kind };
    const row = loaded.row;
    if (row.status !== "awaiting_drafter") {
      return { ok: false, reason: "INVALID_STATE", kind: "INVALID_STATE" };
    }
    if (row.contentRevision !== guard.expectedContentRevision) {
      return { ok: false, reason: "REVISION_MISMATCH", kind: "REVISION_MISMATCH" };
    }
    if (row.sourceVersion !== guard.expectedSourceVersion) {
      return { ok: false, reason: "REVISION_MISMATCH", kind: "REVISION_MISMATCH" };
    }
    if (row.orgRevision !== guard.expectedOrgRevision) {
      return { ok: false, reason: "REVISION_MISMATCH", kind: "REVISION_MISMATCH" };
    }
    if (!row.edictBody?.trim()) {
      return { ok: false, reason: "INVALID_STATE", kind: "INVALID_STATE" };
    }
    if (this.getActiveAttemptUnlocked(workflowId)) {
      return { ok: false, reason: "GENERATION_IN_PROGRESS", kind: "GENERATION_IN_PROGRESS" };
    }
    const next: DrafterWorkflowSnapshot = {
      ...row,
      status: "awaiting_review",
      contentRevision: row.contentRevision + 1,
    };
    this.workflows.set(workflowId, next);
    return { ok: true, row: { ...next } };
  }

  private atomicWithdrawUnlocked(
    workflowId: string,
    scope: ScopeKey,
    guard: { expectedContentRevision: number; expectedOrgRevision: number; allowedStatuses: DrafterWorkflowStatus[] },
  ):
    | { ok: true; row: DrafterWorkflowSnapshot }
    | {
        ok: false;
        reason: string;
        kind: "NOT_FOUND" | "SCOPE_MISMATCH" | "INVALID_STATE" | "REVISION_MISMATCH";
      } {
    const loaded = this.loadWorkflow(workflowId, scope);
    if (!loaded.ok) return { ok: false, reason: loaded.reason, kind: loaded.kind };
    const row = loaded.row;
    if (!guard.allowedStatuses.includes(row.status)) {
      return { ok: false, reason: "INVALID_STATE", kind: "INVALID_STATE" };
    }
    if (row.contentRevision !== guard.expectedContentRevision) {
      return { ok: false, reason: "REVISION_MISMATCH", kind: "REVISION_MISMATCH" };
    }
    if (row.orgRevision !== guard.expectedOrgRevision) {
      return { ok: false, reason: "REVISION_MISMATCH", kind: "REVISION_MISMATCH" };
    }
    this.supersedeActiveAttemptsUnlocked(workflowId);
    const next: DrafterWorkflowSnapshot = {
      ...row,
      status: "withdrawn",
      contentRevision: row.contentRevision + 1,
    };
    this.workflows.set(workflowId, next);
    return { ok: true, row: { ...next } };
  }

  private atomicApproveAwaitingSealUnlocked(
    workflowId: string,
    scope: ScopeKey,
    guard: { expectedContentRevision: number },
  ):
    | { ok: true; row: DrafterWorkflowSnapshot }
    | { ok: false; reason: string; kind: "NOT_FOUND" | "SCOPE_MISMATCH" | "INVALID_STATE" | "REVISION_MISMATCH" } {
    const loaded = this.loadWorkflow(workflowId, scope);
    if (!loaded.ok) return { ok: false, reason: loaded.reason, kind: loaded.kind };
    const row = loaded.row;
    if (row.status !== "awaiting_review") {
      return { ok: false, reason: "INVALID_STATE", kind: "INVALID_STATE" };
    }
    if (row.contentRevision !== guard.expectedContentRevision) {
      return { ok: false, reason: "REVISION_MISMATCH", kind: "REVISION_MISMATCH" };
    }
    const next: DrafterWorkflowSnapshot = {
      ...row,
      status: "awaiting_seal",
      contentRevision: row.contentRevision + 1,
    };
    this.workflows.set(workflowId, next);
    return { ok: true, row: { ...next } };
  }

  /** R14：事务回滚须恢复全局 attempts，不能只恢复当前 workflowId（跨端口写入泄漏）。 */
  private captureTransactionSnapshot(workflowId: string): {
    workflow: DrafterWorkflowSnapshot | null;
    allAttempts: Map<string, GenerationAttempt>;
  } {
    const wf = this.workflows.get(workflowId);
    const allAttempts = new Map<string, GenerationAttempt>();
    for (const [id, a] of this.attempts) {
      allAttempts.set(id, { ...a });
    }
    return { workflow: wf ? { ...wf } : null, allAttempts };
  }

  private restoreTransactionSnapshot(
    workflowId: string,
    snap: { workflow: DrafterWorkflowSnapshot | null; allAttempts: Map<string, GenerationAttempt> },
  ): void {
    if (snap.workflow) this.workflows.set(workflowId, { ...snap.workflow });
    else this.workflows.delete(workflowId);
    this.attempts.clear();
    for (const [id, a] of snap.allAttempts) {
      this.attempts.set(id, { ...a });
    }
  }

  async atomicSubmitForReview(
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
  > {
    return this.withLock(() => this.atomicSubmitForReviewUnlocked(workflowId, scope, guard));
  }

  async atomicWithdraw(
    workflowId: string,
    scope: ScopeKey,
    guard: { expectedContentRevision: number; expectedOrgRevision: number; allowedStatuses: DrafterWorkflowStatus[] },
  ): Promise<
    | { ok: true; row: DrafterWorkflowSnapshot }
    | {
        ok: false;
        reason: string;
        kind: "NOT_FOUND" | "SCOPE_MISMATCH" | "INVALID_STATE" | "REVISION_MISMATCH";
      }
  > {
    return this.withLock(() => this.atomicWithdrawUnlocked(workflowId, scope, guard));
  }

  async runInWorkflowTransaction<T>(
    workflowId: string,
    scope: ScopeKey,
    authority: DrafterAuthorityPort,
    fn: (tx: DrafterWorkflowTransaction) => Promise<T>,
  ): Promise<T> {
    return this.withLock(async () => {
      const snapshot = this.captureTransactionSnapshot(workflowId);
      const store = this;
      try {
        const tx: DrafterWorkflowTransaction = {
          async readWorkflow() {
            const loaded = store.loadWorkflow(workflowId, scope);
            return loaded.ok ? { ...loaded.row } : null;
          },
          async getActiveAttempt() {
            const a = store.getActiveAttemptUnlocked(workflowId);
            return a ? { ...a } : null;
          },
          async tryInsertActiveAttempt(guard, attempt, auth) {
            const loaded = store.loadWorkflow(workflowId, scope);
            if (!loaded.ok) return { ok: false, reason: loaded.reason, kind: loaded.kind };
            const attemptPrep = validateActiveAttemptPortBinding(loaded.row, scope, guard, attempt, auth);
            if (!attemptPrep.ok) return attemptPrep;
            const rev = revalidateForAtomicWrite(authority, auth, scope, loaded.row, "draft_edict");
            if (!rev.ok) return rev;
            return store.tryInsertActiveAttemptUnlocked(workflowId, scope, guard, attemptPrep.attempt);
          },
          async atomicHandwriteEdict(guard, body, auth) {
            const loaded = store.loadWorkflow(workflowId, scope);
            if (!loaded.ok) return { ok: false, reason: loaded.reason, kind: loaded.kind };
            const prep = validateAtomicPortBinding(loaded.row, scope, auth, {
              expectedContentRevision: guard.expectedContentRevision,
              expectedOrgRevision: auth.bound.orgRevision,
            });
            if (!prep.ok) return prep;
            const rev = revalidateForAtomicWrite(authority, auth, scope, loaded.row, "handwrite");
            if (!rev.ok) return rev;
            return store.atomicHandwriteEdictUnlocked(workflowId, scope, guard, body);
          },
          async atomicReassignClearDraft(guard, next, auth) {
            const loaded = store.loadWorkflow(workflowId, scope);
            if (!loaded.ok) return { ok: false, reason: loaded.reason, kind: loaded.kind };
            const prep = validateAtomicReassignPort(loaded.row, scope, guard, next, auth.operator, auth.newDrafter);
            if (!prep.ok) return prep;
            const opRev = revalidateForAtomicWrite(authority, auth.operator, scope, loaded.row, "reassign");
            if (!opRev.ok) return opRev;
            const ndRev = revalidateForAtomicWrite(authority, auth.newDrafter, scope, loaded.row, "draft_edict");
            if (!ndRev.ok) return ndRev;
            return store.atomicReassignClearDraftUnlocked(workflowId, scope, guard, next);
          },
          async atomicCommitModelGeneration(input, auth) {
            const loaded = store.loadWorkflow(workflowId, scope);
            if (!loaded.ok) return { ok: false, reason: loaded.reason, kind: loaded.kind };
            const prep = validateAtomicPortBinding(loaded.row, scope, auth, {
              expectedContentRevision: input.expectedContentRevision,
              expectedOrgRevision: auth.bound.orgRevision,
            });
            if (!prep.ok) return prep;
            const rev = revalidateForAtomicWrite(authority, auth, scope, loaded.row, "draft_edict");
            if (!rev.ok) return rev;
            return store.atomicCommitModelGenerationUnlocked(workflowId, scope, input);
          },
          async atomicSubmitForReview(guard, auth) {
            const loaded = store.loadWorkflow(workflowId, scope);
            if (!loaded.ok) return { ok: false, reason: loaded.reason, kind: loaded.kind };
            const prep = validateAtomicPortBinding(loaded.row, scope, auth, guard, { requireSourceVersion: true });
            if (!prep.ok) return prep;
            const rev = revalidateForAtomicWrite(authority, auth, scope, loaded.row, "submit_review");
            if (!rev.ok) return rev;
            return store.atomicSubmitForReviewUnlocked(workflowId, scope, guard);
          },
          async atomicWithdraw(guard, auth) {
            const loaded = store.loadWorkflow(workflowId, scope);
            if (!loaded.ok) return { ok: false, reason: loaded.reason, kind: loaded.kind };
            const prep = validateAtomicPortBinding(loaded.row, scope, auth, {
              expectedContentRevision: guard.expectedContentRevision,
              expectedOrgRevision: guard.expectedOrgRevision,
            });
            if (!prep.ok) return prep;
            const rev = revalidateForAtomicWrite(authority, auth, scope, loaded.row, "withdraw");
            if (!rev.ok) return rev;
            return store.atomicWithdrawUnlocked(workflowId, scope, guard);
          },
          async atomicApproveAwaitingSeal(guard, auth) {
            const loaded = store.loadWorkflow(workflowId, scope);
            if (!loaded.ok) return { ok: false, reason: loaded.reason, kind: loaded.kind };
            const prep = validateAtomicPortBinding(loaded.row, scope, auth, guard);
            if (!prep.ok) return prep;
            const rev = revalidateForAtomicWrite(authority, auth, scope, loaded.row, "approve_review");
            if (!rev.ok) return rev;
            return store.atomicApproveAwaitingSealUnlocked(workflowId, scope, guard);
          },
        };
        return await fn(tx);
      } catch (e) {
        this.restoreTransactionSnapshot(workflowId, snapshot);
        throw e;
      }
    });
  }

  private tryInsertActiveAttemptUnlocked(
    workflowId: string,
    scope: ScopeKey,
    guard: { expectedContentRevision: number; requiredStatus: DrafterWorkflowStatus },
    attempt: GenerationAttempt,
  ):
    | { ok: true; attempt: GenerationAttempt }
    | {
        ok: false;
        reason: string;
        kind: "NOT_FOUND" | "SCOPE_MISMATCH" | "INVALID_STATE" | "REVISION_MISMATCH" | "GENERATION_IN_PROGRESS" | "ATTEMPT_ID_CONFLICT";
      } {
    const loaded = this.loadWorkflow(workflowId, scope);
    if (!loaded.ok) return { ok: false, reason: loaded.reason, kind: loaded.kind };
    const row = loaded.row;
    if (attempt.workflowId !== workflowId) {
      return { ok: false, reason: "attempt workflow 与端口不一致", kind: "SCOPE_MISMATCH" };
    }
    if (row.status !== guard.requiredStatus) {
      return { ok: false, reason: "INVALID_STATE", kind: "INVALID_STATE" };
    }
    if (row.contentRevision !== guard.expectedContentRevision) {
      return { ok: false, reason: "REVISION_MISMATCH", kind: "REVISION_MISMATCH" };
    }
    for (const a of this.attempts.values()) {
      if (a.workflowId === workflowId && a.status === "active") {
        return { ok: false, reason: "GENERATION_IN_PROGRESS", kind: "GENERATION_IN_PROGRESS" };
      }
    }
    if (this.attempts.has(attempt.attemptId)) {
      return { ok: false, reason: "ATTEMPT_ID_CONFLICT", kind: "ATTEMPT_ID_CONFLICT" };
    }
    this.attempts.set(attempt.attemptId, { ...attempt });
    return { ok: true, attempt: { ...attempt } };
  }

  private atomicHandwriteEdictUnlocked(
    workflowId: string,
    scope: ScopeKey,
    guard: { expectedContentRevision: number; requiredStatus: DrafterWorkflowStatus },
    body: string,
  ):
    | { ok: true; row: DrafterWorkflowSnapshot }
    | { ok: false; reason: string; kind: "NOT_FOUND" | "SCOPE_MISMATCH" | "INVALID_STATE" | "REVISION_MISMATCH" } {
    const loaded = this.loadWorkflow(workflowId, scope);
    if (!loaded.ok) return { ok: false, reason: loaded.reason, kind: loaded.kind };
    const row = loaded.row;
    if (row.status !== guard.requiredStatus) {
      return { ok: false, reason: "INVALID_STATE", kind: "INVALID_STATE" };
    }
    if (row.contentRevision !== guard.expectedContentRevision) {
      return { ok: false, reason: "REVISION_MISMATCH", kind: "REVISION_MISMATCH" };
    }
    this.supersedeActiveAttemptsUnlocked(workflowId);
    const next: DrafterWorkflowSnapshot = {
      ...row,
      edictBody: body,
      contentRevision: row.contentRevision + 1,
    };
    this.workflows.set(workflowId, next);
    return { ok: true, row: { ...next } };
  }

  private atomicReassignClearDraftUnlocked(
    workflowId: string,
    scope: ScopeKey,
    guard: { expectedContentRevision: number; requiredStatus: DrafterWorkflowStatus },
    next: {
      drafterCharacterId: string;
      drafterAppointmentId: string | null;
      orgRevision: number;
    },
  ):
    | { ok: true; row: DrafterWorkflowSnapshot }
    | { ok: false; reason: string; kind: "NOT_FOUND" | "SCOPE_MISMATCH" | "INVALID_STATE" | "REVISION_MISMATCH" } {
    const loaded = this.loadWorkflow(workflowId, scope);
    if (!loaded.ok) return { ok: false, reason: loaded.reason, kind: loaded.kind };
    const row = loaded.row;
    if (row.status !== guard.requiredStatus) {
      return { ok: false, reason: "INVALID_STATE", kind: "INVALID_STATE" };
    }
    if (row.contentRevision !== guard.expectedContentRevision) {
      return { ok: false, reason: "REVISION_MISMATCH", kind: "REVISION_MISMATCH" };
    }
    this.supersedeActiveAttemptsUnlocked(workflowId);
    const updated: DrafterWorkflowSnapshot = {
      ...row,
      drafterCharacterId: next.drafterCharacterId,
      drafterAppointmentId: next.drafterAppointmentId,
      orgRevision: next.orgRevision,
      edictBody: null,
      contentRevision: row.contentRevision + 1,
    };
    this.workflows.set(workflowId, updated);
    return { ok: true, row: { ...updated } };
  }

  private atomicCommitModelGenerationUnlocked(
    workflowId: string,
    scope: ScopeKey,
    input: { attemptId: string; expectedContentRevision: number; body: string },
  ):
    | { ok: true; row: DrafterWorkflowSnapshot; attempt: GenerationAttempt }
    | {
        ok: false;
        reason: string;
        kind: "NOT_FOUND" | "SCOPE_MISMATCH" | "INVALID_STATE" | "REVISION_MISMATCH" | "ATTEMPT_STALE" | "ATTEMPT_NOT_ACTIVE";
      } {
    const loaded = this.loadWorkflow(workflowId, scope);
    if (!loaded.ok) return { ok: false, reason: loaded.reason, kind: loaded.kind };
    const row = loaded.row;
    if (row.status !== "awaiting_drafter") {
      return { ok: false, reason: "INVALID_STATE", kind: "INVALID_STATE" };
    }
    const attempt = this.attempts.get(input.attemptId);
    if (!attempt || attempt.workflowId !== workflowId) {
      return { ok: false, reason: "ATTEMPT_STALE", kind: "ATTEMPT_STALE" };
    }
    if (attempt.status !== "active") {
      return { ok: false, reason: "ATTEMPT_STALE", kind: "ATTEMPT_STALE" };
    }
    if (row.contentRevision !== input.expectedContentRevision) {
      return { ok: false, reason: "REVISION_MISMATCH", kind: "REVISION_MISMATCH" };
    }
    if (
      attempt.baseContentRevision !== row.contentRevision ||
      attempt.baseOrgRevision !== row.orgRevision ||
      attempt.baseSourceVersion !== row.sourceVersion
    ) {
      return { ok: false, reason: "ATTEMPT_STALE", kind: "ATTEMPT_STALE" };
    }
    const nextRow: DrafterWorkflowSnapshot = {
      ...row,
      edictBody: input.body,
      contentRevision: row.contentRevision + 1,
    };
    this.workflows.set(workflowId, nextRow);
    const completed = { ...attempt, status: "completed" as const };
    this.attempts.set(input.attemptId, completed);
    return { ok: true, row: { ...nextRow }, attempt: { ...completed } };
  }

  async atomicCommitModelGeneration(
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
  > {
    return this.withLock(() => this.atomicCommitModelGenerationUnlocked(workflowId, scope, input));
  }
}
