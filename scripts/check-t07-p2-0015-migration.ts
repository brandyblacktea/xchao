#!/usr/bin/env tsx
/**
 * T07-P2 A1：0015 隔离 PostgreSQL 16 全路径（须真实 PG）。
 */
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { drizzle } from "drizzle-orm/postgres-js";
import { migrate } from "drizzle-orm/postgres-js/migrator";
import postgres from "postgres";

import { runT07P20015OralBackfill, releaseT07P20015OralBackfillTestHold, waitForT07P20015OralBackfillTestHoldReady, getT07P20015OralBackfillTestHoldPid } from "@/db/t07-p2-0015-backfill";
import { mapRawOralWorkflowRow } from "@/lib/workflow/p2/oral-row-map";
import { planOralSourceRootBackfill } from "@/lib/workflow/p2/source-root-backfill";
import type { OralWorkflowRow } from "@/lib/workflow/p2/source-root-backfill";
import {
  probe,
  startHolder,
  waitUntilBlockedBy,
} from "./t07-pg-controlled-barrier";

const rows: { name: string; ok: boolean; detail: string }[] = [];
function errCode(e: unknown): string {
  return String((e as { code?: unknown }).code ?? "");
}
function check(name: string, ok: boolean, detail = ""): void {
  rows.push({ name, ok, detail });
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? "  — " + detail : ""}`);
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
const fullDrizzleDir = path.join(repoRoot, "drizzle");
const downSql = readFileSync(path.join(fullDrizzleDir, "0015_down.sql"), "utf8");

type RawSql = ReturnType<typeof postgres>;

function buildPartialDir(maxIdx: number): string {
  const dir = mkdtempSync(path.join(tmpdir(), "xchao-p2-0015-mig-"));
  mkdirSync(path.join(dir, "meta"), { recursive: true });
  const journal = JSON.parse(
    readFileSync(path.join(fullDrizzleDir, "meta", "_journal.json"), "utf8"),
  ) as { version: string; dialect: string; entries: { idx: number; tag: string }[] };
  const kept = journal.entries.filter((e) => e.idx <= maxIdx);
  for (const entry of kept) {
    copyFileSync(path.join(fullDrizzleDir, `${entry.tag}.sql`), path.join(dir, `${entry.tag}.sql`));
  }
  writeFileSync(
    path.join(dir, "meta", "_journal.json"),
    JSON.stringify({ version: journal.version, dialect: journal.dialect, entries: kept }, null, 2),
  );
  return dir;
}

async function reset(sql: RawSql): Promise<void> {
  await sql.unsafe(`drop schema if exists drizzle cascade`);
  await sql.unsafe(`drop schema if exists public cascade`);
  await sql.unsafe(`create schema public`);
}

async function countMigrations(sql: RawSql): Promise<number> {
  const rs = (await sql.unsafe(
    `select count(*)::int as n from drizzle.__drizzle_migrations`,
  )) as unknown as { n: number }[];
  return Number(rs[0]!.n);
}

async function indexNames(sql: RawSql, table: string): Promise<string[]> {
  const rs = (await sql.unsafe(
    `select indexname from pg_indexes where schemaname='public' and tablename='${table}'`,
  )) as unknown as { indexname: string }[];
  return rs.map((r) => r.indexname);
}

const USER = "a5000000-0000-4000-8000-000000000001";
const USER2 = "a5000000-0000-4000-8000-000000000002";
const SAVE = "b5000000-0000-4000-8000-000000000001";
const SAVE2 = "b5000000-0000-4000-8000-000000000002";
const CONV = "c5000000-0000-4000-8000-000000000001";
const MSG = "d5000000-0000-4000-8000-000000000001";
const MSG3 = "d5000000-0000-4000-8000-000000000003";

async function seedBase(sql: RawSql): Promise<void> {
  await sql`insert into public.app_user (id, email, display_name, role, allowed)
            values (${USER}, 't07-p2-0015@test.invalid', 'P2迁移用户', 'player', false)`;
  await sql`insert into public.save (id, user_id, name, rules_version, version)
            values (${SAVE}, ${USER}, '0015迁移档', 'test', 1)`;
  await sql`insert into public.conversation (id, user_id, save_id, kind, character_id, character_name, summon_no)
            values (${CONV}, ${USER}, ${SAVE}, 'direct', 'char-p2', '测试', 1)`;
  await sql`insert into public.message
            (id, conversation_id, user_id, save_id, role, body, seq, summon_no, round_no, idempotency_key, status)
            values (${MSG}, ${CONV}, ${USER}, ${SAVE}, 'player', '旨一', 1, 1, 1, 'k1', 'done')`;
  await sql`insert into public.message
            (id, conversation_id, user_id, save_id, role, body, seq, summon_no, round_no, idempotency_key, status)
            values (${MSG3}, ${CONV}, ${USER}, ${SAVE}, 'player', 'void', 3, 1, 3, 'k3', 'done')`;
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

type RawOralDbRow = Parameters<typeof mapRawOralWorkflowRow>[0] & {
  source_root_id: string | null;
  revision_no: number;
  protocol_version: number;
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

type RootShape = {
  state: string;
  current_workflow_id: string | null;
  latest_workflow_id: string | null;
  revision_count: number;
};

async function rootMatchesOralPlan(
  sql: RawSql,
  rootId: string,
): Promise<{ ok: boolean; plan?: ReturnType<typeof planOralSourceRootBackfill>[number]; root?: RootShape }> {
  const rootRows = (await sql`
    select state, current_workflow_id, latest_workflow_id, revision_count
    from public.workflow_source_root where id = ${rootId}
  `) as unknown as RootShape[];
  if (rootRows.length !== 1) return { ok: false };
  const root = rootRows[0]!;
  const raw = (await sql.unsafe(ORAL_SELECT)) as unknown as RawOralDbRow[];
  const group = mapOralDbRows(raw).filter((r) => r.sourceRootId === rootId);
  if (group.length === 0) return { ok: false, root };
  const plan = planOralSourceRootBackfill(group)[0];
  if (!plan) return { ok: false, root };
  const ok =
    root.state === plan.state &&
    sameUuid(root.current_workflow_id, plan.currentWorkflowId) &&
    sameUuid(root.latest_workflow_id, plan.latestWorkflowId) &&
    root.revision_count === plan.revisionCount;
  return { ok, plan, root };
}

async function main(): Promise<void> {
  console.log(`库：${dbName}\n`);
  const sql = postgres(url, { max: 3, prepare: false, onnotice: () => {} });
  const db = drizzle(sql);
  let partial: string | null = null;
  try {
    await reset(sql);
    await migrate(db, { migrationsFolder: fullDrizzleDir });
    check("迁移到 0015（16 条）", (await countMigrations(sql)) === 16);

    const wfIdx = await indexNames(sql, "governance_workflow");
    check(
      "R1：保留 legacy oral/summon 唯一索引",
      wfIdx.includes("gov_workflow_oral_decree_unique") &&
        wfIdx.includes("gov_workflow_summon_unique"),
    );

    await seedBase(sql);
    const WF1 = "e5000000-0000-4000-8000-000000000001";
    await sql`
      insert into public.governance_workflow
        (id, save_id, user_id, source_type, intent_type, title, oracle_text, action_payload, status, revision,
         source_message_id, source_mode, created_at)
      values (${WF1}, ${SAVE}, ${USER}, 'chat', 'oral_edict', '一', '旨', '{}'::jsonb, 'draft', 1,
              ${MSG}, 'single_message', '2026-01-01T00:00:00Z'::timestamptz)
    `;
    let dupCode = "";
    try {
      await sql`
        insert into public.governance_workflow
          (id, save_id, user_id, source_type, intent_type, title, oracle_text, action_payload, status, revision,
           source_message_id, source_mode)
        values ('e5000000-0000-4000-8000-000000000099', ${SAVE}, ${USER}, 'chat', 'oral_edict', '二', '旨', '{}'::jsonb, 'draft', 1,
                ${MSG}, 'single_message')
      `;
    } catch (e) {
      dupCode = String((e as { code?: unknown }).code ?? "");
    }
    check("R1：同源第二条 draft 23505", dupCode === "23505", dupCode);

    const WF_V = "e5000000-0000-4000-8000-000000000004";
    await sql`
      insert into public.governance_workflow
        (id, save_id, user_id, source_type, intent_type, title, oracle_text, action_payload, status, revision,
         source_message_id, source_mode, created_at)
      values (${WF_V}, ${SAVE}, ${USER}, 'chat', 'oral_edict', 'v', '旨', '{}'::jsonb, 'voided', 1,
              ${MSG3}, 'single_message', '2026-01-03T00:00:00Z'::timestamptz)
    `;

    check(
      "conflict_frozen 由全组规划器覆盖（DB 不插双 rejected）",
      planOralSourceRootBackfill([
        mapRawOralWorkflowRow({
          id: "r1",
          user_id: USER,
          save_id: SAVE,
          source_mode: "single_message",
          source_message_id: MSG,
          conversation_id: null,
          summon_no: null,
          intent_type: "oral_edict",
          status: "rejected",
          oracle_text: "a",
          title: "t",
          created_at: "2026-01-01T00:00:00Z",
          executed_version: null,
          parent_workflow_id: null,
          parent_inherit_trust: null,
        }),
        mapRawOralWorkflowRow({
          id: "r2",
          user_id: USER,
          save_id: SAVE,
          source_mode: "single_message",
          source_message_id: MSG,
          conversation_id: null,
          summon_no: null,
          intent_type: "oral_edict",
          status: "rejected",
          oracle_text: "b",
          title: "t",
          created_at: "2026-01-02T00:00:00Z",
          executed_version: null,
          parent_workflow_id: null,
          parent_inherit_trust: null,
        }),
      ])[0]!.state === "conflict_frozen",
    );

    const sqlB = postgres(url, { max: 1, prepare: false, onnotice: () => {} });
    const xactHolder = await startHolder(sqlB, async (tx) => {
      await tx`select pg_advisory_xact_lock(150015)`;
    });
    const blocked = await runT07P20015OralBackfill(sql);
    await xactHolder.finish();
    await sqlB.end({ timeout: 1 });
    check(
      "并发：全局 xact 占用时回填 fail-closed",
      blocked.ok === false && blocked.reason.includes("150015"),
      JSON.stringify(blocked),
    );

    const backfill1 = await runT07P20015OralBackfill(sql);
    check(
      "首次回填",
      backfill1.ok === true && "skipped" in backfill1 && backfill1.skipped === false,
      JSON.stringify(backfill1),
    );
    check("幂等重跑 skipped", (await runT07P20015OralBackfill(sql)).ok === true);

    await sql`
      update public.governance_workflow set status = 'withdrawn' where id = ${WF1}
    `;
    const WF_REBUILD = "e5000000-0000-4000-8000-000000000010";
    await sql`
      insert into public.governance_workflow
        (id, save_id, user_id, source_type, intent_type, title, oracle_text, action_payload, status, revision,
         source_message_id, source_mode, created_at)
      values (${WF_REBUILD}, ${SAVE}, ${USER}, 'chat', 'oral_edict', '重建', '旨', '{}'::jsonb, 'draft', 1,
              ${MSG}, 'single_message', '2026-01-04T00:00:00Z'::timestamptz)
    `;
    const backfill3 = await runT07P20015OralBackfill(sql);
    check("撤回重建后再回填", backfill3.ok === true, JSON.stringify(backfill3));
    const revs = (await sql`
      select id, revision_no from public.governance_workflow
      where source_message_id = ${MSG} order by revision_no
    `) as unknown as { id: string; revision_no: number }[];
    check(
      "全组 revision_no 1..n 无重复",
      revs.length >= 2 &&
        revs[0]!.revision_no === 1 &&
        revs[revs.length - 1]!.revision_no === revs.length &&
        new Set(revs.map((r) => r.revision_no)).size === revs.length,
      JSON.stringify(revs),
    );

    await sql`insert into public.app_user (id, email, display_name, role, allowed)
              values (${USER2}, 'u2@test.invalid', 'u2', 'player', false)`;
    await sql`insert into public.save (id, user_id, name, rules_version, version)
              values (${SAVE2}, ${USER2}, 'other', 'test', 1)`;
    const rootId = (await sql`
      select id from public.workflow_source_root where save_id = ${SAVE} limit 1
    `) as unknown as { id: string }[];
    let crossSave = "";
    try {
      await sql`
        insert into public.governance_workflow
          (id, save_id, user_id, source_type, intent_type, title, oracle_text, action_payload, status, revision,
           source_root_id, protocol_version)
        values ('f5000000-0000-4000-8000-000000000099', ${SAVE2}, ${USER2}, 'chat', 'oral_edict', 'x', '旨', '{}'::jsonb, 'draft', 1,
                ${rootId[0]!.id}, 1)
      `;
    } catch (e) {
      crossSave = String((e as { code?: unknown }).code ?? "");
    }
    check("R5：跨档 source_root 触发器 23503", crossSave === "23503", crossSave);

    await reset(sql);
    partial = buildPartialDir(14);
    await migrate(db, { migrationsFolder: partial });
    await seedBase(sql);
    await sql`
      insert into public.governance_workflow
        (id, save_id, user_id, source_type, intent_type, title, oracle_text, action_payload, status, revision,
         source_message_id, source_mode, executed_version)
      values ('f5000000-0000-4000-8000-000000000001', ${SAVE}, ${USER}, 'chat', 'oral_edict', 'approved', '旨', '{}'::jsonb, 'approved', 1,
              ${MSG}, 'single_message', 7)
    `;
    await migrate(db, { migrationsFolder: fullDrizzleDir });
    check("0014→0015 增量", (await countMigrations(sql)) === 16);
    check("approved 行回填", (await runT07P20015OralBackfill(sql)).ok === true);

    await sql`
      update public.governance_workflow
      set protocol_version = 2, revision_no = 7
      where id = 'f5000000-0000-4000-8000-000000000001'
    `;
    check("protocol=2 幂等重跑 skipped", (await runT07P20015OralBackfill(sql)).ok === true);
    const p2Row = (await sql`
      select revision_no, protocol_version from public.governance_workflow
      where id = 'f5000000-0000-4000-8000-000000000001'
    `) as unknown as { revision_no: number; protocol_version: number }[];
    check(
      "已关联 approved 保持 revision=7 protocol=2",
      p2Row[0]!.revision_no === 7 && p2Row[0]!.protocol_version === 2,
      JSON.stringify(p2Row[0]),
    );

    // R6：异根 current/latest 引用。夹具须两个「已链接」根——approved 单行根按
    // §2.6.3 合法地 current=null，用它当异根源会让触发器
    // `IF NEW.current_workflow_id IS NOT NULL` 分支整体跳过（假通过）。
    await reset(sql);
    await migrate(db, { migrationsFolder: fullDrizzleDir });
    await seedBase(sql);
    const MSG_B = "d5000000-0000-4000-8000-000000000010";
    const MSG_C = "d5000000-0000-4000-8000-000000000011";
    await sql`insert into public.message
              (id, conversation_id, user_id, save_id, role, body, seq, summon_no, round_no, idempotency_key, status)
              values (${MSG_B}, ${CONV}, ${USER}, ${SAVE}, 'player', '旨B', 10, 1, 10, 'k10', 'done')`;
    await sql`insert into public.message
              (id, conversation_id, user_id, save_id, role, body, seq, summon_no, round_no, idempotency_key, status)
              values (${MSG_C}, ${CONV}, ${USER}, ${SAVE}, 'player', '旨C', 11, 1, 11, 'k11', 'done')`;

    const WF_B = "f5000000-0000-4000-8000-000000000020";
    const WF_C = "f5000000-0000-4000-8000-000000000021";

    /** 按生产锁序建根与链接行：空根 → workflow 带 source_root_id → 回写 current/latest。 */
    async function linkRoot(sourceKey: string, workflowId: string, messageId: string): Promise<string> {
      const ins = (await sql`
        insert into public.workflow_source_root
          (user_id, save_id, source_kind, source_key, source_fingerprint, source_snapshot, state, revision_count)
        values (${USER}, ${SAVE}, 'single_message', ${sourceKey}, ${`fp-${sourceKey}`}, '{}'::jsonb, 'open', 1)
        returning id
      `) as unknown as { id: string }[];
      const rootId = ins[0]!.id;
      await sql`
        insert into public.governance_workflow
          (id, save_id, user_id, source_type, intent_type, title, oracle_text, action_payload, status, revision,
           source_message_id, source_mode, created_at, source_root_id, revision_no)
        values (${workflowId}, ${SAVE}, ${USER}, 'chat', 'oral_edict', 'x', '旨', '{}'::jsonb, 'draft', 1,
                ${messageId}, 'single_message', '2026-02-02T00:00:00Z'::timestamptz, ${rootId}, 1)
      `;
      await sql`
        update public.workflow_source_root
        set current_workflow_id = ${workflowId}, latest_workflow_id = ${workflowId}
        where id = ${rootId}
      `;
      return rootId;
    }

    async function tryInsertRoot(fields: {
      sourceKey: string;
      current: string | null;
      latest: string | null;
    }): Promise<{ code: string; message: string }> {
      try {
        await sql`
          insert into public.workflow_source_root
            (user_id, save_id, source_kind, source_key, source_fingerprint, source_snapshot, state,
             current_workflow_id, latest_workflow_id, revision_count)
          values (${USER}, ${SAVE}, 'single_message', ${fields.sourceKey}, 'fpx', '{}'::jsonb, 'open',
                  ${fields.current}, ${fields.latest}, 1)
        `;
        return { code: "", message: "" };
      } catch (e) {
        return { code: errCode(e), message: e instanceof Error ? e.message : String(e) };
      }
    }

    const rootAId = await linkRoot(`single:${MSG_B}`, WF_B, MSG_B);
    const rootBId = await linkRoot(`single:${MSG_C}`, WF_C, MSG_C);
    type RootRow = {
      id: string;
      state: string;
      current_workflow_id: string | null;
      latest_workflow_id: string | null;
    };
    const rootA = (await sql`
      select id, state, current_workflow_id, latest_workflow_id
      from public.workflow_source_root where id = ${rootAId}
    `) as unknown as RootRow[];
    const rootB = (await sql`
      select id, state, current_workflow_id, latest_workflow_id
      from public.workflow_source_root where id = ${rootBId}
    `) as unknown as RootRow[];

    // 夹具前置：两个根都必须 current 且 latest 非空，否则异根断言会因触发器分支跳过而空转。
    const fixtureBothLinked =
      rootA.length === 1 &&
      rootB.length === 1 &&
      rootA[0]!.current_workflow_id !== null &&
      rootA[0]!.latest_workflow_id !== null &&
      rootB[0]!.current_workflow_id !== null &&
      rootB[0]!.latest_workflow_id !== null;

    // 正向对照：同一 INSERT 形状、current/latest 为 NULL 必须成功，
    // 证明异根 23503 来自身份校验而非语句/约束不可满足。
    const nullCtl = await tryInsertRoot({
      sourceKey: `single:${MSG_B}:nullctl`,
      current: null,
      latest: null,
    });
    const crossCurrent = await tryInsertRoot({
      sourceKey: `single:${MSG_B}:xcurrent`,
      current: rootB[0]!.current_workflow_id,
      latest: null,
    });
    const crossLatest = await tryInsertRoot({
      sourceKey: `single:${MSG_B}:xlatest`,
      current: null,
      latest: rootB[0]!.latest_workflow_id,
    });

    // R6b：B 根先引用未链接 oral workflow，再挂到 A 根须 23503（不能保留异根 current/latest）。
    const WF_LOOSE = "f5000000-0000-4000-8000-000000000030";
    const MSG_LOOSE = "d5000000-0000-4000-8000-000000000012";
    await sql`insert into public.message
              (id, conversation_id, user_id, save_id, role, body, seq, summon_no, round_no, idempotency_key, status)
              values (${MSG_LOOSE}, ${CONV}, ${USER}, ${SAVE}, 'player', '旨L', 12, 1, 12, 'k12', 'done')`;
    await sql`
      insert into public.governance_workflow
        (id, save_id, user_id, source_type, intent_type, title, oracle_text, action_payload, status, revision,
         source_message_id, source_mode, created_at)
      values (${WF_LOOSE}, ${SAVE}, ${USER}, 'chat', 'oral_edict', 'loose', '旨', '{}'::jsonb, 'draft', 1,
              ${MSG_LOOSE}, 'single_message', '2026-02-03T00:00:00Z'::timestamptz)
    `;
    const shellB = (await sql`
      insert into public.workflow_source_root
        (user_id, save_id, source_kind, source_key, source_fingerprint, source_snapshot, state, revision_count)
      values (${USER}, ${SAVE}, 'single_message', ${`single:${MSG_LOOSE}:shell`}, 'fp-shell', '{}'::jsonb, 'open', 0)
      returning id
    `) as unknown as { id: string }[];
    let shellRefOk = { code: "", message: "" };
    try {
      await sql`
        update public.workflow_source_root
        set current_workflow_id = ${WF_LOOSE}, latest_workflow_id = ${WF_LOOSE}
        where id = ${shellB[0]!.id}
      `;
    } catch (e) {
      shellRefOk = { code: errCode(e), message: e instanceof Error ? e.message : String(e) };
    }
    let linkLooseToA = { code: "", message: "" };
    try {
      await sql`
        update public.governance_workflow
        set source_root_id = ${rootAId}, revision_no = 1
        where id = ${WF_LOOSE}
      `;
    } catch (e) {
      linkLooseToA = { code: errCode(e), message: e instanceof Error ? e.message : String(e) };
    }
    const MSG_POS = "d5000000-0000-4000-8000-000000000013";
    const WF_POS = "f5000000-0000-4000-8000-000000000031";
    await sql`insert into public.message
              (id, conversation_id, user_id, save_id, role, body, seq, summon_no, round_no, idempotency_key, status)
              values (${MSG_POS}, ${CONV}, ${USER}, ${SAVE}, 'player', '旨P', 13, 1, 13, 'k13', 'done')`;
    const ownedRootId = await linkRoot(`single:${MSG_POS}`, WF_POS, MSG_POS);
    const ownRootRow = (await sql`
      select state, current_workflow_id, latest_workflow_id
      from public.workflow_source_root where id = ${ownedRootId}
    `) as unknown as RootRow[];
    const positiveOwnLink =
      ownRootRow.length === 1 &&
      ownRootRow[0]!.current_workflow_id === WF_POS &&
      ownRootRow[0]!.latest_workflow_id === WF_POS;

    // 异根引用必须指向「本存档内另一根」的 workflow，确认 23503 不是缺行导致的同类错误码。
    const crossTargets = (await sql`
      select w.id, w.source_root_id from public.governance_workflow w
      where w.id in (${WF_B}, ${WF_C})
    `) as unknown as { id: string; source_root_id: string }[];
    const crossTargetsDistinct =
      crossTargets.length === 2 &&
      crossTargets.every((t) => t.source_root_id !== null) &&
      new Set(crossTargets.map((t) => t.source_root_id)).size === 2;
    const leftovers = (await sql`
      select count(*)::int as n from public.workflow_source_root
      where source_key in (${`single:${MSG_B}:xcurrent`}, ${`single:${MSG_B}:xlatest`})
    `) as unknown as { n: number }[];

    const r6Facts = {
      fixtureBothLinked,
      rootA: rootA[0],
      rootB: rootB[0],
      crossTargetsDistinct,
      nullCtl,
      crossCurrent,
      crossLatest,
      shellRefOk,
      linkLooseToA,
      positiveOwnLink,
      leftoverRootRows: Number(leftovers[0]!.n),
    };
    check(
      "R6：异根 current/latest 23503 + B 未链接后挂 A 拒绝（夹具双根已链接）",
      fixtureBothLinked &&
        crossTargetsDistinct &&
        nullCtl.code === "" &&
        crossCurrent.code === "23503" &&
        crossCurrent.message.includes("current_workflow_id") &&
        crossLatest.code === "23503" &&
        crossLatest.message.includes("latest_workflow_id") &&
        shellRefOk.code === "" &&
        linkLooseToA.code === "23503" &&
        linkLooseToA.message.includes("异根") &&
        positiveOwnLink &&
        Number(leftovers[0]!.n) === 0,
      JSON.stringify(r6Facts),
    );

    await reset(sql);
    await migrate(db, { migrationsFolder: fullDrizzleDir });
    await seedBase(sql);
    const WF_RACE = "e5000000-0000-4000-8000-000000000050";
    await sql`
      insert into public.governance_workflow
        (id, save_id, user_id, source_type, intent_type, title, oracle_text, action_payload, status, revision,
         source_message_id, source_mode, created_at)
      values (${WF_RACE}, ${SAVE}, ${USER}, 'chat', 'oral_edict', 'race', '旨', '{}'::jsonb, 'draft', 1,
              ${MSG}, 'single_message', '2026-03-01T00:00:00Z'::timestamptz)
    `;
    const sqlRace = postgres(url, { max: 1, prepare: false, onnotice: () => {} });
    const sqlWithdraw = postgres(url, { max: 1, prepare: false, onnotice: () => {} });
    const observer = postgres(url, { max: 1, prepare: false, onnotice: () => {} });
    process.env.T07_P2_0015_BACKFILL_BARRIER = "1";
    const racePromise = runT07P20015OralBackfill(sqlRace);
    await waitForT07P20015OralBackfillTestHoldReady();
    const holdPid = getT07P20015OralBackfillTestHoldPid();
    const withdrawProbe = probe(
      sqlWithdraw`update public.governance_workflow set status = 'withdrawn' where id = ${WF_RACE}`,
    );
    if (holdPid != null) {
      await waitUntilBlockedBy(
        observer,
        holdPid,
        "旧入口撤回等待回填 oral 行锁",
        withdrawProbe,
      );
    }
    releaseT07P20015OralBackfillTestHold();
    await withdrawProbe.promise;
    const raceResult = await racePromise;
    delete process.env.T07_P2_0015_BACKFILL_BARRIER;
    await sqlRace.end({ timeout: 1 });
    await sqlWithdraw.end({ timeout: 1 });
    await observer.end({ timeout: 1 });

    // 回填对 pending oral 行持 SELECT … FOR UPDATE，外部撤回必须等回填事务结束才落库。
    // 因此正确结果是「有界阻塞 + 回填提交 + 撤回生效 + 状态自洽」，而非 fail-closed。
    const raceRow = (await sql`
      select status, source_root_id, revision_no from public.governance_workflow where id = ${WF_RACE}
    `) as unknown as { status: string; source_root_id: string | null; revision_no: number }[];
    const raceRoot = (await sql`
      select r.id, r.state, r.current_workflow_id, r.latest_workflow_id, r.revision_count
      from public.workflow_source_root r
      join public.governance_workflow w on w.source_root_id = r.id
      where w.id = ${WF_RACE}
    `) as unknown as {
      id: string;
      state: string;
      current_workflow_id: string | null;
      latest_workflow_id: string | null;
      revision_count: number;
    }[];

    const withdrewBlocked = holdPid != null;
    const backfillCommitted = raceResult.ok === true && raceResult.skipped === false;
    const raceRootId = raceRoot[0]?.id ?? null;
    const withdrawApplied =
      raceRow.length === 1 &&
      raceRow[0]!.status === "withdrawn" &&
      raceRow[0]!.source_root_id !== null &&
      raceRow[0]!.revision_no === 1;
    const noLostWrite =
      raceRoot.length === 1 &&
      raceRoot[0]!.latest_workflow_id === WF_RACE &&
      raceRoot[0]!.revision_count >= 1 &&
      (raceRoot[0]!.current_workflow_id === null || raceRoot[0]!.current_workflow_id === WF_RACE);
    const rootCoherent =
      raceRootId != null ? (await rootMatchesOralPlan(sql, raceRootId)).ok : false;

    check(
      "并发：回填期间撤回串行化（有界阻塞、回填提交、撤回生效、根/workflow 一致）",
      withdrewBlocked && backfillCommitted && withdrawApplied && noLostWrite && rootCoherent,
      JSON.stringify({
        holdPid,
        withdrewBlocked,
        raceResult,
        backfillCommitted,
        raceRow: raceRow[0] ?? null,
        withdrawApplied,
        raceRoot: raceRoot[0] ?? null,
        noLostWrite,
        rootCoherent,
        rootPlan: raceRootId != null ? await rootMatchesOralPlan(sql, raceRootId) : null,
      }),
    );
    check("并发：重试回填成功", (await runT07P20015OralBackfill(sql)).ok === true);

    // R7：真 PG 双连接锁序屏障（回填 vs 未关联 legacy UPDATE），两种起脚顺序均不得 40P01。
    await reset(sql);
    await migrate(db, { migrationsFolder: fullDrizzleDir });
    await seedBase(sql);
    const WF_BAR = "e5000000-0000-4000-8000-000000000070";
    await sql`
      insert into public.governance_workflow
        (id, save_id, user_id, source_type, intent_type, title, oracle_text, action_payload, status, revision,
         source_message_id, source_mode, created_at)
      values (${WF_BAR}, ${SAVE}, ${USER}, 'chat', 'oral_edict', 'bar', '旨', '{}'::jsonb, 'draft', 1,
              ${MSG}, 'single_message', '2026-08-01T00:00:00Z'::timestamptz)
    `;

    async function runLockBarrier(backfillFirst: boolean): Promise<{ code: string; bfOk: boolean; blocked: boolean }> {
      await reset(sql);
      await migrate(db, { migrationsFolder: fullDrizzleDir });
      await seedBase(sql);
      await sql`
        insert into public.governance_workflow
          (id, save_id, user_id, source_type, intent_type, title, oracle_text, action_payload, status, revision,
           source_message_id, source_mode, created_at)
        values (${WF_BAR}, ${SAVE}, ${USER}, 'chat', 'oral_edict', 'bar', '旨', '{}'::jsonb, 'draft', 1,
                ${MSG}, 'single_message', '2026-08-01T00:00:00Z'::timestamptz)
      `;
      const sqlBf = postgres(url, { max: 1, prepare: false, onnotice: () => {} });
      const sqlLeg = postgres(url, { max: 1, prepare: false, onnotice: () => {} });
      const observer = postgres(url, { max: 1, prepare: false, onnotice: () => {} });
      let code = "";
      let bfOk = false;
      let blocked = false;
      try {
        if (backfillFirst) {
          process.env.T07_P2_0015_BACKFILL_BARRIER = "1";
          const bfP = runT07P20015OralBackfill(sqlBf);
          await waitForT07P20015OralBackfillTestHoldReady();
          const holdPid = getT07P20015OralBackfillTestHoldPid();
          const updProbe = probe(
            sqlLeg`update public.governance_workflow set status = 'withdrawn' where id = ${WF_BAR}`.catch((e) => {
              code = errCode(e);
              throw e;
            }),
          );
          if (holdPid != null) {
            await waitUntilBlockedBy(observer, holdPid, "legacy UPDATE 等回填行锁", updProbe);
            blocked = true;
          }
          releaseT07P20015OralBackfillTestHold();
          await updProbe.promise.catch((e) => {
            code = errCode(e);
          });
          const bfRes = await bfP;
          bfOk = bfRes.ok === true;
        } else {
          const holder = await startHolder(sqlLeg, async (tx) => {
            await tx`select id from public.governance_workflow where id = ${WF_BAR} for update`;
            await tx`select pg_advisory_xact_lock(150015)`;
          });
          const bfProbe = probe(runT07P20015OralBackfill(sqlBf));
          await waitUntilBlockedBy(observer, holder.pid, "回填等 legacy 行锁", bfProbe);
          blocked = true;
          await holder.finish();
          const bfRes = await bfProbe.promise;
          bfOk = bfRes.ok === true;
        }
      } finally {
        delete process.env.T07_P2_0015_BACKFILL_BARRIER;
        await sqlBf.end({ timeout: 1 });
        await sqlLeg.end({ timeout: 1 });
        await observer.end({ timeout: 1 });
      }
      return { code, bfOk, blocked };
    }

    const barrierBfFirst = await runLockBarrier(true);
    check(
      "R7 锁序屏障 A：回填先持行锁 → legacy UPDATE 串行（无 40P01）",
      !barrierBfFirst.code.includes("40P01") && barrierBfFirst.bfOk && barrierBfFirst.blocked,
      JSON.stringify(barrierBfFirst),
    );
    const barrierLegFirst = await runLockBarrier(false);
    check(
      "R7 锁序屏障 B：legacy UPDATE 先行 → 回填等待（无 40P01）",
      !barrierLegFirst.code.includes("40P01") && barrierLegFirst.bfOk && barrierLegFirst.blocked,
      JSON.stringify(barrierLegFirst),
    );

    await reset(sql);
    partial = buildPartialDir(14);
    await migrate(db, { migrationsFolder: partial });
    await seedBase(sql);
    await sql`
      insert into public.governance_workflow
        (id, save_id, user_id, source_type, intent_type, title, oracle_text, action_payload, status, revision,
         source_message_id, source_mode, executed_version)
      values ('f5000000-0000-4000-8000-000000000001', ${SAVE}, ${USER}, 'chat', 'oral_edict', 'approved', '旨', '{}'::jsonb, 'approved', 1,
              ${MSG}, 'single_message', 7)
    `;
    await migrate(db, { migrationsFolder: fullDrizzleDir });
    check("0014→0015 增量", (await countMigrations(sql)) === 16);
    check("approved 行回填", (await runT07P20015OralBackfill(sql)).ok === true);

    let dupDraftCode = "";
    try {
      await sql`
        insert into public.governance_workflow
          (id, save_id, user_id, source_type, intent_type, title, oracle_text, action_payload, status, revision,
           source_message_id, source_mode)
        values ('f5000000-0000-4000-8000-000000000002', ${SAVE}, ${USER}, 'chat', 'oral_edict', 'dup', '旨', '{}'::jsonb, 'draft', 1,
                ${MSG}, 'single_message')
      `;
    } catch (e) {
      dupDraftCode = String((e as { code?: unknown }).code ?? "");
    }
    check("R4：重复草稿 legacy 23505", dupDraftCode === "23505", dupDraftCode);

    // R4：`0015_down.sql` 里那句 `CREATE UNIQUE INDEX IF NOT EXISTS` 是「防御性恢复」，
    // 不是「靠重复数据让 down 报错」的闸门。0015 按 R1 分阶段**故意保留** legacy
    // 唯一索引直到 0016（见 0015_t07_p2_source_root.sql:40-41），所以 down 期间该索引
    // 本来就在，IF NOT EXISTS 是 no-op，down 不可能因重复而失败——而重复数据在索引存在
    // 时也插不进来（上面 #20 已证 23505）。因此本检查改为断言 down 的真实契约：
    // 回滚成功、legacy 去重保护仍在、0015 对象确实清除；并额外证明那句恢复子句在
    // 0016 之后（索引已被 drop）的真实状态里确实会因重复而失败。
    let downOk = true;
    let downErr = "";
    try {
      await sql.unsafe(downSql);
    } catch (e) {
      downOk = false;
      downErr = `${errCode(e)} ${e instanceof Error ? e.message : String(e)}`;
    }
    const afterDownIdx = await indexNames(sql, "governance_workflow");
    const downCols = (await sql`
      select column_name from information_schema.columns
      where table_schema = 'public' and table_name = 'governance_workflow'
        and column_name in ('source_root_id','revision_no','root_workflow_id','parent_workflow_id',
                            'protocol_version','route_mode','parent_inherit_trust')
    `) as unknown as { column_name: string }[];
    const downRootTable = (await sql`
      select count(*)::int as n from information_schema.tables
      where table_schema = 'public' and table_name = 'workflow_source_root'
    `) as unknown as { n: number }[];
    let dupAfterDown = "";
    try {
      await sql`
        insert into public.governance_workflow
          (id, save_id, user_id, source_type, intent_type, title, oracle_text, action_payload, status, revision,
           source_message_id, source_mode)
        values ('f5000000-0000-4000-8000-000000000003', ${SAVE}, ${USER}, 'chat', 'oral_edict', 'dup', '旨', '{}'::jsonb, 'draft', 1,
                ${MSG}, 'single_message')
      `;
    } catch (e) {
      dupAfterDown = errCode(e);
    }
    // 恢复子句的真实语义：模拟 0016 之后（legacy 索引已 drop）且已存在重复行的状态，
    // 用 down 文件里那句原文去建索引，必须 23505。整个过程在事务里回滚，不留痕迹。
    const restoreCreate = downSql
      .split("\n")
      .find((l) => l.includes("gov_workflow_oral_decree_unique"))!
      .replace(/;\s*$/, "");
    let restoreCode = "";
    try {
      await sql.begin(async (tx) => {
        await tx.unsafe(`DROP INDEX IF EXISTS "gov_workflow_oral_decree_unique"`);
        await tx`
          insert into public.governance_workflow
            (id, save_id, user_id, source_type, intent_type, title, oracle_text, action_payload, status, revision,
             source_message_id, source_mode)
          values ('f5000000-0000-4000-8000-000000000004', ${SAVE}, ${USER}, 'chat', 'oral_edict', 'dup2', '旨', '{}'::jsonb, 'draft', 1,
                  ${MSG}, 'single_message')
        `;
        await tx.unsafe(restoreCreate);
        throw new Error("RESTORE_CLAUSE_DID_NOT_FAIL");
      });
      restoreCode = "no-error";
    } catch (e) {
      const m = e instanceof Error ? e.message : String(e);
      restoreCode = m === "RESTORE_CLAUSE_DID_NOT_FAIL" ? "no-error" : errCode(e);
    }

    const downFacts = {
      downOk,
      downErr,
      legacyOralIndexAfterDown: afterDownIdx.includes("gov_workflow_oral_decree_unique"),
      legacySummonIndexAfterDown: afterDownIdx.includes("gov_workflow_summon_unique"),
      p2IndexesGone:
        !afterDownIdx.includes("gov_workflow_p2_active_unique") &&
        !afterDownIdx.includes("gov_workflow_parent_unique") &&
        !afterDownIdx.includes("gov_workflow_source_root_revision_unique"),
      leftoverColumns: downCols.map((c) => c.column_name),
      sourceRootTableGone: Number(downRootTable[0]!.n) === 0,
      dupAfterDown,
      restoreCode,
    };
    check(
      "R4：down 成功且 legacy 去重保护保留（恢复子句在 0016 后仍生效）",
      downOk &&
        downFacts.legacyOralIndexAfterDown &&
        downFacts.legacySummonIndexAfterDown &&
        downFacts.p2IndexesGone &&
        downFacts.leftoverColumns.length === 0 &&
        downFacts.sourceRootTableGone &&
        dupAfterDown === "23505" &&
        restoreCode === "23505",
      JSON.stringify(downFacts),
    );

    const failed = rows.filter((r) => !r.ok);
    console.log(`\n${rows.length - failed.length}/${rows.length} 通过`);
    if (failed.length) process.exitCode = 1;
  } finally {
    if (partial) rmSync(partial, { recursive: true, force: true });
    await sql.end({ timeout: 1 });
  }
}

await main();
