/**
 * T07-P2 0015：正式 oral 来源根回填（`db:migrate` 之后；完整来源组 + 幂等重试）。
 *
 * 锁序（部署窗口）：advisory lock → 单事务 → 按组读全量 oral 成员 → upsert 根 → 链接/修正 revision_no。
 * 旧实例并发写：legacy 唯一索引 + 本锁；失败可重试，不覆盖已有 revision_no 冲突。
 */

import type postgres from "postgres";

import { mapRawOralWorkflowRow, type RawOralWorkflowRow } from "@/lib/workflow/p2/oral-row-map";
import { planOralSourceRootBackfillIncremental } from "@/lib/workflow/p2/source-root-backfill";

const ADVISORY_KEY = 150015;

export type BackfillCounts = {
  oralRowsLoaded: number;
  groupsProcessed: number;
  rootsUpserted: number;
  workflowsLinked: number;
  workflowsRevisionAdjusted: number;
};

export type BackfillResult =
  | { ok: true; counts: BackfillCounts; skipped: boolean }
  | { ok: false; reason: string };

export async function countPendingOralBackfill(sql: postgres.Sql): Promise<number> {
  const rs = await sql<{ n: number }[]>`
    select count(*)::int as n from public.governance_workflow
    where source_root_id is null
      and (
        (source_mode = 'single_message' and source_message_id is not null)
        or (source_mode = 'summon' and conversation_id is not null and summon_no is not null)
      )
  `;
  return Number(rs[0]?.n ?? 0);
}

const ORAL_SELECT = `
  select id, user_id, save_id, source_mode, source_message_id, conversation_id, summon_no,
         intent_type, status, oracle_text, title, created_at, executed_version,
         parent_workflow_id, parent_inherit_trust, source_root_id, revision_no
  from public.governance_workflow
  where (
    (source_mode = 'single_message' and source_message_id is not null)
    or (source_mode = 'summon' and conversation_id is not null and summon_no is not null)
  )
`;

export async function runT07P20015OralBackfill(sql: postgres.Sql): Promise<BackfillResult> {
  const pending = await countPendingOralBackfill(sql);
  if (pending === 0) {
    return {
      ok: true,
      skipped: true,
      counts: {
        oralRowsLoaded: 0,
        groupsProcessed: 0,
        rootsUpserted: 0,
        workflowsLinked: 0,
        workflowsRevisionAdjusted: 0,
      },
    };
  }

  const locked = await sql<{ ok: boolean }[]>`select pg_try_advisory_lock(${ADVISORY_KEY}) as ok`;
  if (!locked[0]?.ok) {
    return { ok: false, reason: "0015 回填已有其它连接在执行（advisory lock）" };
  }

  try {
    const txResult = (await sql.begin(async (tx) => {
      const raw = await tx.unsafe(ORAL_SELECT) as unknown as (RawOralWorkflowRow & {
        source_root_id: string | null;
        revision_no: number;
      })[];
      const oralRows = raw.map((r) => ({
        ...mapRawOralWorkflowRow(r),
        sourceRootId: r.source_root_id,
        revisionNo: r.revision_no,
      }));
      const plans = planOralSourceRootBackfillIncremental(oralRows);
      if (plans.length === 0) {
        return {
          ok: true as const,
          skipped: true,
          counts: {
            oralRowsLoaded: oralRows.length,
            groupsProcessed: 0,
            rootsUpserted: 0,
            workflowsLinked: 0,
            workflowsRevisionAdjusted: 0,
          },
        };
      }

      let rootsUpserted = 0;
      let workflowsLinked = 0;
      let workflowsRevisionAdjusted = 0;

      for (const plan of plans) {
        const snapshotJson = JSON.stringify(plan.sourceSnapshot);
        const upserted = await tx<{ id: string }[]>`
          insert into public.workflow_source_root
            (user_id, save_id, source_kind, source_key, source_fingerprint, source_snapshot, state,
             current_workflow_id, latest_workflow_id, revision_count)
          values (
            ${plan.userId}, ${plan.saveId}, ${plan.sourceKind}, ${plan.sourceKey},
            ${plan.sourceFingerprint}, ${snapshotJson}, ${plan.state},
            ${plan.currentWorkflowId}, ${plan.latestWorkflowId}, ${plan.revisionCount}
          )
          on conflict (user_id, save_id, source_kind, source_key) do update set
            state = excluded.state,
            current_workflow_id = excluded.current_workflow_id,
            latest_workflow_id = excluded.latest_workflow_id,
            revision_count = excluded.revision_count,
            source_fingerprint = excluded.source_fingerprint,
            updated_at = now()
          returning id
        `;
        const rootId = upserted[0]!.id;
        rootsUpserted += 1;

        for (const wf of plan.workflows) {
          const linked = await tx<{ id: string }[]>`
            update public.governance_workflow
            set source_root_id = ${rootId},
                revision_no = ${wf.revisionNo},
                root_workflow_id = ${wf.rootWorkflowId},
                protocol_version = 1
            where id = ${wf.workflowId}
              and save_id = ${plan.saveId}
              and user_id = ${plan.userId}
              and (
                source_root_id is null
                or (source_root_id = ${rootId} and revision_no is distinct from ${wf.revisionNo})
              )
            returning id
          `;
          if (linked.length > 0) {
            const wasNew = raw.find((r) => r.id === wf.workflowId)?.source_root_id == null;
            if (wasNew) workflowsLinked += linked.length;
            else workflowsRevisionAdjusted += linked.length;
          }
        }
      }

      const stillPending = await tx<{ n: number }[]>`
        select count(*)::int as n from public.governance_workflow
        where source_root_id is null
          and (
            (source_mode = 'single_message' and source_message_id is not null)
            or (source_mode = 'summon' and conversation_id is not null and summon_no is not null)
          )
      `;
      if (Number(stillPending[0]?.n ?? 0) > 0) {
        throw new Error(`回填后仍有 ${stillPending[0]!.n} 条 oral 行未关联 source_root`);
      }

      return {
        ok: true as const,
        skipped: false,
        counts: {
          oralRowsLoaded: oralRows.length,
          groupsProcessed: plans.length,
          rootsUpserted,
          workflowsLinked,
          workflowsRevisionAdjusted,
        },
      };
    })) as Extract<BackfillResult, { ok: true }>;
    return txResult;
  } catch (e) {
    const message = e instanceof Error ? e.message : String(e);
    return { ok: false, reason: message };
  } finally {
    await sql`select pg_advisory_unlock(${ADVISORY_KEY})`;
  }
}
