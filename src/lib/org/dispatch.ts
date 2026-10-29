/**
 * 派单解析（P1b-2 工单 §7）。
 *
 * 工单要求：
 * > 按 **组织 ID → 岗位 ID → 当前有效任职者** 解析；区分主办、协办、督办的身份和岗位。
 * > **零人报出缺，多人报歧义**；**同岗位名跨组织不能串人**，同人物兼任不能重复收件或多结算。
 *
 * 这正是引擎现有 `_holder`（`auto.py:143`）做不到的地方——它按 `post` 全等/包含
 * 在**全表**找人，两个组织各有一个「监正」时会取到第一个，跨组织串人。
 *
 * 本模块是**纯函数**：只解析，不投递、不写档。投递由上层经 `runInSave` 走引擎。
 */

import type { AppointmentRow, OrgExt, PositionRow } from "./schema";

/** 派单请求：明确引用组织/岗位，不传名称。 */
export interface DispatchTarget {
  /** 组织 ID（必填——防止跨组织串人） */
  unitId: string;
  /** 岗位 ID（必填——岗位名不是永久外键） */
  positionId: string;
  /** 角色：主办/协办/督办 */
  role: "host" | "assist" | "supervise";
}

export type DispatchResolution =
  | { ok: true; characterId: string; engineName: string; appointmentId: string }
  | { ok: false; reason: "vacant" | "ambiguous" | "not-found"; message: string };

/**
 * 解析某岗位在某回合的当前有效任职者。
 *
 * 三种失败都要明确报出，**不要取第一个了事**：
 * - `vacant`：零人（出缺）
 * - `ambiguous`：多人（歧义）
 * - `not-found`：组织/岗位不存在，或岗位不属于该组织
 */
export function resolveHolder(
  ext: OrgExt,
  target: DispatchTarget,
  turn: number,
): DispatchResolution {
  // 1) 岗位必须存在，且**必须属于指定组织**——这一步是防串人的关键。
  //    若只按 positionId 找，调用方传错 unitId 也不会被发现；
  //    若只按 unitId + 名称找，同名岗位在同组织内尚可，但跨组织就串了。
  const pos = ext.positions.find((p) => p.id === target.positionId);
  if (!pos) {
    return { ok: false, reason: "not-found", message: `岗位 ${target.positionId} 不存在` };
  }
  if (pos.unitId !== target.unitId) {
    return {
      ok: false,
      reason: "not-found",
      message: `岗位「${pos.name}」不属于组织 ${target.unitId}（实际属于 ${pos.unitId}）`,
    };
  }
  const unit = ext.units.find((u) => u.id === target.unitId);
  if (!unit) {
    return { ok: false, reason: "not-found", message: `组织 ${target.unitId} 不存在` };
  }
  if (unit.status === "archived") {
    return { ok: false, reason: "not-found", message: `组织「${unit.name}」已撤编，不能派单` };
  }

  // 2) 该岗位当前有效任职
  const holders = ext.appointments.filter(
    (a) =>
      a.positionId === pos.id &&
      a.status === "active" &&
      a.startTurn <= turn &&
      (a.endTurn === null || a.endTurn === undefined || turn < a.endTurn),
  );

  if (holders.length === 0) {
    return { ok: false, reason: "vacant", message: `「${unit.name}·${pos.name}」出缺，无在任者` };
  }
  if (holders.length > 1) {
    const names = holders
      .map((a) => ext.characters.find((c) => c.id === a.characterId)?.engineName ?? a.characterId)
      .join("、");
    return {
      ok: false,
      reason: "ambiguous",
      message: `「${unit.name}·${pos.name}」有 ${holders.length} 位在任者（${names}），需指定 appointmentId`,
    };
  }

  const appt = holders[0]!;
  const ch = ext.characters.find((c) => c.id === appt.characterId);
  if (!ch) {
    return { ok: false, reason: "not-found", message: `任职 ${appt.id} 指向的人物不存在` };
  }
  // 去职人物不该出现在任职里；若数据不一致，明确报出而不是硬投
  if (ch.status === "departed") {
    return { ok: false, reason: "vacant", message: `「${ch.engineName}」已去职，不能接单` };
  }
  return { ok: true, characterId: ch.id, engineName: ch.engineName, appointmentId: appt.id };
}

/**
 * 一批派单目标 → 去重后的收件人。
 *
 * 工单：「同人物兼任不能重复收件或多结算」。
 * 所以同一个人在同一批里出现多次（无论以什么角色），**只收一次**，
 * 但把他的所有角色记下来（主办/协办/督办的身份不能丢）。
 */
export interface Deliverable {
  characterId: string;
  engineName: string;
  /** 他在这一批里承担的全部角色 */
  roles: { role: DispatchTarget["role"]; unitId: string; positionId: string; appointmentId: string }[];
}

export function dedupeRecipients(
  ext: OrgExt,
  targets: DispatchTarget[],
  turn: number,
): { delivered: Deliverable[]; failures: { target: DispatchTarget; reason: string }[] } {
  const byChar = new Map<string, Deliverable>();
  const failures: { target: DispatchTarget; reason: string }[] = [];

  for (const t of targets) {
    const r = resolveHolder(ext, t, turn);
    if (!r.ok) {
      failures.push({ target: t, reason: r.message });
      continue;
    }
    const existing = byChar.get(r.characterId);
    const entry = { role: t.role, unitId: t.unitId, positionId: t.positionId, appointmentId: r.appointmentId };
    if (existing) {
      existing.roles.push(entry);
    } else {
      byChar.set(r.characterId, { characterId: r.characterId, engineName: r.engineName, roles: [entry] });
    }
  }

  return { delivered: [...byChar.values()], failures };
}

/**
 * 按**组织名 + 岗位名**查找（旧路由字符串的兼容层）。
 *
 * 工单 §6：「旧路由字符串仅在兼容层解析，组织名/岗位名/人物名多义时要求明确引用；
 * 同名岗位不可跨组织串人」。
 *
 * 所以这个函数**必须同时给组织名**；只给岗位名而多个组织都有同名岗位时，
 * 返回 `ambiguous` 而不是猜。
 */
export function resolveByName(
  ext: OrgExt,
  unitName: string | null,
  positionName: string,
  turn: number,
): DispatchResolution {
  const units = ext.units.filter((u) => u.status === "active" && (!unitName || u.name === unitName));
  if (unitName && units.length === 0) {
    return { ok: false, reason: "not-found", message: `组织「${unitName}」不存在或已撤编` };
  }
  const matches: { unitId: string; pos: PositionRow }[] = [];
  for (const u of units) {
    for (const p of ext.positions) {
      if (p.unitId === u.id && p.name === positionName) matches.push({ unitId: u.id, pos: p });
    }
  }
  if (matches.length === 0) {
    return {
      ok: false,
      reason: "not-found",
      message: unitName
        ? `「${unitName}」下没有岗位「${positionName}」`
        : `没有任何组织有岗位「${positionName}」`,
    };
  }
  if (matches.length > 1) {
    const names = matches
      .map((m) => ext.units.find((u) => u.id === m.unitId)?.name ?? m.unitId)
      .join("、");
    return {
      ok: false,
      reason: "ambiguous",
      message: `岗位「${positionName}」在多个组织存在（${names}），必须指明组织`,
    };
  }
  const m = matches[0]!;
  return resolveHolder(ext, { unitId: m.unitId, positionId: m.pos.id, role: "host" }, turn);
}

/** 某人的全部在任岗位（给「同人兼任不重复收件」与界面用）。 */
export function activePostsOf(ext: OrgExt, characterId: string, turn: number): AppointmentRow[] {
  return ext.appointments.filter(
    (a) =>
      a.characterId === characterId &&
      a.status === "active" &&
      a.startTurn <= turn &&
      (a.endTurn === null || a.endTurn === undefined || turn < a.endTurn),
  );
}
