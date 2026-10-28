/**
 * 组织派生：从存档名册算出「组织 → 岗位 → 成员」的只读视图。
 *
 * 依据 SPEC §2.23.5、§4.12，实施计划 P1「数据权威与稳定引用」。
 *
 * 三条不可破的规矩：
 *
 * 1. **不新建 organization 表。** 组织不是枚举，也不是独立数据源——它是名册里
 *    出现过的 `org` 值。名册已是权威（§3.8 名册可自定义），再加一张表就有两个源，
 *    必然对不上（本项目在缓存键、库指纹上都栽过同样的跟头）。
 * 2. **派系不等于部门。** 户部、兵部同属 `fac=neige`，但它们是不同部门。
 *    所以分组必须按 `org` + 岗位，**不能按 `fac` 猜部门**（实施计划明写）。
 * 3. **旧档只读浏览，不得写档、不得触发迁移。** 线上现档没有 `roster` 键，
 *    走引擎常量兜底且缺 `fen`/`since`。这里只做派生，缺字段给合理缺省。
 *
 * 本模块是**纯函数**：不吃数据库、不碰网络、不写存档。所以能单测，
 * 也能被服务端、成员卡、模型上下文共用（计划要求「服务端统一派生」）。
 */

/** 名册里的一行（新旧档字段可能不全）。 */
export interface RosterRow {
  name: string;
  post: string;
  fac?: string;
  org?: string;
  fen?: string;
  since?: number;
  by?: string;
  duty?: string;
  boss?: string;
}

/** 一个岗位（同组织内同名岗位归为一处）。 */
export interface Office {
  /** 岗位名（旧档只有 post，没有稳定岗位 ID——见文档 §3 的「待补」） */
  name: string;
  /** 职责说明（`duty`，旧档通常没有） */
  duty?: string;
  /** 上级岗位名（`boss`，旧档通常没有） */
  boss?: string;
  /** 在任者姓名。空数组 = 出缺 */
  holders: string[];
}

/** 一个组织（`org` 的一组）。 */
export interface OrgUnit {
  /** 组织名（旧档只有字符串，没有稳定 ID——见文档 §3 的「待补」） */
  name: string;
  /** 该组织下的岗位，按名称排序 */
  offices: Office[];
  /** 该组织的人数（兼任者按人计一次） */
  headcount: number;
  /** 是否出缺首长（没有在任者） */
  vacant: boolean;
  /** 该组织里出现过的派系（只作展示，不作分组依据） */
  factions: string[];
}

export interface MemberView {
  name: string;
  post: string;
  org: string;
  /** 分管。缺省取岗位名（与 `zonghui.py:47` 物化时的口径一致） */
  fen: string;
  fac?: string;
  /** 任职起（回合）。旧档没有则为 undefined，界面显示「未知」而不是 0 */
  since?: number;
  duty?: string;
  boss?: string;
  /** 是否去职（在 `roster_gone` 里） */
  gone: boolean;
}

export interface OrgView {
  units: OrgUnit[];
  /**
   * 姓名 → 该人的**全部**任职（兼任者有多条）。
   *
   * 为什么不是「姓名 → 单条」：兼任是 R11 的硬要求（「兼任人物可出现在多个部门，
   * 仍进入同一私聊」）。我第一版按姓名存单条，兼任者的前一条会被后一条覆盖——
   * 实测：甲同时任户部与兵部时，结果里只剩兵部。
   */
  members: Map<string, MemberView[]>;
  /** 名册来源：存档里有没有 `roster` 键 */
  source: "roster" | "constant";
  /** 派生时是否发现字段缺失（供界面提示「旧档，字段不全」） */
  sparse: boolean;
}

/** 「归属未定」的哨兵值。旧档没有 `org` 时用它，界面显示为「归属待配置」。 */
export const UNASSIGNED = "（归属待配置）";

/** 派系键 → 中文名（与 `sim.py:24` 的 FAC_CN 同口径）。 */
export const FAC_CN: Record<string, string> = {
  neige: "内阁",
  silijian: "司礼监",
  duchayuan: "都察院",
  jinyiwei: "锦衣卫",
  neiwan: "内廷",
};

/**
 * 名册 → 组织视图。
 *
 * @param roster 名册行。`null` 表示存档没有 `roster` 键（旧档，走常量兜底）
 * @param fallback 旧档兜底：引擎常量名册（`name → [post, fac]`）
 * @param gone 已去职者姓名
 */
export function buildOrgView(
  roster: RosterRow[] | null,
  fallback: Record<string, [string, string]>,
  gone: string[] = [],
): OrgView {
  const sparse = roster === null;
  const rows: RosterRow[] = roster
    ? roster
    : Object.entries(fallback).map(([name, [post, fac]]) => ({
        name,
        post,
        fac,
        // 旧档没有 org 字段。
        //
        // **不能猜。** 我试过两种猜法，都不对：
        //   · 一律当「朝廷」→ 苏婉诗「贵妃·总会」被算进朝廷（实测）；
        //   · 按「职务含总会」猜 → 陆清晏「淑妃」仍被算进朝廷。
        //
        // 实施计划 §7 明写：「`fac=neiwan` 只能作待核对线索，不能把全体内廷派系
        // 当嫔妃」、旧档要「显式预设绑定」。所以这里如实标成未定，
        // 由界面提示「归属待配置」，而不是给一个看着像真的答案。
        org: UNASSIGNED,
      }));

  const members = new Map<string, MemberView[]>();
  for (const r of rows) {
    const mv: MemberView = {
      name: r.name,
      post: r.post,
      org: r.org || UNASSIGNED,
      // 缺 fen 视同岗位名——与引擎物化口径一致，界面才不会出现空分管
      fen: r.fen || r.post,
      fac: r.fac,
      // 旧档没有 since：留 undefined，界面显示「未知」，不要伪造成 0
      since: typeof r.since === "number" ? r.since : undefined,
      duty: r.duty,
      boss: r.boss,
      gone: gone.includes(r.name),
    };
    // 兼任者会有多条（同姓名、不同岗位/组织），不能覆盖
    const list = members.get(r.name) ?? [];
    list.push(mv);
    members.set(r.name, list);
  }

  // 组织 → 岗位 → 人
  const byOrg = new Map<string, Map<string, string[]>>();
  const facByOrg = new Map<string, Set<string>>();
  for (const list of members.values()) {
    for (const m of list) {
      const offices = byOrg.get(m.org) ?? new Map<string, string[]>();
      const holders = offices.get(m.post) ?? [];
      // 同一人同一岗位可能有多条（数据异常）时去重
      if (!holders.includes(m.name)) holders.push(m.name);
      offices.set(m.post, holders);
      byOrg.set(m.org, offices);

      const facs = facByOrg.get(m.org) ?? new Set<string>();
      if (m.fac) facs.add(m.fac);
      facByOrg.set(m.org, facs);
    }
  }

  const units: OrgUnit[] = [...byOrg.entries()]
    .map(([name, offices]) => {
      const officeList: Office[] = [...offices.entries()]
        .map(([officeName, holders]) => {
          // duty/boss 取任一在任者的（同岗位多任者时以首位的为准；文档 §3 已注明
          // 「稳定岗位 ID」尚未落地，这里只能如此）
          const first = members.get(holders[0]!)?.[0];
          return {
            name: officeName,
            duty: first?.duty,
            boss: first?.boss,
            holders: [...holders].sort(),
          };
        })
        .sort((a, b) => a.name.localeCompare(b.name, "zh"));

      // 人数按「人」计：兼任者在这个组织里只算一次
      const headcount = new Set(officeList.flatMap((o) => o.holders)).size;

      return {
        name,
        offices: officeList,
        headcount,
        // 出缺：该组织一个人都没有（首长是否出缺需要岗位/首长配置，P1b 才有）
        vacant: headcount === 0,
        factions: [...(facByOrg.get(name) ?? [])].sort(),
      };
    })
    // 朝廷、总会排在前面，其余按名称——纯展示排序，不影响语义
    .sort((a, b) => orgRank(a.name) - orgRank(b.name) || a.name.localeCompare(b.name, "zh"));

  return { units, members, source: roster ? "roster" : "constant", sparse };
}

function orgRank(name: string): number {
  // 「归属待配置」排最后，免得旧档的未定项抢在最前面
  const fixed = ["朝廷", "后宫", "总会"];
  const i = fixed.indexOf(name);
  return i >= 0 ? i : fixed.length;
}

/**
 * 某组织的成员（按岗位分组）。
 *
 * 兼任者只出现一次——他在同一 org 下如果有多个 post，`buildOrgView` 会把他
 * 放进多个 Office 的 `holders` 里，所以这里要去重。
 */
/** 某组织内的**人**（姓名去重）。左栏列成员用它——兼任者只出现一次。 */
export function memberNames(org: OrgUnit): string[] {
  return [...new Set(org.offices.flatMap((o) => o.holders))];
}

/**
 * 某组织内的**任职条目**（兼任者在同一组织有两个岗位时返回两条）。
 *
 * 与 `memberNames` 的区别：这里要的是「他在这儿的每个岗位」，
 * 成员卡要逐条列出职责。要「列人」用 `memberNames`。
 */
export function membersOf(org: OrgUnit, members: Map<string, MemberView[]>): MemberView[] {
  const out: MemberView[] = [];
  for (const office of org.offices) {
    for (const name of office.holders) {
      const inThisOrg = (members.get(name) ?? []).filter((m) => m.org === org.name && m.post === office.name);
      if (inThisOrg.length) out.push(...inThisOrg);
    }
  }
  return out;
}

/**
 * 反查：某人在哪些组织里任职。
 *
 * 用于「兼任人物可出现在多个部门，仍进入同一私聊」（R11 验收）。
 */
export function orgsOfMember(view: OrgView, name: string): string[] {
  const out: string[] = [];
  for (const u of view.units) {
    if (u.offices.some((o) => o.holders.includes(name))) out.push(u.name);
  }
  return out;
}

/** 某人的全部任职；不认识返回空数组。 */
export function postsOf(view: OrgView, name: string): MemberView[] {
  return view.members.get(name) ?? [];
}

/** 某人的主任职（第一条）。界面要显示「当前职务」时用它，不要直接下标。 */
export function primaryPost(view: OrgView, name: string): MemberView | undefined {
  return view.members.get(name)?.[0];
}

/** 按组织名的稳定排序 + 搜索过滤（角色页左栏用）。 */
export function filterUnits(view: OrgView, query: string): OrgUnit[] {
  const q = query.trim();
  if (!q) return view.units;
  return view.units
    .map((u) => {
      // 组织名命中 → 整组保留；否则只留命中的成员所在岗位
      if (u.name.includes(q)) return u;
      const offices = u.offices
        .map((o) => ({ ...o, holders: o.holders.filter((n) => n.includes(q) || o.name.includes(q)) }))
        .filter((o) => o.holders.length > 0);
      return offices.length ? { ...u, offices, headcount: new Set(offices.flatMap((o) => o.holders)).size } : null;
    })
    .filter((u): u is OrgUnit => u !== null);
}
