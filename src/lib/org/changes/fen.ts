/**
 * 分管的权威写入（复验 B1）。
 *
 * `world.roster[].fen` 是**投影产物**，由 `projectToLegacyRoster` 从
 * `org_ext.appointments[].fen` 生成。原实现把微调直接写进 `roster[].fen`，
 * 随后 `apply` 又用投影重建名册，新值当场被覆盖——接口回 `applied=true`，
 * 读到还是旧值。所以写入点必须落在**权威**上。
 *
 * 绑定规则（不猜）：
 * 1. `engineName` 必须唯一命中 `org_ext.characters`；
 * 2. 取该人当前在任的任职；
 * 3. 必须**唯一**命中一条 `primary` —— 这正是兼容投影选主职的同一规则
 *    （`projection.ts:pickPrimary`），所以「改哪一条」与「旧引擎看到哪一条」永远一致；
 * 4. 只改这一条，其余兼任条目的 `fen` 一字不动。
 *
 * 任何一步不成立都返回拒绝理由，由调用方整批回滚（工单 §8：不留半份）。
 */

import type { AppointmentRow, OrgExt } from "../schema";

export interface FenBinding {
  characterId: string;
  appointmentId: string;
  /** 该任职原分管（写入前），供回执与核对展示 */
  before: string | undefined;
}

export type FenResolution =
  | { ok: true; binding: FenBinding }
  | { ok: false; reason: string };

/** 判断某条任职在该回合是否在任（与投影/校验同口径）。 */
function inForce(a: AppointmentRow, turn: number): boolean {
  return a.status === "active"
    && a.startTurn <= turn
    && (a.endTurn === null || a.endTurn === undefined || turn < a.endTurn);
}

/**
 * 解析「改谁的分管」。`engineName` 来自 `{name, value}` 里的 `name`。
 *
 * 返回的 `binding` 指向**权威**的那一条任职；调用方据此写 `fen`。
 */
export function resolveFenBinding(ext: OrgExt, engineName: string, turn: number): FenResolution {
  const people = ext.characters.filter((c) => c.engineName === engineName);
  if (people.length === 0) return { ok: false, reason: `组织扩展里没有「${engineName}」` };
  if (people.length > 1) {
    return { ok: false, reason: `「${engineName}」对应 ${people.length} 个稳定 ID，无法确定改谁` };
  }
  const person = people[0]!;
  if (person.status === "departed") return { ok: false, reason: `「${engineName}」已去职，没有可改的在任分管` };

  const active = ext.appointments.filter((a) => a.characterId === person.id && inForce(a, turn));
  if (active.length === 0) {
    return { ok: false, reason: `「${engineName}」当前没有在任岗位，分管无所依附` };
  }
  const primaries = active.filter((a) => a.primary);
  if (primaries.length === 0) {
    return {
      ok: false,
      reason: active.length > 1
        ? `「${engineName}」有 ${active.length} 条在任但未指定主职，兼容投影无法确定改哪一条；请先指定主职`
        : `「${engineName}」的在任任职未标记为主职，无法确定改哪一条`,
    };
  }
  if (primaries.length > 1) {
    return {
      ok: false,
      reason: `「${engineName}」有 ${primaries.length} 条主职（数据矛盾），须先修正为唯一主职`,
    };
  }
  const target = primaries[0]!;
  return { ok: true, binding: { characterId: person.id, appointmentId: target.id, before: target.fen } };
}

/**
 * 把分管写进**权威任职**（就地修改 `ext`，不写 `roster`）。
 *
 * @throws 不会抛错——绑定不成立时返回拒绝理由，保持 `applyChanges` 的
 *         「收集 rejected 后整批回滚」形状。
 */
export function writeFenToAppointment(
  ext: OrgExt,
  engineName: string,
  value: string,
  turn: number,
): { ok: true; binding: FenBinding } | { ok: false; reason: string } {
  const resolved = resolveFenBinding(ext, engineName, turn);
  if (!resolved.ok) return resolved;
  const appt = ext.appointments.find((a) => a.id === resolved.binding.appointmentId);
  if (!appt) return { ok: false, reason: `任职 ${resolved.binding.appointmentId} 不存在` };
  appt.fen = value;
  return resolved;
}
