import { describe, expect, it } from "vitest";

import { fieldsToArgv, fieldsToPlan, planToFields } from "@/ai/edict";

/**
 * 开放旨意的结构化确认（SPEC §4.3 第 1、3 步）。
 *
 * 关键约束：**原语明细不能从摊平的字段重建**。面板上能编辑的是题名与主办，
 * `ops` 数组（原语、档位、告成效果）必须原样带着走——否则一编辑就把原语毁了，
 * 提交上去的是一张没有内容的空旨。
 *
 * 这些用例只覆盖「plan ⇄ fields ⇄ argv」这一段纯逻辑；真模型的拆解本身
 * 需要 key，不在 CI 里跑（见 `scripts/acceptance-w3.ts --llm`）。
 */

const PLAN = {
  title: "开海",
  actor: "顾惜珠",
  ops: [
    { op: "project", name: "市舶司", kind: "工程", tier: "中" },
    { op: "decree", name: "开海通商", tier: "中", per: [{ op: "adj", key: "税:浙江", dir: "+", tier: "小" }] },
  ],
};

describe("plan ⇄ fields", () => {
  it("摊出题名、主办、原语条数，并把原文存在 _plan", () => {
    const f = planToFields(PLAN);
    expect(f["title"]).toBe("开海");
    expect(f["actor"]).toBe("顾惜珠");
    expect(f["ops"]).toBe("2");
    expect(JSON.parse(f["_plan"]!)).toEqual(PLAN);
  });

  it("改题名后 ops 一字不动", () => {
    const f = { ...planToFields(PLAN), title: "弛海禁" };
    const plan = fieldsToPlan(f)!;
    expect(plan.title).toBe("弛海禁");
    expect(plan.ops).toEqual(PLAN.ops);
  });

  it("改主办同样不动 ops", () => {
    const plan = fieldsToPlan({ ...planToFields(PLAN), actor: "沈清漪" })!;
    expect(plan.actor).toBe("沈清漪");
    expect(plan.ops).toHaveLength(2);
  });

  it("没有 _plan 时返回 null（不硬造一个空旨）", () => {
    expect(fieldsToPlan({ title: "开海" })).toBeNull();
  });

  it("_plan 是坏 JSON 时返回 null，不抛", () => {
    expect(fieldsToPlan({ _plan: "{不是JSON" })).toBeNull();
  });
});

describe("plan → argv", () => {
  it("走 open --plan，且 plan 是原文（不是重新拼的）", () => {
    const argv = fieldsToArgv(planToFields(PLAN), "open");
    expect(argv[0]).toBe("open");
    expect(argv[1]).toBe("--plan");
    const sent = JSON.parse(argv[2]!) as typeof PLAN;
    expect(sent.ops).toEqual(PLAN.ops);
  });

  it("带上 note（原旨）", () => {
    const argv = fieldsToArgv({ ...planToFields(PLAN), note: "朕欲开海通商" }, "open");
    expect(argv.slice(-2)).toEqual(["--note", "朕欲开海通商"]);
  });

  it("没有 _plan 时只给一个 open（交给引擎报错，不伪造 plan）", () => {
    expect(fieldsToArgv({ title: "开海" }, "open")).toEqual(["open"]);
  });

  it("绝不混进 act 的旗标", () => {
    const argv = fieldsToArgv(planToFields(PLAN), "open");
    expect(argv).not.toContain("--type");
    expect(argv).not.toContain("--target");
  });
});
