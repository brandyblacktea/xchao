/**
 * P2 drafter 批准后不得执行（站主裁决 A.4）。
 */

import type { DrafterWorkflowSnapshot } from "@/lib/workflow/p2-drafter-core/types";

export function isP2DrafterExecutionEligible(row: Pick<DrafterWorkflowSnapshot, "routeMode" | "status">): boolean {
  if (row.routeMode !== "drafter") return false;
  if (row.status === "awaiting_seal") return false;
  if (row.status === "awaiting_drafter" || row.status === "awaiting_review") return false;
  return false;
}

export const AWAITING_SEAL_USER_MESSAGE =
  "已批准，等待后续用印/传达（尚未执行）" as const;
