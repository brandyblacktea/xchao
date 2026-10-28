/**
 * 兼容投影：`org_ext` → 旧引擎要的形状（P1b-1，只读）。
 *
 * 工单 §7 原文：
 * > 启用后组织/岗位/任职仅在 `org_ext` 编辑，旧字段由**统一适配器**生成。
 * > 保持 `meta.roster` 的姓名→职务和旧 `roster_map` 返回形状；
 * > 新接口另带稳定引用，不破坏现有提示词/文本层契约。
 *
 * 所以这个模块负责「一份数据、两种形状」：权威在 `org_ext`，
 * 旧引擎（`sim.py` 读 `world.roster`）看到的投影由这里生成。
 *
 * **只读、纯函数**。P1b-2 才会把它接进写入路径（那时旧写入口要同步进适配器或拒绝）。
 *
 * 三条投影规则，都是工单点名要求的：
 *
 * 1. **主职必须显式**。多任职的人投影到旧单岗位契约时，用 `appointments.primary`
 *    指定的那条，**不按数组第一条**（工单 §3、§7 各说了一遍）。
 * 2. **无法无损映射则留待办**，不任取首职。比如某人有多条 active 任职但**没有**
 *    标记 primary —— 这时不猜，报出来。
 * 3. **去职人物允许没有在任岗位**（工单 §3），投影时跳过，不伪造。
 */

import type { AppointmentRow, OrgExt, PositionRow } from "./schema";

/** 旧引擎名册行的形状（`world.roster` 的元素）。 */
export interface LegacyRosterRow {
  name: string;
  post: string;
  fac: string;
  org: string;
  fen: string;
  since?: number;
  by?: string;
  duty?: string;
  boss?: string;
}

export interface ProjectionResult {
  /** 可投影的行。未映射的见 `pending` */
  roster: LegacyRosterRow[];
  /** 无法无损映射的人物：不猜、不塞，列出来等人处理 */
  pending: { engineName: string; reason: string }[];
}

/**
 * `org_ext` + 既有角色数据 → 旧名册形状。
 *
 * @param ext 组织扩展
 * @param turn 当前回合（在任判定用）
 * @param facetOf 姓名 → 派系（派系仍从既有角色数据读，不从 org_ext 读）
 */
export function projectToLegacyRoster(
  ext: OrgExt,
  turn: number,
  facetOf: (engineName: string) => string | undefined,
): ProjectionResult {
  const posById = new Map<string, PositionRow>(ext.positions.map((p) => [p.id, p]));
  const unitById = new Map(ext.units.map((u) => [u.id, u]));
  const charById = new Map(ext.characters.map((c) => [c.id, c]));

  const roster: LegacyRosterRow[] = [];
  const pending: ProjectionResult["pending"] = [];

  for (const ch of ext.characters) {
    if (ch.status === "departed") {
      // 去职：允许没有在任岗位，不投影（旧引擎会从 roster 删掉他，只留 roster_gone）
      continue;
    }

    const active = ext.appointments.filter(
      (a) =>
        a.characterId === ch.id &&
        a.status === "active" &&
        a.startTurn <= turn &&
        (a.endTurn === null || a.endTurn === undefined || turn < a.endTurn),
    );

    if (active.length === 0) {
      // 在职但没有任何在任岗位：数据不完整，报出来而不是跳过
      pending.push({ engineName: ch.engineName, reason: "在册但无在任岗位，无法投影" });
      continue;
    }

    const chosen = pickPrimary(active);
    if (!chosen) {
      // 多任职但没标主职 —— 工单要求「不按数组首条默认」，所以这里必须报出来
      pending.push({
        engineName: ch.engineName,
        reason: `有 ${active.length} 条在任（兼任）但未指定兼容投影的主职`,
      });
      continue;
    }

    const binding = ext.legacyBindings.find((b) => b.characterId === ch.id);
    if (binding?.primaryAppointmentId && binding.primaryAppointmentId !== chosen.id) {
      pending.push({ engineName: ch.engineName, reason: "主职与旧字段绑定不一致" });
      continue;
    }
    const pos = posById.get(chosen.positionId);
    if (!pos) {
      pending.push({ engineName: ch.engineName, reason: `主职岗位 ${chosen.positionId} 不存在` });
      continue;
    }
    const unit = unitById.get(pos.unitId);
    if (!unit || unit.status !== "active") {
      pending.push({ engineName: ch.engineName, reason: `岗位所属组织 ${pos.unitId} 不存在` });
      continue;
    }

    const fac = facetOf(ch.engineName);
    if (!fac) {
      pending.push({ engineName: ch.engineName, reason: "派系来源未知，无法无损投影" });
      continue;
    }
    roster.push({
      name: ch.engineName,
      post: pos.name,
      fac,
      org: unit.name,
      // 旧引擎物化时缺 fen 取 post（`zonghui.py:47`），这里保持同口径
      fen: chosen.fen || pos.name,
      since: chosen.startTurnKnown === false ? undefined : chosen.startTurn,
      by: "org_ext 投影",
      duty: pos.duties,
      boss: pos.parentPositionId
        ? posById.get(pos.parentPositionId)?.name
        : undefined,
    });
  }

  return {
    roster: roster.sort((a, b) => a.name.localeCompare(b.name, "zh")),
    pending: pending.sort((a, b) => a.engineName.localeCompare(b.engineName, "zh")),
  };
}

/**
 * 选出用于兼容投影的那一条任职。
 *
 * **只认显式 `primary`**，绝不按顺序取第一条。若有多条 primary（数据错误）
 * 或没有 primary，返回 null —— 由调用方报「待办」。
 */
export function pickPrimary(active: AppointmentRow[]): AppointmentRow | null {
  const primaries = active.filter((a) => a.primary);
  if (primaries.length === 1) return primaries[0]!;
  // 0 条或多条都不猜
  return null;
}

/**
 * 反查：旧姓名 → 稳定人物 ID。
 *
 * 用于「旧姓名链接经绑定解析」（工单 §5 的 `GET /characters/[characterId]`）。
 * 重名/冲突要明报，不静默合并（工单 §3 末条）。
 */
export function resolveCharacterId(
  ext: OrgExt,
  engineName: string,
): { ok: true; id: string } | { ok: false; reason: string } {
  const hits = ext.characters.filter((c) => c.engineName === engineName);
  if (hits.length === 1) return { ok: true, id: hits[0]!.id };
  if (hits.length === 0) return { ok: false, reason: `名册里没有「${engineName}」` };
  return {
    ok: false,
    reason: `「${engineName}」对应 ${hits.length} 个稳定 ID（重名冲突），需人工指定`,
  };
}
