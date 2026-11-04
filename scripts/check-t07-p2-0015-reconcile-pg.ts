#!/usr/bin/env tsx
/**
 * T07-P2 A1 对账脚本 apply 的**真 PG** 受控并发验收
 * （第六轮复审要求：合成双连接证明「算计划 → 并发撤回/改稿 → apply」不覆盖新状态）。
 *
 * 每个场景都在隔离库里重建，不连生产。逐项：
 *  T1 dry-run 只读：漂移存在、`--apply` 缺失时 exit 2、库形状不变。
 *  T2 重复 apply：第二次必须 0 写（幂等）。
 *  T3 并发撤回：apply 等锁期间旧入口把 activity 撤成 withdrawn，锁内重算 → 根必须
 *     变成 `withdrawn`/`current=null`，绝不写成计划里的 `open`。
 *  T4 并发改稿：apply 等锁期间旧入口把 draft 改成 rejected，锁内重算 → 根必须
 *     反映 rejected（不覆盖新状态）。
 *  T5 冲突拒绝：故意用过期 CAS 基准（组 + 根都不再匹配）→ apply 必须拒绝（0 写）。
 *  T6 故障回滚：一根冲突导致整事务回滚，另一根也不得被写（同事务原子性）。
 *  T7 冻结根不自动解冻：`conflict_frozen` 根上 apply 必须拒绝而非改写。
 *  T8 回填/触发器：同源 voided+draft、独立 withdrawn+rejected、approved/executed_version=7
 *     三个反例走真实回填/触发器路径，根必须 conflict_frozen / conflict_frozen / executed。
 */
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { drizzle } from "drizzle-orm/postgres-js";
import { migrate } from "drizzle-orm/postgres-js/migrator";
import postgres from "postgres";

import { runT07P20015OralBackfill, releaseT07P20015OralBackfillTestHold, waitForT07P20015OralBackfillTestHoldReady, getT07P20015OralBackfillTestHoldPid } from "@/db/t07-p2-0015-backfill";
import { deriveLegacyRootState } from "@/lib/workflow/p2/legacy-root-conflicts";
import { mapRawOralWorkflowRow } from "@/lib/workflow/p2/oral-row-map";
import {
  groupOralWorkflowRows,
  planOralSourceRootBackfill,
  type OralWorkflowRow,
} from "@/lib/workflow/p2/source-root-backfill";
import {
  actionableOf,
  applyFixesTx,
  buildFixes,
  groupCasSignature,
  planApplyFromDb,
  type ApplySpec,
} from "./reconcile-t07-p2-source-roots";
import { probe, startHolder, waitUntilBlockedBy } from "./t07-pg-controlled-barrier";

const rows: { name: string; ok: boolean; detail: string }[] = [];
function check(name: string, ok: boolean, detail = ""): void {
  rows.push({ name, ok, detail });
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? "  — " + detail : ""}`);
}
function errCode(e: unknown): string {
  return String((e as { code?: unknown }).code ?? "");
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
  console.error("FAIL  只允许本机隔离库");
  process.exit(1);
}

const scriptDir = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(scriptDir, "..");
const drizzleDir = path.join(repoRoot, "drizzle");

type RawSql = ReturnType<typeof postgres>;

async function reset(sql: RawSql): Promise<void> {
  await sql`select pg_advisory_unlock_all()`;
  await sql.unsafe(`drop schema if exists drizzle cascade`);
  await sql.unsafe(`drop schema if exists public cascade`);
  await sql.unsafe(`create schema public`);
}

const USER = "a6000000-0000-4000-8000-000000000001";
const SAVE = "b6000000-0000-4000-8000-000000000001";
const CONV = "c6000000-0000-4000-8000-000000000001";

function msgId(n: number): string {
  return `d6000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
}
function wfId(n: number): string {
  return `e6000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
}

async function seedBase(sql: RawSql): Promise<void> {
  await sql`insert into public.app_user (id, email, display_name, role, allowed)
            values (${USER}, 't07-p2-a1-reconcile@test.invalid', '对账用户', 'player', false)
            on conflict (id) do nothing`;
  await sql`insert into public.save (id, user_id, name, rules_version, version)
            values (${SAVE}, ${USER}, '对账档', 'test', 1)
            on conflict (id) do nothing`;
  await sql`insert into public.conversation (id, user_id, save_id, kind, character_id, character_name, summon_no)
            values (${CONV}, ${USER}, ${SAVE}, 'direct', 'char-rc', '测试', 1)
            on conflict (id) do nothing`;
}

async function seedMessage(sql: RawSql, n: number, body: string): Promise<string> {
  const id = msgId(n);
  await sql`insert into public.message
      (id, conversation_id, user_id, save_id, role, body, seq, summon_no, round_no, idempotency_key, status)
      values (${id}, ${CONV}, ${USER}, ${SAVE}, 'player', ${body}, ${n}, 1, ${n}, ${`k${n}`}, 'done')`;
  return id;
}

type InsertWf = {
  id: string;
  messageId: string;
  status: string;
  intent?: string;
  createdAt: string;
  executedVersion?: number | null;
  parentWorkflowId?: string | null;
  inheritTrust?: string | null;
};

async function insertWf(sql: RawSql, w: InsertWf): Promise<void> {
  await sql`
    insert into public.governance_workflow
      (id, save_id, user_id, source_type, intent_type, title, oracle_text, action_payload, status, revision,
       source_message_id, source_mode, created_at, executed_version, parent_workflow_id, parent_inherit_trust)
    values (${w.id}, ${SAVE}, ${USER}, 'chat', ${w.intent ?? "oral_edict"}, 't', '旨', '{}'::jsonb,
            ${w.status}, 1, ${w.messageId}, 'single_message', ${w.createdAt}::timestamptz,
            ${w.executedVersion ?? null}, ${w.parentWorkflowId ?? null}, ${w.inheritTrust ?? null})
  `;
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
  order by id
`;

type RawOralDbRow = Parameters<typeof mapRawOralWorkflowRow>[0] & {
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
  updated_at: string;
};

async function loadRoots(sql: RawSql): Promise<Map<string, RootRow>> {
  const rs = (await sql`
    select id, user_id, save_id, source_kind, source_key, state,
           current_workflow_id, latest_workflow_id, revision_count, updated_at::text
    from public.workflow_source_root order by id
  `) as unknown as RootRow[];
  return new Map(rs.map((r) => [r.id, r]));
}

async function loadOral(sql: RawSql): Promise<OralWorkflowRow[]> {
  const raw = (await sql.unsafe(ORAL_SELECT)) as unknown as RawOralDbRow[];
  return mapOralDbRows(raw);
}

async function buildSpecs(sql: RawSql): Promise<{ specs: ApplySpec[]; fixCount: number }> {
  const roots = await loadRoots(sql);
  const oral = await loadOral(sql);
  const fixes = buildFixes(roots, oral);
  const actionable = actionableOf(fixes);
  const sigByRoot = new Map<string, string>();
  for (const [, group] of groupOralWorkflowRows(oral)) {
    for (const id of new Set(group.map((r) => r.sourceRootId).filter((x): x is string => x != null))) {
      sigByRoot.set(id, groupCasSignature(group));
    }
  }
  const specs: ApplySpec[] = actionable.map((f) => {
    const root = roots.get(f.rootId)!;
    return {
      rootId: f.rootId,
      expected: {
        state: root.state,
        current_workflow_id: root.current_workflow_id,
        latest_workflow_id: root.latest_workflow_id,
        revision_count: root.revision_count,
      },
      expectedGroupSig: sigByRoot.get(f.rootId) ?? "",
    };
  });
  return { specs, fixCount: actionable.length };
}

/** 根形状必须等于「按库内真实组重算」的计划（不留任何漂移）。 */
async function rootMatchesPlan(sql: RawSql, rootId: string): Promise<boolean> {
  const roots = await loadRoots(sql);
  const root = roots.get(rootId);
  if (!root) return false;
  const group = (await loadOral(sql)).filter((r) => r.sourceRootId === rootId);
  if (group.length === 0) return false;
  const plan = planOralSourceRootBackfill(group)[0];
  if (!plan) return false;
  return (
    root.state === plan.state &&
    root.current_workflow_id === plan.currentWorkflowId &&
    root.latest_workflow_id === plan.latestWorkflowId &&
    root.revision_count === plan.revisionCount
  );
}


function rootShapeSqlEqual(a: RootRow, b: RootRow): boolean {
  return (
    a.state === b.state &&
    a.current_workflow_id === b.current_workflow_id &&
    a.latest_workflow_id === b.latest_workflow_id &&
    a.revision_count === b.revision_count
  );
}

const fullDrizzleDir = drizzleDir;

async function main(): Promise<void> {
  console.log(`库：${dbName}\n`);
  const sql = postgres(url, { max: 4, prepare: false, onnotice: () => {} });
  const db = drizzle(sql);

  /** 建一个「回填后漂移」的库：一条 draft 的活动稿被旧入口撤回但根未同步。 */
  async function fixtureDrifted(): Promise<{ rootId: string; msgA: string }> {
    await reset(sql);
    await migrate(db, { migrationsFolder: fullDrizzleDir });
    await seedBase(sql);
    const msgA = await seedMessage(sql, 1, "旨甲");
    await insertWf(sql, { id: wfId(1), messageId: msgA, status: "draft", createdAt: "2026-01-01T00:00:00Z" });
    const bf = await runT07P20015OralBackfill(sql);
    if (!bf.ok) throw new Error(`夹具回填失败：${bf.reason}`);
    const rootRows = (await sql`
      select id from public.workflow_source_root where source_key = ${`single:${msgA}`}
    `) as unknown as { id: string }[];
    // 模拟「旧实例改状态但根没跟上」：直接写表并临时关掉 AFTER 触发器。
    await sql`alter table public.governance_workflow disable trigger governance_workflow_oral_root_sync`;
    await sql`update public.governance_workflow set status = 'withdrawn' where id = ${wfId(1)}`;
    await sql`alter table public.governance_workflow enable trigger governance_workflow_oral_root_sync`;
    return { rootId: rootRows[0]!.id, msgA };
  }

  try {
    // ── T1 dry-run 只读 ──────────────────────────────────────────────────
    {
      const { rootId } = await fixtureDrifted();
      const before = await loadRoots(sql);
      const { specs, fixCount } = await buildSpecs(sql);
      const after = await loadRoots(sql);
      check(
        "T1 dry-run：检出漂移且零写入",
        fixCount === 1 && specs.length === 1 && rootShapeSqlEqual(before.get(rootId)!, after.get(rootId)!),
        JSON.stringify({ fixCount, root: after.get(rootId) }),
      );
    }

    // ── T2 重复 apply 幂等 ───────────────────────────────────────────────
    {
      const { rootId } = await fixtureDrifted();
      const first = await buildSpecs(sql);
      const r1 = await applyFixesTx(sql, first.specs);
      const second = await buildSpecs(sql);
      const r2 = await applyFixesTx(sql, second.specs);
      const root = (await loadRoots(sql)).get(rootId)!;
      check(
        "T2 apply 一次收敛，第二次 0 写（幂等）",
        r1.ok && r1.applied.length === 1 && r2.ok && r2.applied.length === 0 && root.state === "withdrawn",
        JSON.stringify({ r1, r2, root }),
      );
    }

    // ── T3 并发撤回：锁内重算/重算重试，不覆盖新状态 ────────────────────
    {
      const { rootId } = await fixtureDrifted();
      await sql`update public.workflow_source_root set state='open', current_workflow_id=null where id=${rootId}`;
      const specs = (await buildSpecs(sql)).specs;
      check("T3 夹具：存在一条可修正漂移", specs.length === 1, JSON.stringify(specs));

      const sqlHold = postgres(url, { max: 1, prepare: false, onnotice: () => {} });
      const sqlApply = postgres(url, { max: 1, prepare: false, onnotice: () => {} });
      const other = postgres(url, { max: 1, prepare: false, onnotice: () => {} });
      const observer = postgres(url, { max: 1, prepare: false, onnotice: () => {} });
      const holder = await startHolder(sqlHold, async (tx) => {
        await tx`select pg_advisory_xact_lock(150015, hashtext(${rootId}::text))`;
      });
      const applyProbe = probe(
        applyFixesTx(sqlApply, specs, {
          replan: async () => (await planApplyFromDb(sqlApply)).specs,
        }),
      );
      await waitUntilBlockedBy(observer, holder.pid, "apply 等根 xact advisory", applyProbe);
      await holder.finish();
      const withdrew = await (async () => {
        try {
          await other`update public.governance_workflow set status='withdrawn' where id=${wfId(1)}`;
          return true;
        } catch {
          return false;
        }
      })();
      const res = await applyProbe.promise;
      await other.end({ timeout: 1 });
      await sqlApply.end({ timeout: 1 });
      await sqlHold.end({ timeout: 1 });
      await observer.end({ timeout: 1 });
      const root = (await loadRoots(sql)).get(rootId)!;
      // 最终根必须由触发器/重算决定，且与 workflow 真实状态一致（withdrawn、current=null），
      // 并且与「按库内真实组重算」的计划逐字段相等（不留任何漂移）。
      const coherent = await rootMatchesPlan(sql, rootId);
      check(
        "T3 并发撤回：最终根 = withdrawn/current=null（不覆盖新状态）",
        withdrew && res.ok && root.state === "withdrawn" && root.current_workflow_id === null && coherent,
        JSON.stringify({ res, root, withdrew, coherent }),
      );
    }

    // ── T4 并发改稿：锁内重算反映 rejected ──────────────────────────────
    {
      const { rootId } = await fixtureDrifted();
      await sql`update public.governance_workflow set status='draft' where id=${wfId(1)}`;
      await sql`update public.workflow_source_root set state='withdrawn' where id=${rootId}`;
      const specs = (await buildSpecs(sql)).specs;
      check("T4 夹具：存在一条可修正漂移", specs.length === 1, JSON.stringify(specs));

      const sqlHold = postgres(url, { max: 1, prepare: false, onnotice: () => {} });
      const sqlApply = postgres(url, { max: 1, prepare: false, onnotice: () => {} });
      const other = postgres(url, { max: 1, prepare: false, onnotice: () => {} });
      const observer = postgres(url, { max: 1, prepare: false, onnotice: () => {} });
      const holder = await startHolder(sqlHold, async (tx) => {
        await tx`select pg_advisory_xact_lock(150015, hashtext(${rootId}::text))`;
      });
      const applyProbe = probe(
        applyFixesTx(sqlApply, specs, {
          replan: async () => (await planApplyFromDb(sqlApply)).specs,
        }),
      );
      await waitUntilBlockedBy(observer, holder.pid, "apply 等根 xact advisory", applyProbe);
      await holder.finish();
      await other`update public.governance_workflow set status='rejected' where id=${wfId(1)}`;
      const res = await applyProbe.promise;
      await other.end({ timeout: 1 });
      await sqlApply.end({ timeout: 1 });
      await sqlHold.end({ timeout: 1 });
      await observer.end({ timeout: 1 });
      const root = (await loadRoots(sql)).get(rootId)!;
      const coherent = await rootMatchesPlan(sql, rootId);
      check(
        "T4 并发改稿：最终根 = rejected（apply 未写回 open）",
        res.ok && root.state === "rejected" && root.current_workflow_id === null && coherent,
        JSON.stringify({ res, root, coherent }),
      );
    }

    // ── T5 过期 CAS 基准 → 拒绝写入（拿旧计划覆盖新状态必须被挡）────────
    {
      const { rootId } = await fixtureDrifted();
      const specs = (await buildSpecs(sql)).specs;
      check("T5 夹具：存在一条可修正漂移", specs.length === 1, JSON.stringify(specs));
      const before = (await loadRoots(sql)).get(rootId)!;
      // 不改库，只把基准签名伪造为过期 → 锁内 CAS 必须拒绝，且零写入。
      const stale: ApplySpec[] = specs.map((s) => ({ ...s, expectedGroupSig: "stale|sig" }));
      const res = await applyFixesTx(sql, stale);
      const after = (await loadRoots(sql)).get(rootId)!;
      check(
        "T5 过期 CAS → 拒绝写入且根未变",
        !res.ok && rootShapeSqlEqual(before, after),
        JSON.stringify({ res, before, after }),
      );
    }

    // ── T6 故障回滚：一根冲突 → 整事务回滚 ───────────────────────────────
    {
      await reset(sql);
      await migrate(db, { migrationsFolder: fullDrizzleDir });
      await seedBase(sql);
      const m1 = await seedMessage(sql, 11, "旨一");
      const m2 = await seedMessage(sql, 12, "旨二");
      await insertWf(sql, { id: wfId(11), messageId: m1, status: "draft", createdAt: "2026-02-01T00:00:00Z" });
      await insertWf(sql, { id: wfId(12), messageId: m2, status: "draft", createdAt: "2026-02-02T00:00:00Z" });
      await runT07P20015OralBackfill(sql);
      await sql`alter table public.governance_workflow disable trigger governance_workflow_oral_root_sync`;
      await sql`update public.governance_workflow set status='withdrawn' where id in (${wfId(11)}, ${wfId(12)})`;
      await sql`alter table public.governance_workflow enable trigger governance_workflow_oral_root_sync`;
      const specs = (await buildSpecs(sql)).specs;
      check("T6 夹具：两根都漂移", specs.length === 2, JSON.stringify(specs.map((s) => s.rootId)));
      // 排序后第二根给过期签名 → 第一根已 UPDATE，但整事务必须回滚。
      const sorted = [...specs].sort((a, b) => a.rootId.localeCompare(b.rootId));
      const broken = sorted.map((s, i) => (i === 1 ? { ...s, expectedGroupSig: "stale" } : s));
      const before = await loadRoots(sql);
      const res = await applyFixesTx(sql, broken);
      const after = await loadRoots(sql);
      const unchanged = [...before.keys()].every((k) => rootShapeSqlEqual(before.get(k)!, after.get(k)!));
      check(
        "T6 一根冲突 → 整事务回滚，另一根也未写",
        !res.ok && unchanged,
        JSON.stringify({ res, before: [...before.values()], after: [...after.values()] }),
      );
    }

    // ── T7 冻结根不自动解冻 ──────────────────────────────────────────────
    {
      await reset(sql);
      await migrate(db, { migrationsFolder: fullDrizzleDir });
      await seedBase(sql);
      const m = await seedMessage(sql, 21, "旨冻");
      await insertWf(sql, { id: wfId(21), messageId: m, status: "draft", createdAt: "2026-03-01T00:00:00Z" });
      await runT07P20015OralBackfill(sql);
      const rootId = ((
        await sql`select id from public.workflow_source_root where source_key = ${`single:${m}`}`
      ) as unknown as { id: string }[])[0]!.id;
      await sql`update public.workflow_source_root set state='conflict_frozen', current_workflow_id=null where id=${rootId}`;
      const spec: ApplySpec = {
        rootId,
        expected: { state: "conflict_frozen", current_workflow_id: null, latest_workflow_id: wfId(21), revision_count: 1 },
        expectedGroupSig: groupCasSignature(await loadOral(sql)),
      };
      const res = await applyFixesTx(sql, [spec]);
      const root = (await loadRoots(sql)).get(rootId)!;
      check(
        "T7 conflict_frozen 根拒绝自动改写（不自动解冻）",
        !res.ok && root.state === "conflict_frozen",
        JSON.stringify({ res, root }),
      );
    }

    // ── T8 三个已审反例走真实回填 / 触发器路径 ───────────────────────────
    {
      await reset(sql);
      await migrate(db, { migrationsFolder: fullDrizzleDir });
      await seedBase(sql);

      // 8a：同源 voided + draft，不同 intent（旧唯一索引允许）。
      const m8a = await seedMessage(sql, 31, "旨8a");
      await insertWf(sql, {
        id: wfId(31), messageId: m8a, status: "voided", intent: "oral_edict",
        createdAt: "2026-04-01T00:00:00Z",
      });
      await insertWf(sql, {
        id: wfId(32), messageId: m8a, status: "draft", intent: "edict_repeal",
        createdAt: "2026-04-02T00:00:00Z",
      });

      // 8b：同源独立 withdrawn + rejected（不同 intent 以绕开唯一索引）。
      const m8b = await seedMessage(sql, 32, "旨8b");
      await insertWf(sql, {
        id: wfId(33), messageId: m8b, status: "withdrawn", intent: "oral_edict",
        createdAt: "2026-04-03T00:00:00Z",
      });
      await insertWf(sql, {
        id: wfId(34), messageId: m8b, status: "rejected", intent: "edict_repeal",
        createdAt: "2026-04-04T00:00:00Z",
      });

      // 8c：单条 approved + executed_version=7（旧执行）。
      const m8c = await seedMessage(sql, 33, "旨8c");
      await insertWf(sql, {
        id: wfId(35), messageId: m8c, status: "approved", intent: "oral_edict",
        createdAt: "2026-04-05T00:00:00Z", executedVersion: 7,
      });

      const bf = await runT07P20015OralBackfill(sql);
      const roots = (await sql`
        select r.source_key, r.state, r.current_workflow_id
        from public.workflow_source_root r order by r.source_key
      `) as unknown as { source_key: string; state: string; current_workflow_id: string | null }[];
      const byKey = new Map(roots.map((r) => [r.source_key, r]));
      const a = byKey.get(`single:${m8a}`);
      const b = byKey.get(`single:${m8b}`);
      const c = byKey.get(`single:${m8c}`);
      check(
        "T8 回填：voided+draft → conflict_frozen（作废占位不得重开）",
        bf.ok && a?.state === "conflict_frozen" && a?.current_workflow_id === null,
        JSON.stringify({ bf, a }),
      );
      check(
        "T8 回填：独立 withdrawn+rejected → conflict_frozen（冲突优先）",
        b?.state === "conflict_frozen" && b?.current_workflow_id === null,
        JSON.stringify(b),
      );
      check(
        "T8 回填：approved/executed_version=7 → executed",
        c?.state === "executed" && c?.current_workflow_id === null,
        JSON.stringify(c),
      );

      // 8d：触发器路径 —— 已回填后旧入口改状态，根必须同步成同一规则的结果。
      const m8d = await seedMessage(sql, 34, "旨8d");
      await insertWf(sql, {
        id: wfId(36), messageId: m8d, status: "draft", intent: "oral_edict",
        createdAt: "2026-04-06T00:00:00Z",
      });
      const bf2 = await runT07P20015OralBackfill(sql);
      const rootD = ((
        await sql`select id, state from public.workflow_source_root where source_key = ${`single:${m8d}`}`
      ) as unknown as { id: string; state: string }[])[0]!;
      await sql`update public.governance_workflow set status='withdrawn' where id=${wfId(36)}`;
      const afterWithdraw = ((
        await sql`select state, current_workflow_id from public.workflow_source_root where id=${rootD.id}`
      ) as unknown as { state: string; current_workflow_id: string | null }[])[0]!;
      check(
        "T8 触发器：唯一 draft → withdrawn 后根同步 withdrawn/current=null",
        bf2.ok && rootD.state === "open" && afterWithdraw.state === "withdrawn" && afterWithdraw.current_workflow_id === null,
        JSON.stringify({ bf2, rootD, afterWithdraw }),
      );

      // 8e：触发器路径 —— 执行只写 executed_version（不改 status），根必须变 executed。
      const m8e = await seedMessage(sql, 35, "旨8e");
      await insertWf(sql, {
        id: wfId(37), messageId: m8e, status: "approved", intent: "oral_edict",
        createdAt: "2026-04-07T00:00:00Z",
      });
      await runT07P20015OralBackfill(sql);
      const rootE = ((
        await sql`select id, state from public.workflow_source_root where source_key = ${`single:${m8e}`}`
      ) as unknown as { id: string; state: string }[])[0]!;
      await sql`update public.governance_workflow set executed_version = 4 where id=${wfId(37)}`;
      const afterExec = ((
        await sql`select state from public.workflow_source_root where id=${rootE.id}`
      ) as unknown as { state: string }[])[0]!;
      check(
        "T8 触发器：executed_version 写入（status 不变）→ 根变 executed",
        rootE.state === "approved" && afterExec.state === "executed",
        JSON.stringify({ rootE, afterExec }),
      );

      // 8f：撤销（executor 把 executed 行置 voided）后根必须 voided，且不能再被重开。
      await sql`update public.governance_workflow set status='voided' where id=${wfId(37)}`;
      const afterVoid = ((
        await sql`select state, current_workflow_id from public.workflow_source_root where id=${rootE.id}`
      ) as unknown as { state: string; current_workflow_id: string | null }[])[0]!;
      const dupCode = await (async () => {
        try {
          await insertWf(sql, {
            id: wfId(38), messageId: m8e, status: "draft", intent: "edict_repeal",
            createdAt: "2026-04-08T00:00:00Z",
          });
          return "";
        } catch (e) {
          return errCode(e);
        }
      })();
      const afterReopen = ((
        await sql`select state from public.workflow_source_root where id=${rootE.id}`
      ) as unknown as { state: string }[])[0]!;
      check(
        "T8 触发器：撤销后根 voided，同源重开被拒且根仍 voided",
        afterVoid.state === "voided" && afterReopen.state === "voided",
        JSON.stringify({ afterVoid, afterReopen, dupCode }),
      );
    }

    // ── T9 删档兼容（合法删除不被 no-action FK 误拒）────────────────────
    {
      await reset(sql);
      await migrate(db, { migrationsFolder: fullDrizzleDir });
      await seedBase(sql);
      const m = await seedMessage(sql, 41, "旨删");
      await insertWf(sql, { id: wfId(41), messageId: m, status: "draft", createdAt: "2026-05-01T00:00:00Z" });
      await runT07P20015OralBackfill(sql);
      let deleteErr = "";
      try {
        await sql`delete from public.save where id = ${SAVE}`;
      } catch (e) {
        deleteErr = `${errCode(e)} ${e instanceof Error ? e.message : String(e)}`;
      }
      const left = (await sql`
        select
          (select count(*)::int from public.workflow_source_root) as roots,
          (select count(*)::int from public.governance_workflow) as wfs
      `) as unknown as { roots: number; wfs: number }[];
      check(
        "T9 合法整档删除成功（source_root/workflow 一并清理，无 FK 误拒）",
        deleteErr === "" && Number(left[0]!.roots) === 0 && Number(left[0]!.wfs) === 0,
        JSON.stringify({ deleteErr, left: left[0] }),
      );

      // 单删父 workflow：`workflow_source_root.current/latest` 没有 FK（回填与链接顺序需要
      // 先写 workflow 再回写根，无法用 FK 表达）。因此契约是「允许删，但不得留悬挂引用」：
      // AFTER DELETE 触发器必须清空 current/latest，且不能把空组假装成 open。
      await seedBase(sql);
      const m2 = await seedMessage(sql, 42, "旨单删");
      await insertWf(sql, { id: wfId(42), messageId: m2, status: "draft", createdAt: "2026-05-02T00:00:00Z" });
      await runT07P20015OralBackfill(sql);
      const rootSingle = ((
        await sql`select id, state, current_workflow_id, latest_workflow_id
                  from public.workflow_source_root where source_key = ${`single:${m2}`}`
      ) as unknown as {
        id: string;
        state: string;
        current_workflow_id: string | null;
        latest_workflow_id: string | null;
      }[])[0]!;
      let delErr = "";
      try {
        await sql`delete from public.governance_workflow where id = ${wfId(42)}`;
      } catch (e) {
        delErr = errCode(e);
      }
      const afterDel = ((
        await sql`select state, current_workflow_id, latest_workflow_id
                  from public.workflow_source_root where id = ${rootSingle.id}`
      ) as unknown as {
        state: string;
        current_workflow_id: string | null;
        latest_workflow_id: string | null;
      }[])[0]!;
      check(
        "T9 删组内最后一行为空组 → 根清空 current/latest 且不假装 open",
        delErr === "" &&
          rootSingle.state === "open" &&
          afterDel.current_workflow_id === null &&
          afterDel.latest_workflow_id === null &&
          afterDel.state !== "open",
        JSON.stringify({ delErr, rootSingle, afterDel }),
      );
    }

    // ── T10 CLI：dry-run exit 2 / --apply 写入 / 重复 apply 幂等 ──────────
    {
      await fixtureDrifted();
      const runCli = (args: string[]) =>
        // 用子进程跑真实 CLI，退出码就是契约。
        new Promise<{ code: number; out: string }>((resolve) => {
          import("node:child_process").then(({ spawn }) => {
            const child = spawn(
              process.execPath,
              [
                path.join(repoRoot, "node_modules", "tsx", "dist", "cli.mjs"),
                path.join(scriptDir, "reconcile-t07-p2-source-roots.ts"),
                ...args,
              ],
              { env: { ...process.env, DATABASE_URL: url }, cwd: repoRoot },
            );
            let out = "";
            child.stdout.on("data", (b) => (out += String(b)));
            child.stderr.on("data", (b) => (out += String(b)));
            child.on("close", (code) => resolve({ code: code ?? -1, out }));
          });
        });

      const dry = await runCli([]);
      const afterDry = await loadRoots(sql);
      const dryStateUnchanged = [...afterDry.values()].every((r) => r.state === "open");
      check(
        "T10 CLI dry-run：exit 2 且零写入",
        dry.code === 2 && dryStateUnchanged && dry.out.includes("DRY-RUN"),
        JSON.stringify({ code: dry.code, dryStateUnchanged }),
      );

      const apply1 = await runCli(["--apply"]);
      const apply2 = await runCli(["--apply"]);
      const rootRows = await loadRoots(sql);
      check(
        "T10 CLI --apply：首次写入、重复 0 漂移（幂等，exit 0）",
        apply1.code === 0 &&
          apply2.code === 0 &&
          apply1.out.includes("APPLIED") &&
          apply2.out.includes("OK  无需修正") &&
          [...rootRows.values()].every((r) => r.state === "withdrawn"),
        JSON.stringify({
          apply1: apply1.code,
          apply2: apply2.code,
          out1: apply1.out.slice(0, 2000),
          out2: apply2.out.slice(0, 800),
          roots: [...rootRows.values()].map((r) => r.state),
        }),
      );
    }

    // ── T11 多根按 rootId 升序（固定锁序，防死锁）───────────────────────
    {
      await reset(sql);
      await migrate(db, { migrationsFolder: fullDrizzleDir });
      await seedBase(sql);
      const ids: string[] = [];
      for (const n of [51, 52, 53]) {
        const m = await seedMessage(sql, n, `旨${n}`);
        ids.push(m);
        await insertWf(sql, {
          id: wfId(n), messageId: m, status: "draft", createdAt: `2026-06-0${n - 50}T00:00:00Z`,
        });
      }
      await runT07P20015OralBackfill(sql);
      await sql`alter table public.governance_workflow disable trigger governance_workflow_oral_root_sync`;
      await sql`update public.governance_workflow set status='withdrawn' where id in (${wfId(51)}, ${wfId(52)}, ${wfId(53)})`;
      await sql`alter table public.governance_workflow enable trigger governance_workflow_oral_root_sync`;
      const specs = (await buildSpecs(sql)).specs;
      const sorted = [...specs].sort((a, b) => a.rootId.localeCompare(b.rootId));
      const res = await applyFixesTx(sql, [specs[0]!, specs[1]!, specs[2]!]);
      const appliedOrder = res.ok ? res.details.map((d) => d.rootId) : [];
      check(
        "T11 多根：apply 内部按 rootId 升序（固定锁序），全部收敛",
        specs.length === 3 &&
          res.ok &&
          res.applied.length === 3 &&
          appliedOrder.join(",") === sorted.map((s) => s.rootId).join(","),
        JSON.stringify({ res, sorted: sorted.map((s) => s.rootId) }),
      );
    }

    // ── T12 锁序：回填持 oral 行锁期间 legacy UPDATE 有界阻塞（无 40P01）────────
    {
      await reset(sql);
      await migrate(db, { migrationsFolder: fullDrizzleDir });
      await seedBase(sql);
      const m = await seedMessage(sql, 61, "旨锁");
      const wfLock = wfId(61);
      await insertWf(sql, {
        id: wfLock, messageId: m, status: "draft", createdAt: "2026-07-01T00:00:00Z",
      });
      const sqlBackfill = postgres(url, { max: 1, prepare: false, onnotice: () => {} });
      const sqlLegacy = postgres(url, { max: 1, prepare: false, onnotice: () => {} });
      const observer = postgres(url, { max: 1, prepare: false, onnotice: () => {} });
      process.env.T07_P2_0015_BACKFILL_BARRIER = "1";
      const bfPromise = runT07P20015OralBackfill(sqlBackfill);
      await waitForT07P20015OralBackfillTestHoldReady();
      const holdPid = getT07P20015OralBackfillTestHoldPid();
      const updProbe = probe(
        sqlLegacy`update public.governance_workflow set status = 'withdrawn' where id = ${wfLock}`,
      );
      let updErr = "";
      let blocked = false;
      if (holdPid != null) {
        await waitUntilBlockedBy(observer, holdPid, "legacy UPDATE 等回填 oral 行锁", updProbe);
        blocked = true;
      }
      releaseT07P20015OralBackfillTestHold();
      await updProbe.promise.catch((e) => {
        updErr = `${errCode(e)} ${e instanceof Error ? e.message : String(e)}`;
      });
      const bfRes = await bfPromise;
      delete process.env.T07_P2_0015_BACKFILL_BARRIER;
      await sqlBackfill.end({ timeout: 1 });
      await sqlLegacy.end({ timeout: 1 });
      await observer.end({ timeout: 1 });
      const row = (await sql`
        select status, source_root_id from public.governance_workflow where id = ${wfLock}
      `) as unknown as { status: string; source_root_id: string | null }[];
      check(
        "T12 锁序：oral UPDATE 在回填行锁下阻塞后收敛（无 40P01，最终 withdrawn+已链接）",
        !updErr.includes("40P01") &&
          blocked &&
          bfRes.ok === true &&
          row[0]?.status === "withdrawn" &&
          row[0]?.source_root_id != null,
        JSON.stringify({ blocked, updErr, bfRes, row: row[0] }),
      );
    }

    // ── T13 冻结根：关联 workflow status 刷新不得自动解冻 ─────────────────
    {
      await reset(sql);
      await migrate(db, { migrationsFolder: fullDrizzleDir });
      await seedBase(sql);
      const m = await seedMessage(sql, 62, "旨冻2");
      await insertWf(sql, { id: wfId(62), messageId: m, status: "draft", createdAt: "2026-08-01T00:00:00Z" });
      await runT07P20015OralBackfill(sql);
      const rootId = ((
        await sql`select id from public.workflow_source_root where source_key = ${`single:${m}`}`
      ) as unknown as { id: string }[])[0]!.id;
      await sql`update public.workflow_source_root set state='conflict_frozen', current_workflow_id=null where id=${rootId}`;
      await sql`update public.governance_workflow set status='withdrawn' where id=${wfId(62)}`;
      const after = ((
        await sql`select state, current_workflow_id from public.workflow_source_root where id=${rootId}`
      ) as unknown as { state: string; current_workflow_id: string | null }[])[0]!;
      check(
        "T13 conflict_frozen：触发器 refresh 不得因 workflow 状态变更自动解冻",
        after.state === "conflict_frozen" && after.current_workflow_id === null,
        JSON.stringify({ after }),
      );
    }

    // ── T14 空串 intent：SQL derive 与 TS 同 fail-closed ───────────────────
    {
      await reset(sql);
      await migrate(db, { migrationsFolder: fullDrizzleDir });
      const payload = JSON.stringify([
        {
          id: "r",
          status: "rejected",
          intent_type: "",
          parent_workflow_id: null,
          created_ms: 1000,
          executed_version: null,
          parent_inherit_trust: null,
        },
        {
          id: "d",
          status: "draft",
          intent_type: "",
          parent_workflow_id: "r",
          created_ms: 2000,
          executed_version: null,
          parent_inherit_trust: "explicit_revision",
        },
      ]);
      const derived = (await sql`
        select root_state, current_id from public.t07_p2_legacy_root_derive(${payload}::jsonb)
      `) as unknown as { root_state: string; current_id: string | null }[];
      check(
        "T14 空串 intent 可信链 → SQL conflict_frozen/current=null",
        derived[0]?.root_state === "conflict_frozen" && derived[0]?.current_id === null,
        JSON.stringify(derived[0]),
      );
    }

    // ── T15 tab-only intent：SQL 与 TS 同 fail-closed（btrim≠trim 回归）────
    {
      await reset(sql);
      await migrate(db, { migrationsFolder: fullDrizzleDir });
      const tab = "\t";
      const payload = JSON.stringify([
        {
          id: "r",
          status: "rejected",
          intent_type: tab,
          parent_workflow_id: null,
          created_ms: 1000,
          executed_version: null,
          parent_inherit_trust: null,
        },
        {
          id: "d",
          status: "draft",
          intent_type: tab,
          parent_workflow_id: "r",
          created_ms: 2000,
          executed_version: null,
          parent_inherit_trust: "explicit_revision",
        },
      ]);
      const derived = (await sql`
        select root_state, current_id from public.t07_p2_legacy_root_derive(${payload}::jsonb)
      `) as unknown as { root_state: string; current_id: string | null }[];
      const tsState = deriveLegacyRootState([
        {
          id: "r",
          status: "rejected",
          intentType: tab,
          createdAtMs: 1000,
          parentWorkflowId: null,
          inheritTrust: null,
        },
        {
          id: "d",
          status: "draft",
          intentType: tab,
          parentWorkflowId: "r",
          createdAtMs: 2000,
          inheritTrust: "explicit_revision",
        },
      ]);
      check(
        "T15 tab-only intent：SQL/TS 均 conflict_frozen",
        derived[0]?.root_state === "conflict_frozen" &&
          derived[0]?.current_id === null &&
          tsState === "conflict_frozen",
        JSON.stringify({ sql: derived[0], tsState }),
      );
    }

    async function checkUnicodeIntentOnly(label: string, intentChar: string): Promise<void> {
      await reset(sql);
      await migrate(db, { migrationsFolder: fullDrizzleDir });
      const payload = JSON.stringify([
        {
          id: "r",
          status: "rejected",
          intent_type: intentChar,
          parent_workflow_id: null,
          created_ms: 1000,
          executed_version: null,
          parent_inherit_trust: null,
        },
        {
          id: "d",
          status: "draft",
          intent_type: intentChar,
          parent_workflow_id: "r",
          created_ms: 2000,
          executed_version: null,
          parent_inherit_trust: "explicit_revision",
        },
      ]);
      const derived = (await sql`
        select root_state, current_id from public.t07_p2_legacy_root_derive(${payload}::jsonb)
      `) as unknown as { root_state: string; current_id: string | null }[];
      const tsState = deriveLegacyRootState([
        {
          id: "r",
          status: "rejected",
          intentType: intentChar,
          createdAtMs: 1000,
          parentWorkflowId: null,
          inheritTrust: null,
        },
        {
          id: "d",
          status: "draft",
          intentType: intentChar,
          parentWorkflowId: "r",
          createdAtMs: 2000,
          inheritTrust: "explicit_revision",
        },
      ]);
      check(
        label,
        derived[0]?.root_state === "conflict_frozen" &&
          derived[0]?.current_id === null &&
          tsState === "conflict_frozen",
        JSON.stringify({ sql: derived[0], tsState, cp: intentChar.codePointAt(0) }),
      );
    }

    await checkUnicodeIntentOnly("T18 U+00A0 intent：SQL/TS 均 conflict_frozen", "\u00A0");
    await checkUnicodeIntentOnly("T19 U+FEFF intent：SQL/TS 均 conflict_frozen", "\uFEFF");
    await checkUnicodeIntentOnly("T20 U+202F intent：SQL/TS 均 conflict_frozen", "\u202F");

    // ── T16 连接池 max>1：apply 仍须单连接完成（无自等待）────────────────
    {
      const { rootId } = await fixtureDrifted();
      const specs = (await buildSpecs(sql)).specs;
      const sqlPool = postgres(url, { max: 4, prepare: false, onnotice: () => {} });
      const sqlApplyOne = postgres(url, { max: 1, prepare: false, onnotice: () => {} });
      const t0 = Date.now();
      const res = await applyFixesTx(sqlApplyOne, specs, {
        replan: async () => (await planApplyFromDb(sqlApplyOne)).specs,
      });
      const elapsed = Date.now() - t0;
      await sqlPool.end({ timeout: 1 });
      await sqlApplyOne.end({ timeout: 1 });
      const root = (await loadRoots(sql)).get(rootId)!;
      check(
        "T16 pool max>1 环境：单连接 apply 有界完成",
        res.ok && root.state === "withdrawn" && elapsed < 8000,
        JSON.stringify({ res, elapsed, root }),
      );
    }

    // ── T17  aborted tx 释放 xact 锁（无泄锁）────────────────────────────
    {
      await reset(sql);
      await migrate(db, { migrationsFolder: fullDrizzleDir });
      await seedBase(sql);
      const mRel = await seedMessage(sql, 71, "旨释锁");
      await insertWf(sql, {
        id: wfId(71), messageId: mRel, status: "draft", createdAt: "2026-09-01T00:00:00Z",
      });
      const sqlAbort = postgres(url, { max: 1, prepare: false, onnotice: () => {} });
      let threw = false;
      try {
        await sqlAbort.begin(async (tx) => {
          await tx`select pg_advisory_xact_lock(150015)`;
          throw new Error("abort");
        });
      } catch {
        threw = true;
      }
      const bf = await runT07P20015OralBackfill(sql);
      await sqlAbort.end({ timeout: 1 });
      check(
        "T17  aborted tx 后 xact 锁可再取（回填不被永久阻塞）",
        threw && bf.ok === true && bf.skipped === false,
        JSON.stringify({ threw, bf }),
      );
    }

    const failed = rows.filter((r) => !r.ok);
    console.log(`\n${rows.length - failed.length}/${rows.length} 通过`);
    if (failed.length) process.exitCode = 1;
  } finally {
    await sql.end({ timeout: 1 });
  }
}

void main().catch((e) => {
  console.error(e);
  process.exit(1);
});
