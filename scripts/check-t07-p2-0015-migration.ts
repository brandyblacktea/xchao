#!/usr/bin/env tsx
/**
 * T07-P2 A1：0015 来源根迁移验证（真实 PostgreSQL，合成数据）。
 *
 * 验：空库/0014→0015 迁移、新表与约束、旧 oral/summon 唯一索引移除、
 * planOralSourceRootBackfill 写入（voided / conflict_frozen / open）、0015_down 回滚。
 *
 *   DATABASE_URL=postgres://…/xchao_t07_p2_0015 T07_P2_0015_MIGRATION_DB=1 npx tsx scripts/check-t07-p2-0015-migration.ts
 * 未配 DATABASE_URL → 显式 SKIP（不算通过）。
 */
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { drizzle } from "drizzle-orm/postgres-js";
import { migrate } from "drizzle-orm/postgres-js/migrator";
import postgres from "postgres";

import {
  planOralSourceRootBackfill,
  type OralWorkflowRow,
} from "@/lib/workflow/p2/source-root-backfill";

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
if (!local || (!/t07|p2|migrate|0015/i.test(dbName) && process.env.T07_P2_0015_MIGRATION_DB !== "1")) {
  console.error(
    "FAIL  只允许本机隔离库（库名含 t07/p2/migrate/0015 或显式 T07_P2_0015_MIGRATION_DB=1）",
  );
  process.exit(1);
}

const scriptDir = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(scriptDir, "..");
const fullDrizzleDir = path.join(repoRoot, "drizzle");
const downSql = readFileSync(path.join(fullDrizzleDir, "0015_down.sql"), "utf8");

type RawSql = ReturnType<typeof postgres>;

function buildPartialDir(maxIdx: number): { dir: string; count: number } {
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
  return { dir, count: kept.length };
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

async function tableExists(sql: RawSql, table: string): Promise<boolean> {
  const rs = (await sql.unsafe(
    `select count(*)::int as n from information_schema.tables
     where table_schema='public' and table_name='${table}'`,
  )) as unknown as { n: number }[];
  return Number(rs[0]!.n) === 1;
}

async function indexNames(sql: RawSql, table: string): Promise<string[]> {
  const rs = (await sql.unsafe(
    `select indexname from pg_indexes where schemaname='public' and tablename='${table}'`,
  )) as unknown as { indexname: string }[];
  return rs.map((r) => r.indexname);
}

const USER = "a5000000-0000-4000-8000-000000000001";
const SAVE = "b5000000-0000-4000-8000-000000000001";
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

async function loadOralRows(sql: RawSql): Promise<OralWorkflowRow[]> {
  const rs = (await sql`
    select id, user_id, save_id, source_mode, source_message_id, conversation_id, summon_no,
           intent_type, status, oracle_text, title, created_at, executed_version,
           parent_workflow_id, parent_inherit_trust
    from public.governance_workflow
    where save_id = ${SAVE}
    order by created_at, id
  `) as unknown as {
    id: string;
    user_id: string;
    save_id: string;
    source_mode: string;
    source_message_id: string | null;
    conversation_id: string | null;
    summon_no: number | null;
    intent_type: string;
    status: string;
    oracle_text: string;
    title: string;
    created_at: Date;
    executed_version: number | null;
    parent_workflow_id: string | null;
    parent_inherit_trust: string | null;
  }[];
  return rs.map((r) => ({
    id: r.id,
    userId: r.user_id,
    saveId: r.save_id,
    sourceMode: r.source_mode,
    sourceMessageId: r.source_message_id,
    conversationId: r.conversation_id,
    summonNo: r.summon_no,
    intentType: r.intent_type,
    status: r.status,
    oracleText: r.oracle_text,
    title: r.title,
    createdAt: r.created_at,
    executedVersion: r.executed_version,
    parentWorkflowId: r.parent_workflow_id,
    parentInheritTrust: r.parent_inherit_trust,
  }));
}

async function applyBackfillPlans(sql: RawSql, oralRows: OralWorkflowRow[]): Promise<void> {
  const plans = planOralSourceRootBackfill(oralRows);
  for (const plan of plans) {
    const [root] = await sql`
      insert into public.workflow_source_root
        (user_id, save_id, source_kind, source_key, source_fingerprint, source_snapshot, state,
         current_workflow_id, latest_workflow_id, revision_count)
      values (${plan.userId}, ${plan.saveId}, ${plan.sourceKind}, ${plan.sourceKey},
              ${plan.sourceFingerprint}, ${JSON.stringify(plan.sourceSnapshot)}::jsonb, ${plan.state},
              ${plan.currentWorkflowId}, ${plan.latestWorkflowId}, ${plan.revisionCount})
      returning id
    `;
    const rootId = root!.id as string;
    for (const wf of plan.workflows) {
      await sql`
        update public.governance_workflow
        set source_root_id = ${rootId}, revision_no = ${wf.revisionNo}, root_workflow_id = ${wf.rootWorkflowId},
            protocol_version = 1
        where id = ${wf.workflowId}
      `;
    }
  }
}

async function main(): Promise<void> {
  console.log(`库：${dbName}（本机隔离库，不输出连接串）\n`);
  const sql = postgres(url, { max: 1, prepare: false, onnotice: () => {} });
  const db = drizzle(sql);
  let partial: string | null = null;
  try {
    await reset(sql);
    await migrate(db, { migrationsFolder: fullDrizzleDir });
    const n = await countMigrations(sql);
    check("空库完整迁移到 0015（16 条）", n === 16, `migrations=${n}`);

    const wfIdx = await indexNames(sql, "governance_workflow");
    check(
      "0015 后移除 gov_workflow_oral_decree_unique / summon_unique",
      !wfIdx.some((i) => i === "gov_workflow_oral_decree_unique" || i === "gov_workflow_summon_unique"),
      wfIdx.join(","),
    );
    check(
      "0015 后存在 source_root revision / p2_active 部分唯一",
      wfIdx.some((i) => i.includes("source_root_revision")) &&
        wfIdx.some((i) => i.includes("p2_active")),
    );

    await seedBase(sql);
    const WF_OPEN = "e5000000-0000-4000-8000-000000000001";
    await sql`
      insert into public.governance_workflow
        (id, save_id, user_id, source_type, intent_type, title, oracle_text, action_payload, status, revision,
         source_message_id, source_mode, created_at)
      values (${WF_OPEN}, ${SAVE}, ${USER}, 'chat', 'oral_edict', 'open', '旨', '{}'::jsonb, 'draft', 1,
              ${MSG}, 'single_message', '2026-01-01'::timestamptz)
    `;

    const WF_R1 = "e5000000-0000-4000-8000-000000000002";
    const WF_R2 = "e5000000-0000-4000-8000-000000000003";
    await sql`
      insert into public.governance_workflow
        (id, save_id, user_id, source_type, intent_type, title, oracle_text, action_payload, status, revision,
         source_message_id, source_mode, created_at)
      values (${WF_R1}, ${SAVE}, ${USER}, 'chat', 'oral_edict', 'r1', '旨', '{}'::jsonb, 'rejected', 1,
              ${MSG2}, 'single_message', '2026-01-01'::timestamptz)
    `;
    await sql`
      insert into public.governance_workflow
        (id, save_id, user_id, source_type, intent_type, title, oracle_text, action_payload, status, revision,
         source_message_id, source_mode, created_at)
      values (${WF_R2}, ${SAVE}, ${USER}, 'chat', 'oral_edict', 'r2', '旨', '{}'::jsonb, 'rejected', 1,
              ${MSG2}, 'single_message', '2026-01-02'::timestamptz)
    `;

    const WF_V = "e5000000-0000-4000-8000-000000000004";
    const MSG3 = "d5000000-0000-4000-8000-000000000003";
    await sql`insert into public.message
              (id, conversation_id, user_id, save_id, role, body, seq, summon_no, round_no, idempotency_key, status)
              values (${MSG3}, ${CONV}, ${USER}, ${SAVE}, 'player', 'void', 3, 1, 3, 'k3', 'done')`;
    await sql`
      insert into public.governance_workflow
        (id, save_id, user_id, source_type, intent_type, title, oracle_text, action_payload, status, revision,
         source_message_id, source_mode, created_at)
      values (${WF_V}, ${SAVE}, ${USER}, 'chat', 'oral_edict', 'v', '旨', '{}'::jsonb, 'voided', 1,
              ${MSG3}, 'single_message', '2026-01-03'::timestamptz)
    `;

    const oralRows = await loadOralRows(sql);
    await applyBackfillPlans(sql, oralRows);

    const frozen = (await sql`
      select state from public.workflow_source_root
      where source_key = ${`single:${MSG2}`}
    `) as unknown as { state: string }[];
    check("双 rejected 同源 → conflict_frozen", frozen[0]?.state === "conflict_frozen", frozen[0]?.state);

    const voided = (await sql`
      select state, current_workflow_id from public.workflow_source_root
      where source_key = ${`single:${MSG3}`}
    `) as unknown as { state: string; current_workflow_id: string | null }[];
    check(
      "voided 组根 state=voided 且 current 为空（不重开）",
      voided[0]?.state === "voided" && voided[0]?.current_workflow_id === null,
    );

    const openRoot = (await sql`
      select w.source_root_id, w.revision_no, w.protocol_version, r.state
      from public.governance_workflow w
      join public.workflow_source_root r on r.id = w.source_root_id
      where w.id = ${WF_OPEN}
    `) as unknown as {
      source_root_id: string;
      revision_no: number;
      protocol_version: number;
      state: string;
    }[];
    check(
      "open 单行回填 protocol_version=1、revision_no=1",
      openRoot[0]?.protocol_version === 1 &&
        openRoot[0]?.revision_no === 1 &&
        openRoot[0]?.state === "open",
    );

    // 0014 → 0015 增量
    await reset(sql);
    const p = buildPartialDir(14);
    partial = p.dir;
    await migrate(db, { migrationsFolder: partial });
    check("空 schema 只迁到 0014（15 条）", (await countMigrations(sql)) === 15);
    await seedBase(sql);
    await sql`
      insert into public.governance_workflow
        (id, save_id, user_id, source_type, intent_type, title, oracle_text, action_payload, status, revision)
      values ('f5000000-0000-4000-8000-000000000001', ${SAVE}, ${USER}, 'chat', 'oral_edict', '0014行', '旨', '{}'::jsonb, 'approved', 1)
    `;
    const before = JSON.stringify(
      (
        await sql`
          select id, title, status, revision from public.governance_workflow
          where id = 'f5000000-0000-4000-8000-000000000001'
        `
      )[0],
    );
    await migrate(db, { migrationsFolder: fullDrizzleDir });
    check("0014→0015 后 16 条迁移", (await countMigrations(sql)) === 16);
    const after = JSON.stringify(
      (
        await sql`
          select id, title, status, revision from public.governance_workflow
          where id = 'f5000000-0000-4000-8000-000000000001'
        `
      )[0],
    );
    check("0014 旧行核心列不变", before === after);
    const cols = (await sql`
      select protocol_version, source_root_id, revision_no from public.governance_workflow
      where id = 'f5000000-0000-4000-8000-000000000001'
    `) as unknown as { protocol_version: number; source_root_id: string | null; revision_no: number }[];
    check(
      "无来源键行保持 source_root_id=null、protocol_version 默认 1",
      cols[0]!.protocol_version === 1 && cols[0]!.source_root_id === null && cols[0]!.revision_no === 1,
    );
    await migrate(db, { migrationsFolder: fullDrizzleDir });
    check("重复 migrate 幂等（仍 16 条）", (await countMigrations(sql)) === 16);

    // 回滚脚本（独立 schema 片段：在当前连接执行 down）
    await reset(sql);
    await migrate(db, { migrationsFolder: fullDrizzleDir });
    await sql.unsafe(downSql);
    const afterDown = await indexNames(sql, "governance_workflow");
    check(
      "0015_down 恢复 oral/summon 唯一索引",
      afterDown.includes("gov_workflow_oral_decree_unique") &&
        afterDown.includes("gov_workflow_summon_unique"),
    );
    check("0015_down 后 workflow_source_root 不存在", !(await tableExists(sql, "workflow_source_root")));

    const failed = rows.filter((r) => !r.ok);
    console.log(`\n${rows.length - failed.length}/${rows.length} 通过`);
    if (failed.length) process.exitCode = 1;
  } finally {
    if (partial) rmSync(partial, { recursive: true, force: true });
    await sql.end({ timeout: 1 });
  }
}

await main();
