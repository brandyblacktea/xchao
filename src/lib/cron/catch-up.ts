import { and, eq } from "drizzle-orm";

import { getDb, type Db } from "@/db";
import { save, worldState } from "@/db/schema";
import { dispatchInSaveTx } from "@/engine-client/dispatch";
import { loadFiles, type Tx } from "@/engine-client/dir";
import { getShanghaiNow, isJ9CatchupSupportedArtifact, shanghaiDate } from "@/engine-client/tick-run";
import { PlayerFacingError } from "@/lib/api-error";
import { readVersionBindingFromDir } from "@/lib/versioning/gate";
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
 * 旧制品（v1.2 / v1.3 / v1.4）兼容路径：保留逐槽 `mode: "tick"` 补算语义。
 * 不改绑定、不静默升级，完整保持每槽独立事务、每槽版本 +1、每槽备份与原叫醒规则。
 */
async function executeLegacyPerSlotCatchUp(input: {
  db: Db;
  saveId: string;
  userId: string;
  effectiveSlots: string[];
  xunPerTick: number;
  totalBudgetMs: number;
  perSlotBudgetMs: number;
  startTime: number;
  initialTurn: number;
}): Promise<{
  done: boolean;
  advancedSlots: number;
  advancedXun: number;
  remainingSlots: number;
  remainingXun: number;
  turn: number;
}> {
  const {
    db,
    saveId,
    userId,
    effectiveSlots,
    xunPerTick,
    totalBudgetMs,
    perSlotBudgetMs,
    startTime,
  } = input;

  let currentTurn = input.initialTurn;
  let advancedSlots = 0;
  let advancedXun = 0;
  let processedSlots = 0;

  for (const slot of effectiveSlots) {
    // 检查剩余时间预算：至少执行一槽后，若剩余预算不足以下一槽则截断退出
    const elapsed = Date.now() - startTime;
    if (processedSlots > 0 && elapsed > totalBudgetMs - perSlotBudgetMs) {
      break;
    }

    // 单槽独立事务执行
    const outcome = await db.transaction(async (tx) => {
      return dispatchInSaveTx(tx, {
        saveId,
        userId,
        mode: "tick",
        slot,
        rejectSlotsCadence: true,
      });
    });

    processedSlots++;
    currentTurn = outcome.turn;

    if (outcome.persisted) {
      advancedSlots++;
      advancedXun += xunPerTick;
    }
  }

  const remainingSlots = effectiveSlots.length - processedSlots;
  const remainingXun = remainingSlots * xunPerTick;
  const done = remainingSlots === 0;

  return {
    done,
    advancedSlots,
    advancedXun,
    remainingSlots,
    remainingXun,
    turn: currentTurn,
  };
}

/**
 * 执行补算（POST /api/saves/:id/catch-up）。
 * - 严格按 `system/version_binding.json` 解析实际运行制品（无绑定时使用当前制品，不看 `save.rules_version`）；
 * - 支持 J9 的制品按块调用 `dispatchInSaveTx(..., { mode: "catchup" })`，每块一个事务，块间释放行锁；
 * - 不支持 J9 的冻结旧制品（v1.2 / v1.3 / v1.4）保留原有逐槽 `tick` 兼容行为。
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

  const files = await loadFiles(db, saveId, ["world.json", "system/version_binding.json"]);
  const world = files["world.json"]
    ? (JSON.parse(files["world.json"].toString("utf8")) as Record<string, any>)
    : null;
  const cfg = ((world?.auto as Record<string, any> | undefined)?.cfg ?? {}) as Record<string, any>;
  const xunPerTick = Number(cfg.xun_per_tick ?? 1) || 1;

  // 严格按 system/version_binding.json 解析真实运行制品（无绑定使用当前制品），禁止读取 save.rules_version
  let boundArtifactId: string | undefined;
  try {
    boundArtifactId = readVersionBindingFromDir(files)?.artifactId;
  } catch {
    // 绑定文件损坏时保留给事务内 assertReadOnlyVersionGate 统一按门禁拦截
    boundArtifactId = undefined;
  }
  const supportsBatchCatchup = isJ9CatchupSupportedArtifact(boundArtifactId);

  let advancedSlots = 0;
  let advancedXun = 0;
  let remainingSlots = plan.pendingSlots;
  let remainingXun = plan.pendingXun;
  let done = false;

  if (!supportsBatchCatchup) {
    const legacyRes = await executeLegacyPerSlotCatchUp({
      db,
      saveId,
      userId,
      effectiveSlots: plan.effectiveSlots,
      xunPerTick,
      totalBudgetMs,
      perSlotBudgetMs,
      startTime,
      initialTurn: currentTurn,
    });
    currentTurn = legacyRes.turn;
    advancedSlots = legacyRes.advancedSlots;
    advancedXun = legacyRes.advancedXun;
    remainingSlots = legacyRes.remainingSlots;
    remainingXun = legacyRes.remainingXun;
    done = legacyRes.done;
  } else {
    let chunksRun = 0;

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
      if (outcome.code !== 0 && outcome.code !== 5) {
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

