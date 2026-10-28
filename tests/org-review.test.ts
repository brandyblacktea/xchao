import { execFileSync } from "node:child_process";
import { describe, expect, it } from "vitest";
import { emptyOrgExt, readOrgExt, type OrgExt } from "@/lib/org/schema";
import { resolveCharacterAuthority, resolveActionAuthority } from "@/lib/org/authority";
import { seedOrgExt, stableId, SEED_VERSION } from "@/lib/org/seed";
import { projectToLegacyRoster } from "@/lib/org/projection";

function fixture(): OrgExt {
  return { ...emptyOrgExt(),
    units: [{ id: "u", name: "组织", kind: "court", status: "active", parentId: null }, { id: "v", name: "其他组织", kind: "court", status: "active", parentId: null }],
    positions: [{ id: "p", name: "岗位", unitId: "u", powerIds: [] }],
    characters: [{ id: "c", engineName: "甲", status: "active" }],
    appointments: [{ id: "a", characterId: "c", positionId: "p", startTurn: 0, primary: true, source: "seed", status: "active" }],
    powers: [{ id: "pw", actions: ["拨款"], unitScope: ["*"], objectScope: ["*"], ledger: "太仓", limitAmount: 100, limitUnit: "万两" }],
    requirements: [{ action: "拨款", roles: { host: { needPowerIds: ["pw"] } } }],
  };
}
function grant(id: string, over = {}) {
  return { id, powerId: "pw", grantedBy: "c_emperor", subjectType: "character" as const, subjectId: "c", startTurn: 0, status: "active" as const, ...over };
}
function check(ext: OrgExt, over = {}) {
  return resolveActionAuthority({ ext, characterId: "c", turn: 1, action: "拨款", unitId: "u", object: "甲省", ledger: "太仓", amount: 5, amountUnit: "万两", ...over }).roles[0]!;
}

describe("审阅回归：来源范围与撤限", () => {
  it("两个授权不产生范围笛卡尔积，也不混用另一范围的额度", () => {
    const ext = fixture();
    ext.grants = [grant("g1", { unitScope: ["u"], objectScope: ["甲省"], limitAmount: 10 }),
      grant("g2", { unitScope: ["v"], objectScope: ["乙省"], limitAmount: 50 })];
    expect(check(ext).readiness).toBe("ready");
    expect(check(ext, { unitId: "u", object: "乙省" }).readiness).not.toBe("ready");
    expect(check(ext, { amount: 20 }).readiness).not.toBe("ready");
    expect(check(ext, { unitId: "v", object: "乙省", amount: 20 }).readiness).toBe("ready");
  });

  it("撤销非第一条来源不会遗漏，也不撤掉其他有效来源", () => {
    const ext = fixture(); ext.grants = [grant("g1", { objectScope: ["甲省"] }), grant("g2", { objectScope: ["乙省"] })];
    ext.restrictions = [{ id: "r", grantId: "g2", effectiveTurn: 0, status: "active" }];
    expect(check(ext).readiness).toBe("ready");
    expect(check(ext, { object: "乙省" }).readiness).not.toBe("ready");
  });

  it("通配授权按组织和对象的交集撤限，其他范围保持", () => {
    const ext = fixture(); ext.grants = [grant("g")];
    ext.restrictions = [{ id: "r", grantId: "g", unitScope: ["u"], objectScope: ["甲省"], effectiveTurn: 0, status: "active" }];
    expect(check(ext).readiness).not.toBe("ready");
    expect(check(ext, { object: "乙省" }).readiness).toBe("ready");
    expect(check(ext, { unitId: "v" }).readiness).toBe("ready");
  });

  it("两和万两先换算，不同资源维度的授权拒绝派生", () => {
    const ext = fixture(); ext.grants = [grant("g", { limitAmount: 50000, limitUnit: "两" })];
    expect(check(ext, { amount: 6 }).readiness).not.toBe("ready");
    expect(check(ext, { amount: 50000, amountUnit: "两" }).readiness).toBe("ready");
    ext.grants = [grant("g", { limitAmount: 1, limitUnit: "万石" })];
    expect(resolveCharacterAuthority({ ext, characterId: "c", turn: 0 }).powers).toHaveLength(0);
  });

  it("审批、资源、目标范围未核验时不能标可办", () => {
    const ext = fixture(); ext.grants = [grant("g", { unitScope: ["u"], objectScope: ["甲省"] })];
    ext.requirements[0]!.roles.host!.needApproval = true;
    expect(check(ext).readiness).toBe("need-approval");
    ext.requirements[0]!.roles.host!.needApproval = false;
    ext.requirements[0]!.roles.host!.needResources = ["银"];
    expect(check(ext).readiness).toBe("need-resources");
    ext.requirements[0]!.roles.host!.needResources = [];
    expect(check(ext, { unitId: undefined }).readiness).toBe("need-context");
  });

  it("不存在的人物、已离任人物、未知授予方或未核验终止条件均不获得权限", () => {
    const ext = fixture(); ext.grants = [grant("g", { grantedBy: "不存在" })];
    expect(resolveCharacterAuthority({ ext, characterId: "c", turn: 0 }).powers).toHaveLength(0);
    ext.grants = [grant("g", { terminateOn: "事项结束" })];
    expect(resolveCharacterAuthority({ ext, characterId: "c", turn: 0 }).powers).toHaveLength(0);
    ext.characters[0]!.status = "departed"; ext.grants = [grant("g")];
    expect(resolveCharacterAuthority({ ext, characterId: "c", turn: 0 }).powers).toHaveLength(0);
  });

  it("转授受来源有效权限、范围和可转授标志约束", () => {
    const ext = fixture();
    ext.characters.push({ id: "donor", engineName: "乙", status: "active" });
    ext.grants = [grant("origin", { subjectId: "donor", objectScope: ["甲省"], transferable: true, limitAmount: 5 }),
      grant("child", { grantedBy: "donor", objectScope: ["甲省", "乙省"], limitAmount: 10 })];
    expect(check(ext).readiness).toBe("ready");
    expect(check(ext, { object: "乙省" }).readiness).not.toBe("ready");
    expect(check(ext, { amount: 6 }).readiness).not.toBe("ready");
    ext.grants[0]!.transferable = false;
    expect(check(ext).readiness).not.toBe("ready");
  });
});

describe("审阅回归：结构和播种", () => {
  it("认识版本但结构错误、重复 ID 或组织环必须明确报错", () => {
    expect(() => readOrgExt({ org_ext: { ...emptyOrgExt(), units: {} } })).toThrow();
    const ext = fixture(); ext.units.push({ ...ext.units[0]! });
    expect(() => readOrgExt({ org_ext: ext })).toThrow(/重复/);
    ext.units = [{ ...ext.units[0]!, parentId: "u" }];
    expect(() => readOrgExt({ org_ext: ext })).toThrow(/成环/);
  });

  it("三人同职如实记人数上限，缺任职起和财务分管不伪造或丢失", () => {
    const { ext } = seedOrgExt("s", ["甲", "乙", "丙"].map((name) => ({ name, post: "财务", org: "总会", fen: "CFO" })));
    expect(ext.positions[0]?.maxHolders).toBe(3);
    const rows = projectToLegacyRoster(ext, 0, () => "neiwan").roster;
    expect(rows.every((r) => r.fen === "CFO" && r.since === undefined)).toBe(true);
  });

  it("显式主职可保留，多任职不能按排序猜主职", () => {
    const rows = [{ name: "甲", post: "贵妃", org: "后宫" }, { name: "甲", post: "总裁", org: "总会", primary: true }];
    expect(projectToLegacyRoster(seedOrgExt("s", rows).ext, 0, () => "neiwan").roster[0]?.post).toBe("总裁");
  });

  it("确定性 ID 的跨语言样例与分隔符边界一致", () => {
    const key = "甲|乙\\u0000丙";
    const expected = execFileSync("python3", ["-c", "import hashlib,json,sys;print('c_'+hashlib.sha256(json.dumps([int(sys.argv[1]),sys.argv[2],'c',sys.argv[3]],ensure_ascii=False,separators=(',',':')).encode()).hexdigest()[:16])", String(SEED_VERSION), "save|汉", key], { encoding: "utf8" }).trim();
    expect(stableId("save|汉", "c", key)).toBe(expected);
    expect(stableId("x|c", "c", "y")).not.toBe(stableId("x", "c", "c|y"));
  });
});
