/**
 * 正常推进（act/open/tick）的组织重投（审阅 F07）。
 *
 * 引擎自己的 `auto.route` 只按**职务名**在全表找人（`auto.py:_holder`），
 * 同名岗位跨组织会串人。启用 `org_ext` 后必须改按
 * **组织 ID → 岗位 ID → 当前有效任职者** 解析（`deliver.ts`）。
 *
 * 做法：
 * 1. 引擎已经按旧路由写了 `inbox/*.jsonl`、往 `auto.defer` 塞了唤醒项；
 *    先把本次新增的行整段撤回（只回退到 before 的字节，不动旧记录）；
 * 2. 用引擎自己的 `auto.extract` 抽事件（`api/org/dispatch.py`，不重写规则）；
 * 3. `routeOf` + `deliverEvent` 按 org_ext 重投；
 * 4. 把新记录写回收件箱；按 `wake` 补 `auto.defer`；tick 同时修正
 *    `ticks.jsonl` 最后一行的 `recs`。
 *
 * **无 `org_ext` 时直接返回原目录**，一个字节都不改。
 */

import type { DirMap } from "@/engine-client/dir";

import { deliverEvent, type DeliveryRecord, type EngineEvent } from "./deliver";
import { extractEvents, routeOf } from "./engine-events";
import { appendInbox } from "./inbox";
import { readOrgExt } from "./schema";

export type RedeliveryKind = "act" | "open" | "tick";

/** 事件里的人：`@被劾` 之类引用的对象。E 编号则查在办事项的主办。 */
export function eventOwner(world: Record<string, any>, ev: EngineEvent): string | null {
  if (ev.who) return String(ev.who).split("/")[0] ?? null;
  const active = (world["active"] as { id: string; who?: string }[] | undefined) ?? [];
  const e = ev.ref ? active.find((x) => x.id === ev.ref) : undefined;
  const who = e?.who;
  if (!who || who === "皇上") return null;
  return String(who).split("/")[0] ?? null;
}

function parseResults(stdout: string, kind: RedeliveryKind): { results: Record<string, any>[]; wake: string[] } {
  const text = stdout.trim();
  if (kind === "tick") {
    if (!text.startsWith("{")) return { results: [], wake: [] }; // 「本槽已办」等文本：没有新结算
    try {
      const obj = JSON.parse(text) as { 旬?: unknown; 唤醒?: unknown };
      return {
        results: Array.isArray(obj.旬) ? (obj.旬 as Record<string, any>[]) : [],
        wake: Array.isArray(obj.唤醒) ? (obj.唤醒 as string[]) : [],
      };
    } catch {
      return { results: [], wake: [] };
    }
  }
  if (!text.startsWith("{")) throw new Error(`组织重投：${kind} 没有返回结算 JSON`);
  const obj = JSON.parse(text) as Record<string, any>;
  return { results: [obj], wake: [] };
}

/**
 * 撤掉引擎本次新增的收件箱行，返回这些行的记录 id。
 *
 * 收件箱是只追加的；正常推进后 after 以 before 为前缀。若不是前缀（异常写入），
 * 退化为按行计数做差，仍只撤本次新增的行。
 */
function stripEngineInbox(before: DirMap, after: DirMap): Set<string> {
  const ids = new Set<string>();
  const paths = new Set(
    [...Object.keys(before), ...Object.keys(after)].filter(
      (p) => p.startsWith("inbox/") && p.endsWith(".jsonl"),
    ),
  );
  for (const path of paths) {
    const oldText = before[path]?.toString("utf8") ?? "";
    const newText = after[path]?.toString("utf8") ?? "";
    if (oldText === newText) continue;

    const newLines = newText.split("\n").filter((l) => l.trim());
    let removed: string[];
    if (!oldText) {
      removed = newLines;
    } else if (newText.startsWith(oldText)) {
      removed = newText.slice(oldText.length).split("\n").filter((l) => l.trim());
    } else {
      const counts = new Map<string, number>();
      for (const l of oldText.split("\n").filter((l) => l.trim())) counts.set(l, (counts.get(l) ?? 0) + 1);
      removed = newLines.filter((l) => {
        const n = counts.get(l) ?? 0;
        if (n > 0) {
          counts.set(l, n - 1);
          return false;
        }
        return true;
      });
    }

    for (const line of removed) {
      try {
        const rec = JSON.parse(line) as { id?: unknown };
        if (typeof rec.id === "string") ids.add(rec.id);
      } catch {
        // 坏行不猜；整段仍会被回退到 before
      }
    }

    if (before[path]) after[path] = before[path]!;
    else delete after[path];
  }
  return ids;
}

/** 修正 `ticks.jsonl` 最后一行的收件 id（与重投后的记录保持一致）。 */
function rewriteLastTickRecs(dir: DirMap, records: DeliveryRecord[]): void {
  const raw = dir["ticks.jsonl"];
  if (!raw) return;
  const lines = raw.toString("utf8").split("\n");
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    if (!lines[i]!.trim()) continue;
    try {
      const row = JSON.parse(lines[i]!) as Record<string, any>;
      if (row["r"] === "推进" || Array.isArray(row["recs"])) {
        row["recs"] = records.map((r) => r.id);
        lines[i] = JSON.stringify(row);
        dir["ticks.jsonl"] = Buffer.from(lines.join("\n"), "utf8");
      }
    } catch {
      // 非 JSON 行（损坏/旧格式）不动
    }
    break;
  }
}

export interface RedeliveryResult {
  dir: DirMap;
  events: EngineEvent[];
  records: DeliveryRecord[];
  failures: { kind: string; subject: string; reason: string; message: string }[];
  skipped: { kind: string; reason: string }[];
}

export async function redeliverEngineEvents(input: {
  before: DirMap;
  after: DirMap;
  stdout: string;
  kind: RedeliveryKind;
}): Promise<RedeliveryResult> {
  const empty = { dir: input.after, events: [], records: [], failures: [], skipped: [] };
  const raw = input.after["world.json"];
  if (!raw) return empty;
  const world = JSON.parse(raw.toString("utf8")) as Record<string, any>;
  if (world["org_ext"] === undefined || world["org_ext"] === null) return empty;
  const ext = readOrgExt(world);
  // 自动推进没开时引擎根本不投递，也就没有旧路由需要重投。
  if (!ext || !world["auto"]) return empty;

  const { results, wake } = parseResults(input.stdout, input.kind);
  const removedIds = stripEngineInbox(input.before, input.after);

  let worldChanged = false;
  if (removedIds.size > 0 && Array.isArray(world["auto"]["defer"])) {
    const beforeLen = world["auto"]["defer"].length;
    world["auto"]["defer"] = world["auto"]["defer"].filter(
      (d: { id?: unknown }) => !(typeof d?.id === "string" && removedIds.has(d.id)),
    );
    worldChanged = world["auto"]["defer"].length !== beforeLen;
  }

  const allEvents: EngineEvent[] = [];
  const records: DeliveryRecord[] = [];
  const failures: { kind: string; subject: string; reason: string; message: string }[] = [];
  const skipped: { kind: string; reason: string }[] = [];
  for (const res of results) {
    const events = await extractEvents(world, res);
    allEvents.push(...events);
    const turn = Number(res["回合"] ?? world["turn"] ?? 0);
    const date = String(res["旬"] ?? world["date"] ?? "");
    for (const ev of events) {
      const route = await routeOf(world, ev.kind);
      if (!route) {
        skipped.push({ kind: ev.kind, reason: "该事件类在存档路由表与 ROUTE0 中都没有配置" });
        continue;
      }
      const out = deliverEvent({
        ext,
        event: ev,
        route,
        turn,
        date,
        eventOwner: eventOwner(world, ev),
      });
      records.push(...out.records);
      failures.push(...out.failures);
    }
  }

  appendInbox(input.after, records);
  if (input.kind === "tick") rewriteLastTickRecs(input.after, records);

  // 引擎按旧路由塞进 defer 的新项已按 id 撤掉；按新收件人补回。
  // tick 已在引擎侧真正叫醒的人不再补，免得下一次重复叫。
  const alreadyWoken = new Set(wake);
  const defer = (world["auto"]["defer"] as { to: string; lvl: number; id: string; kind: string }[] | undefined) ?? [];
  for (const r of records) {
    if (!r.wake || alreadyWoken.has(r.to)) continue;
    if (defer.some((d) => d.id === r.id)) continue;
    defer.push({ to: r.to, lvl: r.lvl, id: r.id, kind: r.kind });
    worldChanged = true;
  }
  world["auto"]["defer"] = defer;

  if (worldChanged || records.length > 0) {
    input.after["world.json"] = Buffer.from(JSON.stringify(world), "utf8");
  }
  return { dir: input.after, events: allEvents, records, failures, skipped };
}
