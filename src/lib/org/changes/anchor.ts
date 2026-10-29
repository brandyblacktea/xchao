/**
 * 组织状态的「锚点」（审阅 R4）。
 *
 * 幂等回放要回答的问题是：**原动作的结果现在还成立吗？**
 *
 * 只比 `save.version` 不行：
 * - undo 会让版本 +1，但玩家随后可能又做了别的动作，版本也对不上；
 * - 反过来，一次与组织无关的动作（派单、下旨）也会让版本 +1，
 *   而组织其实一点没变——这时说「失效」是假警报。
 *
 * 所以锚点取**组织本身**的形状：`org_ext` 的规范化摘要 + 组织版本。
 * - 撤销启用 → `org_ext` 没了 → 摘要变 → 原回放失效（正是 R4 要的）；
 * - 撤销之后再下旨 → `org_ext` 没变 → 摘要相同 → 回放仍有效（不误报）。
 *
 * 「规范化」是指键排序：同一个对象被 JSON 序列化两次，键序理论上一致，
 * 但不能指望（`JSON.parse` 保留插入序，而插入序取决于写入路径）。
 * 排序后摘要只反映**内容**，不反映书写顺序。
 */

import { createHash } from "node:crypto";

/** 递归按键名排序后再序列化。数组保持原顺序（顺序本身是内容）。 */
function canonical(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonical);
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(value as Record<string, unknown>).sort()) {
      out[key] = canonical((value as Record<string, unknown>)[key]);
    }
    return out;
  }
  return value;
}

export interface OrgAnchor {
  /** 组织版本；未启用时为 null */
  orgRevision: number | null;
  /** `org_ext` 的规范化摘要；未启用时为 `"none"` */
  digest: string;
}

/** 从一份 world 取锚点。 */
export function orgAnchor(world: Record<string, any> | null | undefined): OrgAnchor {
  const ext = world?.["org_ext"];
  if (ext === undefined || ext === null) return { orgRevision: null, digest: "none" };
  const revision = typeof ext === "object" && typeof (ext as { revision?: unknown }).revision === "number"
    ? (ext as { revision: number }).revision
    : null;
  const digest = createHash("sha256").update(JSON.stringify(canonical(ext))).digest("hex").slice(0, 32);
  return { orgRevision: revision, digest };
}

/** 两个锚点是否是同一个组织状态。 */
export function sameAnchor(a: OrgAnchor, b: OrgAnchor): boolean {
  return a.orgRevision === b.orgRevision && a.digest === b.digest;
}
