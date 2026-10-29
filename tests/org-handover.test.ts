import { describe, expect, it } from "vitest";

import { applyChanges } from "@/lib/org/changes/apply";
import { classifyBatch, classifyOp } from "@/lib/org/changes/classify";
import { checkHandover, tasksOf, transferTasks, type ActiveItemRow } from "@/lib/org/changes/handover";
import { planHandover } from "@/lib/org/changes/plan";
import { ORG_SCHEMA_VERSION, emptyOrgExt, type OrgExt } from "@/lib/org/schema";

/**
 * 在办交接（P1b-2 工单 §6、验收 C02/C03）。
 *
 * 工单原文：
 * > 撤编或去职必须列出人员、岗位、首长、路由、授权、**在办和未执行任务的去向**。
 * > 没有接任者时按规则挂待圣裁/出缺；**无法完整处理的方案不能执行**。
 *
 * 贵妃那条主线在这里也要成立：免去总会那一职时她**没有离开**，
 * 手头的在办不该被要求交接（那会逼玩家给一个没走的人指定接班人）。
 */

const T = 7;

function makeExt(): OrgExt {
  return {
    ...emptyOrgExt(),
    schemaVersion: ORG_SCHEMA_VERSION,
    revision: 5,
    units: [
      { id: "u_harem", name: "后宫", parentId: null, kind: "harem", status: "active" },
      { id: "u_fund", name: "总会", parentId: null, kind: "fund", status: "active" },
      { id: "u_court", name: "朝廷", parentId: null, kind: "court", status: "active" },
      { id: "u_empty", name: "闲置衙门", parentId: null, kind: "custom", status: "active" },
    ],
    positions: [
      { id: "p_fe", unitId: "u_harem", name: "贵妃", maxHolders: 1 },
      { id: "p_boss", unitId: "u_fund", name: "总裁", maxHolders: 1 },
      { id: "p_hubu", unitId: "u_court", name: "户部", maxHolders: 1 },
    ],
    characters: [
      { id: "c_su", engineName: "苏婉诗", status: "active" },
      { id: "c_gu", engineName: "顾惜珠", status: "active" },
      { id: "c_qin", engineName: "秦惊鸿", status: "active" },
    ],
    appointments: [
      { id: "a_su_fe", characterId: "c_su", positionId: "p_fe", startTurn: 0, primary: true, source: "seed", status: "active" },
      { id: "a_su_boss", characterId: "c_su", positionId: "p_boss", startTurn: 0, primary: false, source: "seed", status: "active" },
      { id: "a_gu", characterId: "c_gu", positionId: "p_hubu", startTurn: 0, primary: true, source: "seed", status: "active" },
    ],
    powers: [], grants: [], restrictions: [], requirements: [], flowRoles: [], legacyBindings: [],
  };
}

const ACTIVE: ActiveItemRow[] = [
  { id: "E01", t: "马价银案", who: "苏婉诗", k: "case", due: 3, p: 10 },
  { id: "E02", t: "宣府烽堠", who: "顾惜珠/秦惊鸿", k: "project", due: 3, p: 20 },
  { id: "E03", t: "首辅案待圣裁", who: "皇上", k: "decide", due: 1 },
];

describe("tasksOf：按人名归属，不做包含匹配", () => {
  it("合办写法「甲/乙」里的甲也算他的事", () => {
    expect(tasksOf(ACTIVE, "秦惊鸿").map((t) => t.id)).toEqual(["E02"]);
  });

  it("姓名互相包含时不串（「顾惜珠」不会命中「顾惜」）", () => {
    expect(tasksOf(ACTIVE, "顾惜")).toEqual([]);
  });

  it("皇上名下的待圣裁不算某人的在办", () => {
    expect(tasksOf(ACTIVE, "皇上")).toEqual([]); // 「皇上」不是名册人物，不该被当成人名匹配到
  });
});

describe("贵妃免去总会：她没离开，不要求在办交接（验收主线）", () => {
  it("免一职后仍在后宫任职 → plan.leaving 为空", () => {
    const plan = planHandover(makeExt(), [{ op: "unassign", appointmentId: "a_su_boss" }], ACTIVE, T);
    expect(plan.leaving).toEqual([]);
    expect(plan.blockers).toEqual([]);
    expect(plan.handoverTo).toBeNull();
  });

  it("免一职后仍保留另一职、人物与个人授权（执行结果）", () => {
    const before = makeExt();
    const out = applyChanges(
      before,
      [{ op: "unassign", appointmentId: "a_su_boss" }],
      { 结果: "成", 判定: { d20: 15, 修正: {}, 合计: 15, DC: 14, DC构成: "基14", 结果: "成" } },
      T,
      { ext: before, turn: T },
    );
    expect(out.applied).toBe(true);
    const su = out.ext.characters.find((c) => c.engineName === "苏婉诗")!;
    expect(su.status).toBe("active"); // 人物还在
    const live = out.ext.appointments.filter((a) => a.characterId === su.id && a.status === "active");
    expect(live.map((a) => a.positionId)).toEqual(["p_fe"]); // 只少了总会那一职
    expect(live[0]!.primary).toBe(true); // 主职没丢
    // 历史仍在（不是删记录）
    expect(out.ext.appointments.find((a) => a.id === "a_su_boss")!.status).toBe("ended");
  });
});

describe("去职：最后一职被免，在办去向要说清", () => {
  // 顾惜珠只有「户部」一职 —— 免掉她就是真去职；她在 E02 里是合办之一。
  it("有在办且没给接班人 → 可执行，但每件事的去向写明（合办减人 / 独办挂待圣裁）", () => {
    const plan = planHandover(makeExt(), [{ op: "unassign", appointmentId: "a_gu" }], ACTIVE, T);
    expect(plan.leaving.map((l) => l.engineName)).toEqual(["顾惜珠"]);
    expect(plan.tasks.map((x) => x.id)).toEqual(["E02"]);
    expect(plan.blockers).toEqual([]);
    // E02 是「顾惜珠/秦惊鸿」合办：去掉顾惜珠，剩秦惊鸿
    expect(plan.taskPlan).toEqual([{ id: "E02", title: "宣府烽堠", to: "秦惊鸿" }]);
  });

  it("独办的件没接班人 → 挂待圣裁（与引擎 roster remove 同一条规矩）", () => {
    const plan = planHandover(
      makeExt(),
      [{ op: "unassign", appointmentId: "a_gu" }],
      [{ id: "E07", t: "独办案", who: "顾惜珠" }],
      T,
    );
    expect(plan.blockers).toEqual([]);
    expect(plan.taskPlan).toEqual([{ id: "E07", title: "独办案", to: "皇上（待圣裁）" }]);
  });

  it("给了接班人 → 全部转给他，且接班人须在册", () => {
    const ok = planHandover(
      makeExt(),
      [{ op: "unassign", appointmentId: "a_gu", handoverTo: "秦惊鸿" }],
      ACTIVE,
      T,
    );
    expect(ok.blockers).toEqual([]);
    expect(ok.handoverTo).toBe("秦惊鸿");
    expect(ok.taskPlan).toEqual([{ id: "E02", title: "宣府烽堠", to: "秦惊鸿" }]);

    const bad = planHandover(
      makeExt(),
      [{ op: "unassign", appointmentId: "a_gu", handoverTo: "查无此人" }],
      ACTIVE,
      T,
    );
    expect(bad.blockers.join("")).toContain("不在册");
  });

  it("交接对象不能是自己", () => {
    const plan = planHandover(
      makeExt(),
      [{ op: "unassign", appointmentId: "a_gu", handoverTo: "顾惜珠" }],
      [{ id: "E02", t: "工程", who: "顾惜珠" }],
      T,
    );
    expect(plan.blockers.join("")).toContain("不能是自己");
  });

  it("没有在办的人去职 → 不需要交代任何事", () => {
    const noTask = planHandover(
      makeExt(),
      [{ op: "unassign", appointmentId: "a_gu" }],
      [{ id: "E09", t: "别的事", who: "秦惊鸿" }],
      T,
    );
    expect(noTask.leaving.map((l) => l.engineName)).toEqual(["顾惜珠"]);
    expect(noTask.blockers).toEqual([]);
    expect(noTask.taskPlan).toEqual([]);
  });
});

describe("撤编：列出在任者，在办去向照同一套规矩", () => {
  it("组织还有人：列出去向；apply 层也不再要求先指定交接", () => {
    const ext = makeExt();
    const plan = planHandover(ext, [{ op: "archive-unit", unitId: "u_court" }], ACTIVE, T);
    expect(plan.leaving.map((l) => l.engineName)).toEqual(["顾惜珠"]);
    expect(plan.blockers).toEqual([]);
    expect(plan.taskPlan[0]!.to).toBe("秦惊鸿");

    const out = applyChanges(ext, [{ op: "archive-unit", unitId: "u_court" }], null, T, { ext, turn: T });
    expect(out.applied).toBe(true);
    expect(out.ext.units.find((u) => u.id === "u_court")!.status).toBe("archived");
  });

  it("空组织撤编不需要交代", () => {
    const plan = planHandover(makeExt(), [{ op: "archive-unit", unitId: "u_empty" }], ACTIVE, T);
    expect(plan.leaving).toEqual([]);
    expect(plan.blockers).toEqual([]);
    expect(plan.taskPlan).toEqual([]);
  });

  it("同批给两个不同接班对象 → 歧义，不猜", () => {
    const plan = planHandover(
      makeExt(),
      [
        { op: "unassign", appointmentId: "a_gu", handoverTo: "顾惜珠" },
        { op: "unassign", appointmentId: "a_su_fe", handoverTo: "秦惊鸿" },
      ],
      [...ACTIVE, { id: "E04", t: "后宫事", who: "苏婉诗" }],
      T,
    );
    expect(plan.blockers.join("")).toContain("多个交接对象");
  });
});

describe("transferTasks：换人但不重新结算", () => {
  it("只改 who，due/p 不动，并留 handoverFrom", () => {
    const active = JSON.parse(JSON.stringify(ACTIVE)) as ActiveItemRow[];
    const out = transferTasks(active, "苏婉诗", "顾惜珠", T);
    expect(out.moved).toEqual(["E01"]);
    const e01 = active.find((e) => e.id === "E01")!;
    expect(e01.who).toBe("顾惜珠");
    expect(e01.due).toBe(3);
    expect(e01.p).toBe(10);
    expect(e01.handoverFrom).toBe("苏婉诗");
    expect(e01.handoverTurn).toBe(T);
  });

  it("合办只换掉离开的那一个，其余保留且不重复", () => {
    const active = [{ id: "E02", t: "工程", who: "顾惜珠/秦惊鸿" }] as ActiveItemRow[];
    transferTasks(active, "顾惜珠", "秦惊鸿", T);
    expect(active[0]!.who).toBe("秦惊鸿"); // 不是「秦惊鸿/秦惊鸿」
  });
});

describe("分类随现状走：兼职与去职都要判定，但交接义务不同", () => {
  it("已有人任别的岗位 → assign 仍是任免（要判定）", () => {
    const cls = classifyOp(
      { op: "assign", characterId: "c_su", positionId: "p_hubu" },
      { ext: makeExt(), turn: T },
    );
    expect(cls.cls).toBe("position-change");
    expect(cls.dice).toBe(true);
    expect(cls.note).toContain("兼任");
  });

  it("没有在任 → assign 是新任（同样要判定）", () => {
    const ext = makeExt();
    ext.appointments = ext.appointments.filter((a) => a.id !== "a_gu");
    const cls = classifyOp({ op: "assign", characterId: "c_gu", positionId: "p_hubu" }, { ext, turn: T });
    expect(cls.cls).toBe("position-change");
    expect(cls.dice).toBe(true);
    expect(cls.note).toContain("新任");
  });

  it("还有别的在任 → unassign 是减兼（要判定，但不算离开）", () => {
    const cls = classifyOp({ op: "unassign", appointmentId: "a_su_boss" }, { ext: makeExt(), turn: T });
    expect(cls.cls).toBe("position-change");
    expect(cls.dice).toBe(true);
    expect(cls.note).toContain("减兼");
    // 现状判定交给 planHandover：她没离开，不要求在办交接
    expect(planHandover(makeExt(), [{ op: "unassign", appointmentId: "a_su_boss" }], ACTIVE, T).leaving).toEqual([]);
  });

  it("唯一在任 → unassign 是去职（要判定，且要求交接）", () => {
    const cls = classifyOp({ op: "unassign", appointmentId: "a_gu" }, { ext: makeExt(), turn: T });
    expect(cls.cls).toBe("position-change");
    expect(cls.dice).toBe(true);
    expect(cls.note).toContain("去职");
    expect(planHandover(makeExt(), [{ op: "unassign", appointmentId: "a_gu" }], ACTIVE, T).leaving.length).toBe(1);
  });

  it("缺现状上下文 → 一律留草稿（不能当成免费改动放行）", () => {
    for (const op of [
      { op: "assign", characterId: "c_su", positionId: "p_hubu" } as const,
      { op: "unassign", appointmentId: "a_su_boss" } as const,
    ]) {
      expect(classifyOp(op).cls).toBe("structural-undefined");
    }
    expect(classifyBatch([{ op: "unassign", appointmentId: "a_su_boss" }]).blocked).toBe(true);
  });

  it("同批两条判定项 → 各要一次判定（整批不可执行）", () => {
    const ext = makeExt();
    const batch = classifyBatch(
      [
        { op: "unassign", appointmentId: "a_gu" },
        { op: "set-authority", field: "piao_posts", value: ["首辅·内阁"] },
      ],
      { ext, turn: T },
    );
    expect(batch.ops.filter((c) => c.dice)).toHaveLength(2);
  });
});

describe("checkHandover 的边界", () => {
  it("留空名单不报错", () => {
    expect(checkHandover([], null, ACTIVE).ok).toBe(true);
  });

  it("要离开的人没在办 → 通过，即便没给接班人", () => {
    // 秦惊鸿在这份 active 里没有事项 → 不需要交代
    expect(checkHandover(["秦惊鸿"], null, [{ id: "E01", t: "案", who: "苏婉诗" }]).ok).toBe(true);
    // 换成有事项的苏婉诗 → 同样通过，但去向要写明
    const r = checkHandover(["苏婉诗"], null, [{ id: "E01", t: "案", who: "苏婉诗" }]);
    expect(r.ok).toBe(true);
    if (r.ok) expect(r.plan).toEqual([{ id: "E01", title: "案", to: "皇上（待圣裁）" }]);
  });

  it("requireHandover=true 时才强制要接班人（给「必须先有人接」的场景留口子）", () => {
    const r = checkHandover(["苏婉诗"], null, [{ id: "E01", t: "案", who: "苏婉诗" }], { requireHandover: true });
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.reason).toContain("须先指定交接对象");
  });
});

/**
 * F06：减兼不是「无影响」。
 *
 * 苏婉诗保留贵妃、免去总会总裁时，她仍然在任，但「总会查账」的职权来源已经没了。
 * 这件在办必须进 tasks / taskPlan 供重验交接，不能因为 leaving 为空就消失。
 */
describe("减兼：仍留任也要列出原职权名下的在办", () => {
  it("苏婉诗免总会职：ZH1 出现在 tasks 与 taskPlan，并标待核对", () => {
    const plan = planHandover(
      makeExt(),
      [{ op: "unassign", appointmentId: "a_su_boss" }],
      [{ id: "ZH1", t: "总会查账", who: "苏婉诗", k: "case", due: 5, p: 0 }],
      T,
    );
    expect(plan.leaving).toEqual([]);
    expect(plan.affected.map((x) => x.engineName)).toEqual(["苏婉诗"]);
    expect(plan.tasks.map((t) => t.id)).toEqual(["ZH1"]);
    expect(plan.tasks[0]!.requiresReview).toBe(true);
    expect(plan.taskPlan).toEqual([
      { id: "ZH1", title: "总会查账", to: "待核对（原职权来源未记录）", requiresReview: true },
    ]);
    // 仍留任，所以不需要指定接班人
    expect(plan.blockers).toEqual([]);
    expect(plan.handoverTo).toBeNull();
  });

  it("合办事项只保留其他合办人，但仍列为待重验", () => {
    const plan = planHandover(
      makeExt(),
      [{ op: "unassign", appointmentId: "a_su_boss" }],
      [{ id: "ZH2", t: "总会合投账", who: "苏婉诗/顾惜珠", k: "case" }],
      T,
    );
    expect(plan.tasks.map((t) => t.id)).toEqual(["ZH2"]);
    expect(plan.taskPlan[0]!.to).toContain("待核对");
    // 不强行把仍留任的人的事转给皇上
    expect(plan.leaving).toEqual([]);
  });

  it("撤权、换主职同样收集在办", () => {
    const ext = makeExt();
    ext.grants = [
      { id: "g_su", grantedBy: "emperor", subjectType: "character", subjectId: "c_su", powerId: "pw", startTurn: 0, status: "active" },
    ];
    const revoked = planHandover(ext, [{ op: "revoke-grant", grantId: "g_su" }], [{ id: "ZH1", t: "总会查账", who: "苏婉诗" }], T);
    expect(revoked.affected.map((x) => x.engineName)).toEqual(["苏婉诗"]);
    expect(revoked.taskPlan.map((x) => x.id)).toEqual(["ZH1"]);
    expect(revoked.taskPlan[0]!.requiresReview).toBe(true);

    const primary = planHandover(
      makeExt(),
      [{ op: "change-primary", characterId: "c_su", appointmentId: "a_su_boss" }],
      [{ id: "ZH1", t: "总会查账", who: "苏婉诗" }],
      T,
    );
    expect(primary.taskPlan.map((x) => x.id)).toEqual(["ZH1"]);
    expect(primary.taskPlan[0]!.requiresReview).toBe(true);
  });

  it("撤编时仍保留其他职务的人也要重验原组织的事项", () => {
    const ext = makeExt();
    ext.units.push({ id: "u_other", name: "别的衙门", parentId: null, kind: "custom", status: "active" });
    ext.positions.push({ id: "p_other", unitId: "u_other", name: "别的岗位", maxHolders: 1 });
    ext.appointments.push({ id: "a_gu_other", characterId: "c_gu", positionId: "p_other", startTurn: 0, primary: false, source: "manual", status: "active" });
    const plan = planHandover(ext, [{ op: "archive-unit", unitId: "u_court" }], ACTIVE, T);
    // 顾惜珠还保留别处任职，不算离开；但户部名下的 E02 要重验
    expect(plan.leaving).toEqual([]);
    expect(plan.tasks.map((x) => x.id)).toEqual(["E02"]);
    expect(plan.taskPlan[0]!.requiresReview).toBe(true);
  });

  it("有明确来源且仍保留的事项不打扰玩家；来源被撤的才标复核", () => {
    const ext = makeExt();
    // 苏婉诗同时有后宫与总会任职；E10 来源是后宫那条，E11 来源是总会那条
    const plan = planHandover(
      ext,
      [{ op: "unassign", appointmentId: "a_su_boss" }],
      [
        { id: "E10", t: "后宫事", who: "苏婉诗", appointmentId: "a_su_fe" },
        { id: "E11", t: "总会事", who: "苏婉诗", appointmentId: "a_su_boss" },
      ],
      T,
    );
    expect(plan.tasks.map((x) => x.id).sort()).toEqual(["E10", "E11"]);
    expect(plan.taskPlan.map((x) => x.id)).toEqual(["E11"]);
  });
});
