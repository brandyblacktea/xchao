import { describe, expect, it } from "vitest";

import { orgAnchor, sameAnchor } from "@/lib/org/changes/anchor";
import { ORG_SCHEMA_VERSION, emptyOrgExt } from "@/lib/org/schema";

/**
 * 组织锚点（审阅 R4）。
 *
 * 幂等回放要回答：**原动作的结果现在还成立吗？**
 * 判据不能是 `save.version`：
 * - undo 会让版本 +1，但玩家随后可能又做了别的动作，版本也对不上；
 * - 反过来，一次与组织无关的动作（派单、下旨）也会让版本 +1，
 *   而组织其实一点没变——这时说「失效」是假警报。
 *
 * 所以锚点取 `org_ext` 的**规范化摘要 + 组织版本**。
 */

function ext(over: Record<string, unknown> = {}) {
  return {
    ...emptyOrgExt(),
    schemaVersion: ORG_SCHEMA_VERSION,
    revision: 3,
    units: [{ id: "u1", name: "朝廷", parentId: null, kind: "court", status: "active" as const }],
    ...over,
  };
}

describe("orgAnchor：取 org_ext 的形状", () => {
  it("未启用时 digest 为 none、版本为 null", () => {
    expect(orgAnchor({ turn: 1 })).toEqual({ orgRevision: null, digest: "none" });
    expect(orgAnchor(null)).toEqual({ orgRevision: null, digest: "none" });
  });

  it("同一份扩展两次取到同一锚点（摘要稳定）", () => {
    const w = { turn: 1, org_ext: ext() };
    expect(sameAnchor(orgAnchor(w), orgAnchor(w))).toBe(true);
  });

  it("键序不同但内容相同 → 同一锚点（序列化不依赖书写顺序）", () => {
    const a = { revision: 3, units: [{ name: "朝廷", id: "u1", parentId: null, kind: "court", status: "active" }] };
    const b = { units: [{ status: "active", parentId: null, kind: "court", name: "朝廷", id: "u1" }], revision: 3 };
    expect(sameAnchor(orgAnchor({ org_ext: a }), orgAnchor({ org_ext: b }))).toBe(true);
  });

  it("数组顺序不同 → 不同锚点（顺序本身是内容）", () => {
    const a = ext({ units: [
      { id: "u1", name: "朝廷", parentId: null, kind: "court", status: "active" },
      { id: "u2", name: "后宫", parentId: null, kind: "harem", status: "active" },
    ] });
    const b = ext({ units: [
      { id: "u2", name: "后宫", parentId: null, kind: "harem", status: "active" },
      { id: "u1", name: "朝廷", parentId: null, kind: "court", status: "active" },
    ] });
    expect(sameAnchor(orgAnchor({ org_ext: a }), orgAnchor({ org_ext: b }))).toBe(false);
  });

  it("撤销后（org_ext 消失）→ 锚点变，原回放失效", () => {
    const before = orgAnchor({ org_ext: ext() });
    const after = orgAnchor({ turn: 9 }); // 撤销 + 之后又推进过回合
    expect(sameAnchor(before, after)).toBe(false);
    expect(after.digest).toBe("none");
  });

  it("只改组织内容（同版本）也认得出不同", () => {
    const a = orgAnchor({ org_ext: ext() });
    const b = orgAnchor({ org_ext: ext({ units: [{ id: "u9", name: "钦天监", parentId: null, kind: "custom", status: "active" }] }) });
    expect(a.orgRevision).toBe(b.orgRevision);
    expect(sameAnchor(a, b)).toBe(false);
  });

  it("与组织无关的 world 变化不影响锚点", () => {
    const a = orgAnchor({ turn: 1, tc: 100, org_ext: ext() });
    const b = orgAnchor({ turn: 7, tc: 12, active: [{ id: "E01" }], org_ext: ext() });
    expect(sameAnchor(a, b)).toBe(true);
  });

  it("org_ext 不是对象时也能取（不抛）", () => {
    expect(() => orgAnchor({ org_ext: "坏数据" })).not.toThrow();
    expect(orgAnchor({ org_ext: "坏数据" }).orgRevision).toBe(null);
  });
});
