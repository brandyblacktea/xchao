/**
 * 治理工作流可执行载荷确定性构建器（T07 第二切片 R5 + 第三轮 R7/R8）。
 *
 * 契约：
 * - `spec/执行契约_T07第二切片_R5可执行载荷补充_2026-11-01.md`
 * - `spec/执行契约_T07第二切片_R7-R10修订_2026-11-01.md`（§1 R7 金额单位、§2 R8 主办人）
 *
 * 核心规则：
 * 1. **纯函数**：不调模型、不读世界、不写库、不持锁；同样的输入永远得到同样的输出。
 * 2. **摘要保留**：`actionPayload.summary / target / details` 是玩家可读内容，只保留不改写。
 * 3. **确定性映射**：首期只支持 `拨款 / 赏赐 / 查案` 三类旨意 act，映射为白名单内的
 *    `argv = ["act", "--type", … , "--target", … , ("--amount", …), ("--actor", …)]`；
 *    参数必须由台词/玩家明确给出，缺失返回 `PAYLOAD_INCOMPLETE` + `missing`，绝不猜金额、单位或人名。
 * 4. **金额单位（R7）**：冻结引擎 `act --amount` 的单位是**万两**；玩家输入必须带
 *    `amount_unit`（`"两"` 或 `"万两"`）。两→万两只用十进制字符串移位（除以 10000），
 *    禁止浮点乘除与科学计数法：50 两 → "0.005"、1000 两 → "0.1"、10000 两 → "1"。
 *    单位缺失/歧义（如 "万"、空）返回 `PAYLOAD_INCOMPLETE missing ["amount_unit"]`，不猜。
 *    拨款/查案（给金额时）按引擎 `pay()` 的 r1（0.1 万两）精度实扣，引擎金额必须 ≥0.1
 *    且最多 1 位小数（即玩家金额为 1000 两的整数倍），否则 `PAYLOAD_INVALID`；
 *    赏赐保留小数（50 两 = 0.005 万两，由引擎按 0.1 万两进位/结转）。
 * 5. **主办人（R8）**：proposal.actor 只填台词明确点名者；拨款/查案必须给 `--actor`，
 *    缺失 `PAYLOAD_INCOMPLETE missing ["actor"]`；赏赐可缺省，由引擎按出处默认
 *    （内帑→管内帑者，太仓→户部），预览只写「由引擎默认」不猜具体人名。
 * 6. **既有载荷**：草稿里已有合法 `argv`（act 走 `parseActArgvStrict` 严格解析，
 *    白名单/受保护旗标沿用既有错误消息，且 act 参数按 R7/R8 校验）或结构化 `ops`
 *    （走 `changeOpSchema`）时校验后接受；`argv` 与 `ops` 同时出现判非法。
 *    既有 argv 的 `--amount` 已按引擎单位（万两）解释，不做二次换算。
 * 7. **禁 first-wins / 重复旗标（R11）**：真实 Python argparse 对重复旗标取**最后一个**，
 *    网页端不得再用「取第一个值」解释（否则预览/确认与实际执行不一致，可绕过 R7/R8）。
 *    act 一律走 `parseActArgvStrict`：任何重复/缺值/位置参数等畸形一律 `PAYLOAD_INVALID`；
 *    预览与 `actionPayload.argv` 统一使用其返回的 canonical argv。
 * 8. 构建出的 `argv` 必须再走 `parseActArgvStrict`（不另造一套校验）。
 */

import { z } from "zod";

import {
  ALLOWED_ACT_TYPES,
  parseActArgvStrict,
  parseOpenArgvStrict,
  validateEdictArgv,
  ZH_FIXED_BY,
  type ParsedActArgv,
  type ParsedOpenArgv,
} from "@/engine-client/argv-whitelist";
import { findOrgModuleByVerb, getOrgModule } from "@/lib/org-ops/registry";
import type { OrgModule } from "@/lib/org-ops/types";
import { PlayerFacingError } from "@/lib/api-error";
import { changeOpSchema, ChangeValidationError, parseOrThrow } from "@/lib/org/changes/validate";
import { canonicalJson } from "@/text/canonical-json";

/** 开放旨意支持的原语名集合（SPEC §2.12）。 */
export const OPEN_VALID_OPS = new Set([
  "spend",
  "adj",
  "project",
  "decree",
  "favor",
  "story",
]);

/** 开放旨意 spend 原语允许的支出出处（太仓、内帑、太仓粮、总会）。 */
export const SPEND_VALID_SRCS: ReadonlySet<string> = new Set(["太仓", "内帑", "太仓粮", "总会"]);

/** 非法 spend.src 的统一拒绝文案。 */
export const SPEND_INVALID_SRC_MESSAGE = "此旨不可办理：spend.src 仅支持 太仓/内帑/太仓粮/总会。";

/** 开放旨意方案中严禁出现的数值字段键名。 */
const NUMERIC_FIELD_KEYS = new Set([
  "amt",
  "amount",
  "cost",
  "price",
  "val",
  "value",
  "num",
  "count",
  "数量",
  "价格",
  "金额",
  "数额",
  "花费",
]);

/** 深度检查对象内是否包含数值或数值字段。 */
export function containsNumericField(obj: unknown): boolean {
  if (typeof obj === "number") return true;
  if (obj === null || typeof obj !== "object") return false;
  if (Array.isArray(obj)) {
    return obj.some(containsNumericField);
  }
  for (const [key, val] of Object.entries(obj as Record<string, unknown>)) {
    if (NUMERIC_FIELD_KEYS.has(key.toLowerCase())) return true;
    if (typeof val === "number") return true;
    if (containsNumericField(val)) return true;
  }
  return false;
}

/** 首期支持的白名单旨意动作（与契约 §2 一致）。 */
export const SUPPORTED_ACT_TYPES = ["拨款", "赏赐", "查案"] as const;
export type SupportedActType = (typeof SUPPORTED_ACT_TYPES)[number];

/** 金额单位：玩家口谕里要么是「两」，要么是「万两」；引擎一律用「万两」。 */
export const AMOUNT_UNITS = ["两", "万两"] as const;
export type AmountUnit = (typeof AMOUNT_UNITS)[number];

/** 冻结引擎 `act --amount` 的固定单位。 */
export const ENGINE_AMOUNT_UNIT = "万两" as const;

export type PayloadErrorCode = "PAYLOAD_INCOMPLETE" | "PAYLOAD_UNSUPPORTED" | "PAYLOAD_INVALID";

/** 主办人来源：payload=提案明确给出；argv=既有 argv 带 --actor；engine_default=赏赐缺省由引擎默认；none=无。 */
export type ActorSource = "payload" | "argv" | "engine_default" | "none";

/** 面向界面展示的可执行预览。 */
export interface PayloadPreview {
  kind: "edict" | "apply";
  argv?: string[];
  ops?: unknown[];
  text: string;
  /** 玩家原始输入金额（R7）：单位由 amount_unit 明确给出，不做猜测。 */
  input?: { amount: string; unit: AmountUnit };
  /** 引擎实际 `--amount` 金额与单位（固定万两）：已有 argv 时按引擎单位解释。 */
  engine?: { amount: string; unit: typeof ENGINE_AMOUNT_UNIT };
  /** 主办人：赏赐缺省为 null（由引擎按出处默认），不猜人名。 */
  actor?: string | null;
  actorSource?: ActorSource;
  /** 金额换算、引擎默认主办等规则说明。 */
  notes?: string[];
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

/**
 * 可执行载荷构建可选参数。
 */
export interface BuildExecutablePayloadOptions {
  /**
   * 服务端在存档锁内读到的存档世界状态（world.json）。
   *
   * 委员会裁决：世界一律取自服务端在存档锁内读到的存档文件，由服务端调用点显式传入；
   * 严禁从客户端载荷/params/proposal/base 读取。
   * 找不到世界时（undefined/null）的处理：不拦截，交由后续引擎试跑与执行时校验。
   */
  world?: unknown;
}

/** 契约 §5 的面向玩家文案（逐字使用，不改写；R7/R8 新增两条同样逐字使用）。 */
export const PAYLOAD_MESSAGES = {
  MISSING_TARGET: "尚无明确执行对象：请补充对象（人名或机构），系统不会猜测。",
  MISSING_AMOUNT: "尚无明确金额：请补充银两数额，系统不会猜测。",
  MISSING_AMOUNT_UNIT: "金额单位不明确（两/万两）：请补充金额单位，系统不会猜测。",
  MISSING_ACTOR: "尚无明确主办人：请补充主办大臣，系统不会猜测。",
  MISSING_PROPOSAL: "尚未形成可执行方案：请先确认动作类型与参数，系统不会猜测。",
  supported: (type: string) => `本切片暂不支持「${type}」类动作；当前支持：拨款、赏赐、查案。`,
} as const;

/** 与引擎 `pay()` 的 r1 精度对齐：拨款/查案引擎金额必须 ≥0.1 万两且最多 1 位小数。 */
const PRECISION_RULE = "拨款/查案按引擎 0.1 万两精度实扣，玩家金额须为 1000 两的整数倍";

function incomplete(message: string, missing: string[]): BuildExecutablePayloadResult {
  return { ok: false, errorCode: "PAYLOAD_INCOMPLETE", message, missing };
}

function unsupported(type: string, customMessage?: string): BuildExecutablePayloadResult {
  return {
    ok: false,
    errorCode: "PAYLOAD_UNSUPPORTED",
    message: customMessage ?? PAYLOAD_MESSAGES.supported(type),
    missing: [],
  };
}

function invalid(message: string): BuildExecutablePayloadResult {
  return { ok: false, errorCode: "PAYLOAD_INVALID", message, missing: [] };
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

/**
 * 十进制字符串归一化：去掉前导零与小数尾零。
 * 只接受 `>0` 的十进制（拒绝负数、0、指数、NaN、空白、单位混写）。
 */
function canonicalDecimal(raw: unknown): string | null {
  let text: string;
  if (typeof raw === "number") {
    if (!Number.isFinite(raw) || raw <= 0) return null;
    text = String(raw);
    // String(1e-7) === "1e-7"、String(1e21) === "1e+21"：科学计数法不是引擎要的写法，拒绝。
    if (!/^\d+(?:\.\d+)?$/.test(text)) return null;
  } else if (typeof raw === "string") {
    text = raw.trim();
    if (!/^\d+(?:\.\d+)?$/.test(text)) return null;
  } else {
    return null;
  }
  // 形如 "0" / "000" / "0.00" 的零值不合法（金额必须 > 0）。
  if (/^0+(?:\.0+)?$/.test(text)) return null;
  const dot = text.indexOf(".");
  const intRaw = dot < 0 ? text : text.slice(0, dot);
  const fracRaw = dot < 0 ? "" : text.slice(dot + 1);
  const intPart = intRaw.replace(/^0+/, "") || "0";
  const fracPart = fracRaw.replace(/0+$/, "");
  return fracPart ? `${intPart}.${fracPart}` : intPart;
}

/**
 * 十进制字符串精确右移 `places` 位（即除以 10^places）。
 *
 * 纯字符串移位：不经过 Number/Float，不产生 `1e-3`、`0.30000000000000004`
 * 这类误差。用于「两 → 万两」（places=4）。
 */
export function decimalShiftRight(text: string, places: number): string {
  const dot = text.indexOf(".");
  const intRaw = dot < 0 ? text : text.slice(0, dot);
  const fracRaw = dot < 0 ? "" : text.slice(dot + 1);
  const digits = (intRaw + fracRaw).replace(/^0+/, "");
  if (!digits) return "0";
  const point = digits.length - (fracRaw.length + places);
  let intPart: string;
  let fracPart: string;
  if (point > 0) {
    intPart = digits.slice(0, point);
    fracPart = digits.slice(point);
  } else {
    intPart = "0";
    fracPart = "0".repeat(-point) + digits;
  }
  const trimmedInt = intPart.replace(/^0+/, "") || "0";
  const trimmedFrac = fracPart.replace(/0+$/, "");
  return trimmedFrac ? `${trimmedInt}.${trimmedFrac}` : trimmedInt;
}

/** 玩家「两」→ 引擎「万两」：只用十进制移位，除以 10000。 */
export function liangToWanliang(amount: string): string {
  return decimalShiftRight(amount, 4);
}

/** 引擎 `pay()` 精度校验：金额 ≥0.1 万两且最多 1 位小数。 */
function isEnginePrecisionOk(engineAmount: string): boolean {
  const dot = engineAmount.indexOf(".");
  const intPart = dot < 0 ? engineAmount : engineAmount.slice(0, dot);
  const fracPart = dot < 0 ? "" : engineAmount.slice(dot + 1);
  if (fracPart.length > 1) return false;
  if (intPart !== "0") return true;
  // 归一化后的 "0" 不会出现（金额 > 0），剩下的合法情形只有 0.1~0.9。
  return fracPart.length === 1;
}

type ParsedAmount =
  | { ok: true; value: string }
  | { ok: false; reason: "missing" | "invalid" };

function parseAmount(raw: unknown): ParsedAmount {
  if (raw === undefined || raw === null) return { ok: false, reason: "missing" };
  const value = canonicalDecimal(raw);
  if (value === null) return { ok: false, reason: "invalid" };
  return { ok: true, value };
}

type ParsedActor =
  | { ok: true; value: string }
  | { ok: false; reason: "missing" | "invalid"; message?: string };

function parseActor(raw: unknown): ParsedActor {
  if (raw === undefined || raw === null) return { ok: false, reason: "missing" };
  if (typeof raw !== "string") {
    return { ok: false, reason: "invalid", message: "主办人必须为字符串，系统不会猜测。" };
  }
  const value = raw.trim();
  if (!value) return { ok: false, reason: "missing" };
  if (value.startsWith("-")) {
    return { ok: false, reason: "invalid", message: '主办人不合法：不得以 "-" 开头，系统不会猜测。' };
  }
  if (value.length > 40) {
    return { ok: false, reason: "invalid", message: "主办人长度不能超过 40 字。" };
  }
  return { ok: true, value };
}

function previewText(opts: {
  type: string;
  target: string;
  input?: { amount: string; unit: AmountUnit };
  engine?: { amount: string; unit: typeof ENGINE_AMOUNT_UNIT };
  actor: string | null;
  actorSource: ActorSource;
}): string {
  const parts: string[] = [`${opts.type}：对象 ${opts.target}`];
  if (opts.input) parts.push(`玩家输入 ${opts.input.amount} ${opts.input.unit}`);
  if (opts.engine) parts.push(`引擎金额 ${opts.engine.amount} 万两`);
  if (!opts.engine && opts.type === "查案") parts.push("未指定金额");
  if (opts.actor) parts.push(`主办 ${opts.actor}`);
  else if (opts.actorSource === "engine_default") parts.push("主办 由引擎按出处默认（未指定）");
  return parts.join("；");
}

/** 金额换算/引擎默认主办等规则说明（面向玩家）。 */
function buildNotes(opts: {
  type: string;
  input?: { amount: string; unit: AmountUnit };
  engine?: { amount: string; unit: typeof ENGINE_AMOUNT_UNIT };
  actorSource: ActorSource;
}): string[] {
  const notes: string[] = [];
  if (opts.input && opts.engine && opts.input.unit === "两") {
    notes.push(
      `金额单位换算：玩家输入 ${opts.input.amount} 两 = 引擎 ${opts.engine.amount} 万两（1 万两 = 10000 两，精确十进制移位，无浮点误差）。`,
    );
  }
  if (opts.type === "赏赐" && opts.engine) {
    notes.push("赏赐金额由引擎按 0.1 万两进位/结转：不足 0.1 万两的零头记入未扣零头，累计满 0.1 万两再扣。");
  }
  if (opts.type === "查案" && !opts.engine) {
    notes.push("查案未给金额：不指定办案银两（引擎按既有规则处理，系统不猜测金额）。");
  }
  if (opts.type === "赏赐" && opts.actorSource === "engine_default") {
    notes.push("主办人由引擎按出处默认：内帑→管内帑者，太仓→户部；系统不猜具体人名。");
  }
  return notes;
}

function describeOps(ops: unknown[]): string {
  const names = ops.map((op) =>
    isPlainObject(op) && typeof op.op === "string" ? op.op : "未知操作",
  );
  return `组织变更：${names.join("、")}`;
}

/**
 * 校验既有 argv 的 act 语义必需参数（R7/R8），返回归一化后的可执行信息。
 *
 * R11：值一律取 `parseActArgvStrict` 的 `values`（每个旗标在 strict 解析中已保证
 * 只出现一次），**不得**再按 first-wins 扫描 argv。
 */
function validateExistingAct(parsed: ParsedActArgv):
  | { ok: false; error: BuildExecutablePayloadResult }
  | {
      ok: true;
      type: SupportedActType;
      target: string;
      engineAmount?: string;
      actor?: string;
    } {
  const fail = (error: BuildExecutablePayloadResult) => ({ ok: false as const, error });
  const typeRaw = parsed.values.get("--type");
  if (!typeRaw) {
    return fail(incomplete("尚无明确动作类型：请补充动作类型，系统不会猜测。", ["type"]));
  }
  if (!(ALLOWED_ACT_TYPES as ReadonlySet<string>).has(typeRaw)) {
    return fail(invalid(`动作类型 "${typeRaw}" 不在引擎支持的旨意类型内（拨款、任免、赈灾、出兵、查案、赏赐、募乡兵）。`));
  }
  if (!(SUPPORTED_ACT_TYPES as readonly string[]).includes(typeRaw)) {
    return fail(unsupported(typeRaw));
  }
  const type = typeRaw as SupportedActType;

  const targetRaw = parsed.values.get("--target");
  if (!targetRaw) return fail(incomplete(PAYLOAD_MESSAGES.MISSING_TARGET, ["target"]));
  if (targetRaw.startsWith("-")) {
    return fail(invalid('执行对象不合法：对象不得以 "-" 开头，系统不会猜测。'));
  }

  const amountRaw = parsed.values.get("--amount");
  let engineAmount: string | undefined;
  if (amountRaw === undefined) {
    if (type !== "查案") return fail(incomplete(PAYLOAD_MESSAGES.MISSING_AMOUNT, ["amount"]));
  } else {
    // 既有 argv 的 --amount 已按引擎单位（万两）解释，不做二次换算。
    const amount = parseAmount(amountRaw);
    if (!amount.ok) {
      return fail(invalid("金额不合法：必须为大于 0 的十进制数字（不带单位、不用指数），系统不换算、不猜测。"));
    }
    engineAmount = amount.value;
    if (type !== "赏赐" && !isEnginePrecisionOk(engineAmount)) {
      return fail(invalid(`金额精度不合法：${PRECISION_RULE}（引擎金额至少 0.1 万两、最多 1 位小数）。`));
    }
  }

  // 复用提案同一套 actor 规则（trim 非空、不以 "-" 开头、≤40 字）。
  const actorRaw = parsed.values.get("--actor");
  const actor = actorRaw === undefined ? undefined : parseActor(actorRaw);
  if (actorRaw === undefined || (actor && !actor.ok && actor.reason === "missing")) {
    if (type !== "赏赐") return fail(incomplete(PAYLOAD_MESSAGES.MISSING_ACTOR, ["actor"]));
  } else if (actor && !actor.ok && actor.reason === "invalid") {
    return fail(invalid(actor.message ?? "主办人不合法，系统不会猜测。"));
  }

  return {
    ok: true,
    type,
    target: targetRaw,
    ...(engineAmount !== undefined ? { engineAmount } : {}),
    ...(actor && actor.ok ? { actor: actor.value } : {}),
  };
}

/** 已有 argv 路径：严格解析（R11）+ R7/R8 语义校验后接受，预览/载荷统一用 canonical argv。 */
function acceptExistingArgv(base: Record<string, unknown>, argv: string[]): BuildExecutablePayloadResult {
  if (argv[0] === "act") {
    let parsed: ParsedActArgv;
    try {
      // 重复旗标（真实 argparse 是 last-wins）、缺值、位置参数等一律拒绝——
      // 否则预览/确认解释的参数可能与真实执行不一致。
      parsed = parseActArgvStrict(argv);
    } catch (err) {
      const reason = err instanceof PlayerFacingError ? err.message : "命令不在允许的白名单内";
      return invalid(`可执行命令校验未通过：${reason}`);
    }
    const semantic = validateExistingAct(parsed);
    if (!semantic.ok) return semantic.error;
    const canonicalArgv = parsed.argv;
    const { type, target, engineAmount, actor } = semantic;
    const actorSource: ActorSource = actor ? "argv" : type === "赏赐" ? "engine_default" : "none";
    const engine = engineAmount !== undefined ? { amount: engineAmount, unit: ENGINE_AMOUNT_UNIT } : undefined;
    const notes = buildNotes({ type, engine, actorSource });
    return {
      ok: true,
      kind: "edict",
      actionPayload: { ...base, argv: canonicalArgv },
      preview: {
        kind: "edict",
        argv: canonicalArgv,
        text: previewText({ type, target, engine, actor: actor ?? null, actorSource }),
        ...(engine ? { engine } : {}),
        actor: actor ?? null,
        actorSource,
        ...(notes.length ? { notes } : {}),
      },
    };
  }

  if (argv[0] === "open") {
    let parsed: ParsedOpenArgv;
    try {
      parsed = parseOpenArgvStrict(argv);
    } catch (err) {
      const reason = err instanceof PlayerFacingError ? err.message : "命令不在允许的白名单内";
      return invalid(`可执行命令校验未通过：${reason}`);
    }
    const planRaw = parsed.values.get("--plan");
    let plan: any;
    try {
      plan = JSON.parse(planRaw!);
    } catch {
      return invalid("开放旨意 --plan 不是合法 JSON");
    }
    if (!isPlainObject(plan) || !Array.isArray(plan.ops) || plan.ops.length === 0) {
      return invalid("此旨不可办理");
    }
    if (plan.ops.length > 4) {
      return invalid("此旨不可办理：开放旨意原语至多 4 项，请皇上分旨下达。");
    }
    for (const opItem of plan.ops) {
      if (!isPlainObject(opItem)) return invalid("此旨不可办理");
      if (opItem.op === "reject") {
        const why = typeof opItem.why === "string" && opItem.why.trim() ? opItem.why.trim() : "";
        return invalid(why ? `此旨不可办理（原因：${why}）` : "此旨不可办理");
      }
      if (!OPEN_VALID_OPS.has(String(opItem.op))) {
        return invalid(`原语 "${opItem.op}" 不在支持的开放原语内（spend/adj/project/decree/favor/story）。`);
      }
      if (opItem.op === "spend") {
        const rawSrc = opItem.src;
        if (typeof rawSrc !== "string" || !rawSrc.trim() || !SPEND_VALID_SRCS.has(rawSrc.trim())) {
          return invalid(SPEND_INVALID_SRC_MESSAGE);
        }
      }
    }
    if (containsNumericField(plan)) {
      return invalid("此旨不可办理：方案包含数值字段（amt、数量、价格等），开放旨意仅允许原语与档位。");
    }
    const note = parsed.values.get("--note") ?? null;
    if (note && note.length > 500) {
      return invalid("旨意备注过长（上限 500 字）。");
    }
    let actor: string | null = null;
    if (plan.actor !== undefined && plan.actor !== null) {
      const actorParsed = parseActor(plan.actor);
      if (!actorParsed.ok) {
        return invalid(actorParsed.message ?? "主办人不合法，系统不会猜测。");
      }
      actor = actorParsed.value;
    }
    const canonicalPlan = {
      title: typeof plan.title === "string" && plan.title.trim() ? plan.title.trim() : "开放旨意",
      ...(actor ? { actor } : {}),
      ops: plan.ops,
    };
    const canonicalArgv = parsed.argv;
    return {
      ok: true,
      kind: "edict",
      actionPayload: { ...base, argv: canonicalArgv, note },
      preview: {
        kind: "edict",
        argv: canonicalArgv,
        text: `开放旨意：${canonicalPlan.title}${actor ? `；主办 ${actor}` : ""}`,
        actor,
        actorSource: actor ? "argv" : "none",
        notes: ["估价仅供参考，实际由引擎结算时的世界决定"],
      },
    };
  }

  const headVerb = argv[0];
  const orgMod = headVerb ? findOrgModuleByVerb(headVerb) : undefined;
  if (orgMod) {
    let canonicalArgv = argv;
    if (orgMod.parseArgvStrict) {
      try {
        canonicalArgv = orgMod.parseArgvStrict(argv).canonicalArgv;
      } catch (err) {
        const reason = err instanceof PlayerFacingError ? err.message : "命令不在允许的白名单内";
        return invalid(`可执行命令校验未通过：${reason}`);
      }
    }
    return {
      ok: true,
      kind: "edict",
      actionPayload: { ...base, argv: canonicalArgv },
      preview: {
        kind: "edict",
        argv: canonicalArgv,
        text: describeOrgArgv(orgMod, canonicalArgv),
        notes: ["仅供参考，执行时以当时的总会账为准"],
      },
    };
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
    preview: { kind: "edict", argv, text: `旨意：${argv.join(" ")}` },
  };
}

/** 格式化组织命令为玩家可读的人话描述（逐项数额）。 */
export function describeOrgArgv(orgMod: OrgModule, argv: string[]): string {
  const opKey = argv[1];
  const lookupKey = opKey === "co" ? `co_${argv[2]}` : opKey;
  const opDef = orgMod.ops.find((o) => o.key === lookupKey || o.key === opKey);
  const prefix = `${orgMod.name ?? orgMod.id}·${opDef?.label ?? opKey}`;

  if (orgMod.id === "zonghui") {
    if (opKey === "inject") {
      const amt = argv[2] ?? "";
      return `总会注资：数额 ${amt} 万两`;
    }
    if (opKey === "bid") {
      const name = argv[2] ?? "";
      const needIndex = argv.indexOf("--need");
      const need = needIndex >= 0 ? argv[needIndex + 1] : "";
      const provIndex = argv.indexOf("--prov");
      const prov = provIndex >= 0 ? argv[provIndex + 1] : "北直隶";
      const kindIndex = argv.indexOf("--kind");
      const kind = kindIndex >= 0 ? argv[kindIndex + 1] : "货栈";
      const open = argv.includes("--open");
      return `总会竞拍置产：名称 ${name}，竞拍金额 ${need} 万两，所在省份 ${prov}，类别 ${kind}，${open ? "张榜" : "暗标"}`;
    }
    if (opKey === "sell") {
      const pct = argv[2] ?? "";
      const needIndex = argv.indexOf("--need");
      const need = needIndex >= 0 ? argv[needIndex + 1] : "";
      const whoIndex = argv.indexOf("--who");
      const who = whoIndex >= 0 ? argv[whoIndex + 1] : "外廷合投";
      return `总会卖股：股数 ${pct}%，价银 ${need} 万两，认购人 ${who}`;
    }
    if (opKey === "lease") {
      const assetId = argv[2] ?? "";
      const baseIndex = argv.indexOf("--base");
      const base = baseIndex >= 0 ? argv[baseIndex + 1] : null;
      const shareIndex = argv.indexOf("--share");
      const share = shareIndex >= 0 ? argv[shareIndex + 1] : null;
      const whoIndex = argv.indexOf("--who");
      const who = whoIndex >= 0 ? argv[whoIndex + 1] : "商行";
      const turnsIndex = argv.indexOf("--turns");
      const turns = turnsIndex >= 0 ? argv[turnsIndex + 1] : "36";
      const parts = [`总会招租：资产 ${assetId}`];
      if (base !== null) parts.push(`底租 ${base} 万两/年`);
      if (share !== null) parts.push(`分成 ${share}`);
      parts.push(`承租方 ${who}`);
      parts.push(`租期 ${turns} 旬`);
      return parts.join("，");
    }
    if (opKey === "post") {
      const pipeId = argv[2] ?? "";
      return `总会在拍张榜：在拍编号 ${pipeId}`;
    }
    if (opKey === "co") {
      const sub = argv[2];
      const coId = argv[3] ?? "";
      const pct = argv[4] ?? "";
      if (sub === "invest") {
        return `总会投资商号：商号 ${coId}，股数 ${pct}%（预计价银由引擎试跑给出）`;
      }
      if (sub === "divest") {
        return `总会撤资：商号 ${coId}，股数 ${pct}%（预计得银由引擎试跑给出）`;
      }
    }
  }

  // 通用组织命令描述
  const rest = argv.slice(2).filter((x) => x !== "--by" && x !== ZH_FIXED_BY && !x.startsWith("--by"));
  return `${prefix}${rest.length > 0 ? `：${rest.join(" ")}` : ""}`;
}

/** 开放旨意提案构建器：纯函数，仅做形状校验、拒绝数值字段与 reject 原语，产出 canonical open argv。 */
function buildFromOpenProposal(
  base: Record<string, unknown>,
  proposal: Record<string, unknown>,
): BuildExecutablePayloadResult {
  const rawPlan = proposal.plan;
  if (!isPlainObject(rawPlan)) {
    return invalid("开放旨意方案 plan 必须为对象。");
  }
  const rawTitle = rawPlan.title;
  if (typeof rawTitle !== "string" || !rawTitle.trim()) {
    return invalid("开放旨意方案必须包含非空标题 title。");
  }
  const title = rawTitle.trim();

  const parsedActor = parseActor(rawPlan.actor);
  if (!parsedActor.ok) {
    if (parsedActor.reason === "missing") {
      return incomplete("请先选择主办人", ["actor"]);
    }
    return invalid(parsedActor.message ?? "主办人不合法，系统不会猜测。");
  }
  const actor = parsedActor.value;

  const rawOps = rawPlan.ops;
  if (!Array.isArray(rawOps) || rawOps.length === 0) {
    return invalid("此旨不可办理");
  }
  if (rawOps.length > 4) {
    return invalid("此旨不可办理：开放旨意原语至多 4 项，请皇上分旨下达。");
  }

  for (const opItem of rawOps) {
    if (!isPlainObject(opItem)) {
      return invalid("此旨不可办理");
    }
    const opName = opItem.op;
    if (typeof opName !== "string") {
      return invalid("此旨不可办理");
    }
    if (opName === "reject") {
      const why = typeof opItem.why === "string" && opItem.why.trim() ? opItem.why.trim() : "";
      return invalid(why ? `此旨不可办理（原因：${why}）` : "此旨不可办理");
    }
    if (!OPEN_VALID_OPS.has(opName)) {
      return invalid(`原语 "${opName}" 不在支持的开放原语内（spend/adj/project/decree/favor/story）。`);
    }
    if (opName === "spend") {
      const rawSrc = opItem.src;
      if (typeof rawSrc !== "string" || !rawSrc.trim() || !SPEND_VALID_SRCS.has(rawSrc.trim())) {
        return invalid(SPEND_INVALID_SRC_MESSAGE);
      }
    }
  }

  if (containsNumericField(rawPlan)) {
    return invalid("此旨不可办理：方案包含数值字段（amt、数量、价格等），开放旨意仅允许原语与档位。");
  }

  const normalizedOps = rawOps.map((opItem) => {
    if (
      isPlainObject(opItem) &&
      opItem.op === "spend" &&
      typeof opItem.src === "string" &&
      opItem.src !== opItem.src.trim()
    ) {
      return { ...opItem, src: opItem.src.trim() };
    }
    return opItem;
  });

  const proposalNote =
    typeof proposal.note === "string" && proposal.note.trim() ? proposal.note.trim() : null;
  const existingNote = typeof base.note === "string" && base.note.trim() ? base.note.trim() : null;
  const note = proposalNote ?? existingNote;
  if (note && note.length > 500) {
    return invalid("旨意备注过长（上限 500 字）。");
  }

  const canonicalPlan = {
    title,
    actor,
    ops: normalizedOps,
  };

  const planJson = canonicalJson(canonicalPlan);
  const argv = ["open", "--plan", planJson];
  if (note) argv.push("--note", note);

  let canonicalArgv: string[];
  try {
    canonicalArgv = parseOpenArgvStrict(argv).argv;
  } catch (err) {
    const reason = err instanceof PlayerFacingError ? err.message : "命令不在允许的白名单内";
    return invalid(`可执行命令校验未通过：${reason}`);
  }

  const merged: Record<string, unknown> = { ...base };
  delete merged.ops;
  delete merged.argv;
  merged.argv = canonicalArgv;
  merged.note = note;
  merged.proposal = {
    kind: "edict_open",
    plan: canonicalPlan,
    note: proposalNote,
  };
  if (merged.summary === undefined || merged.summary === null) {
    merged.summary = title;
  }
  if (merged.target === undefined || merged.target === null) {
    merged.target = actor;
  }

  return {
    ok: true,
    kind: "edict",
    actionPayload: merged,
    preview: {
      kind: "edict",
      argv: canonicalArgv,
      text: `开放旨意：${title}；主办 ${actor}`,
      actor,
      actorSource: "payload",
      notes: ["估价仅供参考，实际由引擎结算时的世界决定"],
    },
  };
}

/** 组织经营提案路径：纯函数，形状校验，产出规范化 argv 与人话展示。 */
function buildFromOrgProposal(
  base: Record<string, unknown>,
  proposal: Record<string, unknown>,
  world?: unknown,
): BuildExecutablePayloadResult {
  const rawOrg = proposal.org;
  if (rawOrg === undefined || rawOrg === null || (typeof rawOrg === "string" && !rawOrg.trim())) {
    return incomplete("缺少组织标识 org", ["org"]);
  }
  if (typeof rawOrg !== "string") {
    return invalid("组织标识 org 必须为字符串。");
  }
  const org = rawOrg.trim();
  const orgModule = getOrgModule(org);
  if (!orgModule) {
    return unsupported(org, `不支持的组织类型 "${org}"`);
  }

  const rawOp = proposal.op;
  if (rawOp === undefined || rawOp === null || (typeof rawOp === "string" && !rawOp.trim())) {
    return incomplete("缺少操作类型 op", ["op"]);
  }
  if (typeof rawOp !== "string") {
    return invalid("操作类型 op 必须为字符串。");
  }
  const opKey = rawOp.trim();
  const opDef = orgModule.ops.find((o) => o.key === opKey);
  if (!opDef) {
    return unsupported(opKey, `组织 "${orgModule.name ?? orgModule.id}" 不支持操作 "${opKey}"`);
  }

  const rawParams = proposal.params;
  if (rawParams === undefined || rawParams === null) {
    return incomplete("缺少操作参数 params", ["params"]);
  }
  if (!isPlainObject(rawParams)) {
    return invalid("操作参数 params 必须为纯对象。");
  }
  const params = rawParams as Record<string, any>;

  // 封闭参数必填校验
  const paramList = Array.isArray(opDef.params)
    ? opDef.params
    : opDef.params && typeof opDef.params === "object"
      ? Object.values(opDef.params)
      : [];
  const missingParams: string[] = [];
  for (const p of paramList) {
    if (p.required) {
      const val = params[p.name];
      if (val === undefined || val === null || (typeof val === "string" && !val.trim())) {
        missingParams.push(p.name);
      }
    }
  }
  if (missingParams.length > 0) {
    return incomplete(`缺少必要参数：${missingParams.join("、")}`, missingParams);
  }

  // 检查 opDef.isEnabled 是否满足：
  // 委员会裁决：世界一律由服务端在存档锁内读到后显式传入，严禁从客户端载荷/params/proposal/base 读取。
  // 若未提供 world（undefined/null），不在此拦截，交由后续引擎试跑与执行时校验。
  if (opDef.isEnabled && world !== undefined && world !== null) {
    const check = opDef.isEnabled(world);
    const ok = typeof check === "boolean" ? check : check.enabled;
    if (!ok) {
      const reason = typeof check === "object" && check.reason ? check.reason : "请先开启商号名册";
      return invalid(reason);
    }
  }

  let rawArgv: string[];
  try {
    rawArgv = opDef.buildArgv(params);
  } catch (err) {
    const reason = err instanceof PlayerFacingError ? err.message : (err instanceof Error ? err.message : String(err));
    return invalid(`组织操作构建失败：${reason}`);
  }

  let canonicalArgv: string[] = rawArgv;
  if (orgModule.parseArgvStrict) {
    try {
      canonicalArgv = orgModule.parseArgvStrict(rawArgv).canonicalArgv;
    } catch (err) {
      const reason = err instanceof PlayerFacingError ? err.message : (err instanceof Error ? err.message : String(err));
      return invalid(`可执行命令校验未通过：${reason}`);
    }
  }

  const proposalNote =
    typeof proposal.note === "string" && proposal.note.trim() ? proposal.note.trim() : null;
  const existingNote = typeof base.note === "string" && base.note.trim() ? base.note.trim() : null;
  const note = proposalNote ?? existingNote;

  const merged: Record<string, unknown> = { ...base };
  delete merged.ops;
  delete merged.argv;
  merged.argv = canonicalArgv;
  merged.note = note;
  merged.proposal = {
    kind: "edict_org",
    org: orgModule.id,
    op: opDef.key,
    params,
    note: proposalNote,
  };
  if (merged.summary === undefined || merged.summary === null) {
    merged.summary = `${orgModule.name ?? orgModule.id}·${opDef.label}`;
  }

  const text = describeOrgArgv(orgModule, canonicalArgv);

  return {
    ok: true,
    kind: "edict",
    actionPayload: merged,
    preview: {
      kind: "edict",
      argv: canonicalArgv,
      text,
      notes: ["仅供参考，执行时以当时的总会账为准"],
    },
  };
}

/** 结构化提案路径：确定性构建 argv（R7 金额单位 + R8 主办人）。 */
function buildFromProposal(
  base: Record<string, unknown>,
  proposal: Record<string, unknown>,
  world?: unknown,
): BuildExecutablePayloadResult {
  const rawKind = proposal.kind;
  if (rawKind === undefined || rawKind === null || (typeof rawKind === "string" && !rawKind.trim())) {
    return incomplete(PAYLOAD_MESSAGES.MISSING_PROPOSAL, ["proposal"]);
  }
  if (typeof rawKind !== "string") {
    return invalid("提案类型 kind 必须为字符串。");
  }
  const kind = rawKind.trim();
  if (kind === "edict_open") {
    return buildFromOpenProposal(base, proposal);
  }
  if (kind === "edict_org") {
    return buildFromOrgProposal(base, proposal, world);
  }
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
  if (!(ALLOWED_ACT_TYPES as ReadonlySet<string>).has(type)) {
    return invalid(`动作类型 "${type}" 不在引擎支持的旨意类型内（拨款、任免、赈灾、出兵、查案、赏赐、募乡兵）。`);
  }
  if (!(SUPPORTED_ACT_TYPES as readonly string[]).includes(type)) {
    return unsupported(type);
  }
  const actType = type as SupportedActType;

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

  // ── R7 金额与单位 ────────────────────────────────────────────────
  const amount = parseAmount(proposal.amount);
  const amountRequired = actType !== "查案";
  if (!amount.ok && amount.reason === "missing" && amountRequired) {
    return incomplete(PAYLOAD_MESSAGES.MISSING_AMOUNT, ["amount"]);
  }
  if (!amount.ok && amount.reason === "invalid") {
    return invalid(
      "金额不合法：必须为大于 0 的十进制数字（不允许负数、0、指数、空值或单位混写），系统不换算、不猜测。",
    );
  }

  let input: { amount: string; unit: AmountUnit } | undefined;
  let engine: { amount: string; unit: typeof ENGINE_AMOUNT_UNIT } | undefined;
  if (amount.ok) {
    const rawUnit = proposal.amount_unit;
    // 单位缺失/歧义（"万"、空、非两/万两）一律不猜，明确要求补单位。
    const unit: AmountUnit | null =
      rawUnit === "两" || rawUnit === "万两" ? rawUnit : null;
    if (unit === null) {
      return incomplete(PAYLOAD_MESSAGES.MISSING_AMOUNT_UNIT, ["amount_unit"]);
    }
    const engineAmount = unit === "两" ? liangToWanliang(amount.value) : amount.value;
    if (actType !== "赏赐" && !isEnginePrecisionOk(engineAmount)) {
      return invalid(`金额精度不合法：${PRECISION_RULE}（引擎金额至少 0.1 万两、最多 1 位小数）。`);
    }
    input = { amount: amount.value, unit };
    engine = { amount: engineAmount, unit: ENGINE_AMOUNT_UNIT };
  }

  // ── R8 主办人 ────────────────────────────────────────────────────
  const actor = parseActor(proposal.actor);
  if (!actor.ok && actor.reason === "invalid") {
    return invalid(actor.message ?? "主办人不合法，系统不会猜测。");
  }
  if (!actor.ok && actor.reason === "missing" && actType !== "赏赐") {
    return incomplete(PAYLOAD_MESSAGES.MISSING_ACTOR, ["actor"]);
  }
  const actorValue = actor.ok ? actor.value : null;
  const actorSource: ActorSource = actorValue ? "payload" : "engine_default";

  const argv = ["act", "--type", actType, "--target", target];
  if (engine) argv.push("--amount", engine.amount);
  if (actorValue) argv.push("--actor", actorValue);

  // R11：构建出的 argv 也必须过严格解析（防将来构建器改动引入重复/畸形旗标）；
  // 以解析返回的 canonical argv 落库与预览，保证「构建结果 == 批准时 == 执行时」。
  let canonicalArgv: string[];
  try {
    canonicalArgv = parseActArgvStrict(argv).argv;
  } catch (err) {
    const reason = err instanceof PlayerFacingError ? err.message : "命令不在允许的白名单内";
    return invalid(`可执行命令校验未通过：${reason}`);
  }

  const proposalNote =
    typeof proposal.note === "string" && proposal.note.trim() ? proposal.note.trim() : null;
  const existingNote = typeof base.note === "string" && base.note.trim() ? base.note.trim() : null;
  const note = proposalNote ?? existingNote;

  // 合并写回：保留 summary/target/details 等摘要字段，写入 argv/note/proposal，
  // 并删除旧 argv/旧 ops（以新构建结果为准，覆盖旧参数）。
  const merged: Record<string, unknown> = { ...base };
  delete merged.ops;
  delete merged.argv;
  merged.argv = canonicalArgv;
  merged.note = note;
  merged.proposal = {
    kind: "edict_act",
    type: actType,
    target,
    // 归一化后的玩家输入金额（字符串，保留玩家单位）；查案未给金额时为 null。
    amount: input ? input.amount : null,
    amount_unit: input ? input.unit : null,
    actor: actorValue,
    note: proposalNote,
  };
  if (merged.target === undefined || merged.target === null) merged.target = target;

  const notes = buildNotes({ type: actType, input, engine, actorSource });
  return {
    ok: true,
    kind: "edict",
    actionPayload: merged,
    preview: {
      kind: "edict",
      argv: canonicalArgv,
      text: previewText({ type: actType, target, input, engine, actor: actorValue, actorSource }),
      ...(input ? { input } : {}),
      ...(engine ? { engine } : {}),
      actor: actorValue,
      actorSource,
      ...(notes.length ? { notes } : {}),
    },
  };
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
  options?: BuildExecutablePayloadOptions,
): BuildExecutablePayloadResult {
  if (!isPlainObject(actionPayload)) {
    return invalid("拟办载荷必须为纯对象（非 null、非数组），无法构建可执行载荷。");
  }
  const base = actionPayload;
  const hasArgvField = base.argv !== undefined && base.argv !== null;
  const hasOpsField = base.ops !== undefined && base.ops !== null;

  const serverWorld = options?.world;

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
        return acceptExistingArgv(base, argv);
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

  return buildFromProposal(base, proposal, serverWorld);
}
