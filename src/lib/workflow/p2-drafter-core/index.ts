export type {
  DrafterAtomicAuthorityBinding,
  DrafterOperationBound,
  DrafterAuthorityContext,
  DrafterAuthorityGrant,
  DrafterAuthorityNode,
  DrafterAuthorityPort,
  DrafterCoreErrorCode,
  DrafterCoreResult,
  DrafterStorePort,
  DrafterWorkflowSnapshot,
  DrafterWorkflowStatus,
  DrafterWorkflowTransaction,
  GenerationAttempt,
  ScopeKey,
} from "@/lib/workflow/p2-drafter-core/types";

export { InMemoryDrafterStore } from "@/lib/workflow/p2-drafter-core/in-memory-store";
export {
  AWAITING_SEAL_USER_MESSAGE,
  isP2DrafterExecutionEligible,
} from "@/lib/workflow/p2-drafter-core/execution-guard";
export {
  bindAtomicAuthority,
  grantFromContext,
  operationBoundFromRow,
  revalidateAuthorityGrant,
  revalidateForAtomicWrite,
  validateAtomicPortBinding,
  validateAtomicReassignPort,
  validateActiveAttemptPortBinding,
  revalidateForAtomicWriteInTx,
} from "@/lib/workflow/p2-drafter-core/authority-grant";
export { isA2DrafterPgTestEnv } from "@/lib/workflow/p2-drafter-core/pg/env";
export { PgDrafterAuthorityPort, revalidateGrantInTx } from "@/lib/workflow/p2-drafter-core/pg/authority-port";
export { PgDrafterStore } from "@/lib/workflow/p2-drafter-core/pg/store";
export {
  applyHandwrittenEdict,
  applyModelGenerationResult,
  approveEdictAwaitingSeal,
  reassignDrafter,
  startModelGeneration,
  submitEdictForReview,
  withdrawDrafterWorkflow,
  type DrafterCoreDeps,
} from "@/lib/workflow/p2-drafter-core/service";
export {
  DIAGNOSTIC_DISCLAIMER,
  diagnoseDrafterAuthorityReadonly,
  listPowerSourceDiagnostics,
  snapshotActionAuthority,
  snapshotCharacterAuthority,
  canonicalFlowRoleRowSignature,
  type DrafterAuthorityReadonlyDiagnosticInput,
  type DrafterAuthorityReadonlyDiagnosticResult,
  type FlowNodeReadonlyDiagnostic,
  type MatterContextDiagnostic,
  type NodeDiagnosticResolution,
  type NodeLayerDiagnostic,
} from "@/lib/workflow/p2-drafter-core/authority-readonly-diagnostic";
