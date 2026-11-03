export type WorkflowEnvelopeV2Input = {
  protocolVersion: 2;
  sourceRootId: string;
  sourceKind: string;
  sourceVersion: number;
  sourceFingerprint: string;
  saveId: string;
  workflowId: string;
  contentRevision: number;
  routeMode: "fast" | "drafter";
  actionPayloadFp: string;
  oracleTextFp: string;
  edictRevision: number;
  edictFp: string | null;
  drafterCharacterId: string | null;
  drafterAppointmentId: string | null;
  drafterOrgRevision: number | null;
  singleActionAckFp: string | null;
};
