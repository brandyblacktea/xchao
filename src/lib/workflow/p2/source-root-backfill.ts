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
    const rootWfId = sorted[0]!.id;
    const latestWfId = sorted[sorted.length - 1]!.id;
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
      revisionCount: sorted.length,
      workflows: sorted.map((r, i) => ({
        workflowId: r.id,
        revisionNo: i + 1,
        rootWorkflowId: rootWfId,
      })),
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
