import { describe, expect, it } from "vitest";

import { applyChanges, type Verdict } from "@/lib/org/changes/apply";
import { ORG_SCHEMA_VERSION, emptyOrgExt, type OrgExt } from "@/lib/org/schema";

/**
 * 受控变更执行（P1b-2 工单 §5、§6）。
 *
 * 验收主线之一（工单 §1）：
 * > **贵妃兼任**：同一个人物兼任后宫和总会岗位，各职权分开；正式免去总会任职后，
 * > 后宫任职、人物 ID、个人授权和历史保留，**忠好不被重新初始化**。
 * > 若属判定动作，成功后才生效，失败仍保留原任职。
 *
 * 另一条：
 * > 撤编/去职必须列出人员去向；未处理不能执行；**不留半份**。
 */

const T = 7;

/** 构造：苏婉诗兼任后宫（贵妃）与总会（总裁）。 */
function makeExt(): OrgExt {
  return {
    ...emptyOrgExt(),
    schemaVersion: ORG_SCHEMA_VERSION,
    revision: 3,
    units: [
      { id: "u_harem", name: "后宫", parentId: null, kind: "inner", status: "active" },
      { id: "u_fund", name: "总会", parentId: null, kind: "fund", status: "active" },
      { id: "u_court", name: "朝廷", parentId: null, kind: "court", status: "active" },
      { id: "u_child", name: "子组织", parentId: "u_court", kind: "custom", status: "active" },
    ],
    positions: [
      { id: "p_fe", unitId: "u_harem", name: "贵妃", maxHolders: 1 },
      { id: "p_boss", unitId: "u_fund", name: "总裁", maxHolders: 1 },
      { id: "p_hubu", unitId: "u_court", name: "户部", maxHolders: 1, powerIds: ["pw_tax"] },
      { id: "p_empty", unitId: "u_court", name: "钦天监", maxHolders: 1 },
    ],
    characters: [
      { id: "c_su", engineName: "苏婉诗", status: "active" },
      { id: "c_gu", engineName: "顾惜珠", status: "active" },
    ],
    appointments: [
      { id: "a_su_fe", characterId: "c_su", positionId: "p_fe", startTurn: 0, primary: true, source: "seed", status: "active" },
      { id: "a_su_boss", characterId: "c_su", positionId: "p_boss", startTurn: 0, primary: false, source: "seed", status: "active" },
      { id: "a_gu", characterId: "c_gu", positionId: "p_hubu", startTurn: 0, primary: true, source: "seed", status: "active" },
    ],
    powers: [{ id: "pw_tax", actions: ["赈灾"] }],
    grants: [
      // 苏婉诗的个人专项授权（不随任职）
      { id: "g_su", grantedBy: "emperor", subjectType: "character", subjectId: "c_su", powerId: "pw_tax", startTurn: 0, status: "active" },
    ],
    restrictions: [], requirements: [], flowRoles: [], legacyBindings: [],
  };
}

const pass = (): Verdict => ({
  结果: "成",
  判定: { d20: 15, 修正: {}, 合计: 15, DC: 14, DC构成: "基14", 结果: "成" },
});
const veto = (r: "败" | "大败" = "败"): Verdict => ({
  结果: r,
  判定: { d20: 3, 修正: {}, 合计: 3, DC: 14, DC构成: "基14", 结果: r },
});

describe("贵妃兼任：免一职不丢另一职（验收主线）", () => {
  it("免去总会任职后，后宫任职、人物 ID、个人授权全部保留", () => {
    const before = makeExt();
    const out = applyChanges(before, [{ op: "unassign", appointmentId: "a_su_boss", endTurn: T }], pass(), T);

    expect(out.applied).toBe(true);
    const su = out.ext.characters.find((c) => c.id === "c_su");
    // 人物 ID 不变、人还在
    expect(su).toBeDefined();
    expect(su!.id).toBe("c_su");
    expect(su!.status).toBe("active");

    const appts = out.ext.appointments.filter((a) => a.characterId === "c_su");
    // 后宫那条仍在任
    const fe = appts.find((a) => a.id === "a_su_fe")!;
    expect(fe.status).toBe("active");
    expect(fe.endTurn ?? null).toBeNull();
    // 总会那条已结束
    const boss = appts.find((a) => a.id === "a_su_boss")!;
    expect(boss.status).toBe("ended");
    expect(boss.endTurn).toBe(T);

    // 个人专项授权仍在（不随任职消失）
    const g = out.ext.grants.find((x) => x.id === "g_su")!;
    expect(g.status).toBe("active");

    // 历史不被删除（两条任职都还在记录里）
    expect(appts).toHaveLength(2);
  });

  it("免一职被封驳 → 两条任职都还在，一条都不动", () => {
    const before = makeExt();
    const out = applyChanges(before, [{ op: "unassign", appointmentId: "a_su_boss", endTurn: T }], veto(), T);
    expect(out.applied).toBe(false);
    expect(out.ext.appointments).toEqual(before.appointments);
    expect(out.ext.grants).toEqual(before.grants);
    // 封驳也是一次已完成的判定：revision 仍 +1
    expect(out.ext.revision).toBe(before.revision + 1);
  });

  it("免主任职后，主职让给仅剩的那条（唯一时明确顺延）", () => {
    const out = applyChanges(makeExt(), [{ op: "unassign", appointmentId: "a_su_fe", endTurn: T }], pass(), T);
    expect(out.applied).toBe(true);
    // 原主职是 a_su_fe，它结束后只剩 a_su_boss
    const boss = out.ext.appointments.find((a) => a.id === "a_su_boss")!;
    expect(boss.primary).toBe(true);
    expect(out.notes.join("")).toContain("主职顺延");
  });

  it("不修改原 ext（纯函数）", () => {
    const before = makeExt();
    const snapshot = JSON.stringify(before);
    applyChanges(before, [{ op: "unassign", appointmentId: "a_su_boss", endTurn: T }], pass(), T);
    expect(JSON.stringify(before)).toBe(snapshot);
  });

  it("revision 递增", () => {
    const out = applyChanges(makeExt(), [{ op: "unassign", appointmentId: "a_su_boss", endTurn: T }], pass(), T);
    expect(out.ext.revision).toBe(4);
  });
});

describe("判定失败（封驳）：业务数据不动，但记一次变更", () => {
  it("含判定项且失败 → applied=false，任职/授权原样", () => {
    const before = makeExt();
    const out = applyChanges(
      before,
      [
        { op: "set-authority", field: "piao_posts", value: ["首辅·内阁"] },
        // 微调项不掷骰，跟着同批走：封驳时它也不能生效（整批一个结果）
        { op: "set-authority", field: "hui_max", value: 4 },
      ],
      veto(),
      T,
    );
    expect(out.applied).toBe(false);
    expect(out.ext.appointments).toEqual(before.appointments);
    expect(out.ext.grants).toEqual(before.grants);
    // 但 revision 仍 +1（这是一次已完成的判定）
    expect(out.ext.revision).toBe(before.revision + 1);
    expect(out.notes.join("")).toContain("封驳未行");
  });

  it("免职被封驳时连任职都不结束（判定的后果另由 Python 落）", () => {
    const before = makeExt();
    const out = applyChanges(before, [{ op: "unassign", appointmentId: "a_su_boss", endTurn: T }], veto(), T);
    expect(out.applied).toBe(false);
    expect(out.ext.appointments).toEqual(before.appointments);
  });

  it("判定成功 → 整批都执行", () => {
    const out = applyChanges(
      makeExt(),
      [
        { op: "set-authority", field: "piao_posts", value: ["首辅·内阁"] },
        { op: "set-authority", field: "hui_max", value: 4 },
      ],
      pass(),
      T,
    );
    expect(out.applied).toBe(true);
  });

  it("需要掷骰却没给 verdict → 抛错（不能静默当成微调）", () => {
    expect(() =>
      applyChanges(makeExt(), [{ op: "set-authority", field: "piao_posts", value: [] }], null, T),
    ).toThrow();
  });

  it("同批两个判定项 → 拒绝（一次动作一次判定）", () => {
    expect(() =>
      applyChanges(
        makeExt(),
        [
          { op: "set-authority", field: "piao_posts", value: ["首辅·内阁"] },
          { op: "unassign", appointmentId: "a_su_boss", endTurn: T },
        ],
        pass(),
        T,
      ),
    ).toThrow(/一个需要判定的动作/);
  });
});

describe("兼任新增与人数上限", () => {
  it("空岗可新增任职（走任免「任」的判定，成功后写入）", () => {
    const out = applyChanges(
      makeExt(),
      [{ op: "assign", characterId: "c_gu", positionId: "p_empty", startTurn: T }],
      pass(),
      T,
    );
    expect(out.applied).toBe(true);
    const added = out.ext.appointments.find((a) => a.positionId === "p_empty");
    expect(added).toBeDefined();
    expect(added!.characterId).toBe("c_gu");
    // 新增任职不自动成为主职
    expect(added!.primary).toBe(false);
    // 顾惜珠原主职（户部）不变
    expect(out.ext.appointments.find((a) => a.id === "a_gu")!.primary).toBe(true);
  });

  it("新增任职被封驳 → 不写入任何任职", () => {
    const before = makeExt();
    const out = applyChanges(
      before,
      [{ op: "assign", characterId: "c_gu", positionId: "p_empty", startTurn: T }],
      veto(),
      T,
    );
    expect(out.applied).toBe(false);
    expect(out.ext.appointments).toEqual(before.appointments);
  });

  it("顶替已满员岗位 → 拒绝（须先免去在任者）", () => {
    const out = applyChanges(
      makeExt(),
      [{ op: "assign", characterId: "c_gu", positionId: "p_boss", startTurn: T }],
      pass(),
      T,
    );
    expect(out.applied).toBe(false);
    expect(out.rejected[0]!.reason).toContain("已满员");
  });

  it("同一人同一岗位不重复挂", () => {
    const out = applyChanges(
      makeExt(),
      [{ op: "assign", characterId: "c_gu", positionId: "p_hubu", startTurn: T }],
      pass(),
      T,
    );
    expect(out.applied).toBe(false);
    expect(out.rejected[0]!.reason).toContain("已在此岗位");
  });
});

describe("组织：改名按 ID、禁止成环、撤编须交接", () => {
  it("改名按稳定 ID 更新，ID 不变", () => {
    const out = applyChanges(makeExt(), [{ op: "rename-unit", unitId: "u_court", name: "内阁" }], null, T);
    expect(out.applied).toBe(true);
    const u = out.ext.units.find((x) => x.id === "u_court")!;
    expect(u.name).toBe("内阁");
    expect(u.id).toBe("u_court"); // ID 不因改名而变
    // 没有新建对象
    expect(out.ext.units).toHaveLength(makeExt().units.length);
  });

  it("改层级成环 → 拒绝", () => {
    // 把 u_court 挂到自己的子组织下
    const out = applyChanges(makeExt(), [{ op: "reparent-unit", unitId: "u_court", parentId: "u_child" }], null, T);
    expect(out.applied).toBe(false);
    expect(out.rejected[0]!.reason).toContain("环");
  });

  it("改层级到不存在的上级 → 拒绝（悬空）", () => {
    const out = applyChanges(makeExt(), [{ op: "reparent-unit", unitId: "u_court", parentId: "u_nope" }], null, T);
    expect(out.applied).toBe(false);
    expect(out.rejected[0]!.reason).toContain("悬空");
  });

  it("上级不能是自己", () => {
    const out = applyChanges(makeExt(), [{ op: "reparent-unit", unitId: "u_court", parentId: "u_court" }], null, T);
    expect(out.applied).toBe(false);
  });

  it("撤编有在任者：允许，但核对阶段必须列出在办去向（不在这里硬拦）", () => {
    // 去向由 planHandover 负责（transferTasks/vacateTasks 生效后落库）。
    // 这里只验 apply 层不再以「没给接班人」为由拒绝——那与引擎「无人接挂待圣裁」相违。
    const out = applyChanges(makeExt(), [{ op: "archive-unit", unitId: "u_harem" }], null, T);
    expect(out.applied).toBe(true);
    expect(out.ext.units.find((u) => u.id === "u_harem")!.status).toBe("archived");
    // 人还在、任职也还在（撤编不删人，去向另记）
    expect(out.ext.characters.some((c) => c.id === "c_su")).toBe(true);
  });

  it("撤编已撤编的组织 → 拒绝（不重复撤）", () => {
    const ext = makeExt();
    ext.units = ext.units.map((u) => (u.id === "u_harem" ? { ...u, status: "archived" as const } : u));
    const out = applyChanges(ext, [{ op: "archive-unit", unitId: "u_harem" }], null, T);
    expect(out.applied).toBe(false);
    expect(out.rejected[0]!.reason).toContain("已撤编");
  });

  it("撤编无人组织 → 允许（空部门不同于撤编，但空组织可直接撤）", () => {
    const ext = makeExt();
    ext.units.push({ id: "u_vacant", name: "空组织", parentId: null, kind: "custom", status: "active" });
    const out = applyChanges(ext, [{ op: "archive-unit", unitId: "u_vacant" }], null, T);
    expect(out.applied).toBe(true);
    expect(out.ext.units.find((u) => u.id === "u_vacant")!.status).toBe("archived");
  });
});

describe("不留半份：任一操作被拒则整批回滚", () => {
  it("一批里有一个非法项 → 全部不生效", () => {
    const before = makeExt();
    const out = applyChanges(
      before,
      [
        { op: "rename-unit", unitId: "u_court", name: "内阁" }, // 合法
        { op: "unassign", appointmentId: "a_not_exist" }, // 非法
      ],
      null,
      T,
    );
    expect(out.applied).toBe(false);
    expect(out.rejected).toHaveLength(1);
    // 合法的那个也没生效
    expect(out.ext.units.find((u) => u.id === "u_court")!.name).toBe("朝廷");
    expect(out.ext.revision).toBe(before.revision); // 没生效就不升 revision
  });
});
