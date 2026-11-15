/**
 * T05 切片一：自动推进槽（tick_run）状态机、槽名规范化与执行契约。
 *
 * 核心契约（实施卡片 §2 与 §3）：
 * 1. 同一 (save_id, slot) 只能执行一次：主事务内原子抢占 (running) 与结算完成 (done / skip_edict)；
 * 2. 状态转移铁律：仅 error 可重抢；done / skip_edict 不可覆盖或再次执行；
 * 3. 失败隔离：主事务失败回滚后，独立小事务只可将 running 或 error 更新为 error，不可覆盖已办槽；
 * 4. 槽名从锁内存档配置推导：day 为 YYYY-MM-DD；slots 为 YYYY-MM-DD@槽名，上海时区；
 * 5. 零变化不写回：引擎文件完全无变化时，不写 save_file、不增 save.version、不造业务台账。
 */

import { and, eq, inArray, sql } from "drizzle-orm";

import { tickRun } from "@/db/schema";
import { redactLog } from "@/lib/redact";
import { getEngineArtifact, getEngineManifest } from "@/lib/versioning/manifest";
import type { EngineManifest } from "@/lib/versioning/schema";
import type { DirMap, Tx } from "./dir";

const PRE_J9_ARTIFACT_IDS: ReadonlySet<string> = new Set([
  "v1.2-s0-a2f4c0c",
  "v1.3-z6-210cda4",
  "v1.4-j2-4f3cf19",
]);

const PRE_J9_AUTO_PY_SHA256S: ReadonlySet<string> = new Set([
  "sha256:8bd5b821dd4ee95369d4f0eb47214b37cc6b0291a8693b66aacb54a68c6e11b6",
  "sha256:2e17cd85dc8ebb490c79c4e41de5fdf4928614b0097d2a46fa6c799b846c4d7c",
]);

/**
 * 判断指定规则制品是否支持 J9 批量离线补算（`auto catchup`）。
 *
 * - 严格按版本绑定解析出的 `artifactId`（未绑定时使用清单 `currentArtifactId`）与
 *   `engine_manifest.json` 判定，严禁读取 `save.rules_version`；
 * - 冻结的 v1.2 / v1.3 / v1.4（含对应 `auto.py` 摘要）返回 `false`，走原逐槽 `tick` 兼容路径；
 * - `v1.4.1-j9-f1bfc0f` 及后续支持 J9 的制品返回 `true`。
 */
export function isJ9CatchupSupportedArtifact(
  artifactId?: string,
  manifest?: EngineManifest,
): boolean {
  const m = manifest ?? getEngineManifest();
  const effectiveId = artifactId ?? m.currentArtifactId;
  if (PRE_J9_ARTIFACT_IDS.has(effectiveId)) {
    return false;
  }
  const artifact = getEngineArtifact(effectiveId, m);
  if (!artifact) {
    return false;
  }
  const autoPySha = artifact.pythonFiles?.["auto.py"];
  if (autoPySha && PRE_J9_AUTO_PY_SHA256S.has(autoPySha)) {
    return false;
  }
  return true;
}

export class SlotConflictError extends Error {
  constructor(message = "该时段推进已在进行中或已完成") {
    super(message);
    this.name = "SlotConflictError";
  }
}

export class InvalidSlotError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "InvalidSlotError";
  }
}

/** 获取当前时间（优先读取模拟时钟 XCHAO_NOW，测试与回放环境使用） */
export function getShanghaiNow(): Date {
  const envNow = process.env.XCHAO_NOW;
  if (envNow) {
    const d = new Date(envNow);
    if (!Number.isNaN(d.getTime())) return d;
  }
  return new Date();
}

/** 上海时区日期：YYYY-MM-DD */
export function shanghaiDate(d: Date = getShanghaiNow()): string {
  const formatter = new Intl.DateTimeFormat("en-CA", {
    timeZone: "Asia/Shanghai",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  });
  return formatter.format(d);
}

/** 上海时区时间：HH:MM */
export function shanghaiTime(d: Date = getShanghaiNow()): string {
  const formatter = new Intl.DateTimeFormat("en-GB", {
    timeZone: "Asia/Shanghai",
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  });
  return formatter.format(d);
}

/** 对 tick_slots 按一天内先后排序（"早" 最先，其余按 HH:MM） */
export function sortTickSlots(slots: string[]): string[] {
  const unique = Array.from(new Set(slots));
  return unique.sort((a, b) => {
    if (a === "早") return -1;
    if (b === "早") return 1;
    return a.localeCompare(b);
  });
}

export interface ResolveSlotResult {
  slot: string;
  cadence: "day" | "slots";
}

/**
 * 从锁内存档配置推导并校验规范化槽名（纯函数 · 方案 §2.1）。
 *
 * 规则：
 * - cadence === "day"：
 *     slot 严格为 YYYY-MM-DD。若包含 "@" 或格式非法，抛出 InvalidSlotError（AC-T05-1.4）；
 *     若未提供，默认为当天上海日期。
 * - cadence === "slots"：
 *     slot 必须匹配 tick_slots 白名单（支持传 "YYYY-MM-DD@槽名" 或纯 "槽名"）；
 *     若未提供，计算当天已过的最后一槽；若首槽未到，抛出 InvalidSlotError。
 */
export function resolveTickSlot(
  world: Record<string, any> | null,
  inputSlot?: string,
  now = getShanghaiNow(),
): ResolveSlotResult {
  const cfg = ((world?.auto as Record<string, any> | undefined)?.cfg ?? {}) as Record<string, any>;
  const cadence = (cfg.cadence === "slots" ? "slots" : "day") as "day" | "slots";

  if (cadence === "day") {
    if (inputSlot) {
      const trimmed = inputSlot.trim();
      if (trimmed.includes("@") || !/^\d{4}-\d{2}-\d{2}$/.test(trimmed)) {
        throw new InvalidSlotError("cadence=day：--slot 须为日期 YYYY-MM-DD");
      }
      return { slot: trimmed, cadence: "day" };
    }
    return { slot: shanghaiDate(now), cadence: "day" };
  }

  // cadence === "slots"
  const configuredSlots = (
    Array.isArray(cfg.tick_slots) && cfg.tick_slots.length > 0
      ? cfg.tick_slots
      : ["早", "12:00", "19:00"]
  ) as string[];
  const sorted = sortTickSlots(configuredSlots);
  const day = shanghaiDate(now);

  if (inputSlot) {
    const trimmed = inputSlot.trim();
    const m = /^(?:(\d{4}-\d{2}-\d{2})@)?(早|[01]\d:[0-5]\d|2[0-3]:[0-5]\d)$/.exec(trimmed);
    if (!m || !configuredSlots.includes(m[2]!)) {
      throw new InvalidSlotError(
        `cadence=slots：--slot 须为 ${configuredSlots.join("/")} 之一（可加日期前缀 YYYY-MM-DD@）`,
      );
    }
    const slotDay = m[1] || day;
    return { slot: `${slotDay}@${m[2]}`, cadence: "slots" };
  }

  const currentHM = shanghaiTime(now);
  const arrived = sorted.filter((s) => s === "早" || s <= currentHM);
  if (arrived.length === 0) {
    throw new InvalidSlotError(`cadence=slots：今天的首槽 ${sorted[0]} 未到；请带 --slot`);
  }
  const lastArrived = arrived[arrived.length - 1]!;
  return { slot: `${day}@${lastArrived}`, cadence: "slots" };
}

export type TickRunAcquireResult =
  | { ok: true; isRetry: boolean }
  | { ok: false; reason: "running" | "already_completed"; status: string };

/**
 * 槽位前置原子抢占（在主事务中执行 · 方案 §3.2）。
 *
 * 抢占 SQL：
 *   INSERT INTO tick_run (save_id, slot, status, created_at)
 *   VALUES ($1, $2, 'running', NOW())
 *   ON CONFLICT (save_id, slot)
 *   DO UPDATE SET status = 'running'
 *   WHERE tick_run.status = 'error'
 *   RETURNING *;
 *
 * - 返回有效行：抢占成功（新插入或从 error 重抢）；
 * - 返回空行：说明已处于 running、done、skip_edict 等状态，不可抢占。
 */
export async function acquireTickRun(
  tx: Tx,
  saveId: string,
  slot: string,
): Promise<TickRunAcquireResult> {
  const res = (await tx.execute(sql`
    INSERT INTO tick_run (save_id, slot, status, created_at)
    VALUES (${saveId}, ${slot}, 'running', NOW())
    ON CONFLICT (save_id, slot)
    DO UPDATE SET status = 'running'
    WHERE tick_run.status = 'error'
    RETURNING save_id, slot, status;
  `)) as unknown;

  const rows = (Array.isArray(res) ? res : (res as any)?.rows ?? []) as Array<{
    save_id: string;
    slot: string;
    status: string;
  }>;
  if (rows.length > 0) {
    return { ok: true, isRetry: false };
  }

  // 冲突发生且当前状态非 error：检查实际状态
  const [existing] = await tx
    .select({ status: tickRun.status })
    .from(tickRun)
    .where(and(eq(tickRun.saveId, saveId), eq(tickRun.slot, slot)))
    .limit(1);

  if (existing?.status === "running") {
    return { ok: false, reason: "running", status: "running" };
  }
  return { ok: false, reason: "already_completed", status: existing?.status ?? "unknown" };
}

/**
 * 在主事务中完成槽状态流转（done 或 skip_edict）。
 */
export async function completeTickRun(
  tx: Tx,
  saveId: string,
  slot: string,
  info: {
    status: "done" | "skip_edict" | "missed";
    turnFrom?: number | null;
    turnTo?: number | null;
    woke?: unknown;
  },
): Promise<void> {
  await tx
    .update(tickRun)
    .set({
      status: info.status,
      turnFrom: info.turnFrom ?? null,
      turnTo: info.turnTo ?? null,
      woke: info.woke ? JSON.stringify(info.woke) : null,
    })
    .where(and(eq(tickRun.saveId, saveId), eq(tickRun.slot, slot)));
}

/**
 * 主事务内部将本次 running 槽位标记为 error（事务提交时生效）。
 *
 * 仅用于主事务未发生异常、但引擎返回非持久化代码（rc !== 0 或 files === null）时。
 * 此时本事务持有该槽位的 running 状态，直接在 tx 内更新为 error。
 */
export async function markTickRunErrorInTx(
  tx: Tx,
  saveId: string,
  slot: string,
  incidentId: string,
  errorSummary?: string,
): Promise<void> {
  console.error(
    redactLog(
      JSON.stringify({
        level: "error",
        tag: "tick_run_error_in_tx",
        incidentId,
        saveId,
        slot,
        summary: (errorSummary ?? "推进执行异常").slice(0, 300),
        at: new Date().toISOString(),
      }),
    ),
  );

  await tx.execute(sql`
    UPDATE tick_run
    SET status = 'error'
    WHERE save_id = ${saveId} AND slot = ${slot} AND status = 'running';
  `);
}

/**
 * 主事务回滚后，在独立小事务中补记 error 状态（审阅 R2 返修）。
 *
 * 铁律（收口契约）：
 * 1. 因为主事务已完整回滚，主事务插入的 running 行已被抹去；
 * 2. 此处只能插入新 error 行，或在冲突时更新原有的 error 行；
 * 3. 绝对不能覆盖任何人的 running 状态（若有并发抢占者），更绝对不能覆盖已完成（done / skip_edict）的槽位！
 */
export async function recordPostRollbackTickRunError(
  dbOrTx: Tx | import("@/db").Db,
  saveId: string,
  slot: string,
  incidentId: string,
  errorSummary?: string,
): Promise<void> {
  console.error(
    redactLog(
      JSON.stringify({
        level: "error",
        tag: "tick_run_error_post_rollback",
        incidentId,
        saveId,
        slot,
        summary: (errorSummary ?? "主事务回滚后补记推进异常").slice(0, 300),
        at: new Date().toISOString(),
      }),
    ),
  );

  await dbOrTx.execute(sql`
    INSERT INTO tick_run (save_id, slot, status, created_at)
    VALUES (${saveId}, ${slot}, 'error', NOW())
    ON CONFLICT (save_id, slot)
    DO UPDATE SET status = 'error'
    WHERE tick_run.status = 'error';
  `);
}

export const recordTickRunError = recordPostRollbackTickRunError;

/**
 * 差分变化断言（纯函数 · 方案 §2.2 / §3.3）。
 *
 * 判定最终回包相对于加载的 loadedFiles 是否有任何真实字节改变：
 * - deletes 包含任何路径 → 有变化
 * - returnedFiles 存在新文件 → 有变化
 * - returnedFiles 存在字节内容不同的文件 → 有变化
 * - 否则 → 完全无变化（如同槽重复命中 _tick_done）
 */
export function hasByteChanges(
  loadedFiles: DirMap,
  returnedFiles: DirMap,
  deletes: string[] = [],
): boolean {
  const effectiveDeletes = deletes.filter((d) => d !== ".auto.lock");
  if (effectiveDeletes.length > 0) return true;

  for (const [p, buf] of Object.entries(returnedFiles)) {
    if (p === ".auto.lock") continue;
    const beforeBuf = loadedFiles[p];
    if (!beforeBuf) return true; // 新增文件（如备份、收件箱新文件）
    if (Buffer.compare(buf, beforeBuf) !== 0) return true; // 内容修改
  }

  return false;
}

export interface TickOutcome {
  status: "done" | "skip_edict" | "missed";
  isSkipEdict: boolean;
  isNonAdvanceDay: boolean;
  isMissed: boolean;
  turn?: number;
  woke: string[];
}

/**
 * 从 ticks.jsonl（优先匹配指定 slot，未传则倒序取最新）与 stdout 解析推进场景与状态。
 */
export function getTickOutcomeForSlot(
  ticksBuffer: Buffer | undefined,
  slot?: string,
  stdout = "",
): TickOutcome {
  const result: TickOutcome = {
    status: "done",
    isSkipEdict: false,
    isNonAdvanceDay: false,
    isMissed: false,
    woke: [],
  };

  if (ticksBuffer) {
    const lines = ticksBuffer
      .toString("utf8")
      .split("\n")
      .map((l) => l.trim())
      .filter((l) => l.length > 0);

    for (let i = lines.length - 1; i >= 0; i -= 1) {
      try {
        const row = JSON.parse(lines[i]!) as Record<string, any>;
        if (!slot || row["slot"] === slot) {
          if (row["r"] === "已由旨意推进") {
            result.status = "skip_edict";
            result.isSkipEdict = true;
          } else if (row["r"] === "非推进日") {
            result.status = "done";
            result.isNonAdvanceDay = true;
          } else if (row["r"] === "缺") {
            result.status = "missed";
            result.isMissed = true;
          } else {
            result.status = "done";
          }
          if (typeof row["turn"] === "number") {
            result.turn = row["turn"];
          }
          if (Array.isArray(row["wake"])) {
            result.woke = row["wake"].map(String);
          }
          return result;
        }
      } catch {
        // 单行解析失败继续往前找
      }
    }
  }

  if (
    stdout.includes("已奉旨推进") ||
    stdout.includes("已由旨意推进") ||
    stdout.includes("不再空推")
  ) {
    result.status = "skip_edict";
    result.isSkipEdict = true;
  } else if (stdout.includes("非推进日")) {
    result.status = "done";
    result.isNonAdvanceDay = true;
  }

  const m = /唤醒谁:\s*([^\n]+)/.exec(stdout);
  if (m && m[1] && m[1].trim() !== "无") {
    result.woke = m[1].split(/[、,，\s]+/).filter((x) => x.length > 0);
  }

  return result;
}

/**
 * 从引擎输出与 ticks.jsonl 解析推进场景与叫醒名单（兼容既有调用点）。
 */
export function parseTickOutcome(stdout: string, ticksBuffer?: Buffer): TickOutcome {
  return getTickOutcomeForSlot(ticksBuffer, undefined, stdout);
}

/**
 * 从推进前后 ticks.jsonl 的差分中提取新产生的“缺”槽位（T05 技术方案 §5.2 与裁决第 1 问）。
 */
export function extractMissedSlots(
  beforeTicksJsonl?: Buffer | null,
  afterTicksJsonl?: Buffer | null,
): string[] {
  if (!afterTicksJsonl) return [];
  const beforeText = beforeTicksJsonl ? beforeTicksJsonl.toString("utf8") : "";
  const afterText = afterTicksJsonl.toString("utf8");
  if (beforeText === afterText) return [];

  const beforeLines = new Set(beforeText.split("\n").filter((l) => l.trim().length > 0));
  const afterLines = afterText.split("\n").filter((l) => l.trim().length > 0);

  const missed: string[] = [];
  for (const line of afterLines) {
    if (beforeLines.has(line)) continue;
    try {
      const obj = JSON.parse(line);
      if (obj && obj.r === "缺" && typeof obj.slot === "string") {
        missed.push(obj.slot);
      }
    } catch {
      // 忽略无法解析的脏行
    }
  }
  return missed;
}

export interface CatchupTickEntry {
  slot: string;
  status: "done" | "skip_edict" | "missed";
  turnFrom: number;
  turnTo: number;
  woke: string[] | null;
}

/**
 * 比较补算前后的 ticks.jsonl，提取本次新增记录并映射为 tick_run 行：
 * - r === "补" / "非推进日" / "推进" -> status = "done"
 * - r === "已由旨意推进" -> status = "skip_edict"
 * - r === "缺" -> status = "missed"
 */
export function extractCatchupTickEntries(
  beforeTicksJsonl?: Buffer | null,
  afterTicksJsonl?: Buffer | null,
  initialTurn = 0,
): CatchupTickEntry[] {
  if (!afterTicksJsonl) return [];
  const beforeText = beforeTicksJsonl ? beforeTicksJsonl.toString("utf8") : "";
  const afterText = afterTicksJsonl.toString("utf8");
  if (!afterText || beforeText === afterText) return [];

  const beforeLines = beforeText
    .split("\n")
    .map((l) => l.trim())
    .filter((l) => l.length > 0);
  const afterLines = afterText
    .split("\n")
    .map((l) => l.trim())
    .filter((l) => l.length > 0);

  let newLines: string[];
  if (
    afterLines.length >= beforeLines.length &&
    beforeLines.every((line, idx) => afterLines[idx] === line)
  ) {
    newLines = afterLines.slice(beforeLines.length);
  } else {
    const counts = new Map<string, number>();
    for (const l of beforeLines) {
      counts.set(l, (counts.get(l) ?? 0) + 1);
    }
    newLines = [];
    for (const l of afterLines) {
      const c = counts.get(l) ?? 0;
      if (c > 0) {
        counts.set(l, c - 1);
      } else {
        newLines.push(l);
      }
    }
  }

  const entries: CatchupTickEntry[] = [];
  let runningTurn = initialTurn;

  for (const line of newLines) {
    try {
      const obj = JSON.parse(line) as Record<string, any>;
      const slot = obj["slot"];
      const r = obj["r"];
      if (typeof slot !== "string" || !slot) continue;

      if (r === "补" || r === "推进") {
        const turnFrom = runningTurn;
        const turnTo = typeof obj["turn"] === "number" ? obj["turn"] : runningTurn;
        runningTurn = turnTo;
        const woke = Array.isArray(obj["wake"]) ? obj["wake"].map(String) : [];
        entries.push({ slot, status: "done", turnFrom, turnTo, woke });
      } else if (r === "非推进日") {
        entries.push({
          slot,
          status: "done",
          turnFrom: runningTurn,
          turnTo: runningTurn,
          woke: [],
        });
      } else if (r === "已由旨意推进") {
        const turnFrom = runningTurn;
        const turnTo = typeof obj["turn"] === "number" ? obj["turn"] : runningTurn;
        runningTurn = turnTo;
        const woke = Array.isArray(obj["wake"]) ? obj["wake"].map(String) : [];
        entries.push({ slot, status: "skip_edict", turnFrom, turnTo, woke });
      } else if (r === "缺") {
        entries.push({
          slot,
          status: "missed",
          turnFrom: runningTurn,
          turnTo: runningTurn,
          woke: null,
        });
      }
    } catch {
      // 忽略无法解析的脏行
    }
  }

  return entries;
}

/**
 * 在同一事务内把本次补算新增的 ticks.jsonl 记录同步写入 tick_run 表。
 */
export async function syncCatchupTickRunsTx(
  tx: Tx,
  saveId: string,
  entries: readonly CatchupTickEntry[],
): Promise<void> {
  for (const entry of entries) {
    await tx
      .insert(tickRun)
      .values({
        saveId,
        slot: entry.slot,
        status: entry.status,
        turnFrom: entry.turnFrom,
        turnTo: entry.turnTo,
        woke: entry.woke,
      })
      .onConflictDoUpdate({
        target: [tickRun.saveId, tickRun.slot],
        set: {
          status: entry.status,
          turnFrom: entry.turnFrom,
          turnTo: entry.turnTo,
          woke: entry.woke,
        },
        where: sql`${tickRun.status} not in ('done', 'skip_edict')`,
      });
  }
}

