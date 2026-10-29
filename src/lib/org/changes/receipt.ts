/**
 * 幂等回执的失效判据（复验 B2/B3，审阅 R4 的续修）。
 *
 * 回放要回答的问题是：**原来这次动作的结果现在还成立吗？**
 *
 * 前两版判据都不成立：
 *
 * | 判据 | 为什么不成立 |
 * |---|---|
 * | `save.version` | 任何动作（下旨、派单、微调）都会推进它，无关动作会把正常回放误报成失效 |
 * | `org_ext` 摘要 | 派单/下旨**不改组织**，撤销之后摘要一字不变（复验 B3） |
 *
 * 现在的判据是「世界状态证据」：回执记下动作前后的 world 规范化摘要与回合。
 * 引擎 `undo` 的语义是「用最新备份替换 world」，也就是把世界恢复到**某次操作开始前**
 * 的字节；因此：
 *
 * - 当前世界 == 动作**之前**的摘要 → 这次动作已被撤销（世界正好退回它之前）；
 * - 当前回合 < 动作**之后**的回合 → 它所在的推进被撤掉了（tick 一次推多旬的情形）；
 * - 当前世界 == 动作**之后**的摘要 → 原样还在（普通同载荷回放）。
 *
 * 反过来，撤销了**更晚的**无关动作不会让世界等于本次动作之前，所以不误报；
 * 之后又做了别的动作也不会误报。两条组织锚点判据继续保留（组织变更类回执要能
 * 识别组织被撤销/取代），任一成立即 `voided`。
 */

import { createHash } from "node:crypto";

import type { OrgAnchor } from "./anchor";

/** 递归按键名排序后再序列化（与 `anchor.ts` 同一套规范化）。数组保持原顺序。 */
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

/**
 * 世界状态的规范化摘要。只反映内容，不反映书写顺序。
 *
 * 取**整份** world，刻意不做裁剪：`undo` 的语义就是「用备份把整份 world 换回去」，
 * 所以「当前世界字节上等于动作之前」是最忠实的判据。
 *
 * 调用方必须保证 `preDigest` 取自**动作开始前**的独立副本（见 apply 路由里的
 * 深拷贝注释）——否则就地写入会让「之前」变成「之后」，摘要失去意义。
 */
export function worldDigest(world: Record<string, any> | null | undefined): string {
  if (world === null || world === undefined) return "none";
  return createHash("sha256").update(JSON.stringify(canonical(world))).digest("hex").slice(0, 32);
}

/**
 * 一次写动作前后的世界证据。
 *
 * 体积只有两个 32 位十六进制摘要 + 两个回合号，随回执一起存进既有的
 * `idempotency.response`（jsonb），**不需要新表或迁移**。
 */
export interface ActionReceipt {
  /** 动作开始前的世界摘要 */
  preDigest: string;
  /** 动作落库后的世界摘要 */
  postDigest: string;
  turnBefore: number;
  turnAfter: number;
}

export function buildReceipt(input: {
  worldBefore: Record<string, any> | null | undefined;
  worldAfter: Record<string, any> | null | undefined;
  turnBefore: number;
  turnAfter: number;
}): ActionReceipt {
  return {
    preDigest: worldDigest(input.worldBefore),
    postDigest: worldDigest(input.worldAfter),
    turnBefore: input.turnBefore,
    turnAfter: input.turnAfter,
  };
}

/** 回执里读不出完整证据（旧回执 / 结构损坏）时为 null。 */
export function readReceipt(value: unknown): ActionReceipt | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const r = value as Partial<ActionReceipt>;
  if (typeof r.preDigest !== "string" || typeof r.postDigest !== "string") return null;
  if (typeof r.turnBefore !== "number" || typeof r.turnAfter !== "number") return null;
  return { preDigest: r.preDigest, postDigest: r.postDigest, turnBefore: r.turnBefore, turnAfter: r.turnAfter };
}

export type VoidReason = "undone" | "turn-rolled-back" | "org-changed" | null;

export interface VoidVerdict {
  voided: boolean;
  /** 命中的判据；`voided=false` 时为 null */
  reason: VoidReason;
  /** 给人看的一句话（`voided=false` 时为空串） */
  message: string;
}

/**
 * 判断一次回放是否仍然成立。
 *
 * @param receipt 原动作的世界证据；缺证据时只看组织锚点
 * @param orgAnchorBefore 原动作的组织锚点；缺证据时为 undefined
 * @param now 当前世界（读不到时为 null）
 */
export function judgeReplay(input: {
  receipt: ActionReceipt | null;
  orgAnchorBefore?: OrgAnchor | null;
  nowWorld: Record<string, any> | null;
  nowOrgAnchor: OrgAnchor;
  sameOrgAnchor: (a: OrgAnchor, b: OrgAnchor) => boolean;
}): VoidVerdict {
  const { receipt, nowWorld } = input;

  if (receipt) {
    // ① 世界正好退回这次动作之前 —— 撤销的就是它。
    if (worldDigest(nowWorld) === receipt.preDigest) {
      return {
        voided: true,
        reason: "undone",
        message: "这次动作已被撤销：当前世界正好回到它执行之前。该回执只作历史记录，不代表仍然生效。",
      };
    }
    // ② 它所在的推进被撤掉了（一次 tick 推多旬，undo 一次只退一旬）。
    const nowTurn = typeof nowWorld?.["turn"] === "number" ? (nowWorld["turn"] as number) : null;
    if (nowTurn !== null && nowTurn < receipt.turnAfter) {
      return {
        voided: true,
        reason: "turn-rolled-back",
        message:
          `这次动作所在的推进已被撤销：当前第 ${nowTurn} 回合，早于动作后的第 ${receipt.turnAfter} 回合。` +
          "该回执只作历史记录，不代表仍然生效。",
      };
    }
  }

  // ③ 组织被撤销或取代（原判据继续保留：组织变更类回执仍要能识别）。
  if (input.orgAnchorBefore && !input.sameOrgAnchor(input.orgAnchorBefore, input.nowOrgAnchor)) {
    return {
      voided: true,
      reason: "org-changed",
      message: "这次动作时的组织状态已被撤销或取代。该回执只作历史记录，不代表当前组织仍是当时的样子。",
    };
  }

  return { voided: false, reason: null, message: "" };
}
