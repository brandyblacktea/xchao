/**
 * 组织变更的**状态呈现**（P1b-2 工单 §9）。
 *
 * 工单要求界面「区分草稿、待补条件、可执行、判定成功和封驳；正式执行前显示适用规则、
 * 时间推进与关键影响，**不提前显示变更已成功**」。
 *
 * 这五种状态不是装饰：它们各自对应一种**不同的后续动作**，混在一起会让玩家点错。
 *
 * | 状态 | 含义 | 玩家下一步 |
 * |---|---|---|
 * | `draft` | 只是存下来的想法，不生效 | 核对，或补条件 |
 * | `blocked` | 有未定规则项 / 缺归属 / 缺交接 | 补条件（清单里有具体项） |
 * | `ready` | 可执行，尚未执行 | 核对无误后执行 |
 * | `rejected` | 执行过，判定封驳 | 换方案或等待（后果已入账） |
 * | `applied` | 执行过，已生效 | 看结果；必要时撤销 |
 *
 * 本模块是纯函数：只把「方案 + 核对结果 + 执行回执」翻成给人看的状态，
 * 不下判断、不改数据。这样界面与接口对状态的认定只有一份。
 */

import type { BatchClassification, ChangeOp } from "./classify";
import type { PreviewResult } from "./enable";

export type ChangeState = "draft" | "blocked" | "ready" | "rejected" | "applied";

export interface StateView {
  state: ChangeState;
  /** 中文标签，直接显示 */
  label: string;
  /** 一句话说明「为什么是这个状态」 */
  detail: string;
  /** 执行后会推进回合吗（工单 §9「正式执行前显示…时间推进」） */
  advancesTurn: boolean;
  /** 需要掷骰吗（判定项） */
  needsJudgement: boolean;
  /** 阻断项 / 待补条件（已整理成人话） */
  blockers: string[];
  /** 影响范围（组织/岗位/任职计数） */
  impact: { units: number; positions: number; appointments: number; authority: number };
  /** 仍留任、但原职权来源被撤/未记录，需要按原职权重验的事项 */
  reviewTasks: { id: string; title: string; to: string }[];
}

const LABELS: Record<ChangeState, string> = {
  draft: "草稿（未生效）",
  blocked: "待补条件",
  ready: "可执行",
  rejected: "判定封驳（后果已入账）",
  applied: "已生效",
};

/**
 * 算状态。
 *
 * @param classification 方案分类（已带组织现状）
 * @param preview 核对结果；未核对时为 null
 * @param outcome 执行回执；未执行时为 null
 * @param savedAsDraft 这份方案是否已作为草稿存过
 */
export function stateOf(input: {
  ops: ChangeOp[];
  classification: BatchClassification;
  preview: PreviewResult | null;
  outcome: { applied: boolean; verdict?: { 结果: string } | null } | null;
  savedAsDraft: boolean;
}): StateView {
  const { ops, classification, preview, outcome } = input;
  const advancesTurn = classification.advance;
  const needsJudgement = classification.dice;
  const impact = countImpact(ops);

  const blockers: string[] = [];
  const reviewTasks = (preview?.handover?.taskPlan ?? [])
    .filter((t) => t.requiresReview)
    .map((t) => ({ id: t.id, title: t.title, to: t.to }));
  if (classification.blocked) {
    blockers.push(
      `含尚无明确规则的操作（${classification.ops
        .filter((c) => c.cls === "structural-undefined")
        .map((c) => c.op.op)
        .join("、")}），只能留草稿`,
    );
  }
  if (preview) blockers.push(...preview.blockers);

  if (outcome) {
    const applied = outcome.applied;
    return {
      state: applied ? "applied" : "rejected",
      label: applied ? LABELS.applied : LABELS.rejected,
      detail: applied
        ? needsJudgement
          ? `判定「${outcome.verdict?.结果 ?? ""}」，变更已生效`
          : "变更已生效（微调，不掷骰）"
        : `判定「${outcome.verdict?.结果 ?? ""}」，本职未行；该次判定的党争/人物影响已照常入账`,
      advancesTurn,
      needsJudgement,
      blockers,
      impact,
      reviewTasks,
    };
  }

  if (blockers.length > 0) {
    return {
      state: "blocked",
      label: LABELS.blocked,
      detail: "还不能执行；按下面列出的项补齐后重新核对",
      advancesTurn,
      needsJudgement,
      blockers,
      impact,
      reviewTasks,
    };
  }

  if (!preview) {
    return {
      state: "draft",
      label: LABELS.draft,
      detail: input.savedAsDraft ? "已存为草稿；核对通过才能执行" : "尚未核对；核对只读，不改存档",
      advancesTurn,
      needsJudgement,
      blockers,
      impact,
      reviewTasks,
    };
  }

  return {
    state: "ready",
    label: LABELS.ready,
    detail: needsJudgement
      ? `核对通过。执行时按 DC14 判定并推进一旬；封驳则本职不变、后果照常入账`
      : "核对通过。微调不掷骰、不推进；记出处并可撤销",
    advancesTurn,
    needsJudgement,
    blockers,
    impact,
    reviewTasks,
  };
}

function countImpact(ops: ChangeOp[]): StateView["impact"] {
  const out = { units: 0, positions: 0, appointments: 0, authority: 0 };
  for (const op of ops) {
    switch (op.op) {
      case "rename-unit":
      case "reparent-unit":
      case "archive-unit":
        out.units += 1;
        break;
      case "add-unit":
        out.units += 1;
        out.positions += 1;
        break;
      case "add-position":
        out.positions += 1;
        break;
      case "assign":
      case "unassign":
        out.appointments += 1;
        break;
      case "change-primary":
        out.appointments += 1;
        break;
      case "set-authority":
        out.authority += 1;
        break;
      case "grant":
      case "revoke-grant":
        out.authority += 1;
        break;
      case "enable-org-ext":
        break;
    }
  }
  return out;
}

/** 把一条 op 写成人话（核对清单用）。分类里的 `note` 负责「为什么这样判」，这里负责「改什么」。 */
export function describeOp(op: ChangeOp, names?: { characters?: Map<string, string>; positions?: Map<string, string>; units?: Map<string, string> }): string {
  const ch = (id: string) => names?.characters?.get(id) ?? id;
  const pos = (id: string) => names?.positions?.get(id) ?? id;
  const unit = (id: string) => names?.units?.get(id) ?? id;
  switch (op.op) {
    case "enable-org-ext":
      return "首次技术启用：只保全旧语义";
    case "set-authority":
      return `改职权 ${op.field} → ${typeof op.value === "object" ? JSON.stringify(op.value) : String(op.value)}`;
    case "change-primary":
      return `主职改为 ${pos(op.appointmentId)}`;
    case "assign":
      return `任 ${ch(op.characterId)} → ${pos(op.positionId)}`;
    case "unassign":
      return `免 ${ch(op.appointmentId)}${op.handoverTo ? `，由其接管在办：${ch(op.handoverTo)}` : ""}`;
    case "rename-unit":
      return `组织 ${unit(op.unitId)} 改名「${op.name}」`;
    case "reparent-unit":
      return `组织 ${unit(op.unitId)} 上级改为 ${op.parentId ? unit(op.parentId) : "（顶层）"}`;
    case "archive-unit":
      return `撤编「${unit(op.unitId)}」${op.handover ? `，在办交 ${ch(op.handover)}` : ""}`;
    case "add-unit":
      return `增设组织「${op.name}」`;
    case "add-position":
      return `在 ${unit(op.unitId)} 增设岗位「${op.name}」`;
    case "grant":
      return `授权 ${op.powerId} → ${op.subjectType === "character" ? ch(op.subjectId) : pos(op.subjectId)}`;
    case "revoke-grant":
      return `撤销授权 ${op.grantId}`;
  }
}
