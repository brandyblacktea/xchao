/**
 * 首次播种：从现有名册生成稳定 ID（P1b-1）。
 *
 * 工单 §3 的硬要求：
 * > 首次映射 ID 必须**可重复生成**；同一存档/同一源数据反复预览或启用**不产生新人物**。
 * > 实现方固定算法及跨 Python/TS 样例，新增对象的 ID 由服务端分配，幂等重试复用原 ID。
 *
 * 所以播种**不能用随机 UUID** —— 那样每次预览都会生成一批新 ID，
 * 反复预览就会「凭空多出人物」，正是工单禁止的。
 *
 * 做法：用**内容哈希**当 ID。同样的输入（存档标识 + 类型 + 业务键）永远得到同一个 ID。
 * 这样：
 * - 反复预览 → 同一批 ID（幂等）；
 * - 不需要把「预览结果」存下来才能保持一致；
 * - 日后真启用时，写进 `org_ext` 的就是这批 ID，与预览所见一致。
 *
 * **重要**：这只用于「首次播种」。一旦启用，ID 就固定在 `org_ext` 里了，
 * 后续改名/调职**不会**改变它（工单：ID 不随改名/调职改变）。
 * 所以这里的哈希只吃「业务键」（姓名、岗位名），不吃「会变的东西」
 * （职务名可以改，但岗位 ID 由 unitId+岗位名定，改名后另议——见 §3 备注）。
 */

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
    .update(`${SEED_VERSION}|${namespace}|${kind}|${key}`)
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
 * 主职选择规则（工单：不能按数组第一条默认为主职）：
 * 按 `(since 升序, org 排名, post)` 排，取第一条。这是**确定的**，
 * 且写进 `legacyBindings.primaryAppointmentId`，不是运行时猜。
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
        kind: r.org === "后宫" ? "inner" : r.org === "总会" ? "fund" : "court",
        status: "active",
      });
    }

    // 岗位：同一组织内同名岗位归一处。业务键 = org + post
    // （岗位名不是永久外键，引用一律用 id；改名另走变更接口）
    const posId = stableId(namespace, "p", `${r.org}\u0000${r.post}`);
    if (!positions.has(posId)) {
      positions.set(posId, {
        id: posId,
        unitId,
        name: r.post,
        duties: undefined,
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
    const apptId = stableId(namespace, "a", `${r.name}\u0000${r.org}\u0000${r.post}`);
    if (!appointments.some((a) => a.id === apptId)) {
      appointments.push({
        id: apptId,
        characterId: charId,
        positionId: posId,
        startTurn: typeof r.since === "number" ? r.since : 0,
        endTurn: null,
        primary: false, // 下面统一选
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

  // 选主职：按 (since 升序, org 排名, 岗位名) 定序，取第一条。
  //
  // 为什么要定序而不是取数组第一条：工单明写「不能按数组首条默认为主职」。
  // 这里的序是**确定的**（同样的名册永远选出同一个），并且结果写进
  // `legacyBindings.primaryAppointmentId`，运行时不再猜。
  const meta = new Map<string, { since: number; org: string; post: string }>();
  for (const m of mapping) {
    const a = appointments.find((x) => x.id === m.appointment);
    if (a) meta.set(a.id, { since: a.startTurn, org: m.unit, post: m.position });
  }

  const byCharacter = new Map<string, AppointmentRow[]>();
  for (const a of appointments) {
    const list = byCharacter.get(a.characterId) ?? [];
    list.push(a);
    byCharacter.set(a.characterId, list);
  }
  for (const [charId, list] of byCharacter) {
    const sorted = [...list].sort((x, y) => {
      const ax = meta.get(x.id) ?? { since: 0, org: "", post: "" };
      const ay = meta.get(y.id) ?? { since: 0, org: "", post: "" };
      return (
        ax.since - ay.since ||
        orgRank(ax.org) - orgRank(ay.org) ||
        ax.post.localeCompare(ay.post, "zh")
      );
    });
    const top = sorted[0];
    if (top) {
      top.primary = true;
      const b = bindings.get(charId);
      if (b) b.primaryAppointmentId = top.id;
      const m = mapping.find((x) => x.appointment === top.id);
      if (m) m.primary = true;
    }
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

/** 组织优先级：朝廷 < 后宫 < 总会 < 其余。只用于选出确定的主职，不表示地位。 */
function orgRank(org: string): number {
  const i = ["朝廷", "后宫", "总会"].indexOf(org);
  return i >= 0 ? i : 3;
}
