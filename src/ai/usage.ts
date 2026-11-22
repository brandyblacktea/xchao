import { getDb } from "@/db";
import { llmUsage } from "@/db/schema";
import { ambientSecrets, redactLog } from "@/lib/redact";

/**
 * 用量记录（SPEC §5.7 末条：每次调用记 `llm_usage`）。
 *
 * 两条纪律：
 * - **失败不能影响主流程**：结算与旬报都已完成，写一条用量失败不该让玩家看到报错。
 *   这里吞掉异常，只往 stderr 留一行。
 * - **永不出现 key 与原文**（§5.12）：只记 stage / model / tokens / 耗时 / 成败。
 */

export interface UsageRecord {
  saveId?: string | null;
  userId?: string | null;
  stage: string;
  model: string;
  tokensIn?: number | null;
  tokensOut?: number | null;
  /** 历史预留字段：玩家自带 key 后不计美元费用（SPEC §5.7），未传时固定落 "0" */
  costUsd?: number | null;
  ms: number;
  ok: boolean;
}

export async function recordUsage(rec: UsageRecord): Promise<void> {
  try {
    const db = getDb();
    await db.insert(llmUsage).values({
      saveId: rec.saveId ?? null,
      userId: rec.userId ?? null,
      stage: rec.stage,
      model: rec.model,
      tokensIn: rec.tokensIn ?? 0,
      tokensOut: rec.tokensOut ?? 0,
      costUsd: rec.costUsd == null ? "0" : rec.costUsd.toFixed(6),
      ms: rec.ms,
      ok: rec.ok,
    });
  } catch (err) {
    // 日志脱敏（SPEC §5.12）：驱动报错里常带连接串口令，原样写进日志等于泄漏
    console.error("[llm_usage] 写入失败：", redactLog(err, ambientSecrets()));
  }
}

/**
 * 预留辅助函数：计算上海时区当日零点（供后续若启用每档每日调用次数上限时使用；
 * 当前每日次数限额已后置，见 SPEC §5.9）。
 */
export function shanghaiDayStart(now = new Date()): Date {
  // Asia/Shanghai 恒为 UTC+8，且无夏令时——直接减 8 小时再取当日零点即可，
  // 不引时区库（本项目其他地方的日期也是这个口径）。
  const shifted = new Date(now.getTime() + 8 * 3600_000);
  const y = shifted.getUTCFullYear();
  const m = shifted.getUTCMonth();
  const d = shifted.getUTCDate();
  return new Date(Date.UTC(y, m, d, 0, 0, 0) - 8 * 3600_000);
}
