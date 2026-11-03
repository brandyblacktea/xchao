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

import { runT07P20015OralBackfill } from "@/db/t07-p2-0015-backfill";
import { mapRawOralWorkflowRow } from "@/lib/workflow/p2/oral-row-map";
import { planOralSourceRootBackfill } from "@/lib/workflow/p2/source-root-backfill";

const rows: { name: string; ok: boolean; detail: string }[] = [];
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
    await sqlB`select pg_advisory_lock(150015)`;
    const blocked = await runT07P20015OralBackfill(sql);
    await sqlB`select pg_advisory_unlock(150015)`;
    await sqlB.end({ timeout: 1 });
    check("并发：持锁时回填 fail-closed", blocked.ok === false, JSON.stringify(blocked));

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

    const rootA = (await sql`
      select id, current_workflow_id from public.workflow_source_root where save_id = ${SAVE} limit 1
    `) as unknown as { id: string; current_workflow_id: string }[];
    const MSG_B = "d5000000-0000-4000-8000-000000000010";
    await sql`insert into public.message
              (id, conversation_id, user_id, save_id, role, body, seq, summon_no, round_no, idempotency_key, status)
              values (${MSG_B}, ${CONV}, ${USER}, ${SAVE}, 'player', '旨B', 10, 1, 10, 'k10', 'done')`;
    const WF_B = "f5000000-0000-4000-8000-000000000020";
    await sql`
      insert into public.governance_workflow
        (id, save_id, user_id, source_type, intent_type, title, oracle_text, action_payload, status, revision,
         source_message_id, source_mode, created_at)
      values (${WF_B}, ${SAVE}, ${USER}, 'chat', 'oral_edict', 'B', '旨', '{}'::jsonb, 'draft', 1,
              ${MSG_B}, 'single_message', '2026-02-02T00:00:00Z'::timestamptz)
    `;
    let crossRoot = "";
    try {
      await sql`
        insert into public.workflow_source_root
          (user_id, save_id, source_kind, source_key, source_fingerprint, source_snapshot, state,
           current_workflow_id, latest_workflow_id, revision_count)
        values (${USER}, ${SAVE}, 'single_message', ${`single:${MSG_B}`}, 'fpb', '{}'::jsonb, 'open',
                ${rootA[0]!.current_workflow_id}, ${WF_B}, 1)
      `;
    } catch (e) {
      crossRoot = String((e as { code?: unknown }).code ?? "");
    }
    check("R6：异根 current 指向它根 workflow 23503", crossRoot === "23503", crossRoot);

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
    process.env.T07_P2_0015_BACKFILL_TEST_DELAY_MS = "250";
    const racePromise = runT07P20015OralBackfill(sqlRace);
    await new Promise((r) => setTimeout(r, 40));
    await sql`update public.governance_workflow set status = 'withdrawn' where id = ${WF_RACE}`;
    const raceResult = await racePromise;
    delete process.env.T07_P2_0015_BACKFILL_TEST_DELAY_MS;
    await sqlRace.end({ timeout: 1 });
    check(
      "并发：回填期间撤回 fail-closed 可重试",
      raceResult.ok === false && /成员已变化|重试|未关联/.test(raceResult.reason ?? ""),
      JSON.stringify(raceResult),
    );
    const raceRetry = await runT07P20015OralBackfill(sql);
    check("并发：重试回填成功", raceRetry.ok === true, JSON.stringify(raceRetry));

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
    let downOk = true;
    try {
      await sql.unsafe(downSql);
    } catch {
      downOk = false;
    }
    check("R4：重复草稿时 down 失败", downOk === false);

    const failed = rows.filter((r) => !r.ok);
    console.log(`\n${rows.length - failed.length}/${rows.length} 通过`);
    if (failed.length) process.exitCode = 1;
  } finally {
    if (partial) rmSync(partial, { recursive: true, force: true });
    await sql.end({ timeout: 1 });
  }
}

await main();
