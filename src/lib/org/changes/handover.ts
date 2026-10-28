/**
 * 在办交接（P1b-2 工单 §6）。
 *
 * > 撤编或去职必须列出人员、岗位、首长、路由、授权、**在办和未执行任务的去向**。
 * > 没有接任者时按规则挂待圣裁/出缺；**无法完整处理的方案不能执行**。
 *
 * 为什么单独一个模块：在办事项不在 `org_ext` 里，它是引擎的 `world.active`
 * （E 编号的案/工程/政令/待圣裁/叛乱）。组织变更与在办事项是两份数据，
 * 但「谁去职了、他手上的事归谁」必须是同一个决定，所以这里把它们对上。
 *
 * 三条纪律：
 * 1. **不猜接班**。没给 `handoverTo` 就明确拒绝，并列出未处理的 E 编号。
 * 2. **只改 `who`，不改 `due`/`p`/`loot`**。交接是换人，不是重新结算。
 * 3. **记录是谁交接的**。`handover` 字段留痕，历史可查（工单 §7「历史任务保留
 *    执行时身份和版本」——原来的人记在 `handoverFrom`）。
 */

/** 在办事项在存档里的形状（`sim.py:INIT` 的 `active` 元素，只列用到的键）。 */
export interface ActiveItemRow {
  id: string;
  t: string;
  /** 主办。引擎允许「甲/乙」表示合办，所以按 `/` 拆开比对 */
  who?: string;
  k?: string;
  due?: number;
  p?: number;
  src?: string;
  [key: string]: unknown;
}

export interface PendingTask {
  id: string;
  title: string;
  /** 该事项上的主办原值（可能是「甲/乙」） */
  who: string;
  kind?: string;
}

/**
 * 某人名下的在办事项。
 *
 * `who` 可能是 `秦惊鸿/陆璇玑` 这种合办写法，所以按 `/` 拆开逐个比对；
 * **不做包含匹配**——姓名里含另一个姓名的情形不该串人（同名岗位跨组织的同一课）。
 */
export function tasksOf(active: ActiveItemRow[], engineName: string): PendingTask[] {
  // 「皇上」不是名册人物：`who: 皇上` 表示待圣裁，不是某位臣子的在办。
  // 把它算给谁都会得出「御案要交接给臣子」这种明显不对的结论。
  if (!engineName || engineName === "皇上") return [];
  return active
    .filter((e) => (e.who ?? "").split("/").map((s) => s.trim()).includes(engineName))
    .map((e) => ({ id: e.id, title: e.t, who: e.who ?? "", kind: e.k }));
}

/** 某组织全部岗位在任者名下的在办事项（撤编用）。 */
export function tasksOfUnit(
  active: ActiveItemRow[],
  unitId: string,
  holders: string[],
): PendingTask[] {
  const seen = new Set<string>();
  const out: PendingTask[] = [];
  for (const name of holders) {
    for (const task of tasksOf(active, name)) {
      if (seen.has(task.id)) continue;
      seen.add(task.id);
      out.push(task);
    }
  }
  void unitId;
  return out;
}

/**
 * 把某人名下的在办事项转给另一人（就地修改 `active`）。
 *
 * 合办写法保留其余合办人：`甲/乙` 里只换掉甲，变成 `丙/乙`。
 * 若目标人已经在合办名单里，就去重（不能出现 `丙/丙`）。
 */
export function transferTasks(
  active: ActiveItemRow[],
  fromName: string,
  toName: string,
  turn: number,
): { moved: string[] } {
  const moved: string[] = [];
  for (const e of active) {
    const parts = (e.who ?? "").split("/").map((s) => s.trim()).filter(Boolean);
    if (!parts.includes(fromName)) continue;
    const next = [...new Set(parts.map((p) => (p === fromName ? toName : p)))];
    e.who = next.join("/");
    // 留痕：谁在什么时候把哪件事交出来的（不改 due/p/loot）
    e.handoverFrom = fromName;
    e.handoverTurn = turn;
    moved.push(e.id);
  }
  return { moved };
}

/**
 * 检查一次去职/撤编是否把在办事项交代清楚了。
 *
 * @param leaving 要离开的人（引擎姓名）
 * @param handoverTo 接班人的引擎姓名；没给就要求给
 * @param active 在办事项
 */
export function checkHandover(
  leaving: string[],
  handoverTo: string | null,
  active: ActiveItemRow[],
): { ok: true; tasks: PendingTask[] } | { ok: false; reason: string; tasks: PendingTask[] } {
  const tasks: PendingTask[] = [];
  const seen = new Set<string>();
  for (const name of leaving) {
    for (const task of tasksOf(active, name)) {
      if (seen.has(task.id)) continue;
      seen.add(task.id);
      tasks.push(task);
    }
  }
  if (tasks.length === 0) return { ok: true, tasks };
  if (!handoverTo) {
    return {
      ok: false,
      reason:
        `${leaving.join("、")} 名下还有 ${tasks.length} 件在办（${tasks.map((t) => `${t.id} ${t.title}`).join("、")}），` +
        "须先指定交接对象（handoverTo）；不猜接班、不挂空",
      tasks,
    };
  }
  if (leaving.includes(handoverTo)) {
    return { ok: false, reason: `交接对象不能是自己（${handoverTo}）`, tasks };
  }
  return { ok: true, tasks };
}
