/**
 * 内存假件：单进程串行，**非**真实事务/权限验证。
 */

import type {
  DrafterStorePort,
  DrafterWorkflowSnapshot,
  GenerationAttempt,
  ScopeKey,
} from "@/lib/workflow/p2-drafter-core/types";

export class InMemoryDrafterStore implements DrafterStorePort {
  private workflows = new Map<string, DrafterWorkflowSnapshot>();
  private attempts = new Map<string, GenerationAttempt>();

  seed(workflow: DrafterWorkflowSnapshot): void {
    this.workflows.set(workflow.workflowId, { ...workflow });
  }

  async getWorkflow(workflowId: string): Promise<DrafterWorkflowSnapshot | null> {
    const row = this.workflows.get(workflowId);
    return row ? { ...row } : null;
  }

  async updateWorkflow(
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
  ): Promise<{ ok: true; row: DrafterWorkflowSnapshot } | { ok: false; reason: string }> {
    const row = this.workflows.get(workflowId);
    if (!row) return { ok: false, reason: "NOT_FOUND" };
    if (row.userId !== scope.userId || row.saveId !== scope.saveId) {
      return { ok: false, reason: "SCOPE_MISMATCH" };
    }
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
  }

  async getActiveAttempt(workflowId: string): Promise<GenerationAttempt | null> {
    for (const a of this.attempts.values()) {
      if (a.workflowId === workflowId && a.status === "active") return { ...a };
    }
    return null;
  }

  async insertAttempt(attempt: GenerationAttempt): Promise<void> {
    this.attempts.set(attempt.attemptId, { ...attempt });
  }

  async supersedeActiveAttempts(workflowId: string, exceptAttemptId?: string): Promise<void> {
    for (const [id, a] of this.attempts) {
      if (a.workflowId === workflowId && a.status === "active" && id !== exceptAttemptId) {
        this.attempts.set(id, { ...a, status: "superseded" });
      }
    }
  }

  async markAttempt(
    attemptId: string,
    patch: { status: GenerationAttempt["status"] },
  ): Promise<{ ok: true; attempt: GenerationAttempt } | { ok: false; reason: string }> {
    const a = this.attempts.get(attemptId);
    if (!a) return { ok: false, reason: "NOT_FOUND" };
    const next = { ...a, ...patch };
    this.attempts.set(attemptId, next);
    return { ok: true, attempt: { ...next } };
  }

  async getAttempt(attemptId: string): Promise<GenerationAttempt | null> {
    const a = this.attempts.get(attemptId);
    return a ? { ...a } : null;
  }
}
