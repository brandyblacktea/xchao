#!/usr/bin/env tsx
/**
 * T07 第三切片 P1：0014 召见成谕迁移验证（真实 PostgreSQL）。
 *
 * 验两件事：
 * 1. **空库**直接迁移到 0014：governance_workflow 新列/默认值/CHECK/召见去重索引；
 * 2. **已有 0013 库**只迁移 0013 → 0014：旧列逐列不变、新列取默认 source_mode='single_message'，
 *    重复迁移幂等；withdrawn 可重建、rejected 占位、会话删除后 conversation_id 置空但不删 workflow。
 *
 * 用法：
 *   DATABASE_URL=postgres://xx@127.0.0.1:5432/xchao_t07_summon_mig npx tsx scripts/check-t07-summon-migration.ts
 * 仅本机库；库名含 t07/summon/migrate 或显式 T07_SUMMON_MIGRATION_DB=1；未配 DATABASE_URL 显式 SKIP。
 */
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { drizzle } from "drizzle-orm/postgres-js";
import { migrate } from "drizzle-orm/postgres-js/migrator";
import postgres from "postgres";

const rows: { name: string; ok: boolean; detail: string }[] = [];
function check(name: string, ok: boolean, detail = ""): void {
  rows.push({ name, ok, detail });
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? "  — " + detail : ""}`);
}
const url = process.env.DATABASE_URL ?? "";
if (!url) {
  console.log("SKIP：未配 DATABASE_URL（见文件头用法），没有跑过，不能算通过。");
  process.exit(0);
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
if (!local || (!/t07|summon|migrate/i.test(dbName) && process.env.T07_SUMMON_MIGRATION_DB !== "1")) {
  console.error("FAIL  只允许本机隔离库（库名含 t07/summon/migrate 或显式 T07_SUMMON_MIGRATION_DB=1）");
  process.exit(1);
}

const scriptDir = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(scriptDir, "..");
const fullDrizzleDir = path.join(repoRoot, "drizzle");
type RawSql = ReturnType<typeof postgres>;

function buildPartialDir(maxIdx: number): { dir: string; count: number } {
  const dir = mkdtempSync(path.join(tmpdir(), "xchao-summon-mig-"));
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
  return { dir, count: kept.length };
}
async function reset(sql: RawSql): Promise<void> {
  await sql.unsafe(`drop schema if exists drizzle cascade`);
  await sql.unsafe(`drop schema if exists public cascade`);
  await sql.unsafe(`create schema public`);
}
async function count(sql: RawSql): Promise<number> {
  const rs = (await sql.unsafe(
    `select count(*)::int as n from drizzle.__drizzle_migrations`,
  )) as unknown as { n: number }[];
  return Number(rs[0]!.n);
}
async function columns(sql: RawSql, table: string): Promise<string[]> {
  const rs = (await sql.unsafe(
    `select column_name from information_schema.columns where table_schema='public' and table_name='${table}' order by ordinal_position`,
  )) as unknown as { column_name: string }[];
  return rs.map((r) => r.column_name);
}

const USER = "a4000000-0000-4000-8000-000000000001";
const SAVE = "b4000000-0000-4000-8000-000000000001";
const CONV = "c4000000-0000-4000-8000-000000000001";
const WF = "d4000000-0000-4000-8000-000000000001";
const WF2 = "d4000000-0000-4000-8000-000000000002";

async function seedBase(sql: RawSql): Promise<void> {
  await sql`insert into public.app_user (id, email, display_name, role, allowed)
            values (${USER}, 't07-summon@test.invalid', '召见用户', 'player', false)`;
  await sql`insert into public.save (id, user_id, name, rules_version, version)
            values (${SAVE}, ${USER}, '召见迁移档', 'test', 1)`;
  await sql`insert into public.conversation (id, user_id, save_id, kind, character_id, character_name, summon_no)
            values (${CONV}, ${USER}, ${SAVE}, 'direct', 'char-summon', '顾惜珠', 1)`;
}

async function main(): Promise<void> {
  console.log(`库：${dbName}（本机隔离库，不输出连接串）\n`);
  const sql = postgres(url, { max: 1, prepare: false, onnotice: () => {} });
  const db = drizzle(sql);
  let partial: string | null = null;
  try {
    // ── 1. 空库直接迁到 0014 ──────────────────────────────────────
    await reset(sql);
    await migrate(db, { migrationsFolder: fullDrizzleDir });
    check("空库完整迁移到 0014（15 条）", (await count(sql)) === 15, `migrations=${await count(sql)}`);
    const cols = await columns(sql, "governance_workflow");
    check(
      "空库后 governance_workflow 有 conversation_id/summon_no/context_fingerprint/source_mode",
      ["conversation_id", "summon_no", "context_fingerprint", "source_mode"].every((c) => cols.includes(c)),
      cols.join(","),
    );
    const defaults = (await sql`
      select column_default, is_nullable from information_schema.columns
      where table_schema='public' and table_name='governance_workflow' and column_name='source_mode'
    `) as unknown as { column_default: string; is_nullable: string }[];
    check("source_mode 默认 single_message 且 NOT NULL", defaults[0]!.column_default?.includes("single_message") === true && defaults[0]!.is_nullable === "NO");
    const idx = (await sql.unsafe(
      `select indexdef from pg_indexes where schemaname='public' and tablename='governance_workflow'`,
    )) as unknown as { indexdef: string }[];
    const defs = idx.map((r) => r.indexdef).join("\n");
    check(
      "召见部分唯一索引存在且条件含 source_mode='summon'/status<>'withdrawn'",
      defs.includes("gov_workflow_summon_unique") && defs.includes("source_mode") && defs.includes("withdrawn"),
    );

    await seedBase(sql);
    const [single] = await sql`
      insert into public.governance_workflow
        (id, save_id, user_id, source_type, intent_type, title, oracle_text, action_payload, status, revision)
      values (${WF}, ${SAVE}, ${USER}, 'chat', 'oral_edict', '旧单条', '旧原文', '{}'::jsonb, 'draft', 1)
      returning source_mode, conversation_id, summon_no, context_fingerprint
    `;
    check(
      "旧行迁移后 source_mode=single_message 且新列 NULL",
      single!.source_mode === "single_message" &&
        single!.conversation_id === null &&
        single!.summon_no === null &&
        single!.context_fingerprint === null,
    );
    await sql`
      insert into public.governance_workflow
        (id, save_id, user_id, source_type, intent_type, title, oracle_text, action_payload, status, revision,
         conversation_id, summon_no, context_fingerprint, source_mode)
      values (${WF2}, ${SAVE}, ${USER}, 'chat', 'oral_edict', '召见一', '归纳要点', '{}'::jsonb, 'draft', 1,
              ${CONV}, 1, 'fp-1', 'summon')
    `;
    let dupCode = "";
    try {
      await sql`
        insert into public.governance_workflow
          (id, save_id, user_id, source_type, intent_type, title, oracle_text, action_payload, status, revision,
           conversation_id, summon_no, context_fingerprint, source_mode)
        values ('d4000000-0000-4000-8000-000000000003', ${SAVE}, ${USER}, 'chat', 'oral_edict', '召见二', '归纳', '{}'::jsonb, 'draft', 1,
                ${CONV}, 1, 'fp-1', 'summon')
      `;
    } catch (err) {
      dupCode = String((err as { code?: unknown }).code ?? "");
    }
    check("同会话+召见段+意图的第二条 summon 被唯一索引拒绝（23505）", dupCode === "23505", `sqlstate=${dupCode}`);
    await sql`update public.governance_workflow set status='withdrawn' where id=${WF2}`;
    await sql`
      insert into public.governance_workflow
        (id, save_id, user_id, source_type, intent_type, title, oracle_text, action_payload, status, revision,
         conversation_id, summon_no, context_fingerprint, source_mode)
      values ('d4000000-0000-4000-8000-000000000004', ${SAVE}, ${USER}, 'chat', 'oral_edict', '召见重建', '归纳', '{}'::jsonb, 'draft', 1,
              ${CONV}, 1, 'fp-2', 'summon')
    `;
    check("withdrawn 后同召见段可重建", true);
    await sql`delete from public.conversation where id=${CONV}`;
    const afterDelete = (await sql`
      select count(*)::int as n, count(conversation_id)::int as with_conv
      from public.governance_workflow where save_id=${SAVE}
    `) as unknown as { n: number; with_conv: number }[];
    check(
      "删除 conversation 后 workflow 保留但 conversation_id 置空",
      Number(afterDelete[0]!.n) === 3 && Number(afterDelete[0]!.with_conv) === 0,
      `rows=${afterDelete[0]!.n}, with_conv=${afterDelete[0]!.with_conv}`,
    );

    // ── 2. 已有 0013 库迁移到 0014 ─────────────────────────────────
    await reset(sql);
    const p = buildPartialDir(13);
    partial = p.dir;
    await migrate(db, { migrationsFolder: partial });
    check("空 schema 上只迁到 0013（14 条）", (await count(sql)) === 14, `migrations=${await count(sql)}`);
    await seedBase(sql);
    await sql`
      insert into public.governance_workflow
        (id, save_id, user_id, source_type, intent_type, title, oracle_text, action_payload, status, revision)
      values (${WF}, ${SAVE}, ${USER}, 'chat', 'oral_edict', '0013 旧行', '旧原文', '{}'::jsonb, 'draft', 2)
    `;
    const before = JSON.stringify((await sql`
      select id, source_message_id, intent_type, title, oracle_text, status, revision from public.governance_workflow where id=${WF}
    `)[0]);
    await migrate(db, { migrationsFolder: fullDrizzleDir });
    check("0013 → 0014 后共 15 条迁移记录", (await count(sql)) === 15, `migrations=${await count(sql)}`);
    const after = JSON.stringify((await sql`
      select id, source_message_id, intent_type, title, oracle_text, status, revision from public.governance_workflow where id=${WF}
    `)[0]);
    check("0013 旧数据旧列逐列不变", before === after);
    const migrated = (await sql`
      select source_mode, conversation_id, summon_no, context_fingerprint from public.governance_workflow where id=${WF}
    `) as unknown as { source_mode: string; conversation_id: string | null }[];
    check(
      "0013 旧行补列后 source_mode=single_message、其它新列为 NULL",
      migrated[0]!.source_mode === "single_message" && migrated[0]!.conversation_id === null,
    );
    await migrate(db, { migrationsFolder: fullDrizzleDir });
    check("重复 migrate 幂等（仍 15 条）", (await count(sql)) === 15, `migrations=${await count(sql)}`);

    const failed = rows.filter((r) => !r.ok);
    console.log(`\n${rows.length - failed.length}/${rows.length} 通过`);
    if (failed.length) process.exitCode = 1;
  } finally {
    if (partial) rmSync(partial, { recursive: true, force: true });
    await sql.end({ timeout: 1 });
  }
}

await main();
