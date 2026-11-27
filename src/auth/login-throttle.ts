/**
 * 登录失败进程内退避与冷却防护（审计第二批 B2-2）。
 *
 * 说明：按 SPEC §5.9 现阶段未接入分布式 Upstash 限流，本模块提供单实例进程内的
 * 纵深退避与临时冷却（非分布式限流，不替代平台边缘限流）：
 * - 连续失败 2–4 次施以短延迟退避（200ms / 400ms / 800ms）；
 * - 连续失败达到 5 次进入指数冷却（30s → 60s → 120s → 240s，上限 300s）；
 * - 成功登录后立即清除该来源的失败计数；
 * - 内存表设上限并自动清理过期条目，防止伪造来源头导致内存膨胀。
 */

interface ThrottleEntry {
  failures: number;
  lockedUntil: number;
  lastAttemptAt: number;
}

const FAILURE_WINDOW_MS = 15 * 60 * 1000;
const LOCKOUT_THRESHOLD = 5;
const BASE_LOCKOUT_MS = 30 * 1000;
const MAX_LOCKOUT_MS = 5 * 60 * 1000;
const MAX_TRACKED_KEYS = 2048;

const entries = new Map<string, ThrottleEntry>();

/** 从请求头提取进程内退避键（优先采用平台可信转发头，其次取首跳 IP）。 */
export function extractLoginClientKey(hdrs: Pick<Headers, "get">): string {
  const raw =
    hdrs.get("x-vercel-forwarded-for") ??
    hdrs.get("x-forwarded-for") ??
    hdrs.get("x-real-ip") ??
    "";
  const first = raw.split(",")[0]?.trim() ?? "";
  return first ? first.slice(0, 128) : "default";
}

function pruneEntries(now: number): void {
  if (entries.size < MAX_TRACKED_KEYS) return;
  for (const [k, v] of entries) {
    if (now - v.lastAttemptAt > FAILURE_WINDOW_MS && now >= v.lockedUntil) {
      entries.delete(k);
    }
  }
  while (entries.size >= MAX_TRACKED_KEYS) {
    const oldest = entries.keys().next().value;
    if (oldest === undefined) break;
    entries.delete(oldest);
  }
}

/** 检查当前来源是否处于登录失败冷却期。 */
export function checkLoginThrottle(
  key: string,
  now = Date.now(),
): { allowed: true } | { allowed: false; retryAfterMs: number } {
  const entry = entries.get(key);
  if (!entry) return { allowed: true };
  if (now < entry.lockedUntil) {
    return { allowed: false, retryAfterMs: entry.lockedUntil - now };
  }
  if (now - entry.lastAttemptAt > FAILURE_WINDOW_MS) {
    entries.delete(key);
  }
  return { allowed: true };
}

/** 记录一次口令失败并返回本次应等待的退避毫秒数及是否触发冷却。 */
export function recordLoginFailure(
  key: string,
  now = Date.now(),
): { failures: number; delayMs: number; lockedUntil: number } {
  pruneEntries(now);
  const prev = entries.get(key);
  const freshWindow = !prev || (now - prev.lastAttemptAt > FAILURE_WINDOW_MS && now >= prev.lockedUntil);
  const failures = freshWindow ? 1 : prev.failures + 1;

  let lockedUntil = 0;
  let delayMs = 0;
  if (failures >= LOCKOUT_THRESHOLD) {
    const exponent = Math.min(failures - LOCKOUT_THRESHOLD, 4);
    const lockoutMs = Math.min(BASE_LOCKOUT_MS * 2 ** exponent, MAX_LOCKOUT_MS);
    lockedUntil = now + lockoutMs;
  } else if (failures >= 2) {
    delayMs = 200 * 2 ** (failures - 2);
  }

  entries.set(key, { failures, lockedUntil, lastAttemptAt: now });
  return { failures, delayMs, lockedUntil };
}

/** 登录成功后立即清空该来源的失败记录。 */
export function clearLoginFailures(key: string): void {
  entries.delete(key);
}

/** 仅供单测清空进程内状态。 */
export function resetLoginThrottleForTests(): void {
  entries.clear();
}
