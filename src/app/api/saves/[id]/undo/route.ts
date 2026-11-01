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
import {
  assertUnknownUndoHasNoExecutedWorkflows,
  invalidateExecutedWorkflowsTx,
  UndoExecutedWorkflowUnknownSource,
} from "@/lib/workflow/executor";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export interface ExecuteUndoInput {
  userId: string;
  userRole?: "admin" | "player";
  saveId: string;
  idempotencyKey: string;
  force?: boolean;
}

export interface ExecuteUndoResult {
  code: number;
  stdout: string;
  stderr: string;
  version: number;
  persisted: boolean;
  ms: number;
  replayed: boolean;
}

/**
 * 核心撤销服务函数：按「实际恢复备份来源」收回成命。
 *
 * 撤销走引擎自己的 `undo`（它从 `backups/` 里回退，那是整目录快照的一部分），
 * 不在 Node 层另建一套回滚逻辑——两套真相迟早对不上。
 *
 * `force` 只有管理员能带：自动推进开着时，最近一步是空旬的话引擎会以 3 拒办
 * （「天时已过，空旬不可收回」），`--force` 才连空旬一并撤回（SPEC §7.2）。
 * userRole 缺省为 "player"（安全最小权限原则，避免无显式传角色时越权绕过）。
 *
 * 旧版 undo 的原始键记录（A-3）与跨版本发布交错边界（A-4）：
 * - 单事务内先通过 claimLegacyUndoBoundary 占据 raw 键（写入 pending 镜像行）；
 * - 拦截旧版 pending/已完成记录，防止双撤；
 * - 成功执行后在同一事务内 completeLegacyUndoBoundary 写回结果；
 * - 单事务原子性：占据 raw 键、scoped 幂等锁、save 行锁、按需读取、版本门禁、
 *   引擎执行、writeDirDelta、台账作废与 raw 镜像写回全部收敛在同一个数据库事务内。
 *   任何异常完整回滚，绝不留下 pending 镜像或半份写入。
 */
export async function executeUndo(input: ExecuteUndoInput): Promise<ExecuteUndoResult> {
  const row = await getSave(input.userId, input.saveId);
  if (!row) throw new Error("存档不存在");

  const effectiveRole = input.userRole ?? "player";
  const force = Boolean(input.force && effectiveRole === "admin");
  const argv = force ? ["undo", "--force"] : ["undo"];

  const artifactRef = resolveArtifactExecutionRef(row);
  const fingerprint = payloadFingerprint({ saveId: input.saveId, domain: "undo", force });
  const scopedKey = scopedIdempotencyKey("undo", input.userId, input.saveId, input.idempotencyKey);

  const envelope: ExecutionEnvelope<{ type: "undo"; force: boolean }> = {
    envelopeVersion: "t04-v1",
    source: "ui-undo",
    domain: "undo",
    userId: input.userId,
    userRole: effectiveRole,
    saveId: input.saveId,
    actor: {
      kind: effectiveRole === "admin" ? "system" : "emperor",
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
    rawIdempotencyKey: input.idempotencyKey,
    scopedKey,
    payloadFingerprint: fingerprint,
  };

  const { replayed, value } = await getDb().transaction(async (tx) => {
    const boundary = input.idempotencyKey === envelope.scopedKey
      ? { claimed: false, blocker: null }
      : await claimLegacyUndoBoundary(tx, input.userId, input.idempotencyKey, envelope.scopedKey);
    if (boundary.blocker) {
      throw new LegacyUndoKeyConflict(boundary.blocker.kind, boundary.blocker.message);
    }
    const outcome = await withIdempotencyTx(
      tx,
      envelope.scopedKey,
      input.userId,
      async () => {
        const out = await runInSaveTx(tx, {
          saveId: input.saveId,
          userId: input.userId,
          argv,
          kind: "admin",
          artifactId: envelope.artifactRef.artifactId,
          undoPreflight: async (ctx) => {
            await assertUnknownUndoHasNoExecutedWorkflows(tx, ctx);
          },
        });
        if (out.persisted && out.restoredSourceVersion != null) {
          await invalidateExecutedWorkflowsTx(tx, input.saveId, input.userId, out.restoredSourceVersion);
        }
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
      await completeLegacyUndoBoundary(tx, input.userId, input.idempotencyKey, envelope.scopedKey, outcome.value);
    }
    return outcome;
  });

  return { ...value, replayed };
}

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

  try {
    const value = await executeUndo({
      userId: auth.user.id,
      userRole: auth.user.role,
      saveId: id,
      idempotencyKey: key,
      force: body.force,
    });
    if (value.code === 0) return ok(value, 0);
    return fail(value.code, (value.stdout || value.stderr).trim().split("\n")[0] ?? "", 200);
  } catch (err) {
    if (err instanceof UndoExecutedWorkflowUnknownSource) {
      return fail(3, err.message, 409, { errorCode: err.code });
    }
    if (err instanceof ReadOnlyVersionGateError) return makeReadOnlyVersionGateResponse(err);
    if (err instanceof UndoSourceUnknown) return fail(3, err.message, 200);
    if (err instanceof LegacyUndoKeyConflict) return fail(3, err.message, 409);
    if (err instanceof IdempotencyConflict) return fail(409, err.message, 409);
    if (err instanceof IdempotencyPending) return fail(3, err.message, 409);
    if (err instanceof Error && err.name === "VersionConflict") return fail(3, err.message, 409);
    return failFromError(err, { code: 1, area: "POST /api/saves/:id/undo" });
  }
}
