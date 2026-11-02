/**
 * T07-P2 legacy 同源组冲突检测（方案 §2.6 F1–F8）。
 * 纯函数：不读库。
 */

export type LegacyWorkflowRow = {
  id: string;
  status: string;
  intentType?: string | null;
  parentWorkflowId?: string | null;
  createdAtMs?: number;
};

const NON_TERMINAL = new Set([
  "draft",
  "awaiting_drafter",
  "awaiting_review",
  "awaiting_seal",
  "awaiting_dispatch",
  "awaiting_execution",
]);

const TERMINAL = new Set(["rejected", "withdrawn", "voided", "approved", "executed"]);

function isNonTerminal(status: string): boolean {
  return NON_TERMINAL.has(status);
}

function hasRevisionLink(child: LegacyWorkflowRow, parentId: string): boolean {
  return child.parentWorkflowId === parentId;
}

/** 是否命中 F1–F8；命中则应 conflict_frozen（voided priority 在 deriveRootState 单独处理）。 */
export function detectLegacyGroupConflict(rows: LegacyWorkflowRow[]): boolean {
  if (rows.length <= 1) return false;

  const nonTerminal = rows.filter((r) => isNonTerminal(r.status));
  if (nonTerminal.length >= 2) return true; // F1

  const approved = rows.filter((r) => r.status === "approved");
  const rejected = rows.filter((r) => r.status === "rejected");
  const withdrawn = rows.filter((r) => r.status === "withdrawn");
  if (approved.length > 0 && rejected.length > 0) {
    const linked = rejected.some((rej) =>
      approved.some((a) => hasRevisionLink(rej, a.id) || hasRevisionLink({ ...rej, parentWorkflowId: rej.parentWorkflowId }, a.id)),
    );
    if (!linked && !rejected.some((r) => r.parentWorkflowId)) return true; // F2
    if (rejected.filter((r) => !r.parentWorkflowId).length >= 2) return true; // F3 partial
  }

  if (rejected.filter((r) => !r.parentWorkflowId).length >= 2) return true; // F3

  const executed = rows.some((r) => r.status === "executed");
  if (executed && approved.length > 0 && !rows.some((r) => r.status === "voided")) return true; // F4

  if (approved.length > 0 && nonTerminal.length >= 1) {
    const draft = nonTerminal[0]!;
    if (!approved.some((a) => draft.parentWorkflowId === a.id)) return true; // F6
  }

  if (rejected.length > 0 && nonTerminal.length >= 1) {
    const draft = nonTerminal[0]!;
    if (!rejected.some((r) => draft.parentWorkflowId === r.id)) return true; // F7
  }

  if (withdrawn.length > 0 && nonTerminal.length >= 1) {
    const draft = nonTerminal[0]!;
    if (!withdrawn.some((w) => draft.parentWorkflowId === w.id)) return true; // F8
  }

  return false;
}

/** voided 优先；否则冲突 → frozen；否则 priority。 */
export function deriveLegacyRootState(rows: LegacyWorkflowRow[]): string {
  if (rows.some((r) => r.status === "voided")) return "voided";
  if (detectLegacyGroupConflict(rows)) return "conflict_frozen";
  if (rows.some((r) => r.status === "executed")) return "executed";
  if (rows.some((r) => r.status === "approved")) return "approved";
  if (rows.some((r) => r.status === "rejected")) return "rejected";
  if (rows.some((r) => r.status === "withdrawn")) return "withdrawn";
  const open = rows.filter((r) => isNonTerminal(r.status));
  if (open.length === 1) return "open";
  if (open.length > 1) return "conflict_frozen";
  return "conflict_frozen";
}
