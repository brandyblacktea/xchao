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
    const out = applyChanges(before, [{ op: "unassign", appointmentId: "a_su_boss" }], null, T, { ext: before, turn: T });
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

describe("去职：最后一职被免，必须交接", () => {
  // 顾惜珠只有「户部」一职 —— 免掉她就是真去职；她在 E02 里是合办之一。
  it("有在办却没给接班人 → 拒绝，并列明事项", () => {
    const plan = planHandover(makeExt(), [{ op: "unassign", appointmentId: "a_gu" }], ACTIVE, T);
    expect(plan.leaving.map((l) => l.engineName)).toEqual(["顾惜珠"]);
    expect(plan.tasks.map((x) => x.id)).toEqual(["E02"]);
    expect(plan.blockers).toHaveLength(1);
    expect(plan.blockers[0]).toContain("须先指定交接对象");
    expect(plan.blockers[0]).toContain("E02");
  });

  it("给了接班人 → 可执行，且接班人须在册", () => {
    const ok = planHandover(
      makeExt(),
      [{ op: "unassign", appointmentId: "a_gu", handoverTo: "秦惊鸿" }],
      ACTIVE,
      T,
    );
    expect(ok.blockers).toEqual([]);
    expect(ok.handoverTo).toBe("秦惊鸿");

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

  it("没有在办的人去职 → 不要求接班", () => {
    const noTask = planHandover(
      makeExt(),
      [{ op: "unassign", appointmentId: "a_gu" }],
      [{ id: "E09", t: "别的事", who: "秦惊鸿" }],
      T,
    );
    expect(noTask.leaving.map((l) => l.engineName)).toEqual(["顾惜珠"]);
    expect(noTask.blockers).toEqual([]);
  });
});

describe("撤编：列出在任者，并要求交接", () => {
  it("组织还有人且没给交接 → 拒绝（apply 层也拦）", () => {
    const ext = makeExt();
    const plan = planHandover(ext, [{ op: "archive-unit", unitId: "u_court" }], ACTIVE, T);
    expect(plan.leaving.map((l) => l.engineName)).toEqual(["顾惜珠"]);
    expect(plan.blockers.join("")).toContain("须先指定交接对象");

    const out = applyChanges(ext, [{ op: "archive-unit", unitId: "u_court" }], null, T, { ext, turn: T });
    expect(out.rejected[0]!.reason).toContain("须先指定交接");
  });

  it("空组织撤编不需要交接", () => {
    const plan = planHandover(makeExt(), [{ op: "archive-unit", unitId: "u_empty" }], ACTIVE, T);
    expect(plan.leaving).toEqual([]);
    expect(plan.blockers).toEqual([]);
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

describe("分类随现状走：兼任 vs 减兼 vs 任免", () => {
  it("已有人任别的岗位 → assign 是兼任（不掷骰）", () => {
    const cls = classifyOp(
      { op: "assign", characterId: "c_su", positionId: "p_hubu" },
      { ext: makeExt(), turn: T },
    );
    expect(cls.cls).toBe("authority-tweak");
    expect(cls.dice).toBe(false);
    expect(cls.note).toContain("兼任");
  });

  it("没有在任 → assign 是新任（掷骰，接任免规则）", () => {
    const ext = makeExt();
    // 顾惜珠免掉户部 → 变成无在任
    ext.appointments = ext.appointments.filter((a) => a.id !== "a_gu");
    const cls = classifyOp({ op: "assign", characterId: "c_gu", positionId: "p_hubu" }, { ext, turn: T });
    expect(cls.cls).toBe("position-change");
    expect(cls.dice).toBe(true);
  });

  it("还有别的在任 → unassign 是减兼（不掷骰）", () => {
    const cls = classifyOp({ op: "unassign", appointmentId: "a_su_boss" }, { ext: makeExt(), turn: T });
    expect(cls.cls).toBe("authority-tweak");
    expect(cls.note).toContain("减兼");
  });

  it("唯一在任 → unassign 是去职（掷骰）", () => {
    const cls = classifyOp({ op: "unassign", appointmentId: "a_gu" }, { ext: makeExt(), turn: T });
    expect(cls.cls).toBe("position-change");
    expect(cls.dice).toBe(true);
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

  it("同批两条判定项 → 整批不可执行（一次动作一次判定）", () => {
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
    // 秦惊鸿在这份 active 里没有事项 → 不需要接班
    expect(checkHandover(["秦惊鸿"], null, [{ id: "E01", t: "案", who: "苏婉诗" }]).ok).toBe(true);
    // 换成有事项的苏婉诗 → 必须给接班人
    expect(checkHandover(["苏婉诗"], null, [{ id: "E01", t: "案", who: "苏婉诗" }]).ok).toBe(false);
  });
});
