/**
 * 组织数据的服务端读取（P1b-1）。
 *
 * 两种形态，按存档里有没有 `org_ext` 决定：
 *
 * - **没有 `org_ext`（旧档）**：走 P1a 的只读投影（`view.ts`）。
 *   工单 §8 要求「旧档浏览零写入」，所以这里**绝不**写入或触发迁移。
 * - **有 `org_ext`（已启用）**：走稳定 ID 的组织/岗位/任职，
 *   同时给出兼容投影（`projection.ts`）与权限派生（`authority.ts`）。
 *
 * 所有读取都按 `(saveId, userId)` 约束——工单 §9 B11「用户/存档隔离，
 * 不能用其他存档对象 ID 越权读取」。
 */

import { and, eq } from "drizzle-orm";

import { fetchEngineMeta } from "@/ai/meta";
import { getDb } from "@/db";
import { save } from "@/db/schema";
import { loadDir } from "@/engine-client/dir";

import { resolveCharacterAuthority, type CharacterAuthority } from "./authority";
import type { OrgView, RosterRow } from "./view";
import { buildOrgView } from "./view";
import { projectToLegacyRoster, type ProjectionResult } from "./projection";
import { readOrgExt, type OrgExt } from "./schema";

export interface OrgReadResult {
  /** 存档标识，供需要它的调用方用 */
  saveId: string;
  turn: number;
  /** 扩展数据；旧档为 null */
  ext: OrgExt | null;
  /** 组织视图（旧档走 P1a 投影；启用后由 ext 构建） */
  view: OrgView;
  /** 兼容投影（仅启用后有；旧档为 null）。带 pending 列表 */
  projection: ProjectionResult | null;
}

/**
 * 读一次组织数据。
 *
 * 返回值**不含**权限派生 —— 权限按人物算，见 `readCharacterAuthority`。
 * 这样列表页不必为每个人都算一遍权限。
 */
export async function readOrg(saveId: string, userId: string): Promise<OrgReadResult | null> {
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
  const turn = Number(w["turn"] ?? 0);

  const ext = readOrgExt(w);
  const gone = (w["roster_gone"] as string[]) ?? [];

  if (!ext) {
    // 旧档：P1a 的只读投影。**不写档**。
    const meta = await fetchEngineMeta();
    const roster = (w["roster"] as RosterRow[] | undefined) ?? null;
    const fallback: Record<string, [string, string]> = Object.fromEntries(
      Object.entries(meta.roster).map(([name, post]) => [name, [post, meta.rosterFacs?.[name] ?? ""]]),
    );
    return {
      saveId,
      turn,
      ext: null,
      view: buildOrgView(roster, fallback, gone),
      projection: null,
    };
  }

  // 已启用：由 ext 构建视图。
  //
  // 复用 P1a 的 `buildOrgView`，但喂的是**兼容投影**出来的行 —— 这样两态
  // 走同一条渲染路径，界面不会出现「启用后长得不一样」。
  const facets = new Map<string, string>();
  const meta = await fetchEngineMeta();
  for (const [name, fac] of Object.entries(meta.rosterFacs ?? {})) facets.set(name, fac);
  // 存档名册里的派系优先（它才是权威）
  for (const r of (w["roster"] as RosterRow[] | undefined) ?? []) {
    if (r.fac) facets.set(r.name, r.fac);
  }

  const projection = projectToLegacyRoster(ext, turn, (name) => facets.get(name));
  const rows: RosterRow[] = projection.roster.map((r) => ({
    name: r.name,
    post: r.post,
    fac: r.fac,
    org: r.org,
    fen: r.fen,
    since: r.since,
    duty: r.duty,
    boss: r.boss,
  }));

  return {
    saveId,
    turn,
    ext,
    view: buildOrgView(rows, {}, gone),
    projection,
  };
}

export interface CharacterReadResult {
  saveId: string;
  turn: number;
  /** 该人物的稳定 ID；旧档为 null（尚未启用，只有姓名） */
  characterId: string | null;
  /** 兼容投影里这个人的行（旧档取自名册） */
  rows: RosterRow[];
  /** 权限派生（仅启用后有） */
  authority: CharacterAuthority | null;
}

/**
 * 读一个人的任职与权限。
 *
 * @param key 稳定人物 ID（`c_...`）或旧姓名。两者都接受 —— 工单要求
 *            「旧姓名链接经绑定解析」，所以旧链接不能断。
 */
export async function readCharacter(saveId: string, userId: string, key: string): Promise<CharacterReadResult | null> {
  const org = await readOrg(saveId, userId);
  if (!org) return null;

  if (!org.ext) {
    // 旧档：只按姓名找，没有稳定 ID、没有权限数据
    const rows = [...org.view.members.entries()]
      .filter(([name]) => name === key)
      .flatMap(([, list]) => list);
    if (rows.length === 0) return null;
    return {
      saveId,
      turn: org.turn,
      characterId: null,
      rows: rows.map((m) => ({
        name: m.name,
        post: m.post,
        fac: m.fac,
        org: m.org,
        fen: m.fen,
        since: m.since,
        duty: m.duty,
        boss: m.boss,
      })),
      authority: null,
    };
  }

  // 启用后：key 可以是稳定 ID，也可以是旧姓名
  const byId = org.ext.characters.find((c) => c.id === key);
  const byName = org.ext.characters.filter((c) => c.engineName === key);
  const target = byId ?? (byName.length === 1 ? byName[0] : undefined);
  if (!target) return null; // 找不到或重名歧义：调用方给 404 / 提示

  const authority = resolveCharacterAuthority({ ext: org.ext, characterId: target.id, turn: org.turn });
  const rows = org.projection!.roster
    .filter((r) => r.name === target.engineName)
    .map((r) => ({
      name: r.name,
      post: r.post,
      fac: r.fac,
      org: r.org,
      fen: r.fen,
      since: r.since,
      duty: r.duty,
      boss: r.boss,
    }));

  return { saveId, turn: org.turn, characterId: target.id, rows, authority };
}
