/**
 * T07-P2 legacy 同源组冲突（R18–R34）。
 */

export type LegacyWorkflowRow = {
  id: string;
  status: string;
  intentType?: string | null;
  parentWorkflowId?: string | null;
  createdAtMs?: number;
  executedVersion?: number | null;
  /** 修订链每条边须服务端锁内派生的可信继承证据；客户端字面 alone 不足。 */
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

function isStrictTimeMs(value: number | null | undefined): value is number {
  return typeof value === "number" && Number.isFinite(value);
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

export function isMeaningfulIntent(value: string | null | undefined): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

/** 合法归链：实际 parent、intent、严格有限时间、每条边 inheritTrust。 */
export function isValidRevisionParent(
  rows: LegacyWorkflowRow[],
  child: LegacyWorkflowRow,
  parentId: string,
): boolean {
  if (child.parentWorkflowId !== parentId) return false;
  if (child.id === parentId) return false;
  const parent = rowById(rows, parentId);
  if (!parent) return false;
  if (
    !isMeaningfulIntent(child.intentType) ||
    !isMeaningfulIntent(parent.intentType) ||
    child.intentType !== parent.intentType
  ) {
    return false;
  }
  if (!isStrictTimeMs(child.createdAtMs) || !isStrictTimeMs(parent.createdAtMs)) return false;
  if (child.createdAtMs <= parent.createdAtMs) return false;
  if (parent.status !== "rejected" && parent.status !== "withdrawn") return false;
  if (child.inheritTrust !== "explicit_revision") return false;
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

function childrenByParent(rows: LegacyWorkflowRow[]): Map<string, LegacyWorkflowRow[]> {
  const map = new Map<string, LegacyWorkflowRow[]>();
  for (const r of rows) {
    if (!r.parentWorkflowId) continue;
    const list = map.get(r.parentWorkflowId) ?? [];
    list.push(r);
    map.set(r.parentWorkflowId, list);
  }
  return map;
}

/** R31：每个前驱至多一个后继（无终态分叉）。 */
function hasRevisionFork(rows: LegacyWorkflowRow[]): boolean {
  for (const kids of childrenByParent(rows).values()) {
    if (kids.length > 1) return true;
  }
  return false;
}

/** voided 为永久占位，不参与修订链闭合证明（§2.6.3）。 */
function rowsForChainClosure(rows: LegacyWorkflowRow[]): LegacyWorkflowRow[] {
  return rows.filter((r) => r.status !== "voided");
}

/**
 * R31/R32：整组（除 voided 占位外）须为唯一根、无分叉、全覆盖的单链；
 * 与是否有活动稿无关。
 */
function lacksSingleChainClosure(rows: LegacyWorkflowRow[]): boolean {
  const chainRows = rowsForChainClosure(rows);
  if (chainRows.length <= 1) return false;
  const roots = chainRows.filter((r) => !r.parentWorkflowId);
  if (roots.length !== 1) return true;
  const children = childrenByParent(chainRows);
  const visited = new Set<string>();
  let cur: LegacyWorkflowRow | undefined = roots[0];
  while (cur) {
    if (visited.has(cur.id)) return true;
    visited.add(cur.id);
    const kids = children.get(cur.id) ?? [];
    if (kids.length > 1) return true;
    cur = kids[0];
  }
  return visited.size !== chainRows.length;
}

function singleChainTail(chainRows: LegacyWorkflowRow[]): LegacyWorkflowRow | null {
  if (chainRows.length === 0) return null;
  if (lacksSingleChainClosure(chainRows)) return null;
  const roots = chainRows.filter((r) => !r.parentWorkflowId);
  if (roots.length !== 1) return null;
  const children = childrenByParent(chainRows);
  let cur: LegacyWorkflowRow = roots[0]!;
  while (true) {
    const kids = children.get(cur.id) ?? [];
    if (kids.length === 0) return cur;
    if (kids.length > 1) return null;
    cur = kids[0]!;
  }
}

function validateParentLinks(rows: LegacyWorkflowRow[]): boolean {
  for (const r of rows) {
    if (!KNOWN_STATUS.has(r.status)) return false;
    if (r.createdAtMs != null && !isStrictTimeMs(r.createdAtMs)) return false;
    if (!r.parentWorkflowId) continue;
    if (r.parentWorkflowId === r.id) return false;
    if (!rowById(rows, r.parentWorkflowId)) return false;
    if (!isValidRevisionParent(rows, r, r.parentWorkflowId)) return false;
  }
  return !hasCycle(rows);
}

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

/** 自 unexecuted approved 沿可信 parent Walk 至根，收集链上全部 id（含自身）。 */
function trustedAncestorIdsFromApproved(
  rows: LegacyWorkflowRow[],
  approved: LegacyWorkflowRow,
): Set<string> | null {
  if (!isApprovedNotExecuted(approved)) return null;
  const ids = new Set<string>();
  let cur: LegacyWorkflowRow = approved;
  const visited = new Set<string>();
  while (true) {
    if (visited.has(cur.id)) return null;
    visited.add(cur.id);
    ids.add(cur.id);
    if (!cur.parentWorkflowId) break;
    if (!isValidRevisionParent(rows, cur, cur.parentWorkflowId)) return null;
    const next = rowById(rows, cur.parentWorkflowId);
    if (!next) return null;
    cur = next;
  }
  if (cur.status !== "rejected" && cur.status !== "withdrawn") return null;
  return ids;
}

/**
 * F2/R34：未执行 approved 与组内 rejected/withdrawn 并存时，
 * 须整条唯一可信链上经多级终态抵达 approved（非要求 direct parent 同时命中两种终态）。
 */
function unexecutedApprovedCoversAllTerminalsOnChain(
  rows: LegacyWorkflowRow[],
  approvedNE: LegacyWorkflowRow[],
  rejected: LegacyWorkflowRow[],
  withdrawn: LegacyWorkflowRow[],
): boolean {
  return approvedNE.some((a) => {
    const onChain = trustedAncestorIdsFromApproved(rows, a);
    if (!onChain) return false;
    return (
      rejected.every((r) => onChain.has(r.id)) && withdrawn.every((w) => onChain.has(w.id))
    );
  });
}

export function detectLegacyGroupConflict(rows: LegacyWorkflowRow[]): boolean {
  if (!validateParentLinks(rows)) return true;
  if (hasRevisionFork(rows)) return true;

  for (const r of rows) {
    if (isInvalidExecutedVersionMarker(r)) return true;
  }

  if (rows.length <= 1) return false;

  const nonTerminal = rows.filter((r) => isNonTerminal(r.status));
  if (nonTerminal.length >= 2) return true;

  if (lacksSingleChainClosure(rows)) return true;

  const hasVoided = rows.some((r) => r.status === "voided");
  if (hasVoided && nonTerminal.length >= 1) return true;

  const approvedNE = rows.filter(isApprovedNotExecuted);
  const rejected = rows.filter((r) => r.status === "rejected");
  const withdrawn = rows.filter((r) => r.status === "withdrawn");
  const executed = rows.filter(isExecuted);

  if (executed.length > 0 && nonTerminal.length >= 1) return true;

  if (approvedNE.length > 0 && (rejected.length > 0 || withdrawn.length > 0)) {
    if (!unexecutedApprovedCoversAllTerminalsOnChain(rows, approvedNE, rejected, withdrawn)) {
      return true;
    }
  }

  if (rejected.filter((r) => !r.parentWorkflowId).length >= 2) return true;
  if (rejected.length >= 2) {
    const roots = rejected.filter(
      (r) => !r.parentWorkflowId || !isValidRevisionParent(rows, r, r.parentWorkflowId),
    );
    if (roots.length >= 2) return true;
  }

  if (withdrawn.filter((r) => !r.parentWorkflowId).length >= 2) return true;

  if (executed.length > 0 && approvedNE.length > 0 && !hasVoided) return true;

  if (approvedNE.length > 0 && nonTerminal.length >= 1) return true;

  if (nonTerminal.length >= 1 && (rejected.length > 0 || withdrawn.length > 0)) {
    for (const draft of nonTerminal) {
      if (!nonTerminalHasValidTerminalChain(rows, draft)) return true;
    }
  }

  return false;
}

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
  const chainRows = rowsForChainClosure(rows);
  const tail = singleChainTail(chainRows);
  if (tail?.status === "withdrawn") return "withdrawn";
  if (tail?.status === "rejected") return "rejected";
  if (rows.some((r) => r.status === "rejected")) return "rejected";
  if (rows.some((r) => r.status === "withdrawn")) return "withdrawn";
  return "conflict_frozen";
}
