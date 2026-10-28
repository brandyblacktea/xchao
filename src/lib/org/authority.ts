/** 权限只读派生：保留每条来源的范围/额度关联，撤限在合并前逐来源处理。 */
import type { AppointmentRow, GrantRow, OrgExt, PowerRow, RequirementRow, RestrictionRow } from "./schema";

export interface EffectivePower {
  powerId: string;
  actions: string[];
  source: "position" | "grant-character" | "grant-position";
  sourceId: string;
  unitScope: string[];
  objectScope: string[];
  excludedUnitScope?: string[];
  excludedObjectScope?: string[];
  ledger?: string;
  limitAmount?: number;
  limitUnit?: string;
  basis?: string;
}
export type RoleReadiness = "ready" | "need-assist" | "need-approval" | "need-grant" | "no-power" | "missing-config" | "need-context" | "need-resources";
export interface RoleCheck {
  role: "host" | "assist" | "supervise";
  task?: string;
  readiness: RoleReadiness;
  reasons: string[];
  satisfiedBy: string[];
}
export interface CharacterAuthority {
  characterId: string;
  appointments: AppointmentRow[];
  /** 同一权力可保留多个来源/范围片段，不相乘、不累加额度。 */
  powers: EffectivePower[];
  conflicts: string[];
  unconfigured: string[];
  turn: number;
  orgRevision: number;
}
export interface ActionAuthority { action: string; roles: RoleCheck[]; turn: number; orgRevision: number }
export interface ResolveInput { ext: OrgExt; characterId: string; turn: number; appointmentId?: string }

function unitActive(ext: OrgExt, unitId: string): boolean {
  const seen = new Set<string>();
  let current: string | null = unitId;
  while (current) {
    if (seen.has(current)) return false;
    seen.add(current);
    const unit = ext.units.find((u) => u.id === current);
    if (!unit || unit.status !== "active") return false;
    current = unit.parentId;
  }
  return true;
}
export function activeAppointments(ext: OrgExt, characterId: string, turn: number): AppointmentRow[] {
  if (!ext.characters.some((c) => c.id === characterId && c.status === "active")) return [];
  return ext.appointments.filter((a) => a.characterId === characterId && a.status === "active"
    && a.startTurn <= turn && (a.endTurn == null || turn < a.endTurn)
    && ext.positions.some((p) => p.id === a.positionId && unitActive(ext, p.unitId)));
}
export function grantActive(g: GrantRow, turn: number): boolean {
  return g.status === "active" && g.startTurn <= turn && (g.endTurn == null || turn < g.endTurn);
}
export function restrictionActive(r: RestrictionRow, turn: number): boolean { return r.status === "active" && r.effectiveTurn <= turn; }

interface Range { scope: string[]; excluded: string[] }
const range = (scope: string[], excluded: string[] = []): Range => ({ scope, excluded });
const contains = (r: Range, x: string): boolean => (r.scope.includes("*") || r.scope.includes(x)) && !r.excluded.includes(x);
function intersection(a: Range, b: Range): Range {
  const scope = a.scope.includes("*") ? b.scope : b.scope.includes("*") ? a.scope : a.scope.filter((x) => b.scope.includes(x));
  const excluded = [...new Set([...a.excluded, ...b.excluded])];
  return range(scope.filter((x) => x === "*" || !excluded.includes(x)), excluded);
}
function difference(a: Range, b: Range): Range {
  if (b.scope.includes("*")) return range(b.excluded.filter((x) => contains(a, x)));
  const removed = b.scope.filter((x) => contains(b, x));
  return a.scope.includes("*") ? range(["*"], [...new Set([...a.excluded, ...removed])])
    : range(a.scope.filter((x) => !removed.includes(x)), a.excluded);
}
const unitsOf = (p: EffectivePower) => range(p.unitScope, p.excludedUnitScope);
const objectsOf = (p: EffectivePower) => range(p.objectScope, p.excludedObjectScope);
function withRanges(p: EffectivePower, u: Range, o: Range): EffectivePower {
  return { ...p, unitScope: u.scope, objectScope: o.scope, excludedUnitScope: u.excluded, excludedObjectScope: o.excluded };
}
const nonempty = (p: EffectivePower) => p.unitScope.length > 0 && p.objectScope.length > 0 && p.actions.length > 0;

/** 单位先换算再比较；不同资源维度不能比较数值。 */
const AMOUNT_UNITS: Record<string, [string, number]> = { 万两: ["银", 10000], 两: ["银", 1], 万石: ["粮", 10000], 石: ["粮", 1], 万人: ["兵", 10000] };
function convert(amount: number, from: string | undefined, to: string | undefined): number | null {
  if (!from || !to || !Object.hasOwn(AMOUNT_UNITS, from) || !Object.hasOwn(AMOUNT_UNITS, to)) return null;
  const a = AMOUNT_UNITS[from]!, b = AMOUNT_UNITS[to]!;
  return a[0] === b[0] ? amount * a[1] / b[1] : null;
}
function cap(base: EffectivePower, amount: number | undefined, unit: string | undefined): EffectivePower | null {
  if (amount === undefined) return base;
  const target = base.limitUnit ?? unit;
  const value = convert(amount, unit ?? target, target);
  if (value === null || !Number.isFinite(value)) return null;
  return { ...base, limitUnit: target, limitAmount: base.limitAmount === undefined ? value : Math.min(base.limitAmount, value) };
}
function narrow(base: EffectivePower, grant: GrantRow): EffectivePower | null {
  const p = withRanges(base,
    grant.unitScope === undefined ? unitsOf(base) : intersection(unitsOf(base), range(grant.unitScope)),
    grant.objectScope === undefined ? objectsOf(base) : intersection(objectsOf(base), range(grant.objectScope)));
  return cap(p, grant.limitAmount, grant.limitUnit);
}
function restrict(p: EffectivePower, r: RestrictionRow): EffectivePower[] {
  const unitHit = intersection(unitsOf(p), range(r.unitScope ?? ["*"]));
  const objectHit = intersection(objectsOf(p), range(r.objectScope ?? ["*"]));
  if (!unitHit.scope.length || !objectHit.scope.length) return [p];
  // 矩形范围相减：只撤交集，不把其他组织或其他对象一起撤掉。
  return [withRanges(p, difference(unitsOf(p), unitHit), objectsOf(p)),
    withRanges(p, unitHit, difference(objectsOf(p), objectHit))].filter(nonempty);
}

export function resolveCharacterAuthority(input: ResolveInput): CharacterAuthority { return resolve(input, new Set()); }
function resolve(input: ResolveInput, trail: Set<string>): CharacterAuthority {
  const { ext, characterId, turn } = input;
  const out: CharacterAuthority = { characterId, appointments: [], powers: [], conflicts: [], unconfigured: [], turn, orgRevision: ext.revision };
  if (trail.has(characterId)) { out.conflicts.push("授权来源成环"); return out; }
  const character = ext.characters.find((c) => c.id === characterId);
  if (!character || character.status !== "active") { out.conflicts.push("人物不存在或已离任"); return out; }
  const nextTrail = new Set([...trail, characterId]);
  const all = activeAppointments(ext, characterId, turn);
  out.appointments = input.appointmentId ? all.filter((a) => a.id === input.appointmentId) : all;
  if (input.appointmentId && out.appointments.length === 0) { out.conflicts.push("指定任职当前无效"); return out; }
  const positions = new Set(out.appointments.map((a) => a.positionId));
  const definition = (p: PowerRow, source: EffectivePower["source"], sourceId: string): EffectivePower => {
    const ownerUnits = new Set(ext.positions.filter((pos) => pos.id === p.positionId || pos.powerIds?.includes(p.id)).map((pos) => pos.unitId));
    const sourceUnit = source === "position" ? ext.positions.find((pos) => pos.id === sourceId)?.unitId : undefined;
    return { powerId: p.id, source, sourceId, actions: [...p.actions],
      unitScope: p.unitScope?.length ? [...p.unitScope] : sourceUnit ? [sourceUnit] : ownerUnits.size === 1 ? [...ownerUnits] : [], objectScope: p.objectScope === undefined ? ["*"] : [...p.objectScope],
      ledger: p.ledger, limitAmount: p.limitAmount, limitUnit: p.limitUnit, basis: p.basis };
  };
  for (const id of positions) {
    const pos = ext.positions.find((p) => p.id === id)!;
    if (!pos.powerIds?.length) out.unconfigured.push(`岗位「${pos.name}」未配置常设权力`);
    for (const pid of pos.powerIds ?? []) {
      const p = ext.powers.find((p) => p.id === pid);
      if (!p || (p.positionId && p.positionId !== pos.id)) { out.unconfigured.push(`岗位权力 ${pid} 的来源无效`); continue; }
      const value = definition(p, "position", pos.id);
      if (nonempty(value)) out.powers.push(value); else out.unconfigured.push(`权力 ${pid} 范围未配置`);
    }
  }
  for (const g of ext.grants) {
    const matches = g.subjectType === "character" ? g.subjectId === characterId : positions.has(g.subjectId);
    if (!matches || !grantActive(g, turn)) continue;
    if (g.terminateOn?.trim()) { out.unconfigured.push(`授权 ${g.id} 的终止条件尚未结构化核验`); continue; }
    const p = ext.powers.find((p) => p.id === g.powerId);
    if (!p) { out.unconfigured.push(`授权 ${g.id} 引用未知权力`); continue; }
    const base = definition(p, g.subjectType === "character" ? "grant-character" : "grant-position", g.id);
    const narrowed = narrow(base, g);
    if (!narrowed) { out.conflicts.push(`授权 ${g.id} 额度单位不兼容或未配置`); continue; }
    const root = g.grantedBy === "c_emperor" || g.grantedBy === "emperor";
    if (root) { if (nonempty(narrowed)) out.powers.push(narrowed); continue; }
    const donors = ext.characters.filter((c) => c.id === g.grantedBy || activeAppointments(ext, c.id, turn).some((a) => a.positionId === g.grantedBy));
    let accepted = false;
    for (const donor of donors) {
      for (const source of resolve({ ext, characterId: donor.id, turn }, nextTrail).powers) {
        const canTransfer = source.source === "position" ? p.transferable === true : ext.grants.find((x) => x.id === source.sourceId)?.transferable === true;
        if (source.powerId !== p.id || !canTransfer) continue;
        const within = withRanges(narrowed, intersection(unitsOf(narrowed), unitsOf(source)), intersection(objectsOf(narrowed), objectsOf(source)));
        const limited = cap(within, source.limitAmount, source.limitUnit);
        if (limited && nonempty(limited)) { out.powers.push(limited); accepted = true; }
      }
    }
    if (!accepted) out.conflicts.push(`授权 ${g.id} 的授予方无可转授权力`);
  }
  for (const r of ext.restrictions.filter((r) => restrictionActive(r, turn))) {
    out.powers = out.powers.flatMap((p) => {
      const hit = r.grantId ? p.sourceId === r.grantId : !!r.powerId && p.powerId === r.powerId
        && (!r.positionId || p.source === "position" && p.sourceId === r.positionId);
      return hit ? restrict(p, r) : [p];
    });
  }
  // 精确去重不合并范围轴，也不把受限授权变成对其他来源的隐式撤权。
  out.powers = [...new Map(out.powers.filter(nonempty).map((p) => [JSON.stringify(p), p])).values()];
  return out;
}

export interface ActionContext {
  unitId?: string; object?: string; ledger?: string; amount?: number; amountUnit?: string;
  approved?: boolean; resourcesVerified?: boolean;
}
export function resolveActionAuthority(input: ResolveInput & ActionContext & { action: string; requirement?: RequirementRow }): ActionAuthority {
  const authority = resolveCharacterAuthority(input);
  const req = input.requirement ?? input.ext.requirements.find((r) => r.action === input.action);
  const roles: RoleCheck[] = [];
  const validCharacter = input.ext.characters.some((c) => c.id === input.characterId && c.status === "active");
  const validAppointment = !input.appointmentId || authority.appointments.some((a) => a.id === input.appointmentId);
  for (const role of ["host", "assist", "supervise"] as const) {
    const need = req?.roles[role];
    const result: RoleCheck = { role, task: need?.task, readiness: "missing-config", reasons: [], satisfiedBy: [] };
    if (!validCharacter || !validAppointment) { result.readiness = "no-power"; result.reasons.push("人物或指定任职当前无效"); roles.push(result); continue; }
    if (!need || need.needPowerIds === undefined) { result.reasons.push("该事项角色的权力要求未配置"); roles.push(result); continue; }
    let contextMissing = false;
    for (const pid of need.needPowerIds) {
      const candidates = authority.powers.filter((p) => p.powerId === pid && p.actions.includes(input.action));
      const usable = candidates.some((p) => {
        if (input.unitId && !input.ext.units.some((u) => u.id === input.unitId && unitActive(input.ext, u.id))) return false;
        if (input.amount !== undefined && (!Number.isFinite(input.amount) || input.amount < 0)) return false;
        if (!input.unitId && (!p.unitScope.includes("*") || p.excludedUnitScope?.length)) { contextMissing = true; return false; }
        if (!input.object && (!p.objectScope.includes("*") || p.excludedObjectScope?.length)) { contextMissing = true; return false; }
        if (p.ledger && !input.ledger) { contextMissing = true; return false; }
        if (p.limitAmount !== undefined && input.amount === undefined) { contextMissing = true; return false; }
        if (input.unitId && !contains(unitsOf(p), input.unitId)) return false;
        if (input.object && !contains(objectsOf(p), input.object)) return false;
        if (input.ledger && p.ledger !== input.ledger) return false;
        if (p.limitAmount !== undefined && input.amount !== undefined) {
          const value = convert(input.amount, input.amountUnit, p.limitUnit);
          if (value === null || !Number.isFinite(value) || value < 0 || value > p.limitAmount) return false;
        }
        return true;
      });
      if (usable) result.satisfiedBy.push(pid); else result.reasons.push(`缺少适用本事项范围/账本/额度的权力 ${pid}`);
    }
    if (contextMissing && result.satisfiedBy.length < need.needPowerIds.length) result.readiness = "need-context";
    else result.readiness = result.reasons.length ? "need-grant" : "ready";
    if (need.needResources?.length && !input.resourcesVerified) { result.reasons.push("所需资源尚未核验"); result.readiness = "need-resources"; }
    if (need.needApproval && !input.approved) { result.reasons.push("须先取得审批"); result.readiness = "need-approval"; }
    roles.push(result);
  }
  return { action: input.action, roles, turn: input.turn, orgRevision: input.ext.revision };
}
export const READINESS_CN: Record<RoleReadiness, string> = {
  ready: "可办", "need-assist": "需协办", "need-approval": "需审批", "need-grant": "需补授权",
  "no-power": "无权办", "missing-config": "待配置", "need-context": "待核验事项范围", "need-resources": "待核验资源",
};
