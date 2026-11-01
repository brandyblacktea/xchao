import { getDb } from "@/db";
import { loadFiles } from "@/engine-client/dir";
import { getSave } from "@/engine-client/saves";

/**
 * 奏折箱只读数据（P1）。
 *
 * 权威来源只有 `world.json` 的 `active[]` 中 `src === "zou"` 的条目；
 * `world.auto.zq` 是引擎每旬上限的顺延队列，**没有 E 号、还没进入 active**，
 * 只单独计数，不算奏折、不提供任何写操作。
 *
 * 本模块不跑引擎、不写库、不读 `memorial` 表；页面和 API 共用同一套解析，
 * 避免两处对同一个 world 字段各解释一套。
 */

export interface MemorialListSave {
  id: string;
  turn: number;
  date: string;
  version: number;
}

export interface MemorialSummary {
  id: string;
  title: string;
  author: string;
  /** 引擎原始 stage：待票拟/待批红/留中/待圣裁，可能为空字符串 */
  stage: string;
  /** 距期限余旬；没有 due 时为 null */
  due: number | null;
  /** 引擎事件 kind（k），可能为空 */
  kind: string | null;
  /** 事件来源；P1 固定为 zou */
  source: string;
  /** 合并进本折的原始条目数（merged 数组长度） */
  mergedCount: number;
  /** 当前阶段开始回合（引擎 t0）；不是创建回合，不能当时刻身份 */
  stageSinceTurn: number | null;
}

export interface MemorialListData {
  save: MemorialListSave;
  /** active 中 src=zou 的总数（不受 status 过滤影响） */
  count: number;
  /** active 中 stage=待圣裁 的数量（不受 status 过滤影响） */
  pendingCount: number;
  /** world.auto.zq 的顺延条目数；与 count 分开 */
  queuedCount: number;
  /** 按 status 过滤后的列表；不带 status 时等于全部 */
  items: MemorialSummary[];
}

export interface MemorialDetail extends MemorialSummary {
  text: string;
  plan: string | null;
  piao: unknown;
  pihong: unknown;
  tag: string | null;
  who: string | null;
  hui: string | null;
  merged: unknown[];
}

export class MemorialReadError extends Error {
  constructor(
    message: string,
    readonly status: number,
  ) {
    super(message);
    this.name = "MemorialReadError";
  }
}

type RawWorld = Record<string, unknown>;

function asRecord(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function asString(value: unknown): string {
  return typeof value === "string" ? value : "";
}

function asNumberOrNull(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function isZou(event: Record<string, unknown>): boolean {
  return event["src"] === "zou";
}

/**
 * 取当前存档的 world.json 并解析。
 *
 * - 没有 world.json：404（不创建空档、不修档）；
 * - JSON 解析失败 / active 不是数组：500（如实报错，页面/接口不假装空列表）。
 */
async function loadWorld(saveId: string): Promise<RawWorld> {
  const db = getDb();
  const dir = await loadFiles(db, saveId, ["world.json"]);
  const raw = dir["world.json"];
  if (!raw) throw new MemorialReadError("该存档还没有 world.json", 404);

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw.toString("utf8"));
  } catch {
    throw new MemorialReadError("world.json 解析失败", 500);
  }
  const world = asRecord(parsed);
  if (!world) throw new MemorialReadError("world.json 结构不合法", 500);
  if (world["active"] !== undefined && !Array.isArray(world["active"])) {
    throw new MemorialReadError("world.json 的 active 不是数组", 500);
  }
  return world;
}

function activeZou(world: RawWorld): Record<string, unknown>[] {
  const active = Array.isArray(world["active"]) ? world["active"] : [];
  return active
    .map(asRecord)
    .filter((event): event is Record<string, unknown> => event !== null && isZou(event));
}

function queuedCount(world: RawWorld): number {
  const auto = asRecord(world["auto"]);
  const zq = auto?.["zq"];
  return Array.isArray(zq) ? zq.length : 0;
}

function toSummary(event: Record<string, unknown>): MemorialSummary {
  const merged = Array.isArray(event["merged"]) ? event["merged"] : [];
  return {
    id: asString(event["id"]),
    title: asString(event["t"]),
    author: asString(event["by"]),
    stage: asString(event["stage"]),
    due: asNumberOrNull(event["due"]),
    kind: typeof event["kind"] === "string" ? event["kind"] : null,
    source: "zou",
    mergedCount: merged.length,
    stageSinceTurn: asNumberOrNull(event["t0"]),
  };
}

function toDetail(event: Record<string, unknown>): MemorialDetail {
  const summary = toSummary(event);
  return {
    ...summary,
    text: asString(event["text"]),
    plan: typeof event["plan"] === "string" && event["plan"].length > 0 ? event["plan"] : null,
    piao: event["piao"] ?? null,
    pihong: event["pihong"] ?? null,
    tag: typeof event["tag"] === "string" ? event["tag"] : null,
    who: typeof event["who"] === "string" ? event["who"] : null,
    hui: typeof event["hui"] === "string" ? event["hui"] : null,
    merged: Array.isArray(event["merged"]) ? event["merged"] : [],
  };
}

function saveBrief(row: Awaited<ReturnType<typeof getSave>>, world: RawWorld): MemorialListSave {
  return {
    id: row!.id,
    turn: asNumberOrNull(world["turn"]) ?? 0,
    date: asString(world["date"]),
    version: row!.version,
  };
}

/**
 * 列表。
 *
 * `status` 只过滤 items，不改变 count/pendingCount/queuedCount；未知 status
 * 返回空 items（不是 400），便于页面筛选状态展示。存档归属由 getSave 的
 * `user_id + save_id` 条件守住；不是自己的档返回 null（路由 404）。
 */
export async function loadMemorialList(
  saveId: string,
  userId: string,
  status?: string | null,
): Promise<MemorialListData | null> {
  const row = await getSave(userId, saveId);
  if (!row) return null;

  const world = await loadWorld(saveId);
  const entries = activeZou(world);
  const summaries = entries.map(toSummary);
  const wanted = typeof status === "string" ? status.trim() : "";
  const items = wanted ? summaries.filter((item) => item.stage === wanted) : summaries;

  return {
    save: saveBrief(row, world),
    count: summaries.length,
    pendingCount: summaries.filter((item) => item.stage === "待圣裁").length,
    queuedCount: queuedCount(world),
    items,
  };
}

/** 详情。找不到某折返回 null；只有 active 中 src=zou 的当前折可读。 */
export async function loadMemorialDetail(
  saveId: string,
  userId: string,
  memorialId: string,
): Promise<{ save: MemorialListSave; memorial: MemorialDetail } | null> {
  const row = await getSave(userId, saveId);
  if (!row) return null;

  const world = await loadWorld(saveId);
  const hit = activeZou(world).find((event) => asString(event["id"]) === memorialId);
  if (!hit) return null;
  return { save: saveBrief(row, world), memorial: toDetail(hit) };
}
