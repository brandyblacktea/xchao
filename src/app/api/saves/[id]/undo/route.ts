import { getDb } from "@/db";
import { getSave } from "@/engine-client/saves";
import {
  IdempotencyConflict,
  IdempotencyPending,
  LegacyUndoKeyConflict,
  legacyUndoKeyBlocker,
  runInSaveTx,
  scopedIdempotencyKey,
  withIdempotencyTx,
} from "@/engine-client/run";
import { UndoSourceUnknown } from "@/lib/org/changes/undo-ledger";
import { apiUser, fail, idempotencyKey, ok, payloadFingerprint } from "@/lib/api";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * POST /api/saves/:id/undo：收回成命。
 *
 * 撤销走引擎自己的 `undo`（它从 `backups/` 里回退，那是整目录快照的一部分），
 * 不在 Node 层另建一套回滚逻辑——两套真相迟早对不上。
 *
 * `force` 只有管理员能带：自动推进开着时，最近一步是空旬的话引擎会以 3 拒办
 * （「天时已过，空旬不可收回」），`--force` 才连空旬一并撤回（SPEC §7.2）。
 */
export async function POST(request: Request, { params }: { params: Promise<{ id: string }> }) {
  const auth = await apiUser();
  if ("response" in auth) return auth.response;

  const { id } = await params;
  const row = await getSave(auth.user.id, id);
  if (!row) return fail(1, "存档不存在", 404);

  const key = idempotencyKey(request);
  if (!key) return fail(2, "写接口必须带 Idempotency-Key", 400);

  let body: { force?: boolean } = {};
  try {
    body = (await request.json().catch(() => ({}))) as { force?: boolean };
  } catch {
    body = {};
  }

  const force = Boolean(body.force && auth.user.role === "admin");
  const argv = force ? ["undo", "--force"] : ["undo"];

  try {
    // 幂等记录、世界、台账、备份绑定在**同一个事务**：不能先提交世界再补幂等结果，
    // 否则崩溃后重试会再撤一次。键按 undo 作用域隔离，避免与 edicts/apply 撞键。
    const fingerprint = payloadFingerprint({ saveId: id, domain: "undo", force });
    const scopedKey = scopedIdempotencyKey("undo", auth.user.id, id, key);
    const { replayed, value } = await getDb().transaction(async (tx) => {
      // A-3：旧版 undo 用原始键存库；升级后用同一个键重试不能再次撤销。
      // 旧记录缺 saveId/domain，无法可靠证明属于本档，因此只在同一事务里做
      // 只读预检：找到旧原始键就明确拒办，绝不调用引擎、不创建 scoped pending。
      if (key !== scopedKey) {
        const blocker = await legacyUndoKeyBlocker(tx, auth.user.id, key);
        if (blocker) throw new LegacyUndoKeyConflict(blocker.kind, blocker.message);
      }
      return withIdempotencyTx(
        tx,
        scopedKey,
        auth.user.id,
        async () => {
          const out = await runInSaveTx(tx, {
            saveId: id,
            userId: auth.user.id,
            argv,
            kind: "admin",
          });
          return {
            code: out.code,
            stdout: out.stdout,
            stderr: out.stderr,
            version: out.version,
            persisted: out.persisted,
            ms: out.ms,
          };
        },
        fingerprint,
      );
    });

    const payload = { ...value, replayed };
    if (value.code === 0) return ok(payload, 0);
    return fail(value.code, (value.stdout || value.stderr).trim().split("\n")[0] ?? "", 200);
  } catch (err) {
    if (err instanceof UndoSourceUnknown) return fail(3, err.message, 200);
    if (err instanceof LegacyUndoKeyConflict) return fail(3, err.message, 409);
    if (err instanceof IdempotencyConflict) return fail(409, err.message, 409);
    if (err instanceof IdempotencyPending) return fail(3, err.message, 409);
    if (err instanceof Error && err.name === "VersionConflict") return fail(3, err.message, 409);
    return fail(1, err instanceof Error ? err.message : String(err));
  }
}
