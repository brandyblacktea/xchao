/**
 * 幂等回放的守卫（apply / dispatch 共用）。
 *
 * 两个路由原来各写一份「撤销后回放要标 voided」的逻辑，判据还不一样：
 * apply 比组织锚点，dispatch 照抄了同一份——而派单根本不改组织，
 * 于是撤销派单后组织摘要一字不变，回放照样报「已投递」（复验 B3）。
 *
 * 现在两处都走这里：判据只有一份（`receipt.ts`），输出形状也统一，
 * 客户端只需要认一套字段。
 */

import { eq } from "drizzle-orm";

import { getDb } from "@/db";
import { save as saveTable } from "@/db/schema";
import { loadDir } from "@/engine-client/dir";
import { orgAnchor, sameAnchor, type OrgAnchor } from "./anchor";
import { judgeReplay, readReceipt } from "./receipt";

/**
 * 回执里可能带的失效证据。两个路由写入的形状一致。
 */
interface ReplayableValue {
  org_anchor?: OrgAnchor;
  receipt?: unknown;
  [field: string]: unknown;
}

/**
 * 回放时判断原回执是否仍成立。
 *
 * @returns 需要改写成 `voided` 时返回新载荷；仍有效时返回 null（调用方原样返回）
 */
export async function replayVerdict<T extends ReplayableValue>(
  saveId: string,
  userId: string,
  value: T,
): Promise<Record<string, unknown> | null> {
  void userId;
  const receipt = readReceipt(value.receipt);
  const anchorBefore = value.org_anchor ?? null;
  // 两样证据都没有的旧回执：无从判断，不谎报（也不静默宣称有效，见调用方注释）。
  if (!receipt && !anchorBefore) return null;

  const [now] = await getDb()
    .select()
    .from(saveTable)
    .where(eq(saveTable.id, saveId))
    .limit(1);
  const dir = await loadDir(getDb(), saveId);
  const currentWorld = dir["world.json"]
    ? (JSON.parse(dir["world.json"].toString("utf8")) as Record<string, any>)
    : null;
  const nowAnchor = orgAnchor(currentWorld);

  const verdict = judgeReplay({
    receipt,
    orgAnchorBefore: anchorBefore,
    nowWorld: currentWorld,
    nowOrgAnchor: nowAnchor,
    sameOrgAnchor: sameAnchor,
  });
  if (!verdict.voided) return null;

  return {
    ...value,
    replayed: true,
    /** 原动作的结果已不在当前世界里 */
    voided: true,
    voidedReason: `${verdict.message}请重新核对后再提交（换新幂等键）；系统不会自动重做已撤销的动作。`,
    voidedReasonKind: verdict.reason,
    currentOrgRevision: nowAnchor.orgRevision,
    currentSaveVersion: now?.version ?? null,
    currentTurn: currentWorld && typeof currentWorld["turn"] === "number" ? currentWorld["turn"] : null,
  };
}
