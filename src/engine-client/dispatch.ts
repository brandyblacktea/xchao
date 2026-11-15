/**
 * 真实事件派单的执行（P1b-2 工单 §7）。
 *
 * 为什么单独一条路径，不复用 `runInSave`：
 * `runInSave` 落库是「跑引擎 → 写目录 → 提交」，中间没有留出写收件箱的位置。
 * 而本期的派单必须在**同一个事务**里同时落「世界 + 收件箱」，否则会出现
 * 「回合推进了、单没派出去」或反过来（工单 §8 末条：不留半份）。
 *
 * 所以这里重做一遍那段编排，但每一处都与 `runInSave` 同口径：
 * `SELECT … FOR UPDATE` 行锁（`runInSave` 第 1 步）、只落 0/5（`PERSIST_CODES`）、
 * `mergeBackups`、`orgWriteBlocked`、`writeDir`、版本 +1。
 *
 * 派单用的是**引擎本来就会产生的事件**：
 * - `event`：`sim.py event`——真掷一次随机事件（七类之一），有存档改动；
 * - `tick`：`sim.py tick --slot`——真推一旬，事件由 `post_advance` 路由。
 *
 * 事件抽取在 Python（`api/org/dispatch.py:extract` → `auto.extract`），
 * 收件人在 TS（`deliver.ts`，按组织 ID → 岗位 ID → 当前任职）。
 * 这样「事件的种类与文本」只有引擎一个真相，「谁是收件人」只有 org_ext 一个真相。
 */

import { and, eq, sql } from "drizzle-orm";

import { getDb } from "@/db";
import { save } from "@/db/schema";
import { appendEventLogTx } from "@/ai/edict";
import { ambientSecrets, redactLog } from "@/lib/redact";
import { callEngine, type EngineResult } from "@/engine-client/client";
import {
  dirToPayload,
  listDirEntries,
  loadFiles,
  payloadToDir,
  writeDirDelta,
  type DirMap,
  type Tx,
} from "./dir";
import { computeDirDelta, loadEngineTransportFiles, selectEnginePathsForTransport } from "@/engine-client/transport-delta";
import { assertReadOnlyVersionGate, readVersionBindingFromDir } from "@/lib/versioning/gate";
import { orgWriteBlocked } from "@/lib/org/write-guard";
import { extractEvents, routeOf } from "@/lib/org/engine-events";
import { deliverEvent, type DeliveryRecord, type EngineEvent } from "@/lib/org/deliver";
import { appendInbox } from "@/lib/org/inbox";
import { orgAnchor } from "@/lib/org/changes/anchor";
import { buildReceipt, worldDigest } from "@/lib/org/changes/receipt";
import {
  changedBackupPaths,
  deleteBackupLinks,
  recordAction,
  recordBackupLinks,
  removedBackupPaths,
} from "@/lib/org/changes/undo-ledger";
import { eventOwner, redeliverEngineEvents } from "@/lib/org/redeliver";
import { readOrgExt } from "@/lib/org/schema";
import type { OrgExt } from "@/lib/org/schema";
import {
  acquireTickRun,
  completeTickRun,
  extractCatchupTickEntries,
  extractMissedSlots,
  getTickOutcomeForSlot,
  hasByteChanges,
  InvalidSlotError,
  isJ9CatchupSupportedArtifact,
  markTickRunErrorInTx,
  parseTickOutcome,
  recordPostRollbackTickRunError,
  recordTickRunError,
  resolveTickSlot,
  SlotConflictError,
  syncCatchupTickRunsTx,
} from "./tick-run";
import { PlayerFacingError } from "@/lib/api-error";

export interface DispatchContext {
  /** 锁内推导并规范化后的实际槽名 */
  resolvedSlot?: string;
  /** 是否已通过所有前置门禁并成功抢占为 running */
  slotAcquired?: boolean;
}

export interface DispatchOptions {
  saveId: string;
  /** `event` 只掷一次随机事件（不推进）；`tick` 推一旬；`catchup` 离线补算 */
  mode: "event" | "tick" | "catchup";
  slot?: string;
  /** 离线补算截止日期（YYYY-MM-DD，mode === "catchup" 时必填） */
  catchupUntil?: string;
  /** 单块补算最大旬数（1..90，mode === "catchup" 时默认 90） */
  catchupMaxXun?: number;
  /** 可复现种子（只对 `event` 有效；引擎 `--seed` 要整数） */
  seed?: number;
  /** 抄送（司礼监）；已解析成引擎人名 */
  cc?: string[];
  expectedVersion?: number;
  /** 所属用户；给了就与 saveId 一起过滤（写接口必须带）。 */
  userId?: string;
  /** 触发它的幂等键（作用域化后），只记进台账便于把回执对上；不参与业务判断。 */
  idempotencyKey?: string | null;
  timeout?: number;
  artifactId?: string;
  /** 调度执行上下文（记录锁内解析槽与抢占状态，供异常回滚后可靠补记） */
  context?: DispatchContext;
  /** 网页推进门禁：若为 true 且存档 cadence 为 slots，前置拒绝推进 */
  rejectSlotsCadence?: boolean;
}

export interface DispatchResult {
  code: number;
  stdout: string;
  stderr: string;
  ms: number;
  version: number;
  persisted: boolean;
  /** 引擎抽出来的事件（原始） */
  events: EngineEvent[];
  /** 实际投出的收件记录 */
  records: DeliveryRecord[];
  /** 解析失败（出缺/歧义）——没投给任何人 */
  failures: { kind: string; subject: string; reason: string; message: string }[];
  /** 没有路由配置而被跳过的事件类 */
  skipped: { kind: string; reason: string }[];
  turn: number;
  orgRevision: number | null;
  /**
   * R4：派单时的组织锚点（`org_ext` 规范化摘要 + 版本）。
   * 撤销后回放时用它判断「当时的组织状态是否还在」，不靠 save.version。
   */
  org_anchor?: { orgRevision: number | null; digest: string };
  /**
   * 世界状态证据（复验 B3）：派单**不改 org_ext**，所以撤销之后组织摘要一字不变，
   * 单靠 `org_anchor` 判断不出「这次派单已撤回」。回执改记动作前后的 world 摘要
   * 与回合，见 `src/lib/org/changes/receipt.ts`。
   */
  receipt?: import("@/lib/org/changes/receipt").ActionReceipt;
  /**
   * 这次派单落库后的存档版本。回放时按它去台账里查「这一笔是否已被撤销」——
   * 这是审阅 A-1 要求的**持久关联**，不再靠当前世界摘要猜。
   */
  ledgerVersion?: number;
  /** 同步写入起居注的序号（D-09） */
  eventLogSeq?: number;
  /** 同步写入起居注的全部序号（支持一次推进多旬，R1） */
  eventLogSeqs?: number[];
  /** 规范化槽名（T05 切片一：推进所使用的标准槽名） */
  slot?: string;
  /** 离线补算引擎摘要（仅 mode === "catchup" 返回） */
  catchup?: {
    done: boolean;
    advancedSlots: number;
    advancedXun: number;
    remainingSlots: number;
    remainingXun: number;
    abandonedSlots: number;
    turn: number;
    date: string;
  };
}

const PERSIST_CODES = new Set([0, 5]);

function parseCatchupStdout(stdout: string): DispatchResult["catchup"] | undefined {
  const text = stdout.trim();
  if (!text.startsWith("{")) return undefined;
  try {
    const obj = JSON.parse(text) as Record<string, unknown>;
    return {
      done: Boolean(obj["done"]),
      advancedSlots: Number(obj["advanced_slots"] ?? 0),
      advancedXun: Number(obj["advanced_xun"] ?? 0),
      remainingSlots: Number(obj["remaining_slots"] ?? 0),
      remainingXun: Number(obj["remaining_xun"] ?? 0),
      abandonedSlots: Number(obj["abandoned_slots"] ?? 0),
      turn: Number(obj["turn"] ?? 0),
      date: String(obj["date"] ?? ""),
    };
  } catch {
    return undefined;
  }
}

const CATCHUP_RECORDED_RESULTS = new Set(["推进", "已由旨意推进", "非推进日", "补", "缺"]);

/**
 * 若旧制品（v1.2/v1.3/v1.4）曾在后来的日期执行过按槽补推（`tick --slot <往期日期>`），
 * 其 `post_advance` 会把 `world.auto.last_adv.date` 写成执行当天的现实日期 `today()`，
 * 即使 `ticks.jsonl` 实际仅推至更早的槽日。跨制品升级到 J9 后若继续补算剩余槽位，
 * `auto catchup` 会取 `max(ticks_last, last_adv.date)` 而误跳剩余槽位。
 * 仅在传给引擎的临时 payload 中把 `last_adv.date` 对齐到 `ticks.jsonl` 最大槽日（不改 `loadedFiles` 基线）。
 */
function buildCatchupEnginePayload(
  payload: Record<string, string>,
  loadedFiles: DirMap,
  catchupUntil: string,
): Record<string, string> {
  const ticksBuf = loadedFiles["ticks.jsonl"];
  const worldBuf = loadedFiles["world.json"];
  if (!ticksBuf || !worldBuf) return payload;

  let ticksLast: string | null = null;
  for (const line of ticksBuf.toString("utf8").split("\n")) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      const obj = JSON.parse(trimmed) as Record<string, unknown>;
      const slot = obj["slot"];
      const r = obj["r"];
      if (
        typeof r === "string" &&
        CATCHUP_RECORDED_RESULTS.has(r) &&
        typeof slot === "string" &&
        /^\d{4}-\d{2}-\d{2}$/.test(slot)
      ) {
        if (ticksLast === null || slot > ticksLast) {
          ticksLast = slot;
        }
      }
    } catch {
      // 忽略损坏行
    }
  }
  if (!ticksLast || ticksLast >= catchupUntil) return payload;

  try {
    const worldObj = JSON.parse(worldBuf.toString("utf8")) as Record<string, any>;
    const lastAdv = worldObj?.["auto"]?.["last_adv"] as Record<string, any> | undefined;
    const laDate = typeof lastAdv?.["date"] === "string" ? lastAdv["date"].slice(0, 10) : "";
    if (
      lastAdv?.["kind"] !== "tick" ||
      !/^\d{4}-\d{2}-\d{2}$/.test(laDate) ||
      ticksLast >= laDate
    ) {
      return payload;
    }

    const clonedWorld = JSON.parse(JSON.stringify(worldObj)) as Record<string, any>;
    clonedWorld["auto"]["last_adv"]["date"] = ticksLast;
    return {
      ...payload,
      "world.json": Buffer.from(JSON.stringify(clonedWorld, null, 2), "utf8").toString("base64"),
    };
  } catch {
    return payload;
  }
}

export async function dispatchInSave(opts: DispatchOptions): Promise<DispatchResult> {
  const db = getDb();
  const context: DispatchContext = opts.context ?? {};
  opts.context = context;
  try {
    return await db.transaction((tx) => dispatchInSaveTx(tx, opts));
  } catch (err) {
    if (
      opts.mode === "tick" &&
      context.resolvedSlot &&
      context.slotAcquired &&
      !(err instanceof InvalidSlotError) &&
      !(err instanceof SlotConflictError)
    ) {
      const incidentId = crypto.randomUUID();
      try {
        await recordPostRollbackTickRunError(db, opts.saveId, context.resolvedSlot, incidentId, (err as Error).message);
      } catch (logErr) {
        console.error("记录 tick_run error 失败:", redactLog(logErr, ambientSecrets()));
      }
    }
    throw err;
  }
}

/** 同事务版本：调用方已开事务（幂等记录与派单结果必须一起提交）。 */
export async function dispatchInSaveTx(tx: Tx, opts: DispatchOptions): Promise<DispatchResult> {
    const owner = opts.userId
      ? and(eq(save.id, opts.saveId), eq(save.userId, opts.userId))
      : eq(save.id, opts.saveId);
    const [row] = await tx
      .select()
      .from(save)
      .where(owner)
      .for("update")
      .limit(1);
    if (!row) throw new Error("存档不存在：" + opts.saveId);
    if (opts.expectedVersion !== undefined && row.version !== opts.expectedVersion) {
      const err = new Error(`版本不匹配：库中 ${row.version}，请求 ${opts.expectedVersion}`);
      err.name = "VersionConflict";
      throw err;
    }

    const transport = await loadEngineTransportFiles(tx, opts.saveId, {
      kind: opts.mode === "catchup" ? "tick" : opts.mode,
      isUndo: false,
      artifactId: opts.artifactId,
    });
    const { existingEntries, pathsToSend, latestBackup, loadedFiles, artifactId, payload } = transport;

    const beforeWorld = loadedFiles["world.json"]
      ? JSON.parse(loadedFiles["world.json"].toString("utf8")) as { org_ext?: unknown; turn?: number }
      : {};
    /** 派单前的世界：回执证据要在写入任何东西之前取（复验 B3） */
    const worldBefore = loadedFiles["world.json"]
      ? JSON.parse(loadedFiles["world.json"].toString("utf8")) as Record<string, any>
      : null;

    let resolvedSlot: string | undefined = opts.slot;
    if (opts.mode === "catchup") {
      if (!isJ9CatchupSupportedArtifact(artifactId)) {
        throw new PlayerFacingError(`规则制品 ${artifactId ?? "未知"} 不支持批量离线补算`);
      }
      const cfg = ((worldBefore?.["auto"] as Record<string, any> | undefined)?.["cfg"] ?? {}) as Record<string, any>;
      const cadence = cfg["cadence"] === "slots" ? "slots" : "day";
      if (opts.rejectSlotsCadence && cadence === "slots") {
        throw new PlayerFacingError("本存档的节律暂不支持网页推进");
      }
      if (!opts.catchupUntil) {
        throw new Error("catchup 模式缺少 catchupUntil");
      }
    } else if (opts.mode === "tick") {
      const slotResolution = resolveTickSlot(worldBefore, opts.slot);
      if (opts.rejectSlotsCadence && slotResolution.cadence === "slots") {
        throw new PlayerFacingError("本存档的节律暂不支持网页推进");
      }
      resolvedSlot = slotResolution.slot;
      // 把推导出的规范化 slot 同步回 opts，便于外部调用方/异常捕获
      opts.slot = resolvedSlot;
      if (opts.context) {
        opts.context.resolvedSlot = resolvedSlot;
      }

      // 槽位原子抢占（在主事务中执行，方案 §3.2）
      const acquire = await acquireTickRun(tx, opts.saveId, resolvedSlot);
      if (!acquire.ok) {
        if (acquire.reason === "running") {
          throw new SlotConflictError(`该时段推进已在进行中或已完成（槽位 ${resolvedSlot}）`);
        }
        // 已完成（done / skip_edict）：严禁覆盖或重做，直接幂等返回已存在的推进结果，版本保持不变（方案 §2.2 / §3.2）
        return {
          code: 0,
          stdout: `（槽 ${resolvedSlot} 已办过，未重推、未写档）`,
          stderr: "",
          ms: 0,
          version: row.version,
          persisted: false,
          events: [],
          records: [],
          failures: [],
          skipped: [
            {
              kind: "slot_already_taken",
              reason: `槽位 ${resolvedSlot} 此前已完成（状态：${acquire.status}），未重推、未写档`,
            },
          ],
          turn: Number(worldBefore?.["turn"] ?? 0),
          orgRevision: worldBefore ? readOrgExt(worldBefore)?.revision ?? null : null,
          org_anchor: orgAnchor(worldBefore),
          slot: resolvedSlot,
          eventLogSeqs: [],
        };
      }

      if (opts.context) {
        opts.context.slotAcquired = true;
      }
    }

    const catchupMaxXun = Math.max(1, Math.min(90, Math.floor(opts.catchupMaxXun ?? 90)));
    const argv =
      opts.mode === "event"
        ? ["event", ...(opts.seed !== undefined ? ["--seed", String(opts.seed)] : [])]
        : opts.mode === "catchup"
          ? ["auto", "catchup", "--until", opts.catchupUntil!, "--max-xun", String(catchupMaxXun), "--json"]
          : ["tick", ...(resolvedSlot ? ["--slot", resolvedSlot] : []), ...(beforeWorld.org_ext ? ["--json"] : [])];
    const enginePayload =
      opts.mode === "catchup"
        ? buildCatchupEnginePayload(payload, loadedFiles, opts.catchupUntil!)
        : payload;
    const result: EngineResult = await callEngine({ argv, files: enginePayload, timeout: opts.timeout, artifactId });
    const catchupSummary = opts.mode === "catchup" ? parseCatchupStdout(result.stdout) : undefined;

    const persisted = PERSIST_CODES.has(result.code) && result.files !== null;
    if (!persisted) {
      if (opts.mode === "tick" && resolvedSlot) {
        const incidentId = crypto.randomUUID();
        await markTickRunErrorInTx(tx, opts.saveId, resolvedSlot, incidentId, (result.stderr || result.stdout).trim());
      }
      return {
        code: result.code,
        stdout: result.stdout,
        stderr: result.stderr,
        ms: result.ms,
        version: row.version,
        persisted: false,
        events: [],
        records: [],
        failures: [],
        skipped: [],
        turn: 0,
        orgRevision: null,
        slot: resolvedSlot,
        catchup: catchupSummary,
      };
    }

    const returnedFiles = payloadToDir(result.files!);
    if (orgWriteBlocked(loadedFiles["world.json"], returnedFiles["world.json"])) {
      if (opts.mode === "tick" && resolvedSlot) {
        const incidentId = crypto.randomUUID();
        await markTickRunErrorInTx(tx, opts.saveId, resolvedSlot, incidentId, "组织扩展处于只读阶段");
      }
      return {
        code: 3,
        stdout: JSON.stringify({ 错误: "组织扩展处于只读阶段，派单须通过受控流程" }),
        stderr: "",
        ms: result.ms,
        version: row.version,
        persisted: false,
        events: [],
        records: [],
        failures: [],
        skipped: [],
        turn: 0,
        orgRevision: null,
        slot: resolvedSlot,
      };
    }

    // ── 审阅 R1：可靠识别真实引擎文件零变化 ──
    // 若引擎自身回包相对于送入目录完全无任何字节改动（如 _tick_done 命中或并发补算已无待补槽），
    // 严禁走重投抹空历史 recs，严禁写回 save_file，严禁虚增 save.version 与台账。
    const engineHasChanges = hasByteChanges(loadedFiles, returnedFiles, []);
    if (!engineHasChanges) {
      if (opts.mode === "tick" && resolvedSlot) {
        const legacyOutcome = getTickOutcomeForSlot(
          loadedFiles["ticks.jsonl"] ?? returnedFiles["ticks.jsonl"],
          resolvedSlot,
          result.stdout,
        );
        await completeTickRun(tx, opts.saveId, resolvedSlot, {
          status: legacyOutcome.status,
          turnFrom: legacyOutcome.turn ?? Number(worldBefore?.["turn"] ?? 0),
          turnTo: legacyOutcome.turn ?? Number(worldBefore?.["turn"] ?? 0),
          woke: legacyOutcome.woke,
        });
      }
      return {
        code: result.code,
        stdout: result.stdout,
        stderr: result.stderr,
        ms: result.ms,
        version: row.version,
        persisted: false,
        events: [],
        records: [],
        failures: [],
        skipped: opts.mode === "catchup"
          ? []
          : [
              {
                kind: "slot_already_taken",
                reason: `槽位 ${resolvedSlot} 此前已完成，未重推、未写档`,
              },
            ],
        turn: Number(worldBefore?.["turn"] ?? 0),
        orgRevision: worldBefore ? readOrgExt(worldBefore)?.revision ?? null : null,
        org_anchor: orgAnchor(worldBefore),
        slot: resolvedSlot,
        eventLogSeqs: [],
        catchup: catchupSummary,
      };
    }

    const world = JSON.parse(returnedFiles["world.json"]!.toString("utf8")) as Record<string, any>;
    const ext = readOrgExt(world);
    const turn = Number(world["turn"] ?? 0);
    const date = String(world["date"] ?? "");

    // ── 引擎事件 → 收件记录 ──
    let outcome: {
      events: EngineEvent[];
      records: DeliveryRecord[];
      failures: { kind: string; subject: string; reason: string; message: string }[];
      skipped: { kind: string; reason: string }[];
    };
    let deliveredByRedelivery = false;
    if (opts.mode === "tick" && ext) {
      // tick 的普通文本没有逐旬 res；走与 runInSave 同一条重投：撤旧收件、按 org_ext 重投。
      const redelivered = await redeliverEngineEvents({
        before: loadedFiles,
        after: returnedFiles,
        stdout: result.stdout,
        kind: "tick",
      });
      deliveredByRedelivery = true;
      outcome = {
        events: redelivered.events,
        records: redelivered.records,
        failures: redelivered.failures,
        skipped: redelivered.skipped,
      };
    } else if (opts.mode === "catchup") {
      // 补算模式严禁调用 redeliverEngineEvents 或 planDelivery，
      // 直接保留引擎写入的 inbox/*.jsonl 与 world.auto.defer
      outcome = { events: [], records: [], failures: [], skipped: [] };
    } else {
      outcome = await planDelivery({ ext, world, stdout: result.stdout, mode: opts.mode, turn, date, cc: opts.cc });
    }
    if (!deliveredByRedelivery && outcome.records.length > 0) {
      appendInbox(returnedFiles, outcome.records);
    }

    const delta = computeDirDelta({
      existingEntries,
      sentPaths: pathsToSend,
      returnedFiles,
      isUndo: false,
      latestBackup,
    });

    const changed = hasByteChanges(loadedFiles, returnedFiles, delta.deletes);
    if (!changed) {
      // 最终引擎文件完全无变化时（如同槽重复命中 _tick_done）：
      // 不写回 save_file、不增加 save.version、不造业务台账/新备份；tick_run 可完成。
      if (opts.mode === "tick" && resolvedSlot) {
        await completeTickRun(tx, opts.saveId, resolvedSlot, {
          status: "done",
          turnFrom: Number(worldBefore?.["turn"] ?? 0),
          turnTo: turn,
          woke: [],
        });
      }
      return {
        code: result.code,
        stdout: result.stdout,
        stderr: result.stderr,
        ms: result.ms,
        version: row.version,
        persisted: false,
        events: outcome.events,
        records: outcome.records,
        failures: outcome.failures,
        skipped: outcome.skipped,
        turn,
        orgRevision: ext?.revision ?? null,
        org_anchor: orgAnchor(world),
        slot: resolvedSlot,
        eventLogSeqs: [],
        catchup: catchupSummary,
      };
    }

    await writeDirDelta(tx, opts.saveId, delta);
    const autoOn = Boolean(world["auto"]);
    const engineLastKind =
      opts.mode === "catchup"
        ? "tick"
        : ((world["auto"] as Record<string, any> | undefined)?.["last_kind"] ??
            (opts.mode === "tick" ? "tick" : "admin"));
    await tx
      .update(save)
      .set({
        version: sql`${save.version} + 1`,
        lastKind: engineLastKind,
        autoOn,
        updatedAt: sql`now()`,
      })
      .where(owner);

    // 产生起居注行时在同一事务内写 event_log（修 D-09、R1、P3）
    // 仅比较派单前后的 log.md 取新追加的行，未产生新行（如因旨跳过）则不写；一次推多旬时每行写一条
    const newLogLines = extractAppendedLogLines(loadedFiles["log.md"], returnedFiles["log.md"]);
    const eventLogSeqs: number[] = [];
    if (newLogLines.length > 0) {
      const kind = opts.mode === "tick" || opts.mode === "catchup" ? "空旬" : "事件";
      let settlementRes: Record<string, any> | null = null;
      if (opts.mode !== "catchup") {
        try {
          settlementRes = JSON.parse(result.stdout);
        } catch {
          settlementRes = null;
        }
      }
      // P3：tick / catchup 写 event_log 的 report 留空（不放整段引擎 stdout，避免在开启组织扩展时存入 --json 结构化文本）
      const report =
        opts.mode === "tick" || opts.mode === "catchup"
          ? undefined
          : ((settlementRes?.["随机事件"] as Record<string, any> | undefined)?.["事件"] as string | undefined);

      for (const line of newLogLines) {
        const m = /- R(\d+)/.exec(line);
        const lineTurn = m ? Number(m[1]) : turn;
        const seq = await appendEventLogTx(tx, {
          saveId: opts.saveId,
          line,
          res: settlementRes,
          kind,
          turn: lineTurn,
          actor: null,
          report,
          reportSrc: report ? "template" : undefined,
        });
        if (typeof seq === "number") {
          eventLogSeqs.push(seq);
        }
      }
    }

    // 操作台账（审阅 A-1/A-2）：派单与补算也要能被撤销持久识别。
    // 派单**不改 org_ext**，所以只能靠「这一次落库被撤」来判定，不能靠组织摘要。
    const createdBackups = changedBackupPaths(existingEntries, delta);
    const removedBackups = removedBackupPaths(existingEntries, delta);
    const actionKind = opts.mode === "tick" || opts.mode === "catchup" ? "tick" : "dispatch";
    await recordAction(tx, row.userId, {
      saveId: opts.saveId,
      versionAfter: row.version + 1,
      actionKind,
      idempotencyKey: opts.idempotencyKey ?? null,
      preDigest: worldDigest(worldBefore),
      postDigest: worldDigest(world),
      turnBefore: Number(worldBefore?.["turn"] ?? 0),
      turnAfter: Number(world["turn"] ?? 0),
      backupPaths: createdBackups,
      eventLogSeqs,
      eventLogSeq: eventLogSeqs[0] ?? null,
      artifactId: artifactId ?? null,
    });
    await recordBackupLinks(tx, row.userId, opts.saveId, row.version + 1, createdBackups, actionKind);
    await deleteBackupLinks(tx, opts.saveId, removedBackups);

    if (opts.mode === "catchup") {
      const tickEntries = extractCatchupTickEntries(
        loadedFiles["ticks.jsonl"],
        returnedFiles["ticks.jsonl"],
        Number(worldBefore?.["turn"] ?? 0),
      );
      await syncCatchupTickRunsTx(tx, opts.saveId, tickEntries);
    } else if (opts.mode === "tick" && resolvedSlot) {
      const outcomeTick = parseTickOutcome(result.stdout, returnedFiles["ticks.jsonl"]);
      const tickStatus = outcomeTick.isSkipEdict ? "skip_edict" : "done";
      await completeTickRun(tx, opts.saveId, resolvedSlot, {
        status: tickStatus,
        turnFrom: Number(worldBefore?.["turn"] ?? 0),
        turnTo: turn,
        woke: outcomeTick.woke,
      });

      // 缺槽落盘（T05 技术方案 §5.2 与裁决第 1 问第 3 条）：
      // 提取本轮执行中 ticks.jsonl 新增的“缺”记录，同步写入 tick_run(status='missed')
      const missedSlots = extractMissedSlots(loadedFiles["ticks.jsonl"], returnedFiles["ticks.jsonl"]);
      for (const mSlot of missedSlots) {
        await tx.execute(sql`
          INSERT INTO tick_run (save_id, slot, status, turn_from, turn_to, created_at)
          VALUES (${opts.saveId}, ${mSlot}, 'missed', ${Number(worldBefore?.["turn"] ?? 0)}, ${Number(worldBefore?.["turn"] ?? 0)}, NOW())
          ON CONFLICT (save_id, slot) DO NOTHING;
        `);
      }
    }

    return {
      code: result.code,
      stdout: result.stdout,
      stderr: result.stderr,
      ms: result.ms,
      version: row.version + 1,
      persisted: true,
      events: outcome.events,
      records: outcome.records,
      failures: outcome.failures,
      skipped: outcome.skipped,
      turn,
      orgRevision: ext?.revision ?? null,
      slot: resolvedSlot,
      /** R4：撤销后回放要能判断「当时的组织状态是否还在」 */
      org_anchor: orgAnchor(world),
      /** 复验 B3：派单不改 org_ext，必须用世界状态证据判断它是否已被撤销 */
      receipt: buildReceipt({
        worldBefore,
        worldAfter: world,
        turnBefore: Number(worldBefore?.["turn"] ?? 0),
        turnAfter: Number(world["turn"] ?? 0),
      }),
      /** 台账主键里的版本号（审阅 A-1） */
      ledgerVersion: row.version + 1,
      eventLogSeq: eventLogSeqs[0],
      eventLogSeqs,
      catchup: catchupSummary,
    };
}

/**
 * 把引擎的事件解析成收件记录。
 *
 * 引擎两条路的事件形状不同：
 * - `event` 的 stdout 是 `{"随机事件": {...}, "变化": {...}}`（`sim.py:1022`）
 * - `tick` 的 stdout 是旬报**文本**；事件不在这份文本里（`--json` 才有）
 *
 * `tick` 在 `--json` 下会给出逐旬 res，由 `redeliverEngineEvents`（与 runInSave
 * 共用）重投；本函数只处理手动 `event` 路径（stdout 就是一份结算 JSON）。
 */
async function planDelivery(input: {
  ext: OrgExt | null;
  world: Record<string, any>;
  stdout: string;
  mode: "event" | "tick";
  turn: number;
  date: string;
  cc?: string[];
}): Promise<{
  events: EngineEvent[];
  records: DeliveryRecord[];
  failures: { kind: string; subject: string; reason: string; message: string }[];
  skipped: { kind: string; reason: string }[];
}> {
  const empty = { events: [], records: [], failures: [], skipped: [] };
  if (input.mode !== "event") return empty;
  if (!input.ext) return empty;

  let res: Record<string, unknown>;
  try {
    res = JSON.parse(input.stdout) as Record<string, unknown>;
  } catch {
    return empty; // 引擎若没给 JSON（不该发生），不猜
  }
  const events = await extractEvents(input.world, res);
  const records: DeliveryRecord[] = [];
  const failures: { kind: string; subject: string; reason: string; message: string }[] = [];
  const skipped: { kind: string; reason: string }[] = [];

  for (const ev of events) {
    const route = await routeOf(input.world, ev.kind);
    if (!route) {
      skipped.push({ kind: ev.kind, reason: "该事件类在存档路由表与 ROUTE0 中都没有配置" });
      continue;
    }
    const owner = eventOwner(input.world, ev);
    const out = deliverEvent({
      ext: input.ext,
      event: ev,
      route,
      turn: input.turn,
      date: input.date,
      eventOwner: owner,
      cc: input.cc,
    });
    records.push(...out.records);
    failures.push(...out.failures);
  }
  return { events, records, failures, skipped };
}

export function extractAppendedLogLines(beforeLog?: Buffer, afterLog?: Buffer): string[] {
  const beforeText = beforeLog?.toString("utf8") ?? "";
  const afterText = afterLog?.toString("utf8") ?? "";
  if (!afterText || afterText === beforeText) return [];

  const beforeLines = beforeText
    .split("\n")
    .map((l) => l.trim())
    .filter((l) => l.length > 0 && !l.startsWith("#"));
  const afterLines = afterText
    .split("\n")
    .map((l) => l.trim())
    .filter((l) => l.length > 0 && !l.startsWith("#"));

  if (afterLines.length > beforeLines.length) {
    const isPrefix = beforeLines.every((line, idx) => afterLines[idx] === line);
    if (isPrefix) {
      return afterLines.slice(beforeLines.length);
    }
  }
  return afterLines.slice(beforeLines.length);
}

export { appendInbox, readInbox } from "@/lib/org/inbox";

export { SlotConflictError, InvalidSlotError } from "./tick-run";

export type { Tx };
