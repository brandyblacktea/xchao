/**
 * 撤销成命的核心服务函数（T04/T05；HTTP 契约见 `POST /api/saves/:id/undo`）。
 *
 * 为什么单独成模块：Next 的路由文件（`route.ts`）只允许导出 HTTP 方法与路由段
 * 配置。多导出 `executeUndo` 会让 webpack 构建生成的类型守卫报
 * `Property 'executeUndo' is incompatible with index signature`，整包构建失败。
 * 这里是服务层逻辑，本就不属于路由；路由只保留鉴权、幂等键校验与错误到响应的映射。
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

import { getDb } from "@/db";
import { getSave } from "@/engine-client/saves";
import {
  claimLegacyUndoBoundary,
  completeLegacyUndoBoundary,
  LegacyUndoKeyConflict,
  runInSaveTx,
  scopedIdempotencyKey,
  withIdempotencyTx,
} from "@/engine-client/run";
import {
  resolveArtifactExecutionRef,
  type ExecutionEnvelope,
} from "@/engine-client/envelope";
import { payloadFingerprint } from "@/lib/api";
import {
  assertUnknownUndoHasNoExecutedWorkflows,
  invalidateExecutedWorkflowsTx,
} from "@/lib/workflow/executor";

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

/** 核心撤销服务函数：按「实际恢复备份来源」收回成命。 */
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
