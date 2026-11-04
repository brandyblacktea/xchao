/**
 * T07-P2 A2 L2：拟旨权限**只读诊断**（非签发、非 allow/deny 凭据）。
 *
 * - 仅调用现有 T04 `activeAppointments` / `resolveCharacterAuthority` / `resolveActionAuthority`；
 * - #92 节点→flowRoles/G/S 映射与身份 issuance **未冻结**，一律标 `pending`/`candidate`；
 * - 不得把 positionIds 或 powerId 存在压成已授权；不用 piao_posts、客户端 bool、缺 context 默认放行。
 */

import {
  activeAppointments,
  resolveActionAuthority,
  resolveCharacterAuthority,
  type ActionAuthority,
  type CharacterAuthority,
  type EffectivePower,
  type RoleReadiness,
} from "@/lib/org/authority";
import type { AppointmentRow, FlowRoleRow, OrgExt } from "@/lib/org/schema";
import type { DrafterAuthorityNode } from "@/lib/workflow/p2-drafter-core/types";

export const DIAGNOSTIC_DISCLAIMER =
  "本结果仅为只读诊断证据，不是授权签发、不是最终 allow/deny，不可用于业务写或引擎调用。";

/** #92 §3.2 候选映射；`pending` 表示尚无正式 flowRoles 节点，不得在产品代码里裁决。 */
export type FlowNodeMappingStatus = "candidate" | "pending";

export type CandidateFlowNode = FlowRoleRow["node"];

export interface DrafterNodeMappingHint {
  a2Node: DrafterAuthorityNode;
  status: FlowNodeMappingStatus;
  /** 候选 flowRoles.node；`pending` 时为 undefined */
  candidateFlowNode?: CandidateFlowNode;
  pendingReason?: string;
}

const NODE_MAPPING_HINTS: DrafterNodeMappingHint[] = [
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
];

/** G/S 组合策略未冻结（#92 §3.4） */
export type ScopeStrategyDiagnostic = "pending_gs_split";

export interface FlowRoleConfigDiagnostic {
  flowRolesPresent: boolean;
  flowRoleFound: boolean;
  candidateFlowNode?: CandidateFlowNode;
  positionIds: string[];
  needPowerIds: string[];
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
  /** 是否具备方案 G 讨论中的「全局形态」证据（仍非授权） */
  globalShapeEvidence: boolean;
}

export interface NodeIndicativeCheck {
  /** T04 readiness 原样保留；附加 pending 时用 missing-config + reasons */
  indicativeReadiness: RoleReadiness;
  reasons: string[];
  /** 证据标签（appointment:/power:/flow:），不是 issuance */
  evidence: string[];
}

export interface FlowNodeReadonlyDiagnostic {
  node: DrafterAuthorityNode;
  mapping: DrafterNodeMappingHint;
  scopeStrategy: ScopeStrategyDiagnostic;
  flowRole: FlowRoleConfigDiagnostic;
  appointments: AppointmentDiagnostic;
  /** T04 解析快照（未篡改） */
  characterAuthority: CharacterAuthority;
  indicative: NodeIndicativeCheck;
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
  /** T04 resolveActionAuthority 原样输出 */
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

function mappingHint(node: DrafterAuthorityNode): DrafterNodeMappingHint {
  return NODE_MAPPING_HINTS.find((h) => h.a2Node === node) ?? {
    a2Node: node,
    status: "pending",
    pendingReason: "未知 A2 节点",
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

function powerSources(charAuth: CharacterAuthority): PowerSourceDiagnostic[] {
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

function diagnoseFlowRole(ext: OrgExt, hint: DrafterNodeMappingHint): FlowRoleConfigDiagnostic {
  const flowRolesPresent = ext.flowRoles.length > 0;
  if (hint.status === "pending" || !hint.candidateFlowNode) {
    return {
      flowRolesPresent,
      flowRoleFound: false,
      positionIds: [],
      needPowerIds: [],
      configGaps: hint.pendingReason ? [hint.pendingReason] : ["节点映射待定"],
    };
  }
  const row = ext.flowRoles.find((f) => f.node === hint.candidateFlowNode);
  if (!row) {
    return {
      flowRolesPresent,
      flowRoleFound: false,
      candidateFlowNode: hint.candidateFlowNode,
      positionIds: [],
      needPowerIds: [],
      configGaps: [`flowRoles 未配置 ${hint.candidateFlowNode} 节点`],
    };
  }
  const gaps: string[] = [];
  if (!row.positionIds.length && !row.needPowerIds?.length) {
    gaps.push(`flowRoles.${row.node} 未配置 positionIds 或 needPowerIds`);
  }
  return {
    flowRolesPresent,
    flowRoleFound: true,
    candidateFlowNode: hint.candidateFlowNode,
    positionIds: [...row.positionIds],
    needPowerIds: row.needPowerIds ? [...row.needPowerIds] : [],
    configGaps: gaps,
  };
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
  const matching = flowRole.positionIds.length
    ? appts.filter((a) => flowRole.positionIds.includes(a.positionId)).map((a) => a.positionId)
    : [];
  const gaps: string[] = [];
  if (appts.length === 0) {
    gaps.push("当前 turn 无有效任职（含人物 active、岗位 unit active、起止回合）");
  }
  if (flowRole.positionIds.length > 0 && matching.length === 0) {
    gaps.push("无任职落在 flowRoles.positionIds");
  }
  if (appointmentId && appts.length === 0) {
    gaps.push("指定 appointmentId 当前无效");
  }
  return {
    activeAppointments: appts.map((a) => ({ ...a })),
    matchingFlowPositionIds: [...new Set(matching)],
    appointmentGaps: gaps,
  };
}

function schemeSRequired(node: DrafterAuthorityNode): boolean {
  return node === "submit_review" || node === "approve_review";
}

function buildIndicative(
  node: DrafterAuthorityNode,
  hint: DrafterNodeMappingHint,
  flowRole: FlowRoleConfigDiagnostic,
  appt: AppointmentDiagnostic,
  charAuth: CharacterAuthority,
  matter: DrafterAuthorityReadonlyDiagnosticInput["matter"],
  actionAuthority: ActionAuthority | undefined,
): NodeIndicativeCheck {
  const reasons: string[] = [];
  const evidence: string[] = [...charAuth.unconfigured, ...charAuth.conflicts.map((c) => `conflict:${c}`)];

  if (hint.status === "pending") {
    reasons.push(hint.pendingReason ?? "节点映射待定");
    return { indicativeReadiness: "missing-config", reasons, evidence };
  }

  reasons.push(...flowRole.configGaps, ...appt.appointmentGaps);

  if (flowRole.flowRoleFound && flowRole.positionIds.length) {
    for (const id of appt.matchingFlowPositionIds) {
      evidence.push(`flow-position:${id}`);
    }
  }

  for (const pid of flowRole.needPowerIds) {
    const hits = charAuth.powers.filter((p) => p.powerId === pid);
    if (hits.length === 0) {
      reasons.push(`缺少权力 ${pid} 的有效片段（T04 未解析出该 powerId）`);
    } else {
      for (const h of hits) {
        evidence.push(`power:${h.powerId}@${h.source}:${h.sourceId}`);
        if (!globalShapeEvidence(h)) {
          reasons.push(`权力 ${pid} 含局部 unit/object/ledger/额度收窄，不能作为方案 G 全局节点权证据`);
        }
      }
    }
  }

  if (schemeSRequired(node)) {
    reasons.push("方案 S（事项范围权）须服务端 canonical context；G 不得作为 submit/approve 依据（#92 §3.4 待裁决）");
    if (!matter) {
      return { indicativeReadiness: "need-context", reasons: [...reasons, "未提供 matter action/context"], evidence };
    }
    const host = actionAuthority?.roles.find((r) => r.role === "host");
    if (host) {
      return {
        indicativeReadiness: host.readiness,
        reasons: [...reasons, ...host.reasons],
        evidence: [...evidence, ...host.satisfiedBy.map((s) => `requirement-host:${s}`)],
      };
    }
    return { indicativeReadiness: "missing-config", reasons, evidence };
  }

  // draft_edict / handwrite：仅报告 G 形态证据与配置缺口，不把 position 匹配当 ready
  if (reasons.some((r) => r.includes("缺少权力") || r.includes("未配置") || r.includes("无有效任职"))) {
    const readiness: RoleReadiness = reasons.some((r) => r.includes("缺少权力")) ? "need-grant" : "missing-config";
    return { indicativeReadiness: readiness, reasons, evidence };
  }
  if (charAuth.conflicts.length) {
    return { indicativeReadiness: "no-power", reasons, evidence };
  }
  // 即使有证据也不输出 ready 作为授权；用 missing-config 表示「仅诊断、未裁决」
  if (evidence.length > 0) {
    reasons.push("节点 G/S 策略与 issuance 未冻结：存在权力/任职证据，但不得据此签发");
  }
  return {
    indicativeReadiness: flowRole.configGaps.length ? "missing-config" : "need-grant",
    reasons,
    evidence,
  };
}

function snapshotExt(ext: OrgExt): string {
  return JSON.stringify(ext);
}

/**
 * 纯函数只读诊断：不修改 `ext`，不访问 DB/模型，不返回 grant/token。
 */
export function diagnoseDrafterAuthorityReadonly(
  input: DrafterAuthorityReadonlyDiagnosticInput,
): DrafterAuthorityReadonlyDiagnosticResult {
  const before = snapshotExt(input.ext);
  const { ext, characterId, turn, appointmentId, nodes } = input;

  const resolveInput = { ext, characterId, turn, appointmentId };
  const charAuth = resolveCharacterAuthority(resolveInput);

  let actionAuthority: ActionAuthority | undefined;
  let matterDiag: MatterContextDiagnostic | undefined;
  if (input.matter) {
    const m = input.matter;
    actionAuthority = resolveActionAuthority({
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
      actionAuthority,
    };
  }

  const nodeResults: FlowNodeReadonlyDiagnostic[] = nodes.map((node) => {
    const hint = mappingHint(node);
    const flowRole = diagnoseFlowRole(ext, hint);
    const appt = diagnoseAppointments(ext, characterId, turn, appointmentId, flowRole);
    const indicative = buildIndicative(node, hint, flowRole, appt, charAuth, input.matter, actionAuthority);
    return {
      node,
      mapping: hint,
      scopeStrategy: "pending_gs_split",
      flowRole,
      appointments: appt,
      characterAuthority: charAuth,
      indicative,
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

/** 测试/审计：列出逐来源权力摘要（不替代 CharacterAuthority） */
export function listPowerSourceDiagnostics(charAuth: CharacterAuthority): PowerSourceDiagnostic[] {
  return powerSources(charAuth);
}
