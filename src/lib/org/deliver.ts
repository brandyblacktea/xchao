/**
 * 真实事件派单（P1b-2 工单 §7）。
 *
 * > 选取至少一个引擎本来就会产生的事件，记录**事件来源、路由配置、组织/岗位/人物/任职引用
 * > 和最终收件记录**。钦天监/监正另可用明确标注的构造事件测试解析；
 * > 只验证一个引擎从不产生的「天象」字符串不足以证明实际投递接通。
 *
 * 所以这条链是四段，每段都留痕：
 *
 * 1. **事件来源**：`api/org/dispatch.py:extract` 调用引擎自己的 `auto.extract`
 *    （`EV_NAME` 的七类随机事件 + `NOTE_RX` 的在办注文）。规则不抄到 TS。
 * 2. **路由配置**：`w["auto"]["route"]` 覆盖 `auto.ROUTE0`，口径照 `auto.route`。
 * 3. **组织/岗位/人物/任职引用**：这里的 `resolveRouteSubject`——
 *    **按组织 ID → 岗位 ID → 当前有效任职者**，而不是引擎 `_holder` 那种全表按名字找。
 *    这正是「同名岗位跨组织不串人」的实现处。
 * 4. **收件记录**：`buildRecords` 产出与 `auto.write_inbox` 同形的记录
 *    （`to`/`co`/`cc`/`身份`），同一人兼任多职在同一条事件里**只收一次**。
 *
 * 本模块是纯函数：只解析与组装，不写文件、不改 world。写入由调用方在事务里做。
 */

import type { OrgExt } from "./schema";
import { resolveHolder } from "./dispatch";

/** 引擎抽出来的事件（`auto.extract` 的返回项，只列用到的字段）。 */
export interface EngineEvent {
  kind: string;
  key: string;
  text: string;
  /** 事件涉及的在办编号（E 编号），部分事件才有 */
  ref?: string | null;
  /** 事件涉及的人物（如党争被劾者） */
  who?: string | null;
  /** 灾情省份 */
  prov?: string | null;
  /** ABM 类事件标记 */
  abm?: number;
}

/** 路由配置（`auto.ROUTE0` 的形状，存档可覆盖）。 */
export interface RouteConfig {
  lead: string;
  co?: string[];
  lvl?: number;
  up?: number;
  up_lead?: string;
  up_co?: string[];
  up_by?: string;
}

/** 解析出来的「这一路的收件人」。 */
export type SubjectResolution =
  | {
      ok: true;
      /** 引擎人物名 */
      engineName: string;
      /** 解析到的组织/岗位/任职（`@` 类人物引用没有岗位，为 null） */
      unitId: string | null;
      positionId: string | null;
      appointmentId: string | null;
      /** 怎么解析到的（写进证据，便于核对「不是按名字猜的」） */
      via: string;
    }
  | { ok: false; reason: "vacant" | "ambiguous" | "not-found"; message: string };

/**
 * 把路由里的一个「对象」解析成当前在任者。
 *
 * 路由里的对象有三种写法（照 `auto.py:ROUTE0` 的用法）：
 *
 * | 写法 | 含义 | 解析方式 |
 * |---|---|---|
 * | `@被劾` / `@who` / `@E05` / `@qi` | 指事件里的人 | 取事件的 `who` 或引用事项的 `who`，**按人名** |
 * | 组织名（`总会`） | 指这个组织的**首长** | 组织 → 首长岗位（`head`）→ 在任者 |
 * | 职掌名（`户部`、`兵部`） | 指这个岗位 | 岗位名 → 唯一岗位 → 在任者 |
 *
 * 三条都必须**唯一**：组织名的匹配只认 `active` 且名字完全相等；岗位名跨组织
 * 出现多次时返回 `ambiguous`（工单原话「同名岗位不可跨组织串人」），
 * 绝不像 `_holder` 那样「先全等、再不等于就取包含的第一个」。
 *
 * @param eventOwner 事件涉及的人（`@` 类引用在 TS 侧已经查出来；没有则 null）
 */
export function resolveRouteSubject(
  ext: OrgExt,
  subject: string,
  turn: number,
  eventOwner: string | null,
): SubjectResolution {
  // ── `@` 类：指事件里的人，不是组织对象 ──
  if (subject.startsWith("@")) {
    if (!eventOwner) {
      return {
        ok: false,
        reason: "vacant",
        message: `路由「${subject}」指向事件中的人，但该事件没有可确定的对象（不猜）`,
      };
    }
    const hits = ext.characters.filter((c) => c.engineName === eventOwner);
    if (hits.length === 0) {
      return { ok: false, reason: "not-found", message: `「${eventOwner}」不在组织扩展人物表里` };
    }
    if (hits.length > 1) {
      return { ok: false, reason: "ambiguous", message: `「${eventOwner}」对应多个稳定 ID` };
    }
    const ch = hits[0]!;
    if (ch.status === "departed") {
      return { ok: false, reason: "vacant", message: `「${eventOwner}」已去职，不能接单` };
    }
    return {
      ok: true,
      engineName: ch.engineName,
      unitId: null,
      positionId: null,
      appointmentId: null,
      via: `路由 ${subject} → 事件对象 ${eventOwner}`,
    };
  }

  // ── 先当**组织**看：组织名 → 首长岗位 ──
  const units = ext.units.filter((u) => u.name === subject && u.status === "active");
  if (units.length > 1) {
    return {
      ok: false,
      reason: "ambiguous",
      message: `有 ${units.length} 个同名组织「${subject}」（${units.map((u) => u.id).join("、")}），须指明组织 ID`,
    };
  }
  if (units.length === 1) {
    const unit = units[0]!;
    const heads = ext.positions.filter((p) => p.unitId === unit.id && p.head === true);
    if (heads.length > 1) {
      return {
        ok: false,
        reason: "ambiguous",
        message: `组织「${subject}」标了 ${heads.length} 个首长岗（${heads.map((p) => p.name).join("、")}）`,
      };
    }
    if (heads.length === 1) {
      const r = resolveHolder(ext, { unitId: unit.id, positionId: heads[0]!.id, role: "host" }, turn);
      return r.ok
        ? { ...r, unitId: unit.id, positionId: heads[0]!.id, via: `路由 ${subject} → 组织首长岗「${heads[0]!.name}」` }
        : r;
    }
    // 组织没标首长：只有唯一岗位时才不猜
    const positions = ext.positions.filter((p) => p.unitId === unit.id);
    if (positions.length === 1) {
      const r = resolveHolder(ext, { unitId: unit.id, positionId: positions[0]!.id, role: "host" }, turn);
      return r.ok
        ? { ...r, unitId: unit.id, positionId: positions[0]!.id, via: `路由 ${subject} → 唯一岗位「${positions[0]!.name}」` }
        : r;
    }
    return {
      ok: false,
      reason: "not-found",
      message: `组织「${subject}」未标首长岗，且有 ${positions.length} 个岗位，无法确定主办（须先标 head）`,
    };
  }

  // ── 再当**岗位**看：岗位名 → 必须唯一 ──
  const matches: { unitId: string; positionId: string; positionName: string; unitName: string }[] = [];
  for (const p of ext.positions) {
    if (p.name !== subject) continue;
    const u = ext.units.find((x) => x.id === p.unitId);
    if (!u || u.status !== "active") continue;
    matches.push({ unitId: u.id, positionId: p.id, positionName: p.name, unitName: u.name });
  }
  if (matches.length === 0) {
    return { ok: false, reason: "not-found", message: `组织与岗位里都没有「${subject}」` };
  }
  if (matches.length > 1) {
    return {
      ok: false,
      reason: "ambiguous",
      message:
        `岗位「${subject}」在 ${matches.length} 个组织存在（${matches.map((m) => `${m.unitName}/${m.positionId}`).join("、")}）` +
        "，须指明组织（同名岗位不跨组织串人）",
    };
  }
  const m = matches[0]!;
  const r = resolveHolder(ext, { unitId: m.unitId, positionId: m.positionId, role: "host" }, turn);
  return r.ok ? { ...r, unitId: m.unitId, positionId: m.positionId, via: `路由 ${subject} → 岗位「${m.unitName}/${m.positionName}」` } : r;
}

/** 一条收件记录（形状照 `auto.route` 的 rec，`write_inbox` 直接可写）。 */
export interface DeliveryRecord {
  id: string;
  t: number;
  date: string;
  lvl: number;
  kind: string;
  to: string;
  role: string;
  co: string[];
  cc: string[];
  text: string;
  refs: unknown[];
  wake: boolean;
  /** 解析路径，供证据核对 */
  resolved: {
    lead: { subject: string; via: string; unitId: string | null; positionId: string | null; appointmentId: string | null };
    co: { subject: string; engineName: string; via: string }[];
    /** 同一人兼任多职时只收一次，这里记下他承担的全部角色 */
    deduped: { engineName: string; roles: string[] }[];
  };
}

export interface DeliveryOutcome {
  records: DeliveryRecord[];
  /** 解析失败（出缺/歧义/找不到）——**不投给任何人**，报出来等人处理 */
  failures: { kind: string; subject: string; reason: string; message: string }[];
}

/**
 * 一条事件 + 一条路由 → 收件记录。
 *
 * 主办出缺时**不退回魏芷凝**（引擎 `route()` 是 `if orphan: lead = wei`），
 * 因为那会把「没人办」伪装成「有人办」。这里明确报 `vacant`，
 * 由上层按工单 §6「没有接任者时按规则挂待圣裁/出缺」处理。
 */
export function deliverEvent(input: {
  ext: OrgExt;
  event: EngineEvent;
  route: RouteConfig;
  turn: number;
  date: string;
  /** 事件涉及的人（`@` 类引用用；由调用方从事件或事项里查好） */
  eventOwner: string | null;
  /** 抄送对象（司礼监等），已解析成引擎人名 */
  cc?: string[];
}): DeliveryOutcome {
  const { ext, event, route, turn, date } = input;
  const failures: DeliveryOutcome["failures"] = [];
  const lvl = route.lvl ?? 0;

  const lead = resolveRouteSubject(ext, route.lead, turn, input.eventOwner);
  if (!lead.ok) {
    failures.push({ kind: event.kind, subject: route.lead, reason: lead.reason, message: lead.message });
    return { records: [], failures };
  }

  const co: { subject: string; engineName: string; via: string }[] = [];
  const seen = new Set<string>([lead.engineName]);
  for (const subject of route.co ?? []) {
    const r = resolveRouteSubject(ext, subject, turn, input.eventOwner);
    if (!r.ok) {
      failures.push({ kind: event.kind, subject, reason: r.reason, message: r.message });
      continue;
    }
    // 同一人兼任多职：只收一次（工单 §7「同人物兼任不能重复收件」）
    if (seen.has(r.engineName)) continue;
    seen.add(r.engineName);
    co.push({ subject, engineName: r.engineName, via: r.via });
  }

  const cc = [...new Set((input.cc ?? []).filter((n) => !seen.has(n)))];
  const role = ext.appointments
    .filter((a) => a.characterId === ext.characters.find((c) => c.engineName === lead.engineName)?.id)
    .map((a) => ext.positions.find((p) => p.id === a.positionId)?.name)
    .filter((n): n is string => Boolean(n))[0] ?? "司礼监";

  const record: DeliveryRecord = {
    // 记录 id 与引擎同口径（`t·key`），这样重投时 `write_inbox` 的去重能生效
    id: `R${turn}·${event.key}`,
    t: turn,
    date,
    lvl,
    kind: event.kind,
    to: lead.engineName,
    role,
    co: co.map((c) => c.engineName),
    cc,
    text: event.text.slice(0, 160),
    refs: event.ref ? [event.ref] : [],
    wake: lvl >= 1,
    resolved: {
      lead: {
        subject: route.lead,
        via: lead.via,
        unitId: lead.unitId,
        positionId: lead.positionId,
        appointmentId: lead.appointmentId,
      },
      co,
      deduped: [
        { engineName: lead.engineName, roles: [route.lead] },
        ...co.map((c) => ({ engineName: c.engineName, roles: [c.subject] })),
      ],
    },
  };
  return { records: [record], failures };
}
