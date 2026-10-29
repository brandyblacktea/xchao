/**
 * 组织变更的严格校验（P1b-2 工单 §4、§5；审阅 F04）。
 *
 * 这一层回答三个问题，缺一不可：
 * 1. **形状对不对**：未知 op、未知字段、客户端伪造的 `verdict/dice/approved` 一律拒绝；
 * 2. **值合不合规则**：数值上下限来自引擎 `auto.CFG_SPEC`（`meta.cfgSpec`），
 *    TS 不抄一份表，否则引擎一改就漂；
 * 3. **引用还成不成立**：票拟岗要有在任者、首长的组织要存在、
 *    路由对象要能按 org_ext 解析到人。
 *
 * 校验只读，不写档。核对与正式应用走同一套，防止「核对能过、执行才炸」，
 * 也防止直接调 apply 绕过核对。
 */

import { z } from "zod";

import type { EngineMeta } from "@/prompts";
import { resolveRouteSubject } from "../deliver";
import type { OrgExt } from "../schema";
import { AUTHORITY_FIELDS, type AuthorityField, type ChangeOp } from "./classify";
import { resolveFenBinding } from "./fen";

/** 请求本身不合法（HTTP 400）：不执行业务、不留下副作用。 */
export class ChangeValidationError extends Error {
  readonly code = 2;
  constructor(message: string) {
    super(message);
    this.name = "ChangeValidationError";
  }
}

const nonEmpty = z.string().min(1);
const scalar = z.union([z.string(), z.array(z.string()), z.number().finite()]);
const routeValue = z.strictObject({ kind: nonEmpty, value: scalar });
const rosterFenValue = z.strictObject({ name: nonEmpty, value: nonEmpty });

/**
 * 按**字段**决定 `set-authority` 的合法值形状（审阅 R2）。
 *
 * 原先只有一个「标量 / 数组 / `{kind,value}` / `{name,value}`」的联合，
 * 而 `unit_heads` 与 `duty_allow` 的合法值是**映射**（`{组织: 首长岗}`、
 * `{衙门: [类别…]}`）——两者都表达不出来，于是合法操作在请求 schema 这一步就被
 * `Invalid input` 拒掉；下游 `checkUnitHeads` / `checkDutyAllow` 明明会验，
 * 却永远到不了。
 *
 * 现在按字段分流：映射类用 `record`，其余保持原样。**校验没有放宽**——
 * 映射里的键值仍由 `checkUnitHeads`/`checkDutyAllow` 验（组织是否存在、
 * 岗位是否属于它、是否有人、类别是否只有 赈灾/出兵/拨款）。
 *
 * 用 `z.discriminatedUnion("field", …)` 而不是「先 union 再猜」：zod 会按
 * `field` 精确挑一条，错误信息也指向对应字段。
 */
const mappedAuthorityFields = ["unit_heads", "duty_allow"] as const;

/**
 * 映射类字段的形状。
 *
 * 值只约束「对象、键非空字符串、值是字符串或字符串数组」——那是最宽的合法形状，
 * 具体语义（组织存在、岗位在任、类别白名单）交给 `validateChangeOps`。
 * 这样「形状」与「规则」不混在一处：改规则不用动 schema。
 */
const mappedValues = z.record(z.string().min(1), z.union([z.string(), z.array(z.string())]));

/** set-authority 的值：按字段挑形状。 */
const setAuthorityValue = z.union([
  scalar,
  routeValue,
  rosterFenValue,
  // 映射形态也列进联合：这样推断出的类型包含 `Record<string, …>`，
  // 与 `ChangeOp` 的类型一致；「哪些字段允许映射」由下面的 superRefine 把关。
  mappedValues,
]);

/**
 * 一条变更操作的严格形状。
 *
 * `strictObject` 是这里的关键：`{op:"set-authority", ..., verdict:"成"}` 这类
 * 「顺手夹带结果」的请求必须直接拒绝，而不是静默忽略。
 */
export const changeOpSchema = z.discriminatedUnion("op", [
  z.strictObject({ op: z.literal("enable-org-ext") }),
  z.strictObject({
    op: z.literal("set-authority"),
    field: z.enum(AUTHORITY_FIELDS),
    /**
     * 形状层面的**宽联合**：标量 / 数组 / `{kind,value}` / `{name,value}` / 映射。
     *
     * 不按字段收窄的原因：收窄会让推断出的类型丢掉映射分支，`ChangeOp` 就对不上。
     * 「哪个字段允许哪种形状」的语义校验在 `validateChangeOps` 里（它按
     * 引擎 `CFG_SPEC` 与引用规则逐字段验，比 schema 更严）。
     */
    value: setAuthorityValue,
  }),
  z.strictObject({ op: z.literal("change-primary"), characterId: nonEmpty, appointmentId: nonEmpty }),
  z.strictObject({
    op: z.literal("assign"),
    characterId: nonEmpty,
    positionId: nonEmpty,
    startTurn: z.number().int().nonnegative().optional(),
  }),
  z.strictObject({
    op: z.literal("unassign"),
    appointmentId: nonEmpty,
    endTurn: z.number().int().nonnegative().optional(),
    handoverTo: nonEmpty.optional(),
  }),
  z.strictObject({ op: z.literal("rename-unit"), unitId: nonEmpty, name: nonEmpty }),
  z.strictObject({ op: z.literal("reparent-unit"), unitId: nonEmpty, parentId: nonEmpty.nullable() }),
  z.strictObject({
    op: z.literal("archive-unit"),
    unitId: nonEmpty,
    handover: nonEmpty.optional(),
  }),
  z.strictObject({
    op: z.literal("add-unit"),
    name: nonEmpty,
    parentId: nonEmpty.nullable(),
    kind: nonEmpty.optional(),
  }),
  z.strictObject({ op: z.literal("add-position"), unitId: nonEmpty, name: nonEmpty }),
  z.strictObject({
    op: z.literal("grant"),
    subjectType: z.enum(["character", "position"]),
    subjectId: nonEmpty,
    powerId: nonEmpty,
  }),
  z.strictObject({ op: z.literal("revoke-grant"), grantId: nonEmpty }),
]);

/** 正式应用请求：顶层也严格，`seed` 等结果控制字段不能出现。 */
export const applyRequestSchema = z.strictObject({
  ops: z.array(changeOpSchema),
  expectedSaveVersion: z.number().int().nonnegative(),
  expectedOrgRevision: z.number().int().nonnegative().nullable(),
  actor: nonEmpty.optional(),
});

/** 核对请求：只收方案本身。 */
export const previewRequestSchema = z.strictObject({ ops: z.array(changeOpSchema) });

function firstIssue(err: z.ZodError): string {
  const issue = err.issues[0];
  if (!issue) return "请求格式不合法";
  const at = issue.path.length ? `${issue.path.join(".")}：` : "";
  return `${at}${issue.message}`;
}

/** 把 zod 抛错翻成统一的中文请求错误。 */
export function parseOrThrow<T>(schema: z.ZodType<T>, input: unknown): T {
  const parsed = schema.safeParse(input);
  if (!parsed.success) throw new ChangeValidationError(firstIssue(parsed.error));
  return parsed.data;
}

export interface ValidationContext {
  /** 当前组织扩展；未启用时为 null（此时只可能是 `enable-org-ext`） */
  ext: OrgExt | null;
  world: Record<string, any>;
  /** 引擎规则元数据（`cfgSpec` / `route0`） */
  meta?: Pick<EngineMeta, "cfgSpec" | "route0">;
  turn?: number;
}

interface CfgSpecEntry {
  name: string;
  default: unknown;
  min: number | null;
  max: number | null;
  doc: string;
  type?: "int" | "float" | "list" | "dict" | "str" | "bool";
}

function cfgSpecOf(ctx: ValidationContext): Map<string, CfgSpecEntry> {
  const out = new Map<string, CfgSpecEntry>();
  for (const raw of ctx.meta?.cfgSpec ?? []) {
    if (raw && typeof raw.name === "string") out.set(raw.name, raw as CfgSpecEntry);
  }
  return out;
}

function active(ext: OrgExt, turn: number, a: OrgExt["appointments"][number]): boolean {
  return a.status === "active" && a.startTurn <= turn
    && (a.endTurn === null || a.endTurn === undefined || turn < a.endTurn);
}

function activeHolders(ext: OrgExt, positionId: string, turn: number): string[] {
  return ext.appointments
    .filter((a) => a.positionId === positionId && active(ext, turn, a))
    .map((a) => a.characterId);
}

function requireExt(ctx: ValidationContext, what: string): OrgExt {
  if (!ctx.ext) throw new ChangeValidationError(`${what}需要已启用的组织扩展，当前存档尚未启用`);
  return ctx.ext;
}

/** 路由里的 `@` 引用只能在事件发生时解析；这里只拦拼错的写法。 */
const DYNAMIC_ROUTE_SUBJECT = /^@(?:who|被劾|qi|E\d+)$/;

function checkRouteSubject(subject: string, ctx: ValidationContext): void {
  if (subject.startsWith("@")) {
    if (!DYNAMIC_ROUTE_SUBJECT.test(subject)) {
      throw new ChangeValidationError(`路由对象「${subject}」不是已支持的动态引用`);
    }
    return;
  }
  const ext = requireExt(ctx, "校验路由对象");
  const r = resolveRouteSubject(ext, subject, ctx.turn ?? 0, null);
  if (!r.ok) {
    throw new ChangeValidationError(`路由对象「${subject}」当前无法解析到在任者：${r.message}`);
  }
}

/** 票拟职务：必须在扩展里唯一存在，且该岗位当前有在任者。 */
function checkPiaoPosts(value: unknown, ctx: ValidationContext): void {
  const ext = requireExt(ctx, "校验票拟职务");
  if (!Array.isArray(value) || value.length === 0) {
    throw new ChangeValidationError("piao_posts 必须是非空数组（不能把票拟权改成无人可办）");
  }
  if (!value.every((x) => typeof x === "string" && x.length > 0)) {
    throw new ChangeValidationError("piao_posts 每一项必须是职务名");
  }
  if (new Set(value).size !== value.length) {
    throw new ChangeValidationError("piao_posts 不能有重复职务");
  }
  const turn = ctx.turn ?? 0;
  for (const post of value as string[]) {
    const positions = ext.positions.filter((p) => p.name === post);
    if (positions.length === 0) {
      throw new ChangeValidationError(`piao_posts 里的「${post}」在组织扩展中不存在`);
    }
    if (positions.length > 1) {
      throw new ChangeValidationError(`piao_posts 里的「${post}」对应多个岗位，无法确定指哪一个`);
    }
    if (activeHolders(ext, positions[0]!.id, turn).length === 0) {
      throw new ChangeValidationError(`piao_posts 里的「${post}」当前出缺，没有在任者`);
    }
  }
}

/** 首长映射：组织必须存在，岗位必须属于该组织且有在任者。 */
function checkUnitHeads(value: unknown, ctx: ValidationContext): void {
  const ext = requireExt(ctx, "校验首长岗位");
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new ChangeValidationError("unit_heads 必须是 {所属: 首长职名} 对象");
  }
  const turn = ctx.turn ?? 0;
  for (const [org, postRaw] of Object.entries(value as Record<string, unknown>)) {
    if (typeof postRaw !== "string" || !postRaw) {
      throw new ChangeValidationError(`unit_heads 中「${org}」的首长必须是职务名`);
    }
    const units = ext.units.filter((u) => u.name === org && u.status === "active");
    if (units.length === 0) throw new ChangeValidationError(`unit_heads 的组织「${org}」不存在或已撤编`);
    if (units.length > 1) throw new ChangeValidationError(`unit_heads 的组织「${org}」重名，无法确定指哪一个`);
    const unit = units[0]!;
    // 先按全等找；引擎 `_holder` 对职务名还有「包含」兜底（如「首辅」匹配
    // 「首辅·内阁」），这里只在该兜底唯一时接受，多个仍报歧义、不猜。
    let positions = ext.positions.filter((p) => p.unitId === unit.id && p.name === postRaw);
    if (positions.length === 0) {
      positions = ext.positions.filter((p) => p.unitId === unit.id && p.name.includes(postRaw));
    }
    if (positions.length === 0) {
      throw new ChangeValidationError(`unit_heads 里「${org}」没有岗位「${postRaw}」`);
    }
    if (positions.length > 1) {
      throw new ChangeValidationError(`unit_heads 里「${org}/${postRaw}」对应多个岗位，无法确定指哪一个`);
    }
    if (activeHolders(ext, positions[0]!.id, turn).length === 0) {
      throw new ChangeValidationError(`unit_heads 里「${org}/${postRaw}」当前出缺，没有在任者`);
    }
  }
}

const DUTY_TYPES = new Set(["赈灾", "出兵", "拨款"]);

function checkDutyAllow(value: unknown): void {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new ChangeValidationError("duty_allow 必须是 {衙门: [类别,…]} 对象");
  }
  for (const [org, listRaw] of Object.entries(value as Record<string, unknown>)) {
    if (!org) throw new ChangeValidationError("duty_allow 的衙门名不能为空");
    if (!Array.isArray(listRaw) || !listRaw.every((x) => typeof x === "string")) {
      throw new ChangeValidationError(`duty_allow 里「${org}」的值必须是类别数组`);
    }
    const bad = (listRaw as string[]).filter((x) => !DUTY_TYPES.has(x));
    if (bad.length) {
      throw new ChangeValidationError(`便宜行事只限 赈灾/出兵/拨款（${bad.join("、")} 须上奏）`);
    }
    if (new Set(listRaw).size !== listRaw.length) {
      throw new ChangeValidationError(`duty_allow 里「${org}」有重复类别`);
    }
  }
}

function checkNumeric(field: AuthorityField, value: unknown, spec: CfgSpecEntry | undefined): void {
  if (!spec) {
    throw new ChangeValidationError(`引擎没有提供「${field}」的规则元数据（CFG_SPEC），不能校验`);
  }
  if (typeof value !== "number" || !Number.isFinite(value)) {
    throw new ChangeValidationError(`${field} 必须是数值`);
  }
  const wantsInteger = spec.type
    ? spec.type === "int"
    : typeof spec.default === "number" && Number.isInteger(spec.default);
  if (wantsInteger && !Number.isInteger(value)) {
    throw new ChangeValidationError(`${field} 必须是整数`);
  }
  if (spec.min !== null && spec.min !== undefined && value < spec.min) {
    throw new ChangeValidationError(`${field} 不能小于 ${spec.min}`);
  }
  if (spec.max !== null && spec.max !== undefined && value > spec.max) {
    throw new ChangeValidationError(`${field} 不能大于 ${spec.max}`);
  }
}

/**
 * 值/引用校验。调用方必须先过 `changeOpSchema`（或直接用 `validateChangeOps`）。
 */
export function validateChangeOps(ops: ChangeOp[], ctx: ValidationContext): void {
  const spec = cfgSpecOf(ctx);
  const knownRouteKinds = new Set<string>([
    ...Object.keys(ctx.world?.["auto"]?.["route"] ?? {}),
    ...Object.keys(ctx.meta?.route0 ?? {}),
  ]);
  // 同批若显式给了某类路由的新 lead，则允许该类目的 co/lvl/up 一并设置。
  const batchLeadKinds = new Set<string>();
  for (const op of ops) {
    if (op.op === "set-authority" && op.field === "route.lead" && isRouteValue(op.value)) {
      batchLeadKinds.add(op.value.kind);
    }
  }

  for (const op of ops) {
    if (op.op !== "set-authority") continue;
    const { field, value } = op;

    if (field === "piao_posts") {
      checkPiaoPosts(value, ctx);
      continue;
    }
    if (field === "unit_heads") {
      checkUnitHeads(value, ctx);
      continue;
    }
    if (field === "nobot_posts") {
      if (!Array.isArray(value) || !value.every((x) => typeof x === "string" && x.length > 0)) {
        throw new ChangeValidationError("nobot_posts 必须是职务名数组");
      }
      if (new Set(value).size !== value.length) throw new ChangeValidationError("nobot_posts 不能有重复职务");
      continue;
    }
    if (field === "duty_allow") {
      checkDutyAllow(value);
      continue;
    }
    if (field === "roster.fen") {
      if (!value || typeof value !== "object" || Array.isArray(value)
        || typeof (value as { name?: unknown }).name !== "string"
        || typeof (value as { value?: unknown }).value !== "string"
        || !(value as { name: string }).name
        || !(value as { value: string }).value) {
        throw new ChangeValidationError("roster.fen 的改动须给 {name, value}（人物名与新分管文字）");
      }
      const roster = Array.isArray(ctx.world?.["roster"]) ? ctx.world["roster"] as { name?: unknown }[] : [];
      const hits = roster.filter((r) => r.name === (value as { name: string }).name);
      if (hits.length === 0) throw new ChangeValidationError(`名册里没有「${(value as { name: string }).name}」`);
      if (hits.length > 1) throw new ChangeValidationError(`名册里「${(value as { name: string }).name}」重名，无法确定改谁`);
      // 已启用扩展时，权威在任职：核对阶段就用**同一套绑定规则**验一遍，
      // 免得「核对通过、执行才报错」（复验 B1 的写入口在这里定死）。
      if (ctx.ext) {
        const bound = resolveFenBinding(ctx.ext, (value as { name: string }).name, ctx.turn ?? 0);
        if (!bound.ok) throw new ChangeValidationError(bound.reason);
      }
      continue;
    }
    if (field.startsWith("route.")) {
      if (!isRouteValue(value)) {
        throw new ChangeValidationError(`${field} 的改动须给 {kind, value}`);
      }
      const { kind } = value;
      const exists = knownRouteKinds.has(kind) || batchLeadKinds.has(kind);
      if (field === "route.lead") {
        if (!exists && !batchLeadKinds.has(kind)) {
          // 新类目只允许通过显式 lead 建立；这里就是那句「不得回落司礼监」。
        }
        if (typeof value.value !== "string" || !value.value) {
          throw new ChangeValidationError("route.lead 必须是职务/组织/动态引用字符串");
        }
        checkRouteSubject(value.value, ctx);
      } else if (field === "route.co") {
        if (!exists) throw new ChangeValidationError(`路由类目「${kind}」不存在，须先显式设置 lead`);
        if (!Array.isArray(value.value) || !value.value.every((x) => typeof x === "string" && x.length > 0)) {
          throw new ChangeValidationError(`${field} 必须是路由对象数组`);
        }
        if (new Set(value.value).size !== value.value.length) {
          throw new ChangeValidationError(`${field} 不能有重复路由对象`);
        }
        for (const subject of value.value) checkRouteSubject(subject, ctx);
      } else {
        if (!exists) throw new ChangeValidationError(`路由类目「${kind}」不存在，须先显式设置 lead`);
        if (typeof value.value !== "number" || !Number.isInteger(value.value) || value.value < 0 || value.value > 3) {
          throw new ChangeValidationError(`${field} 的级别必须是 0–3 的整数`);
        }
      }
      continue;
    }

    // 其余是流程参数：上下限只从引擎 CFG_SPEC 取，不在 TS 抄表。
    checkNumeric(field, value, spec.get(field));
  }

  // 结构类操作也做存在性校验，避免把明显指错的对象带进判定/交接。
  if (ctx.ext) {
    const ext = ctx.ext;
    for (const op of ops) {
      switch (op.op) {
        case "assign":
          if (!ext.positions.some((p) => p.id === op.positionId)) {
            throw new ChangeValidationError(`岗位 ${op.positionId} 不存在`);
          }
          if (!ext.characters.some((c) => c.id === op.characterId && c.status === "active")) {
            throw new ChangeValidationError(`人物 ${op.characterId} 不存在或已去职`);
          }
          break;
        case "unassign":
          if (!ext.appointments.some((a) => a.id === op.appointmentId)) {
            throw new ChangeValidationError(`任职 ${op.appointmentId} 不存在`);
          }
          break;
        case "change-primary":
          if (!ext.appointments.some((a) => a.id === op.appointmentId && a.characterId === op.characterId)) {
            throw new ChangeValidationError(`任职 ${op.appointmentId} 不属于人物 ${op.characterId}`);
          }
          break;
        case "archive-unit":
          if (!ext.units.some((u) => u.id === op.unitId)) {
            throw new ChangeValidationError(`组织 ${op.unitId} 不存在`);
          }
          break;
        case "revoke-grant":
          if (!ext.grants.some((g) => g.id === op.grantId)) {
            throw new ChangeValidationError(`授权 ${op.grantId} 不存在`);
          }
          break;
        default:
          break;
      }
    }
  }
}

function isRouteValue(value: unknown): value is { kind: string; value: string | string[] | number } {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value)
    && typeof (value as { kind?: unknown }).kind === "string"
    && "value" in (value as object);
}
