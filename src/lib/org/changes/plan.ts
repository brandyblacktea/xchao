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
 */

import type { ActiveItemRow } from "./handover";
import { checkHandover, tasksOf, type PendingTask } from "./handover";
import type { ChangeOp } from "./classify";
import type { OrgExt } from "../schema";

export interface HandoverPlan {
  /** 会离开的人（引擎姓名）与原因 */
  leaving: { engineName: string; reason: string }[];
  /** 他们名下未完成的在办事项 */
  tasks: PendingTask[];
  /** 交接对象（引擎姓名）；无人离开时为 null */
  handoverTo: string | null;
  /** 每件在办的去向（核对阶段就要显示，工单 §6「须列出去向」） */
  taskPlan: { id: string; title: string; to: string }[];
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
 * 从一批变更里算出「谁会离开、他手上有哪些事、交接够不够」。
 *
 * 只把**真正会失去全部在任**的人算作「离开」：贵妃免去总会仍兼后宫时，
 * 她不算离开，手头的事也不用交——这正是验收主线要的。
 */
export function planHandover(
  ext: OrgExt,
  ops: ChangeOp[],
  active: ActiveItemRow[],
  turn: number,
): HandoverPlan {
  const leaving: HandoverPlan["leaving"] = [];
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

  const ends = new Set(
    ops.filter((o): o is Extract<ChangeOp, { op: "unassign" }> => o.op === "unassign").map((o) => o.appointmentId),
  );
  const archives = new Set(
    ops.filter((o): o is Extract<ChangeOp, { op: "archive-unit" }> => o.op === "archive-unit").map((o) => o.unitId),
  );

  for (const op of ops) {
    if (op.op === "unassign") {
      const appt = ext.appointments.find((a) => a.id === op.appointmentId);
      const ch = appt ? ext.characters.find((c) => c.id === appt.characterId) : undefined;
      if (!appt || !ch) continue; // 交给 applyChanges 报「任职不存在」
      if (stillHasPost(ch.id, ends, archives)) continue;
      if (!leaving.some((x) => x.engineName === ch.engineName)) {
        leaving.push({ engineName: ch.engineName, reason: `免去最后一项在任（${op.appointmentId}）` });
      }
    }
    if (op.op === "archive-unit") {
      const unit = ext.units.find((u) => u.id === op.unitId);
      if (!unit) continue;
      for (const h of unitHolders(ext, op.unitId, turn)) {
        if (stillHasPost(h.id, ends, archives)) continue;
        if (!leaving.some((x) => x.engineName === h.engineName)) {
          leaving.push({ engineName: h.engineName, reason: `组织「${unit.name}」撤编` });
        }
      }
    }
  }

  if (leaving.length === 0) {
    return { leaving, tasks: [], handoverTo: null, taskPlan: [], blockers };
  }

  // 交接对象：方案里显式给的那一个（多个不同的人 = 歧义，不猜）
  const targets = new Set<string>();
  for (const op of ops) {
    if (op.op === "unassign" && op.handoverTo) targets.add(op.handoverTo);
    if (op.op === "archive-unit" && op.handover) targets.add(op.handover);
  }
  if (targets.size > 1) {
    blockers.push(`同批给出了多个交接对象（${[...targets].join("、")}），须统一为一人或分方案核对`);
    return { leaving, tasks: [], handoverTo: null, taskPlan: [], blockers };
  }
  const handoverTo = targets.size === 1 ? [...targets][0]! : null;

  const tasks: PendingTask[] = [];
  const seen = new Set<string>();
  for (const l of leaving) {
    for (const t of tasksOf(active, l.engineName)) {
      if (seen.has(t.id)) continue;
      seen.add(t.id);
      tasks.push(t);
    }
  }

  const check = checkHandover(leaving.map((l) => l.engineName), handoverTo, active, {
    requireHandover: false,
    known: (name) => ext.characters.some((c) => c.engineName === name && c.status === "active"),
  });
  if (!check.ok) blockers.push(check.reason);

  return { leaving, tasks, handoverTo, blockers, taskPlan: check.ok ? check.plan : [] };
}
