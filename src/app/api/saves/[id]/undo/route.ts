import { getDb } from "@/db";
import { getSave } from "@/engine-client/saves";
import {
  claimLegacyUndoBoundary,
  completeLegacyUndoBoundary,
  IdempotencyConflict,
  IdempotencyPending,
  LegacyUndoKeyConflict,
  runInSaveTx,
  scopedIdempotencyKey,
  withIdempotencyTx,
} from "@/engine-client/run";
import {
  resolveArtifactExecutionRef,
  type ExecutionEnvelope,
} from "@/engine-client/envelope";
import { UndoSourceUnknown } from "@/lib/org/changes/undo-ledger";
import { apiUser, fail, idempotencyKey, ok, payloadFingerprint } from "@/lib/api";
import { failFromError } from "@/lib/api-error";
import { makeReadOnlyVersionGateResponse, ReadOnlyVersionGateError } from "@/lib/versioning/gate";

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
    const artifactRef = resolveArtifactExecutionRef(row);
    const fingerprint = payloadFingerprint({ saveId: id, domain: "undo", force });
    const scopedKey = scopedIdempotencyKey("undo", auth.user.id, id, key);

    const envelope: ExecutionEnvelope<{ type: "undo"; force: boolean }> = {
      envelopeVersion: "t04-v1",
      source: "ui-undo",
      domain: "undo",
      userId: auth.user.id,
      userRole: auth.user.role,
      saveId: id,
      actor: {
        kind: auth.user.role === "admin" ? "system" : "emperor",
        engineName: null,
        characterId: null,
        appointmentId: null,
        positionId: null,
      },
      action: {
        type: "undo",
        force,
      },
      expectedSaveVersion: null,
      artifactRef,
      rawIdempotencyKey: key,
      scopedKey,
      payloadFingerprint: fingerprint,
    };

    // 幂等记录、世界、台账、备份绑定在**同一个事务**：不能先提交世界再补幂等结果，
    // 否则崩溃后重试会再撤一次。键按 undo 作用域隔离，避免与 edicts/apply 撞键。
    const { replayed, value } = await getDb().transaction(async (tx) => {
      // A-3/A-4：旧版 undo 用原始键存库；升级后用同一个键重试不能再次撤销。
      // 新版先在同一事务里**占据 raw 键**（共享一次性边界），旧版本二进制恢复时
      // 会在同一唯一索引上命中/等待这条镜像行，从而回放或拒办，绝不会两边都执行。
      // 旧记录缺 saveId/domain，无法可靠证明属于本档：命中本用户的旧记录一律 409。
      // 其他用户的 raw 记录不读、不阻断（A-5，CLAUDE 规则 4）。
      const boundary = key === envelope.scopedKey
        ? { claimed: false, blocker: null }
        : await claimLegacyUndoBoundary(tx, auth.user.id, key, envelope.scopedKey);
      if (boundary.blocker) {
        throw new LegacyUndoKeyConflict(boundary.blocker.kind, boundary.blocker.message);
      }
      const outcome = await withIdempotencyTx(
        tx,
        envelope.scopedKey,
        auth.user.id,
        async () => {
          const out = await runInSaveTx(tx, {
            saveId: id,
            userId: auth.user.id,
            argv,
            kind: "admin",
            artifactId: envelope.artifactRef.artifactId,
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
        envelope.payloadFingerprint,
      );
      if (boundary.claimed) {
        // 与 scoped 结果、世界、版本同一事务提交：旧版本二进制回放时读到完成结果。
        await completeLegacyUndoBoundary(tx, auth.user.id, key, envelope.scopedKey, outcome.value);
      }
      return outcome;
    });

    const payload = { ...value, replayed };
    if (value.code === 0) return ok(payload, 0);
    return fail(value.code, (value.stdout || value.stderr).trim().split("\n")[0] ?? "", 200);
  } catch (err) {
    if (err instanceof ReadOnlyVersionGateError) return makeReadOnlyVersionGateResponse(err);
    if (err instanceof UndoSourceUnknown) return fail(3, err.message, 200);
    if (err instanceof LegacyUndoKeyConflict) return fail(3, err.message, 409);
    if (err instanceof IdempotencyConflict) return fail(409, err.message, 409);
    if (err instanceof IdempotencyPending) return fail(3, err.message, 409);
    if (err instanceof Error && err.name === "VersionConflict") return fail(3, err.message, 409);
    return failFromError(err, { code: 1, area: "POST /api/saves/:id/undo" });
  }
}
