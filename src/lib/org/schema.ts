import { z } from "zod";

/**
 * `world.org_ext` 的数据契约（P1b-1）。
 *
 * 依据 `spec/工单_P1b_组织任职与职权.md` §3「存档数据契约」。
 *
 * 三条设计约束，每条都对应工单里的一句硬要求：
 *
 * 1. **只有一个可编辑来源。** 启用扩展后，组织/岗位/任职只在 `org_ext` 里编辑，
 *    旧引擎要的 `roster.org/post/fen`、首长、路由由**统一适配器**投影出来
 *    （见 `projection.ts`）。不能两边独立编辑——那是两个写源。
 * 2. **ID 不随改名/调职改变。** 所以 ID 是独立字段，不是从名称算出来的哈希。
 *    但**首次映射的 ID 必须可重复生成**（同一存档、同一源数据反复预览不产生新人物），
 *    所以初始播种用「确定性函数」生成一次，之后存下来不变（见 `seed.ts`）。
 * 3. **旧档浏览零写入。** 没有 `org_ext` 时本模块只做只读投影，
 *    绝不写存档、不触发迁移。
 *
 * 人物姓名/派系/忠好**仍从既有角色数据读**（`world.roster` / `world.loy`），
 * 这里只存 `engineName` 绑定，避免两份可编辑来源。
 */

/** 扩展版本。结构变了要升版本并写迁移。 */
export const ORG_SCHEMA_VERSION = 1;

/** 组织：允许空编、改名、调整层级、撤编（撤编保留历史 ID）。 */
export interface OrgUnitRow {
  id: string;
  name: string;
  /** 上级组织 ID。顶层为 null */
  parentId: string | null;
  kind: string;
  /** active=在编；archived=撤编（保留历史引用） */
  status: "active" | "archived";
}

/** 岗位：`name` 不是永久外键——引用一律用 `id`。 */
export interface PositionRow {
  id: string;
  unitId: string;
  name: string;
  /** 职责描述（旧引擎的 `duty`） */
  duties?: string;
  /** 上级岗位 ID（旧引擎的 `boss` 语义） */
  parentPositionId?: string | null;
  /** 该岗位是否首长岗 */
  head?: boolean;
  /** 任职人数上限；缺省视为 1 */
  maxHolders?: number;
  /** 引用常设权力 ID（`powers` 里定义） */
  powerIds?: string[];
}

/**
 * 人物：只存与引擎姓名的绑定，姓名/派系/忠好仍从既有角色数据读。
 *
 * `engineName` 必须唯一；与 `world.roster` 里的姓名一一对应。
 * 旧档重名/冲突要明报，不静默合并。
 */
export interface CharacterRow {
  id: string;
  engineName: string;
  status: "active" | "departed";
}

/**
 * 任职：支持兼任（同一 characterId 多条）。
 *
 * - `startTurn` 含起点；`endTurn` 是**不含终点**的失效回合（工单 §3 明写）。
 * - `primary` 是「兼容投影所需主职」。工单要求**不按数组第一条决定**，
 *   所以这个字段必须显式配置，且同一人同一时刻至多一条为 true。
 */
export interface AppointmentRow {
  id: string;
  characterId: string;
  positionId: string;
  startTurn: number;
  /** 不含终点；缺省 = 无固定到期日，仍受终止条件/撤权约束 */
  endTurn?: number | null;
  /** 兼容单岗位投影用的主职。同一人同一时刻至多一条 */
  primary: boolean;
  /** 旧档任职起未知时，不把计算用的起点展示成史实。 */
  startTurnKnown?: boolean;
  fen?: string;
  /** 来源：seed=技术映射；manual=人工配置；grant=授权附带 */
  source: "seed" | "manual" | "grant";
  status: "active" | "ended";
}

/**
 * 权力：岗位常设权力的定义。
 *
 * 额度带**单位**，工单要求「不混两与万两」。这里用 `unit` 显式记录。
 */
export interface PowerRow {
  id: string;
  /** 来自哪个岗位（岗位常设）或专项（见 grants） */
  positionId?: string;
  /** 允许的事项类别（对应引擎 TYPES），或流程节点（draft/seal/dispatch/handle） */
  actions: string[];
  /** 组织范围；空=本组织，["*"]=不限 */
  unitScope?: string[];
  /** 辖区/对象范围（省名等） */
  objectScope?: string[];
  /** 账本：太仓/内帑/总会；无账本权限则不填 */
  ledger?: string;
  /** 额度上限与单位；不填=不限 */
  limitAmount?: number;
  limitUnit?: "万两" | "万石" | "万人" | "两" | "石";
  /** 依据（谁定的、哪条规则） */
  basis?: string;
  /** 是否允许从此常设权力继续转授；缺省不可转授。 */
  transferable?: boolean;
}

/**
 * 专项授权：可授给人物或岗位，带期限与转授规则。
 *
 * 工单要求：个人授权**不随岗位转交继任者**；岗位授权随有效任职派生。
 */
export interface GrantRow {
  id: string;
  /** 授予方（人物 ID 或岗位 ID）与依据 */
  grantedBy: string;
  basis?: string;
  /** 授予对象：人物 or 岗位 */
  subjectType: "character" | "position";
  subjectId: string;
  /** 授予的权力（引用 `powers.id`），或直接内联一条 */
  powerId: string;
  /** 范围收窄（覆盖 `powers` 里的同名项） */
  objectScope?: string[];
  unitScope?: string[];
  /** 额度收窄 */
  limitAmount?: number;
  limitUnit?: PowerRow["limitUnit"];
  /** 起止：startTurn 含，endTurn 不含 */
  startTurn: number;
  endTurn?: number | null;
  /** 终止条件（自由文本，供人读；判定用 status） */
  terminateOn?: string;
  /** 可否转授 */
  transferable?: boolean;
  status: "active" | "revoked" | "expired";
}

/** 撤权/撤限：保留历史，不删记录。 */
export interface RestrictionRow {
  id: string;
  /** 被限制的授权 ID，或岗位权力（positionId + powerId） */
  grantId?: string;
  positionId?: string;
  powerId?: string;
  /** 收窄/清空的范围 */
  objectScope?: string[];
  unitScope?: string[];
  /** 生效回合（含） */
  effectiveTurn: number;
  basis?: string;
  status: "active" | "lifted";
}

/**
 * 事项要求：主办/协办/督办各自的条件。
 *
 * 工单 §4 要求「主办/协办/督办分别所需条件及缺项」，且**本期不输出虚构百分比**。
 */
export interface RequirementRow {
  /** 事项类别（引擎 TYPES）或流程节点 */
  action: string;
  /** 三种角色的要求 */
  roles: {
    host?: RoleRequirement;
    assist?: RoleRequirement;
    supervise?: RoleRequirement;
  };
}

export interface RoleRequirement {
  /** 该角色要完成什么 */
  task?: string;
  /** 所需权力（`powers.id` 列表，全部满足） */
  needPowerIds?: string[];
  /** 需要的资源（如「银」「粮」；只记要求，不记数值） */
  needResources?: string[];
  /** 是否需要先行审批 */
  needApproval?: boolean;
}

/** 流程节点 → 岗位/权力引用。不把 `piao_posts` 当拟旨/用印权。 */
export interface FlowRoleRow {
  /** draft(拟旨) / review(御览) / seal(用印) / dispatch(传达) / handle(承办) */
  node: "draft" | "review" | "seal" | "dispatch" | "handle";
  /** 可承担该节点的岗位 ID */
  positionIds: string[];
  /** 或需要该权力 */
  needPowerIds?: string[];
}

/** 旧字段与新 ID 的绑定，记录多任职如何投影到旧单岗位契约。 */
export interface LegacyBindingRow {
  engineName: string;
  characterId: string;
  /** 兼容投影用的主职（appointmentId） */
  primaryAppointmentId?: string;
  /** 首次播种时的算法版本，便于日后重算时判断 */
  seedVersion?: number;
}

/** `world.org_ext` 的根。 */
export interface OrgExt {
  schemaVersion: number;
  /** 单调递增；每次变更 +1。并发控制用 */
  revision: number;
  /** 启用时点（回合） */
  enabledAtTurn?: number;
  /** 来源与迁移版本 */
  source?: string;
  units: OrgUnitRow[];
  positions: PositionRow[];
  characters: CharacterRow[];
  appointments: AppointmentRow[];
  powers: PowerRow[];
  grants: GrantRow[];
  restrictions: RestrictionRow[];
  requirements: RequirementRow[];
  flowRoles: FlowRoleRow[];
  legacyBindings: LegacyBindingRow[];
}

/** 空扩展（未启用状态用）。 */
export function emptyOrgExt(): OrgExt {
  return {
    schemaVersion: ORG_SCHEMA_VERSION,
    revision: 0,
    units: [],
    positions: [],
    characters: [],
    appointments: [],
    powers: [],
    grants: [],
    restrictions: [],
    requirements: [],
    flowRoles: [],
    legacyBindings: [],
  };
}

/**
 * 从存档里取 `org_ext`。
 *
 * 只读校验，版本或结构无效明确报错；只有扩展缺失才走旧档。启用/变更在 P1b-2。
 */
const id = z.string().min(1);
const turn = z.number().int().nonnegative();
const scopes = z.array(id).optional();
const endTurn = turn.nullable().optional();
const powerSchema = z.strictObject({
  id, positionId: id.optional(), actions: z.array(id), unitScope: scopes, objectScope: scopes,
  ledger: id.optional(), limitAmount: z.number().finite().nonnegative().optional(),
  limitUnit: z.enum(["万两", "万石", "万人", "两", "石"]).optional(), basis: z.string().optional(), transferable: z.boolean().optional(),
});
const roleRequirement = z.strictObject({ task: z.string().optional(), needPowerIds: scopes,
  needResources: scopes, needApproval: z.boolean().optional() });
const orgSchema = z.strictObject({
  schemaVersion: z.literal(ORG_SCHEMA_VERSION), revision: turn,
  enabledAtTurn: turn.optional(), source: z.string().optional(),
  units: z.array(z.strictObject({ id, name: id, parentId: id.nullable(), kind: id,
    status: z.enum(["active", "archived"]) })).default([]),
  positions: z.array(z.strictObject({ id, unitId: id, name: id, duties: z.string().optional(),
    parentPositionId: id.nullable().optional(), head: z.boolean().optional(),
    maxHolders: z.number().int().positive().optional(), powerIds: scopes })).default([]),
  characters: z.array(z.strictObject({ id, engineName: id, status: z.enum(["active", "departed"]) })).default([]),
  appointments: z.array(z.strictObject({ id, characterId: id, positionId: id, startTurn: turn,
    endTurn, primary: z.boolean(), startTurnKnown: z.boolean().optional(), fen: z.string().optional(),
    source: z.enum(["seed", "manual", "grant"]), status: z.enum(["active", "ended"]) })).default([]),
  powers: z.array(powerSchema).default([]),
  grants: z.array(z.strictObject({ id, grantedBy: id, basis: z.string().optional(),
    subjectType: z.enum(["character", "position"]), subjectId: id, powerId: id,
    objectScope: scopes, unitScope: scopes, limitAmount: z.number().finite().nonnegative().optional(),
    limitUnit: powerSchema.shape.limitUnit, startTurn: turn, endTurn, terminateOn: z.string().optional(),
    transferable: z.boolean().optional(), status: z.enum(["active", "revoked", "expired"]) })).default([]),
  restrictions: z.array(z.strictObject({ id, grantId: id.optional(), positionId: id.optional(), powerId: id.optional(),
    objectScope: scopes, unitScope: scopes, effectiveTurn: turn, basis: z.string().optional(),
    status: z.enum(["active", "lifted"]) })).default([]),
  requirements: z.array(z.strictObject({ action: id, roles: z.strictObject({ host: roleRequirement.optional(),
    assist: roleRequirement.optional(), supervise: roleRequirement.optional() }) })).default([]),
  flowRoles: z.array(z.strictObject({ node: z.enum(["draft", "review", "seal", "dispatch", "handle"]),
    positionIds: z.array(id), needPowerIds: scopes })).default([]),
  legacyBindings: z.array(z.strictObject({ engineName: id, characterId: id,
    primaryAppointmentId: id.optional(), seedVersion: turn.optional() })).default([]),
});

export function readOrgExt(world: Record<string, unknown>): OrgExt | null {
  const raw = world["org_ext"];
  if (raw === undefined || raw === null) return null;
  const result = orgSchema.safeParse(raw);
  if (!result.success) throw new OrgDataError("组织扩展版本或结构无效，请检查存档，未回退旧名册");
  const ext = result.data;
  for (const rows of [ext.units, ext.positions, ext.characters, ext.appointments, ext.powers, ext.grants, ext.restrictions]) {
    if (new Set(rows.map((r) => r.id)).size !== rows.length) throw new OrgDataError("组织扩展存在重复 ID");
  }
  if (new Set(ext.characters.map((c) => c.engineName)).size !== ext.characters.length) throw new OrgDataError("人物姓名绑定冲突");
  for (const unit of ext.units) {
    const seen = new Set<string>([unit.id]);
    let parent = unit.parentId;
    while (parent) {
      if (seen.has(parent)) throw new OrgDataError("组织层级成环");
      seen.add(parent);
      const next = ext.units.find((u) => u.id === parent);
      if (!next) throw new OrgDataError("组织上级不存在");
      parent = next.parentId;
    }
  }
  return ext;
}

/** 已存在的扩展损坏或版本不支持时停止读取，不能静默退回旧权威。 */
export class OrgDataError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "OrgDataError";
  }
}
