import { getSave } from "@/engine-client/saves";
import { getDb } from "@/db";
import { save as saveTable } from "@/db/schema";
import { and, eq } from "drizzle-orm";
import {
  IdempotencyConflict,
  IdempotencyPending,
  scopedIdempotencyKey,
  withIdempotencyTx,
} from "@/engine-client/run";
import { dispatchInSaveTx } from "@/engine-client/dispatch";
import { readOrg } from "@/lib/org/load";
import { sameAnchor, orgAnchor } from "@/lib/org/changes/anchor";
import { loadDir } from "@/engine-client/dir";
import { apiUser, fail, idempotencyKey, ok, payloadFingerprint } from "@/lib/api";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * POST /api/saves/:id/organization/dispatch —— 真事件派单（P1b-2 工单 §7）。
 *
 * 两件事合成一次请求，因为它们在同一个事务里：
 * 1. 让引擎真产生一个事件（`event` 掷一次；`tick` 推一旬）；
 * 2. 把事件按**当前组织状态**解析到人，写进 `inbox/<姓名>.jsonl`。
 *
 * 与引擎自己投递的区别，正是本期要补的缺口：
 * - 引擎 `auto.route` 的 `_holder` 按**职务名**在全表找人（同名岗位取第一个）；
 * - 这里按 **组织 ID → 岗位 ID → 当前有效任职者**，同名岗位跨组织绝不串人，
 *   同一人兼任多职只收一次。
 *
 * 只接受 `event` / `tick` 两种模式，不接受任意 argv（工单 §4）。
 */
export async function POST(request: Request, { params }: { params: Promise<{ id: string }> }) {
  const auth = await apiUser();
  if ("response" in auth) return auth.response;

  const { id } = await params;
  const row = await getSave(auth.user.id, id);
  if (!row) return fail(1, "存档不存在", 404);

  const key = idempotencyKey(request);
  if (!key) return fail(2, "写接口必须带 Idempotency-Key", 400);

  let body: { mode?: unknown; slot?: unknown; seed?: unknown };
  try {
    body = (await request.json()) as typeof body;
  } catch {
    return fail(2, "请求体不是合法 JSON", 400);
  }
  const mode = body.mode === "tick" ? "tick" : body.mode === "event" ? "event" : null;
  if (!mode) return fail(2, "mode 只能是 event 或 tick", 400);
  const slot = typeof body.slot === "string" ? body.slot : undefined;
  if (mode === "tick" && !slot) return fail(2, "tick 须给 slot（YYYY-MM-DD，或 slots 节律的 YYYY-MM-DD@早）", 400);
  const seed = typeof body.seed === "number" && Number.isInteger(body.seed) ? body.seed : undefined;

  // 派单的组织状态必须先存在
  const org = await readOrg(id, auth.user.id);
  if (!org?.ext) return fail(3, "该存档尚未启用组织扩展，派单需要组织权威", 200);

  try {
    const fingerprint = payloadFingerprint({
      saveId: id,
      domain: "dispatch",
      mode,
      slot: slot ?? null,
      seed: seed ?? null,
      // **不包含 `row.version`**：它由服务端在每次调用时读取，重试时必然已经变了，
      // 把它算进指纹会让「同键同载荷重试」被判成「异载荷」——那正是幂等要避免的。
      // 版本冲突由 `dispatchInSaveTx` 自己的 expectedVersion 校验负责，不靠指纹。
    });
    // 幂等记录与派单写档同一事务：崩溃一起回滚，不留 pending/半份。
    const { replayed, value } = await getDb().transaction(async (tx) =>
      withIdempotencyTx(
        tx,
        scopedIdempotencyKey("dispatch", auth.user.id, id, key),
        auth.user.id,
        async () =>
          dispatchInSaveTx(tx, {
            saveId: id,
            userId: auth.user.id,
            mode,
            slot,
            seed,
            expectedVersion: row.version,
          }),
        fingerprint,
      ),
    );

    const payload = { ...value, replayed };
    if (value.code !== 0) {
      return fail(value.code, (value.stdout || value.stderr).trim().split("\n")[0] ?? "引擎拒绝", 200);
    }

    // ── R4：撤销后的回放不能宣称「仍投出去了」 ──
    // 判据是组织锚点（`org_ext` 摘要 + 版本），不是 save.version——
    // 后者会被任何无关动作推进，只比它会把正常回放误报成失效。
    // 与 apply 路由同一条纪律：**不重新派单**，只把回执标为历史。
    const replay = value as unknown as { org_anchor?: { orgRevision: number | null; digest: string } } & Record<string, unknown>;
    if (replayed && replay.org_anchor) {
      const [now] = await getDb()
        .select()
        .from(saveTable)
        .where(and(eq(saveTable.id, id), eq(saveTable.userId, auth.user.id)))
        .limit(1);
      const dir = await loadDir(getDb(), id);
      const currentWorld = dir["world.json"]
        ? (JSON.parse(dir["world.json"].toString("utf8")) as Record<string, any>)
        : null;
      const nowAnchor = orgAnchor(currentWorld);
      if (!sameAnchor(replay.org_anchor, nowAnchor)) {
        return ok({
          ...payload,
          voided: true,
          voidedReason:
            "这次派单时的组织状态已被撤销或取代；该回执只作历史记录，不代表当前组织仍能收到同样的单。请重新核对后再提交（换新幂等键）。",
          currentOrgRevision: nowAnchor.orgRevision,
          currentSaveVersion: now?.version ?? null,
        });
      }
    }

    return ok(payload);
  } catch (err) {
    if (err instanceof IdempotencyConflict) return fail(409, err.message, 409);
    if (err instanceof IdempotencyPending) return fail(3, err.message, 409);
    if (err instanceof Error && err.name === "VersionConflict") return fail(409, err.message, 409);
    return fail(1, err instanceof Error ? err.message : String(err));
  }
}
