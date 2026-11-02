/**
 * T07-P2 WorkflowEnvelopeV2（R20：固定字段顺序）。
 */

import { createHash } from "node:crypto";

import type { WorkflowEnvelopeV2Input } from "@/lib/workflow/p2/envelope-types";

/** 固定顺序 canonical tuple → SHA256（避免 payloadFingerprint 键序敏感）。 */
export function workflowEnvelopeFingerprint(input: WorkflowEnvelopeV2Input): string {
  const parts: unknown[] = [
    input.protocolVersion,
    input.sourceRootId,
    input.sourceKind,
    input.sourceVersion,
    input.sourceFingerprint,
    input.saveId,
    input.workflowId,
    input.contentRevision,
    input.routeMode,
    input.actionPayloadFp,
    input.oracleTextFp,
    input.edictRevision,
    input.edictFp,
    input.drafterCharacterId,
    input.drafterAppointmentId,
    input.drafterOrgRevision,
    input.singleActionAckFp,
  ];
  return createHash("sha256").update(JSON.stringify(parts)).digest("hex").slice(0, 32);
}
