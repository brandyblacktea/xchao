import type { LegacyWorkflowRow } from "@/lib/workflow/p2/legacy-root-conflicts";
import type { LegacyCaseRow } from "@/lib/workflow/p2/legacy-root-cases";

/**
 * 夹具行 → TS 领域行。SQL 差分与 TS 表驱动测试共用，避免两侧各写一份映射而悄悄分叉。
 * `createdAtMs` 的 `"NaN"` 字面量在 TS 侧转成真正的 `Number.NaN`（非有限时间）。
 */
export function legacyCaseRowToDomain(r: LegacyCaseRow): LegacyWorkflowRow {
  const ms: number | undefined =
    r.createdAtMs === undefined || r.createdAtMs === null
      ? undefined
      : r.createdAtMs === "NaN"
        ? Number.NaN
        : r.createdAtMs;
  return {
    id: r.id,
    status: r.status,
    intentType: r.intentType ?? null,
    parentWorkflowId: r.parentWorkflowId ?? null,
    createdAtMs: ms,
    executedVersion: r.executedVersion ?? null,
    inheritTrust: r.inheritTrust ?? null,
  };
}
