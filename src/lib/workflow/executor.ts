/**
 * T07 第二切片：已批准治理工作流的执行与撤销服务。
 * 遵循 spec/执行契约_T07第二切片_批准后执行与撤销_2026-10-31.md。
 *
 * 核心契约：
 * 1. 唯一写路径：旨意类调 submitEdict(tx)，组织类调 applyOrganizationTx(tx)，不另建写回通道。
 * 2. 严格锁序：
 *    ① withIdempotencyTx（领取幂等键）
 *    ② SELECT save FOR UPDATE
 *    ③ SELECT governance_workflow FOR UPDATE
 *    ④ submitEdict(tx) 或 applyOrganizationTx(tx)
 *    ⑤ UPDATE governance_workflow SET executed_version/executed_ledger_key，提交
 * 3. 幂等键与指纹：wf:${workflowId}:r${revision}，域沿用 edicts / apply；撤销后同键回放不得洗白（409 EXECUTION_REVOKED）。
 * 4. 前置 fail-closed：缺批准快照 / 载荷指纹不符 / 组织 revision 变化同事务退回 awaiting_review 并清空三项快照，提交后映射 409。
 * 5. 结果只认 out.persisted === true；persisted=false 抛 ExecutionNotPersisted 完整回滚。
 * 6. 撤销：来源已知按 sourceVersion 在原事务内把受影响已执行工作流置为 voided；来源未知且存在未作废已执行工作流时在 save 锁内、引擎前 409 拒绝零写。
 */

import { and, eq, gte, isNotNull, ne, sql } from "drizzle-orm";
import { getDb } from "@/db";
import { governanceWorkflow, save as saveTable, type GovernanceWorkflowRow } from "@/db/schema";
import { submitEdict } from "@/ai/edict";
import { applyOrganizationTx } from "@/lib/org/changes/apply-service";
import {
  IdempotencyConflict,
  IdempotencyPending,
  scopedIdempotencyKey,
  withIdempotencyTx,
  type IdempotencyDomain,
  type UndoPreflightContext,
} from "@/engine-client/run";
import { loadFiles, type Tx } from "@/engine-client/dir";
import {
  parseActArgvStrict,
  parseOpenArgvStrict,
  validateEdictArgv,
} from "@/engine-client/argv-whitelist";
import { findOrgModuleByVerb } from "@/lib/org-ops/registry";
import { payloadFingerprint } from "@/lib/api";
import { PlayerFacingError } from "@/lib/api-error";
import { ledgerKey } from "@/lib/org/changes/undo-ledger";
import type { ChangeOp } from "@/lib/org/changes/classify";
import {
  isUuid,
  RevisionConflictError,
  WorkflowError,
  WorkflowNotFoundError,
  WorkflowValidationError,
} from "@/lib/workflow/draft";
import { assertLegacyExecutorRoute, RouteProtocolError } from "@/lib/workflow/legacy-route-guard";

// ── 错误类定义 ────────────────────────────────────────────────────────

export class InvalidWorkflowStateError extends WorkflowError {
  readonly errorCode = "INVALID_STATE";
  constructor(message = "工作流状态非 approved，不可执行") {
    super(message, 2, 409, { errorCode: "INVALID_STATE" });
    this.name = "InvalidWorkflowStateError";
  }
}

export class ExecutionNotPersisted extends WorkflowError {
  readonly errorCode = "EXECUTION_NOT_PERSISTED";
  constructor(readonly engineCode: number, message = "执行未持久化写回") {
    super(message, 4, 409, { errorCode: "EXECUTION_NOT_PERSISTED", engineCode });
    this.name = "ExecutionNotPersisted";
  }
}

export class ExecutionRevokedError extends WorkflowError {
  readonly errorCode = "EXECUTION_REVOKED";
  constructor(message = "该事项执行已被撤销，不可再次回放") {
    super(message, 3, 409, { errorCode: "EXECUTION_REVOKED" });
    this.name = "ExecutionRevokedError";
  }
}

export class UndoExecutedWorkflowUnknownSource extends Error {
  readonly code = "LEGACY_UNDO_SOURCE_UNKNOWN_WITH_EXECUTED_WORKFLOW";
  readonly httpStatus = 409;
  constructor(readonly dependencyCount: number) {
    super(
      "此步会退回到无法核对来源的旧存档，与已执行的治理事项冲突；" +
      "本次撤销未执行，世界、备份、台账与治理记录均未改动。",
    );
    this.name = "UndoExecutedWorkflowUnknownSource";
  }
}

// ── 撤销相关辅助函数 ──────────────────────────────────────────────────

/**
 * 撤销前置检查（Contract §5）：
 * 仅当存在备份消费（ctx.restorePath != null）但来源未知（ctx.sourceVersion == null）时，
 * 检查是否存在未作废（status <> 'voided'）的已执行（executed_version IS NOT NULL）工作流；
 * 若存在则在 save 锁内、引擎调用前抛错拒绝，实现零副作用完整回滚。
 */
export async function assertUnknownUndoHasNoExecutedWorkflows(
  tx: Tx,
  ctx: UndoPreflightContext,
): Promise<void> {
  if (ctx.restorePath != null && ctx.sourceVersion == null) {
    const rows = await tx
      .select({ id: governanceWorkflow.id })
      .from(governanceWorkflow)
      .where(
        and(
          eq(governanceWorkflow.saveId, ctx.saveId),
          eq(governanceWorkflow.userId, ctx.userId),
          isNotNull(governanceWorkflow.executedVersion),
          ne(governanceWorkflow.status, "voided"),
        ),
      );
    if (rows.length > 0) {
      throw new UndoExecutedWorkflowUnknownSource(rows.length);
    }
  }
}

/**
 * 撤销失效函数（Contract §5）：
 * 来源已知时，在原撤销事务内把 executed_version >= sourceVersion 且 status <> 'voided' 的工作流置为 voided。
 */
export async function invalidateExecutedWorkflowsTx(
  tx: Tx,
  saveId: string,
  userId: string,
  sourceVersion: number,
): Promise<number> {
  const updated = await tx
    .update(governanceWorkflow)
    .set({
      status: "voided",
      updatedAt: sql`now()`,
    })
    .where(
      and(
        eq(governanceWorkflow.saveId, saveId),
        eq(governanceWorkflow.userId, userId),
        isNotNull(governanceWorkflow.executedVersion),
        gte(governanceWorkflow.executedVersion, sourceVersion),
        ne(governanceWorkflow.status, "voided"),
      ),
    )
    .returning();
  return updated.length;
}

// ── 执行服务 ─────────────────────────────────────────────────────────

function extractAndValidateEdictArgv(actionPayload: unknown): string[] {
  if (!actionPayload || typeof actionPayload !== "object") {
    throw new PlayerFacingError("缺少可执行的命令");
  }
  const payload = actionPayload as Record<string, unknown>;
  const rawArgv = payload.argv;
  if (!Array.isArray(rawArgv) || rawArgv.length === 0) {
    throw new PlayerFacingError("缺少可执行的命令");
  }
  for (const item of rawArgv) {
    if (typeof item !== "string" || item.trim().length === 0) {
      throw new PlayerFacingError("命令参数必须为非空字符串");
    }
  }
  const argv = rawArgv.map((s) => String(s).trim());
  // R11 防御纵深：批准前的构建器已用 parseActArgvStrict 拒绝重复/畸形旗标；
  // 执行前（锁内、引擎前）再严格解析一次，并统一把 canonical argv 交给引擎。
  // 这样即使库里有绕过构建器的旧行（或批准后被篡改），也不会出现
  // 「预览/确认解释的是第一个值、真实 argparse 用的是最后一个值」的分歧。
  if (argv[0] === "act") {
    return parseActArgvStrict(argv).argv;
  }
  if (argv[0] === "open") {
    return parseOpenArgvStrict(argv).argv;
  }
  const headVerb = argv[0];
  const orgMod = headVerb ? findOrgModuleByVerb(headVerb) : undefined;
  if (orgMod) {
    if (orgMod.parseArgvStrict) {
      return orgMod.parseArgvStrict(argv).canonicalArgv;
    }
    return argv;
  }
  // 非 act/open/org 子命令（roster/policy）保持既有白名单校验。
  validateEdictArgv(argv);
  return argv;
}

/** 组织写路径既有默认经手人（与 applyOrganizationTx 未显式给 actor 时的默认值一致）。 */
const DEFAULT_APPLY_ACTOR = "沈清漪";

/**
 * 执行类型判定（Contract §3，与执行器既有判定一致）：
 * `intent_type === "org_change"` 或 `action_payload.ops` 为非空数组 → apply，否则 edict。
 */
function deriveExecutionKind(
  intentType: string | null | undefined,
  actionPayload: unknown,
): "edict" | "apply" {
  const payload = (actionPayload ?? {}) as Record<string, unknown>;
  const isOrg =
    intentType === "org_change" ||
    (Array.isArray(payload.ops) && payload.ops.length > 0);
  return isOrg ? "apply" : "edict";
}

/**
 * R4：确定性派生「有效经手人」（Contract §3）。统一 `trim`，空串视为未提供。
 *
 * - edict：固定 `null`——旨意类没有经手官员，请求体 `actor` 不参与指纹；
 * - apply：`trim(action_payload.actor)` 优先；为空则 `trim(请求体 actor)`；
 *   仍为空取组织写路径既有默认经手人 `"沈清漪"`。
 *
 * 该值**同时**用于执行幂等指纹与 `applyOrganizationTx(..., { actor })`，
 * 两处不得各算一套（否则指纹绑定的经手人与实际经手人可能不一致）。
 */
function deriveEffectiveActor(
  kind: "edict" | "apply",
  actionPayload: unknown,
  requestActor: string | undefined,
): string | null {
  if (kind === "edict") return null;
  const payload = (actionPayload ?? {}) as Record<string, unknown>;
  const payloadActor = typeof payload.actor === "string" ? payload.actor.trim() : "";
  if (payloadActor.length > 0) return payloadActor;
  const trimmedRequestActor = typeof requestActor === "string" ? requestActor.trim() : "";
  if (trimmedRequestActor.length > 0) return trimmedRequestActor;
  return DEFAULT_APPLY_ACTOR;
}

export interface ExecuteApprovedWorkflowInput {
  userId: string;
  userRole?: "admin" | "player";
  saveId: string;
  workflowId: string;
  expectedRevision?: number;
  actor?: string;
}

export type ExecuteApprovedWorkflowResult =
  | {
      ok: true;
      replayed: boolean;
      workflow: GovernanceWorkflowRow;
      execution: {
        code: number;
        persisted: boolean;
        version: number;
        ledgerVersion?: number;
        [key: string]: unknown;
      };
    }
  | {
      ok: false;
      httpStatus: 409;
      errorCode: string;
      status: "awaiting_review";
      message: string;
    };

/**
 * 执行已批准的治理工作流（Contract §1~§4）。
 */
export async function executeApprovedWorkflow(
  input: ExecuteApprovedWorkflowInput,
): Promise<ExecuteApprovedWorkflowResult> {
  const { userId, saveId, workflowId } = input;
  const userRole = input.userRole ?? "player";

  if (!isUuid(saveId) || !isUuid(workflowId) || !isUuid(userId)) {
    throw new WorkflowNotFoundError();
  }

  // 锁外预查工作流当前状态与类型，推导幂等键与指纹参数
  const [wfPre] = await getDb()
    .select()
    .from(governanceWorkflow)
    .where(
      and(
        eq(governanceWorkflow.id, workflowId),
        eq(governanceWorkflow.saveId, saveId),
        eq(governanceWorkflow.userId, userId),
      ),
    )
    .limit(1);

  if (!wfPre) {
    throw new WorkflowNotFoundError();
  }

  assertLegacyExecutorRoute(wfPre);

  if (typeof input.expectedRevision === "number" && wfPre.revision !== input.expectedRevision) {
    throw new RevisionConflictError();
  }

  const revision = wfPre.revision;
  const actionPayload = (wfPre.actionPayload ?? {}) as Record<string, any>;
  const kind = deriveExecutionKind(wfPre.intentType, actionPayload);
  // R4：锁外算一次有效经手人，用于幂等指纹；锁内按锁内载荷复算并核对（见下）
  const effectiveActor = deriveEffectiveActor(kind, actionPayload, input.actor);

  const domain: IdempotencyDomain = kind === "edict" ? "edicts" : "apply";
  const rawKey = `wf:${workflowId}:r${revision}`;
  const scopedKey = scopedIdempotencyKey(domain, userId, saveId, rawKey);
  const fp = payloadFingerprint({
    saveId,
    workflowId,
    revision,
    approved_payload_fp: wfPre.approvedPayloadFp,
    approved_org_revision: wfPre.approvedOrgRevision,
    // R4：指纹绑定实际有效经手人（edict 恒 null；apply 为 deriveEffectiveActor 的结果）
    effective_actor: effectiveActor,
  });

  return await getDb().transaction(async (tx) => {
    // ① withIdempotencyTx：领取幂等键（INSERT pending / 同键回放）
    const outcome = await withIdempotencyTx(
      tx,
      scopedKey,
      userId,
      async () => {
        // ② SELECT save FOR UPDATE
        const [saveRow] = await tx
          .select()
          .from(saveTable)
          .where(and(eq(saveTable.id, saveId), eq(saveTable.userId, userId)))
          .for("update")
          .limit(1);
        if (!saveRow) throw new WorkflowNotFoundError("存档不存在");

        // ③ SELECT governance_workflow FOR UPDATE
        const [wf] = await tx
          .select()
          .from(governanceWorkflow)
          .where(
            and(
              eq(governanceWorkflow.id, workflowId),
              eq(governanceWorkflow.saveId, saveId),
              eq(governanceWorkflow.userId, userId),
            ),
          )
          .for("update")
          .limit(1);
        if (!wf) throw new WorkflowNotFoundError("工作流草稿不存在");

        assertLegacyExecutorRoute(wf);

        // 校验 1: wf.status === "approved"；且未执行；否则 409 INVALID_STATE
        if (wf.status !== "approved") {
          throw new InvalidWorkflowStateError(`工作流状态为 ${wf.status}，非 approved 不可执行`);
        }
        if (wf.executedVersion != null) {
          throw new InvalidWorkflowStateError(`工作流（${wf.id}）已于版本 ${wf.executedVersion} 执行，不可重复执行`);
        }

        // R2: 锁内核对版本与类型绑定，防止并发草稿修改并重新批准绕过载荷检查
        if (typeof input.expectedRevision === "number" && wf.revision !== input.expectedRevision) {
          throw new RevisionConflictError(`工作流版本冲突（期望 ${input.expectedRevision}，实际 ${wf.revision}）`);
        }
        if (wf.revision !== revision) {
          throw new RevisionConflictError(`工作流版本已变更（请求执行时为 r${revision}，当前锁内为 r${wf.revision}）`);
        }
        const lockedKind = deriveExecutionKind(wf.intentType, wf.actionPayload);
        if (lockedKind !== kind) {
          throw new RevisionConflictError(`工作流执行类型已变更（期望 ${kind}，实际 ${lockedKind}）`);
        }
        // R4: 锁内按锁内载荷复算有效经手人，必须与锁外指纹所用值一致；变化即冲突、零写
        const lockedEffectiveActor = deriveEffectiveActor(lockedKind, wf.actionPayload, input.actor);
        if (lockedEffectiveActor !== effectiveActor) {
          throw new RevisionConflictError(
            `工作流有效经手人已变更（请求执行时为 ${effectiveActor ?? "null"}，锁内为 ${lockedEffectiveActor ?? "null"}）`,
          );
        }

        // fail-closed 退出助手：同事务退回 awaiting_review、清空三项批准快照、正常提交返回 409
        const retireToReview = async (errorCode: string, message: string) => {
          await tx
            .update(governanceWorkflow)
            .set({
              status: "awaiting_review",
              revision: wf.revision + 1,
              approvedPayloadFp: null,
              approvedOrgRevision: null,
              approvedBy: null,
              updatedAt: sql`now()`,
            })
            .where(eq(governanceWorkflow.id, wf.id));

          return {
            ok: false as const,
            httpStatus: 409 as const,
            errorCode,
            status: "awaiting_review" as const,
            message,
          };
        };

        // 校验 2: wf.approved_payload_fp、wf.approved_org_revision、wf.approved_by 均非空
        if (
          !wf.approvedPayloadFp ||
          wf.approvedOrgRevision == null ||
          !wf.approvedBy
        ) {
          return await retireToReview(
            "APPROVAL_SNAPSHOT_MISSING",
            "工作流批准快照缺失（approved_payload_fp / approved_org_revision / approved_by 缺项），已退回御览",
          );
        }

        // 校验 3: 由 wf.oracle_text / wf.action_payload 复算指纹，必须等于 wf.approved_payload_fp
        const recalculatedFp = payloadFingerprint({
          oracleText: wf.oracleText,
          actionPayload: wf.actionPayload,
        });
        if (recalculatedFp !== wf.approvedPayloadFp) {
          return await retireToReview(
            "PAYLOAD_FINGERPRINT_MISMATCH",
            "工作流载荷与批准时快照指纹不符，已退回御览",
          );
        }

        // 校验 4: 读当前 world.org_ext.revision 与 wf.approved_org_revision 比较
        const files = await loadFiles(tx, saveId, ["world.json"]);
        let currentOrgRev = 0;
        if (files["world.json"]) {
          try {
            const w = JSON.parse(files["world.json"].toString("utf8")) as Record<string, any>;
            currentOrgRev = w.org_ext?.revision ?? 0;
          } catch {
            currentOrgRev = 0;
          }
        }
        if (currentOrgRev !== wf.approvedOrgRevision) {
          return await retireToReview(
            "ORG_REVISION_CHANGED",
            `组织版本已变（当前 ${currentOrgRev}，批准时 ${wf.approvedOrgRevision}），已退回御览`,
          );
        }

        // ④ 调用写路径：submitEdict 或 applyOrganizationTx
        let execOut: {
          code: number;
          persisted: boolean;
          version: number;
          ledgerVersion?: number;
          [key: string]: unknown;
        };

        if (kind === "edict") {
          const payload = (wf.actionPayload ?? {}) as Record<string, any>;
          // R1: 锁内严格校验 argv 类型与白名单，杜绝任何绕过
          const argv = extractAndValidateEdictArgv(payload);
          const note = typeof payload.note === "string" ? payload.note : wf.oracleText;
          const edictResult = await submitEdict(userId, saveId, {
            argv,
            note,
            tx,
            idempotencyKey: scopedKey,
          });
          execOut = edictResult;
        } else {
          const payload = (wf.actionPayload ?? {}) as Record<string, any>;
          const ops = (payload.ops ?? []) as ChangeOp[];
          // R4：把与指纹同一个有效经手人传给组织写路径，不得再让 apply 内部另取默认
          // （否则指纹绑定的与实际落账的经手人可能不一致）。
          const applyResult = await applyOrganizationTx(tx, {
            userId,
            userRole,
            saveId,
            ops,
            expectedSaveVersion: null,
            expectedOrgRevision: wf.approvedOrgRevision,
            actor: effectiveActor,
            rawIdempotencyKey: scopedKey,
          });
          execOut = applyResult;
        }

        // 判定 persisted: 只认 out.persisted === true
        if (!execOut.persisted) {
          throw new ExecutionNotPersisted(
            execOut.code,
            (execOut.report as string) || (execOut.stderr as string) || "执行未持久化写回",
          );
        }

        // 待廷议 / 待票拟说明（在响应与起居注中体现，不加迁移）
        let pendingNotice: string | undefined;
        const resObj = (execOut.res ?? {}) as Record<string, any>;
        const openMode = resObj["开放"]?.["方式"];
        const pendingDecisions = Array.isArray(resObj["待圣裁"]) ? resObj["待圣裁"] : [];
        if (
          openMode === "廷议" ||
          pendingDecisions.some((s: unknown) => typeof s === "string" && s.includes("廷议"))
        ) {
          pendingNotice = "待廷议";
        } else if (
          openMode === "票拟" ||
          execOut.code === 5 ||
          resObj["状态"] === "待票拟" ||
          pendingDecisions.some((s: unknown) => typeof s === "string" && s.includes("票拟"))
        ) {
          pendingNotice = "待票拟";
        }
        if (pendingNotice) {
          (execOut as any).pendingNotice = pendingNotice;
        }

        // ⑤ 同事务写 executed_version / executed_ledger_key，提交
        const lKey = ledgerKey(saveId, execOut.version);
        const [updatedWf] = await tx
          .update(governanceWorkflow)
          .set({
            executedVersion: execOut.version,
            executedLedgerKey: lKey,
            updatedAt: sql`now()`,
          })
          .where(eq(governanceWorkflow.id, wf.id))
          .returning();

        return {
          ok: true as const,
          replayed: false,
          workflow: updatedWf ?? wf,
          execution: execOut,
        };
      },
      fp,
      rawKey,
    );

    // 撤销后的同键回放不得洗白（Contract §3）：
    // 即使 withIdempotencyTx 判定 replay，也要在同一事务内继续按 ①→②→③ 取 save、governance_workflow 行锁并检查 status
    if (outcome.replayed) {
      // Step ②: 取 save 行锁
      const [saveRow] = await tx
        .select()
        .from(saveTable)
        .where(and(eq(saveTable.id, saveId), eq(saveTable.userId, userId)))
        .for("update")
        .limit(1);
      if (!saveRow) throw new WorkflowNotFoundError("存档不存在");

      // Step ③: 取 workflow 行锁
      const [wf] = await tx
        .select()
        .from(governanceWorkflow)
        .where(
          and(
            eq(governanceWorkflow.id, workflowId),
            eq(governanceWorkflow.saveId, saveId),
            eq(governanceWorkflow.userId, userId),
          ),
        )
        .for("update")
        .limit(1);
      if (!wf) throw new WorkflowNotFoundError("工作流草稿不存在");

      assertLegacyExecutorRoute(wf);

      if (wf.status === "voided") {
        throw new ExecutionRevokedError();
      }
      if (wf.executedVersion == null) {
        throw new InvalidWorkflowStateError("工作流尚未成功执行");
      }
      if (typeof input.expectedRevision === "number" && wf.revision !== input.expectedRevision) {
        throw new RevisionConflictError(`工作流版本冲突（期望 ${input.expectedRevision}，实际 ${wf.revision}）`);
      }
      if (wf.revision !== revision) {
        throw new RevisionConflictError(`工作流版本已变更（请求执行时为 r${revision}，当前为 r${wf.revision}）`);
      }

      const storedVal = outcome.value as any;
      if (storedVal && typeof storedVal === "object" && "ok" in storedVal) {
        return {
          ...storedVal,
          replayed: true,
          workflow: wf,
        };
      }
      return {
        ok: true as const,
        replayed: true,
        workflow: wf,
        execution: storedVal,
      };
    }

    return outcome.value;
  });
}
