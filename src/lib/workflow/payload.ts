/**
 * 治理工作流可执行载荷确定性构建器（T07 第二切片 R5）。
 *
 * 契约：`spec/执行契约_T07第二切片_R5可执行载荷补充_2026-11-01.md`。
 *
 * 核心规则：
 * 1. **纯函数**：不调模型、不读世界、不写库、不持锁；同样的输入永远得到同样的输出。
 * 2. **摘要保留**：`actionPayload.summary / target / details` 是玩家可读内容，只保留不改写。
 * 3. **确定性映射**：首期只支持 `拨款 / 赏赐 / 查案` 三类旨意 act，映射为白名单内的
 *    `argv = ["act", "--type", … , "--target", … , "--amount", …]`；参数必须由台词/玩家明确给出，
 *    缺失返回 `PAYLOAD_INCOMPLETE` + `missing`，绝不猜金额、人名或机构。
 * 4. **既有载荷**：草稿里已有合法 `argv`（走 `validateEdictArgv`）或结构化 `ops`
 *    （走 `changeOpSchema`）时按原样校验后接受，不强制二次构建；`argv` 与 `ops` 同时出现判非法。
 * 5. 构建出的 `argv` 必须再走既有白名单校验（不另造一套校验）。
 */

import { z } from "zod";

import { validateEdictArgv } from "@/engine-client/argv-whitelist";
import { PlayerFacingError } from "@/lib/api-error";
import { changeOpSchema, ChangeValidationError, parseOrThrow } from "@/lib/org/changes/validate";

/** 首期支持的白名单旨意动作（与契约 §2 一致）。 */
export const SUPPORTED_ACT_TYPES = ["拨款", "赏赐", "查案"] as const;
export type SupportedActType = (typeof SUPPORTED_ACT_TYPES)[number];

export type PayloadErrorCode = "PAYLOAD_INCOMPLETE" | "PAYLOAD_UNSUPPORTED" | "PAYLOAD_INVALID";

/** 面向界面展示的可执行预览。 */
export interface PayloadPreview {
  kind: "edict" | "apply";
  argv?: string[];
  ops?: unknown[];
  text: string;
}

export type BuildExecutablePayloadResult =
  | {
      ok: true;
      kind: "edict" | "apply";
      actionPayload: Record<string, unknown>;
      preview: PayloadPreview;
    }
  | {
      ok: false;
      errorCode: PayloadErrorCode;
      message: string;
      missing: string[];
    };

/** 契约 §5 的面向玩家文案（逐字使用，不改写）。 */
export const PAYLOAD_MESSAGES = {
  MISSING_TARGET: "尚无明确执行对象：请补充对象（人名或机构），系统不会猜测。",
  MISSING_AMOUNT: "尚无明确金额：请补充银两数额，系统不会猜测。",
  MISSING_PROPOSAL: "尚未形成可执行方案：请先确认动作类型与参数，系统不会猜测。",
  supported: (type: string) => `本切片暂不支持「${type}」类动作；当前支持：拨款、赏赐、查案。`,
} as const;

function incomplete(message: string, missing: string[]): BuildExecutablePayloadResult {
  return { ok: false, errorCode: "PAYLOAD_INCOMPLETE", message, missing };
}

function unsupported(type: string): BuildExecutablePayloadResult {
  return { ok: false, errorCode: "PAYLOAD_UNSUPPORTED", message: PAYLOAD_MESSAGES.supported(type), missing: [] };
}

function invalid(message: string): BuildExecutablePayloadResult {
  return { ok: false, errorCode: "PAYLOAD_INVALID", message, missing: [] };
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

/** 从 argv 中读取旗标值（同时支持 `--flag value` 与 `--flag=value`）。 */
function flagValue(argv: string[], flag: string): string | undefined {
  for (let i = 0; i < argv.length; i++) {
    const token = argv[i];
    if (token === undefined) continue;
    if (token === flag) return argv[i + 1];
    if (token.startsWith(`${flag}=`)) return token.slice(flag.length + 1);
  }
  return undefined;
}

/** 预览文案：参数齐全时与契约 §4.1 示例同形，否则原样列出 argv。 */
function describeEdictArgv(argv: string[]): string {
  const type = flagValue(argv, "--type");
  const target = flagValue(argv, "--target");
  const amount = flagValue(argv, "--amount");
  if (type && target && amount) return `${type}：对象 ${target}；金额 ${amount}`;
  return `旨意：${argv.join(" ")}`;
}

function describeOps(ops: unknown[]): string {
  const names = ops.map((op) =>
    isPlainObject(op) && typeof op.op === "string" ? op.op : "未知操作",
  );
  return `组织变更：${names.join("、")}`;
}

/**
 * 金额归一化：接受 JSON 数字或纯数字字符串（trim 后），必须 > 0。
 * 不接受「万 / 两」等单位混写，也不做单位换算——单位由引擎既有规则解释。
 */
function normalizeAmount(raw: unknown): { ok: true; value: string } | { ok: false } {
  if (typeof raw === "number") {
    if (!Number.isFinite(raw) || raw <= 0) return { ok: false };
    const text = String(raw);
    // String(1e21) === "1e+21" 这类科学计数法不是引擎要的数量写法，拒绝。
    return /^\d+(\.\d+)?$/.test(text) ? { ok: true, value: text } : { ok: false };
  }
  if (typeof raw === "string") {
    const text = raw.trim();
    if (!/^\d+$/.test(text)) return { ok: false };
    // 纯数字但等于 0（如 "000"）不合法。
    if (Number(text) <= 0) return { ok: false };
    return { ok: true, value: text };
  }
  return { ok: false };
}

/**
 * 构建可执行载荷（纯函数）。
 *
 * @param actionPayload 当前草稿的拟办载荷（DB 列 `action_payload`）
 * @param overrideProposal 可选覆盖提案；传 `null` 表示显式清空（已有 argv/ops 仍可接受）。
 *   传**非 null 对象**时提案构建优先于载荷里的旧 argv/ops；不传（undefined）则先接受旧
 *   argv/ops，没有再读载荷里的 proposal。
 */
export function buildExecutablePayload(
  actionPayload: unknown,
  overrideProposal?: unknown,
): BuildExecutablePayloadResult {
  if (!isPlainObject(actionPayload)) {
    return invalid("拟办载荷必须为纯对象（非 null、非数组），无法构建可执行载荷。");
  }
  const base = actionPayload;
  const hasArgvField = base.argv !== undefined && base.argv !== null;
  const hasOpsField = base.ops !== undefined && base.ops !== null;

  // R5 复审：调用方**显式传入非 null 提案**时，提案构建优先于已有 argv/ops——
  // 否则「预览→PATCH proposal 落库 argv→玩家改参数再次 PATCH/预览」会因旧 argv 被
  // 直接接受而回放旧参数（改了金额不生效）。override 为 undefined 时才沿用旧顺序；
  // override 为 null 仍按「清空提案，已有 argv/ops 可接受」处理。
  const hasOverride = overrideProposal !== undefined && overrideProposal !== null;

  if (!hasOverride) {
    // 1. 同时带 argv 与 ops：执行器无法判定类型，按契约判非法。
    if (hasArgvField && hasOpsField) {
      return invalid("可执行载荷不能同时包含 argv 与 ops（无法确定唯一执行类型）。");
    }

    // 2. 既有 argv：按原样校验后接受（旧客户端/测试直接构造的载荷）。
    if (hasArgvField) {
      if (!Array.isArray(base.argv)) {
        return invalid("可执行命令 argv 必须为字符串数组。");
      }
      if (base.argv.length > 0) {
        const argv: string[] = [];
        for (const item of base.argv) {
          if (typeof item !== "string" || !item.trim()) {
            return invalid("可执行命令 argv 的每一项必须为非空字符串。");
          }
          argv.push(item.trim());
        }
        try {
          validateEdictArgv(argv);
        } catch (err) {
          const reason = err instanceof PlayerFacingError ? err.message : "命令不在允许的白名单内";
          return invalid(`可执行命令校验未通过：${reason}`);
        }
        return {
          ok: true,
          kind: "edict",
          actionPayload: { ...base, argv },
          preview: { kind: "edict", argv, text: describeEdictArgv(argv) },
        };
      }
      // argv 为空数组视同未提供，继续尝试 ops / proposal。
    }

    // 3. 既有 ops：只做结构校验（值/引用校验需要世界状态，不在纯函数里做）。
    if (hasOpsField) {
      if (!Array.isArray(base.ops)) {
        return invalid("组织变更载荷 ops 必须为数组。");
      }
      if (base.ops.length > 0) {
        let ops: unknown[];
        try {
          ops = parseOrThrow(z.array(changeOpSchema), base.ops);
        } catch (err) {
          const reason = err instanceof ChangeValidationError ? err.message : "结构不合法";
          return invalid(`组织变更方案校验未通过：${reason}`);
        }
        return {
          ok: true,
          kind: "apply",
          actionPayload: { ...base, ops },
          preview: { kind: "apply", ops, text: describeOps(ops) },
        };
      }
    }
  }

  // 4. 结构化提案：显式 override 优先；显式 null 表示清空；undefined 才回读载荷提案。
  const proposal = overrideProposal !== undefined ? overrideProposal : base.proposal;
  if (proposal === undefined || proposal === null) {
    return incomplete(PAYLOAD_MESSAGES.MISSING_PROPOSAL, ["proposal"]);
  }
  if (!isPlainObject(proposal)) {
    return invalid("可执行提案必须为纯对象（非 null、非数组），系统不会猜测。");
  }

  const rawKind = proposal.kind;
  if (rawKind === undefined || rawKind === null || (typeof rawKind === "string" && !rawKind.trim())) {
    return incomplete(PAYLOAD_MESSAGES.MISSING_PROPOSAL, ["proposal"]);
  }
  if (typeof rawKind !== "string") {
    return invalid("提案类型 kind 必须为字符串。");
  }
  const kind = rawKind.trim();
  if (kind !== "edict_act") {
    return unsupported(kind);
  }

  const rawType = proposal.type;
  if (rawType === undefined || rawType === null || (typeof rawType === "string" && !rawType.trim())) {
    return incomplete(PAYLOAD_MESSAGES.MISSING_PROPOSAL, ["proposal"]);
  }
  if (typeof rawType !== "string") {
    return invalid("动作类型必须为字符串。");
  }
  const type = rawType.trim();
  if (!(SUPPORTED_ACT_TYPES as readonly string[]).includes(type)) {
    return unsupported(type);
  }

  const rawTarget = proposal.target;
  if (rawTarget === undefined || rawTarget === null || (typeof rawTarget === "string" && !rawTarget.trim())) {
    return incomplete(PAYLOAD_MESSAGES.MISSING_TARGET, ["target"]);
  }
  if (typeof rawTarget !== "string") {
    return invalid("执行对象必须为字符串。");
  }
  const target = rawTarget.trim();
  if (target.startsWith("-")) {
    // 防 argv 注入：以 "-" 开头的对象会被引擎解析成旗标。
    return invalid('执行对象不合法：对象不得以 "-" 开头，系统不会猜测。');
  }

  const rawAmount = proposal.amount;
  if (rawAmount === undefined || rawAmount === null) {
    return incomplete(PAYLOAD_MESSAGES.MISSING_AMOUNT, ["amount"]);
  }
  const normalizedAmount = normalizeAmount(rawAmount);
  if (!normalizedAmount.ok) {
    return invalid(
      "金额不合法：必须为大于 0 的数字（单位由引擎既有规则解释，系统不换算、不猜测）。",
    );
  }
  const amountText = normalizedAmount.value;

  const argv = ["act", "--type", type, "--target", target, "--amount", amountText];
  try {
    validateEdictArgv(argv);
  } catch (err) {
    const reason = err instanceof PlayerFacingError ? err.message : "命令不在允许的白名单内";
    return invalid(`可执行命令校验未通过：${reason}`);
  }

  const proposalNote =
    typeof proposal.note === "string" && proposal.note.trim() ? proposal.note.trim() : null;
  const existingNote = typeof base.note === "string" && base.note.trim() ? base.note.trim() : null;
  const note = proposalNote ?? existingNote;

  // 5. 合并写回：保留 summary/target/details 等摘要字段，写入 argv/note/proposal，
  //    并删除旧 argv/旧 ops（显式 override 时以新构建结果为准，覆盖旧参数）。
  const merged: Record<string, unknown> = { ...base };
  delete merged.ops;
  delete merged.argv;
  merged.argv = argv;
  merged.note = note;
  merged.proposal = {
    kind: "edict_act",
    type,
    target,
    // 数字输入保留数字形态，字符串输入保留归一化后的字符串，便于界面原样回显。
    amount: typeof rawAmount === "number" ? rawAmount : amountText,
    note: proposalNote,
  };
  if (merged.target === undefined || merged.target === null) merged.target = target;

  return {
    ok: true,
    kind: "edict",
    actionPayload: merged,
    preview: { kind: "edict", argv, text: `${type}：对象 ${target}；金额 ${amountText}` },
  };
}
