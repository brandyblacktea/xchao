import { STATE_DELTA_V2_LIMITS } from "./protocol";

export interface StateDeltaV2DeadlineBudget {
  startedAtMonotonicMs: number;
  deadlineMonotonicMs: number;
  budgetMs: number;
}

/** 计算一次不滑动的绝对单调截止，40/55/60 秒取最紧值。 */
export function createStateDeltaV2DeadlineBudget(
  startedAtMonotonicMs: number,
  limits: { candidateMs?: number; serviceMs?: number; platformMs?: number } = {},
): StateDeltaV2DeadlineBudget {
  const budgetMs = Math.min(
    limits.candidateMs ?? STATE_DELTA_V2_LIMITS.candidateEndToEndMs,
    limits.serviceMs ?? STATE_DELTA_V2_LIMITS.serviceUpperBoundMs,
    limits.platformMs ?? STATE_DELTA_V2_LIMITS.platformUpperBoundMs,
  );
  return {
    startedAtMonotonicMs,
    deadlineMonotonicMs: startedAtMonotonicMs + budgetMs,
    budgetMs,
  };
}

export function remainingStateDeltaV2BudgetMs(
  budget: StateDeltaV2DeadlineBudget,
  nowMonotonicMs: number,
): number {
  return Math.max(0, budget.deadlineMonotonicMs - nowMonotonicMs);
}
