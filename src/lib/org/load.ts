/** 统一组织读取：按用户/存档过滤，全任职用于界面，单主职投影仅供旧引擎兼容。 */
import { and, eq } from "drizzle-orm";
import { fetchEngineMeta } from "@/ai/meta";
import { getDb } from "@/db";
import { save } from "@/db/schema";
import { loadFiles } from "@/engine-client/dir";
import { activeAppointments, resolveCharacterAuthority, resolveActionAuthority, type CharacterAuthority, type ActionAuthority } from "./authority";
import { buildOrgView, legacyDepartment, type OrgView, type RosterRow, type MemberView } from "./view";
import { projectToLegacyRoster, type ProjectionResult } from "./projection";
import { readOrgExt, type OrgExt } from "./schema";

export interface OrgReadResult {
  saveId: string;
  save: { id: string; name: string; turn: number; date: string; version: number };
  turn: number;
  ext: OrgExt | null;
  view: OrgView;
  projection: ProjectionResult | null;
}
export async function readOrg(saveId: string, userId: string): Promise<OrgReadResult | null> {
  const db = getDb();
  const [row] = await db.select().from(save).where(and(eq(save.id, saveId), eq(save.userId, userId))).limit(1);
  if (!row) return null;
  const dir = await loadFiles(db, saveId, ["world.json"]);
  if (!dir["world.json"]) return null;
  const world = JSON.parse(dir["world.json"].toString("utf8")) as Record<string, any>;
  const turn = Number(world.turn ?? 0);
  const ext = readOrgExt(world);
  const roster = (world.roster as RosterRow[] | undefined) ?? null;
  const meta = roster === null ? await fetchEngineMeta() : null;
  const fallback: Record<string, [string, string]> = Object.fromEntries(Object.entries(meta?.roster ?? {}).map(([name, post]) => [name, [post, meta?.rosterFacs?.[name] ?? ""]]));
  const brief = { id: row.id, name: row.name, turn, date: String(world.date ?? ""), version: row.version };
  if (!ext) return { saveId, save: brief, turn, ext: null,
    view: buildOrgView(roster, fallback, world.roster_gone ?? [], meta?.rosterDefaults), projection: null };

  const legacy = roster ?? meta?.rosterDefaults ?? Object.entries(fallback).map(([name, [post, fac]]) => ({ name, post, fac }));
  const facets = new Map(legacy.map((r) => [r.name, r.fac]));
  const projection = projectToLegacyRoster(ext, turn, (name) => facets.get(name));
  const members = new Map<string, MemberView[]>();
  const authorities = new Map<string, CharacterAuthority>();
  for (const ch of ext.characters) {
    const authority = resolveCharacterAuthority({ ext, characterId: ch.id, turn });
    authorities.set(ch.engineName, authority);
    const rows: MemberView[] = authority.appointments.flatMap((appt) => {
      const pos = ext.positions.find((p) => p.id === appt.positionId);
      const unit = ext.units.find((u) => u.id === pos?.unitId);
      if (!pos || !unit) return [];
      return [{ name: ch.engineName, characterId: ch.id, positionId: pos.id, appointmentId: appt.id,
        unitId: unit.id, post: pos.name, org: unit.name, department: ext.source?.startsWith("seed-v") ? legacyDepartment(unit.name, pos.name) : unit.name, fac: facets.get(ch.engineName),
        fen: appt.fen || pos.name, since: appt.startTurnKnown === false ? undefined : appt.startTurn,
        duty: pos.duties, boss: ext.positions.find((p) => p.id === pos.parentPositionId)?.name, gone: false }];
    });
    // 没有任职的稳定人物仍可按 ID 查看，不能因无主职就从人物列表消失。
    members.set(ch.engineName, rows.length ? rows : [{ name: ch.engineName, characterId: ch.id,
      post: "暂无在任岗位", org: "历史人物", department: "历史人物", fen: "未记载", gone: true, fac: facets.get(ch.engineName) }]);
  }
  const model = ext;
  function groupKind(unit: OrgExt["units"][number]): string {
    if (model.source?.startsWith("seed-v") && unit.name === "朝廷") return "legacy-court";
    const seen = new Set<string>();
    let current: typeof unit | undefined = unit;
    while (current && !seen.has(current.id)) {
      seen.add(current.id);
      if (["inner", "harem", "court", "fund"].includes(current.kind)) return current.name === "后宫" ? "harem" : current.kind;
      current = model.units.find((u) => u.id === current?.parentId);
    }
    return "custom";
  }
  const units: OrgView["units"] = ext.units.map((unit) => {
    const offices = ext.positions.filter((p) => p.unitId === unit.id).map((p) => ({ id: p.id, name: p.name, department: ext.source?.startsWith("seed-v") ? legacyDepartment(unit.name, p.name) : unit.name,
      holders: [...new Set([...members.values()].flat().filter((m) => m.positionId === p.id && !m.gone).map((m) => m.name))],
      duty: p.duties, boss: ext.positions.find((x) => x.id === p.parentPositionId)?.name }));
    const rows = [...members.values()].flat().filter((m) => m.unitId === unit.id && !m.gone);
    const headcount = new Set(rows.map((m) => m.characterId)).size;
    return { id: unit.id, name: unit.name, parentId: unit.parentId, kind: groupKind(unit), offices,
      headcount, vacant: headcount === 0, factions: [...new Set(rows.flatMap((m) => m.fac ? [m.fac] : []))] };
  });
  const history = [...members.values()].flat().filter((m) => m.gone);
  if (history.length) units.push({ name: "历史人物", parentId: null, kind: "custom",
    offices: [{ name: "暂无在任岗位", department: "历史人物", holders: history.map((m) => m.name), duty: undefined, boss: undefined }],
    headcount: 0, vacant: true, factions: [] });
  return { saveId, save: brief, turn, ext, projection, view: { units, members, authorities, source: "roster", sparse: false } };
}

export interface CharacterReadResult {
  saveId: string; turn: number; date: string; characterId: string | null; name: string;
  rows: RosterRow[]; authority: CharacterAuthority | null; actionChecks: ActionAuthority[];
}
export async function readCharacter(saveId: string, userId: string, key: string): Promise<CharacterReadResult | null> {
  const org = await readOrg(saveId, userId);
  if (!org) return null;
  if (!org.ext) {
    const rows = org.view.members.get(key);
    return rows ? { saveId, turn: org.turn, date: org.save.date, name: key, characterId: null, rows, authority: null, actionChecks: [] } : null;
  }
  const hits = org.ext.characters.filter((c) => c.id === key || c.engineName === key);
  if (hits.length !== 1) return null;
  const target = hits[0]!;
  const authority = org.view.authorities!.get(target.engineName)!;
  const rows = (org.view.members.get(target.engineName) ?? []).filter((r) => !!r.appointmentId);
  const actionChecks = org.ext.requirements.map((requirement) => resolveActionAuthority({ ext: org.ext!,
    characterId: target.id, turn: org.turn, action: requirement.action, requirement }));
  return { saveId, turn: org.turn, date: org.save.date, name: target.engineName, characterId: target.id, rows, authority, actionChecks };
}
