#!/usr/bin/env tsx
/**
 * T07 第二切片 R6：0011 → 0012 旧数据迁移验证（真 PostgreSQL）。
 *
 * 验的是 0012 只放宽 `governance_workflow.status` 的 CHECK（追加 `'voided'`）这一件事：
 * 1. 在**空 schema** 上只迁到 0011（临时的 drizzle 目录 + 截断 journal）；
 * 2. 按旧结构写入旧数据（app_user / save / save_file / governance_workflow 多状态、
 *    executed_version 行、approved 快照行），逐行记录校验和；
 * 3. 再用**完整** drizzle 目录迁移 0012；
 * 4. 断言：旧数据逐行逐字节不变、voided 可写入、非法状态仍被 CHECK 拒绝、
 *    再迁移一次幂等（无新迁移记录、数据不变）。
 *
 * 用法（只允许本机隔离库）：
 *
 *   DATABASE_URL=postgres://xx@127.0.0.1:5432/xchao_t07_r6 npx tsx scripts/check-t07-migration.ts
 *
 * 安全闸：必须同时满足「本机 host」与「库名含 t07（建议）/ 或显式 T07_MIGRATION_DB=1」。
 * 本脚本会 **drop schema public / drizzle cascade**，所以只允许隔离测试库。
 * 退出码：0 全过；1 有失败；没配 DATABASE_URL 时显式 SKIP 且不算通过。
 * 不打印连接串凭证。
 *
 * 说明（与任务卡文字的一处更正）：journal 的 `idx` 就是迁移序号，0011 的 idx 是 11。
 * 要真的迁到 0011，截断 journal 必须保留 `idx <= 11`；若按字面保留 `idx <= 10`
 * 会停在 0010，`governance_workflow` 表根本不存在，旧数据无从插入。
 */
import { createHash } from "node:crypto";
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
  console.log(`SKIP  ${name}  — ${why}`);
}

// ── 环境闸 ───────────────────────────────────────────────────────────
const url = process.env.DATABASE_URL ?? "";
if (!url) {
  skip("T07 迁移旧数据检查", "未配 DATABASE_URL（本机隔离库；见文件头用法）");
  console.log("\nSKIP：没有跑过，不能算通过。");
  process.exit(0);
}

let parsedUrl: URL;
try {
  parsedUrl = new URL(url);
} catch {
  console.error("FAIL  DATABASE_URL 不是合法 URL，拒绝运行。");
  process.exit(1);
}

const host = parsedUrl.hostname;
const LOCAL_HOSTS = ["localhost", "127.0.0.1", "[::1]", "::1"];
if (!LOCAL_HOSTS.includes(host)) {
  console.error("FAIL  拒绝对非本机数据库做 drop schema 迁移演练。");
  process.exit(1);
}

const dbName = parsedUrl.pathname.replace(/^\//, "");
const explicitAllow = process.env.T07_MIGRATION_DB === "1";
if (!/t07/i.test(dbName) && !explicitAllow) {
  console.error(
    `FAIL  拒绝在库 "${dbName}" 上运行：库名不含 t07，且未显式设置 T07_MIGRATION_DB=1。`,
  );
  process.exit(1);
}

const scriptDir = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(scriptDir, "..");
const fullDrizzleDir = path.join(repoRoot, "drizzle");

/** 迁移到 0011 用的临时 drizzle 目录：只保留 0000..0011 的 sql 与截断 journal。 */
function buildPartialDrizzleDir(): string {
  const dir = mkdtempSync(path.join(tmpdir(), "xchao-t07-mig-"));
  mkdirSync(path.join(dir, "meta"), { recursive: true });
  const journalRaw = readFileSync(path.join(fullDrizzleDir, "meta", "_journal.json"), "utf8");
  const journal = JSON.parse(journalRaw) as {
    version: string;
    dialect: string;
    entries: { idx: number; tag: string; when: number; breakpoints?: boolean }[];
  };
  // idx 即迁移序号：保留 idx <= 11 才能迁到 0011（见文件头更正说明）。
  const kept = journal.entries.filter((e) => e.idx <= 11);
  if (kept.length !== 12) {
    throw new Error(`预期 0000..0011 共 12 条迁移，实际 ${kept.length} 条`);
  }
  for (const entry of kept) {
    copyFileSync(path.join(fullDrizzleDir, `${entry.tag}.sql`), path.join(dir, `${entry.tag}.sql`));
  }
  writeFileSync(
    path.join(dir, "meta", "_journal.json"),
    JSON.stringify({ version: journal.version, dialect: journal.dialect, entries: kept }, null, 2),
    "utf8",
  );
  return dir;
}

// ── 校验和工具 ───────────────────────────────────────────────────────
type RawSql = ReturnType<typeof postgres>;
interface RowChecksum {
  key: string;
  hash: string;
}
interface TableChecksum {
  count: number;
  digest: string;
  rows: RowChecksum[];
}

/**
 * 逐行校验和：`md5(整行::text)`。
 * 用数据库自己的行文本表示，避免脚本里 JS 类型转换（timestamptz / bigint / jsonb）
 * 引入与迁移无关的漂移；比较的是「同一库里迁移前后」的同一行。
 */
async function tableChecksum(
  sql: RawSql,
  table: string,
  keyExpr: string,
  rowExpr = "t",
): Promise<TableChecksum> {
  const countRows = (await sql.unsafe(
    `select count(*)::int as n from public.${table}`,
  )) as unknown as { n: number }[];
  const rows = (await sql.unsafe(
    `select ${keyExpr} as k, md5((${rowExpr})::text) as h from public.${table} t order by 1`,
  )) as unknown as { k: string; h: string }[];
  const lines = rows.map((r) => `${r.k}:${r.h}`);
  return {
    count: Number(countRows[0]!.n),
    digest: createHash("sha256").update(lines.join("\n")).digest("hex"),
    rows: rows.map((r) => ({ key: r.k, hash: r.h })),
  };
}

const TABLES: { table: string; keyExpr: string; rowExpr?: string }[] = [
  { table: "app_user", keyExpr: "t.id::text" },
  { table: "save", keyExpr: "t.id::text" },
  { table: "save_file", keyExpr: "t.save_id::text || '/' || t.path" },
  {
    table: "governance_workflow",
    keyExpr: "t.id::text",
    // 0014 新增 conversation_id/summon_no/context_fingerprint/source_mode；
    // 旧数据校验只比 0011 已有的旧列（新列由默认值补，不应算“旧数据被改”）。
    rowExpr:
      "row(t.id,t.save_id,t.user_id,t.source_type,t.source_message_id,t.intent_type,t.title,t.oracle_text,t.action_payload,t.status,t.revision,t.approved_payload_fp,t.approved_org_revision,t.approved_by,t.executed_version,t.executed_ledger_key,t.created_at,t.updated_at)",
  },
];

async function snapshotAll(sql: RawSql): Promise<Record<string, TableChecksum>> {
  const out: Record<string, TableChecksum> = {};
  for (const { table, keyExpr, rowExpr } of TABLES) {
    out[table] = await tableChecksum(sql, table, keyExpr, rowExpr);
  }
  return out;
}

function sameTable(a: TableChecksum, b: TableChecksum): boolean {
  return a.digest === b.digest && a.count === b.count;
}

function diffKeys(before: TableChecksum, after: TableChecksum): string[] {
  const b = new Map(before.rows.map((r) => [r.key, r.hash]));
  const out: string[] = [];
  for (const r of after.rows) if (b.get(r.key) !== r.hash) out.push(r.key);
  for (const r of before.rows) if (!after.rows.some((x) => x.key === r.key)) out.push(`-${r.key}`);
  return out;
}

async function migrationCount(sql: RawSql): Promise<number> {
  const rs = (await sql.unsafe(
    `select count(*)::int as n from drizzle.__drizzle_migrations`,
  )) as unknown as { n: number }[];
  return Number(rs[0]!.n);
}

function pgErrorCode(err: unknown): string {
  if (typeof err === "object" && err !== null && "code" in err) return String((err as { code: unknown }).code);
  return "";
}

// ── 旧数据（固定 UUID，便于逐行核对）─────────────────────────────────
const USER_A = "a0000000-0000-4000-8000-000000000001";
const USER_B = "a0000000-0000-4000-8000-000000000002";
const SAVE_1 = "b0000000-0000-4000-8000-000000000001";
const SAVE_2 = "b0000000-0000-4000-8000-000000000002";

const WF = {
  draft: "c0000000-0000-4000-8000-000000000001",
  awaiting: "c0000000-0000-4000-8000-000000000002",
  approvedExecuted: "c0000000-0000-4000-8000-000000000003",
  approvedNotExecuted: "c0000000-0000-4000-8000-000000000004",
  rejected: "c0000000-0000-4000-8000-000000000005",
  withdrawn: "c0000000-0000-4000-8000-000000000006",
  executedV1: "c0000000-0000-4000-8000-000000000007",
};

function sha256Hex(buf: Buffer): string {
  return createHash("sha256").update(buf).digest("hex");
}

const wordPayload = JSON.stringify({
  argv: ["act", "--type", "赏赐", "--target", "边军", "--amount", "100"],
});

/** 在 0011 结构上插入旧数据；返回用于后续校验的固定键。 */
async function insertLegacyData(sql: RawSql): Promise<void> {
  await sql`
    insert into public.app_user (id, email, display_name, role, allowed, created_at)
    values
      (${USER_A}, 'legacy-a@test.invalid', '旧用户甲', 'player', false, '2026-10-20T00:00:00Z'::timestamptz),
      (${USER_B}, 'legacy-b@test.invalid', '旧用户乙', 'admin', true, '2026-10-20T00:00:01Z'::timestamptz)
  `;

  await sql`
    insert into public.save
      (id, user_id, name, rules_version, version, auto_on, last_kind, llm_budget_usd, archived, created_at, updated_at)
    values
      (${SAVE_1}, ${USER_A}, '旧档一', 'dev', 3, true, 'act', '0.2000', false,
       '2026-10-20T01:00:00Z'::timestamptz, '2026-10-20T01:00:00Z'::timestamptz),
      (${SAVE_2}, ${USER_B}, '旧档二', 'dev', 0, false, null, '0.2000', true,
       '2026-10-20T01:00:01Z'::timestamptz, '2026-10-20T01:00:01Z'::timestamptz)
  `;

  const worldBuf = Buffer.from(
    JSON.stringify({ turn: 3, date: "1522-03-01", roster: [{ name: "沈清漪", post: "首辅·内阁" }] }),
    "utf8",
  );
  const logBuf = Buffer.from("# 起居注\n\n- R3 1522-03-01｜旧档行\n", "utf8");
  const backupBuf = Buffer.from(JSON.stringify({ turn: 2, date: "1522-02-01" }), "utf8");
  const files: { saveId: string; filePath: string; buf: Buffer }[] = [
    { saveId: SAVE_1, filePath: "world.json", buf: worldBuf },
    { saveId: SAVE_1, filePath: "log.md", buf: logBuf },
    { saveId: SAVE_1, filePath: "backups/world-20261020010000000000-t0002.json", buf: backupBuf },
  ];
  for (const f of files) {
    await sql`
      insert into public.save_file (save_id, path, content, size, sha256, updated_at)
      values (${f.saveId}, ${f.filePath}, ${f.buf}, ${f.buf.length}, ${sha256Hex(f.buf)},
              '2026-10-20T02:00:00Z'::timestamptz)
    `;
  }

  // 多状态旧行：draft / awaiting_review / approved（已执行、未执行）/ rejected / withdrawn，
  // 其中两行带 executed_version（0011 已有该列，0012 不触碰）。
  const wfRows: {
    id: string;
    saveId: string;
    userId: string;
    status: string;
    revision: number;
    title: string;
    executedVersion: number | null;
    executedLedgerKey: string | null;
    approved: boolean;
  }[] = [
    { id: WF.draft, saveId: SAVE_1, userId: USER_A, status: "draft", revision: 1, title: "旧草稿", executedVersion: null, executedLedgerKey: null, approved: false },
    { id: WF.awaiting, saveId: SAVE_1, userId: USER_A, status: "awaiting_review", revision: 2, title: "旧待御览", executedVersion: null, executedLedgerKey: null, approved: false },
    { id: WF.approvedExecuted, saveId: SAVE_1, userId: USER_A, status: "approved", revision: 3, title: "旧已批准已执行", executedVersion: 2, executedLedgerKey: `undo:${SAVE_1}:2`, approved: true },
    { id: WF.approvedNotExecuted, saveId: SAVE_1, userId: USER_A, status: "approved", revision: 2, title: "旧已批准未执行", executedVersion: null, executedLedgerKey: null, approved: true },
    { id: WF.rejected, saveId: SAVE_1, userId: USER_A, status: "rejected", revision: 2, title: "旧已驳回", executedVersion: null, executedLedgerKey: null, approved: false },
    { id: WF.withdrawn, saveId: SAVE_2, userId: USER_B, status: "withdrawn", revision: 4, title: "旧已撤回", executedVersion: null, executedLedgerKey: null, approved: false },
    { id: WF.executedV1, saveId: SAVE_2, userId: USER_B, status: "approved", revision: 1, title: "旧已执行版本一", executedVersion: 1, executedLedgerKey: `undo:${SAVE_2}:1`, approved: true },
  ];

  for (const row of wfRows) {
    const approvedFp = row.approved
      ? sha256Hex(Buffer.from(`${row.id}:${wordPayload}`, "utf8"))
      : null;
    await sql`
      insert into public.governance_workflow
        (id, save_id, user_id, source_type, intent_type, title, oracle_text, action_payload,
         status, revision, approved_payload_fp, approved_org_revision, approved_by,
         executed_version, executed_ledger_key, created_at, updated_at)
      values
        (${row.id}, ${row.saveId}, ${row.userId}, 'chat', 'oral_edict', ${row.title}, '旧口谕正文',
         ${wordPayload}::jsonb, ${row.status}, ${row.revision}, ${approvedFp},
         ${row.approved ? 0 : null}, ${row.approved ? "emperor" : null},
         ${row.executedVersion}, ${row.executedLedgerKey},
         '2026-10-20T03:00:00Z'::timestamptz, '2026-10-20T03:00:00Z'::timestamptz)
    `;
  }
}

async function main(): Promise<void> {
  console.log(`库：${dbName}（本机隔离库，不输出连接串）\n`);

  // onnotice 静音：drop schema ... cascade 会打大量 NOTICE，噪音会淹没 PASS/FAIL 行。
  const sql = postgres(url, { max: 1, prepare: false, onnotice: () => {} });
  const db = drizzle(sql);
  let partialDir: string | null = null;

  try {
    // ── 0. 空 schema（连 drizzle 迁移记录一起清掉，否则 migrator 会认为已迁移而跳过）
    await sql.unsafe(`drop schema if exists drizzle cascade`);
    await sql.unsafe(`drop schema if exists public cascade`);
    await sql.unsafe(`create schema public`);

    // ── 1. 只迁到 0011
    partialDir = buildPartialDrizzleDir();
    await migrate(db, { migrationsFolder: partialDir });
    const afterPartial = await migrationCount(sql);
    check("空 schema 上只迁到 0011（12 条迁移记录）", afterPartial === 12, `migrations=${afterPartial}`);

    const wfTable = (await sql.unsafe(
      `select count(*)::int as n from information_schema.tables
       where table_schema = 'public' and table_name = 'governance_workflow'`,
    )) as unknown as { n: number }[];
    check("0011 后 governance_workflow 表已存在", Number(wfTable[0]!.n) === 1);

    // ── 2. 旧数据（0011 结构）
    await insertLegacyData(sql);
    check(
      "旧数据插入成功（app_user 2 / save 2 / save_file 3 / governance_workflow 7）",
      true,
    );

    // 证明此刻确实停在 0011：voided 尚不被 status CHECK 接受。
    let voidedAt0011Code = "";
    try {
      await sql`
        insert into public.governance_workflow
          (id, save_id, user_id, source_type, intent_type, title, oracle_text, action_payload, status, revision)
        values
          ('d0000000-0000-4000-8000-000000000001', ${SAVE_1}, ${USER_A}, 'chat', 'oral_edict',
           '0011 阶段的 voided 尝试', '正文', '{}'::jsonb, 'voided', 1)
      `;
    } catch (err) {
      voidedAt0011Code = pgErrorCode(err);
    }
    check(
      "0011 阶段 voided 被 status CHECK 拒绝（证明迁移确实停在 0011）",
      voidedAt0011Code === "23514",
      `sqlstate=${voidedAt0011Code || "(未报错)"}`,
    );

    const before = await snapshotAll(sql);
    for (const { table } of TABLES) {
      const t = before[table]!;
      console.log(`  · 迁移前 ${table}: ${t.count} 行, 校验和 ${t.digest.slice(0, 16)}…`);
      for (const r of t.rows) console.log(`      ${r.key}  md5=${r.hash}`);
    }

    // ── 3. 完整 drizzle 迁移到 0012
    await migrate(db, { migrationsFolder: fullDrizzleDir });
    const afterFull = await migrationCount(sql);
    check(
      "完整 drizzle 迁移后新增 3 条记录（0011 → 0014，共 15 条）",
      afterFull === 15,
      `migrations=${afterFull}`,
    );

    const checkDef = (await sql.unsafe(
      `select pg_get_constraintdef(c.oid) as def
       from pg_constraint c
       join pg_class t on t.oid = c.conrelid
       where t.relname = 'governance_workflow' and c.conname = 'gov_workflow_status_check'`,
    )) as unknown as { def: string }[];
    const statusDef = checkDef[0]?.def ?? "";
    check(
      "0012 后 gov_workflow_status_check 允许 voided 且保留旧 5 态",
      statusDef.includes("voided") &&
        ["draft", "awaiting_review", "approved", "rejected", "withdrawn"].every((s) =>
          statusDef.includes(s),
        ),
      `def=${statusDef}`,
    );

    // ── 4. 旧数据逐行不变
    const after = await snapshotAll(sql);
    for (const { table } of TABLES) {
      const b = before[table]!;
      const a = after[table]!;
      const same = sameTable(b, a);
      const detail = same
        ? `${a.count} 行逐行一致`
        : `差异行：${diffKeys(b, a).join(", ") || "(行数变化)"}`;
      check(`0011 → 0012 后 ${table} 旧数据逐行逐字节不变`, same, detail);
    }

    const executedRows = (await sql.unsafe(
      `select count(*)::int as n from public.governance_workflow where executed_version is not null`,
    )) as unknown as { n: number }[];
    check(
      "旧 executed_version 行原样保留（2 行）",
      Number(executedRows[0]!.n) === 2,
      `executed_version 行数=${executedRows[0]!.n}`,
    );

    // ── 5. voided 可写入（0012 的核心放行）
    const voidedUpdate = await sql`
      update public.governance_workflow
      set status = 'voided', updated_at = now()
      where id = ${WF.approvedExecuted}
    `;
    const [afterVoid] = await sql`
      select status, executed_version from public.governance_workflow where id = ${WF.approvedExecuted}
    `;
    check(
      "0012 后旧行可写入 voided，且 executed_version 不被改写",
      Number(voidedUpdate.count) === 1 &&
        afterVoid?.status === "voided" &&
        Number(afterVoid?.executed_version) === 2,
      `updated=${voidedUpdate.count}, status=${afterVoid?.status}, executed_version=${afterVoid?.executed_version}`,
    );

    await sql`
      insert into public.governance_workflow
        (id, save_id, user_id, source_type, intent_type, title, oracle_text, action_payload, status, revision)
      values
        ('d0000000-0000-4000-8000-000000000002', ${SAVE_1}, ${USER_A}, 'chat', 'oral_edict',
         '迁移后新增作废行', '正文', '{}'::jsonb, 'voided', 1)
    `;
    const [newVoided] = await sql`
      select status from public.governance_workflow where id = 'd0000000-0000-4000-8000-000000000002'
    `;
    check("0012 后可新增 voided 行", newVoided?.status === "voided", `status=${newVoided?.status}`);

    // ── 6. 非法状态仍被 CHECK 拒绝（放行不是放开）
    let badUpdateCode = "";
    try {
      await sql`update public.governance_workflow set status = 'executed' where id = ${WF.draft}`;
    } catch (err) {
      badUpdateCode = pgErrorCode(err);
    }
    let badInsertCode = "";
    try {
      await sql`
        insert into public.governance_workflow
          (id, save_id, user_id, source_type, intent_type, title, oracle_text, action_payload, status, revision)
        values
          ('d0000000-0000-4000-8000-000000000003', ${SAVE_1}, ${USER_A}, 'chat', 'oral_edict',
           '非法状态行', '正文', '{}'::jsonb, 'executed', 1)
      `;
    } catch (err) {
      badInsertCode = pgErrorCode(err);
    }
    check(
      "0012 后非法状态仍被 CHECK 拒绝（UPDATE）",
      badUpdateCode === "23514",
      `update sqlstate=${badUpdateCode || "(未报错)"}`,
    );
    check(
      "0012 后非法状态仍被 CHECK 拒绝（INSERT）",
      badInsertCode === "23514",
      `insert sqlstate=${badInsertCode || "(未报错)"}`,
    );

    // ── 7. 重复迁移幂等
    const beforeRerun = await snapshotAll(sql);
    const countBeforeRerun = await migrationCount(sql);
    await migrate(db, { migrationsFolder: fullDrizzleDir });
    const countAfterRerun = await migrationCount(sql);
    const afterRerun = await snapshotAll(sql);
    check(
      "重复 migrate 幂等：不新增迁移记录",
      countAfterRerun === countBeforeRerun,
      `before=${countBeforeRerun}, after=${countAfterRerun}`,
    );
    check(
      "重复 migrate 幂等：数据逐行不变（含本轮有意写入的 voided 行）",
      TABLES.every(({ table }) => sameTable(beforeRerun[table]!, afterRerun[table]!)),
    );
  } finally {
    if (partialDir) rmSync(partialDir, { recursive: true, force: true });
    await sql.end({ timeout: 10 });
  }
}

let thrown: unknown = null;
try {
  await main();
} catch (err) {
  thrown = err;
  check(
    "迁移演练未抛异常",
    false,
    err instanceof Error ? `${err.name}: ${err.message}` : String(err),
  );
}

const failed = rows.filter((r) => !r.ok);
console.log("");
console.log(`${rows.length - failed.length}/${rows.length} 通过${failed.length ? `，${failed.length} 未过` : ""}`);
if (thrown) console.error(thrown instanceof Error ? thrown.stack ?? thrown.message : String(thrown));
process.exit(failed.length === 0 ? 0 : 1);
