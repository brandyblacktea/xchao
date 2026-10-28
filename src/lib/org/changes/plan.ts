/**
 * 方案的「在办交接」分析（P1b-2 工单 §6）。
 *
 * 组织变更只动 `org_ext`，在办事项在 `world.active`——两份数据。但「谁去职、
 * 他手上的事归谁」必须是**同一个决定**，否则就会出现「人走了事还挂在他名下」
 * 这种没人再看见的活口（不会报错，也就永远没人处理）。
 *
 * 所以核对与执行都先过这里：
 * - `preview` 用它算出交接缺项，进 `blockers`；
 * - `apply` 用它算出要转移哪些事项，再真正落库。
 *
 * **不猜接班**：`handoverTo` 没给、给了自己、或给了不在册的人，一律拒绝并列明。
 *
 * 审阅 F06 补的一条：**仍在任不等于仍有原职权**。减兼、撤编、撤权、换主职
 * 都会让某条职权来源消失；即使人物还保留别的职务，原职权名下的在办也必须
 * 列出来供重验，不能因为 `leaving` 为空就当作无影响。
 */

import type { ActiveItemRow } from "./handover";
import { checkHandover, tasksOf, type PendingTask } from "./handover";
import type { ChangeOp } from "./classify";
import type { OrgExt } from "../schema";

export interface HandoverPlan {
  /** 会离开的人（引擎姓名）与原因 */
  leaving: { engineName: string; reason: string }[];
  /** 被本次变更触及职权的人（含仍留任的减兼者） */
  affected: { engineName: string; reason: string }[];
  /** 他们名下未完成的在办事项（含需要重验的） */
  tasks: PendingTask[];
  /** 交接对象（引擎姓名）；无人离开时为 null */
  handoverTo: string | null;
  /** 每件在办的去向（核对阶段就要显示，工单 §6「须列出去向」） */
  taskPlan: { id: string; title: string; to: string; requiresReview?: boolean }[];
  /** 阻断项（有则整批不能执行） */
  blockers: string[];
}

/** 该回合在某组织里的在任者（撤编用）。 */
function unitHolders(ext: OrgExt, unitId: string, turn: number): { id: string; engineName: string }[] {
  const posIds = new Set(ext.positions.filter((p) => p.unitId === unitId).map((p) => p.id));
  const out: { id: string; engineName: string }[] = [];
  for (const a of ext.appointments) {
    if (!posIds.has(a.positionId) || a.status !== "active") continue;
    if (a.startTurn > turn) continue;
    if (a.endTurn !== null && a.endTurn !== undefined && turn >= a.endTurn) continue;
    const ch = ext.characters.find((c) => c.id === a.characterId);
    if (ch && !out.some((x) => x.id === ch.id)) out.push({ id: ch.id, engineName: ch.engineName });
  }
  return out;
}

/**
 * 从一批变更里算出「谁被触及、谁会离开、他手上有哪些事、交接够不够」。
 *
 * 只有**失去全部在任**的人才算 `leaving`（要转移/挂待圣裁）；减兼等仍留任者
 * 进 `affected`，其原职权名下的在办进 `tasks` 并标 `requiresReview`。
 */
export function planHandover(
  ext: OrgExt,
  ops: ChangeOp[],
  active: ActiveItemRow[],
  turn: number,
): HandoverPlan {
  const leaving: HandoverPlan["leaving"] = [];
  const affected: HandoverPlan["affected"] = [];
  const blockers: string[] = [];

  /** 一次变更后仍然在任的岗位数（用于判断是否「全走光」）。 */
  function stillHasPost(characterId: string, ends: Set<string>, archives: Set<string>): boolean {
    return ext.appointments.some((a) => {
      if (a.characterId !== characterId || a.status !== "active") return false;
      if (a.startTurn > turn) return false;
      if (a.endTurn !== null && a.endTurn !== undefined && turn >= a.endTurn) return false;
      if (ends.has(a.id)) return false;
      const pos = ext.positions.find((p) => p.id === a.positionId);
      return pos ? !archives.has(pos.unitId) : false;
    });
  }

  function addAffected(engineName: string, reason: string): void {
    if (!affected.some((x) => x.engineName === engineName)) affected.push({ engineName, reason });
  }

  const ends = new Set(
    ops.filter((o): o is Extract<ChangeOp, { op: "unassign" }> => o.op === "unassign").map((o) => o.appointmentId),
  );
  const archives = new Set(
    ops.filter((o): o is Extract<ChangeOp, { op: "archive-unit" }> => o.op === "archive-unit").map((o) => o.unitId),
  );

  // 每人被移走的职权来源；撤权/换主职没有可靠的岗位映射，整人名下都要重验。
  const removedAppointments = new Map<string, Set<string>>();
  const removedPositions = new Map<string, Set<string>>();
  const forceReview = new Set<string>();
  function markRemovedAppointment(name: string, appointmentId: string, positionId?: string): void {
    const appts = removedAppointments.get(name) ?? new Set<string>();
    appts.add(appointmentId);
    removedAppointments.set(name, appts);
    if (positionId) {
      const positions = removedPositions.get(name) ?? new Set<string>();
      positions.add(positionId);
      removedPositions.set(name, positions);
    }
  }
  function markRemovedPosition(name: string, positionId: string): void {
    const positions = removedPositions.get(name) ?? new Set<string>();
    positions.add(positionId);
    removedPositions.set(name, positions);
  }

  for (const op of ops) {
    if (op.op === "unassign") {
      const appt = ext.appointments.find((a) => a.id === op.appointmentId);
      const ch = appt ? ext.characters.find((c) => c.id === appt.characterId) : undefined;
      if (!appt || !ch) continue; // 交给 applyChanges 报「任职不存在」
      addAffected(ch.engineName, `免去任职 ${op.appointmentId}`);
      markRemovedAppointment(ch.engineName, appt.id, appt.positionId);
      if (!stillHasPost(ch.id, ends, archives)) {
        if (!leaving.some((x) => x.engineName === ch.engineName)) {
          leaving.push({ engineName: ch.engineName, reason: `免去最后一项在任（${op.appointmentId}）` });
        }
      }
    }
    if (op.op === "archive-unit") {
      const unit = ext.units.find((u) => u.id === op.unitId);
      if (!unit) continue;
      const unitPositionIds = ext.positions.filter((p) => p.unitId === op.unitId).map((p) => p.id);
      for (const h of unitHolders(ext, op.unitId, turn)) {
        addAffected(h.engineName, `组织「${unit.name}」撤编`);
        for (const positionId of unitPositionIds) markRemovedPosition(h.engineName, positionId);
        if (!stillHasPost(h.id, ends, archives)) {
          if (!leaving.some((x) => x.engineName === h.engineName)) {
            leaving.push({ engineName: h.engineName, reason: `组织「${unit.name}」撤编` });
          }
        }
      }
    }
    if (op.op === "revoke-grant") {
      const grant = ext.grants.find((g) => g.id === op.grantId);
      if (!grant) continue;
      if (grant.subjectType === "character") {
        const ch = ext.characters.find((c) => c.id === grant.subjectId);
        if (ch) {
          addAffected(ch.engineName, `撤销授权 ${op.grantId}`);
          forceReview.add(ch.engineName);
        }
      } else {
        for (const a of ext.appointments.filter(
          (x) => x.positionId === grant.subjectId && x.status === "active" && x.startTurn <= turn
            && (x.endTurn === null || x.endTurn === undefined || turn < x.endTurn),
        )) {
          const ch = ext.characters.find((c) => c.id === a.characterId);
          if (!ch) continue;
          addAffected(ch.engineName, `撤销岗位授权 ${op.grantId}`);
          markRemovedPosition(ch.engineName, grant.subjectId);
          forceReview.add(ch.engineName);
        }
      }
    }
    if (op.op === "change-primary") {
      const ch = ext.characters.find((c) => c.id === op.characterId);
      if (ch) {
        addAffected(ch.engineName, `主职变更为 ${op.appointmentId}`);
        forceReview.add(ch.engineName);
      }
    }
  }

  // 交接对象：方案里显式给的那一个（多个不同的人 = 歧义，不猜）
  const targets = new Set<string>();
  for (const op of ops) {
    if (op.op === "unassign" && op.handoverTo) targets.add(op.handoverTo);
    if (op.op === "archive-unit" && op.handover) targets.add(op.handover);
  }
  if (targets.size > 1) {
    blockers.push(`同批给出了多个交接对象（${[...targets].join("、")}），须统一为一人或分方案核对`);
    return { leaving, affected, tasks: [], handoverTo: null, taskPlan: [], blockers };
  }
  const handoverTo = targets.size === 1 ? [...targets][0]! : null;

  // 所有被触及人物名下的在办：即使不离开也要收集（F06）。
  const taskRows = new Map<string, PendingTask>();
  const leavingNames = new Set(leaving.map((l) => l.engineName));
  const reviewIds = new Set<string>();
  const reviewPlan: HandoverPlan["taskPlan"] = [];
  for (const person of affected) {
    for (const task of tasksOf(active, person.engineName)) {
      if (!taskRows.has(task.id)) taskRows.set(task.id, task);
      if (leavingNames.has(person.engineName)) continue;
      if (!needsReview(task, person.engineName, removedAppointments, removedPositions, forceReview)) continue;
      if (reviewIds.has(task.id)) continue;
      reviewIds.add(task.id);
      reviewPlan.push({
        id: task.id,
        title: task.title,
        to: "待核对（原职权来源未记录）",
        requiresReview: true,
      });
    }
  }

  const tasks = [...taskRows.values()].map((t) =>
    reviewIds.has(t.id)
      ? { ...t, requiresReview: true, reviewReason: "人物仍在任，但原职权来源已被撤销或未记录" }
      : t,
  );

  const check = checkHandover(leaving.map((l) => l.engineName), handoverTo, active, {
    requireHandover: false,
    known: (name) => ext.characters.some((c) => c.engineName === name && c.status === "active"),
  });
  if (!check.ok) blockers.push(check.reason);

  // 同一件事若已由交接（转移/待圣裁）给出明确去向，就不要再加一条复核项。
  const planned = check.ok ? check.plan.map((p) => p.id) : [];
  const planIds = new Set(planned);
  return {
    leaving,
    affected,
    tasks,
    handoverTo,
    blockers,
    taskPlan: check.ok ? [...check.plan, ...reviewPlan.filter((p) => !planIds.has(p.id))] : reviewPlan,
  };
}

/**
 * 该事项是否落在本次被移走的职权上。
 *
 * 旧引擎的在办没有 `appointmentId/positionId`，无法判断来源——按审阅要求
 * **明确列为待核对**，不能默认「没有影响」。有来源且仍保留的，不打扰玩家。
 */
function needsReview(
  task: PendingTask,
  engineName: string,
  removedAppointments: Map<string, Set<string>>,
  removedPositions: Map<string, Set<string>>,
  forceReview: Set<string>,
): boolean {
  if (forceReview.has(engineName)) return true;
  if (task.appointmentId) return removedAppointments.get(engineName)?.has(task.appointmentId) ?? false;
  if (task.positionId) return removedPositions.get(engineName)?.has(task.positionId) ?? false;
  return true;
}
