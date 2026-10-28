import { and, desc, eq } from "drizzle-orm";

import { getDb } from "@/db";
import { eventLog, save, worldState } from "@/db/schema";
import { loadDir } from "@/engine-client/dir";
import { buildOrgView, type OrgView, type RosterRow } from "@/lib/org/view";
import { fetchEngineMeta } from "@/ai/meta";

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

export interface CourtData {
  save: SaveBrief;
  tiles: Tile[];
  pending: PendingItem[];
  active: ActiveItem[];
  latestReport: { text: string; src: string | null; turn: number } | null;
  auto: { on: boolean; cadence?: string } | null;
  flags: Record<string, unknown>;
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

  const dir = await loadDir(db, saveId);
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

  return {
    save: { id: row.id, name: row.name, turn: Number(w["turn"] ?? 0), date: String(w["date"] ?? ""), version: row.version },
    tiles,
    pending,
    active,
    latestReport: report?.report ? { text: report.report, src: report.src, turn: report.turn } : null,
    auto: w["auto"] ? { on: true, cadence: String((w["auto"] as any)?.cadence ?? "") } : null,
    flags: (w["flags"] ?? {}) as Record<string, unknown>,
  };
}

/**
 * 角色页数据：名册 → 组织视图（P1a，只读）。
 *
 * **不写档、不触发迁移**（实施计划 §7：旧档只读浏览不得触发迁移）。
 * 无 `roster` 键的旧档走引擎常量兜底，`buildOrgView` 会标 `sparse`，
 * 并把归属标成「待配置」而不是编一个。
 *
 * 引擎常量名册从 `fetchEngineMeta()` 取（那份元数据由引擎自己吐，不在 TS 抄一份）。
 */
export async function loadOrgView(saveId: string, userId: string): Promise<{
  view: OrgView;
  save: SaveBrief;
} | null> {
  const db = getDb();
  const [row] = await db
    .select()
    .from(save)
    .where(and(eq(save.id, saveId), eq(save.userId, userId)))
    .limit(1);
  if (!row) return null;

  const dir = await loadDir(db, saveId);
  const raw = dir["world.json"];
  if (!raw) return null;
  const w = JSON.parse(raw.toString("utf8")) as Record<string, any>;

  const roster = (w["roster"] as RosterRow[] | undefined) ?? null;
  // 旧档兜底用引擎常量。派系也从引擎取（`meta_op` 现在回 post+fac）——
  // 早先只回职务，导致旧档视图 `factions` 全空，界面上看不出派系。
  const meta = await fetchEngineMeta();
  const fallback: Record<string, [string, string]> = Object.fromEntries(
    Object.entries(meta.roster).map(([name, post]) => [
      name,
      [post, meta.rosterFacs?.[name] ?? ""] as [string, string],
    ]),
  );

  const view = buildOrgView(roster, fallback, (w["roster_gone"] as string[]) ?? []);

  return {
    view,
    save: {
      id: row.id,
      name: row.name,
      turn: Number(w["turn"] ?? 0),
      date: String(w["date"] ?? ""),
      version: row.version,
    },
  };
}
