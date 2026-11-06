import { checkPlan, OpenError } from "@/ai/open-parse";
import { loadFiles, type Tx } from "@/engine-client/dir";
import {
  isPlainObject,
  validateActionPayload,
  WorkflowValidationError,
} from "@/lib/workflow/draft";

/** 模型输出校验错误（HTTP 502）。 */
export class ModelInterpretOutputError extends Error {
  readonly code = 4;
  readonly status = 502;
  constructor(message: string) {
    super(message);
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
  * 1. 剔除模型自报的 `sufficient` 元字段；
  * 2. 当 `proposal.kind === "edict_open"` 时：
  *    - 若原语含 `reject` 或 `ops` 为空：明确拒绝，不写 proposal，只存一行文字原因；
  *    - 在事务与行锁之外调用引擎 `open_op: check`；
  *    - 若引擎明确拒绝（OpenError）：不写 proposal，只存一行文字原因；
  *    - 若引擎不可达或超时：仍写入 plan 并标 `unverified = true` 与 `checkStatus = "未校验"`；
  *    - 若校验通过：正常写入 proposal；
  * 3. 起草期 check 结果不参与指纹，不替代预览 check。
  */
export async function mapPayloadFromModel(
  raw: Record<string, unknown>,
  opts?: MapPayloadOptions,
): Promise<Record<string, unknown>> {
  const { sufficient: _sufficient, ...payload } = raw;
  const proposal = isPlainObject(payload.proposal) ? { ...payload.proposal } : null;

  if (proposal && proposal.kind === "edict_open") {
    const plan = isPlainObject(proposal.plan) ? proposal.plan : null;
    if (plan) {
      const ops = Array.isArray(plan.ops) ? plan.ops : [];
      const rejectOp = ops.find((o) => isPlainObject(o) && o.op === "reject");
      if (ops.length === 0 || rejectOp) {
        const why =
          rejectOp && typeof rejectOp.why === "string" && rejectOp.why.trim()
            ? rejectOp.why.trim()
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

      if (opts) {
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
