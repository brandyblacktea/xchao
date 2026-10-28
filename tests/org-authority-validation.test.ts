import { describe, expect, it } from "vitest";

import { writeAuthorityField } from "@/lib/org/changes/apply";
import type { ChangeOp } from "@/lib/org/changes/classify";
import {
  applyRequestSchema,
  ChangeValidationError,
  changeOpSchema,
  parseOrThrow,
  validateChangeOps,
  type ValidationContext,
} from "@/lib/org/changes/validate";
import { seedOrgExt } from "@/lib/org/seed";

/**
 * F04：字段白名单之外，还要校验值、范围与引用。
 *
 * 复现里的 `liuzhong_turns=-999` 能直接写进档，根因是 `classifyOp` 只看字段名。
 * 这组测试钉住三件事：
 * - 数值上下限来自引擎 CFG_SPEC（不在 TS 抄一份表）；
 * - 票拟/首长/路由必须解析到**当前在任者**；
 * - 未知额外字段、伪造的 verdict/dice/approved 一律拒绝，零副作用。
 */

const roster = [
  { name: "顾惜珠", post: "首辅·内阁", org: "朝廷", fac: "neige" },
  { name: "秦惊鸿", post: "兵部", org: "朝廷", fac: "neige" },
];

const ext = seedOrgExt("F04-save", roster).ext;

const meta = {
  cfgSpec: [
    { name: "liuzhong_turns", default: 2, min: 1, max: 36, doc: "留中几旬" },
    { name: "hui_max", default: 3, min: 2, max: 6, doc: "会商人数" },
    { name: "duty_item", default: 10.0, min: 0, max: 100, doc: "每条上限", type: "float" as const },
    { name: "piao_posts", default: ["首辅·内阁"], min: null, max: null, doc: "可票拟职务" },
    { name: "unit_heads", default: {}, min: null, max: null, doc: "首长" },
    { name: "nobot_posts", default: [], min: null, max: null, doc: "不叫醒" },
    { name: "duty_allow", default: {}, min: null, max: null, doc: "便宜行事" },
  ],
  route0: { 灾: { lead: "户部", co: [], lvl: 1 } },
};

const ctx: ValidationContext = { ext, world: { turn: 0 }, meta, turn: 0 };

function validate(ops: ChangeOp[]): void {
  validateChangeOps(ops, ctx);
}

function setAuthority(field: string, value: unknown): ChangeOp {
  return { op: "set-authority", field: field as never, value: value as never };
}

describe("数值范围来自 CFG_SPEC", () => {
  it("liuzhong_turns=-999 被拒绝（不写档）", () => {
    expect(() => validate([setAuthority("liuzhong_turns", -999)])).toThrow(/不能小于 1/);
  });

  it("超过上限、错误类型、非整数都拒绝", () => {
    expect(() => validate([setAuthority("hui_max", 99)])).toThrow(/不能大于 6/);
    expect(() => validate([setAuthority("liuzhong_turns", "2")])).toThrow(ChangeValidationError);
    expect(() => validate([setAuthority("liuzhong_turns", 2.5)])).toThrow(/整数/);
  });

  it("引擎标为 float 的额度允许小数（duty_item 10.5）", () => {
    expect(() => validate([setAuthority("duty_item", 10.5)])).not.toThrow();
  });

  it("边界值本身允许（1 与 36）", () => {
    expect(() => validate([setAuthority("liuzhong_turns", 1)])).not.toThrow();
    expect(() => validate([setAuthority("liuzhong_turns", 36)])).not.toThrow();
  });

  it("引擎没给 CFG_SPEC 时拒绝，而不是猜一个范围", () => {
    expect(() => validateChangeOps([setAuthority("liuzhong_turns", 2)], { ...ctx, meta: {} })).toThrow(/CFG_SPEC/);
  });
});

describe("票拟与首长必须有当前在任者", () => {
  it("空 piao_posts 拒绝", () => {
    expect(() => validate([setAuthority("piao_posts", [])])).toThrow(/非空/);
  });

  it("不存在的职务拒绝", () => {
    expect(() => validate([setAuthority("piao_posts", ["不存在"])])).toThrow(/不存在/);
  });

  it("岗位在但当前出缺 → 拒绝", () => {
    const empty = seedOrgExt("F04-empty", [{ name: "顾惜珠", post: "首辅·内阁", org: "朝廷", fac: "neige" }]).ext;
    empty.appointments = empty.appointments.map((a) => ({ ...a, status: "ended" as const }));
    expect(() =>
      validateChangeOps([setAuthority("piao_posts", ["首辅·内阁"])], { ext: empty, world: { turn: 0 }, meta, turn: 0 }),
    ).toThrow(/出缺/);
  });

  it("unit_heads 的组织必须存在，首长岗必须在任", () => {
    expect(() => validate([setAuthority("unit_heads", { 不存在: "首辅·内阁" })])).toThrow(/不存在/);
    expect(() => validate([setAuthority("unit_heads", { 朝廷: "首辅·内阁" })])).not.toThrow();
    expect(() => validate([setAuthority("unit_heads", { 朝廷: "不存在" })])).toThrow(/没有岗位/);
  });

  it("duty_allow 只允许 赈灾/出兵/拨款", () => {
    expect(() => validate([setAuthority("duty_allow", { 户部: ["赈灾"] })])).not.toThrow();
    expect(() => validate([setAuthority("duty_allow", { 户部: ["征税"] })])).toThrow(/只限/);
  });
});

describe("路由完整性：新类目必须显式 lead，不暗造司礼监", () => {
  it("route.co 指向新类目且本批没有 lead → 拒绝", () => {
    expect(() => validate([setAuthority("route.co", { kind: "新事", value: ["兵部"] })])).toThrow(/不存在/);
  });

  it("route.lead 显式给新类目 → 允许；同类 co 可同批设置", () => {
    expect(() => validate([setAuthority("route.lead", { kind: "新事", value: "兵部" })])).not.toThrow();
    expect(() =>
      validate([
        setAuthority("route.co", { kind: "新事", value: ["兵部"] }),
        setAuthority("route.lead", { kind: "新事", value: "兵部" }),
      ]),
    ).not.toThrow();
  });

  it("协办解析不到在任者 → 拒绝；级别超出 0–3 → 拒绝", () => {
    expect(() => validate([setAuthority("route.co", { kind: "灾", value: ["查无此人"] })])).toThrow(/无法解析/);
    expect(() => validate([setAuthority("route.lvl", { kind: "灾", value: 4 })])).toThrow(/0–3/);
    expect(() => validate([setAuthority("route.lvl", { kind: "灾", value: 3 })])).not.toThrow();
  });

  it("写入层对不存在类目不会默认 lead=司礼监", () => {
    const world: Record<string, any> = { auto: { route: {} } };
    expect(() => writeAuthorityField(world, "route.co", { kind: "新事", value: ["兵部"] })).toThrow(/不存在/);
    expect(world.auto.route["新事"]).toBeUndefined();

    writeAuthorityField(world, "route.lead", { kind: "新事", value: "兵部" });
    expect(world.auto.route["新事"]).toEqual({ lead: "兵部" });
    expect(world.auto.route["新事"].lead).not.toBe("司礼监");
  });
});

describe("严格请求 schema：未知字段与伪造结果一律拒绝", () => {
  it("set-authority 夹带 verdict/dice/approved → 拒绝", () => {
    for (const forged of ["verdict", "dice", "approved"]) {
      expect(() =>
        parseOrThrow(changeOpSchema, {
          op: "set-authority",
          field: "liuzhong_turns",
          value: 2,
          [forged]: "成",
        }),
      ).toThrow(ChangeValidationError);
    }
  });

  it("顶层 seed 被拒绝（结果控制不开放给客户端）", () => {
    expect(() =>
      parseOrThrow(applyRequestSchema, {
        ops: [{ op: "enable-org-ext" }],
        expectedSaveVersion: 1,
        expectedOrgRevision: null,
        seed: "我想重掷",
      }),
    ).toThrow(ChangeValidationError);
  });

  it("未知字段/未知 op 被拒绝", () => {
    expect(() => parseOrThrow(changeOpSchema, { op: "set-authority", field: "不存在的字段", value: 1 })).toThrow();
    expect(() => parseOrThrow(changeOpSchema, { op: "rm -rf" })).toThrow();
  });
});

describe("路由与名册分管的请求形状", () => {
  it("route.* 的 {kind,value} 能通过严格 schema", () => {
    expect(() =>
      parseOrThrow(changeOpSchema, { op: "set-authority", field: "route.lead", value: { kind: "新事", value: "兵部" } }),
    ).not.toThrow();
    expect(() =>
      parseOrThrow(changeOpSchema, { op: "set-authority", field: "route.co", value: { kind: "灾", value: ["兵部"] } }),
    ).not.toThrow();
  });

  it("roster.fen 要求 {name,value} 且人物必须在名册里", () => {
    const withRoster = { ...ctx, world: { turn: 0, roster: [{ name: "顾惜珠", fen: "户部" }] } };
    expect(() =>
      validateChangeOps([setAuthority("roster.fen", { name: "顾惜珠", value: "首辅" })], withRoster),
    ).not.toThrow();
    expect(() =>
      validateChangeOps([setAuthority("roster.fen", { name: "查无此人", value: "首辅" })], withRoster),
    ).toThrow(/没有/);
    expect(() => validateChangeOps([setAuthority("roster.fen", "首辅")], withRoster)).toThrow(/name/);
  });

  it("writeAuthorityField 只改该人物的分管，不污染 cfg", () => {
    const world: Record<string, any> = { roster: [{ name: "顾惜珠", fen: "户部" }], auto: { cfg: {} } };
    writeAuthorityField(world, "roster.fen", { name: "顾惜珠", value: "首辅" });
    expect(world.roster[0].fen).toBe("首辅");
    expect(world.auto.cfg["roster.fen"]).toBeUndefined();
  });
});
