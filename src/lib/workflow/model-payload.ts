import { checkPlan, OpenError } from "@/ai/open-parse";
import { loadFiles, type Tx } from "@/engine-client/dir";
import { WorkflowError } from "@/lib/workflow/errors";
import {
  isPlainObject,
  validateActionPayload,
  WORKFLOW_LIMITS,
  WorkflowValidationError,
} from "@/lib/workflow/draft";
import { SPEND_INVALID_SRC_MESSAGE, SPEND_VALID_SRCS } from "@/lib/workflow/payload";
import { validateOrgEdictProposal } from "@/prompts/story-interpret";

/** 模型输出无效或超限（重试提示，HTTP 503 code=4）。 */
export class ModelInterpretOutputError extends WorkflowError {
  readonly reason = "invalid_output";
  constructor(
    message = "钦天监未能解析口谕，模型返回内容不合法，未创建草稿，请重试。",
  ) {
    super(message, 4, 503, { reason: "invalid_output" });
    this.name = "ModelInterpretOutputError";
  }
}

export interface MapPayloadOptions {
  saveId: string;
  oracleText: string;
  db?: { select: Tx["select"] } | Tx;
  checkPlanFn?: (edict: string, plan: unknown, world: Record<string, unknown>) => Promise<any>;
  world?: Record<string, unknown>;
}

/**
  * 从模型返回的 actionPayload 映射与起草期校验（单聊与会议成旨共用同一函数，不分叉）。
  *
  * 规则（方案 §2.2 与委员会裁决第 3 问）：
  * 1. 严格校验纯对象与 8192 字节上限；
  * 2. 剔除模型自报的 `sufficient` 元字段；
  * 3. 当 `proposal.kind === "edict_open"` 时：
  *    - 若原语含 `reject`、`ops` 为空或含非法 spend.src：明确拒绝，不写 proposal，只存一行文字原因；
  *    - 在事务与行锁之外调用引擎 `open_op: check`；
  *    - 若引擎明确拒绝（OpenError）：不写 proposal，只存一行文字原因；
  *    - 若引擎不可达或超时：仍写入 plan 并标 `unverified = true` 与 `checkStatus = "未校验"`；
  *    - 若校验通过：正常写入 proposal；
  * 4. 起草期 check 结果不参与指纹，不替代预览 check。
  */
export async function mapPayloadFromModel(
  raw: Record<string, unknown>,
  opts?: MapPayloadOptions,
): Promise<Record<string, unknown>> {
  if (!isPlainObject(raw)) {
    throw new ModelInterpretOutputError("钦天监未能解析口谕，模型返回拟办载荷不是纯对象，未创建草稿，请重试。");
  }
  let rawStr: string;
  try {
    rawStr = JSON.stringify(raw);
  } catch {
    throw new ModelInterpretOutputError("钦天监未能解析口谕，模型返回拟办载荷无法序列化，未创建草稿，请重试。");
  }
  if (rawStr.length > WORKFLOW_LIMITS.ACTION_PAYLOAD_MAX_BYTES) {
    throw new ModelInterpretOutputError(
      `钦天监未能解析口谕，模型返回拟办载荷超出 ${WORKFLOW_LIMITS.ACTION_PAYLOAD_MAX_BYTES} 字节上限，未创建草稿，请重试。`,
    );
  }

  const { sufficient: _sufficient, ...payload } = raw;
  const proposal = isPlainObject(payload.proposal) ? { ...payload.proposal } : null;

  if (proposal && proposal.kind === "edict_open") {
    const plan = isPlainObject(proposal.plan) ? proposal.plan : null;
    if (plan) {
      const ops = Array.isArray(plan.ops) ? plan.ops : [];
      const rejectOp = ops.find((o) => isPlainObject(o) && o.op === "reject");
      const invalidSpend = ops.find(
        (o) =>
          isPlainObject(o) &&
          o.op === "spend" &&
          (typeof o.src !== "string" || !o.src.trim() || !SPEND_VALID_SRCS.has(o.src.trim())),
      );
      if (ops.length === 0 || rejectOp || invalidSpend) {
        const why =
          rejectOp && typeof rejectOp.why === "string" && rejectOp.why.trim()
            ? rejectOp.why.trim()
            : invalidSpend
            ? SPEND_INVALID_SRC_MESSAGE
            : "此旨不可办理";
        delete payload.proposal;
        payload.rejectReason = why;
        payload.reject_reason = why;
        try {
          return validateActionPayload(payload);
        } catch (err) {
          if (err instanceof WorkflowValidationError) {
            throw new ModelInterpretOutputError(`钦天监未能解析口谕，模型返回拟办载荷不合法（${err.message}），未创建草稿，请重试。`);
          }
          throw err;
        }
      }

      const actor = typeof plan.actor === "string" ? plan.actor.trim() : "";
      if (!actor) {
        proposal.needsActor = true;
      } else if (opts) {
        const checker = opts.checkPlanFn ?? checkPlan;
        try {
          let world = opts.world;
          if (!world && opts.db) {
            try {
              const files = await loadFiles(opts.db as any, opts.saveId, ["world.json"]);
              if (files["world.json"]) {
                world = JSON.parse(files["world.json"].toString("utf8"));
              }
            } catch {
              world = {};
            }
          }
          await checker(opts.oracleText, plan, world ?? {});
          // 校验通过：正常保留 proposal
        } catch (err) {
          if (err instanceof OpenError) {
            // 明确拒绝：不写 proposal，只存一行文字原因
            delete payload.proposal;
            const reason = err.message || "此旨不可施行";
            payload.rejectReason = reason;
            payload.reject_reason = reason;
          } else {
            // 引擎不可达或超时：仍写入 plan 并标“未校验”
            proposal.unverified = true;
            proposal.checkStatus = "未校验";
            payload.proposal = proposal;
            payload.unverified = true;
          }
          try {
            return validateActionPayload(payload);
          } catch (valErr) {
            if (valErr instanceof WorkflowValidationError) {
              throw new ModelInterpretOutputError(`钦天监未能解析口谕，模型返回拟办载荷不合法（${valErr.message}），未创建草稿，请重试。`);
            }
            throw valErr;
          }
        }
      }
    }
  }

  if (proposal && proposal.kind === "edict_org") {
    const valRes = validateOrgEdictProposal(proposal);
    if (!valRes.valid) {
      delete payload.proposal;
      const reason = `此组织经营提案不合法：${valRes.errors.join("；")}`;
      payload.rejectReason = reason;
      payload.reject_reason = reason;
      try {
        return validateActionPayload(payload);
      } catch (err) {
        if (err instanceof WorkflowValidationError) {
          throw new ModelInterpretOutputError(
            `钦天监未能解析口谕，模型返回拟办载荷不合法（${err.message}），未创建草稿，请重试。`,
          );
        }
        throw err;
      }
    }
  }

  if (proposal) {
    payload.proposal = proposal;
  }
  try {
    return validateActionPayload(payload);
  } catch (err) {
    if (err instanceof WorkflowValidationError) {
      throw new ModelInterpretOutputError(`钦天监未能解析口谕，模型返回拟办载荷不合法（${err.message}），未创建草稿，请重试。`);
    }
    throw err;
  }
}
