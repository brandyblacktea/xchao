import { and, eq } from "drizzle-orm";

import { getDb, type Db } from "@/db";
import { save, worldState } from "@/db/schema";
import { dispatchInSaveTx } from "@/engine-client/dispatch";
import { loadFiles, type Tx } from "@/engine-client/dir";
import { getShanghaiNow, shanghaiDate } from "@/engine-client/tick-run";
import { PlayerFacingError } from "@/lib/api-error";
import { getLastSlotDate } from "./advance-mode";

export const MAX_CATCH_UP_XUN = 90;
export const DEFAULT_CATCH_UP_TOTAL_BUDGET_MS = 40_000;
export const DEFAULT_CATCH_UP_PER_SLOT_BUDGET_MS = 5_000;

export interface CatchUpPlan {
  pendingSlots: number;
  pendingXun: number;
  capped: boolean;
  abandonedSlots: number;
  fromDate: string | null;
  toDate: string | null;
  skipEdictMayReduce: true;
  undoBlockedAfter: true;
  effectiveSlots: string[];
}

export interface CatchUpExecutionResult {
  done: boolean;
  advancedSlots: number;
  advancedXun: number;
  remainingSlots: number;
  remainingXun: number;
  currentDate: string | null;
  turn: number;
}

/**
 * 日期加减天数（YYYY-MM-DD）。
 */
export function addDays(dateStr: string, days: number): string {
  const parts = dateStr.split("-").map(Number);
  const y = parts[0] ?? 0;
  const m = parts[1] ?? 1;
  const d = parts[2] ?? 1;
  const date = new Date(Date.UTC(y, m - 1, d + days));
  return date.toISOString().slice(0, 10);
}

/**
 * 生成从 startDateStr 到 endDateStr（含两端）的严格升序日期序列。
 */
export function generateDateSequence(startDateStr: string, endDateStr: string): string[] {
  if (startDateStr > endDateStr) return [];
  const list: string[] = [];
  let curr = startDateStr;
  while (curr <= endDateStr) {
    list.push(curr);
    curr = addDays(curr, 1);
  }
  return list;
}

export interface CatchUpPlanOptions {
  now?: () => Date;
}

/**
 * 计算补算计划（GET /api/saves/:id/catch-up）。
 * 纯只读：不调引擎、不写库、不领锁。
 */
export async function computeCatchUpPlan(
  db: Db | Tx,
  saveId: string,
  userId: string,
  opts?: CatchUpPlanOptions,
): Promise<CatchUpPlan> {
  const [row] = await db
    .select()
    .from(save)
    .where(and(eq(save.id, saveId), eq(save.userId, userId), eq(save.archived, false)))
    .limit(1);

  if (!row) {
    throw new PlayerFacingError("存档不存在或已归档");
  }

  if (row.advanceMode !== "lazy") {
    throw new PlayerFacingError("本存档推进方式未设置为「打开时补算」");
  }

  if (!row.autoOn) {
    throw new PlayerFacingError("自动推进已因撤销而关闭，请重新开启");
  }

  const files = await loadFiles(db, saveId, ["world.json"]);
  const world = files["world.json"]
    ? (JSON.parse(files["world.json"].toString("utf8")) as Record<string, any>)
    : null;

  const cfg = ((world?.auto as Record<string, any> | undefined)?.cfg ?? {}) as Record<string, any>;
  const cadence = (cfg.cadence === "slots" ? "slots" : "day") as "day" | "slots";
  if (cadence === "slots") {
    throw new PlayerFacingError("本存档的节律暂不支持网页推进");
  }

  const xunPerTick = Number(cfg.xun_per_tick ?? 1) || 1;
  const maxSlots = Math.floor(MAX_CATCH_UP_XUN / xunPerTick);

  const lastSlotDate = await getLastSlotDate(db, saveId, world);
  const now = opts?.now ? opts.now() : getShanghaiNow();
  const today = shanghaiDate(now);

  let candidateDates: string[];
  if (lastSlotDate) {
    const firstDate = addDays(lastSlotDate, 1);
    if (firstDate > today) {
      candidateDates = [];
    } else {
      candidateDates = generateDateSequence(firstDate, today);
    }
  } else {
    candidateDates = [today];
  }

  const n = candidateDates.length;
  let capped = false;
  let abandonedSlots = 0;
  let effectiveSlots: string[];

  if (n > maxSlots) {
    capped = true;
    abandonedSlots = n - maxSlots;
    effectiveSlots = candidateDates.slice(n - maxSlots);
  } else {
    effectiveSlots = candidateDates;
  }

  const pendingSlots = effectiveSlots.length;
  const pendingXun = pendingSlots * xunPerTick;
  const fromDate = effectiveSlots.length > 0 ? (effectiveSlots[0] ?? null) : null;
  const toDate = effectiveSlots.length > 0 ? (effectiveSlots[effectiveSlots.length - 1] ?? null) : null;

  return {
    pendingSlots,
    pendingXun,
    capped,
    abandonedSlots,
    fromDate,
    toDate,
    skipEdictMayReduce: true,
    undoBlockedAfter: true,
    effectiveSlots,
  };
}

export interface ExecuteCatchUpOptions extends CatchUpPlanOptions {
  totalBudgetMs?: number;
  perSlotBudgetMs?: number;
  maxXunPerChunk?: number;
}

/**
 * 执行补算（POST /api/saves/:id/catch-up）。
 * 按块调用 `dispatchInSaveTx(..., { mode: "catchup" })`，每块一个事务，块间释放行锁。
 * 保持 90 旬上限、advance_mode === "lazy" 前置门禁与时间预算截断。
 */
export async function executeCatchUp(
  db: Db,
  saveId: string,
  userId: string,
  opts?: ExecuteCatchUpOptions,
): Promise<CatchUpExecutionResult> {
  const plan = await computeCatchUpPlan(db, saveId, userId, opts);

  // 读取基础数据以备返回
  const [worldRow] = await db
    .select({ turn: worldState.turn, dateLabel: worldState.dateLabel })
    .from(worldState)
    .where(eq(worldState.saveId, saveId))
    .limit(1);

  let currentTurn = Number(worldRow?.turn ?? 0);
  let currentDate = worldRow?.dateLabel ?? null;

  if (plan.effectiveSlots.length === 0 || !plan.toDate) {
    return {
      done: true,
      advancedSlots: 0,
      advancedXun: 0,
      remainingSlots: 0,
      remainingXun: 0,
      currentDate,
      turn: currentTurn,
    };
  }

  const hasExplicitBudget =
    opts?.totalBudgetMs !== undefined || opts?.perSlotBudgetMs !== undefined;
  const totalBudgetMs = opts?.totalBudgetMs ?? DEFAULT_CATCH_UP_TOTAL_BUDGET_MS;
  const perSlotBudgetMs = opts?.perSlotBudgetMs ?? DEFAULT_CATCH_UP_PER_SLOT_BUDGET_MS;
  const startTime = Date.now();

  const files = await loadFiles(db, saveId, ["world.json"]);
  const world = files["world.json"]
    ? (JSON.parse(files["world.json"].toString("utf8")) as Record<string, any>)
    : null;
  const cfg = ((world?.auto as Record<string, any> | undefined)?.cfg ?? {}) as Record<string, any>;
  const xunPerTick = Number(cfg.xun_per_tick ?? 1) || 1;

  let advancedSlots = 0;
  let advancedXun = 0;
  let remainingSlots = plan.pendingSlots;
  let remainingXun = plan.pendingXun;
  let chunksRun = 0;
  let done = false;

  while (true) {
    // 下一块循环前检查剩余时间预算：至少跑完 1 块后，若剩余预算不足则截断退出（支持断点续跑）
    const elapsed = Date.now() - startTime;
    if (chunksRun > 0 && elapsed > totalBudgetMs - perSlotBudgetMs) {
      done = false;
      break;
    }

    let chunkMaxXun = Math.min(
      MAX_CATCH_UP_XUN,
      Math.max(1, opts?.maxXunPerChunk ?? MAX_CATCH_UP_XUN),
    );
    if (hasExplicitBudget) {
      const remainingMs = Math.max(0, totalBudgetMs - elapsed);
      const budgetSlots =
        perSlotBudgetMs > 0
          ? Math.max(1, Math.floor(remainingMs / perSlotBudgetMs))
          : MAX_CATCH_UP_XUN;
      chunkMaxXun = Math.min(chunkMaxXun, budgetSlots * xunPerTick);
    }

    // 单块独立事务执行，块间释放存档行锁
    const outcome = await db.transaction(async (tx) => {
      return dispatchInSaveTx(tx, {
        saveId,
        userId,
        mode: "catchup",
        catchupUntil: plan.toDate!,
        catchupMaxXun: chunkMaxXun,
        rejectSlotsCadence: true,
      });
    });

    chunksRun += 1;
    if (outcome.code !== 0) {
      throw new PlayerFacingError(
        `补算执行失败（退出码 ${outcome.code}）：${(outcome.stderr || outcome.stdout).slice(0, 200)}`,
      );
    }

    if (outcome.catchup) {
      currentTurn = outcome.catchup.turn;
      advancedSlots += outcome.catchup.advancedSlots;
      advancedXun += outcome.catchup.advancedXun;
      remainingSlots = outcome.catchup.remainingSlots;
      remainingXun = outcome.catchup.remainingXun;
      done = outcome.catchup.done;
    } else if (!outcome.persisted) {
      remainingSlots = 0;
      remainingXun = 0;
      done = true;
    } else {
      currentTurn = outcome.turn;
      remainingSlots = 0;
      remainingXun = 0;
      done = true;
    }

    if (done || !outcome.persisted) {
      break;
    }
  }

  // 刷新最新 worldState
  const [latestState] = await db
    .select({ turn: worldState.turn, dateLabel: worldState.dateLabel })
    .from(worldState)
    .where(eq(worldState.saveId, saveId))
    .limit(1);

  if (latestState) {
    currentTurn = Number(latestState.turn);
    currentDate = latestState.dateLabel;
  }

  return {
    done,
    advancedSlots,
    advancedXun,
    remainingSlots,
    remainingXun,
    currentDate,
    turn: currentTurn,
  };
}

