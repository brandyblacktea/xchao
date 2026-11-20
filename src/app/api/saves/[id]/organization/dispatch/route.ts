import { and, eq } from "drizzle-orm";

import { getSave } from "@/engine-client/saves";
import { getDb } from "@/db";
import { save } from "@/db/schema";
import {
  IdempotencyConflict,
  IdempotencyPending,
  scopedIdempotencyKey,
  withIdempotencyTx,
} from "@/engine-client/run";
import { resolveArtifactExecutionRef, type ExecutionEnvelope } from "@/engine-client/envelope";
import {
  dispatchInSaveTx,
  type DispatchContext,
  InvalidSlotError,
  SlotConflictError,
} from "@/engine-client/dispatch";
import { recordPostRollbackTickRunError } from "@/engine-client/tick-run";
import { readOrg } from "@/lib/org/load";
import { replayVerdict } from "@/lib/org/changes/replay-guard";
import { apiUser, fail, idempotencyKey, ok, payloadFingerprint } from "@/lib/api";
import { failFromError } from "@/lib/api-error";
import {
  assertReadOnlyVersionGate,
  makeReadOnlyVersionGateResponse,
  ReadOnlyVersionGateError,
} from "@/lib/versioning/gate";
import { loadFiles } from "@/engine-client/dir";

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

  let body: {
    mode?: unknown;
    slot?: unknown;
    seed?: unknown;
    expectedVersion?: unknown;
    expectedSaveVersion?: unknown;
  };
  try {
    body = (await request.json()) as typeof body;
  } catch {
    return fail(2, "请求体不是合法 JSON", 400);
  }
  const mode = body.mode === "tick" ? "tick" : body.mode === "event" ? "event" : null;
  if (!mode) return fail(2, "mode 只能是 event 或 tick", 400);
  const slot = typeof body.slot === "string" ? body.slot : undefined;
  const seed = typeof body.seed === "number" && Number.isInteger(body.seed) ? body.seed : undefined;
  const expectedVersion = typeof body.expectedVersion === "number"
    ? body.expectedVersion
    : typeof body.expectedSaveVersion === "number"
      ? body.expectedSaveVersion
      : undefined;

  // 派单的组织状态必须先存在
  const org = await readOrg(id, auth.user.id);
  if (!org?.ext) return fail(3, "该存档尚未启用组织扩展，派单需要组织权威", 200);

  const dispatchContext: DispatchContext = {};
  try {
    const scopedKey = scopedIdempotencyKey("dispatch", auth.user.id, id, key);
    const fingerprint = payloadFingerprint({
      saveId: id,
      domain: "dispatch",
      mode,
      slot: slot ?? null,
      seed: seed ?? null,
      expectedSaveVersion: expectedVersion ?? null,
    });

    // 幂等记录与派单写档同一事务：崩溃一起回滚，不留 pending/半份。
    // 锁内先查 withIdempotencyTx 回放，只在新执行时才校验 expectedVersion（修 D-06）
    const { replayed, value } = await getDb().transaction(async (tx) =>
      withIdempotencyTx(
        tx,
        scopedKey,
        auth.user.id,
        async () => {
          const [lockedRow] = await tx
            .select()
            .from(save)
            .where(and(eq(save.id, id), eq(save.userId, auth.user.id)))
            .for("update")
            .limit(1);
          if (!lockedRow) throw new Error("存档不存在：" + id);
          if (expectedVersion !== undefined && lockedRow.version !== expectedVersion) {
            const err = new Error(`版本不匹配：库中 ${lockedRow.version}，请求 ${expectedVersion}`);
            err.name = "VersionConflict";
            throw err;
          }

          // 幂等新执行先锁存档，再从同一事务内读取绑定构造真实制品引用。
          const lockedFiles = await loadFiles(tx, id, ["system/version_binding.json"]);
          assertReadOnlyVersionGate(lockedFiles);
          const artifactRef = resolveArtifactExecutionRef(lockedRow, lockedFiles);
          const envelope: ExecutionEnvelope<{
            type: "org-dispatch";
            mode: "event" | "tick";
            slot?: string;
            seed?: number;
          }> = {
            envelopeVersion: "t04-v1",
            source: "ui-org-dispatch",
            domain: "dispatch",
            userId: auth.user.id,
            userRole: auth.user.role,
            saveId: id,
            actor: {
              kind: "system",
              engineName: null,
              characterId: null,
              appointmentId: null,
              positionId: null,
            },
            action: {
              type: "org-dispatch",
              mode,
              ...(slot ? { slot } : {}),
              ...(seed !== undefined ? { seed } : {}),
            },
            expectedSaveVersion: expectedVersion ?? null,
            artifactRef,
            rawIdempotencyKey: key,
            scopedKey,
            payloadFingerprint: fingerprint,
          };

          return dispatchInSaveTx(tx, {
            saveId: id,
            userId: auth.user.id,
            mode,
            slot,
            seed,
            expectedVersion,
            idempotencyKey: scopedKey,
            context: dispatchContext,
            artifactId: envelope.artifactRef.artifactId,
          }, lockedRow);
        },
        fingerprint,
        key,
      ),
    );

    const payload = { ...value, replayed };
    if (value.code !== 0) {
      return fail(value.code, (value.stdout || value.stderr).trim().split("\n")[0] ?? "引擎拒绝", 200);
    }

    // ── 撤销后的回放不能宣称「仍投出去了」（复验 B3） ──
    // 判据见 `receipt.ts`：世界状态前后摘要 + 回合 + 组织锚点。
    // 单看组织锚点不够——派单**不改 org_ext**，撤销之后摘要一字不变，
    // 原实现因此照样回 `persisted=true`。
    // 与 apply 同一条纪律：**不重新派单**（不重掷、不重复投递、不重复扣款），
    // 只把回执标为历史，让调用方知道要重新核对。
    if (replayed) {
      const voided = await replayVerdict(id, auth.user.id, value as never);
      if (voided) return ok(voided);
    }

    return ok(payload);
  } catch (err) {
    if (err instanceof ReadOnlyVersionGateError) return makeReadOnlyVersionGateResponse(err);
    if (err instanceof IdempotencyConflict) return fail(409, err.message, 409);
    if (err instanceof IdempotencyPending) return fail(3, err.message, 409);
    if (err instanceof SlotConflictError) return fail(409, err.message, 409);
    if (err instanceof InvalidSlotError) return fail(2, err.message, 400);
    if (err instanceof Error && err.name === "VersionConflict") return fail(409, err.message, 409);
    if (mode === "tick" && dispatchContext.resolvedSlot && dispatchContext.slotAcquired) {
      try {
        await recordPostRollbackTickRunError(
          getDb(),
          id,
          dispatchContext.resolvedSlot,
          crypto.randomUUID(),
          (err as Error).message,
        );
      } catch {
        // 记录小事务失败不覆盖原异常
      }
    }
    return failFromError(err, { code: 1, area: "POST /api/saves/:id/organization/dispatch" });
  }
}
