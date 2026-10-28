import { describe, expect, it } from "vitest";

import { SEED_VERSION, seedOrgExt, stableId } from "@/lib/org/seed";
import { ORG_SCHEMA_VERSION, readOrgExt } from "@/lib/org/schema";

/**
 * 稳定 ID 与播种（P1b-1，工单 §3）。
 *
 * 核心约束（工单原文）：
 * > 首次映射 ID 必须**可重复生成**；同一存档/同一源数据反复预览或启用**不产生新人物**。
 *
 * 所以我用内容哈希当 ID，而不是随机 UUID。这组测试就是钉住这个性质。
 */

const roster = [
  { name: "顾惜珠", post: "户部", org: "朝廷", fac: "neige", since: 0 },
  { name: "秦惊鸿", post: "兵部", org: "朝廷", fac: "neige", since: 0 },
  { name: "苏婉诗", post: "贵妃·总会", org: "总会", fac: "neiwan", since: 0 },
];

describe("stableId 的确定性", () => {
  it("同样输入永远同样 ID", () => {
    expect(stableId("s1", "c", "顾惜珠")).toBe(stableId("s1", "c", "顾惜珠"));
  });

  it("不同存档得到不同 ID（复制存档按新存档隔离）", () => {
    expect(stableId("s1", "c", "顾惜珠")).not.toBe(stableId("s2", "c", "顾惜珠"));
  });

  it("不同类型前缀不同，不会撞", () => {
    expect(stableId("s1", "c", "甲")).not.toBe(stableId("s1", "p", "甲"));
  });

  it("ID 自带类型前缀，便于人读", () => {
    expect(stableId("s1", "u", "朝廷")).toMatch(/^u_[0-9a-f]{16}$/);
    expect(stableId("s1", "c", "顾惜珠")).toMatch(/^c_[0-9a-f]{16}$/);
  });
});

describe("播种：反复预览不产生新 ID", () => {
  it("同一名册播两次，人物/岗位/组织 ID 完全一致", () => {
    const a = seedOrgExt("save-x", roster);
    const b = seedOrgExt("save-x", roster);
    expect(a.ext.characters.map((c) => c.id).sort()).toEqual(b.ext.characters.map((c) => c.id).sort());
    expect(a.ext.positions.map((p) => p.id).sort()).toEqual(b.ext.positions.map((p) => p.id).sort());
    expect(a.ext.units.map((u) => u.id).sort()).toEqual(b.ext.units.map((u) => u.id).sort());
    expect(a.ext.appointments.map((x) => x.id).sort()).toEqual(b.ext.appointments.map((x) => x.id).sort());
  });

  it("反复播不会让人数变多", () => {
    let ext = seedOrgExt("save-x", roster).ext;
    for (let i = 0; i < 5; i += 1) ext = seedOrgExt("save-x", roster).ext;
    expect(ext.characters).toHaveLength(3);
    expect(ext.appointments).toHaveLength(3);
  });

  it("同一组织/岗位多人任职时不重复建岗位", () => {
    const two = [
      ...roster,
      { name: "新人", post: "户部", org: "朝廷", fac: "neige", since: 5 },
    ];
    const { ext } = seedOrgExt("save-y", two);
    // 「朝廷/户部」只有一个岗位，但两名任职
    const hubu = ext.positions.filter((p) => p.name === "户部");
    expect(hubu).toHaveLength(1);
    expect(ext.appointments.filter((a) => a.positionId === hubu[0]!.id)).toHaveLength(2);
    // 上限自动放宽，不虚构「应该几人」
    expect(hubu[0]!.maxHolders).toBeGreaterThanOrEqual(2);
  });
});

describe("播种：主职是显式选的，不是数组第一条", () => {
  it("每个人恰好一条 primary", () => {
    const { ext } = seedOrgExt("save-x", roster);
    const byChar = new Map<string, number>();
    for (const a of ext.appointments) {
      if (a.primary) byChar.set(a.characterId, (byChar.get(a.characterId) ?? 0) + 1);
    }
    expect([...byChar.values()].every((n) => n === 1)).toBe(true);
    expect(byChar.size).toBe(3);
  });

  it("主职写进 legacyBindings，运行时不靠猜", () => {
    const { ext } = seedOrgExt("save-x", roster);
    for (const b of ext.legacyBindings) {
      expect(b.primaryAppointmentId).toBeTruthy();
      const appt = ext.appointments.find((a) => a.id === b.primaryAppointmentId);
      expect(appt?.characterId).toBe(b.characterId);
      expect(appt?.primary).toBe(true);
    }
  });

  it("兼任者（两条任职）也只选一条主职", () => {
    const dual = [
      { name: "甲", post: "户部", org: "朝廷", since: 0 },
      { name: "甲", post: "总裁", org: "总会", since: 3 },
    ];
    const { ext } = seedOrgExt("save-z", dual);
    const appts = ext.appointments.filter((a) => a.characterId === ext.characters[0]!.id);
    expect(appts).toHaveLength(2);
    expect(appts.filter((a) => a.primary)).toHaveLength(1);
    // since 小的（户部，0）应被选为主职
    const main = appts.find((a) => a.primary)!;
    const pos = ext.positions.find((p) => p.id === main.positionId)!;
    expect(pos.name).toBe("户部");
  });

  it("播种只做技术映射：不发明权力/授权/事项要求", () => {
    const { ext } = seedOrgExt("save-x", roster);
    expect(ext.powers).toEqual([]);
    expect(ext.grants).toEqual([]);
    expect(ext.requirements).toEqual([]);
    expect(ext.flowRoles).toEqual([]);
    expect(ext.restrictions).toEqual([]);
    expect(ext.source).toBe(`seed-v${SEED_VERSION}`);
  });

  it("映射清单可用于「首次启用前显示差异」（工单 §8）", () => {
    const { mapping } = seedOrgExt("save-x", roster);
    expect(mapping).toHaveLength(3);
    expect(mapping.filter((m) => m.primary)).toHaveLength(3);
    expect(mapping.every((m) => m.appointment && m.character && m.position && m.unit)).toBe(true);
  });
});

describe("空名册", () => {
  it("空输入播空结果，不塞默认人", () => {
    const { ext } = seedOrgExt("save-empty", []);
    expect(ext.characters).toEqual([]);
    expect(ext.units).toEqual([]);
    expect(ext.schemaVersion).toBe(ORG_SCHEMA_VERSION);
  });
});

describe("readOrgExt：只读、版本不认识就退回旧档", () => {
  it("没有 org_ext 返回 null（旧档）", () => {
    expect(readOrgExt({})).toBeNull();
    expect(readOrgExt({ org_ext: undefined })).toBeNull();
  });

  it("版本不认识返回 null，不按错的 schema 解释数据", () => {
    expect(readOrgExt({ org_ext: { schemaVersion: 99, units: [] } })).toBeNull();
  });

  it("认识版本时补齐缺省集合", () => {
    const ext = readOrgExt({ org_ext: { schemaVersion: ORG_SCHEMA_VERSION, revision: 3, units: [] } });
    expect(ext).not.toBeNull();
    expect(ext!.revision).toBe(3);
    expect(ext!.appointments).toEqual([]);
  });

  it("不修改传入的对象（纯读）", () => {
    const world = { org_ext: { schemaVersion: ORG_SCHEMA_VERSION, revision: 1 } };
    const before = JSON.stringify(world);
    readOrgExt(world);
    expect(JSON.stringify(world)).toBe(before);
  });
});
