import { and, desc, eq, sql } from "drizzle-orm";

import { getDb } from "@/db";
import { save } from "@/db/schema";
import { getSave } from "@/engine-client/saves";
import {
  IdempotencyConflict,
  IdempotencyPending,
  scopedIdempotencyKey,
  withIdempotencyTx,
} from "@/engine-client/run";
import { classifyBatch, classifyOp, type ChangeOp } from "@/lib/org/changes/classify";
import { apiUser, fail, idempotencyKey, ok, payloadFingerprint } from "@/lib/api";
import { failFromError } from "@/lib/api-error";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * 组织变更草稿（P1b-2 工单 §4）。
 *
 * > `POST organization/drafts`：保存待办方案及来源，和生效世界状态分开；
 * > **不改生效权限**。草稿不是世界快照中的新官制。
 *
 * 所以草稿**不写 `world.json`**——它存在 `save` 行的一个 JSON 字段里
 * （本期用 `save.draftPlan`，见迁移）。这样：
 * - 草稿不可能被旧引擎当成官制；
 * - 撤销世界状态不会误删草稿；
 * - 导出/复制存档时草稿不会被带成「已生效」。
 */
export async function POST(request: Request, { params }: { params: Promise<{ id: string }> }) {
  const auth = await apiUser();
  if ("response" in auth) return auth.response;

  const { id } = await params;
  const row = await getSave(auth.user.id, id);
  if (!row) return fail(1, "存档不存在", 404);

  let body: {
    ops?: unknown;
    note?: unknown;
    expectedSaveVersion?: unknown;
    expectedVersion?: unknown;
  };
  try {
    body = (await request.json()) as typeof body;
  } catch {
    return fail(2, "请求体不是合法 JSON", 400);
  }
  if (!Array.isArray(body.ops) || body.ops.length === 0) {
    return fail(2, "ops 必须是非空数组", 400);
  }

  const ops: ChangeOp[] = [];
  for (const raw of body.ops) {
    if (!raw || typeof raw !== "object" || typeof (raw as { op?: unknown }).op !== "string") {
      return fail(2, "每条操作必须是带 op 字符串的对象", 400);
    }
    try {
      classifyOp(raw as ChangeOp);
    } catch (err) {
      return failFromError(err, { code: 2, status: 400, area: "POST /api/saves/:id/organization/drafts" });
    }
    ops.push(raw as ChangeOp);
  }

  const expectedSaveVersion = typeof body.expectedSaveVersion === "number"
    ? body.expectedSaveVersion
    : typeof body.expectedVersion === "number"
      ? body.expectedVersion
      : null;

  // 草稿允许含未定规则的操作（那正是它存在的理由），但摘要要如实标出
  const batch = classifyBatch(ops);
  const key = idempotencyKey(request);

  try {
    const executeSave = async (tx: Parameters<Parameters<ReturnType<typeof getDb>["transaction"]>[0]>[0]) => {
      const [current] = await tx
        .select()
        .from(save)
        .where(and(eq(save.id, id), eq(save.userId, auth.user.id)))
        .for("update")
        .limit(1);
      if (!current) throw new Error("存档不存在");

      if (expectedSaveVersion !== null && current.version !== expectedSaveVersion) {
        const err = new Error(`版本不匹配：库中 ${current.version}，请求 ${expectedSaveVersion}`);
        err.name = "VersionConflict";
        throw err;
      }

      const draft = {
        ops,
        note: typeof body.note === "string" ? body.note.slice(0, 500) : null,
        /** 保存时的版本，供 apply 前判断是否已过期 */
        basedOnSaveVersion: current.version,
        classification: batch.counts,
        blocked: batch.blocked,
        savedAt: new Date().toISOString(),
      };

      await tx
        .update(save)
        .set({ draftPlan: draft as never, updatedAt: sql`now()` })
        .where(and(eq(save.id, id), eq(save.userId, auth.user.id)));

      return {
        saved: true,
        blocked: batch.blocked,
        classification: batch.counts,
        effective: false,
      };
    };

    if (key) {
      const scopedKey = scopedIdempotencyKey("drafts", auth.user.id, id, key);
      const fingerprint = payloadFingerprint({
        saveId: id,
        domain: "drafts",
        ops,
        note: typeof body.note === "string" ? body.note.slice(0, 500) : null,
        expectedSaveVersion,
      });

      const { replayed, value } = await getDb().transaction(async (tx) =>
        withIdempotencyTx(
          tx,
          scopedKey,
          auth.user.id,
          () => executeSave(tx),
          fingerprint,
          key,
        ),
      );
      return ok({ ...value, replayed });
    }

    const value = await getDb().transaction(async (tx) => executeSave(tx));
    return ok(value);
  } catch (err) {
    if (err instanceof Error && err.name === "VersionConflict") return fail(409, err.message, 409);
    if (err instanceof IdempotencyConflict) return fail(409, err.message, 409);
    if (err instanceof IdempotencyPending) return fail(3, err.message, 409);
    return failFromError(err, { code: 1, area: "POST /api/saves/:id/organization/drafts" });
  }
}

/** 读取当前草稿（供角色页显示「有未完成的方案」）。 */
export async function GET(_request: Request, { params }: { params: Promise<{ id: string }> }) {
  const auth = await apiUser();
  if ("response" in auth) return auth.response;

  const { id } = await params;
  const db = getDb();
  const [row] = await db
    .select({ draftPlan: save.draftPlan, version: save.version })
    .from(save)
    .where(and(eq(save.id, id), eq(save.userId, auth.user.id)))
    .orderBy(desc(save.updatedAt))
    .limit(1);
  if (!row) return fail(1, "存档不存在", 404);

  return ok({
    draft: row.draftPlan ?? null,
    /** 草稿是否还基于当前版本（版本变过就要重新核对） */
    stale: Boolean(row.draftPlan) && (row.draftPlan as { basedOnSaveVersion?: number }).basedOnSaveVersion !== row.version,
    currentVersion: row.version,
  });
}
