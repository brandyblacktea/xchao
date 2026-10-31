/**
 * 幂等回放的守卫（apply / dispatch 共用）。
 *
 * 两个路由原来各写一份「撤销后回放要标 voided」的逻辑，判据还不一样：
 * apply 比组织锚点，dispatch 照抄了同一份——而派单根本不改组织，
 * 于是撤销派单后组织摘要一字不变，回放照样报「已投递」（复验 B3）。
 *
 * 现在两处都走这里：判据只有一份，输出形状也统一，客户端只需要认一套字段。
 *
 * ## 判据的层次（审阅 A-1 之后）
 *
 * 1. **持久台账**（权威）：回执带了 `ledgerVersion`，就去台账里读那一笔。
 *    它被标成 voided 就是 voided——**与世界现在长什么样无关**。
 *    这是唯一能覆盖「撤销后又做了别的事」的判据。
 * 2. **辅助证据**（回退）：台账里没有（旧回执）或回执没带版本时，
 *    仍用世界摘要 / 回合 / 组织锚点做保守判断。宁可只识别部分情形，
 *    也不能对旧数据谎报「仍生效」或「已撤销」。
 */

import { and, eq } from "drizzle-orm";

import { getDb } from "@/db";
import { save as saveTable } from "@/db/schema";
import { loadFiles } from "@/engine-client/dir";
import { orgAnchor, sameAnchor, type OrgAnchor } from "./anchor";
import { judgeReplay, readReceipt } from "./receipt";
import { readAction } from "./undo-ledger";

/**
 * 回执里可能带的失效证据。两个路由写入的形状一致。
 */
interface ReplayableValue {
  org_anchor?: OrgAnchor;
  receipt?: unknown;
  /** 台账主键里的版本号（审阅 A-1 的持久关联） */
  ledgerVersion?: number;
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
  const receipt = readReceipt(value.receipt);
  const anchorBefore = value.org_anchor ?? null;
  const ledgerVersion = typeof value.ledgerVersion === "number" ? value.ledgerVersion : null;
  // 三样证据都没有的旧回执：无从判断，不谎报（也不静默宣称有效，见调用方注释）。
  if (!receipt && !anchorBefore && ledgerVersion === null) return null;

  const [now] = await getDb()
    .select()
    .from(saveTable)
    .where(and(eq(saveTable.id, saveId), eq(saveTable.userId, userId)))
    .limit(1);
  // 归属不一致时按“无从判断”处理：调用方已经做过 getSave，这里再兜一层。
  if (!now) return null;
  const dir = await loadFiles(getDb(), saveId, ["world.json"]);
  const currentWorld = dir["world.json"]
    ? (JSON.parse(dir["world.json"].toString("utf8")) as Record<string, any>)
    : null;
  const nowAnchor = orgAnchor(currentWorld);

  // ① 持久台账：**权威判据**。查得到就以它为准，不再看内容。
  if (ledgerVersion !== null) {
    const record = await readAction(getDb(), saveId, ledgerVersion, userId);
    if (record) {
      if (!record.voided) return null; // 台账在、且没被撤 → 仍有效
      return voidedPayload(value, {
        kind: "ledger",
        message:
          "这次动作已被撤销（撤销记录与它按存档版本一一对应）。该回执只作历史记录，不代表仍然生效。",
        nowAnchor,
        now,
        currentWorld,
      });
    }
  }

  // ② 辅助证据：旧回执没有台账时，用摘要/回合/组织锚点保守判断。
  const verdict = judgeReplay({
    receipt,
    orgAnchorBefore: anchorBefore,
    nowWorld: currentWorld,
    nowOrgAnchor: nowAnchor,
    sameOrgAnchor: sameAnchor,
  });
  if (!verdict.voided) return null;

  return voidedPayload(value, {
    kind: verdict.reason ?? "heuristic",
    message: verdict.message,
    nowAnchor,
    now,
    currentWorld,
  });
}

function voidedPayload<T extends ReplayableValue>(
  value: T,
  input: {
    kind: string;
    message: string;
    nowAnchor: OrgAnchor;
    now: { version: number } | undefined;
    currentWorld: Record<string, any> | null;
  },
): Record<string, unknown> {
  return {
    ...value,
    replayed: true,
    /** 原动作的结果已不在当前世界里 */
    voided: true,
    voidedReason: `${input.message}请重新核对后再提交（换新幂等键）；系统不会自动重做已撤销的动作。`,
    voidedReasonKind: input.kind,
    currentOrgRevision: input.nowAnchor.orgRevision,
    currentSaveVersion: input.now?.version ?? null,
    currentTurn: input.currentWorld && typeof input.currentWorld["turn"] === "number" ? input.currentWorld["turn"] : null,
  };
}
