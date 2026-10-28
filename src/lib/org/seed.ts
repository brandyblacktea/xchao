/** 首次技术映射：确定性 ID，保留原分管与未知任职起，多任职不猜主职。 */

import { createHash } from "node:crypto";

import {
  ORG_SCHEMA_VERSION,
  type AppointmentRow,
  type CharacterRow,
  type LegacyBindingRow,
  type OrgExt,
  type OrgUnitRow,
  type PositionRow,
} from "./schema";

/** 播种算法版本。改了算法要升它，并用 `legacyBindings.seedVersion` 判断旧数据。 */
export const SEED_VERSION = 1;

/**
 * 生成确定性 ID。
 *
 * 输入是「存档命名空间 + 类型 + 业务键」，输出 `前缀_` + 16 位十六进制。
 * 前缀让 ID 自解释（`u_`组织 / `p_`岗位 / `c_`人物 / `a_`任职）。
 *
 * @param namespace 存档标识。同一份源数据在不同存档里必须得到不同 ID
 *                  （工单：复制存档「按新存档隔离」）
 */
export function stableId(namespace: string, kind: "u" | "p" | "c" | "a", key: string): string {
  const digest = createHash("sha256")
    .update(JSON.stringify([SEED_VERSION, namespace, kind, key]))
    .digest("hex")
    .slice(0, 16);
  return `${kind}_${digest}`;
}

/** 播种输入：现有名册的一行 + 它所属的旧归属。 */
export interface SeedRosterRow {
  name: string;
  post: string;
  org: string;
  fac?: string;
  fen?: string;
  since?: number;
  primary?: boolean;
  duty?: string;
}

/** 播种结果：一份完整的 `org_ext`，以及给人看的映射清单。 */
export interface SeedResult {
  ext: OrgExt;
  /** 映射明细，供「首次启用前显示映射和差异清单」（工单 §8） */
  mapping: {
    unit: string;
    position: string;
    character: string;
    /** 该人物在此组织下的任职 ID */
    appointment: string;
    /** 是否被选为兼容投影的主职 */
    primary: boolean;
  }[];
}

/**
 * 从名册播种出一份 `org_ext`。
 *
 * **只做技术映射，不发明任何新任职/职权/额度**（工单 §2：首次启用只允许保全部旧语义的
 * 技术映射）。这里只产出：组织、岗位、人物、任职 —— 四张表。
 * `powers` / `grants` / `requirements` / `flowRoles` 全部留空，
 * 因为「新增职权要单列差异，不能夹进技术迁移」。
 *
 * 唯一任职可无损映射；兼任只认输入显式指定的 primary，否则保留待处理。
 */
export function seedOrgExt(namespace: string, roster: SeedRosterRow[]): SeedResult {
  const units = new Map<string, OrgUnitRow>();
  const positions = new Map<string, PositionRow>();
  const characters = new Map<string, CharacterRow>();
  const appointments: AppointmentRow[] = [];
  const bindings = new Map<string, LegacyBindingRow>();
  const mapping: SeedResult["mapping"] = [];

  for (const r of roster) {
    // 组织：按 org 名（旧档只有字符串）。同一 org 只建一条
    const unitId = stableId(namespace, "u", r.org);
    if (!units.has(unitId)) {
      units.set(unitId, {
        id: unitId,
        name: r.org,
        parentId: null,
        kind: r.org === "后宫" ? "harem" : r.org === "内廷" ? "inner" : r.org === "总会" ? "fund" : r.org === "朝廷" ? "court" : "custom",
        status: "active",
      });
    }

    // 岗位：同一组织内同名岗位归一处。业务键 = org + post
    // （岗位名不是永久外键，引用一律用 id；改名另走变更接口）
    const posId = stableId(namespace, "p", JSON.stringify([r.org, r.post]));
    if (!positions.has(posId)) {
      positions.set(posId, {
        id: posId,
        unitId,
        name: r.post,
        duties: r.duty,
        parentPositionId: null,
        head: false,
        maxHolders: 1,
        powerIds: [],
      });
    } else {
      // 同一岗位有第二人任职时放宽上限——不去猜「应该几人」，如实记录现状
      const p = positions.get(posId)!;
      p.maxHolders = Math.max(p.maxHolders ?? 1, 2);
    }

    // 人物：按姓名。engineName 与旧名册姓名一一对应
    const charId = stableId(namespace, "c", r.name);
    if (!characters.has(charId)) {
      characters.set(charId, { id: charId, engineName: r.name, status: "active" });
    }

    // 任职：业务键 = 人物 + 岗位（同一人同一岗位只一条）
    const apptId = stableId(namespace, "a", JSON.stringify([r.name, r.org, r.post]));
    if (!appointments.some((a) => a.id === apptId)) {
      appointments.push({
        id: apptId,
        characterId: charId,
        positionId: posId,
        startTurn: typeof r.since === "number" ? r.since : 0,
        endTurn: null,
        primary: r.primary === true,
        startTurnKnown: typeof r.since === "number",
        fen: r.fen || r.post,
        source: "seed",
        status: "active",
      });
    }

    if (!bindings.has(charId)) {
      bindings.set(charId, {
        engineName: r.name,
        characterId: charId,
        primaryAppointmentId: undefined,
        seedVersion: SEED_VERSION,
      });
    }

    mapping.push({ unit: r.org, position: r.post, character: r.name, appointment: apptId, primary: false });
  }

  // 唯一任职可无损映射；多任职只认明确指定，排序不能替玩家决定主职。
  for (const ch of characters.values()) {
    const list = appointments.filter((a) => a.characterId === ch.id);
    if (list.length === 1) list[0]!.primary = true;
    const primary = list.filter((a) => a.primary);
    if (primary.length === 1) {
      bindings.get(ch.id)!.primaryAppointmentId = primary[0]!.id;
      for (const m of mapping) if (m.appointment === primary[0]!.id) m.primary = true;
    }
  }
  for (const pos of positions.values()) {
    pos.maxHolders = new Set(appointments.filter((a) => a.positionId === pos.id).map((a) => a.characterId)).size;
  }

  return {
    ext: {
      schemaVersion: ORG_SCHEMA_VERSION,
      revision: 0,
      source: `seed-v${SEED_VERSION}`,
      units: [...units.values()].sort((a, b) => a.name.localeCompare(b.name, "zh")),
      positions: [...positions.values()].sort((a, b) => a.name.localeCompare(b.name, "zh")),
      characters: [...characters.values()].sort((a, b) => a.engineName.localeCompare(b.engineName, "zh")),
      appointments: appointments.sort((a, b) => a.id.localeCompare(b.id)),
      powers: [],
      grants: [],
      restrictions: [],
      requirements: [],
      flowRoles: [],
      legacyBindings: [...bindings.values()].sort((a, b) => a.engineName.localeCompare(b.engineName, "zh")),
    },
    mapping: mapping.sort((a, b) => a.character.localeCompare(b.character, "zh")),
  };
}
