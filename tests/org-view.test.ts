import { describe, expect, it } from "vitest";

import {
  UNASSIGNED,
  buildOrgView,
  filterUnits,
  departmentUnits,
  memberNames,
  membersOf,
  orgsOfMember,
  postsOf,
  primaryPost,
  type RosterRow,
} from "@/lib/org/view";

/** 组织/派系分离，未知预设不猜归属，显式默认绑定及兼任的只读回归。 */

const roster: RosterRow[] = [
  { name: "沈清漪", post: "首辅·内阁", fac: "neige", org: "朝廷", fen: "首辅·内阁", since: 0 },
  { name: "顾惜珠", post: "户部", fac: "neige", org: "朝廷", fen: "户部", since: 0 },
  { name: "秦惊鸿", post: "兵部", fac: "neige", org: "朝廷", fen: "兵部", since: 0 },
  { name: "苏婉诗", post: "贵妃·总会", fac: "neiwan", org: "总会", fen: "总裁", since: 0 },
  { name: "陆清晏", post: "淑妃", fac: "neiwan", org: "后宫", fen: "淑妃", since: 3 },
];

describe("组织派生", () => {
  it("按 org 分组，不按 fac 分组", () => {
    const v = buildOrgView(roster, {}, []);
    const names = v.units.map((u) => u.name);
    expect(names).toContain("朝廷");
    // 户部与兵部同属 neige，但都是朝廷下的**不同岗位**
    const court = v.units.find((u) => u.name === "朝廷")!;
    expect(court.offices.map((o) => o.name)).toEqual(expect.arrayContaining(["户部", "兵部"]));
    expect(court.offices.find((o) => o.name === "户部")!.holders).toEqual(["顾惜珠"]);
    expect(court.offices.find((o) => o.name === "兵部")!.holders).toEqual(["秦惊鸿"]);
  });

  it("朝廷排在前、总会次之、其余按名", () => {
    const v = buildOrgView(roster, {}, []);
    expect(v.units.map((u) => u.name)).toEqual(["朝廷", "后宫", "总会"]);
  });

  it("headcount 按人计，兼任只算一次", () => {
    // 同一人在朝廷有两个岗位
    const dual: RosterRow[] = [
      { name: "甲", post: "户部", org: "朝廷" },
      { name: "甲", post: "兵部", org: "朝廷" },
      { name: "乙", post: "工部", org: "朝廷" },
    ];
    const v = buildOrgView(dual, {}, []);
    const court = v.units.find((u) => u.name === "朝廷")!;
    expect(court.headcount).toBe(2); // 甲、乙
    expect(court.offices).toHaveLength(3);
    // 「列人」用 memberNames（去重）；「列任职」用 membersOf（兼职者两条）
    expect(memberNames(court).sort()).toEqual(["乙", "甲"]);
    expect(membersOf(court, v.members)).toHaveLength(3);
  });

  it("反查某人在哪些组织（兼任多部门）", () => {
    const multi: RosterRow[] = [
      { name: "甲", post: "户部", org: "朝廷" },
      { name: "甲", post: "总裁", org: "总会" },
    ];
    const v = buildOrgView(multi, {}, []);
    expect(orgsOfMember(v, "甲").sort()).toEqual(["总会", "朝廷"]);
  });

  it("去职者仍出现在名册里，只是标记 gone", () => {
    const v = buildOrgView(roster, {}, ["顾惜珠"]);
    expect(primaryPost(v, "顾惜珠")!.gone).toBe(true);
    // 不删人——计划要求「去职不删除人物及会话」
    expect(postsOf(v, "顾惜珠")).toHaveLength(1);
  });
});

describe("旧档（没有 roster 键）不能猜归属", () => {
  const fallback: Record<string, [string, string]> = {
    沈清漪: ["首辅·内阁", "neige"],
    苏婉诗: ["贵妃·总会", "neiwan"],
    陆清晏: ["淑妃", "neiwan"],
  };

  it("标为「归属待配置」，而不是硬塞进朝廷或总会", () => {
    const v = buildOrgView(null, fallback, []);
    expect(v.units.every((u) => u.name === UNASSIGNED)).toBe(true);
    // 尤其不能把「淑妃」当成朝廷的人
    const court = v.units.find((u) => u.name === "朝廷");
    expect(court).toBeUndefined();
  });

  it("source=constant、sparse=true，供界面提示旧档字段不全", () => {
    const v = buildOrgView(null, fallback, []);
    expect(v.source).toBe("constant");
    expect(v.sparse).toBe(true);
  });

  it("缺 fen 取岗位名（与引擎物化口径一致），不出现空分管", () => {
    const v = buildOrgView(null, fallback, []);
    expect(primaryPost(v, "沈清漪")!.fen).toBe("首辅·内阁");
  });

  it("缺 since 留 undefined，不伪造成 0", () => {
    const v = buildOrgView(null, fallback, []);
    expect(primaryPost(v, "沈清漪")!.since).toBeUndefined();
  });

  it("空名册不回填默认人（计划要求「显式空名册不回填」）", () => {
    const v = buildOrgView([], { 沈清漪: ["首辅·内阁", "neige"] }, []);
    expect(v.members.size).toBe(0);
    expect(v.source).toBe("roster");
  });
});

describe("左栏搜索过滤", () => {
  const v = buildOrgView(roster, {}, []);

  it("空查询返回全部", () => {
    expect(filterUnits(v, "")).toHaveLength(v.units.length);
  });

  it("按组织名命中时整组保留", () => {
    const out = filterUnits(v, "朝廷");
    expect(out).toHaveLength(1);
    expect(out[0]!.headcount).toBe(3);
  });

  it("按人名命中时只留命中的岗位", () => {
    const out = filterUnits(v, "顾惜珠");
    expect(out).toHaveLength(1);
    const court = out[0]!;
    expect(court.offices.map((o) => o.name)).toEqual(["户部"]);
    expect(court.headcount).toBe(1);
  });

  it("按岗位名命中", () => {
    const out = filterUnits(v, "兵部");
    expect(out.flatMap((u) => u.offices.map((o) => o.name))).toContain("兵部");
  });

  it("无命中时返回空数组", () => {
    expect(filterUnits(v, "不存在的部门")).toEqual([]);
  });
});

// 审阅回归：默认归属来自引擎，不靠派系或姓名模糊匹配。
describe("默认预设与兼任展示回归", () => {
  const defaults: RosterRow[] = [
    { name: "顾惜珠", post: "户部", fac: "neige", org: "朝廷", fen: "户部" },
    { name: "秦惊鸿", post: "兵部", fac: "neige", org: "朝廷", fen: "兵部" },
    { name: "苏婉诗", post: "贵妃·总会", fac: "neiwan", org: "总会", fen: "总裁" },
    { name: "陆清晏", post: "淑妃", fac: "neiwan", org: "总会", fen: "CFO" },
  ];

  it("无名册时用明确预设归属，保留财务任职和宫廷身份且不改输入", () => {
    const before = JSON.stringify(defaults);
    const view = buildOrgView(null, {}, [], defaults);
    expect(primaryPost(view, "陆清晏")?.org).toBe("总会");
    expect(postsOf(view, "苏婉诗").map((m) => [m.org, m.post, m.fen])).toEqual([
      ["总会", "贵妃·总会", "总裁"], ["后宫", "贵妃", "宫廷身份"],
    ]);
    expect(postsOf(view, "苏婉诗")[1]?.displayOnly).toBe(true);
    expect(JSON.stringify(defaults)).toBe(before);
  });

  it("显式空名册不因默认预设重新出现人物", () => {
    expect(buildOrgView([], {}, [], defaults).members.size).toBe(0);
  });

  it("内廷派系和同名改职人物不自动成为嫔妃", () => {
    const view = buildOrgView([
      { name: "自定角色", post: "总会人力", fac: "neiwan", org: "总会" },
      { name: "苏婉诗", post: "新岗位", fac: "neiwan", org: "总会" },
    ], {});
    expect(view.units.some((u) => u.name === "后宫")).toBe(false);
  });

  it("自定义人名或岗位与对象内置属性同名时不误命中预设", () => {
    const view = buildOrgView([{ name: "constructor", post: "toString", org: "朝廷" }], {});
    expect(primaryPost(view, "constructor")?.department).toBe("toString");
  });

  it("兼任的 duty/boss 必须来自本组织本岗位，不取第一份任职", () => {
    const view = buildOrgView([
      { name: "甲", org: "甲组织", post: "监正", duty: "甲职责", boss: "甲首长" },
      { name: "甲", org: "乙组织", post: "监正", duty: "乙职责", boss: "乙首长" },
    ], {});
    const second = view.units.find((u) => u.name === "乙组织")!.offices[0]!;
    expect(second.duty).toBe("乙职责");
    expect(second.boss).toBe("乙首长");
  });

  it("去职者保留可浏览记录，但不计为在任人数", () => {
    const view = buildOrgView([{ name: "甲", org: "组织", post: "岗位" }], {}, ["甲"]);
    expect(view.units[0]?.headcount).toBe(0);
    expect(view.units[0]?.vacant).toBe(true);
    expect(postsOf(view, "甲")[0]?.gone).toBe(true);
  });

  it("真实 remove 形态仅在去职名单保留姓名，也有历史入口且不猜原职", () => {
    const view = buildOrgView([], {}, ["已离任"]);
    expect(postsOf(view, "已离任")[0]).toMatchObject({ post: "原任职未知", gone: true });
    expect(view.units[0]?.headcount).toBe(0);
  });
});

it("默认朝廷按实际部门展开，同派系不合并，兼任岗位保留上下文", () => {
  const view = buildOrgView([
    { name: "甲", post: "户部", org: "朝廷", fac: "neige" },
    { name: "甲", post: "兵部", org: "朝廷", fac: "neige" },
  ], {});
  const departments = departmentUnits(view);
  expect(departments.map((u) => u.name).sort()).toEqual(["兵部", "户部"]);
  const war = departments.find((u) => u.name === "兵部")!;
  expect(membersOf(war, view.members).map((m) => m.post)).toEqual(["兵部"]);
  expect(filterUnits({ ...view, units: departments }, "朝廷")).toHaveLength(2);
});
