import { createHash, timingSafeEqual } from "node:crypto";
import { and, asc, eq, sql } from "drizzle-orm";

import { getDb } from "@/db";
import { save } from "@/db/schema";
import { dispatchInSave } from "@/engine-client/dispatch";
import { parseTickOutcome } from "@/engine-client/tick-run";
import { ambientSecrets, redactLog } from "@/lib/redact";

export const DEFAULT_MAX_BATCH_SIZE = 30;
export const DEFAULT_CONCURRENCY = 3;
export const DEFAULT_TOTAL_BUDGET_MS = 50_000;
export const DEFAULT_PER_SAVE_BUDGET_MS = 15_000;

const DAY_SLOT_RE = /^\d{4}-\d{2}-\d{2}$/;
const SLOTS_SLOT_RE = /^(?:(\d{4}-\d{2}-\d{2})@)?(早|[01]\d:[0-5]\d|2[0-3]:[0-5]\d)$/;

/**
 * 校验槽位格式语法（纯函数）。
 * - cadence=day: YYYY-MM-DD
 * - cadence=slots: [YYYY-MM-DD@]早 或 [YYYY-MM-DD@]HH:MM
 */
export function isValidSlotSyntax(slot: string): boolean {
  const trimmed = slot.trim();
  if (trimmed.length === 0) return false;
  return DAY_SLOT_RE.test(trimmed) || SLOTS_SLOT_RE.test(trimmed);
}

/**
 * 常量时间鉴权比较，防时序侧信道攻击。
 * 使用 SHA-256 哈希将两端映射为定长 32 字节 Buffer，
 * 避免不同长度直接比对引发 RangeError 或泄露密钥长度。
 */
export function verifyCronSecret(
  authHeader: string | null | undefined,
  configuredSecret: string | undefined,
): boolean {
  if (!configuredSecret || configuredSecret.length === 0) {
    return false;
  }
  if (!authHeader || !authHeader.startsWith("Bearer ")) {
    return false;
  }
  const token = authHeader.slice(7).trim();
  if (!token) {
    return false;
  }

  const hashA = createHash("sha256").update(token).digest();
  const hashB = createHash("sha256").update(configuredSecret).digest();
  return timingSafeEqual(hashA, hashB);
}

export interface CronTickOptions {
  /** 时钟函数注入（用于测试和动态倒计时） */
  now?: () => number;
  /** 单次批处理总时间预算（毫秒，默认 50_000，适配 maxDuration = 60s） */
  totalBudgetMs?: number;
  /** 单档最大执行时间预算（毫秒，默认 15_000；剩余预算低于此值时停止启动新档） */
  perSaveBudgetMs?: number;
  /** 单批最大处理存档数（默认 30） */
  maxBatchSize?: number;
  /** 并发工作者数（默认 3） */
  concurrency?: number;
  /** 显式覆盖 cronSecret 凭证（测试使用，默认读取 process.env.CRON_SECRET） */
  cronSecret?: string;
  /** 可选注入 Db 实例 */
  db?: import("@/db").Db;
}

/**
 * Cron 推进执行统计响应体：
 * - ok: 是否成功响应
 * - slot: 显式指定的槽位（未指定则不返回此字段）
 * - processed: 本次实际调度执行的存档总数（等于 advanced + alreadyDone + skippedEdict + errors）
 * - advanced: 成功推进游戏天时（产生字节改动、版本递增、且非因旨跳过）的存档数
 * - alreadyDone: 该槽此前已办过（tick_run 命中 done/skip_edict，未重推、未写档）的存档数
 * - skippedEdict: 命中因旨跳过（当天已奉旨推进，未推进回合数，记录 skip_edict）的存档数
 * - errors: 本次推进发生异常或未能落盘的存档数（单档失败不影响其他档）
 * - truncated: 是否因达到单批上限（30档）或时间预算不足（剩余时间 < 15s）而截断
 * - remaining: 剩余尚未推进的活跃有效存档总数（留待下一次定时调度推进）
 */
export interface CronTickResponseBody {
  ok: boolean;
  slot?: string;
  processed: number;
  advanced: number;
  alreadyDone: number;
  skippedEdict: number;
  errors: number;
  truncated: boolean;
  remaining: number;
}

export async function executeCronTick(
  request: Request,
  options: CronTickOptions = {},
): Promise<Response> {
  // 1. 鉴权：Fail-Closed，未配置或不匹配一律返回 401（无 DB 查询，无存档读取，无信息泄漏）
  const secret = options.cronSecret ?? process.env.CRON_SECRET;
  const authHeader = request.headers.get("authorization");
  if (!verifyCronSecret(authHeader, secret)) {
    return Response.json(
      { ok: false, error: "未授权" },
      { status: 401, headers: { "cache-control": "no-store" } },
    );
  }

  // 2. 参数解析与语法校验
  const url = new URL(request.url);
  const rawSlot = url.searchParams.get("slot");
  let requestedSlot: string | undefined;
  if (rawSlot !== null) {
    const trimmed = rawSlot.trim();
    if (!isValidSlotSyntax(trimmed)) {
      return Response.json(
        { ok: false, error: `非法槽位格式：${rawSlot}` },
        { status: 400, headers: { "cache-control": "no-store" } },
      );
    }
    requestedSlot = trimmed;
  }

  // 3. 读取待推进有效存档（满足 CLAUDE.md 规则 4，仅查 auto_on=true 且 archived=false）
  const db = options.db ?? getDb();
  const maxBatchSize = options.maxBatchSize ?? DEFAULT_MAX_BATCH_SIZE;
  const concurrency = options.concurrency ?? DEFAULT_CONCURRENCY;
  const totalBudgetMs = options.totalBudgetMs ?? DEFAULT_TOTAL_BUDGET_MS;
  const perSaveBudgetMs = options.perSaveBudgetMs ?? DEFAULT_PER_SAVE_BUDGET_MS;
  const now = options.now ?? Date.now;

  const startTime = now();

  // 统计活跃存档总数（仅推进方式为 background 且 auto_on 为真且未归档）
  const countRows = await db
    .select({ count: sql<number>`count(*)::int` })
    .from(save)
    .where(and(eq(save.advanceMode, "background"), eq(save.autoOn, true), eq(save.archived, false)));
  const totalEligible = Number(countRows[0]?.count ?? 0);

  if (totalEligible === 0) {
    const emptyBody: CronTickResponseBody = {
      ok: true,
      ...(requestedSlot ? { slot: requestedSlot } : {}),
      processed: 0,
      advanced: 0,
      alreadyDone: 0,
      skippedEdict: 0,
      errors: 0,
      truncated: false,
      remaining: 0,
    };
    return Response.json(emptyBody, { headers: { "cache-control": "no-store" } });
  }

  // 获取本批待推进存档（按 updatedAt ASC 排序，保证轮转公平性）
  const batch = await db
    .select({
      id: save.id,
      userId: save.userId,
    })
    .from(save)
    .where(and(eq(save.advanceMode, "background"), eq(save.autoOn, true), eq(save.archived, false)))
    .orderBy(asc(save.updatedAt))
    .limit(maxBatchSize);

  let nextIndex = 0;
  let processed = 0;
  let advanced = 0;
  let alreadyDone = 0;
  let skippedEdict = 0;
  let errors = 0;

  async function worker() {
    while (true) {
      // 动态时间预算截断：剩余时间不足单档最大耗时预算（15s）时，停止启动新档
      const elapsed = now() - startTime;
      const remainingTime = totalBudgetMs - elapsed;
      if (remainingTime < perSaveBudgetMs) {
        break;
      }
      const idx = nextIndex++;
      if (idx >= batch.length) {
        break;
      }
      const s = batch[idx]!;
      try {
        // 严格遵循租户隔离：以该存档所属的 save.user_id 驱动
        const result = await dispatchInSave({
          saveId: s.id,
          userId: s.userId,
          mode: "tick",
          slot: requestedSlot,
          rejectSlotsCadence: true,
        });
        processed++;
        if (result.skipped?.some((sk) => sk.kind === "slot_already_taken")) {
          alreadyDone++;
        } else if (!result.persisted) {
          if (result.code === 0) {
            // 推进后字节无变化（如引擎已记过但本槽无新字节改动，tick_run 仍已标记完成）：并入已办
            alreadyDone++;
          } else {
            errors++;
          }
        } else {
          const outcome = parseTickOutcome(result.stdout);
          if (outcome.isSkipEdict) {
            skippedEdict++;
          } else {
            advanced++;
          }
        }
      } catch (err) {
        processed++;
        errors++;
        console.error(
          `[cron/tick] 存档推进异常 (saveId: ${s.id}):`,
          redactLog(err instanceof Error ? err.stack || err.message : String(err), ambientSecrets()),
        );
      }
    }
  }

  const workerCount = Math.min(concurrency, batch.length);
  const workers = Array.from({ length: workerCount }, () => worker());
  await Promise.all(workers);

  const remaining = Math.max(0, totalEligible - processed);
  const truncated = remaining > 0;

  const responseBody: CronTickResponseBody = {
    ok: true,
    ...(requestedSlot ? { slot: requestedSlot } : {}),
    processed,
    advanced,
    alreadyDone,
    skippedEdict,
    errors,
    truncated,
    remaining,
  };

  return Response.json(responseBody, { headers: { "cache-control": "no-store" } });
}
