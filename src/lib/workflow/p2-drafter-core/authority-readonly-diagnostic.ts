/**
 * T07-P2 A2 L2：拟旨权限**只读诊断**（非签发、非 allow/deny 凭据）。
 */

import {
  activeAppointments,
  resolveActionAuthority,
  resolveCharacterAuthority,
  type ActionAuthority,
  type CharacterAuthority,
  type EffectivePower,
  type RoleCheck,
} from "@/lib/org/authority";
import type { AppointmentRow, FlowRoleRow, OrgExt } from "@/lib/org/schema";
import type { DrafterAuthorityNode } from "@/lib/workflow/p2-drafter-core/types";

export const DIAGNOSTIC_DISCLAIMER =
  "本结果仅为只读诊断证据，不是授权签发、不是最终 allow/deny，不可用于业务写或引擎调用。";

export type FlowNodeMappingStatus = "candidate" | "pending";

export type CandidateFlowNode = FlowRoleRow["node"];

export interface DrafterNodeMappingHint {
  a2Node: DrafterAuthorityNode;
  status: FlowNodeMappingStatus;
  candidateFlowNode?: CandidateFlowNode;
  pendingReason?: string;
}

const NODE_MAPPING_HINTS: readonly DrafterNodeMappingHint[] = [
  { a2Node: "draft_edict", status: "candidate", candidateFlowNode: "draft" },
  { a2Node: "handwrite", status: "candidate", candidateFlowNode: "draft" },
  { a2Node: "submit_review", status: "candidate", candidateFlowNode: "draft" },
  { a2Node: "approve_review", status: "candidate", candidateFlowNode: "review" },
  {
    a2Node: "reassign",
    status: "pending",
    pendingReason: "flowRoles 无 reassign 节点；操作者与目标人权限须分别诊断（#92 §3.2 待裁决）",
  },
  {
    a2Node: "withdraw",
    status: "pending",
    pendingReason: "flowRoles 无 withdraw 节点（#92 §3.2 待裁决）",
  },
] as const;

export type ScopeStrategyDiagnostic = "pending_gs_split";

/** 节点层诊断态：与 T04 RoleReadiness 分离，不得当作 allow/deny 或 issuance。 */
export type NodeDiagnosticResolution =
  | "pending-mapping"
  | "missing-config"
  | "config-gap"
  | "duplicate-flow-role"
  | "no-power-evidence"
  | "scheme-s-deferred"
  | "unresolved";

export interface FlowRoleRowSnapshot {
  index: number;
  positionIds: string[];
  needPowerIds: string[];
}

export interface FlowRoleConfigDiagnostic {
  flowRolesPresent: boolean;
  candidateFlowNode?: CandidateFlowNode;
  matchingRows: FlowRoleRowSnapshot[];
  duplicateNode: boolean;
  conflictingDefinitions: boolean;
  configGaps: string[];
}

export interface AppointmentDiagnostic {
  activeAppointments: AppointmentRow[];
  matchingFlowPositionIds: string[];
  appointmentGaps: string[];
}

export interface PowerSourceDiagnostic {
  powerId: string;
  source: EffectivePower["source"];
  sourceId: string;
  actions: string[];
  unitScope: string[];
  objectScope: string[];
  excludedUnitScope?: string[];
  excludedObjectScope?: string[];
  ledger?: string;
  limitAmount?: number;
  limitUnit?: string;
  globalShapeEvidence: boolean;
}

export interface NodeLayerDiagnostic {
  resolution: NodeDiagnosticResolution;
  reasons: string[];
  evidence: string[];
}

export interface FlowNodeReadonlyDiagnostic {
  node: DrafterAuthorityNode;
  mapping: DrafterNodeMappingHint;
  scopeStrategy: ScopeStrategyDiagnostic;
  flowRole: FlowRoleConfigDiagnostic;
  appointments: AppointmentDiagnostic;
  characterAuthority: CharacterAuthority;
  powerSources: PowerSourceDiagnostic[];
  nodeLayer: NodeLayerDiagnostic;
}

export interface MatterContextDiagnostic {
  action: string;
  contextProvided: {
    unitId: boolean;
    object: boolean;
    ledger: boolean;
    amount: boolean;
    amountUnit: boolean;
    approved: boolean;
    resourcesVerified: boolean;
  };
  actionAuthority: ActionAuthority;
}

export interface DrafterAuthorityReadonlyDiagnosticInput {
  ext: OrgExt;
  characterId: string;
  turn: number;
  appointmentId?: string;
  nodes: DrafterAuthorityNode[];
  matter?: {
    action: string;
    unitId?: string;
    object?: string;
    ledger?: string;
    amount?: number;
    amountUnit?: string;
    approved?: boolean;
    resourcesVerified?: boolean;
  };
}

export interface DrafterAuthorityReadonlyDiagnosticResult {
  disclaimer: typeof DIAGNOSTIC_DISCLAIMER;
  orgRevision: number;
  turn: number;
  characterId: string;
  appointmentId?: string;
  nodes: FlowNodeReadonlyDiagnostic[];
  matter?: MatterContextDiagnostic;
}

function cloneMappingHint(node: DrafterAuthorityNode): DrafterNodeMappingHint {
  const found = NODE_MAPPING_HINTS.find((h) => h.a2Node === node);
  if (!found) {
    return { a2Node: node, status: "pending", pendingReason: "未知 A2 节点" };
  }
  return {
    a2Node: found.a2Node,
    status: found.status,
    candidateFlowNode: found.candidateFlowNode,
    pendingReason: found.pendingReason,
  };
}

function cloneAppointmentRow(a: AppointmentRow): AppointmentRow {
  return { ...a };
}

function cloneEffectivePower(p: EffectivePower): EffectivePower {
  return {
    ...p,
    actions: [...p.actions],
    unitScope: [...p.unitScope],
    objectScope: [...p.objectScope],
    excludedUnitScope: p.excludedUnitScope ? [...p.excludedUnitScope] : undefined,
    excludedObjectScope: p.excludedObjectScope ? [...p.excludedObjectScope] : undefined,
  };
}

export function snapshotCharacterAuthority(charAuth: CharacterAuthority): CharacterAuthority {
  return {
    characterId: charAuth.characterId,
    turn: charAuth.turn,
    orgRevision: charAuth.orgRevision,
    appointments: charAuth.appointments.map(cloneAppointmentRow),
    powers: charAuth.powers.map(cloneEffectivePower),
    conflicts: [...charAuth.conflicts],
    unconfigured: [...charAuth.unconfigured],
  };
}

function cloneRoleCheck(r: RoleCheck): RoleCheck {
  return {
    role: r.role,
    task: r.task,
    readiness: r.readiness,
    reasons: [...r.reasons],
    satisfiedBy: [...r.satisfiedBy],
  };
}

export function snapshotActionAuthority(actionAuthority: ActionAuthority): ActionAuthority {
  return {
    action: actionAuthority.action,
    turn: actionAuthority.turn,
    orgRevision: actionAuthority.orgRevision,
    roles: actionAuthority.roles.map(cloneRoleCheck),
  };
}

function globalShapeEvidence(p: EffectivePower): boolean {
  return (
    p.unitScope.includes("*") &&
    p.objectScope.includes("*") &&
    !(p.excludedUnitScope?.length ?? 0) &&
    !(p.excludedObjectScope?.length ?? 0) &&
    !p.ledger &&
    p.limitAmount === undefined
  );
}

function powerSourcesFrom(charAuth: CharacterAuthority): PowerSourceDiagnostic[] {
  return charAuth.powers.map((p) => ({
    powerId: p.powerId,
    source: p.source,
    sourceId: p.sourceId,
    actions: [...p.actions],
    unitScope: [...p.unitScope],
    objectScope: [...p.objectScope],
    excludedUnitScope: p.excludedUnitScope ? [...p.excludedUnitScope] : undefined,
    excludedObjectScope: p.excludedObjectScope ? [...p.excludedObjectScope] : undefined,
    ledger: p.ledger,
    limitAmount: p.limitAmount,
    limitUnit: p.limitUnit,
    globalShapeEvidence: globalShapeEvidence(p),
  }));
}

/** 结构化 canonical 签名（组内排序无关；不用逗号/竖线拼接，避免 ID 含分隔符时误判）。 */
export function canonicalFlowRoleRowSignature(
  row: Pick<FlowRoleRow, "positionIds" | "needPowerIds">,
): string {
  return JSON.stringify({
    positionIds: [...row.positionIds].sort(),
    needPowerIds: [...(row.needPowerIds ?? [])].sort(),
  });
}

function rowSignature(row: Pick<FlowRoleRow, "positionIds" | "needPowerIds">): string {
  return canonicalFlowRoleRowSignature(row);
}

function diagnoseFlowRole(ext: OrgExt, hint: DrafterNodeMappingHint): FlowRoleConfigDiagnostic {
  const flowRolesPresent = ext.flowRoles.length > 0;
  if (hint.status === "pending" || !hint.candidateFlowNode) {
    return {
      flowRolesPresent,
      matchingRows: [],
      duplicateNode: false,
      conflictingDefinitions: false,
      configGaps: hint.pendingReason ? [hint.pendingReason] : ["节点映射待定"],
    };
  }

  const matchingRows: FlowRoleRowSnapshot[] = [];
  ext.flowRoles.forEach((row, index) => {
    if (row.node !== hint.candidateFlowNode) return;
    matchingRows.push({
      index,
      positionIds: [...row.positionIds],
      needPowerIds: row.needPowerIds ? [...row.needPowerIds] : [],
    });
  });

  if (matchingRows.length === 0) {
    return {
      flowRolesPresent,
      candidateFlowNode: hint.candidateFlowNode,
      matchingRows: [],
      duplicateNode: false,
      conflictingDefinitions: false,
      configGaps: [`flowRoles 未配置 ${hint.candidateFlowNode} 节点`],
    };
  }

  const duplicateNode = matchingRows.length > 1;
  const signatures = new Set(
    matchingRows.map((r) =>
      rowSignature({ positionIds: r.positionIds, needPowerIds: r.needPowerIds }),
    ),
  );
  const conflictingDefinitions = duplicateNode && signatures.size > 1;

  const configGaps: string[] = [];
  for (const r of matchingRows) {
    if (!r.positionIds.length && !r.needPowerIds.length) {
      configGaps.push(`flowRoles[${r.index}].${hint.candidateFlowNode} 未配置 positionIds 或 needPowerIds`);
    }
  }
  if (duplicateNode) {
    configGaps.push(
      conflictingDefinitions
        ? `flowRoles.${hint.candidateFlowNode} 存在 ${matchingRows.length} 条冲突定义（待裁决，不合并）`
        : `flowRoles.${hint.candidateFlowNode} 存在 ${matchingRows.length} 条重复定义（待裁决，不合并）`,
    );
  }

  return {
    flowRolesPresent,
    candidateFlowNode: hint.candidateFlowNode,
    matchingRows,
    duplicateNode,
    conflictingDefinitions,
    configGaps,
  };
}

function unionPositionIds(rows: FlowRoleRowSnapshot[]): string[] {
  return [...new Set(rows.flatMap((r) => r.positionIds))];
}

function unionNeedPowerIds(rows: FlowRoleRowSnapshot[]): string[] {
  return [...new Set(rows.flatMap((r) => r.needPowerIds))];
}

function diagnoseAppointments(
  ext: OrgExt,
  characterId: string,
  turn: number,
  appointmentId: string | undefined,
  flowRole: FlowRoleConfigDiagnostic,
): AppointmentDiagnostic {
  let appts = activeAppointments(ext, characterId, turn);
  if (appointmentId) {
    appts = appts.filter((a) => a.id === appointmentId);
  }
  const positionIds = unionPositionIds(flowRole.matchingRows);
  const matching = positionIds.length
    ? appts.filter((a) => positionIds.includes(a.positionId)).map((a) => a.positionId)
    : [];
  const gaps: string[] = [];
  if (appts.length === 0) {
    gaps.push("当前 turn 无有效任职（含人物 active、岗位 unit active、起止回合）");
  }
  if (positionIds.length > 0 && matching.length === 0) {
    gaps.push("无任职落在 flowRoles 候选 positionIds（并集仅用于任职匹配说明，非合并授权）");
  }
  if (appointmentId && appts.length === 0) {
    gaps.push("指定 appointmentId 当前无效");
  }
  return {
    activeAppointments: appts.map(cloneAppointmentRow),
    matchingFlowPositionIds: [...new Set(matching)],
    appointmentGaps: gaps,
  };
}

function schemeSNode(node: DrafterAuthorityNode): boolean {
  return node === "submit_review" || node === "approve_review";
}

function buildNodeLayerDiagnostic(
  node: DrafterAuthorityNode,
  hint: DrafterNodeMappingHint,
  flowRole: FlowRoleConfigDiagnostic,
  appt: AppointmentDiagnostic,
  charAuth: CharacterAuthority,
): NodeLayerDiagnostic {
  const reasons: string[] = [];
  const evidence: string[] = [];

  if (hint.status === "pending") {
    return {
      resolution: "pending-mapping",
      reasons: [hint.pendingReason ?? "节点映射待定"],
      evidence,
    };
  }

  reasons.push(...flowRole.configGaps, ...appt.appointmentGaps);

  if (flowRole.duplicateNode) {
    for (const row of flowRole.matchingRows) {
      evidence.push(
        `flowRoles[${row.index}]:positions=${row.positionIds.join(",")}:powers=${row.needPowerIds.join(",")}`,
      );
    }
    if (flowRole.conflictingDefinitions) {
      return { resolution: "duplicate-flow-role", reasons, evidence };
    }
  }

  const needPowerIds = unionNeedPowerIds(flowRole.matchingRows);
  for (const pid of needPowerIds) {
    const hits = charAuth.powers.filter((p) => p.powerId === pid);
    if (hits.length === 0) {
      reasons.push(`缺少权力 ${pid} 的有效片段（T04 未解析出该 powerId）`);
    } else {
      for (const h of hits) {
        evidence.push(`power:${h.powerId}@${h.source}:${h.sourceId}`);
        if (!globalShapeEvidence(h)) {
          reasons.push(`权力 ${pid} 含局部 unit/object/ledger/额度收窄（方案 G 全局形态证据不足）`);
        }
      }
    }
  }

  for (const id of appt.matchingFlowPositionIds) {
    evidence.push(`flow-position:${id}`);
  }

  evidence.push(...charAuth.unconfigured.map((u) => `unconfigured:${u}`));
  evidence.push(...charAuth.conflicts.map((c) => `conflict:${c}`));

  if (schemeSNode(node)) {
    reasons.push(
      "submit/approve 节点权限候选方案 S 与 G/S 组合待主理裁决；节点层不承接 matter.actionAuthority 的 T04 readiness",
    );
    return { resolution: "scheme-s-deferred", reasons, evidence };
  }

  if (flowRole.matchingRows.length === 0 || !flowRole.flowRolesPresent) {
    return { resolution: "missing-config", reasons, evidence };
  }

  if (charAuth.conflicts.length) {
    return { resolution: "no-power-evidence", reasons, evidence };
  }

  const hasConfigGap =
    appt.appointmentGaps.length > 0 ||
    reasons.some((r) => r.startsWith("缺少权力")) ||
    flowRole.configGaps.some((g) => g.includes("未配置 positionIds"));

  if (hasConfigGap) {
    return { resolution: "config-gap", reasons, evidence };
  }

  if (evidence.length > 0) {
    reasons.push("存在 flowRoles/任职/权力来源证据，但 G/S 策略与 issuance 未冻结，不得签发");
    return { resolution: "unresolved", reasons, evidence };
  }

  return { resolution: "missing-config", reasons, evidence };
}

function snapshotExt(ext: OrgExt): string {
  return JSON.stringify(ext);
}

export function diagnoseDrafterAuthorityReadonly(
  input: DrafterAuthorityReadonlyDiagnosticInput,
): DrafterAuthorityReadonlyDiagnosticResult {
  const before = snapshotExt(input.ext);
  const { ext, characterId, turn, appointmentId, nodes } = input;

  const resolveInput = { ext, characterId, turn, appointmentId };
  const charAuthRaw = resolveCharacterAuthority(resolveInput);

  let matterDiag: MatterContextDiagnostic | undefined;
  if (input.matter) {
    const m = input.matter;
    const actionAuthorityRaw = resolveActionAuthority({
      ...resolveInput,
      action: m.action,
      unitId: m.unitId,
      object: m.object,
      ledger: m.ledger,
      amount: m.amount,
      amountUnit: m.amountUnit,
      approved: m.approved,
      resourcesVerified: m.resourcesVerified,
    });
    matterDiag = {
      action: m.action,
      contextProvided: {
        unitId: m.unitId !== undefined,
        object: m.object !== undefined,
        ledger: m.ledger !== undefined,
        amount: m.amount !== undefined,
        amountUnit: m.amountUnit !== undefined,
        approved: m.approved === true,
        resourcesVerified: m.resourcesVerified === true,
      },
      actionAuthority: snapshotActionAuthority(actionAuthorityRaw),
    };
  }

  const nodeResults: FlowNodeReadonlyDiagnostic[] = nodes.map((node) => {
    const mapping = cloneMappingHint(node);
    const flowRole = diagnoseFlowRole(ext, mapping);
    const appt = diagnoseAppointments(ext, characterId, turn, appointmentId, flowRole);
    const charAuth = snapshotCharacterAuthority(charAuthRaw);
    const nodeLayer = buildNodeLayerDiagnostic(node, mapping, flowRole, appt, charAuth);
    return {
      node,
      mapping,
      scopeStrategy: "pending_gs_split",
      flowRole,
      appointments: appt,
      characterAuthority: charAuth,
      powerSources: powerSourcesFrom(charAuth),
      nodeLayer,
    };
  });

  if (snapshotExt(input.ext) !== before) {
    throw new Error("diagnoseDrafterAuthorityReadonly 不得修改输入 org_ext");
  }

  return {
    disclaimer: DIAGNOSTIC_DISCLAIMER,
    orgRevision: ext.revision,
    turn,
    characterId,
    appointmentId,
    nodes: nodeResults,
    matter: matterDiag,
  };
}

export function listPowerSourceDiagnostics(charAuth: CharacterAuthority): PowerSourceDiagnostic[] {
  return powerSourcesFrom(snapshotCharacterAuthority(charAuth));
}
