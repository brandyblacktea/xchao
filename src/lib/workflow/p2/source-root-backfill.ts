/**
 * T07-P2 0015：按完整来源组规划 oral 回填（含已关联成员；修订号不重算为 1..n 子集）。
 */

import { createHash } from "node:crypto";

import {
  deriveLegacyCurrentWorkflowId,
  deriveLegacyRootState,
  type LegacyWorkflowRow,
} from "@/lib/workflow/p2/legacy-root-conflicts";

export type OralWorkflowRow = {
  id: string;
  userId: string;
  saveId: string;
  sourceMode: string;
  sourceMessageId: string | null;
  conversationId: string | null;
  summonNo: number | null;
  intentType: string;
  status: string;
  oracleText: string;
  title: string;
  createdAt: Date;
  executedVersion: number | null;
  parentWorkflowId?: string | null;
  parentInheritTrust?: string | null;
  /** 已回填时来自库；规划时可选 */
  sourceRootId?: string | null;
  revisionNo?: number | null;
  /** 已关联 P2 行须保留 protocol/revision（0015 回填不降级） */
  protocolVersion?: number | null;
};

export type SourceIdentity = {
  sourceKind: "single_message" | "summon";
  sourceKey: string;
};

export function oralSourceIdentity(row: OralWorkflowRow): SourceIdentity | null {
  if (row.sourceMode === "single_message" && row.sourceMessageId) {
    return { sourceKind: "single_message", sourceKey: `single:${row.sourceMessageId}` };
  }
  if (row.sourceMode === "summon" && row.conversationId && row.summonNo != null) {
    return { sourceKind: "summon", sourceKey: `summon:${row.conversationId}:${row.summonNo}` };
  }
  return null;
}

export function groupKey(row: OralWorkflowRow, id: SourceIdentity): string {
  return `${row.userId}:${row.saveId}:${id.sourceKind}:${id.sourceKey}`;
}

function toLegacyRow(row: OralWorkflowRow): LegacyWorkflowRow {
  return {
    id: row.id,
    status: row.status,
    intentType: row.intentType,
    parentWorkflowId: row.parentWorkflowId ?? null,
    createdAtMs: row.createdAt.getTime(),
    executedVersion: row.executedVersion,
    inheritTrust:
      row.parentInheritTrust === "explicit_revision" ? ("explicit_revision" as const) : null,
  };
}

export function sourceFingerprint(row: OralWorkflowRow): string {
  return createHash("sha256").update(`${row.title}\0${row.oracleText}`).digest("hex");
}

export type BackfillRootPlan = {
  groupKey: string;
  userId: string;
  saveId: string;
  sourceKind: SourceIdentity["sourceKind"];
  sourceKey: string;
  sourceFingerprint: string;
  sourceSnapshot: Record<string, unknown>;
  state: string;
  currentWorkflowId: string | null;
  latestWorkflowId: string;
  revisionCount: number;
  workflows: { workflowId: string; revisionNo: number; rootWorkflowId: string }[];
};

/** 将 oral 行按来源身份分组（含已关联与未关联）。 */
export function oralGroupMemberSignature(group: OralWorkflowRow[]): string {
  return [...group]
    .sort((a, b) => a.id.localeCompare(b.id))
    .map((r) => `${r.id}:${r.status}:${r.sourceRootId ?? ""}:${r.revisionNo ?? ""}:${r.protocolVersion ?? ""}`)
    .join("|");
}

/**
 * 回填前后组成员签名：只含旧实例可改动的身份与状态，不含回填自身写入的
 * sourceRootId / revisionNo / protocolVersion（否则正常回填必被误判为并发变化）。
 */
export function oralGroupMembershipSignature(group: OralWorkflowRow[]): string {
  return [...group]
    .sort((a, b) => a.id.localeCompare(b.id))
    .map((r) => `${r.id}:${r.status}`)
    .join("|");
}

function assignGroupRevisionNumbers(
  sorted: OralWorkflowRow[],
): { workflowId: string; revisionNo: number; rootWorkflowId: string }[] {
  const rootWfId = sorted[0]!.id;
  let maxRev = 0;
  for (const r of sorted) {
    if (r.sourceRootId != null && r.revisionNo != null) {
      maxRev = Math.max(maxRev, r.revisionNo);
    }
  }
  const out: { workflowId: string; revisionNo: number; rootWorkflowId: string }[] = [];
  for (const r of sorted) {
    if (r.sourceRootId != null && r.revisionNo != null) {
      out.push({ workflowId: r.id, revisionNo: r.revisionNo, rootWorkflowId: rootWfId });
    } else {
      maxRev += 1;
      out.push({ workflowId: r.id, revisionNo: maxRev, rootWorkflowId: rootWfId });
    }
  }
  return out;
}

export function groupOralWorkflowRows(rows: OralWorkflowRow[]): Map<string, OralWorkflowRow[]> {
  const byGroup = new Map<string, OralWorkflowRow[]>();
  for (const row of rows) {
    const id = oralSourceIdentity(row);
    if (!id) continue;
    const key = groupKey(row, id);
    const list = byGroup.get(key) ?? [];
    list.push(row);
    byGroup.set(key, list);
  }
  return byGroup;
}

export function planOralSourceRootBackfill(rows: OralWorkflowRow[]): BackfillRootPlan[] {
  const byGroup = groupOralWorkflowRows(rows);
  const plans: BackfillRootPlan[] = [];
  for (const [gk, group] of byGroup) {
    const sorted = [...group].sort(
      (a, b) => a.createdAt.getTime() - b.createdAt.getTime() || a.id.localeCompare(b.id),
    );
    const first = sorted[0]!;
    const id = oralSourceIdentity(first)!;
    const legacyRows = sorted.map(toLegacyRow);
    const state = deriveLegacyRootState(legacyRows);
    const current = deriveLegacyCurrentWorkflowId(legacyRows);
    const latestWfId = sorted[sorted.length - 1]!.id;
    const workflows = assignGroupRevisionNumbers(sorted);
    plans.push({
      groupKey: gk,
      userId: first.userId,
      saveId: first.saveId,
      sourceKind: id.sourceKind,
      sourceKey: id.sourceKey,
      sourceFingerprint: sourceFingerprint(first),
      sourceSnapshot: {
        title: first.title,
        oracle_text: first.oracleText,
        backfill: "0015_oral",
      },
      state,
      currentWorkflowId: current,
      latestWorkflowId: latestWfId,
      revisionCount: Math.max(sorted.length, ...workflows.map((w) => w.revisionNo)),
      workflows,
    });
  }
  return plans;
}

/** 仅对「组内存在未关联 workflow」的完整组出计划（增量回填 / 撤回重建）。 */
export function planOralSourceRootBackfillIncremental(allOralRows: OralWorkflowRow[]): BackfillRootPlan[] {
  const byGroup = groupOralWorkflowRows(allOralRows);
  const plans: BackfillRootPlan[] = [];
  for (const [, group] of byGroup) {
    if (!group.some((r) => r.sourceRootId == null)) continue;
    plans.push(...planOralSourceRootBackfill(group));
  }
  return plans;
}
