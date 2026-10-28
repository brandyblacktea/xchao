import { describe, expect, it } from "vitest";

import { dedupeRecipients, resolveByName, resolveHolder } from "@/lib/org/dispatch";
import { ORG_SCHEMA_VERSION, emptyOrgExt, type OrgExt } from "@/lib/org/schema";

/**
 * 派单解析（P1b-2 工单 §7，验收主线之一）。
 *
 * 本期的硬要求：
 * > 按组织 ID → 岗位 ID → 当前有效任职者解析；**同岗位名跨组织不能串人**；
 * > 零人报出缺，多人报歧义；**同人物兼任不能重复收件或多结算**。
 *
 * 这正是引擎 `_holder`（`auto.py:143`）做不到的：它按 `post` 全等/包含在**全表**找人，
 * 两个组织各有一个「监正」时会取到第一个。
 */

/**
 * 构造：两个组织各有一个「监正」岗位——这就是串联测试的核心场景。
 */
function makeExt(): OrgExt {
  return {
    ...emptyOrgExt(),
    schemaVersion: ORG_SCHEMA_VERSION,
    revision: 5,
    units: [
      { id: "u_qin", name: "钦天监", parentId: null, kind: "custom", status: "active" },
      { id: "u_other", name: "太医院", parentId: null, kind: "custom", status: "active" },
      { id: "u_court", name: "朝廷", parentId: null, kind: "court", status: "active" },
      { id: "u_harem", name: "后宫", parentId: null, kind: "inner", status: "active" },
      { id: "u_fund", name: "总会", parentId: null, kind: "fund", status: "active" },
      { id: "u_arch", name: "已撤编组织", parentId: null, kind: "custom", status: "archived" },
    ],
    positions: [
      // 关键：两个组织各有一个同名「监正」
      { id: "p_qin_jianzheng", unitId: "u_qin", name: "监正" },
      { id: "p_other_jianzheng", unitId: "u_other", name: "监正" },
      { id: "p_fe", unitId: "u_harem", name: "贵妃" },
      { id: "p_boss", unitId: "u_fund", name: "总裁" },
      { id: "p_empty", unitId: "u_court", name: "空岗" },
      { id: "p_arch_pos", unitId: "u_arch", name: "旧岗" },
    ],
    characters: [
      { id: "c_qin_holder", engineName: "钦天监的人", status: "active" },
      { id: "c_other_holder", engineName: "太医院的人", status: "active" },
      { id: "c_su", engineName: "苏婉诗", status: "active" },
      { id: "c_arch", engineName: "撤编者", status: "active" },
    ],
    appointments: [
      { id: "a_qin", characterId: "c_qin_holder", positionId: "p_qin_jianzheng", startTurn: 0, primary: true, source: "seed", status: "active" },
      { id: "a_other", characterId: "c_other_holder", positionId: "p_other_jianzheng", startTurn: 0, primary: true, source: "seed", status: "active" },
      // 苏婉诗兼任后宫 + 总会
      { id: "a_su_fe", characterId: "c_su", positionId: "p_fe", startTurn: 0, primary: true, source: "seed", status: "active" },
      { id: "a_su_boss", characterId: "c_su", positionId: "p_boss", startTurn: 0, primary: false, source: "seed", status: "active" },
      { id: "a_arch", characterId: "c_arch", positionId: "p_arch_pos", startTurn: 0, primary: true, source: "seed", status: "active" },
    ],
    powers: [], grants: [], restrictions: [], requirements: [], flowRoles: [], legacyBindings: [],
  };
}

describe("同名岗位跨组织不串人（验收主线）", () => {
  const ext = makeExt();

  it("钦天监·监正 → 钦天监的人", () => {
    const r = resolveHolder(ext, { unitId: "u_qin", positionId: "p_qin_jianzheng", role: "host" }, 0);
    expect(r.ok).toBe(true);
    if (r.ok) expect(r.engineName).toBe("钦天监的人");
  });

  it("太医院·监正 → 太医院的人（同岗位名，不同人）", () => {
    const r = resolveHolder(ext, { unitId: "u_other", positionId: "p_other_jianzheng", role: "host" }, 0);
    expect(r.ok).toBe(true);
    if (r.ok) expect(r.engineName).toBe("太医院的人");
  });

  it("岗位与组织不匹配时拒绝，不将错就错", () => {
    // 拿钦天监的岗位 ID 却说属于太医院
    const r = resolveHolder(ext, { unitId: "u_other", positionId: "p_qin_jianzheng", role: "host" }, 0);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.reason).toBe("not-found");
  });

  it("按名称解析时，只给岗位名不指明组织 → 报歧义，不猜", () => {
    const r = resolveByName(ext, null, "监正", 0);
    expect(r.ok).toBe(false);
    if (!r.ok) {
      expect(r.reason).toBe("ambiguous");
      expect(r.message).toContain("钦天监");
      expect(r.message).toContain("太医院");
    }
  });

  it("按名称解析时给了组织 → 精确定位", () => {
    const r = resolveByName(ext, "钦天监", "监正", 0);
    expect(r.ok).toBe(true);
    if (r.ok) expect(r.engineName).toBe("钦天监的人");
  });

  it("组织名给错时不返回别人的人", () => {
    const r = resolveByName(ext, "不存在的组织", "监正", 0);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.reason).toBe("not-found");
  });
});

describe("出缺与歧义", () => {
  it("空岗报 vacant", () => {
    const r = resolveHolder(makeExt(), { unitId: "u_court", positionId: "p_empty", role: "host" }, 0);
    expect(r.ok).toBe(false);
    if (!r.ok) {
      expect(r.reason).toBe("vacant");
      expect(r.message).toContain("出缺");
    }
  });

  it("两个人任同一岗位 → 报 ambiguous，并列出人名", () => {
    const ext = makeExt();
    ext.appointments.push({
      id: "a_extra", characterId: "c_su", positionId: "p_qin_jianzheng",
      startTurn: 0, primary: false, source: "manual", status: "active",
    });
    const r = resolveHolder(ext, { unitId: "u_qin", positionId: "p_qin_jianzheng", role: "host" }, 0);
    expect(r.ok).toBe(false);
    if (!r.ok) {
      expect(r.reason).toBe("ambiguous");
      expect(r.message).toContain("钦天监的人");
    }
  });

  it("任职到期（endTurn 不含终点）后报出缺", () => {
    const ext = makeExt();
    const a = ext.appointments.find((x) => x.id === "a_qin")!;
    a.endTurn = 3;
    expect(resolveHolder(ext, { unitId: "u_qin", positionId: "p_qin_jianzheng", role: "host" }, 2).ok).toBe(true);
    const gone = resolveHolder(ext, { unitId: "u_qin", positionId: "p_qin_jianzheng", role: "host" }, 3);
    expect(gone.ok).toBe(false);
  });

  it("撤编组织不能派单", () => {
    const r = resolveHolder(makeExt(), { unitId: "u_arch", positionId: "p_arch_pos", role: "host" }, 0);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.message).toContain("撤编");
  });
});

describe("同人物兼任不重复收件", () => {
  it("苏婉诗同时以主办（后宫）与协办（总会）出现 → 只收一次，两个角色都记下", () => {
    const ext = makeExt();
    const { delivered, failures } = dedupeRecipients(
      ext,
      [
        { unitId: "u_harem", positionId: "p_fe", role: "host" },
        { unitId: "u_fund", positionId: "p_boss", role: "assist" },
      ],
      0,
    );
    expect(failures).toHaveLength(0);
    expect(delivered).toHaveLength(1);
    expect(delivered[0]!.engineName).toBe("苏婉诗");
    // 两个角色都保留，身份不丢
    expect(delivered[0]!.roles.map((r) => r.role).sort()).toEqual(["assist", "host"]);
    // 两条任职 ID 不同（后宫 vs 总会）
    const apptIds = delivered[0]!.roles.map((r) => r.appointmentId);
    expect(new Set(apptIds).size).toBe(2);
  });

  it("不同人各收一次", () => {
    const ext = makeExt();
    const { delivered } = dedupeRecipients(
      ext,
      [
        { unitId: "u_qin", positionId: "p_qin_jianzheng", role: "host" },
        { unitId: "u_other", positionId: "p_other_jianzheng", role: "supervise" },
      ],
      0,
    );
    expect(delivered).toHaveLength(2);
  });

  it("失败项与成功项分开报，不因一个失败就全丢", () => {
    const ext = makeExt();
    const { delivered, failures } = dedupeRecipients(
      ext,
      [
        { unitId: "u_qin", positionId: "p_qin_jianzheng", role: "host" },
        { unitId: "u_court", positionId: "p_empty", role: "assist" }, // 出缺
      ],
      0,
    );
    expect(delivered).toHaveLength(1);
    expect(failures).toHaveLength(1);
    expect(failures[0]!.reason).toContain("出缺");
  });
});
