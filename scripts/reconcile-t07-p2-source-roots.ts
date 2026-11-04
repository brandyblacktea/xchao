/**
 * T07-P2 0015 后：按 oral 组成员重算 `workflow_source_root` 的 state/current/latest/revision_count。
 *
 * 默认 **dry-run**（只打印 proposed fixes，不写库）。`--apply` 在 per-root advisory 锁下：
 *   ① 全组行 `FOR UPDATE` + 读根 → ② 计算目标形状 → ③ 写前**重读并比对** CAS 基准
 *   （组签名 + 根形状 + 根 updated_at）→ ④ 条件 UPDATE（`WHERE` 带 CAS 谓词）→ ⑤ 同事务复查。
 *
 * 因此「先算计划、后取锁」的旧窗口被消除：计算在锁内完成，写回是条件写，
 * 期间若有人改了组内 workflow 或根，则 0 行更新 → 冲突拒绝并重试（默认 3 次），
 * 绝不覆盖新状态。0015 触发器（`t07_p2_refresh_workflow_source_root`）在同根
 * advisory 锁下自动重算；本脚本用于历史漂移巡检与批量修正，**不修改** `governance_workflow`。
 */
import postgres from "postgres";

import { mapRawOralWorkflowRow, type RawOralWorkflowRow } from "@/lib/workflow/p2/oral-row-map";
import {
  groupOralWorkflowRows,
  planOralSourceRootBackfill,
  type OralWorkflowRow,
} from "@/lib/workflow/p2/source-root-backfill";

/** 全局回填锁；与 per-root 键（150015, hashtext(root)）同键空间。 */
const ADVISORY_KEY = 150015;
const MAX_ATTEMPTS = 3;

export type RootRow = {
  id: string;
  user_id: string;
  save_id: string;
  source_kind: string;
  source_key: string;
  state: string;
  current_workflow_id: string | null;
  latest_workflow_id: string | null;
  revision_count: number;
  updated_at: string;
  /** 行版本（`xmin`），仅在锁内读取时填充；用于零精度损失的 CAS。 */
  row_version?: string;
};

export type RootShape = {
  state: string;
  current_workflow_id: string | null;
  latest_workflow_id: string | null;
  revision_count: number;
};

type ProposedFix = {
  rootId: string;
  groupKey: string;
  reason: string;
  before: RootShape;
  after: RootShape;
};

export type ApplyOutcome =
  | { ok: true; applied: string[]; attempts: number }
  | { ok: false; reason: string; attempts: number };

const ORAL_SELECT = `  select id, user_id, save_id, source_mode, source_message_id, conversation_id, summon_no,
         intent_type, status, oracle_text, title, created_at, executed_version,
         parent_workflow_id, parent_inherit_trust, source_root_id, revision_no, protocol_version
  from public.governance_workflow
  where (
    (source_mode = 'single_message' and source_message_id is not null)
    or (source_mode = 'summon' and conversation_id is not null and summon_no is not null)
  )
  order by id
`;

type RawOralDbRow = RawOralWorkflowRow & {
  source_root_id: string | null;
  revision_no: number | null;
  protocol_version: number | null;
};

function mapOralDbRows(raw: RawOralDbRow[]): OralWorkflowRow[] {
  return raw.map((r) => ({
    ...mapRawOralWorkflowRow(r),
    sourceRootId: r.source_root_id,
    revisionNo: r.revision_no,
    protocolVersion: r.protocol_version,
  }));
}

function sameUuid(a: string | null | undefined, b: string | null | undefined): boolean {
  if (a == null && b == null) return true;
  if (a == null || b == null) return false;
  return a === b;
}

function sameShape(a: RootShape, b: RootShape): boolean {
  return (
    a.state === b.state &&
    sameUuid(a.current_workflow_id, b.current_workflow_id) &&
    sameUuid(a.latest_workflow_id, b.latest_workflow_id) &&
    a.revision_count === b.revision_count
  );
}

function pickRootShape(root: RootRow | RootShape): RootShape {
  return {
    state: root.state,
    current_workflow_id: root.current_workflow_id,
    latest_workflow_id: root.latest_workflow_id,
    revision_count: root.revision_count,
  };
}

function shapeFromPlan(plan: ReturnType<typeof planOralSourceRootBackfill>[number]): RootShape {
  return {
    state: plan.state,
    current_workflow_id: plan.currentWorkflowId,
    latest_workflow_id: plan.latestWorkflowId,
    revision_count: plan.revisionCount,
  };
}

/**
 * 组的 CAS 基准：成员 id + 状态 + 影响派生结果的证据列。
 * 不含回填/对账自身写入的 sourceRootId / revisionNo / protocolVersion。
 */
export function groupCasSignature(group: OralWorkflowRow[]): string {
  return [...group]
    .sort((a, b) => a.id.localeCompare(b.id))
    .map(
      (r) =>
        `${r.id}:${r.status}:${r.intentType}:${r.parentWorkflowId ?? ""}:${r.parentInheritTrust ?? ""}:${r.executedVersion ?? ""}:${r.createdAt.getTime()}`,
    )
    .join("|");
}

type PlanForGroup =
  | { kind: "no-root" }
  | { kind: "multi-root"; rootIds: string[] }
  | { kind: "plan"; rootId: string; plan: ReturnType<typeof planOralSourceRootBackfill>[number] };

function planForGroup(
  rootsById: Map<string, RootRow>,
  gk: string,
  group: OralWorkflowRow[],
): PlanForGroup {
  const linked = new Set(group.map((r) => r.sourceRootId).filter((id): id is string => id != null));
  if (linked.size === 0) return { kind: "no-root" };
  if (linked.size > 1) return { kind: "multi-root", rootIds: [...linked] };
  const rootId = [...linked][0]!;
  const plan = planOralSourceRootBackfill(group)[0];
  if (!plan) return { kind: "no-root" };
  if (!rootsById.has(rootId)) return { kind: "plan", rootId, plan };
  return { kind: "plan", rootId, plan };
}

export function buildFixes(
  rootsById: Map<string, RootRow>,
  oralRows: OralWorkflowRow[],
): ProposedFix[] {
  const fixes: ProposedFix[] = [];
  const byGroup = groupOralWorkflowRows(oralRows);
  const rootIdsInGroups = new Set<string>();

  for (const [gk, group] of byGroup) {
    const planned = planForGroup(rootsById, gk, group);
    if (planned.kind === "no-root") continue;
    if (planned.kind === "multi-root") {
      for (const rootId of planned.rootIds) {
        const root = rootsById.get(rootId);
        if (!root) continue;
        fixes.push({
          rootId,
          groupKey: gk,
          reason: "组内 workflow 指向多个 source_root_id（需人工排查，脚本不自动修）",
          before: pickRootShape(root),
          after: pickRootShape(root),
        });
      }
      continue;
    }

    const { rootId, plan } = planned;
    rootIdsInGroups.add(rootId);
    const root = rootsById.get(rootId);
    const after = shapeFromPlan(plan);
    if (!root) {
      fixes.push({
        rootId,
        groupKey: gk,
        reason: "workflow 已关联但 workflow_source_root 行缺失（本脚本只 UPDATE，不 INSERT）",
        before: { state: "?", current_workflow_id: null, latest_workflow_id: null, revision_count: 0 },
        after,
      });
      continue;
    }
    if (sameShape(pickRootShape(root), after)) continue;
    fixes.push({
      rootId,
      groupKey: gk,
      reason: `state ${root.state}→${after.state}; current ${root.current_workflow_id ?? "null"}→${after.current_workflow_id ?? "null"}; latest ${root.latest_workflow_id ?? "null"}→${after.latest_workflow_id ?? "null"}; revision_count ${root.revision_count}→${after.revision_count}`,
      before: pickRootShape(root),
      after,
    });
  }

  for (const root of rootsById.values()) {
    if (rootIdsInGroups.has(root.id)) continue;
    if (root.source_kind !== "single_message" && root.source_kind !== "summon") continue;
    fixes.push({
      rootId: root.id,
      groupKey: `${root.user_id}:${root.save_id}:${root.source_kind}:${root.source_key}`,
      reason: "根表存在但无 oral 组成员（orphan root，仅报告）",
      before: pickRootShape(root),
      after: pickRootShape(root),
    });
  }

  return fixes;
}

export function actionableOf(fixes: ProposedFix[]): ProposedFix[] {
  return fixes.filter((f) => !sameShape(f.before, f.after));
}

/**
 * 从数据库当前状态重新扫描并生成 apply 规格（重试用；不沿用任何旧快照）。
 */
export async function planApplyFromDb(sql: postgres.Sql): Promise<{
  fixes: ProposedFix[];
  specs: ApplySpec[];
  oralRows: OralWorkflowRow[];
  roots: RootRow[];
}> {
  const raw = (await sql.unsafe(ORAL_SELECT)) as unknown as RawOralDbRow[];
  const oralRows = mapOralDbRows(raw);
  const roots = (await sql<RootRow[]>`
    select id, user_id, save_id, source_kind, source_key, state,
           current_workflow_id, latest_workflow_id, revision_count, updated_at::text
    from public.workflow_source_root
    where source_kind in ('single_message', 'summon')
    order by id
  `) as RootRow[];
  const rootsById = new Map(roots.map((r) => [r.id, r]));
  const fixes = buildFixes(rootsById, oralRows);
  const actionable = actionableOf(fixes);

  const sigByRoot = new Map<string, string>();
  for (const [, group] of groupOralWorkflowRows(oralRows)) {
    for (const id of new Set(group.map((r) => r.sourceRootId).filter((x): x is string => x != null))) {
      sigByRoot.set(id, groupCasSignature(group));
    }
  }
  const specs: ApplySpec[] = actionable
    .filter((f) => rootsById.has(f.rootId))
    .map((f) => {
      const root = rootsById.get(f.rootId)!;
      return {
        rootId: f.rootId,
        expected: pickRootShape(root),
        expectedGroupSig: sigByRoot.get(f.rootId) ?? "",
      };
    });
  return { fixes, specs, oralRows, roots };
}

/**
 * 单根 apply（锁内重算 + 条件写）。
 *
 * 锁序：advisory(150015, root) → 读组 → 锁根行 → 再读组（CAS）→ 锁内派生 → 条件 UPDATE。
 *
 * 关键点（第六轮复审）：
 * - **不做**「锁外先算计划、锁内无条件写」。计划一律在**拿到同一把根锁之后**重算，
 *   所以并发撤回/改稿的新状态一定参与计算，不会被计划快照覆盖。
 * - 写回是**条件 UPDATE**（state / current / latest / revision_count / updated_at 全等），
 *   任一处被并发改动则 0 行 → 冲突，整体重试；重试仍冲突则拒绝，绝不重写。
 * - `conflict_frozen` **不自动解冻**（§2.4）。
 */
async function applyOneRoot(
  tx: postgres.TransactionSql,
  spec: { rootId: string; expected: RootShape; expectedGroupSig: string },
): Promise<
  | { ok: true; wrote: boolean; superseded: boolean; reason: string }
  | { ok: false; reason: string }
> {
  // ① 根锁：per-root advisory（与回填/对账/触发器同键空间）+ 根行锁。锁序固定，先键后行。
  await tx`select pg_advisory_xact_lock(${ADVISORY_KEY}, hashtext(${spec.rootId}::text))`;

  const rootRows = (await tx<RootRow[]>`
    select id, user_id, save_id, source_kind, source_key, state,
           current_workflow_id, latest_workflow_id, revision_count, updated_at::text,
           xmin::text AS row_version
    from public.workflow_source_root
    where id = ${spec.rootId}
    for update
  `) as RootRow[];
  if (rootRows.length !== 1) {
    return { ok: false, reason: `根 ${spec.rootId} 已不存在` };
  }
  const root = rootRows[0]!;

  if (root.state === "conflict_frozen") {
    return { ok: false, reason: `根 ${spec.rootId} 已冻结，拒绝自动改写（§2.4 不自动解冻）` };
  }

  // ② 锁内读组：唯一权威快照，计划只从这里算。
  const group = await readGroupRows(tx, spec.rootId);
  if (group.length === 0) {
    return { ok: false, reason: `根 ${spec.rootId} 下没有 oral 组成员` };
  }

  // ③ CAS：锁内组签名必须等于调用方计划时的基准。不一致说明快照已过期，
  //    拒绝按旧计划写入（调用方应重算后重试），绝不拿旧计划覆盖新状态。
  const sig = groupCasSignature(group);
  if (sig !== spec.expectedGroupSig) {
    return {
      ok: false,
      reason: `根 ${spec.rootId} 组状态已变（CAS 基准过期），拒绝按旧计划写入`,
    };
  }

  // ④ 锁内派生：唯一权威规则（与 TS legacy-root-conflicts 同构）。
  const plan = planOralSourceRootBackfill(group)[0];
  if (!plan) {
    return { ok: false, reason: `根 ${spec.rootId} 无法生成回填计划` };
  }
  const target = shapeFromPlan(plan);

  // ⑤ 已收敛：不写。
  if (sameShape(pickRootShape(root), target)) {
    const superseded = !sameShape(spec.expected, target);
    return {
      ok: true,
      wrote: false,
      superseded,
      reason: superseded
        ? "并发方已把根修正为目标形状，本次不写入（不覆盖新状态）"
        : "根已是目标形状",
    };
  }

  // ⑥ 条件写：行版本 (xmin) + 逐列一起做 CAS。行锁已持有，xmin 精确且无精度损失
  //    （用 updated_at 文本往返会丢微秒，导致假冲突），任何外部改动都会让这里 0 行。
  const updated = (await tx`
    update public.workflow_source_root
    set state = ${target.state},
        current_workflow_id = ${target.current_workflow_id},
        latest_workflow_id = ${target.latest_workflow_id},
        revision_count = ${target.revision_count},
        updated_at = now()
    where id = ${spec.rootId}
      and xmin::text = ${root.row_version ?? ""}
      and state = ${root.state}
      and current_workflow_id is not distinct from ${root.current_workflow_id}
      and latest_workflow_id is not distinct from ${root.latest_workflow_id}
      and revision_count = ${root.revision_count}
    returning id
  `) as unknown as { id: string }[];
  if (updated.length !== 1) {
    return { ok: false, reason: `根 ${spec.rootId} 在写回时已被并发修改（条件 UPDATE 0 行）` };
  }

  // ⑦ 写后复查：新形状必须等于锁内目标。
  const afterRows = (await tx<RootShape[]>`
    select state, current_workflow_id, latest_workflow_id, revision_count
    from public.workflow_source_root where id = ${spec.rootId}
  `) as RootShape[];
  if (afterRows.length !== 1 || !sameShape(afterRows[0]!, target)) {
    return { ok: false, reason: `根 ${spec.rootId} 写后复查不一致` };
  }
  return { ok: true, wrote: true, superseded: false, reason: "已按锁内派生形状写入" };
}

async function readGroupRows(
  tx: postgres.TransactionSql,
  rootId: string,
): Promise<OralWorkflowRow[]> {
  const raw = (await tx.unsafe(ORAL_SELECT)) as unknown as RawOralDbRow[];
  return mapOralDbRows(raw).filter((r) => r.sourceRootId === rootId);
}


export type ApplySpec = {
  rootId: string;
  expected: RootShape;
  expectedGroupSig: string;
};

export type ApplyDetail = {
  rootId: string;
  wrote: boolean;
  superseded: boolean;
  reason: string;
};

/**
 * 在一个事务里按 rootId 升序逐根 apply（固定锁序避免死锁）。
 * 任一根冲突 → 整事务回滚 → 重试最多 `MAX_ATTEMPTS` 次 → 仍冲突则拒绝（不部分写入）。
 */
export async function applyFixesTx(
  sql: postgres.Sql,
  specs: ApplySpec[],
  opts: { maxAttempts?: number; replan?: () => Promise<ApplySpec[]> } = {},
): Promise<
  | { ok: true; applied: string[]; details: ApplyDetail[]; attempts: number }
  | { ok: false; reason: string; attempts: number; details: ApplyDetail[] }
> {
  const maxAttempts = opts.maxAttempts ?? MAX_ATTEMPTS;
  let current = [...specs].sort((a, b) => a.rootId.localeCompare(b.rootId));
  let lastReason = "";
  let details: ApplyDetail[] = [];
  const appliedSoFar: string[] = [];

  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    if (current.length === 0) {
      return { ok: true, applied: appliedSoFar, details, attempts: attempt };
    }
    try {
      const result = await sql.begin(async (tx) => {
        await tx`select pg_advisory_xact_lock(${ADVISORY_KEY})`;
        const out: ApplyDetail[] = [];
        for (const spec of current) {
          const r = await applyOneRoot(tx, spec);
          if (!r.ok) throw new Error(`CAS_CONFLICT ${r.reason}`);
          out.push({
            rootId: spec.rootId,
            wrote: r.wrote,
            superseded: r.superseded,
            reason: r.reason,
          });
        }
        return out;
      });
      details = result as ApplyDetail[];
      return {
        ok: true,
        applied: [...appliedSoFar, ...details.filter((d) => d.wrote).map((d) => d.rootId)],
        details,
        attempts: attempt,
      };
    } catch (e) {
      lastReason = e instanceof Error ? e.message : String(e);
      details = [];
      // 非并发冲突（冻结根、根缺失、无法规划）不重试，直接拒绝。
      if (!lastReason.startsWith("CAS_CONFLICT")) {
        return { ok: false, reason: lastReason, attempts: attempt, details };
      }
      if (!opts.replan) {
        // 没有重算能力时立刻拒绝：宁可零写，也不拿旧计划覆盖新状态。
        return { ok: false, reason: lastReason, attempts: attempt, details };
      }
      // 有重算能力：以**数据库当前状态**重算计划后重试（不沿用任何旧快照）。
      current = (await opts.replan()).sort((a, b) => a.rootId.localeCompare(b.rootId));
    }
  }
  return {
    ok: false,
    reason: `并发冲突重试 ${maxAttempts} 次仍失败：${lastReason}`,
    attempts: maxAttempts,
    details,
  };
}

function parseArgs(argv: string[]): { apply: boolean; help: boolean } {
  return { apply: argv.includes("--apply"), help: argv.includes("--help") || argv.includes("-h") };
}

async function main(): Promise<void> {
  const { apply, help } = parseArgs(process.argv.slice(2));
  if (help) {
    console.log(
      [
        "用法：tsx scripts/reconcile-t07-p2-source-roots.ts [--apply]",
        "  默认 dry-run：只报告漂移，exit 2 表示存在可修正项。",
        "  --apply：在 per-root advisory 锁 + 行锁 + CAS 条件下写入；并发冲突自动重试 3 次。",
        "  conflict_frozen 根不自动解冻（§2.4），需人工裁决。",
      ].join("\n"),
    );
    return;
  }

  const url = process.env.DATABASE_URL ?? "";
  if (!url) {
    console.error("FAIL  必须配置 DATABASE_URL");
    process.exit(1);
  }

  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    console.error("FAIL  DATABASE_URL 不是合法 URL");
    process.exit(1);
  }
  const local = ["localhost", "127.0.0.1", "[::1]", "::1"].includes(parsed.hostname);
  const dbName = parsed.pathname.replace(/^\//, "");
  if (!local || (!/t07|p2|migrate|0015/i.test(dbName) && process.env.T07_P2_0015_MIGRATION_DB !== "1")) {
    console.error("FAIL  只允许本机隔离库（或设 T07_P2_0015_MIGRATION_DB=1）");
    process.exit(1);
  }

  const sql = postgres(url, { max: 3, prepare: false, onnotice: () => {} });
  /** 事务 apply 须固定单连接，避免 pool>1 时 session/xact 锁落在不同连接上自等待。 */
  const sqlApply = postgres(url, { max: 1, prepare: false, onnotice: () => {} });
  try {
    const tableExists = await sql<{ n: number }[]>`
      select count(*)::int as n from information_schema.tables
      where table_schema = 'public' and table_name = 'workflow_source_root'
    `;
    if (Number(tableExists[0]?.n ?? 0) === 0) {
      console.log("SKIP  workflow_source_root 不存在（未跑 0015）");
      return;
    }

    const raw = (await sql.unsafe(ORAL_SELECT)) as unknown as RawOralDbRow[];
    const oralRows = mapOralDbRows(raw);
    const roots = (await sql<RootRow[]>`
      select id, user_id, save_id, source_kind, source_key, state,
             current_workflow_id, latest_workflow_id, revision_count, updated_at::text
      from public.workflow_source_root
      where source_kind in ('single_message', 'summon')
      order by id
    `) as RootRow[];
    const rootsById = new Map(roots.map((r) => [r.id, r]));

    const fixes = buildFixes(rootsById, oralRows);
    const actionable = actionableOf(fixes);

    console.log(
      `reconcile-t07-p2-source-roots: mode=${apply ? "apply" : "dry-run"} oralRows=${oralRows.length} roots=${roots.length} drift=${actionable.length}`,
    );

    const actionableIds = new Set(actionable.map((f) => f.rootId));
    for (const fix of fixes) {
      const tag = actionableIds.has(fix.rootId) ? "DRIFT" : "INFO";
      console.log(
        `${tag}  root=${fix.rootId}  group=${fix.groupKey}\n       reason: ${fix.reason}\n       before: ${JSON.stringify(fix.before)}\n       after:  ${JSON.stringify(fix.after)}`,
      );
    }

    if (actionable.length === 0) {
      console.log("OK  无需修正");
      return;
    }

    // 缺根的 drift 只报告：脚本不 INSERT（避免与回填抢建根）。
    const insertNeeded = actionable.filter((f) => f.before.state === "?");
    const multiRoot = fixes.filter((f) => f.reason.includes("多个 source_root_id") && actionableIds.has(f.rootId));
    if (insertNeeded.length > 0 || multiRoot.length > 0) {
      console.error(
        `FAIL  ${insertNeeded.length} 个根缺失、${multiRoot.length} 组多根指向须人工处理；本脚本只做单根形状修正`,
      );
      process.exitCode = 3;
      return;
    }

    if (!apply) {
      console.log(
        `DRY-RUN  ${actionable.length} 条可修正；加 --apply 写入（per-root advisory 锁 + 行锁 + CAS）`,
      );
      process.exitCode = 2;
      return;
    }

    // CAS 基准取自初次扫描；锁内若已变化则拒绝，并以**数据库当前状态**重算后重试，
    // 绝不沿用旧计划覆盖新状态。
    const initial = await planApplyFromDb(sql);
    const outcome = await applyFixesTx(sqlApply, initial.specs, {
      replan: async () => (await planApplyFromDb(sqlApply)).specs,
    });
    if (!outcome.ok) {
      console.error(`FAIL  对账未完成（${outcome.attempts} 次尝试）：${outcome.reason}`);
      process.exit(1);
    }
    for (const d of outcome.details) {
      const tag = d.wrote ? "APPLIED" : d.superseded ? "SUPERSEDED" : "NOOP";
      console.log(`${tag}  root=${d.rootId}  ${d.reason}`);
    }
    console.log(
      `OK  已修正 ${outcome.applied.length} 条（第 ${outcome.attempts} 次尝试）${outcome.applied.length ? "：" + outcome.applied.join(",") : ""}`,
    );

    // 复查：写完再扫一遍，必须零 drift（幂等）。
    const residual = actionableOf((await planApplyFromDb(sql)).fixes);
    if (residual.length > 0) {
      console.error(`FAIL  写入后仍有 ${residual.length} 条漂移（幂等性未达成）`);
      process.exit(1);
    }
    console.log("OK  写入后复查零漂移（幂等）");
  } finally {
    await sqlApply.end({ timeout: 1 });
    await sql.end({ timeout: 1 });
  }
}

if (import.meta.url === `file://${process.argv[1]}`) {
  void main().catch((e) => {
    console.error(e);
    process.exit(1);
  });
}
