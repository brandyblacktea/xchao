#!/usr/bin/env tsx
/**
 * T07-P2 0015 后：按 oral 组成员重算 `workflow_source_root` 的 state/current/latest/revision_count。
 *
 * 默认 **dry-run**（只打印 proposed fixes，不写库）。`--apply` 在 advisory lock 150015 下提交修正。
 * 0015 触发器（`t07_p2_refresh_workflow_source_root` / link guard）在 status/link 变更时自动重算；
 * 本脚本用于历史漂移巡检与批量修正，不修改 `governance_workflow`。
 */
import postgres from "postgres";

import { mapRawOralWorkflowRow, type RawOralWorkflowRow } from "@/lib/workflow/p2/oral-row-map";
import {
  groupOralWorkflowRows,
  planOralSourceRootBackfill,
  type OralWorkflowRow,
} from "@/lib/workflow/p2/source-root-backfill";

const ADVISORY_KEY = 150015;
const TERMINAL_FOR_OPEN = new Set([
  "withdrawn",
  "rejected",
  "voided",
  "approved",
  "executed",
  "awaiting_seal",
]);

type RootRow = {
  id: string;
  user_id: string;
  save_id: string;
  source_kind: string;
  source_key: string;
  state: string;
  current_workflow_id: string | null;
  latest_workflow_id: string | null;
  revision_count: number;
};

type RootShape = {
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

const ORAL_SELECT = `
  select id, user_id, save_id, source_mode, source_message_id, conversation_id, summon_no,
         intent_type, status, oracle_text, title, created_at, executed_version,
         parent_workflow_id, parent_inherit_trust, source_root_id, revision_no, protocol_version
  from public.governance_workflow
  where (
    (source_mode = 'single_message' and source_message_id is not null)
    or (source_mode = 'summon' and conversation_id is not null and summon_no is not null)
  )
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

function buildFixes(
  rootsById: Map<string, RootRow>,
  oralRows: OralWorkflowRow[],
): ProposedFix[] {
  const fixes: ProposedFix[] = [];
  const byGroup = groupOralWorkflowRows(oralRows);
  const rootIdsInGroups = new Set<string>();

  for (const [gk, group] of byGroup) {
    const linkedRootIds = new Set(
      group.map((r) => r.sourceRootId).filter((id): id is string => id != null),
    );
    if (linkedRootIds.size === 0) continue;
    if (linkedRootIds.size > 1) {
      for (const rootId of linkedRootIds) {
        const root = rootsById.get(rootId);
        if (!root) continue;
        fixes.push({
          rootId,
          groupKey: gk,
          reason: "组内 workflow 指向多个 source_root_id（需人工排查）",
          before: pickRootShape(root),
          after: pickRootShape(root),
        });
      }
      continue;
    }

    const rootId = [...linkedRootIds][0]!;
    rootIdsInGroups.add(rootId);
    const plan = planOralSourceRootBackfill(group)[0];
    if (!plan) continue;

    const root = rootsById.get(rootId);
    if (!root) {
      fixes.push({
        rootId,
        groupKey: gk,
        reason: "workflow 已关联但 workflow_source_root 行缺失（本脚本只 UPDATE，不 INSERT）",
        before: {
          state: "?",
          current_workflow_id: null,
          latest_workflow_id: null,
          revision_count: 0,
        },
        after: shapeFromPlan(plan),
      });
      continue;
    }

    const driftReasons: string[] = [];
    if (root.state !== plan.state) driftReasons.push(`state ${root.state}→${plan.state}`);
    if (!sameUuid(root.current_workflow_id, plan.currentWorkflowId)) {
      driftReasons.push(
        `current ${root.current_workflow_id ?? "null"}→${plan.currentWorkflowId ?? "null"}`,
      );
    }
    if (!sameUuid(root.latest_workflow_id, plan.latestWorkflowId)) {
      driftReasons.push(
        `latest ${root.latest_workflow_id ?? "null"}→${plan.latestWorkflowId}`,
      );
    }
    if (root.revision_count !== plan.revisionCount) {
      driftReasons.push(`revision_count ${root.revision_count}→${plan.revisionCount}`);
    }

    if (root.state === "open" && root.current_workflow_id) {
      const cur = group.find((r) => r.id === root.current_workflow_id);
      if (cur && TERMINAL_FOR_OPEN.has(cur.status)) {
        driftReasons.push(
          `stale open：current 指向 status=${cur.status} 的 workflow ${cur.id}`,
        );
      }
    }

    if (driftReasons.length === 0) continue;

    fixes.push({
      rootId: root.id,
      groupKey: gk,
      reason: driftReasons.join("; "),
      before: pickRootShape(root),
      after: shapeFromPlan(plan),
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

function parseArgs(argv: string[]): { apply: boolean } {
  return { apply: argv.includes("--apply") };
}

async function main(): Promise<void> {
  const { apply } = parseArgs(process.argv.slice(2));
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

  const sql = postgres(url, { max: 1 });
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
             current_workflow_id, latest_workflow_id, revision_count
      from public.workflow_source_root
      where source_kind in ('single_message', 'summon')
    `) as RootRow[];
    const rootsById = new Map(roots.map((r) => [r.id, r]));

    const fixes = buildFixes(rootsById, oralRows);
    const actionable = fixes.filter(
      (f) =>
        f.before.state !== f.after.state ||
        !sameUuid(f.before.current_workflow_id, f.after.current_workflow_id) ||
        !sameUuid(f.before.latest_workflow_id, f.after.latest_workflow_id) ||
        f.before.revision_count !== f.after.revision_count,
    );

    console.log(
      `reconcile-t07-p2-source-roots: mode=${apply ? "apply" : "dry-run"} oralRows=${oralRows.length} roots=${roots.length} drift=${actionable.length}`,
    );

    for (const fix of fixes) {
      const tag = actionable.some((a) => a.rootId === fix.rootId && a.reason === fix.reason)
        ? "DRIFT"
        : "INFO";
      console.log(
        `${tag}  root=${fix.rootId}  group=${fix.groupKey}\n       reason: ${fix.reason}\n       before: ${JSON.stringify(fix.before)}\n       after:  ${JSON.stringify(fix.after)}`,
      );
    }

    if (actionable.length === 0) {
      console.log("OK  无需修正");
      return;
    }

    if (!apply) {
      console.log(`DRY-RUN  ${actionable.length} 条可修正；加 --apply 写入（持 advisory lock ${ADVISORY_KEY}）`);
      process.exitCode = 2;
      return;
    }

    const locked = await sql<{ ok: boolean }[]>`select pg_try_advisory_lock(${ADVISORY_KEY}) as ok`;
    if (!locked[0]?.ok) {
      console.error(`FAIL  无法取得 advisory lock ${ADVISORY_KEY}（回填/对账进行中）`);
      process.exit(1);
    }

    try {
      await sql.begin(async (tx) => {
        for (const fix of actionable) {
          if (fix.before.state === fix.after.state && fix.reason.includes("多个 source_root")) {
            throw new Error(`拒绝自动修正：${fix.reason} (${fix.rootId})`);
          }
          await tx`
            update public.workflow_source_root
            set state = ${fix.after.state},
                current_workflow_id = ${fix.after.current_workflow_id},
                latest_workflow_id = ${fix.after.latest_workflow_id},
                revision_count = ${fix.after.revision_count},
                updated_at = now()
            where id = ${fix.rootId}
          `;
          console.log(`APPLIED  root=${fix.rootId}  ${fix.reason}`);
        }
      });
      console.log(`OK  已修正 ${actionable.length} 条`);
    } finally {
      await sql`select pg_advisory_unlock(${ADVISORY_KEY})`;
    }
  } finally {
    await sql.end();
  }
}

void main().catch((e) => {
  console.error(e);
  process.exit(1);
});
