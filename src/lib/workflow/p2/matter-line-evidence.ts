/**
 * T07-P2 A1：事项归属与完整冲突集隔离核心（纯函数；未接 DB/API/授权）。
 *
 * 本模块只对调用者提供的合成证据做分类，不能证明：
 * - 输入集合完整（调用者必须在同 user/save/meeting 内自行取全）；
 * - 输入来源可信（快照/可见性/版本由调用者保证）；
 * - 用户/皇帝权限、decision 真实性、事务锁安全。
 *
 * 合成 `ServerDecisionEvent` **只按 pairKey/scope 匹配**；本模块不校验它是否绑定双方
 * 快照、版本或完整冲突集合。真实接线前必须由服务端验证这些绑定（或扩展 envelope 并在
 * 核心校验）；不能把本模块的匹配结果当作真实授权/版本绑定证明。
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
 * 合成的服务端 decision 事件（测试/后续接线抽象）。
 * 不是客户端 bool；纯函数无法验证其真实性、签名或数据库落库。
 *
 * 本核心只按 `scope + pairKey` 匹配；**不证明**该事件绑定了双方快照、版本或完整
 * conflict set。真实接线前必须由服务端新增绑定校验/envelope，不能把匹配当授权证明。
 */
export type ServerDecisionEvent = {
  kind: "server_decision";
  eventId: string;
  scope: MatterLineScope;
  pairKey: string;
  decision: "authorize_independent";
  status: "committed";
  revoked: boolean;
};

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
  | "already_inherited"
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
  | "ready_for_server_transaction";

export type MatterLineEvidenceResult = {
  outcome: MatterLineEvidenceOutcome;
  /** 完整冲突集；按 pairKey 稳定排序。 */
  conflicts: MatterLineConflictPair[];
  /** 输入/证据问题；不替代调用者的审计。 */
  issues: string[];
  /** 首线候选结果：仍需要服务端提供新建资格证据，不能据此建线。 */
  firstLineCandidate: boolean;
};

export type MatterLineEvidenceInput = {
  candidate: MatterLineSourceSnapshot;
  /** 同一 scope 的相关 line/旧 resolution；重复实体会去重，候选自身会被排除。 */
  related: readonly MatterLineSourceSnapshot[];
  /** 合成 server decision；纯函数只做匹配，不验证真实性。 */
  decisions?: readonly ServerDecisionEvent[];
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
    && decision.status === "committed"
    && decision.revoked === false
    && decision.decision === "authorize_independent"
    && decision.pairKey === pairKey
    && scopeKey(decision.scope) === scopeKey(scope);
}

function result(
  outcome: MatterLineEvidenceOutcome,
  conflicts: MatterLineConflictPair[],
  issues: string[],
  firstLineCandidate = false,
): MatterLineEvidenceResult {
  return {
    outcome,
    conflicts: [...conflicts].sort((a, b) => a.pairKey.localeCompare(b.pairKey)),
    issues,
    firstLineCandidate,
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
  decisions: readonly ServerDecisionEvent[],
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

  if (blockedState(left.state) || blockedState(right.state)) {
    return {
      ...base,
      status: "blocked",
      reasons: ["VOIDED_OR_FROZEN_PLACEHOLDER"],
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
  return "ready_for_server_transaction";
}

/**
 * 分类完整冲突集（纯函数）。
 *
 * 重要限制：
 * - `related` 必须由调用者按同 user/save/meeting 从服务端记录取全；本函数不能证明集合完整。
 * - `decisions` 只是合成/调用者提供的服务端事件抽象；本函数只按 pairKey/scope 匹配，
 *   不验证真实权限、快照/版本/完整集合绑定或落库；真实接线前必须由服务端补验。
 * - 返回 `ready_for_server_transaction` 也只是“分类上可交给后续服务端事务”，不是开线/写库成功。
 */
export function classifyMatterLineEvidence(input: MatterLineEvidenceInput): MatterLineEvidenceResult {
  const normalized = normalizeEntities(input.candidate, input.related);
  const scopeIssues = checkScopeAndKind(input.candidate, normalized.entities);
  const issues = [...normalized.issues, ...scopeIssues];

  const conflicts: MatterLineConflictPair[] = [];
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
        conflicts.push(classifyPair(entities[i]!, entities[j]!, input.decisions ?? []));
      }
    }
  }

  const outcome = outcomeOf(conflicts, normalized.entities.length, input.candidate, issues);
  return result(
    outcome,
    conflicts,
    issues,
    outcome === "first_line_requires_server_creation_entitlement",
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
