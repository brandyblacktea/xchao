import { and, desc, eq } from "drizzle-orm";

import { getDb } from "@/db";
import { eventLog, save, worldState } from "@/db/schema";
import { loadFiles } from "@/engine-client/dir";
import type { OrgView } from "@/lib/org/view";
import { readOrg } from "@/lib/org/load";

/**
 * 朝堂主界面的数据装配（SPEC §4.2）。
 *
 * 原则：**页面直读库里的 world.json，不为看一眼国势去起一次引擎子进程**。
 * 只有下旨这类会改档的动作才走引擎。这既省时，也避免"看一眼就推进了"的事故。
 *
 * 阈值着色（§4.2）：
 *   党争 ≥80 红；北虏 ≥70 橙（≥80 必发入寇）；太仓 <0 红；民心 <30 红。
 */

export type Tone = "normal" | "warn" | "danger";

export interface Tile {
  label: string;
  value: string;
  tone: Tone;
  /** 附注，如「▲ 逼近」 */
  note?: string;
}

export interface SaveBrief {
  id: string;
  name: string;
  turn: number;
  date: string;
  version: number;
}

export interface ActiveItem {
  id: string;
  title: string;
  progress: number;
  left?: number;
  owner?: string;
  kind?: string;
}

export interface PendingItem {
  id: string;
  title: string;
  /** 待圣裁的来源：奏（zou）/ 廷议（open·decide）/ 期约逾期 */
  source: string;
}

export interface MemorialCounts {
  /** active 中 src=zou 的总数（在办奏折） */
  count: number;
  /** 其中待圣裁的数量 */
  pendingCount: number;
  /** world.auto.zq 顺延队列数；没有 E 号，与 count 分开 */
  queuedCount: number;
}

export interface CourtData {
  save: SaveBrief;
  tiles: Tile[];
  pending: PendingItem[];
  active: ActiveItem[];
  latestReport: { text: string; src: string | null; turn: number } | null;
  auto: { on: boolean; cadence?: string } | null;
  flags: Record<string, unknown>;
  memorials: MemorialCounts;
}

function toneFor(key: string, v: number | undefined): { tone: Tone; note?: string } {
  if (typeof v !== "number") return { tone: "normal" };
  switch (key) {
    case "dang":
      return v >= 80 ? { tone: "danger", note: "党争已炽" } : v >= 65 ? { tone: "warn" } : { tone: "normal" };
    case "beilu":
      return v >= 80 ? { tone: "danger", note: "必发入寇" } : v >= 70 ? { tone: "warn", note: "逼近" } : { tone: "normal" };
    case "wokou":
      return v >= 70 ? { tone: "warn", note: "倭警" } : { tone: "normal" };
    case "tc":
      return v < 0 ? { tone: "danger", note: "太仓已空" } : v < 50 ? { tone: "warn" } : { tone: "normal" };
    case "minxin":
      return v < 30 ? { tone: "danger", note: "民心离散" } : v < 45 ? { tone: "warn" } : { tone: "normal" };
    default:
      return { tone: "normal" };
  }
}

function fmtMoney(v: unknown): string {
  if (typeof v !== "number") return "—";
  return `${v.toFixed(1)} 万两`;
}

function fmtNum(v: unknown): string {
  if (typeof v !== "number") return "—";
  return Number.isInteger(v) ? String(v) : v.toFixed(1);
}

/** 取该用户最近更新的那一档（朝堂主界面入口）。 */
export async function latestSave(userId: string): Promise<SaveBrief | null> {
  const db = getDb();
  const rows = await db
    .select({
      id: save.id,
      name: save.name,
      version: save.version,
      turn: worldState.turn,
      date: worldState.dateLabel,
    })
    .from(save)
    .leftJoin(worldState, eq(worldState.saveId, save.id))
    .where(eq(save.userId, userId))
    .orderBy(desc(save.updatedAt))
    .limit(1);
  const r = rows[0];
  if (!r) return null;
  return { id: r.id, name: r.name, turn: r.turn ?? 0, date: r.date ?? "", version: r.version };
}

/** 朝堂主界面需要的一切。`userId` 用来守住存档归属（CLAUDE.md 硬性规则 4）。 */
export async function loadCourt(saveId: string, userId: string): Promise<CourtData | null> {
  const db = getDb();
  // 归属检查必须带上 userId：只按 id 查会让任何登录者用别处的 saveId 看别人的档
  // （单用户模式眼下只有一个人，但这行迟早要顶住账号隔离，别留成后门）。
  const [row] = await db
    .select()
    .from(save)
    .where(and(eq(save.id, saveId), eq(save.userId, userId)))
    .limit(1);
  if (!row) return null;

  const dir = await loadFiles(db, saveId, ["world.json"]);
  const raw = dir["world.json"];
  if (!raw) return null;
  const w = JSON.parse(raw.toString("utf8")) as Record<string, any>;

  const tc = toneFor("tc", w["tc"]);
  const mx = toneFor("minxin", w["minxin"]);
  const bl = toneFor("beilu", w["beilu"]);
  const wk = toneFor("wokou", w["wokou"]);
  const dg = toneFor("dang", w["dang"]);

  const tiles: Tile[] = [
    { label: "太仓", value: fmtMoney(w["tc"]), ...tc },
    { label: "内帑", value: fmtMoney(w["nt"]), tone: "normal" },
    { label: "太仓粮", value: w["grain"] != null ? `${fmtNum(w["grain"])} 万石` : "—", tone: "normal" },
    { label: "民心", value: fmtNum(w["minxin"]), ...mx },
    { label: "北虏", value: fmtNum(w["beilu"]), ...bl },
    { label: "倭寇", value: fmtNum(w["wokou"]), ...wk },
    { label: "党争", value: fmtNum(w["dang"]), ...dg },
  ];

  const activeRaw = (w["active"] ?? []) as Record<string, any>[];
  const active: ActiveItem[] = activeRaw.map((e) => ({
    id: String(e["id"] ?? ""),
    title: String(e["t"] ?? ""),
    // 引擎里进度的字段名是 `p`（见 ref/live_world.json 的 active 项），
    // 不是 `prog` 也不是中文「进度」——读错会让所有在办事项一律显示 0%。
    progress: Number(e["p"] ?? 0),
    left: typeof e["due"] === "number" ? e["due"] : undefined,
    owner: e["who"] ?? undefined,
    kind: e["k"] ?? e["src"],
  }));

  // 待圣裁：奏（待圣裁阶段）+ 廷议（open·decide）
  const pending: PendingItem[] = activeRaw
    .filter((e) => (e["src"] === "zou" && e["stage"] === "待圣裁") || (e["src"] === "open" && e["k"] === "decide"))
    .map((e) => ({
      id: String(e["id"] ?? ""),
      title: String(e["t"] ?? ""),
      source: e["src"] === "zou" ? "奏" : "廷议",
    }));

  const [report] = await db
    .select({ report: eventLog.report, src: eventLog.reportSrc, turn: eventLog.turn })
    .from(eventLog)
    .where(eq(eventLog.saveId, saveId))
    .orderBy(desc(eventLog.seq))
    .limit(1);

  const memorialActive = activeRaw.filter((e) => e["src"] === "zou");
  const zq = (w["auto"] as Record<string, unknown> | undefined)?.["zq"];

  return {
    save: { id: row.id, name: row.name, turn: Number(w["turn"] ?? 0), date: String(w["date"] ?? ""), version: row.version },
    tiles,
    pending,
    active,
    latestReport: report?.report ? { text: report.report, src: report.src, turn: report.turn } : null,
    auto: w["auto"] ? { on: true, cadence: String((w["auto"] as any)?.cadence ?? "") } : null,
    flags: (w["flags"] ?? {}) as Record<string, unknown>,
    memorials: {
      count: memorialActive.length,
      pendingCount: memorialActive.filter((e) => e["stage"] === "待圣裁").length,
      queuedCount: Array.isArray(zq) ? zq.length : 0,
    },
  };
}

/**
 * 角色页数据：名册 → 组织视图（P1a，只读）。
 *
 * **不写档、不触发迁移**（实施计划 §7：旧档只读浏览不得触发迁移）。
 * 无 `roster` 键时从引擎读明确的默认归属；只有来源确实不明才标待配置。
 *
 * 引擎常量名册从 `fetchEngineMeta()` 取（那份元数据由引擎自己吐，不在 TS 抄一份）。
 */
export async function loadOrgView(saveId: string, userId: string): Promise<{
  view: OrgView;
  save: SaveBrief;
  /**
   * 本期新增：界面要判断「未启用 → 显示核对并启用」「已启用 → 显示管理交互」。
   * 这两件事都需要扩展本身（版本、人物/岗位稳定 ID），只有视图拿不到。
   */
  enabled: boolean;
  orgRevision: number | null;
  /** 供界面把 appointmentId/positionId 翻成人名与岗位名 */
  ext: import("@/lib/org/schema").OrgExt | null;
  /** 草稿（未生效方案）：有则界面显示「有未完成方案」 */
  draft: unknown;
  /** 草稿是否已过期（版本变过） */
  draftStale: boolean;
} | null> {
  const org = await readOrg(saveId, userId);
  if (!org) return null;
  const db = getDb();
  const [row] = await db
    .select({ draftPlan: save.draftPlan, version: save.version })
    .from(save)
    .where(and(eq(save.id, saveId), eq(save.userId, userId)))
    .limit(1);
  const draft = row?.draftPlan ?? null;
  const basedOn = (draft as { basedOnSaveVersion?: number } | null)?.basedOnSaveVersion;
  return {
    view: org.view,
    save: org.save,
    enabled: org.ext !== null,
    orgRevision: org.ext?.revision ?? null,
    ext: org.ext,
    draft,
    draftStale: Boolean(draft) && basedOn !== undefined && basedOn !== row?.version,
  };
}
