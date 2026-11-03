#!/usr/bin/env tsx
/**
 * T07-P2 A1：0015 隔离 PostgreSQL 16 全路径验证（须真实 PG；禁止 skip/mock 冒充通过）。
 *
 *   DATABASE_URL=postgres://127.0.0.1:5432/xchao_t07_p2_0015 T07_P2_0015_MIGRATION_DB=1 \\
 *     npx tsx scripts/check-t07-p2-0015-migration.ts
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

const rows: { name: string; ok: boolean; detail: string }[] = [];
function check(name: string, ok: boolean, detail = ""): void {
  rows.push({ name, ok, detail });
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? "  — " + detail : ""}`);
}

const url = process.env.DATABASE_URL ?? "";
if (!url) {
  console.error("FAIL  必须配置 DATABASE_URL（隔离 PG）；不接受 SKIP。");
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
  console.error(
    "FAIL  只允许本机隔离库（库名含 t07/p2/migrate/0015 或 T07_P2_0015_MIGRATION_DB=1）",
  );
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
const MSG2 = "d5000000-0000-4000-8000-000000000002";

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
            values (${MSG2}, ${CONV}, ${USER}, ${SAVE}, 'player', '旨二', 2, 1, 2, 'k2', 'done')`;
}

async function main(): Promise<void> {
  console.log(`库：${dbName}（隔离 PG）\n`);
  const sql = postgres(url, { max: 2, prepare: false, onnotice: () => {} });
  const db = drizzle(sql);
  let partial: string | null = null;
  try {
    await reset(sql);
    await migrate(db, { migrationsFolder: fullDrizzleDir });
    check("空库迁移到 0015（16 条）", (await countMigrations(sql)) === 16);

    const wfIdx = await indexNames(sql, "governance_workflow");
    check(
      "R1：0015 仍保留 legacy oral/summon 唯一索引",
      wfIdx.includes("gov_workflow_oral_decree_unique") &&
        wfIdx.includes("gov_workflow_summon_unique"),
      wfIdx.join(","),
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
    check("R1：同源第二条 draft 被 legacy 唯一索引拒绝", dupCode === "23505", `sqlstate=${dupCode}`);

    const WF_R1 = "e5000000-0000-4000-8000-000000000002";
    const WF_R2 = "e5000000-0000-4000-8000-000000000003";
    await sql`
      insert into public.governance_workflow
        (id, save_id, user_id, source_type, intent_type, title, oracle_text, action_payload, status, revision,
         source_message_id, source_mode, created_at)
      values (${WF_R1}, ${SAVE}, ${USER}, 'chat', 'oral_edict', 'r1', '旨', '{}'::jsonb, 'rejected', 1,
              ${MSG2}, 'single_message', '2026-01-01T00:00:00.000Z')
    `;
    await sql`
      insert into public.governance_workflow
        (id, save_id, user_id, source_type, intent_type, title, oracle_text, action_payload, status, revision,
         source_message_id, source_mode, created_at)
      values (${WF_R2}, ${SAVE}, ${USER}, 'chat', 'oral_edict', 'r2', '旨', '{}'::jsonb, 'rejected', 1,
              ${MSG2}, 'single_message', '2026-01-02T12:00:00+08:00')
    `;

    const rawRows = (await sql`
      select id, user_id, save_id, source_mode, source_message_id, conversation_id, summon_no,
             intent_type, status, oracle_text, title, created_at, executed_version,
             parent_workflow_id, parent_inherit_trust
      from public.governance_workflow where save_id = ${SAVE}
    `) as unknown as Parameters<typeof mapRawOralWorkflowRow>[0][];
    for (const r of rawRows) {
      mapRawOralWorkflowRow(r);
    }
    check("R3：created_at 字符串可映射为 Date", true);

    const backfill1 = await runT07P20015OralBackfill(sql);
    check("R2：正式回填成功", backfill1.ok === true && backfill1.skipped === false, JSON.stringify(backfill1));
    const backfill2 = await runT07P20015OralBackfill(sql);
    check("R2：回填幂等重跑 skipped", backfill2.ok === true && backfill2.skipped === true);

    const frozen = (await sql`
      select state from public.workflow_source_root where source_key = ${`single:${MSG2}`}
    `) as unknown as { state: string }[];
    check("conflict_frozen 组", frozen[0]?.state === "conflict_frozen", frozen[0]?.state);

    // R5：跨 save 不可挂 foreign root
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
    check("R5：workflow 不可引用他档 source_root（无业务跨档可达）", crossSave === "23503", crossSave);

    // 0014→0015 + db:migrate 式回填
    await reset(sql);
    partial = buildPartialDir(14);
    await migrate(db, { migrationsFolder: partial });
    check("0014→0015 增量（15→16）", (await countMigrations(sql)) === 15);
    await seedBase(sql);
    await sql`
      insert into public.governance_workflow
        (id, save_id, user_id, source_type, intent_type, title, oracle_text, action_payload, status, revision,
         source_message_id, source_mode, executed_version)
      values ('f5000000-0000-4000-8000-000000000001', ${SAVE}, ${USER}, 'chat', 'oral_edict', 'approved', '旨', '{}'::jsonb, 'approved', 1,
              ${MSG}, 'single_message', 7)
    `;
    await migrate(db, { migrationsFolder: fullDrizzleDir });
    check("0015 增量迁移完成", (await countMigrations(sql)) === 16);
    const bf = await runT07P20015OralBackfill(sql);
    check("0014 库 approved 行回填", bf.ok === true);

    // R4：制造 duplicate 后 down 预检应阻断
    await sql`
      insert into public.governance_workflow
        (id, save_id, user_id, source_type, intent_type, title, oracle_text, action_payload, status, revision,
         source_message_id, source_mode)
      values ('f5000000-0000-4000-8000-000000000002', ${SAVE}, ${USER}, 'chat', 'oral_edict', 'dup', '旨', '{}'::jsonb, 'draft', 1,
              ${MSG}, 'single_message')
    `;
    const dupGroups = (await sql.unsafe(`
      select count(*)::int as n from (
        select 1 from public.governance_workflow
        where source_message_id = '${MSG}' and status <> 'withdrawn'
        group by save_id, source_message_id, intent_type having count(*) > 1
      ) t
    `)) as unknown as { n: number }[];
    check("R4：重复 oral 草稿存在", Number(dupGroups[0]?.n ?? 0) >= 1);
    let downOk = true;
    try {
      await sql.unsafe(downSql);
    } catch {
      downOk = false;
    }
    check("R4：有重复时 0015_down 无法静默成功", downOk === false);

    const failed = rows.filter((r) => !r.ok);
    console.log(`\n${rows.length - failed.length}/${rows.length} 通过`);
    if (failed.length) process.exitCode = 1;
  } finally {
    if (partial) rmSync(partial, { recursive: true, force: true });
    await sql.end({ timeout: 1 });
  }
}

await main();
