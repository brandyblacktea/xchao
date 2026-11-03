/**
 * T07-P2 0015：oral 来源根回填（保守 legacy 链检测；与 #86 legacy-root-conflicts 同逻辑）。
 * 不在客户端接受 inherit；回填不伪造 parent/ inherit，不可证明组 → conflict_frozen。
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

export function planOralSourceRootBackfill(rows: OralWorkflowRow[]): BackfillRootPlan[] {
  const byGroup = new Map<string, OralWorkflowRow[]>();
  for (const row of rows) {
    const id = oralSourceIdentity(row);
    if (!id) continue;
    const key = groupKey(row, id);
    const list = byGroup.get(key) ?? [];
    list.push(row);
    byGroup.set(key, list);
  }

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
