/**
 * T07-P2 A1：事项归属与完整冲突集隔离核心（纯函数；未接 DB/API/授权）。
 *
 * 本模块只对调用者提供的合成证据做分类，不能证明：
 * - 输入集合完整（调用者必须在同 user/save/meeting 内自行取全）；
 * - 输入来源可信（快照/可见性/版本由调用者保证）；
 * - 用户/皇帝权限、decision 真实性、事务锁安全。
 *
 * 普通 `ServerOrdinaryDecisionEvent` 只按 pairKey/scope 匹配，不绑定快照/版本/完整集合；
 * voided `ServerVoidedRepeatDecisionEvent` 额外校验候选/旧实体/快照/版本/集合及当前
 * 策略/风险提示版本。两者都只是合成事实，不能当作真实授权或数据库当前状态证明。
 *
 * voided 风险例外（`AUTHORIZED_POSSIBLE_REPEAT_OF_VOIDED`）只是合成事实的分类：
 * 它不伪造 parent/继承，也不声称语义独立；真实 actor、风险提示送达、快照/版本/集合
 * 绑定和事务安全必须由服务端另行验证。
 *
 * 输出只是“候选分类/需继续校验”，不是开线成功、不是授权证明。
 */

export type MatterLineScope = {
  userId: string;
  saveId: string;
  meetingId: string;
};

export type MatterLineEntityKind = "resolution" | "line" | "root";

export type MatterLineEntityState =
  | "pending"
  | "active"
  | "approved"
  | "executed"
  | "rejected"
  | "withdrawn"
  | "voided"
  | "frozen";

export type MatterLineEvidenceOrigin = "server_transaction" | "legacy_history" | "unknown";

/**
 * 调用者提供的同一 scope 来源快照。
 * `sourceMessageIds` 必须是完整、去重、非空、无空白的规范 ID 集合；短 ID/子串不算。
 * 任何前后/内部空白、重复或空值都按证据不足处理，不做 trim 后的隐式等价。
 */
export type MatterLineSourceSnapshot = {
  kind: MatterLineEntityKind;
  id: string;
  /** resolution 已绑定 line 时填写；line 自身填写自己的 id。 */
  lineId: string | null;
  scope: MatterLineScope;
  sourceMessageIds: readonly string[];
  sourceVersion: string;
  sourceFingerprint: string;
  /** 服务端冻结的不可变来源快照标识；纯函数只校验非空/一致，不验真。 */
  snapshotHash: string;
  visible: boolean;
  state: MatterLineEntityState;
  origin: MatterLineEvidenceOrigin;
};

/**
 * 普通归属歧义的合成服务端 decision。
 * 纯函数只按 `scope + pairKey` 匹配；**不证明**它绑定了双方快照、版本或完整 conflict
 * set。真实接线前必须由服务端新增绑定校验/envelope，不能把匹配当授权证明。
 */
export type ServerOrdinaryDecisionEvent = {
  kind: "server_decision";
  eventId: string;
  scope: MatterLineScope;
  pairKey: string;
  decision: "authorize_independent";
  status: "committed";
  revoked: boolean;
};

/**
 * 可能重复 voided 旧事项的明确风险例外；不是“独立/可信继承”证明。
 * 除 synthetic actor/candidate/oldEntity/snapshot/conflictSetId 外，还须与调用者提供的
 * `currentContext` 的 policyVersion/riskNoticeVersion 精确一致；纯函数仍不能证明 DB 当前值、
 * 风险提示真实送达或 actor 真有权。
 */
export type ServerVoidedRepeatDecisionEvent = {
  kind: "server_decision";
  eventId: string;
  scope: MatterLineScope;
  pairKey: string;
  decision: "authorize_possible_repeat_of_voided";
  status: "committed";
  revoked: boolean;
  actorUserId: string;
  actorAuthenticated: boolean;
  candidate: { kind: "resolution"; id: string };
  oldEntity: { kind: MatterLineEntityKind; id: string };
  conflictSetId: string;
  policyVersion: string;
  riskNoticeVersion: string;
  candidateSnapshotHash: string;
  candidateSourceVersion: string;
  oldSnapshotHash: string;
  oldSourceVersion: string;
};

export type ServerDecisionEvent = ServerOrdinaryDecisionEvent | ServerVoidedRepeatDecisionEvent;

export type MatterLineConflictRelation =
  | "exact_same_source"
  | "partial_overlap"
  | "disjoint"
  | "already_inherited"
  | "evidence_insufficient"
  | "scope_mismatch";

export type MatterLineConflictStatus =
  | "requires_inherit"
  | "requires_emperor_confirmation"
  | "authorized_independent"
  | "AUTHORIZED_POSSIBLE_REPEAT_OF_VOIDED"
  | "already_inherited"
  | "historical_old_relation"
  | "blocked"
  | "insufficient_evidence";

export type MatterLineConflictPair = {
  pairKey: string;
  left: { kind: MatterLineEntityKind; id: string };
  right: { kind: MatterLineEntityKind; id: string };
  relation: MatterLineConflictRelation;
  status: MatterLineConflictStatus;
  overlapMessageIds: string[];
  leftOnlyMessageIds: string[];
  rightOnlyMessageIds: string[];
  /** 命中的合成 decision 事件 id（仅测试/后续接线；不是权限证明）。 */
  decisionEventIds: string[];
  reasons: string[];
};

export type MatterLineEvidenceOutcome =
  | "requires_inherit"
  | "requires_emperor_confirmation"
  | "insufficient_evidence"
  | "blocked"
  | "first_line_requires_server_creation_entitlement"
  | "ready_for_server_transaction"
  | "ready_for_server_transaction_with_voided_repeat_risk";

export type MatterLineEvidenceResult = {
  outcome: MatterLineEvidenceOutcome;
  /** 完整冲突集；按 pairKey 稳定排序。 */
  conflicts: MatterLineConflictPair[];
  /** 输入/证据问题；不替代调用者的审计。 */
  issues: string[];
  /** 首线候选结果：仍需要服务端提供新建资格证据，不能据此建线。 */
  firstLineCandidate: boolean;
  /** 是否存在有效的 voided 风险例外；不等于独立证明或开线成功。 */
  voidedRepeatRisk: boolean;
};

/** 调用者提供的合成“当前上下文”；仅 voided 风险例外需要，非真实数据库/送达证明。 */
export type MatterLineCurrentContext = {
  policyVersion: string;
  riskNoticeVersion: string;
};

export type MatterLineEvidenceInput = {
  candidate: MatterLineSourceSnapshot;
  /** 同一 scope 的相关 line/旧 resolution；重复实体会去重，候选自身会被排除。 */
  related: readonly MatterLineSourceSnapshot[];
  /** 合成 server decision；纯函数只做匹配，不验证真实性。 */
  decisions?: readonly ServerDecisionEvent[];
  /** voided 风险例外必须精确匹配的当前策略/风险提示版本；缺失/空值 fail-closed。 */
  currentContext?: MatterLineCurrentContext;
};

function scopeKey(scope: MatterLineScope): string {
  return `${scope.userId}\u0000${scope.saveId}\u0000${scope.meetingId}`;
}

function entityKey(entity: { kind: MatterLineEntityKind; id: string }): string {
  return `${entity.kind}:${entity.id}`;
}

function pairKeyFor(left: MatterLineSourceSnapshot, right: MatterLineSourceSnapshot): string {
  const a = entityKey(left);
  const b = entityKey(right);
  return a < b ? `${a}\u0001${b}` : `${b}\u0001${a}`;
}

function canonicalIds(ids: readonly string[]): { ok: true; ids: string[] } | { ok: false } {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const raw of ids) {
    if (typeof raw !== "string") return { ok: false };
    // 规范 ID 不允许任何空白；["m1 "] 与 ["m1"] 不得被视为不同来源或被静默等价。
    if (!raw || raw !== raw.trim() || /\s/.test(raw)) return { ok: false };
    if (seen.has(raw)) return { ok: false };
    seen.add(raw);
    out.push(raw);
  }
  if (out.length === 0) return { ok: false };
  return { ok: true, ids: out.sort() };
}

function snapshotSignature(snapshot: MatterLineSourceSnapshot): string {
  const ids = canonicalIds(snapshot.sourceMessageIds);
  return JSON.stringify({
    kind: snapshot.kind,
    id: snapshot.id,
    lineId: snapshot.lineId,
    // scope 只按固定字段序参与签名；对象属性顺序不是证据差异。
    scope: scopeKey(snapshot.scope),
    sourceMessageIds: ids.ok ? ids.ids : [...snapshot.sourceMessageIds],
    sourceVersion: snapshot.sourceVersion,
    sourceFingerprint: snapshot.sourceFingerprint,
    snapshotHash: snapshot.snapshotHash,
    visible: snapshot.visible,
    state: snapshot.state,
    origin: snapshot.origin,
  });
}

function hasCompleteSource(snapshot: MatterLineSourceSnapshot): boolean {
  if (!canonicalIds(snapshot.sourceMessageIds).ok) return false;
  if (!snapshot.sourceVersion.trim()) return false;
  if (!snapshot.sourceFingerprint.trim()) return false;
  if (!snapshot.snapshotHash.trim()) return false;
  if (!snapshot.visible) return false;
  return true;
}

function setsOfIds(ids: readonly string[]): Set<string> {
  return new Set(ids);
}

function overlapIds(a: readonly string[], b: ReadonlySet<string>): string[] {
  return a.filter((id) => b.has(id)).sort();
}

function leftOnly(a: readonly string[], b: ReadonlySet<string>): string[] {
  return a.filter((id) => !b.has(id)).sort();
}

function relationOf(
  left: ReadonlySet<string>,
  right: ReadonlySet<string>,
): "exact_same_source" | "partial_overlap" | "disjoint" {
  let overlap = 0;
  for (const id of left) if (right.has(id)) overlap += 1;
  if (overlap === 0) return "disjoint";
  if (overlap === left.size && overlap === right.size) return "exact_same_source";
  return "partial_overlap";
}

function decisionMatches(
  decision: ServerDecisionEvent,
  scope: MatterLineScope,
  pairKey: string,
): boolean {
  return decision.kind === "server_decision"
    && decision.decision === "authorize_independent"
    && decision.status === "committed"
    && decision.revoked === false
    && decision.pairKey === pairKey
    && scopeKey(decision.scope) === scopeKey(scope);
}

function conflictSetIdentity(
  candidate: MatterLineSourceSnapshot,
  entities: readonly MatterLineSourceSnapshot[],
): string {
  // 完整集合身份：所有实体按稳定 key 排序后的规范快照；只供合成事件绑定，不是 DB 证明。
  return JSON.stringify(
    [candidate, ...entities]
      .map((entity) => ({ key: entityKey(entity), signature: snapshotSignature(entity) }))
      .sort((a, b) => a.key.localeCompare(b.key)),
  );
}

/** 供测试/接线构造 `ServerVoidedRepeatDecisionEvent` 的完整集合身份；不是授权。 */
export function matterLineConflictSetId(input: Pick<MatterLineEvidenceInput, "candidate" | "related">): string {
  const normalized = normalizeEntities(input.candidate, input.related);
  return conflictSetIdentity(input.candidate, normalized.entities);
}

function voidedDecisionMatches(
  decision: ServerDecisionEvent,
  candidate: MatterLineSourceSnapshot,
  oldEntity: MatterLineSourceSnapshot,
  pairKey: string,
  conflictSetId: string,
  currentContext: MatterLineCurrentContext | undefined,
): boolean {
  if (decision.kind !== "server_decision" || decision.decision !== "authorize_possible_repeat_of_voided") {
    return false;
  }
  if (!currentContext) return false;
  if (!currentContext.policyVersion.trim() || !currentContext.riskNoticeVersion.trim()) return false;
  return decision.status === "committed"
    && decision.revoked === false
    && decision.actorAuthenticated === true
    && decision.actorUserId === candidate.scope.userId
    && decision.pairKey === pairKey
    && scopeKey(decision.scope) === scopeKey(candidate.scope)
    && decision.candidate.kind === "resolution"
    && decision.candidate.id === candidate.id
    && decision.oldEntity.kind === oldEntity.kind
    && decision.oldEntity.id === oldEntity.id
    && decision.conflictSetId === conflictSetId
    && decision.policyVersion === currentContext.policyVersion
    && decision.riskNoticeVersion === currentContext.riskNoticeVersion
    && decision.candidateSnapshotHash === candidate.snapshotHash
    && decision.candidateSourceVersion === candidate.sourceVersion
    && decision.oldSnapshotHash === oldEntity.snapshotHash
    && decision.oldSourceVersion === oldEntity.sourceVersion;
}

function result(
  outcome: MatterLineEvidenceOutcome,
  conflicts: MatterLineConflictPair[],
  issues: string[],
  firstLineCandidate = false,
  voidedRepeatRisk = false,
): MatterLineEvidenceResult {
  return {
    outcome,
    conflicts: [...conflicts].sort((a, b) => a.pairKey.localeCompare(b.pairKey)),
    issues,
    firstLineCandidate,
    voidedRepeatRisk,
  };
}

/**
 * 处理“候选自身”与重复实体：
 * - 候选自身从 related 排除；
 * - 相同实体重复且快照一致 → 去重；
 * - 相同实体重复但快照不一致 → 证据不足（不能猜哪个是真的）。
 */
function normalizeEntities(
  candidate: MatterLineSourceSnapshot,
  related: readonly MatterLineSourceSnapshot[],
): { entities: MatterLineSourceSnapshot[]; issues: string[] } {
  const issues: string[] = [];
  const byKey = new Map<string, MatterLineSourceSnapshot>();
  const signatures = new Map<string, string>();
  const candidateKey = entityKey(candidate);
  const candidateSignature = snapshotSignature(candidate);
  for (const item of related) {
    const key = entityKey(item);
    const sig = snapshotSignature(item);
    if (key === candidateKey) {
      // 只有 kind/id/scope/来源/状态/版本/可见性完全一致才可排除为“自身”；
      // 同 ID 但任何证据矛盾都必须 fail-closed，不能吞掉 frozen/跨档/误报首线。
      if (sig !== candidateSignature) {
        issues.push(`SELF_ENTITY_CONFLICT:${key}`);
      }
      continue;
    }
    const previous = byKey.get(key);
    if (previous) {
      if (signatures.get(key) !== sig) {
        issues.push(`DUPLICATE_ENTITY_CONFLICT:${key}`);
      }
      continue;
    }
    byKey.set(key, item);
    signatures.set(key, sig);
  }
  return { entities: [...byKey.values()], issues };
}

function checkScopeAndKind(
  candidate: MatterLineSourceSnapshot,
  entities: readonly MatterLineSourceSnapshot[],
): string[] {
  const issues: string[] = [];
  if (candidate.kind !== "resolution") issues.push("CANDIDATE_NOT_RESOLUTION");
  if (!hasCompleteSource(candidate)) issues.push("CANDIDATE_SOURCE_INCOMPLETE");
  if (candidate.origin !== "server_transaction") {
    issues.push(`CANDIDATE_ORIGIN_UNVERIFIED:${candidate.origin}`);
  }
  if (candidate.state === "voided" || candidate.state === "frozen") {
    issues.push(`CANDIDATE_PLACEHOLDER:${candidate.state}`);
  }
  if (candidate.state === "rejected" || candidate.state === "withdrawn") {
    issues.push(`CANDIDATE_REVISION_REQUIRED:${candidate.state}`);
  }
  for (const entity of entities) {
    if (scopeKey(entity.scope) !== scopeKey(candidate.scope)) {
      issues.push(`CROSS_SCOPE_EVIDENCE:${entityKey(entity)}`);
    }
    if (!hasCompleteSource(entity)) {
      issues.push(`SOURCE_EVIDENCE_INCOMPLETE:${entityKey(entity)}`);
    }
    if (entity.origin !== "server_transaction") {
      issues.push(`RELATED_ORIGIN_UNVERIFIED:${entity.origin}:${entityKey(entity)}`);
    }
  }
  return issues;
}

function classifyPair(
  left: MatterLineSourceSnapshot,
  right: MatterLineSourceSnapshot,
  candidate: MatterLineSourceSnapshot,
  decisions: readonly ServerDecisionEvent[],
  conflictSetId: string,
  currentContext: MatterLineCurrentContext | undefined,
): MatterLineConflictPair {
  const pairKey = pairKeyFor(left, right);
  const leftIds = setsOfIds(left.sourceMessageIds);
  const rightIds = setsOfIds(right.sourceMessageIds);
  const relation = relationOf(leftIds, rightIds);
  const base = {
    pairKey,
    left: { kind: left.kind, id: left.id },
    right: { kind: right.kind, id: right.id },
    relation,
    overlapMessageIds: overlapIds(left.sourceMessageIds, rightIds),
    leftOnlyMessageIds: leftOnly(left.sourceMessageIds, rightIds),
    rightOnlyMessageIds: leftOnly(right.sourceMessageIds, leftIds),
    decisionEventIds: [] as string[],
    reasons: [] as string[],
  };

  const blockedState = (state: MatterLineEntityState): boolean =>
    state === "voided" || state === "frozen";
  const revisionState = (state: MatterLineEntityState): boolean =>
    state === "rejected" || state === "withdrawn";
  const candidateKey = entityKey(candidate);
  const candidateIsLeft = entityKey(left) === candidateKey;
  const candidateIsRight = entityKey(right) === candidateKey;
  const candidateSide = candidateIsLeft ? left : candidateIsRight ? right : null;
  const otherSide = candidateIsLeft ? right : candidateIsRight ? left : null;
  const exactOrSameLine =
    relation === "exact_same_source"
    || (left.lineId !== null && left.lineId === right.lineId);

  // 两个旧对象之间涉及 voided 的关系不是本次新候选的授权对象；完整集合仍展示，
  // 但不阻塞本次新线。非 voided 旧对保持 #94 原有完整集合语义（避免改变既有回归）。
  if (!candidateSide && (left.state === "voided" || right.state === "voided")) {
    return {
      ...base,
      status: "historical_old_relation",
      reasons: ["VOIDED_OLD_PAIR_NOT_INVOLVING_CANDIDATE"],
    };
  }

  if (left.state === "frozen" || right.state === "frozen") {
    return {
      ...base,
      status: "blocked",
      reasons: ["FROZEN_PLACEHOLDER"],
    };
  }

  if (revisionState(left.state) || revisionState(right.state)) {
    return {
      ...base,
      status: relation === "exact_same_source" ? "requires_inherit" : "blocked",
      reasons: relation === "exact_same_source"
        ? ["REJECTED_OR_WITHDRAWN_EXACT_SOURCE_REQUIRES_INHERIT"]
        : ["REJECTED_OR_WITHDRAWN_LINEAGE"],
    };
  }

  // voided 例外只允许“候选 vs 单个旧 voided 实体”；精确同源/可信同线仍阻断。
  if (left.state === "voided" || right.state === "voided") {
    if (!candidateSide || !otherSide || otherSide.state !== "voided" || candidateSide.state === "voided") {
      return {
        ...base,
        status: "blocked",
        reasons: ["VOIDED_OLD_PAIR_OR_CANDIDATE_NOT_ELIGIBLE"],
      };
    }
    if (exactOrSameLine) {
      return {
        ...base,
        status: "blocked",
        reasons: ["VOIDED_EXACT_SOURCE_OR_SAME_LINE_BLOCKED"],
      };
    }
    const matching = decisions
      .filter((decision) => voidedDecisionMatches(
        decision,
        candidateSide,
        otherSide,
        pairKey,
        conflictSetId,
        currentContext,
      ))
      .map((decision) => decision.eventId);
    if (matching.length > 0) {
      return {
        ...base,
        status: "AUTHORIZED_POSSIBLE_REPEAT_OF_VOIDED",
        decisionEventIds: [...new Set(matching)].sort(),
        reasons: ["EXPLICIT_VOIDED_REPEAT_RISK_EXCEPTION"],
      };
    }
    return {
      ...base,
      status: "blocked",
      reasons: ["VOIDED_REPEAT_REQUIRES_EXPLICIT_RISK_EXCEPTION"],
    };
  }

  if (left.lineId !== null && left.lineId === right.lineId) {
    return {
      ...base,
      relation: "already_inherited",
      status: "already_inherited",
      reasons: ["SAME_EXISTING_LINE"],
    };
  }

  if (relation === "exact_same_source") {
    return {
      ...base,
      status: "requires_inherit",
      reasons: ["EXACT_SAME_SOURCE_REQUIRES_INHERIT"],
    };
  }

  const matching = decisions
    .filter((decision) => decisionMatches(decision, left.scope, pairKey))
    .map((decision) => decision.eventId);
  if (matching.length > 0) {
    return {
      ...base,
      status: "authorized_independent",
      decisionEventIds: [...new Set(matching)].sort(),
      reasons: ["SYNTHETIC_SERVER_DECISION_MATCHED"],
    };
  }

  return {
    ...base,
    status: "requires_emperor_confirmation",
    reasons: [
      relation === "disjoint"
        ? "DISJOINT_SOURCE_WITHOUT_INDEPENDENT_DECISION"
        : "PARTIAL_OVERLAP_REQUIRES_CONFIRMATION",
    ],
  };
}

function outcomeOf(
  conflicts: readonly MatterLineConflictPair[],
  relatedCount: number,
  candidate: MatterLineSourceSnapshot,
  baseIssues: readonly string[],
): MatterLineEvidenceOutcome {
  if (baseIssues.some((issue) =>
    issue === "CANDIDATE_NOT_RESOLUTION"
    || issue === "CANDIDATE_SOURCE_INCOMPLETE"
    || issue.startsWith("DUPLICATE_ENTITY_CONFLICT:")
    || issue.startsWith("CROSS_SCOPE_EVIDENCE:")
    || issue.startsWith("SOURCE_EVIDENCE_INCOMPLETE:")
    || issue.startsWith("SELF_ENTITY_CONFLICT:")
    || issue.startsWith("RELATED_ORIGIN_UNVERIFIED:")
    || issue.startsWith("CANDIDATE_ORIGIN_UNVERIFIED:"))) {
    return "insufficient_evidence";
  }
  if (baseIssues.some((issue) => issue.startsWith("CANDIDATE_PLACEHOLDER:"))) {
    return "blocked";
  }
  if (baseIssues.some((issue) => issue.startsWith("CANDIDATE_REVISION_REQUIRED:"))) {
    return "blocked";
  }
  if (relatedCount === 0) {
    // 空冲突集不能自动授权新独立线；无 line 也不能反推历史。
    if (candidate.lineId !== null) return "insufficient_evidence";
    return "first_line_requires_server_creation_entitlement";
  }
  if (conflicts.some((pair) => pair.status === "blocked")) return "blocked";
  if (conflicts.some((pair) => pair.status === "insufficient_evidence")) return "insufficient_evidence";
  if (conflicts.some((pair) => pair.status === "requires_inherit")) return "requires_inherit";
  if (conflicts.some((pair) => pair.status === "requires_emperor_confirmation")) {
    return "requires_emperor_confirmation";
  }
  if (conflicts.some((pair) => pair.status === "AUTHORIZED_POSSIBLE_REPEAT_OF_VOIDED")) {
    return "ready_for_server_transaction_with_voided_repeat_risk";
  }
  return "ready_for_server_transaction";
}

/**
 * 分类完整冲突集（纯函数）。
 *
 * 重要限制：
 * - `related` 必须由调用者按同 user/save/meeting 从服务端记录取全；本函数不能证明集合完整。
 * - `decisions` 是合成事件：普通 decision 只按 pairKey/scope 匹配；voided 风险 decision
 *   额外校验候选/旧实体/快照/版本/完整集合/actor/当前 policy 与 riskNotice 版本。
 *   本函数不能验证真实权限、数据库当前状态或风险提示实际送达；真实接线前必须服务端补验。
 * - 返回 `ready_for_server_transaction` 也只是“分类上可交给后续服务端事务”，不是开线/写库成功。
 */
export function classifyMatterLineEvidence(input: MatterLineEvidenceInput): MatterLineEvidenceResult {
  const normalized = normalizeEntities(input.candidate, input.related);
  const scopeIssues = checkScopeAndKind(input.candidate, normalized.entities);
  const issues = [...normalized.issues, ...scopeIssues];

  const conflicts: MatterLineConflictPair[] = [];
  const conflictSetId = conflictSetIdentity(input.candidate, normalized.entities);
  if (!issues.some((issue) =>
    issue === "CANDIDATE_NOT_RESOLUTION"
    || issue === "CANDIDATE_SOURCE_INCOMPLETE"
    || issue.startsWith("CROSS_SCOPE_EVIDENCE:")
    || issue.startsWith("SOURCE_EVIDENCE_INCOMPLETE:")
    || issue.startsWith("SELF_ENTITY_CONFLICT:")
    || issue.startsWith("RELATED_ORIGIN_UNVERIFIED:") )) {
    const entities = [input.candidate, ...normalized.entities];
    for (let i = 0; i < entities.length; i += 1) {
      for (let j = i + 1; j < entities.length; j += 1) {
        conflicts.push(classifyPair(
          entities[i]!,
          entities[j]!,
          input.candidate,
          input.decisions ?? [],
          conflictSetId,
          input.currentContext,
        ));
      }
    }
  }

  const outcome = outcomeOf(conflicts, normalized.entities.length, input.candidate, issues);
  const voidedRepeatRisk = conflicts.some((pair) => pair.status === "AUTHORIZED_POSSIBLE_REPEAT_OF_VOIDED");
  return result(
    outcome,
    conflicts,
    issues,
    outcome === "first_line_requires_server_creation_entitlement",
    voidedRepeatRisk,
  );
}

/** 便于调用者构造/测试 decision 的稳定 pair key；不是授权。 */
export function matterLinePairKey(
  left: { kind: MatterLineEntityKind; id: string },
  right: { kind: MatterLineEntityKind; id: string },
): string {
  const a = entityKey(left);
  const b = entityKey(right);
  return a < b ? `${a}\u0001${b}` : `${b}\u0001${a}`;
}
