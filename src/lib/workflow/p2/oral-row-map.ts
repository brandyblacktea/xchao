/**
 * PostgreSQL / postgres.js 行映射：created_at 可能是 Date 或 ISO 字符串。
 */

import type { OralWorkflowRow } from "@/lib/workflow/p2/source-root-backfill";

export function parseOralWorkflowCreatedAt(value: unknown): Date {
  if (value instanceof Date && !Number.isNaN(value.getTime())) return value;
  if (typeof value === "number" && Number.isFinite(value)) {
    const d = new Date(value);
    if (!Number.isNaN(d.getTime())) return d;
  }
  if (typeof value === "string" && value.trim()) {
    const d = new Date(value);
    if (!Number.isNaN(d.getTime())) return d;
  }
  throw new Error(`无效 workflow created_at: ${String(value)}`);
}

export type RawOralWorkflowRow = {
  id: string;
  user_id: string;
  save_id: string;
  source_mode: string;
  source_message_id: string | null;
  conversation_id: string | null;
  summon_no: number | null;
  intent_type: string;
  status: string;
  oracle_text: string;
  title: string;
  created_at: unknown;
  executed_version: number | null;
  parent_workflow_id: string | null;
  parent_inherit_trust: string | null;
};

export function mapRawOralWorkflowRow(r: RawOralWorkflowRow): OralWorkflowRow {
  const executedRaw = r.executed_version;
  const executedVersion =
    executedRaw == null
      ? null
      : typeof executedRaw === "number"
        ? executedRaw
        : Number(executedRaw);
  return {
    id: r.id,
    userId: r.user_id,
    saveId: r.save_id,
    sourceMode: r.source_mode,
    sourceMessageId: r.source_message_id,
    conversationId: r.conversation_id,
    summonNo: r.summon_no,
    intentType: r.intent_type,
    status: r.status,
    oracleText: r.oracle_text,
    title: r.title,
    createdAt: parseOralWorkflowCreatedAt(r.created_at),
    executedVersion:
      executedVersion != null && Number.isFinite(executedVersion) ? executedVersion : null,
    parentWorkflowId: r.parent_workflow_id,
    parentInheritTrust: r.parent_inherit_trust,
  };
}
