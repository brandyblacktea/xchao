/**
 * T07-P2 0015：正式 oral 来源根回填（`db:migrate` 之后；完整来源组 + 幂等重试）。
 *
 * 锁序（部署窗口，与旧入口一致：「行锁 → xact advisory」）：
 * 单事务内 **先** FOR UPDATE 全部 pending oral 行 → **再** pg_try_advisory_xact_lock(150015)（失败则整事务回滚 fail-closed）
 * → 规划 → upsert。旧入口 BEFORE 触发器在已持 workflow 行锁后取 xact advisory。
 * **禁止** session 级 pg_advisory_lock(150015) 在 FOR UPDATE 之前或之外持有，否则与旧 UPDATE 交错会 40P01。
 * 旧实例并发写：legacy 唯一索引 + advisory lock；组签名变化 fail-closed 可重试；已 protocol=2 行不降级 revision。
 */

import type postgres from "postgres";

import { mapRawOralWorkflowRow, type RawOralWorkflowRow } from "@/lib/workflow/p2/oral-row-map";
import {
  groupOralWorkflowRows,
  oralGroupMembershipSignature,
  planOralSourceRootBackfillIncremental,
} from "@/lib/workflow/p2/source-root-backfill";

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
         parent_workflow_id, parent_inherit_trust, source_root_id, revision_no, protocol_version
  from public.governance_workflow
  where (
    (source_mode = 'single_message' and source_message_id is not null)
    or (source_mode = 'summon' and conversation_id is not null and summon_no is not null)
  )
`;

type RawOralDbRow = RawOralWorkflowRow & {
  source_root_id: string | null;
  revision_no: number;
  protocol_version: number;
};

/** 隔离 PG 脚本：回填持锁后暂停，直到 releaseT07P20015OralBackfillTestHold()。 */
let backfillTestHoldRelease: (() => void) | null = null;
let backfillTestHoldReadyResolve: (() => void) | null = null;
let backfillTestHoldReady: Promise<void> | null = null;
let backfillTestHoldPid: number | null = null;

export async function waitForT07P20015OralBackfillTestHoldReady(timeoutMs = 15000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (backfillTestHoldReady) {
      await backfillTestHoldReady;
      return;
    }
    await new Promise((r) => setTimeout(r, 5));
  }
  throw new Error("backfill 持锁屏障 ready 超时");
}

export function getT07P20015OralBackfillTestHoldPid(): number | null {
  return backfillTestHoldPid;
}

export function releaseT07P20015OralBackfillTestHold(): void {
  backfillTestHoldRelease?.();
}

function resetBackfillTestHoldState(): void {
  backfillTestHoldRelease = null;
  backfillTestHoldReadyResolve = null;
  backfillTestHoldReady = null;
  backfillTestHoldPid = null;
}

function mapOralDbRows(raw: RawOralDbRow[]) {
  return raw.map((r) => ({
    ...mapRawOralWorkflowRow(r),
    sourceRootId: r.source_root_id,
    revisionNo: r.revision_no,
    protocolVersion: r.protocol_version,
  }));
}

export async function runT07P20015OralBackfill(sql: postgres.Sql): Promise<BackfillResult> {
  if (process.env.T07_P2_0015_BACKFILL_BARRIER === "1") {
    resetBackfillTestHoldState();
    backfillTestHoldReady = new Promise<void>((resolve) => {
      backfillTestHoldReadyResolve = resolve;
    });
  }
  const pending = await countPendingOralBackfill(sql);
  if (pending === 0) {
    backfillTestHoldReadyResolve?.();
    resetBackfillTestHoldState();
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

  try {
    const txResult = (await sql.begin(async (tx) => {
      await tx.unsafe(`
        select id from public.governance_workflow
        where source_root_id is null
          and (
            (source_mode = 'single_message' and source_message_id is not null)
            or (source_mode = 'summon' and conversation_id is not null and summon_no is not null)
          )
        for update
      `);
      const xactLocked = await tx<{ ok: boolean }[]>`
        select pg_try_advisory_xact_lock(${ADVISORY_KEY}) as ok
      `;
      if (!xactLocked[0]?.ok) {
        throw new Error(
          "0015 回填：全局 xact advisory 150015 已被占用（与旧入口/其它回填交错），fail-closed",
        );
      }

      const raw = (await tx.unsafe(ORAL_SELECT)) as unknown as RawOralDbRow[];
      const oralRows = mapOralDbRows(raw);
      if (process.env.T07_P2_0015_BACKFILL_BARRIER === "1") {
        const pidRow = (await tx`select pg_backend_pid() as pid`) as unknown as { pid: number }[];
        backfillTestHoldPid = Number(pidRow[0]!.pid);
        backfillTestHoldReadyResolve?.();
        await new Promise<void>((resolve) => {
          backfillTestHoldRelease = resolve;
        });
      }
      const byGroup = groupOralWorkflowRows(oralRows);
      const groupSigBefore = new Map<string, string>();
      for (const [gk, group] of byGroup) {
        if (group.some((r) => r.sourceRootId == null)) {
          groupSigBefore.set(gk, oralGroupMembershipSignature(group));
        }
      }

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

      for (const plan of plans) {
        for (const wf of plan.workflows) {
          const row = raw.find((r) => r.id === wf.workflowId);
          if (
            row &&
            row.source_root_id != null &&
            row.protocol_version >= 2 &&
            row.revision_no !== wf.revisionNo
          ) {
            throw new Error(
              `已 protocol_version=${row.protocol_version} 的 workflow ${wf.workflowId} 不得被回填重编号 revision`,
            );
          }
        }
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
            state = case
              when workflow_source_root.state = 'conflict_frozen' then workflow_source_root.state
              else excluded.state
            end,
            current_workflow_id = case
              when workflow_source_root.state = 'conflict_frozen' then workflow_source_root.current_workflow_id
              else excluded.current_workflow_id
            end,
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
            set source_root_id = coalesce(source_root_id, ${rootId}),
                revision_no = case
                  when source_root_id is not null and protocol_version >= 2 then revision_no
                  else ${wf.revisionNo}
                end,
                root_workflow_id = coalesce(root_workflow_id, ${wf.rootWorkflowId}),
                protocol_version = case
                  when source_root_id is not null then protocol_version
                  else 1
                end
            where id = ${wf.workflowId}
              and save_id = ${plan.saveId}
              and user_id = ${plan.userId}
              and (
                source_root_id is null
                or (
                  source_root_id = ${rootId}
                  and protocol_version = 1
                  and revision_no is distinct from ${wf.revisionNo}
                )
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

      const rawAfter = (await tx.unsafe(ORAL_SELECT)) as unknown as RawOralDbRow[];
      const byGroupAfter = groupOralWorkflowRows(mapOralDbRows(rawAfter));
      for (const [gk, sig] of groupSigBefore) {
        const afterGroup = byGroupAfter.get(gk);
        if (!afterGroup || oralGroupMembershipSignature(afterGroup) !== sig) {
          throw new Error(`回填期间来源组 ${gk} 成员已变化（旧实例写入/撤回）；请重试`);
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
    resetBackfillTestHoldState();
    return txResult;
  } catch (e) {
    resetBackfillTestHoldState();
    const message = e instanceof Error ? e.message : String(e);
    return { ok: false, reason: message };
  }
}
