/**
 * 受控变更的执行（P1b-2 工单 §5、§6）。
 *
 * 分工：
 * - **判定**在 Python（`api/org/authority_change.py`，复用引擎 `roll`/`eff`）；
 * - **写入**在这里（纯函数：算出新的 ext，不落库）。
 *
 * 三条纪律（工单原文）：
 * 1. 「**封驳也是已完成的一次判定**」——任职/权限保持原样，但党争、好感、时间、
 *    日志要保存。所以判定失败**不等于**什么都不做。
 * 2. 「**同一动作只结算一次**」——幂等由上层用 `Idempotency-Key` 保证，
 *    这里保证「一次执行只产生一份结果」。
 * 3. 「**不能靠骰子取得授权**」——判定成功只让**已提案的**变更生效，
 *    不额外赋予任何新权力。
 */

import { classifyOp, type ChangeOp } from "./classify";
import { writeFenToAppointment } from "./fen";
import type {
  AppointmentRow,
  CharacterRow,
  GrantRow,
  OrgExt,
  PositionRow,
  RestrictionRow,
} from "../schema";

/** 一次判定的结果（由 Python 侧算出）。 */
export interface Verdict {
  结果: "成" | "大成" | "败" | "大败";
  判定: { d20: number; 修正: Record<string, number>; 合计: number; DC: number; DC构成: string; 结果: string };
  魏芷凝?: { 触发?: boolean; d6?: number; 效果?: string; DC?: number };
}

/** 变更执行的结果。 */
export interface ChangeOutcome {
  /** 新的扩展（revision 已 +1；封驳时不改业务数据但仍记一次变更） */
  ext: OrgExt;
  /** 判定结果（微调类没有） */
  verdict: Verdict | null;
  /** 是否真的生效（微调类恒为 true；判定类看结果） */
  applied: boolean;
  /** 给人看的说明 */
  notes: string[];
  /** 被拒绝的项（不执行，留待办） */
  rejected: { op: ChangeOp; reason: string }[];
}

export class ChangeError extends Error {
  readonly code: number;
  constructor(message: string, code = 3) {
    super(message);
    this.name = "ChangeError";
    this.code = code;
  }
}

/** 深拷贝扩展（避免调用方拿到同一引用）。 */
function clone(ext: OrgExt): OrgExt {
  return JSON.parse(JSON.stringify(ext)) as OrgExt;
}

/**
 * 执行一批**已分类且全部可执行**的变更。
 *
 * @param ext 当前扩展（不被修改）
 * @param ops 变更（调用方须先用 `classifyBatch` 确认无 `structural-undefined`）
 * @param verdict 判定结果；仅当批次需要掷骰时必传
 * @param turn 当前回合
 */
export function applyChanges(
  ext: OrgExt,
  ops: ChangeOp[],
  verdict: Verdict | null,
  turn: number,
  /**
   * 分类上下文。给了才能分辨「兼任/减兼」与「新任/去职」。
   * 不给时按无上下文分类，`assign`/`unassign` 会落到 `structural-undefined` 被拒——
   * 这是有意的：缺现状就不执行。
   */
  ctx: { ext?: OrgExt | null; turn?: number } = {},
): ChangeOutcome {
  const next = clone(ext);
  const notes: string[] = [];
  const rejected: { op: ChangeOp; reason: string }[] = [];
  const cls0 = { ext, turn, ...ctx };

  // 1) 先判「要不要掷骰」以及「判定是否通过」。
  //    工单：批次里只要有实质变更，整批按实质处理——不许拆请求绕过。
  const diceOps = ops.filter((o) => classifyOp(o, cls0).dice);
  const needsDice = diceOps.length > 0;
  if (diceOps.length > 1) {
    // 一次动作一次判定：两条判定项合成一批会出现「一个骰子定两件事」，
    // 或反过来「一条被封驳另一条却已生效」的含糊账。要求拆成方案分别核对，
    // 每份都各自过判定——这不是绕过（绕过判定才是禁止的）。
    throw new ChangeError("同批只能有一个需要判定的动作（一次动作一次判定）；请拆成多份方案分别核对", 2);
  }
  if (needsDice && !verdict) {
    throw new ChangeError("该批次含实质职权变更，须先经判定（缺 verdict）");
  }
  const passed = !needsDice || verdict!.结果 === "成" || verdict!.结果 === "大成";

  if (needsDice && !passed) {
    // 封驳：业务数据一律不动，但这次变更本身要记（revision +1、notes 记明）
    next.revision = ext.revision + 1;
    notes.push(`判定「${verdict!.结果}」：封驳未行，组织与职权保持原样（本次判定后果另行入账）`);
    return { ext: next, verdict, applied: false, notes, rejected };
  }

  if (needsDice) {
    notes.push(`判定「${verdict!.结果}」：变更生效`);
  }

  // 2) 逐条应用。顺序按 ops 给定顺序（核对阶段已展示执行顺序）。
  for (const op of ops) {
    const cls = classifyOp(op, cls0);
    switch (op.op) {
      case "set-authority": {
        // 分管（`roster.fen`）的权威是**任职**，不是投影出来的旧名册字段。
        // 这里写 `next.appointments[].fen`，投影随后自然带出新值；写 `roster.fen`
        // 会在同一批的投影里被覆盖（复验 B1）。
        //
        // 其余字段（cfg/route）仍交回调用方写 `world.auto`：它们不在 `org_ext` 里，
        // 混进来会让「封驳时组织不动、职权也不动」这条纪律难验。
        if (op.field === "roster.fen") {
          const v = op.value as { name?: unknown; value?: unknown };
          if (typeof v?.name !== "string" || typeof v?.value !== "string") {
            rejected.push({ op, reason: "roster.fen 的改动须给 {name, value}" });
            break;
          }
          const w = writeFenToAppointment(next, v.name, v.value, turn);
          if (!w.ok) {
            rejected.push({ op, reason: w.reason });
            break;
          }
          notes.push(`分管「${v.name}」写入任职 ${w.binding.appointmentId}：${w.binding.before ?? "（未记载）"} → ${v.value}`);
          break;
        }
        notes.push(`${cls.note}`);
        break;
      }
      case "change-primary": {
        const list = next.appointments.filter(
          (a) => a.characterId === op.characterId && a.status === "active" && isActive(a, turn),
        );
        if (list.length === 0) {
          rejected.push({ op, reason: "该人物没有在任岗位" });
          break;
        }
        const target = next.appointments.find((a) => a.id === op.appointmentId);
        if (!target || target.characterId !== op.characterId) {
          rejected.push({ op, reason: "该任职不属于此人" });
          break;
        }
        // 主职必须唯一：先把本人的全清掉，再置新的
        for (const a of next.appointments) {
          if (a.characterId === op.characterId) a.primary = false;
        }
        target.primary = true;
        notes.push(`主职改为 ${op.appointmentId}`);
        break;
      }

      case "assign": {
        const pos = next.positions.find((p) => p.id === op.positionId);
        if (!pos) {
          rejected.push({ op, reason: `岗位 ${op.positionId} 不存在` });
          break;
        }
        const ch = next.characters.find((c) => c.id === op.characterId);
        if (!ch) {
          rejected.push({ op, reason: `人物 ${op.characterId} 不存在` });
          break;
        }
        // 任职人数上限（工单 §6：超出限制要拒）
        const holders = next.appointments.filter(
          (a) => a.positionId === pos.id && a.status === "active" && isActive(a, turn),
        );
        // 先看「是否已在岗」——这比「满员」更准确：他就是占位的人
        if (holders.some((a) => a.characterId === op.characterId)) {
          rejected.push({ op, reason: "该人已在此岗位" });
          break;
        }
        const max = pos.maxHolders ?? 1;
        if (holders.length >= max) {
          rejected.push({
            op,
            reason: `「${pos.name}」已满员（${holders.length}/${max}），顶替须走任免判定`,
          });
          break;
        }
        const appt: AppointmentRow = {
          id: `a_${pos.id.slice(2)}_${op.characterId.slice(2)}_${turn}`,
          characterId: op.characterId,
          positionId: pos.id,
          startTurn: op.startTurn ?? turn,
          endTurn: null,
          // 新增任职**不自动成为主职**——主职要显式 change-primary
          primary: false,
          source: "manual",
          status: "active",
        };
        next.appointments.push(appt);
        notes.push(`新增任职：${ch.engineName} → ${pos.name}（${appt.id}）`);
        break;
      }

      case "unassign": {
        const appt = next.appointments.find((a) => a.id === op.appointmentId);
        if (!appt) {
          rejected.push({ op, reason: `任职 ${op.appointmentId} 不存在` });
          break;
        }
        if (appt.status !== "active") {
          rejected.push({ op, reason: "该任职已结束" });
          break;
        }
        // **只结束这一条**，保留该人的其他任职、人物本身、派系与历史（工单 §6）
        appt.status = "ended";
        appt.endTurn = op.endTurn ?? turn;
        // 若被结束的是主职，且此人还有别的在任，则把主职让给其中一条——
        // 但**不猜**：只有在能唯一确定时才让（按 startTurn 最早）。
        if (appt.primary) {
          appt.primary = false;
          const rest = next.appointments.filter(
            (a) => a.characterId === appt.characterId && a.status === "active" && isActive(a, turn),
          );
          if (rest.length === 1) {
            rest[0]!.primary = true;
            notes.push("主职顺延至仅剩的一条任职");
          } else if (rest.length > 1) {
            const earliest = [...rest].sort((x, y) => x.startTurn - y.startTurn)[0]!;
            if (rest.filter((a) => a.startTurn === earliest.startTurn).length === 1) {
              earliest.primary = true;
              notes.push("主职顺延至最早的一条任职");
            } else {
              notes.push("主职待定：多条在任无法唯一确定，需人工指定");
            }
          }
        }
        notes.push(`结束任职 ${op.appointmentId}（人物其余任职保留）`);
        break;
      }

      case "grant": {
        // 授权必须有依据与来源（工单 §6）。这里只做结构校验；
        // 规则映射未定的情形上层已拦（structural-undefined）。
        const g: GrantRow = {
          id: `g_${Date.now().toString(36)}`,
          grantedBy: "system",
          subjectType: op.subjectType,
          subjectId: op.subjectId,
          powerId: op.powerId,
          startTurn: turn,
          status: "active",
        };
        next.grants.push(g);
        notes.push(`新增授权 ${g.id}`);
        break;
      }

      case "revoke-grant": {
        const g = next.grants.find((x) => x.id === op.grantId);
        if (!g) {
          rejected.push({ op, reason: `授权 ${op.grantId} 不存在` });
          break;
        }
        g.status = "revoked";
        const r: RestrictionRow = {
          id: `r_${Date.now().toString(36)}`,
          grantId: g.id,
          effectiveTurn: turn,
          status: "active",
        };
        next.restrictions.push(r);
        notes.push(`撤销授权 ${g.id}`);
        break;
      }

      case "rename-unit": {
        const u = next.units.find((x) => x.id === op.unitId);
        if (!u) {
          rejected.push({ op, reason: `组织 ${op.unitId} 不存在` });
          break;
        }
        // 改名按稳定 ID 更新，**不新建对象**（工单 §6）
        u.name = op.name;
        notes.push(`组织 ${op.unitId} 改名为「${op.name}」`);
        break;
      }

      case "reparent-unit": {
        const u = next.units.find((x) => x.id === op.unitId);
        if (!u) {
          rejected.push({ op, reason: `组织 ${op.unitId} 不存在` });
          break;
        }
        // 环检测（工单 §3：禁止成环）
        if (op.parentId) {
          if (op.parentId === op.unitId) {
            rejected.push({ op, reason: "上级不能是自己" });
            break;
          }
          if (isDescendant(next.units, op.parentId, op.unitId)) {
            rejected.push({ op, reason: "会形成环（目标上级是自己的下级）" });
            break;
          }
          if (!next.units.some((x) => x.id === op.parentId)) {
            rejected.push({ op, reason: `上级组织 ${op.parentId} 不存在（悬空）` });
            break;
          }
        }
        u.parentId = op.parentId;
        notes.push(`组织 ${op.unitId} 上级改为 ${op.parentId ?? "（顶层）"}`);
        break;
      }

      case "archive-unit": {
        const u = next.units.find((x) => x.id === op.unitId);
        if (!u) {
          rejected.push({ op, reason: `组织 ${op.unitId} 不存在` });
          break;
        }
        // 撤编必须先看清人员去向（工单 §6）。**不要求「必须有接班人」**——
        // 引擎处理去职的规矩是「无人接就挂待圣裁」（`zonghui.py:roster remove`），
        // 去向由 `planHandover` 在核对阶段列清（transferTasks / vacateTasks 在生效后落）。
        // 这里只挡住「还有人在任、却完全没交代」以外真能办错的情况：组织已撤编。
        if (u.status === "archived") {
          rejected.push({ op, reason: `组织「${u.name}」已撤编` });
          break;
        }
        u.status = "archived";
        notes.push(`组织「${u.name}」已撤编（历史 ID 保留）`);
        if (op.handover) notes.push(`在任者的在办交 ${op.handover}`);
        break;
      }

      case "add-unit": {
        const id = `u_${next.units.length + 1}_${Date.now().toString(36)}`;
        next.units.push({
          id,
          name: op.name,
          parentId: op.parentId,
          kind: op.kind ?? "custom",
          status: "active",
        });
        notes.push(`增设组织「${op.name}」（${id}）`);
        break;
      }

      case "add-position": {
        const unit = next.units.find((u) => u.id === op.unitId);
        if (!unit) {
          rejected.push({ op, reason: `组织 ${op.unitId} 不存在` });
          break;
        }
        const id = `p_${next.positions.length + 1}_${Date.now().toString(36)}`;
        const pos: PositionRow = { id, unitId: op.unitId, name: op.name, maxHolders: 1, powerIds: [] };
        next.positions.push(pos);
        notes.push(`增设岗位「${op.name}」（${id}）`);
        break;
      }

      case "enable-org-ext":
        rejected.push({ op, reason: "启用须单独执行，不能与其他变更同批" });
        break;

      default: {
        const never: never = op;
        rejected.push({ op: never, reason: "未知操作" });
      }
    }
  }

  // 有任何被拒的项 → 整批回滚（工单 §8：不留半份）
  if (rejected.length > 0) {
    return { ext: clone(ext), verdict, applied: false, notes: [], rejected };
  }

  next.revision = ext.revision + 1;
  return { ext: next, verdict, applied: true, notes, rejected };
}

function isActive(a: AppointmentRow, turn: number): boolean {
  return a.startTurn <= turn && (a.endTurn === null || a.endTurn === undefined || turn < a.endTurn);
}

/** `candidate` 是否是 `root` 的后代（用于环检测）。 */
function isDescendant(
  units: { id: string; parentId: string | null }[],
  candidate: string,
  root: string,
): boolean {
  let cur: string | null = candidate;
  const seen = new Set<string>();
  while (cur) {
    if (cur === root) return true;
    if (seen.has(cur)) return true; // 已有环，按环处理
    seen.add(cur);
    cur = units.find((u) => u.id === cur)?.parentId ?? null;
  }
  return false;
}

/** 供测试与界面用：某人物在册的任职条数（含已结束）。 */
export function appointmentCount(ext: OrgExt, characterId: string): number {
  return ext.appointments.filter((a) => a.characterId === characterId).length;
}

/** 供测试用：某人物是否还在册（去职不删人物）。 */
export function characterExists(ext: OrgExt, characterId: string): boolean {
  return ext.characters.some((c: CharacterRow) => c.id === characterId);
}

/**
 * 把职权字段写进 `world.auto`（就地修改）。
 *
 * 与 `api/org/authority_change.py:write_substantive_field` **同表同口径**：
 * `route.*` 写路由表（须给 `{kind, value}`），其余写 `cfg`。未知字段抛错。
 *
 * 为什么不在 `applyChanges` 里做：`applyChanges` 只算 `org_ext`（组织/岗位/任职），
 * 职权在 `world.auto`，两者落在不同的地方，混在一起会让「封驳时组织不动、
 * 职权也不动」这条纪律难验。调用方只在判定成行时才调本函数。
 *
 * `roster.fen` 是有 `org_ext` 时的**特例**：权威在任职，本函数只替旧档（无扩展）
 * 保留原行为，否则就会重新引入「写投影、再被投影覆盖」的 B1。
 */
export function writeAuthorityField(
  world: Record<string, any>,
  field: string,
  value: unknown,
): void {
  if (field === "roster.fen") {
    if (!value || typeof value !== "object" || Array.isArray(value)
      || typeof (value as { name?: unknown }).name !== "string"
      || typeof (value as { value?: unknown }).value !== "string") {
      throw new ChangeError("roster.fen 的改动须给 {name, value}");
    }
    if (world["org_ext"] != null) {
      throw new ChangeError(
        "该存档已启用组织扩展：分管须写任职（org_ext.appointments[].fen），不能改投影出来的旧名册字段",
      );
    }
    const { name } = value as { name: string };
    const row = ((world["roster"] as { name: string; fen?: string }[] | undefined) ?? []).find((r) => r.name === name);
    if (!row) throw new ChangeError(`名册里没有「${name}」`);
    row.fen = (value as { value: string }).value;
    return;
  }
  const auto = (world["auto"] ??= {});
  if (field.startsWith("route.")) {
    const key = field.slice("route.".length);
    if (key !== "lead" && key !== "co" && key !== "lvl" && key !== "up") {
      throw new ChangeError(`未知的路由字段：${field}`);
    }
    if (!value || typeof value !== "object" || typeof (value as { kind?: unknown }).kind !== "string") {
      throw new ChangeError("route 改动须给 {kind, value}");
    }
    const { kind } = value as { kind: string };
    auto["route"] ??= {};
    let rt = auto["route"][kind] as Record<string, unknown> | undefined;
    if (!rt) {
      // 新类目只能由 **显式** route.lead 建立；不得暗造「司礼监」主办。
      if (key !== "lead") {
        throw new ChangeError(`路由类目「${kind}」不存在，须先显式设置 lead`);
      }
      rt = {};
      auto["route"][kind] = rt;
    }
    rt[key] = (value as { value: unknown }).value;
    return;
  }
  auto["cfg"] ??= {};
  auto["cfg"][field] = value;
}

/**
 * 同批 set-authority 的写入顺序：先建路由（`route.lead`），再改其协办/级别。
 *
 * 校验允许 `route.co` 与同批的 `route.lead` 一起提交；若按客户端顺序先写 co，
 * 写入层会以为类目不存在。排序只影响同一类路由的建立顺序，不改变各条的值。
 */
export function orderAuthorityOps(ops: ChangeOp[]): ChangeOp[] {
  const rank = (op: ChangeOp): number => {
    if (op.op !== "set-authority") return 0;
    if (op.field === "route.lead") return 1;
    if (op.field === "route.co" || op.field === "route.lvl" || op.field === "route.up") return 2;
    return 0;
  };
  return [...ops].sort((a, b) => rank(a) - rank(b));
}

/**
 * 只保留 `set-authority` 的排序版本。
 *
 * `settleFormal` 的 `tweaks` 只认职权项（字段 + 值），而 `ops` 里还混着任免、
 * 改名之类的结构操作。单独给一个窄类型的入口，调用方就不必自己写类型守卫。
 */
export function orderAuthorityTweaks(
  ops: ChangeOp[],
): Extract<ChangeOp, { op: "set-authority" }>[] {
  const only = ops.filter((o): o is Extract<ChangeOp, { op: "set-authority" }> => o.op === "set-authority");
  return orderAuthorityOps(only) as Extract<ChangeOp, { op: "set-authority" }>[];
}

/**
 * 记一份可撤销的 `cfg`/`route` 快照，与 Python `snapshot_cfg` 同形。
 *
 * 撤销要恢复到「变更前」，所以快照必须在写入**之前**取。
 */
export function snapshotAuthority(world: Record<string, any>): {
  cfg: Record<string, unknown>;
  route: Record<string, unknown>;
} {
  const auto = (world["auto"] ?? {}) as { cfg?: object; route?: object };
  return {
    cfg: JSON.parse(JSON.stringify(auto.cfg ?? {})),
    route: JSON.parse(JSON.stringify(auto.route ?? {})),
  };
}
