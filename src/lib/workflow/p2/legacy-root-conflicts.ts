/**
 * T07-P2 legacy 同源组冲突（R18：真实 schema + executed_version）。
 */

export type LegacyWorkflowRow = {
  id: string;
  status: string;
  intentType?: string | null;
  parentWorkflowId?: string | null;
  createdAtMs?: number;
  executedVersion?: number | null;
};

const NON_TERMINAL = new Set([
  "draft",
  "awaiting_drafter",
  "awaiting_review",
  "awaiting_seal",
  "awaiting_dispatch",
  "awaiting_execution",
]);

const KNOWN_STATUS = new Set([
  ...NON_TERMINAL,
  "approved",
  "rejected",
  "withdrawn",
  "voided",
]);

function isNonTerminal(status: string): boolean {
  return NON_TERMINAL.has(status);
}

function isExecuted(row: LegacyWorkflowRow): boolean {
  return row.status === "approved" && row.executedVersion != null && row.executedVersion > 0;
}

function isApprovedNotExecuted(row: LegacyWorkflowRow): boolean {
  return row.status === "approved" && (row.executedVersion == null || row.executedVersion === 0);
}

function rowById(rows: LegacyWorkflowRow[], id: string | null | undefined): LegacyWorkflowRow | undefined {
  if (!id) return undefined;
  return rows.find((r) => r.id === id);
}

/** 合法归链：parent 存在、同 intent、前驱 rejected/withdrawn、时间序。 */
export function isValidRevisionParent(
  rows: LegacyWorkflowRow[],
  child: LegacyWorkflowRow,
  parentId: string,
): boolean {
  const parent = rowById(rows, parentId);
  if (!parent) return false;
  if (child.intentType != null && parent.intentType != null && child.intentType !== parent.intentType) {
    return false;
  }
  if (parent.status !== "rejected" && parent.status !== "withdrawn") return false;
  if (
    child.createdAtMs != null &&
    parent.createdAtMs != null &&
    child.createdAtMs < parent.createdAtMs
  ) {
    return false;
  }
  return true;
}

export function detectLegacyGroupConflict(rows: LegacyWorkflowRow[]): boolean {
  for (const r of rows) {
    if (!KNOWN_STATUS.has(r.status)) return true; // F9
    if (r.parentWorkflowId && !rowById(rows, r.parentWorkflowId)) return true; // F9
  }

  if (rows.length <= 1) return false;

  const nonTerminal = rows.filter((r) => isNonTerminal(r.status));
  if (nonTerminal.length >= 2) return true; // F1

  const hasVoided = rows.some((r) => r.status === "voided");
  if (hasVoided && nonTerminal.length >= 1) return true; // F10

  const approvedNE = rows.filter(isApprovedNotExecuted);
  const rejected = rows.filter((r) => r.status === "rejected");
  const withdrawn = rows.filter((r) => r.status === "withdrawn");
  const executed = rows.filter(isExecuted);

  if (approvedNE.length > 0 && rejected.length > 0) {
    const linked = rejected.some((rej) =>
      approvedNE.some((a) => isValidRevisionParent(rows, rej, a.id)),
    );
    if (!linked) return true; // F2
  }

  if (rejected.filter((r) => !r.parentWorkflowId).length >= 2) return true; // F3
  if (rejected.length >= 2) {
    const roots = rejected.filter((r) => !r.parentWorkflowId || !isValidRevisionParent(rows, r, r.parentWorkflowId));
    if (roots.length >= 2) return true;
  }

  if (executed.length > 0 && approvedNE.length > 0 && !hasVoided) return true; // F4

  if (approvedNE.length > 0 && nonTerminal.length >= 1) return true; // F6 always

  if (rejected.length > 0 && nonTerminal.length >= 1) {
    const draft = nonTerminal[0]!;
    if (!rejected.some((r) => isValidRevisionParent(rows, draft, r.id))) return true; // F7
  }

  if (withdrawn.length > 0 && nonTerminal.length >= 1) {
    const draft = nonTerminal[0]!;
    if (!withdrawn.some((w) => isValidRevisionParent(rows, draft, w.id))) return true; // F8
  }

  return false;
}

export function deriveLegacyRootState(rows: LegacyWorkflowRow[]): string {
  if (detectLegacyGroupConflict(rows)) return "conflict_frozen";
  if (rows.some((r) => r.status === "voided")) return "voided";
  if (rows.some(isExecuted)) return "executed";
  if (rows.some(isApprovedNotExecuted)) return "approved";
  if (rows.some((r) => r.status === "rejected")) return "rejected";
  if (rows.some((r) => r.status === "withdrawn")) return "withdrawn";
  const open = rows.filter((r) => isNonTerminal(r.status));
  if (open.length === 1) return "open";
  return "conflict_frozen";
}
