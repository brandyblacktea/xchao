/**
 * T07-P2 legacy 同源组冲突（R18/R21/R26）。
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

export function isInvalidExecutedVersionMarker(row: LegacyWorkflowRow): boolean {
  if (row.status !== "approved" || row.executedVersion == null) return false;
  if (!Number.isInteger(row.executedVersion)) return true;
  return row.executedVersion < 0;
}

export function isExecuted(row: LegacyWorkflowRow): boolean {
  return (
    row.status === "approved" &&
    row.executedVersion != null &&
    Number.isInteger(row.executedVersion) &&
    row.executedVersion >= 0 &&
    !isInvalidExecutedVersionMarker(row)
  );
}

function isApprovedNotExecuted(row: LegacyWorkflowRow): boolean {
  return row.status === "approved" && row.executedVersion == null;
}

function rowById(rows: LegacyWorkflowRow[], id: string | null | undefined): LegacyWorkflowRow | undefined {
  if (!id) return undefined;
  return rows.find((r) => r.id === id);
}

/** 合法归链：实际 parent 一致、同 intent、前驱 rejected/withdrawn、子时间严格更晚。 */
export function isValidRevisionParent(
  rows: LegacyWorkflowRow[],
  child: LegacyWorkflowRow,
  parentId: string,
): boolean {
  if (child.parentWorkflowId !== parentId) return false;
  if (child.id === parentId) return false;
  const parent = rowById(rows, parentId);
  if (!parent) return false;
  if (child.intentType != null && parent.intentType != null && child.intentType !== parent.intentType) {
    return false;
  }
  if (parent.status !== "rejected" && parent.status !== "withdrawn") return false;
  if (
    child.createdAtMs != null &&
    parent.createdAtMs != null &&
    child.createdAtMs <= parent.createdAtMs
  ) {
    return false;
  }
  return true;
}

function hasCycle(rows: LegacyWorkflowRow[]): boolean {
  const byId = new Map(rows.map((r) => [r.id, r]));
  for (const start of rows) {
    const seen = new Set<string>();
    let cur: LegacyWorkflowRow | undefined = start;
    while (cur?.parentWorkflowId) {
      if (cur.parentWorkflowId === cur.id) return true;
      if (seen.has(cur.id)) return true;
      seen.add(cur.id);
      cur = byId.get(cur.parentWorkflowId);
      if (!cur) break;
    }
  }
  return false;
}

/** 每条 parent 链逐行验证（非仅存在/无环）。 */
function validateParentLinks(rows: LegacyWorkflowRow[]): boolean {
  for (const r of rows) {
    if (!KNOWN_STATUS.has(r.status)) return false;
    if (!r.parentWorkflowId) continue;
    if (r.parentWorkflowId === r.id) return false;
    if (!rowById(rows, r.parentWorkflowId)) return false;
    if (!isValidRevisionParent(rows, r, r.parentWorkflowId)) return false;
  }
  return !hasCycle(rows);
}

function nonTerminalHasRevisionParent(
  rows: LegacyWorkflowRow[],
  draft: LegacyWorkflowRow,
  terminalRows: LegacyWorkflowRow[],
): boolean {
  const parentId = draft.parentWorkflowId;
  if (!parentId) return false;
  if (!terminalRows.some((t) => t.id === parentId)) return false;
  return isValidRevisionParent(rows, draft, parentId);
}

export function detectLegacyGroupConflict(rows: LegacyWorkflowRow[]): boolean {
  if (!validateParentLinks(rows)) return true;

  for (const r of rows) {
    if (isInvalidExecutedVersionMarker(r)) return true;
  }

  if (rows.length <= 1) return false;

  const nonTerminal = rows.filter((r) => isNonTerminal(r.status));
  if (nonTerminal.length >= 2) return true;

  const hasVoided = rows.some((r) => r.status === "voided");
  if (hasVoided && nonTerminal.length >= 1) return true;

  const approvedNE = rows.filter(isApprovedNotExecuted);
  const rejected = rows.filter((r) => r.status === "rejected");
  const withdrawn = rows.filter((r) => r.status === "withdrawn");
  const executed = rows.filter(isExecuted);

  if (approvedNE.length > 0 && rejected.length > 0) {
    const linked = rejected.some((rej) =>
      approvedNE.some((a) => isValidRevisionParent(rows, rej, a.id)),
    );
    if (!linked) return true;
  }

  if (rejected.filter((r) => !r.parentWorkflowId).length >= 2) return true;
  if (rejected.length >= 2) {
    const roots = rejected.filter(
      (r) => !r.parentWorkflowId || !isValidRevisionParent(rows, r, r.parentWorkflowId),
    );
    if (roots.length >= 2) return true;
  }

  if (executed.length > 0 && approvedNE.length > 0 && !hasVoided) return true;

  if (approvedNE.length > 0 && nonTerminal.length >= 1) return true;

  if (rejected.length > 0 && nonTerminal.length >= 1) {
    for (const draft of nonTerminal) {
      if (!nonTerminalHasRevisionParent(rows, draft, rejected)) return true;
    }
  }

  if (withdrawn.length > 0 && nonTerminal.length >= 1) {
    for (const draft of nonTerminal) {
      if (!nonTerminalHasRevisionParent(rows, draft, withdrawn)) return true;
    }
  }

  return false;
}

/** 唯一活动后继：根 open，current 指向该非终态行（R26）。 */
export function deriveLegacyCurrentWorkflowId(rows: LegacyWorkflowRow[]): string | null {
  if (detectLegacyGroupConflict(rows)) return null;
  const open = rows.filter((r) => isNonTerminal(r.status));
  if (open.length === 1) return open[0]!.id;
  return null;
}

export function deriveLegacyRootState(rows: LegacyWorkflowRow[]): string {
  if (detectLegacyGroupConflict(rows)) return "conflict_frozen";
  if (rows.some((r) => r.status === "voided")) return "voided";
  if (rows.some(isExecuted)) return "executed";
  if (rows.some(isApprovedNotExecuted)) return "approved";
  const open = rows.filter((r) => isNonTerminal(r.status));
  if (open.length === 1) return "open";
  if (rows.some((r) => r.status === "rejected")) return "rejected";
  if (rows.some((r) => r.status === "withdrawn")) return "withdrawn";
  return "conflict_frozen";
}
