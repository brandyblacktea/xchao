#!/usr/bin/env tsx
/**
 * A⑨ 导演提示迁移验证（真实 PostgreSQL）。
 *
 * 验两件事：
 * 1. **空库**直接迁移到 0013：director_note 表、部分唯一索引、user_chat_setting
 *    新列与默认值、级联删除、每会话最多一条 unused 均由数据库保证；
 * 2. **已有 0012 库**只迁移 0012 → 0013：旧数据（app_user/save/conversation/
 *    message/user_chat_setting 旧列）逐列不变，新列取默认 true/8，迁移可重复执行。
 *
 * 用法：
 *   DATABASE_URL=postgres://xx@127.0.0.1:5432/xchao_director_mig npx tsx scripts/check-director-migration.ts
 *
 * 安全闸：仅本机 host，且库名含 director/migrate/a9 或显式 DIRECTOR_MIGRATION_DB=1。
 * 会 drop public/drizzle schema，只允许隔离库。未配 DATABASE_URL 时显式 SKIP。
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
function skip(name: string, why: string): void {
  rows.push({ name, ok: true, detail: "SKIP" });
  console.log(`SKIP  ${name}  —  ${why}`);
}

const url = process.env.DATABASE_URL ?? "";
if (!url) {
  skip("导演提示迁移检查", "未配 DATABASE_URL（本机隔离库；见文件头用法）");
  console.log("\nSKIP：没有跑过，不能算通过。");
  process.exit(0);
}

let parsed: URL;
try {
  parsed = new URL(url);
} catch {
  console.error("FAIL  DATABASE_URL 不是合法 URL，拒绝运行。");
  process.exit(1);
}
const LOCAL_HOSTS = ["localhost", "127.0.0.1", "[::1]", "::1"];
if (!LOCAL_HOSTS.includes(parsed.hostname)) {
  console.error("FAIL  拒绝对非本机数据库做迁移演练。");
  process.exit(1);
}
const dbName = parsed.pathname.replace(/^\//, "");
if (!/director|migrate|a9/i.test(dbName) && process.env.DIRECTOR_MIGRATION_DB !== "1") {
  console.error(`FAIL  拒绝在库 "${dbName}" 上运行：库名不含 director/migrate/a9，且未设 DIRECTOR_MIGRATION_DB=1。`);
  process.exit(1);
}

const scriptDir = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(scriptDir, "..");
const fullDrizzleDir = path.join(repoRoot, "drizzle");
type RawSql = ReturnType<typeof postgres>;

/** 只保留 0000..0012（idx<=12）的临时 drizzle 目录。 */
function build0012Dir(): string {
  const dir = mkdtempSync(path.join(tmpdir(), "xchao-director-mig-"));
  mkdirSync(path.join(dir, "meta"), { recursive: true });
  const journal = JSON.parse(
    readFileSync(path.join(fullDrizzleDir, "meta", "_journal.json"), "utf8"),
  ) as { version: string; dialect: string; entries: { idx: number; tag: string }[] };
  const kept = journal.entries.filter((e) => e.idx <= 12);
  if (kept.length !== 13) throw new Error(`预期 0000..0012 共 13 条迁移，实际 ${kept.length}`);
  for (const entry of kept) {
    copyFileSync(
      path.join(fullDrizzleDir, `${entry.tag}.sql`),
      path.join(dir, `${entry.tag}.sql`),
    );
  }
  writeFileSync(
    path.join(dir, "meta", "_journal.json"),
    JSON.stringify({ version: journal.version, dialect: journal.dialect, entries: kept }, null, 2),
    "utf8",
  );
  return dir;
}

async function resetSchema(sql: RawSql): Promise<void> {
  await sql.unsafe(`drop schema if exists drizzle cascade`);
  await sql.unsafe(`drop schema if exists public cascade`);
  await sql.unsafe(`create schema public`);
}

async function migrationCount(sql: RawSql): Promise<number> {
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

const USER_ID = "a9000000-0000-4000-8000-000000000001";
const SAVE_ID = "b9000000-0000-4000-8000-000000000001";
const CONV_ID = "c9000000-0000-4000-8000-000000000001";
const MSG_ID = "d9000000-0000-4000-8000-000000000001";

async function insertLegacyRows(sql: RawSql): Promise<void> {
  await sql`
    insert into public.app_user (id, email, display_name, role, allowed)
    values (${USER_ID}, 'a9-legacy@test.invalid', '旧用户', 'player', false)
  `;
  await sql`
    insert into public.save (id, user_id, name, rules_version, version)
    values (${SAVE_ID}, ${USER_ID}, '旧档-导演迁移', 'test', 2)
  `;
  await sql`
    insert into public.user_chat_setting (user_id, length, history_limit, tone)
    values (${USER_ID}, '详尽', 40, '多变')
  `;
  await sql`
    insert into public.conversation (id, user_id, save_id, kind, character_id, character_name)
    values (${CONV_ID}, ${USER_ID}, ${SAVE_ID}, 'direct', 'char-legacy', '顾惜珠')
  `;
  await sql`
    insert into public.message
      (id, conversation_id, user_id, save_id, role, body, seq, summon_no, round_no, idempotency_key, status)
    values (${MSG_ID}, ${CONV_ID}, ${USER_ID}, ${SAVE_ID}, 'player', '旧消息', 1, 1, 1, 'legacy-key', 'done')
  `;
}

async function snapshotLegacy(sql: RawSql): Promise<string> {
  const user = await sql`select id, email, display_name, role, allowed from public.app_user where id=${USER_ID}`;
  const save = await sql`select id, user_id, name, rules_version, version from public.save where id=${SAVE_ID}`;
  const setting = await sql`select user_id, length, history_limit, tone from public.user_chat_setting where user_id=${USER_ID}`;
  const conv = await sql`select id, user_id, save_id, kind, character_id, character_name from public.conversation where id=${CONV_ID}`;
  const msg = await sql`select id, conversation_id, role, body, seq, status from public.message where id=${MSG_ID}`;
  return JSON.stringify({ user, save, setting, conv, msg });
}

async function main(): Promise<void> {
  console.log(`库：${dbName}（本机隔离库，不输出连接串）\n`);
  const sql = postgres(url, { max: 1, prepare: false, onnotice: () => {} });
  const db = drizzle(sql);
  let partialDir: string | null = null;
  try {
    // ── 1. 空库直接迁到 0013 ───────────────────────────────────────
    await resetSchema(sql);
    await migrate(db, { migrationsFolder: fullDrizzleDir });
    const emptyCount = await migrationCount(sql);
    check("空库完整迁移到最新（0014，共 15 条迁移记录）", emptyCount === 15, `migrations=${emptyCount}`);
    check("空库迁移后 director_note 表存在", await tableExists(sql, "director_note"));

    await sql`
      insert into public.app_user (id, email, display_name, role, allowed)
      values (${USER_ID}, 'a9-empty@test.invalid', '空库用户', 'player', false)
    `;
    const emptySetting = (await sql`
      insert into public.user_chat_setting (user_id) values (${USER_ID})
      returning director_enabled, director_every_n
    `) as unknown as { director_enabled: boolean; director_every_n: number }[];
    check(
      "user_chat_setting 新列默认 true/8",
      emptySetting[0]!.director_enabled === true && emptySetting[0]!.director_every_n === 8,
      `enabled=${emptySetting[0]!.director_enabled}, everyN=${emptySetting[0]!.director_every_n}`,
    );

    let badEveryN = "";
    try {
      await sql`
        update public.user_chat_setting set director_every_n = 3 where user_id = ${USER_ID}
      `;
    } catch (err) {
      badEveryN = String((err as { code?: unknown }).code ?? "");
    }
    check("user_chat_setting.director_every_n CHECK 拒绝 3", badEveryN === "23514", `sqlstate=${badEveryN}`);

    const idx = (await sql.unsafe(
      `select indexdef from pg_indexes where schemaname='public' and tablename='director_note'`,
    )) as unknown as { indexdef: string }[];
    const defs = idx.map((r) => r.indexdef).join("\n");
    check(
      "部分唯一索引仅约束 status='unused' 且每会话一条",
      defs.includes("director_note_one_unused_per_conversation") && defs.includes("status = 'unused'"),
    );

    await sql`
      insert into public.save (id, user_id, name, rules_version, version)
      values (${SAVE_ID}, ${USER_ID}, '空库导演档', 'test', 1)
    `;
    await sql`
      insert into public.conversation (id, user_id, save_id, kind, character_id, character_name)
      values (${CONV_ID}, ${USER_ID}, ${SAVE_ID}, 'direct', 'char-empty', '顾惜珠')
    `;
    await sql`
      insert into public.director_note (conversation_id, save_id, user_id, note, status, trigger_seq)
      values (${CONV_ID}, ${SAVE_ID}, ${USER_ID}, '第一条提示', 'unused', 1)
    `;
    let secondUnused = "";
    try {
      await sql`
        insert into public.director_note (conversation_id, save_id, user_id, note, status, trigger_seq)
        values (${CONV_ID}, ${SAVE_ID}, ${USER_ID}, '第二条提示', 'unused', 2)
      `;
    } catch (err) {
      secondUnused = String((err as { code?: unknown }).code ?? "");
    }
    check("空库：同会话第二条 unused 被部分唯一索引拒绝", secondUnused === "23505", `sqlstate=${secondUnused}`);

    await sql`delete from public.conversation where id=${CONV_ID}`;
    const notesLeft = (await sql`
      select count(*)::int as n from public.director_note where conversation_id=${CONV_ID}
    `) as unknown as { n: number }[];
    check("空库：删除 conversation 级联删除 director_note", Number(notesLeft[0]!.n) === 0, `left=${notesLeft[0]!.n}`);

    // ── 2. 已有 0012 库迁移到 0013 ─────────────────────────────────
    await resetSchema(sql);
    partialDir = build0012Dir();
    await migrate(db, { migrationsFolder: partialDir });
    check("空 schema 上只迁到 0012（13 条记录）", (await migrationCount(sql)) === 13, `migrations=${await migrationCount(sql)}`);
    check("0012 阶段还没有 director_note 表", !(await tableExists(sql, "director_note")));

    await insertLegacyRows(sql);
    const before = await snapshotLegacy(sql);
    await migrate(db, { migrationsFolder: fullDrizzleDir });
    check("完整迁移后新增 2 条记录（0012 → 0014，共 15 条）", (await migrationCount(sql)) === 15, `migrations=${await migrationCount(sql)}`);
    const after = await snapshotLegacy(sql);
    check("0012 旧数据（旧列）逐列不变", before === after, before === after ? "一致" : "有差异");

    const upgraded = (await sql`
      select director_enabled, director_every_n from public.user_chat_setting where user_id=${USER_ID}
    `) as unknown as { director_enabled: boolean; director_every_n: number }[];
    check(
      "已存在 0012 设置行迁移后取新列默认 true/8，旧值保留",
      upgraded[0]!.director_enabled === true && upgraded[0]!.director_every_n === 8,
      `enabled=${upgraded[0]!.director_enabled}, everyN=${upgraded[0]!.director_every_n}`,
    );

    await migrate(db, { migrationsFolder: fullDrizzleDir });
    check("重复 migrate 幂等：迁移记录仍 15 条", (await migrationCount(sql)) === 15, `migrations=${await migrationCount(sql)}`);

    const failed = rows.filter((r) => !r.ok);
    console.log(`\n${rows.length - failed.length}/${rows.length} 通过`);
    if (failed.length > 0) {
      console.error(`失败 ${failed.length} 项`);
      process.exitCode = 1;
    }
  } finally {
    if (partialDir) rmSync(partialDir, { recursive: true, force: true });
    await sql.end({ timeout: 1 });
  }
}

await main();
