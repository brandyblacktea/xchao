import { describe, expect, it } from "vitest";

import { ChangeRejected, VersionConflict, applyEnable, previewPlan } from "@/lib/org/changes/enable";

/**
 * 启用与核对（P1b-2 工单 §4、§8）。
 *
 * 硬要求：
 * - 核对**不写档、不掷骰、不推进**（本模块全是纯函数，天然满足；测试验它不改入参）
 * - 首次技术启用**只保全旧语义**，不新增任职/权力/额度
 * - **无法无损表达时不启用，不半写**
 * - 空名册仍为空，**不补默认人物**
 * - 缺归属**不猜**（P1a 教训）
 * - 版本双校验（save + org revision）
 */

const roster = [
  { name: "顾惜珠", post: "户部", org: "朝廷", fac: "neige", since: 0 },
  { name: "苏婉诗", post: "贵妃·总会", org: "总会", fac: "neiwan", since: 0 },
];

const world = { turn: 3, roster };

/** 派系来源。派系参与数值判定，投影时必须有——不能猜。 */
const facetOf = (name: string): string | undefined =>
  ({ 顾惜珠: "neige", 苏婉诗: "neiwan" })[name as "顾惜珠" | "苏婉诗"];

describe("核对（preview）不改变入参", () => {
  it("调用前后 world 序列化一致", () => {
    const before = JSON.stringify(world);
    previewPlan(world, "save-1", [{ op: "enable-org-ext" }], 1, facetOf);
    expect(JSON.stringify(world)).toBe(before);
  });

  it("未启用时 enabled=false，并给出技术映射清单", () => {
    const r = previewPlan(world, "save-1", [{ op: "enable-org-ext" }], 1, facetOf);
    expect(r.enabled).toBe(false);
    expect(r.techMapping).toBeDefined();
    expect(r.techMapping!.characters).toBe(2);
    expect(r.techMapping!.rows).toHaveLength(2);
    expect(r.executory).toBe(true);
  });

  it("技术映射清单里注明「不新增权力」", () => {
    const r = previewPlan(world, "save-1", [{ op: "enable-org-ext" }], 1, facetOf);
    expect(r.techMapping!.notes.join("")).toContain("不新增任职、权力或额度");
  });

  it("已启用时不再给技术映射", () => {
    const enabled = { ...world, org_ext: { schemaVersion: 1, revision: 2 } };
    const r = previewPlan(enabled, "save-1", [], 1);
    expect(r.enabled).toBe(true);
    expect(r.techMapping).toBeUndefined();
    expect(r.currentOrgRevision).toBe(2);
  });
});

describe("空名册仍为空，不补默认人物", () => {
  it("roster 为空数组时，映射出 0 人", () => {
    const r = previewPlan({ turn: 0, roster: [] }, "save-empty", [{ op: "enable-org-ext" }], 1);
    expect(r.techMapping!.characters).toBe(0);
    expect(r.techMapping!.rows).toEqual([]);
  });
});

describe("缺归属时不猜，拒绝启用", () => {
  it("有人没有 org → 不可执行，并列出是谁", () => {
    const bad = {
      turn: 0,
      roster: [
        { name: "顾惜珠", post: "户部" }, // 没 org
        { name: "苏婉诗", post: "淑妃" }, // 也没 org
      ],
    };
    const r = previewPlan(bad, "save-2", [{ op: "enable-org-ext" }], 1);
    expect(r.executory).toBe(false);
    expect(r.blockers.join("")).toContain("没有归属组织");
    expect(r.blockers.join("")).toContain("顾惜珠");
  });

  it("apply 时也拒绝（不只是核对层）", () => {
    const bad = { turn: 0, roster: [{ name: "某人", post: "户部" }] };
    expect(() => applyEnable(bad, "save-2", 1, 1, null)).toThrow(ChangeRejected);
  });
});

describe("应用启用：版本双校验", () => {
  it("save 版本不符 → 409", () => {
    expect(() => applyEnable(world, "save-1", 5, 4, null)).toThrow(VersionConflict);
  });

  it("org revision 不符 → 409", () => {
    expect(() => applyEnable(world, "save-1", 1, 1, 7)).toThrow(VersionConflict);
  });

  it("已启用时重复启用 → 拒绝", () => {
    const enabled = { ...world, org_ext: { schemaVersion: 1, revision: 1 } };
    expect(() => applyEnable(enabled, "save-1", 1, 1, 1, facetOf)).toThrow(ChangeRejected);
  });
});

describe("应用启用：产出", () => {
  it("revision 从 1 起，记下启用回合", () => {
    const r = applyEnable(world, "save-1", 1, 1, null, facetOf);
    expect(r.ext.revision).toBe(1);
    expect(r.ext.enabledAtTurn).toBe(3);
  });

  it("**不新增权力/授权/事项要求**（技术映射只保旧语义）", () => {
    const r = applyEnable(world, "save-1", 1, 1, null, facetOf);
    expect(r.ext.powers).toEqual([]);
    expect(r.ext.grants).toEqual([]);
    expect(r.ext.requirements).toEqual([]);
    expect(r.ext.flowRoles).toEqual([]);
    expect(r.ext.restrictions).toEqual([]);
  });

  it("兼容投影同步产出（供一并写入 roster）", () => {
    const r = applyEnable(world, "save-1", 1, 1, null, facetOf);
    expect(r.roster.roster).toHaveLength(2);
    expect(r.roster.pending).toHaveLength(0);
  });

  it("同一存档反复 apply 得到同一批 ID（幂等）", () => {
    const a = applyEnable(world, "save-1", 1, 1, null, facetOf);
    const b = applyEnable(world, "save-1", 1, 1, null, facetOf);
    expect(a.ext.characters.map((c) => c.id).sort()).toEqual(b.ext.characters.map((c) => c.id).sort());
  });

  it("不同存档得到不同 ID", () => {
    const a = applyEnable(world, "save-1", 1, 1, null, facetOf);
    const b = applyEnable(world, "save-2", 1, 1, null, facetOf);
    expect(a.ext.characters.map((c) => c.id)).not.toEqual(b.ext.characters.map((c) => c.id));
  });
});

describe("未定操作只能留草稿", () => {
  it("含 structural-undefined 的批次整批不可执行", () => {
    const r = previewPlan(world, "save-1", [{ op: "add-unit", name: "钦天监", parentId: null }], 1);
    expect(r.executory).toBe(false);
    expect(r.blockers.join("")).toContain("尚无明确规则");
  });

  it("实质变更会标出要掷骰", () => {
    const r = previewPlan(world, "save-1", [
      { op: "set-authority", field: "piao_posts", value: ["首辅·内阁"] },
    ], 1);
    expect(r.classification.dice).toBe(true);
    expect(r.classification.advance).toBe(true);
  });

  it("微调不掷骰", () => {
    const r = previewPlan(world, "save-1", [
      { op: "set-authority", field: "route.co", value: { kind: "灾", value: ["户部"] } },
    ], 1);
    expect(r.classification.dice).toBe(false);
  });

  it("已定 + 未定混在一批：整批不可执行（不许用已定部分掩护）", () => {
    const r = previewPlan(world, "save-1", [
      { op: "set-authority", field: "piao_posts", value: ["首辅·内阁"] },
      { op: "add-unit", name: "新组织", parentId: null },
    ], 1);
    expect(r.executory).toBe(false);
  });
});
