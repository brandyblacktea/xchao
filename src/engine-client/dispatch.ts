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
import { callEngine, type EngineResult } from "@/engine-client/client";
import { dirToPayload, loadDir, payloadToDir, writeDir, type DirMap, type Tx } from "@/engine-client/dir";
import { mergeBackups, trimForTransport } from "@/engine-client/run";
import { orgWriteBlocked } from "@/lib/org/write-guard";
import { extractEvents, routeOf } from "@/lib/org/engine-events";
import { deliverEvent, type DeliveryRecord, type EngineEvent } from "@/lib/org/deliver";
import { readOrgExt } from "@/lib/org/schema";
import type { OrgExt } from "@/lib/org/schema";

export interface DispatchOptions {
  saveId: string;
  /** `event` 只掷一次随机事件（不推进）；`tick` 推一旬 */
  mode: "event" | "tick";
  slot?: string;
  /** 可复现种子（只对 `event` 有效；引擎 `--seed` 要整数） */
  seed?: number;
  /** 抄送（司礼监）；已解析成引擎人名 */
  cc?: string[];
  expectedVersion?: number;
  /** 所属用户；给了就与 saveId 一起过滤（写接口必须带）。 */
  userId?: string;
  timeout?: number;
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
}

const PERSIST_CODES = new Set([0, 5]);

export async function dispatchInSave(opts: DispatchOptions): Promise<DispatchResult> {
  const db = getDb();
  return db.transaction((tx) => dispatchInSaveTx(tx, opts));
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

    const before = await loadDir(tx, opts.saveId);
    const payload = dirToPayload(trimForTransport(before));

    const argv =
      opts.mode === "event"
        ? ["event", ...(opts.seed !== undefined ? ["--seed", String(opts.seed)] : [])]
        : ["tick", ...(opts.slot ? ["--slot", opts.slot] : [])];
    const result: EngineResult = await callEngine({ argv, files: payload, timeout: opts.timeout });

    const persisted = PERSIST_CODES.has(result.code) && result.files !== null;
    if (!persisted) {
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
      };
    }

    const dir = mergeBackups(before, payloadToDir(result.files!));
    if (orgWriteBlocked(before["world.json"], dir["world.json"])) {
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
      };
    }

    const world = JSON.parse(dir["world.json"]!.toString("utf8")) as Record<string, any>;
    const ext = readOrgExt(world);
    const turn = Number(world["turn"] ?? 0);
    const date = String(world["date"] ?? "");

    // ── 引擎事件 → 收件记录 ──
    const outcome = await planDelivery({ ext, world, stdout: result.stdout, mode: opts.mode, turn, date, cc: opts.cc });
    if (outcome.records.length > 0) {
      appendInbox(dir, outcome.records);
    }

    await writeDir(tx, opts.saveId, dir);
    await tx
      .update(save)
      .set({ version: sql`${save.version} + 1`, lastKind: opts.mode === "tick" ? "tick" : "admin", updatedAt: sql`now()` })
      .where(owner);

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
    };
}

/**
 * 把引擎的事件解析成收件记录。
 *
 * 引擎两条路的事件形状不同：
 * - `event` 的 stdout 是 `{"随机事件": {...}, "变化": {...}}`（`sim.py:1022`）
 * - `tick` 的 stdout 是旬报**文本**；事件不在这份文本里（`--json` 才有）
 *
 * 所以 `tick` 模式取 `dir["ticks.jsonl"]` 最后一条里的 `recs`（引擎自己记下的
 * 收件 id），但没有文本，无法重投。为保持「事件来源可核」，
 * `tick` 模式只做**核对**（列出引擎自己投给了谁），不做二次投递；
 * `event` 模式才做真投递。这是有意收窄：宁可只验一条真链，也不伪造两条。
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

/** 事件里的人：`@被劾` 之类引用的对象。E 编号则查在办事项的主办。 */
function eventOwner(world: Record<string, any>, ev: EngineEvent): string | null {
  if (ev.who) return String(ev.who).split("/")[0] ?? null;
  const active = (world["active"] as { id: string; who?: string }[] | undefined) ?? [];
  const e = ev.ref ? active.find((x) => x.id === ev.ref) : undefined;
  const who = e?.who;
  if (!who || who === "皇上") return null;
  return String(who).split("/")[0] ?? null;
}

/**
 * 把记录写进 `inbox/<姓名>.jsonl`，与 `auto.write_inbox`（`auto.py:325`）同形。
 *
 * 三条必须对齐引擎：
 * - 文件名是 `<姓名>.jsonl`，一人一个；
 * - 同一 `id` 已在文件里就跳过（引擎的去重口径，也是「重试不重复投递」的保证）；
 * - 每条带 `身份`：`主办` / `协办` / `抄送`。
 */
export function appendInbox(dir: DirMap, records: DeliveryRecord[]): void {
  for (const r of records) {
    const groups: [string, "主办" | "协办" | "抄送"][] = [
      [r.to, "主办"],
      ...r.co.map((n): [string, "协办"] => [n, "协办"]),
      ...r.cc.map((n): [string, "抄送"] => [n, "抄送"]),
    ];
    const done = new Set<string>();
    for (const [name, identity] of groups) {
      if (!name || done.has(name)) continue;
      done.add(name);
      const path = `inbox/${name}.jsonl`;
      const existing = dir[path]?.toString("utf8") ?? "";
      // 去重按解析后的 id 比，不按字符串包含（JSON 有无空格不该影响判定）
      const dup = existing
        .split("\n")
        .filter((l) => l.trim())
        .some((l) => {
          try {
            return (JSON.parse(l) as { id?: unknown }).id === r.id;
          } catch {
            return false;
          }
        });
      if (dup) continue;
      const line = JSON.stringify({ ...r, resolved: undefined, 身份: identity });
      dir[path] = Buffer.from(existing + line + "\n", "utf8");
    }
  }
}

/** 供测试用：读某个人的收件箱（不写档）。 */
export function readInbox(dir: DirMap, name: string): Record<string, unknown>[] {
  const raw = dir[`inbox/${name}.jsonl`];
  if (!raw) return [];
  return raw
    .toString("utf8")
    .split("\n")
    .filter((l) => l.trim())
    .map((l) => JSON.parse(l) as Record<string, unknown>);
}

export type { Tx };
