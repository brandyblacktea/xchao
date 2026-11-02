/**
 * T07-P2 legacy 同源组冲突（R18–R30）。
 */

export type LegacyWorkflowRow = {
  id: string;
  status: string;
  intentType?: string | null;
  parentWorkflowId?: string | null;
  createdAtMs?: number;
  executedVersion?: number | null;
  /** 非终态后继须显式继承证据（API/修订链）；parent ID alone 不足。 */
  inheritTrust?: "explicit_revision" | null;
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

/** 合法归链：实际 parent、同源 intent、严格时序、非终态须 inheritTrust。 */
export function isValidRevisionParent(
  rows: LegacyWorkflowRow[],
  child: LegacyWorkflowRow,
  parentId: string,
): boolean {
  if (child.parentWorkflowId !== parentId) return false;
  if (child.id === parentId) return false;
  const parent = rowById(rows, parentId);
  if (!parent) return false;
  if (!child.intentType || !parent.intentType || child.intentType !== parent.intentType) {
    return false;
  }
  if (child.createdAtMs == null || parent.createdAtMs == null) return false;
  if (child.createdAtMs <= parent.createdAtMs) return false;
  if (parent.status !== "rejected" && parent.status !== "withdrawn") return false;
  if (isNonTerminal(child.status) && child.inheritTrust !== "explicit_revision") {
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

/** 沿 parent _walk 至无 parent 的根，每步合法且根为 rejected/withdrawn。 */
function nonTerminalHasValidTerminalChain(rows: LegacyWorkflowRow[], draft: LegacyWorkflowRow): boolean {
  if (!draft.parentWorkflowId) return false;
  let cur: LegacyWorkflowRow = draft;
  const visited = new Set<string>();
  while (cur.parentWorkflowId) {
    if (visited.has(cur.id)) return false;
    visited.add(cur.id);
    if (!isValidRevisionParent(rows, cur, cur.parentWorkflowId)) return false;
    const next = rowById(rows, cur.parentWorkflowId);
    if (!next) return false;
    cur = next;
  }
  return cur.status === "rejected" || cur.status === "withdrawn";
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

  if (executed.length > 0 && nonTerminal.length >= 1) return true;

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

  if (nonTerminal.length >= 1 && (rejected.length > 0 || withdrawn.length > 0)) {
    for (const draft of nonTerminal) {
      if (!nonTerminalHasValidTerminalChain(rows, draft)) return true;
    }
  }

  return false;
}

/** 唯一活动后继：根 open，current 指向该非终态行。 */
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
