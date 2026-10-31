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

export async function executeUndo(input: ExecuteUndoInput): Promise<ExecuteUndoResult> {
  const row = await getSave(input.userId, input.saveId);
  if (!row) throw new Error("存档不存在");

  const force = Boolean(input.force && (input.userRole ?? "admin") === "admin");
  const argv = force ? ["undo", "--force"] : ["undo"];

  const artifactRef = resolveArtifactExecutionRef(row);
  const fingerprint = payloadFingerprint({ saveId: input.saveId, domain: "undo", force });
  const scopedKey = scopedIdempotencyKey("undo", input.userId, input.saveId, input.idempotencyKey);

  const envelope: ExecutionEnvelope<{ type: "undo"; force: boolean }> = {
    envelopeVersion: "t04-v1",
    source: "ui-undo",
    domain: "undo",
    userId: input.userId,
    userRole: input.userRole ?? "admin",
    saveId: input.saveId,
    actor: {
      kind: (input.userRole ?? "admin") === "admin" ? "system" : "emperor",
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
    if (err instanceof ReadOnlyVersionGateError) return makeReadOnlyVersionGateResponse(err);
    if (err instanceof UndoSourceUnknown) return fail(3, err.message, 200);
    if (err instanceof LegacyUndoKeyConflict) return fail(3, err.message, 409);
    if (err instanceof IdempotencyConflict) return fail(409, err.message, 409);
    if (err instanceof IdempotencyPending) return fail(3, err.message, 409);
    if (err instanceof Error && err.name === "VersionConflict") return fail(3, err.message, 409);
    return failFromError(err, { code: 1, area: "POST /api/saves/:id/undo" });
  }
}
