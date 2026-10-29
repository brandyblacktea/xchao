/**
 * 操作台账：把「哪一次写」和「它被撤销了」**持久**关联起来（审阅 A-1）。
 *
 * ## 为什么摘要/回合不够
 *
 * 之前的判据是比较「当前世界摘要」与「动作当时的摘要」。它只能识别一个窗口：
 * 世界恰好停在动作之前。一旦玩家撤销后又做了别的事（哪怕完全不同的事件），
 * 世界就不再等于那个快照，旧回执又被当成「有效」——审阅实测：
 *
 *   dispatch(event seed=4) → undo → dispatch(event seed=20) → 原键重试
 *   → 返回 replayed=true、persisted=true，没有 voided
 *
 * 这是**判据方向**的问题：摘要描述的是「世界现在长什么样」，而回执要回答的是
 * 「这次动作还算数吗」。后者只能靠**记录这次动作本身被撤销过**来回答。
 *
 * ## 为什么不新建表
 *
 * 需要的是「一条不可变的追加记录 + 一个可被撤销标记置位的字段」。既有的
 * `idempotency` 表（key 主键、user_id、response jsonb、created_at）正好够用，
 * 而且：
 * - 不需要 DDL —— 不占用迁移编号（#17 已声明 `0007`，本任务不去抢）；
 * - 写入与业务写同一个事务（跟幂等记录同一套纪律），不会出现半份台账。
 *
 * 台账行用前缀 `ledger:` 与真实的幂等键分开，二者不会互相命中。
 *
 * ## 怎么确定「被撤的是哪一次」
 *
 * 引擎 `undo` 的语义是「用**最新备份**替换 world」，也就是撤掉**最后一次落库的写**。
 * 每次落库都会让 `save.version +1`，所以撤销前读到的 `save.version` 正好等于
 * 那次写的 `versionAfter`。于是撤销时把 `versionAfter === 撤销前版本` 的台账行
 * 标成 voided —— 精确到那一次写，不靠猜、不看内容。
 */

import { and, eq, like, sql } from "drizzle-orm";

import { idempotency } from "@/db/schema";
import type { Tx } from "@/engine-client/dir";

/** 台账键前缀。与真实幂等键分开，避免两类记录互相命中。 */
const PREFIX = "ledger:";

/** 一条台账记录（存进 `idempotency.response`）。 */
export interface ActionRecord {
  saveId: string;
  /** 这次写之后的存档版本（撤销时按它精确定位） */
  versionAfter: number;
  /** 这是什么动作（`apply` / `dispatch` / `edict` / `undo` …），只用于排查 */
  actionKind: string;
  /** 触发它的幂等键（作用域化之后的），便于把台账与回执对上 */
  idempotencyKey?: string | null;
  /** 动作前后的世界摘要与回合，保留作辅助证据与历史展示 */
  preDigest: string;
  postDigest: string;
  turnBefore: number;
  turnAfter: number;
  /** 是否已被撤销 */
  voided: boolean;
  /** 被撤销的时间（ISO） */
  voidedAt?: string;
  /** 被哪一次撤销动作作废（撤销自身的版本号） */
  voidedByVersion?: number;
}

/** 台账行的主键：按存档 + 版本定位，天然唯一且有序。 */
export function ledgerKey(saveId: string, versionAfter: number): string {
  return `${PREFIX}${saveId}:${versionAfter}`;
}

/**
 * 记一笔「这次写发生了」。
 *
 * 必须在**写世界同一个事务**里调用：崩溃时台账与世界一起回滚，不留半份。
 */
export async function recordAction(
  tx: Tx,
  userId: string,
  record: Omit<ActionRecord, "voided">,
): Promise<void> {
  await tx
    .insert(idempotency)
    .values({
      key: ledgerKey(record.saveId, record.versionAfter),
      userId,
      response: { ...record, voided: false } as never,
    })
    .onConflictDoUpdate({
      target: idempotency.key,
      // 同一个版本号被重复记（重试）时以最后一次为准；已经标了 voided 的不许复活。
      set: {
        response: sql`jsonb_set(${idempotency.response}::jsonb, '{voided}', 'false'::jsonb) ||
          ${JSON.stringify(record)}::jsonb`,
      },
    });
}

/**
 * 撤销后：把被撤掉的那一次写标为 voided。
 *
 * @param undoneVersion 撤销**前**的 `save.version`，也就是被撤那次写的 versionAfter
 * @param undoVersion 撤销动作自己落库后的版本（写进记录，便于追溯）
 * @returns 被标记的记录条数（0 表示那次写没有台账——例如它发生在引入台账之前）
 */
export async function markUndone(
  tx: Tx,
  saveId: string,
  undoneVersion: number,
  undoVersion: number,
): Promise<number> {
  const key = ledgerKey(saveId, undoneVersion);
  const [row] = await tx
    .select()
    .from(idempotency)
    .where(eq(idempotency.key, key))
    .for("update")
    .limit(1);
  if (!row) return 0;

  const body = (row.response ?? {}) as Partial<ActionRecord>;
  if (body.voided) return 0; // 已经作废过，不重复标
  const next: ActionRecord = {
    ...(body as ActionRecord),
    voided: true,
    voidedAt: new Date().toISOString(),
    voidedByVersion: undoVersion,
  };
  await tx
    .update(idempotency)
    .set({ response: next as never })
    .where(eq(idempotency.key, key));
  return 1;
}

/** 读一条台账（回放时用）。不存在返回 null ——旧回执没有台账，走原有辅助判据。 */
export async function readAction(
  db: { select: Tx["select"] } | Tx,
  saveId: string,
  versionAfter: number,
): Promise<ActionRecord | null> {
  const rows = await db
    .select()
    .from(idempotency)
    .where(eq(idempotency.key, ledgerKey(saveId, versionAfter)))
    .limit(1);
  const row = rows[0];
  if (!row) return null;
  const body = row.response as ActionRecord | null;
  if (!body || typeof body.versionAfter !== "number") return null;
  return body;
}

/** 某存档的全部台账（按版本升序）。供排查与「最后一次是否已撤」这类判断用。 */
export async function listActions(db: Tx, saveId: string): Promise<ActionRecord[]> {
  const rows = await db
    .select()
    .from(idempotency)
    .where(and(like(idempotency.key, `${PREFIX}${saveId}:%`)))
    .orderBy(idempotency.key);
  return rows
    .map((r) => r.response as ActionRecord | null)
    .filter((r): r is ActionRecord => Boolean(r && typeof r.versionAfter === "number"));
}
