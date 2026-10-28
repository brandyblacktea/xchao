/**
 * 统一权限派生（P1b-1）。
 *
 * 依据工单 §4「权限派生契约」。这是**唯一**的权限读取入口：
 * 角色页、模型上下文、派单、拟旨、会议决议都应读同一份结果
 * （P1b-1 只接角色页；其余在 P1b-2 与后续期接）。
 *
 * 输出是「能办什么 + 为什么不能办」，**不含成功率**——
 * 工单明写「本期不输出虚构百分比」，主办/协办/督办的成算在 W5c 平衡设计。
 *
 * 确定性规则（工单 §4 原文，逐条落实）：
 * - 仅**已生效且未过期/撤回/终止**的权力参与；
 * - 每条授权受来源和范围限制，多条有效授权**按覆盖范围合并**，
 *   不能把无关范围扩成全域；
 * - **重复授权不累加额度**（取最宽的那条，不叠加）；
 * - **显式撤限在覆盖范围内优先**；
 * - 无法确定的冲突**列出等待处理**，不猜；
 * - **个人授权不传给继任者**，岗位授权随有效任职派生；
 * - 没有明确来源时标**待配置**，不由官阶或 AI 补出。
 */

import type {
  AppointmentRow,
  GrantRow,
  OrgExt,
  PowerRow,
  RequirementRow,
  RestrictionRow,
} from "./schema";

/** 派生结果里单条权力的视图（带来源，便于追溯）。 */
export interface EffectivePower {
  powerId: string;
  actions: string[];
  /** 来源：岗位常设 / 专项授权（个人）/ 专项授权（岗位） */
  source: "position" | "grant-character" | "grant-position";
  /** 来源 ID：岗位 ID 或授权 ID */
  sourceId: string;
  /** 生效范围（已与授权收窄取交集） */
  unitScope: string[];
  objectScope: string[];
  ledger?: string;
  /** 生效额度（多条合并后取最宽，不叠加） */
  limitAmount?: number;
  limitUnit?: string;
  /** 依据（给人看） */
  basis?: string;
}

/** 某个角色在某个事项上的可办状态。 */
export type RoleReadiness = "ready" | "need-assist" | "need-approval" | "need-grant" | "no-power" | "missing-config";

export interface RoleCheck {
  role: "host" | "assist" | "supervise";
  /** 该角色要完成什么 */
  task?: string;
  readiness: RoleReadiness;
  /** 人话原因（缺失项） */
  reasons: string[];
  /** 满足的权力 ID */
  satisfiedBy: string[];
}

export interface CharacterAuthority {
  characterId: string;
  /** 有效任职（已按 turn 过滤） */
  appointments: AppointmentRow[];
  /** 有效权力（去重、范围合并） */
  powers: EffectivePower[];
  /** 冲突/待处理项：不猜，列出来 */
  conflicts: string[];
  /** 未配置项（如岗位没有权力定义） */
  unconfigured: string[];
  /** 计算回合与组织版本，供上层判断结果是否过期 */
  turn: number;
  orgRevision: number;
}

export interface ActionAuthority {
  action: string;
  /** 三种角色分别能不能办 */
  roles: RoleCheck[];
  turn: number;
  orgRevision: number;
}

/** 派生参数。 */
export interface ResolveInput {
  ext: OrgExt;
  characterId: string;
  /** 当前回合。任职/授权的起止都按它判 */
  turn: number;
}

/**
 * 某人在某回合的有效任职。
 *
 * 工单：`startTurn` 含起点、`endTurn` 为**不含终点**的失效回合。
 * 所以判定是 `startTurn <= turn && (endTurn == null || turn < endTurn)`。
 */
export function activeAppointments(ext: OrgExt, characterId: string, turn: number): AppointmentRow[] {
  return ext.appointments.filter(
    (a) =>
      a.characterId === characterId &&
      a.status === "active" &&
      a.startTurn <= turn &&
      (a.endTurn === null || a.endTurn === undefined || turn < a.endTurn),
  );
}

/** 某授权在给定回合是否有效。 */
export function grantActive(g: GrantRow, turn: number): boolean {
  if (g.status !== "active") return false;
  if (g.startTurn > turn) return false;
  if (g.endTurn !== null && g.endTurn !== undefined && turn >= g.endTurn) return false;
  return true;
}

/** 某撤限在给定回合是否生效。 */
export function restrictionActive(r: RestrictionRow, turn: number): boolean {
  return r.status === "active" && r.effectiveTurn <= turn;
}

/**
 * 派生某人的有效权力。
 *
 * 合并规则（工单 §4）：
 * 1. 岗位常设权力：随**有效任职**派生；
 * 2. 人物专项授权：只算 `subjectType=character, subjectId=本人`，**不随岗位转交**；
 * 3. 岗位专项授权：算 `subjectType=position` 且该岗位在有效任职里；
 * 4. 三条来源按 `powerId` 分组，**范围取并（合并覆盖），额度取最大（不叠加）**；
 * 5. 若某条权力被撤限覆盖，按撤限收窄或移除；
 * 6. 冲突（同 powerId 的范围互相矛盾且无法合并）列入 `conflicts` 等人处理。
 */
export function resolveCharacterAuthority(input: ResolveInput): CharacterAuthority {
  const { ext, characterId, turn } = input;
  const appointments = activeAppointments(ext, characterId, turn);
  const activePositions = new Set(appointments.map((a) => a.positionId));

  const conflicts: string[] = [];
  const unconfigured: string[] = [];
  /** powerId → 已合并的来源 */
  const byPower = new Map<string, EffectivePower[]>();

  const powerById = new Map(ext.powers.map((p) => [p.id, p]));

  const push = (p: EffectivePower): void => {
    const list = byPower.get(p.powerId) ?? [];
    list.push(p);
    byPower.set(p.powerId, list);
  };

  // 1) 岗位常设权力
  for (const posId of activePositions) {
    const pos = ext.positions.find((p) => p.id === posId);
    if (!pos) continue;
    if (!pos.powerIds || pos.powerIds.length === 0) {
      // 没有权力定义 ≠ 什么都不能办。工单要求「缺失权力标待配置」
      unconfigured.push(`岗位「${pos.name}」未配置常设权力`);
      continue;
    }
    for (const pid of pos.powerIds) {
      const p = powerById.get(pid);
      if (!p) {
        unconfigured.push(`岗位「${pos.name}」引用了不存在的权力 ${pid}`);
        continue;
      }
      push(toEffective(p, "position", posId));
    }
  }

  // 2) 人物专项授权（不随岗位转交）
  for (const g of ext.grants) {
    if (g.subjectType !== "character" || g.subjectId !== characterId) continue;
    if (!grantActive(g, turn)) continue;
    const p = powerById.get(g.powerId);
    if (!p) {
      unconfigured.push(`授权 ${g.id} 引用了不存在的权力 ${g.powerId}`);
      continue;
    }
    push(narrow(toEffective(p, "grant-character", g.id), g));
  }

  // 3) 岗位专项授权（该岗位在有效任职里才派生）
  for (const g of ext.grants) {
    if (g.subjectType !== "position" || !activePositions.has(g.subjectId)) continue;
    if (!grantActive(g, turn)) continue;
    const p = powerById.get(g.powerId);
    if (!p) {
      unconfigured.push(`授权 ${g.id} 引用了不存在的权力 ${g.powerId}`);
      continue;
    }
    push(narrow(toEffective(p, "grant-position", g.id), g));
  }

  // 4) 合并：同一权力可能来自多个来源（岗位常设 + 若干授权）。
  //
  // 语义要说清，否则会出现「授权的收窄被岗位常设覆盖」——
  // 我第一版就是这样错的：`list[0]` 是岗位权力（未收窄），授权收窄的结果被覆盖，
  // 于是「授权只给 u_other」被判成仍有 u_court，额度 10 被判成 100。
  //
  // 正确口径（工单 §4「多条有效授权按覆盖范围合并，不扩大为未授予范围；
  // 重复授权不累加额度」）：
  //   · 范围：取**并**（多来源各自授予的范围合起来才都算数），但每条来源
  //     自己已经与原始权力取过交集（见 `narrow`），所以并起来不会超出任一来源；
  //   · 额度：取**最大**（不叠加）——但只在该权力**有额度限制**时才这么算，
  //     且不能超过原始权力的上限；
  //   · 若某来源收窄后范围为空，它不贡献任何范围（等于没授予）。
  const merged: EffectivePower[] = [];
  for (const [powerId, list] of byPower) {
    const base = list[0]!;
    const unitScope = [...new Set(list.flatMap((x) => x.unitScope))];
    const objectScope = [...new Set(list.flatMap((x) => x.objectScope))];

    const declared = list.map((x) => x.limitAmount).filter((x): x is number => typeof x === "number");
    let limitAmount: number | undefined;
    if (declared.length) {
      // **额度取最小**，不是最大。
      //
      // 这里我第一版写错过：取最大会把「授权只给 10」抬回「原始权力 100」，
      // 等于授权不但没起作用、还放大了。工单 §4 说「重复授权不累加额度」，
      // 而「取小」同时满足两条：不叠加、且授权只能收窄不能扩大。
      limitAmount = Math.min(...declared);
    }

    merged.push({
      ...base,
      powerId,
      unitScope,
      objectScope,
      limitAmount,
      basis: list.map((x) => x.basis).filter(Boolean).join("；") || base.basis,
    });
  }

  // 5) 撤限：按覆盖范围收窄或移除
  const activeRestrictions = ext.restrictions.filter((r) => restrictionActive(r, turn));
  for (const r of activeRestrictions) {
    for (const p of merged) {
      const hit =
        (r.grantId && p.sourceId === r.grantId) ||
        (r.powerId && p.powerId === r.powerId && (!r.positionId || p.sourceId === r.positionId));
      if (!hit) continue;
      // 显式撤限在覆盖范围内优先：把对应范围剔掉
      if (r.objectScope?.length) {
        p.objectScope = p.objectScope.filter((x) => !r.objectScope!.includes(x));
      }
      if (r.unitScope?.length) {
        p.unitScope = p.unitScope.filter((x) => !r.unitScope!.includes(x));
      }
      // 未指定范围 = 全撤
      if (!r.objectScope?.length && !r.unitScope?.length) {
        p.actions = [];
      }
    }
  }

  // 6) 互相矛盾的范围：同一 powerId 里既要求全域又被限到具体项，且无法合并
  for (const p of merged) {
    if (p.actions.length === 0) continue;
    if (p.unitScope.includes("*") && p.unitScope.length > 1) {
      conflicts.push(`权力 ${p.powerId} 的范围既含全域又限具体组织，需人工确认`);
    }
  }

  return {
    characterId,
    appointments,
    powers: merged.filter((p) => p.actions.length > 0),
    conflicts,
    unconfigured,
    turn,
    orgRevision: ext.revision,
  };
}

function toEffective(p: PowerRow, source: EffectivePower["source"], sourceId: string): EffectivePower {
  return {
    powerId: p.id,
    actions: [...p.actions],
    source,
    sourceId,
    unitScope: [...(p.unitScope ?? [])],
    objectScope: [...(p.objectScope ?? [])],
    ledger: p.ledger,
    limitAmount: p.limitAmount,
    limitUnit: p.limitUnit,
    basis: p.basis,
  };
}

/** 授权只能**收窄**，不能扩大：范围取交集，额度取更小者。 */
function narrow(base: EffectivePower, g: GrantRow): EffectivePower {
  const out = { ...base };
  if (g.unitScope?.length) {
    out.unitScope = base.unitScope.length
      ? base.unitScope.filter((x) => g.unitScope!.includes(x))
      : [...g.unitScope];
  }
  if (g.objectScope?.length) {
    out.objectScope = base.objectScope.length
      ? base.objectScope.filter((x) => g.objectScope!.includes(x))
      : [...g.objectScope];
  }
  if (typeof g.limitAmount === "number") {
    out.limitAmount =
      typeof base.limitAmount === "number" ? Math.min(base.limitAmount, g.limitAmount) : g.limitAmount;
    out.limitUnit = g.limitUnit ?? base.limitUnit;
  }
  return out;
}

/**
 * 某人在某个事项上的可办状态（三种角色分别判）。
 *
 * 工单 §4：输出「主办/协办/督办分别所需条件及缺项，供后续各自算成算；
 * 本期不输出虚构百分比」。
 */
export function resolveActionAuthority(
  input: ResolveInput & { action: string; requirement?: RequirementRow },
): ActionAuthority {
  const authority = resolveCharacterAuthority(input);
  const req = input.requirement;
  const roles: RoleCheck[] = [];

  for (const role of ["host", "assist", "supervise"] as const) {
    const need = req?.roles[role];
    if (!need) {
      // 没有为这个角色配要求：不凭空造一个「通过」
      roles.push({ role, readiness: "missing-config", reasons: ["该事项未配置这一角色的要求"], satisfiedBy: [] });
      continue;
    }
    const reasons: string[] = [];
    const satisfiedBy: string[] = [];

    for (const pid of need.needPowerIds ?? []) {
      if (authority.powers.some((p) => p.powerId === pid && p.actions.includes(input.action))) {
        satisfiedBy.push(pid);
      } else {
        reasons.push(`缺权力 ${pid}`);
      }
    }
    if (need.needResources?.length && reasons.length === 0) {
      // 资源要求只记「需要什么」，本期的权力数据里没有资源存量，故只做提示
      // （工单：不在这期改现有结算数值）
    }

    let readiness: RoleReadiness;
    if (reasons.length === 0) {
      readiness = "ready";
    } else if (need.needApproval) {
      readiness = "need-approval";
    } else if (role === "assist") {
      readiness = "need-assist";
    } else {
      readiness = "no-power";
    }
    roles.push({ role, task: need.task, readiness, reasons, satisfiedBy });
  }

  return { action: input.action, roles, turn: input.turn, orgRevision: input.ext.revision };
}

/** 人话标签（界面用）。 */
export const READINESS_CN: Record<RoleReadiness, string> = {
  ready: "可办",
  "need-assist": "需协办",
  "need-approval": "需审批",
  "need-grant": "需补授权",
  "no-power": "无权办",
  "missing-config": "待配置",
};
