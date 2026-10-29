import type { CharacterAuthority } from "./authority";

/**
 * P1a 的只读组织投影。旧档取引擎默认归属，自定义档取实际名册；派系不作部门。
 * 本模块不写存档、不授予权限。稳定 ID、可编辑组织和正式任职扩展仍在 P1b。
 */
export interface RosterRow {
  characterId?: string;
  positionId?: string;
  appointmentId?: string;
  unitId?: string;
  name: string;
  post: string;
  fac?: string;
  org?: string;
  fen?: string;
  since?: number;
  by?: string;
  duty?: string;
  boss?: string;
  /** 只读投影带出的在职状态；旧名册行可以没有 */
  gone?: boolean;
  /** 仅为旧预设宫廷身份展示 */
  displayOnly?: boolean;
}

export interface Office {
  id?: string;
  name: string;
  department: string;
  duty?: string;
  boss?: string;
  holders: string[];
}

export interface OrgUnit {
  id?: string;
  parentId?: string | null;
  kind?: string;
  name: string;
  /** 展开部门视图时保留实际所属，不用部门名冒充原 org。 */
  parent?: string;
  offices: Office[];
  headcount: number;
  /** 此组无在任者；不表示已经判断过首长出缺。 */
  vacant: boolean;
  factions: string[];
}

export interface MemberView {
  characterId?: string;
  positionId?: string;
  appointmentId?: string;
  unitId?: string;
  name: string;
  post: string;
  org: string;
  department: string;
  fen: string;
  fac?: string;
  since?: number;
  duty?: string;
  boss?: string;
  gone: boolean;
  /** 仅为旧预设的宫廷身份展示，不是新增任职或授权。 */
  displayOnly?: boolean;
}

export interface OrgView {
  authorities?: Map<string, CharacterAuthority>;
  units: OrgUnit[];
  /** P1a 暂用姓名关联；不冒充已实现稳定人物 ID。 */
  members: Map<string, MemberView[]>;
  source: "roster" | "constant";
  sparse: boolean;
}

export const UNASSIGNED = "（归属待配置）";
export const FAC_CN: Record<string, string> = {
  neige: "内阁", silijian: "司礼监", duchayuan: "都察院", jinyiwei: "锦衣卫", neiwan: "内廷",
};

/** 旧朝廷预设的明确岗位/部门绑定；不按派系、关键词或新姓名推断。 */
const COURT_DEPARTMENTS: Record<string, string> = {
  "首辅·内阁": "内阁", "次辅·内阁": "内阁", 户部: "户部", 吏部: "吏部", 兵部: "兵部",
  工部: "工部", 礼部: "礼部", 刑部: "刑部", 都察院: "都察院", 言官: "言官",
  司礼监: "司礼监", 御马监: "御马监", 锦衣卫: "锦衣卫",
};

/** 已确认的预设双重身份；只匹配原姓名/原岗位/总会归属，保留实际财务任职。 */
const INNER_BINDINGS: Record<string, { posts: string[]; title: string }> = {
  苏婉诗: { posts: ["贵妃·总会"], title: "贵妃" },
  陆清晏: { posts: ["淑妃"], title: "淑妃" },
  沈知微: { posts: ["内廷", "德妃·总会 COO"], title: "德妃" },
};

export function legacyDepartment(org: string, post: string): string {
  return org === "朝廷" ? Object.hasOwn(COURT_DEPARTMENTS, post) ? COURT_DEPARTMENTS[post]! : post : org;
}

export function buildOrgView(
  roster: RosterRow[] | null,
  fallback: Record<string, [string, string]>,
  gone: string[] = [],
  defaults?: RosterRow[],
): OrgView {
  // 显式空名册不兜底；不从未知预设中伪造 org/fen/since。
  const rows: RosterRow[] = roster ?? defaults ?? Object.entries(fallback).map(([name, [post, fac]]) => ({ name, post, fac }));
  const goneSet = new Set(gone);
  const members = new Map<string, MemberView[]>();
  function append(m: MemberView): void {
    const list = members.get(m.name) ?? [];
    if (!list.some((r) => r.org === m.org && r.department === m.department && r.post === m.post)) list.push(m);
    members.set(m.name, list);
  }
  for (const r of rows) {
    const org = r.org || UNASSIGNED;
    const member: MemberView = {
      name: r.name, post: r.post, org,
      department: org === "朝廷"
        ? Object.hasOwn(COURT_DEPARTMENTS, r.post) ? COURT_DEPARTMENTS[r.post]! : r.post
        : org,
      fen: r.fen || r.post, fac: r.fac,
      since: typeof r.since === "number" && Number.isFinite(r.since) ? r.since : undefined,
      duty: r.duty, boss: r.boss, gone: goneSet.has(r.name),
    };
    append(member);
    const binding = Object.hasOwn(INNER_BINDINGS, r.name) ? INNER_BINDINGS[r.name] : undefined;
    if (org === "总会" && binding?.posts.includes(r.post)) {
      append({ ...member, org: "后宫", department: "后宫", post: binding.title,
        fen: "宫廷身份", since: undefined, duty: undefined, boss: undefined, displayOnly: true });
    }
  }
  // 引擎 remove 会从 roster 删除该行，只把姓名留在 roster_gone；保留历史入口但不猜原职。
  for (const name of goneSet) if (!members.has(name)) {
    append({ name, post: "原任职未知", org: "历史人物", department: "历史人物", fen: "未记载", gone: true });
  }

  const groups = new Map<string, Map<string, Office>>();
  for (const posts of members.values()) for (const m of posts) {
    const offices = groups.get(m.org) ?? new Map<string, Office>();
    const office = offices.get(m.post) ?? { name: m.post, department: m.department,
      duty: m.duty, boss: m.boss, holders: [] };
    if (!office.holders.includes(m.name)) office.holders.push(m.name);
    offices.set(m.post, office);
    groups.set(m.org, offices);
  }
  const units = [...groups].map(([name, offices]) => makeUnit(name, [...offices.values()], members))
    .sort((a, b) => orgRank(a.name) - orgRank(b.name) || a.name.localeCompare(b.name, "zh"));
  return { units, members, source: roster === null ? "constant" : "roster",
    sparse: roster === null || rows.some((r) => !r.org || !r.fen || r.since === undefined) };
}

function orgRank(name: string): number {
  const i = ["朝廷", "后宫", "总会"].indexOf(name);
  return i >= 0 ? i : 3;
}

function makeUnit(name: string, offices: Office[], members: OrgView["members"], parent?: string, unitId?: string, kind?: string, parentId?: string | null): OrgUnit {
  const inGroup = [...members.values()].flat().filter((m) => (unitId ? m.unitId === unitId : m.org === (parent ?? name))
    && offices.some((o) => (o.id ? o.id === m.positionId : o.name === m.post) && o.holders.includes(m.name)));
  const headcount = new Set(inGroup.filter((m) => !m.gone).map((m) => m.name)).size;
  return { name, ...(unitId ? { id: unitId } : {}), ...(kind ? { kind } : {}), ...(parent ? { parent } : {}),
    ...(parentId !== undefined ? { parentId } : {}),
    offices: offices.map((o) => ({ ...o, holders: [...o.holders].sort() }))
      .sort((a, b) => a.name.localeCompare(b.name, "zh")),
    headcount, vacant: headcount === 0,
    factions: [...new Set(inGroup.flatMap((m) => m.fac ? [m.fac] : []))].sort() };
}

/**
 * 展开实际部门供左栏折叠。
 *
 * **必须分清两种单位**（审阅 R5）：
 *
 * 1. **真实组织节点**（`load.ts` 从 `org_ext.units` 建出来的，一定有 `id`）：
 *    它本身就是部门，保留稳定 `id`、真实 `parentId`、名字和空态，**不拆、不加 `parent`**。
 *    一旦给它加上 `parent`，`departmentGroupKey` 会当它是虚拟部门，
 *    同父级的户部/兵部各成一组，`moveDepartment` 永远返回 null——排序接不上。
 * 2. **旧聚合名册投影**（旧档没有 `org_ext` 时的 `buildOrgView`，unit 没有 `id`；
 *    或种子把十二个衙门压在一个 "朝廷" 节点里的 `legacy-court`）：
 *    按 `office.department` 拆成旧部门名，并标记 `parent`。这是历史口径，继续兼容。
 */
export function departmentUnits(view: OrgView): OrgUnit[] {
  return view.units.flatMap((u) => {
    const legacyAggregate = u.kind === "legacy-court" || u.id === undefined;
    if (!legacyAggregate) return [u];
    if (u.offices.length === 0) return [{ ...u, parent: u.name }];
    const byDepartment = new Map<string, Office[]>();
    for (const office of u.offices) {
      const list = byDepartment.get(office.department) ?? [];
      list.push(office);
      byDepartment.set(office.department, list);
    }
    return [...byDepartment].map(([name, offices]) => makeUnit(name, offices, view.members, u.name, u.id, u.kind, u.parentId));
  });
}

/**
 * 界面展开/选择与排序用的稳定键。
 *
 * - 真实组织节点：用稳定 `id`，改名不丢排序；
 * - 旧投影拆出的虚拟部门：用 `[来源组织ID, 部门名]`，同名不同父不串；
 * - 更旧、无 ID 的投影：用 `[父组织名, 部门名]` 兜底。
 *
 * 它不是持久化组织 ID；真实组织的权威 ID 仍是 `id` 本身。
 */
export function unitKey(unit: OrgUnit): string {
  if (unit.id && unit.parent === undefined && unit.parentId !== undefined) return unit.id;
  return JSON.stringify([unit.id ?? unit.parent ?? unit.name, unit.name]);
}

export function memberNames(org: OrgUnit): string[] {
  return [...new Set(org.offices.flatMap((o) => o.holders))];
}

export function membersOf(org: OrgUnit, members: Map<string, MemberView[]>): MemberView[] {
  return org.offices.flatMap((office) => office.holders.flatMap((name) =>
    (members.get(name) ?? []).filter((m) => (org.id ? m.unitId === org.id : m.org === (org.parent ?? org.name))
      && (office.id ? m.positionId === office.id : m.post === office.name) && (!org.parent || m.department === org.name))));
}

export function orgsOfMember(view: OrgView, name: string): string[] {
  return view.units.filter((u) => memberNames(u).includes(name)).map((u) => u.name);
}
export function postsOf(view: OrgView, name: string): MemberView[] { return view.members.get(name) ?? []; }
/** 仅是首条展示记录，不表示获授「主职」。 */
export function primaryPost(view: OrgView, name: string): MemberView | undefined { return postsOf(view, name)[0]; }

export function filterUnits(view: OrgView, query: string): OrgUnit[] {
  const q = query.trim();
  if (!q) return view.units;
  return view.units.flatMap((u) => {
    // 空部门原样保留（真实节点不能因为「没人」就被加上 parent 变成虚拟部门）
    if (u.offices.length === 0) return [u];
    if (u.name.includes(q) || u.parent?.includes(q)) return [u];
    const offices = u.offices.map((o) => ({ ...o,
      holders: o.holders.filter((n) => n.includes(q) || o.name.includes(q) || o.department.includes(q)) }))
      .filter((o) => o.holders.length > 0);
    return offices.length ? [makeUnit(u.name, offices, view.members, u.parent, u.id, u.kind, u.parentId)] : [];
  });
}
