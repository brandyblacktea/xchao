#!/usr/bin/env tsx
/**
 * A⑨ 导演提示：真实 PostgreSQL 并发验证（SPEC §4.9；委员会约束第 2 条）。
 *
 * 验证新表 director_note 的两条并发保证：
 * 1. 原子取用：两个并发 `takeDirectorNote` 只能有一个拿到正文，另一个返回 null；
 * 2. 触发认领：同一 conversation + trigger_seq 的并发 claim 只有一个插入成功。
 *
 * 用**真 PostgreSQL 多连接**，不是 PGlite（PGlite 单连接测不出并发）。
 *
 * 用法：
 *   DATABASE_URL=postgres://xx@127.0.0.1:5432/xchao_a9_director npx tsx scripts/check-director-postgres-concurrency.ts
 *
 * 安全闸：仅本机 host，且库名含 director/a9/t07 或显式 DIRECTOR_PG_ALLOW=1。
 * 退出码：0 全过；1 有失败；未配 DATABASE_URL 显式 SKIP（不算通过）。
 */
import { randomUUID } from "node:crypto";

import { drizzle } from "drizzle-orm/postgres-js";
import postgres from "postgres";
import * as schema from "../src/db/schema";
import {
  claimDirectorTrigger,
  takeDirectorNote,
} from "../src/lib/chat/director-note-store";

const rows: { name: string; ok: boolean; detail: string }[] = [];
function check(name: string, ok: boolean, detail = ""): void {
  rows.push({ name, ok, detail });
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? "  — " + detail : ""}`);
}
function skip(name: string, why: string): void {
  rows.push({ name, ok: true, detail: "SKIP" });
  console.log(`SKIP  ${name}  — ${why}`);
}

const url = process.env.DATABASE_URL ?? "";
if (!url) {
  skip("导演提示真 PG 并发检查", "未配 DATABASE_URL（PGlite 是单连接，验不出并发）");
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
  console.error("FAIL  拒绝对非本机数据库写入并发测试数据。");
  process.exit(1);
}
const dbName = parsed.pathname.replace(/^\//, "");
if (!/director|a9|t07/i.test(dbName) && process.env.DIRECTOR_PG_ALLOW !== "1") {
  console.error(`FAIL  拒绝在库 "${dbName}" 上运行：库名不含 director/a9/t07，且未设 DIRECTOR_PG_ALLOW=1。`);
  process.exit(1);
}

const sql = postgres(url, { max: 1, prepare: false, onnotice: () => {} });
// 单独连接池：脚本结束后能显式关闭；不使用应用缓存的 getDb（否则进程不退出）。
const takeClient = postgres(url, { max: 3, prepare: false, onnotice: () => {} });
const db = drizzle(takeClient, { schema });

async function seedConversation(userId: string, saveId: string, suffix: string): Promise<string> {
  const convId = randomUUID();
  await sql`
    insert into public.save (id, user_id, name, rules_version, version)
    values (${saveId}, ${userId}, ${`导演并发-${suffix}`}, 'test', 1)
  `;
  await sql`
    insert into public.conversation (id, user_id, save_id, kind, character_id, character_name)
    values (${convId}, ${userId}, ${saveId}, 'direct', ${`char-${suffix}`}, '顾惜珠')
  `;
  return convId;
}

async function main(): Promise<void> {
  console.log(`库：${dbName}（本机隔离库，不输出连接串）\n`);
  const userId = randomUUID();
  const saveId = randomUUID();
  // save.user_id 有 FK；先建用户。
  await sql`
    insert into public.app_user (id, email, display_name, role, allowed)
    values (${userId}, ${`director-${userId}@test.invalid`}, '导演并发用户', 'player', false)
  `;
  const convId = await seedConversation(userId, saveId, "原子取用");

  // ── 1. 原子取用：并发两次只有一个拿到 ─────────────────────────────
  const [noteRow] = await sql`
    insert into public.director_note
      (conversation_id, save_id, user_id, note, status, trigger_seq)
    values (${convId}, ${saveId}, ${userId}, '下一轮可以问问户部的账。', 'unused', 1)
    returning id
  `;
  const scope = { conversationId: convId, saveId, userId };

  const [a, b] = await Promise.all([
    takeDirectorNote(db, scope),
    takeDirectorNote(db, scope),
  ]);
  const takenCount = [a, b].filter(Boolean).length;
  check(
    "takeDirectorNote 并发两次：恰好一个拿到提示，另一个 null",
    takenCount === 1,
    `count=${takenCount}, a=${a ? "命中" : "null"}, b=${b ? "命中" : "null"}`,
  );
  const [after] = await sql`
    select status, used_at from public.director_note where id = ${noteRow!.id}
  `;
  check(
    "取用后行被原子标为 used（used_at 非空，正文未丢）",
    after!.status === "used" && after!.used_at !== null,
    `status=${after!.status}, used_at=${after!.used_at ? "set" : "null"}`,
  );
  check("再次取用为 null（不会重复注入）", (await takeDirectorNote(db, scope)) === null);

  // ── 2. 触发认领：同 conversation + trigger_seq 并发只成功一次 ─────
  const claimInput = { conversationId: convId, saveId, userId, triggerSeq: 2 };
  const [c1, c2] = await Promise.all([
    claimDirectorTrigger(db, claimInput),
    claimDirectorTrigger(db, claimInput),
  ]);
  const claimed = [c1, c2].filter(Boolean).length;
  check(
    "claimDirectorTrigger 同 trigger_seq 并发：只有一次认领成功",
    claimed === 1,
    `claimed=${claimed}`,
  );
  const [placeholder] = await sql`
    select status, note, trigger_seq from public.director_note
    where conversation_id = ${convId} and trigger_seq = 2
  `;
  check(
    "占位行是 used/空 note（失败不逐轮重试、不可被注入）",
    placeholder!.status === "used" && placeholder!.note === "",
    `status=${placeholder!.status}, note_len=${String(placeholder!.note).length}`,
  );

  // ── 3. 部分唯一索引：同会话第二条 unused 必须被数据库拒绝 ─────────
  // 先造一条新的 unused（前面那条已 take 成 used），再插第二条。
  await sql`
    insert into public.director_note
      (conversation_id, save_id, user_id, note, status, trigger_seq)
    values (${convId}, ${saveId}, ${userId}, '新的未用提示', 'unused', 4)
  `;
  let secondUnusedCode = "";
  try {
    await sql`
      insert into public.director_note
        (conversation_id, save_id, user_id, note, status, trigger_seq)
      values (${convId}, ${saveId}, ${userId}, '第二条未用提示', 'unused', 3)
    `;
  } catch (err) {
    secondUnusedCode = String((err as { code?: unknown }).code ?? "");
  }
  check(
    "部分唯一索引：同会话第二条 unused 被数据库拒绝（23505）",
    secondUnusedCode === "23505",
    `sqlstate=${secondUnusedCode || "(未报错)"}`,
  );

  const failed = rows.filter((r) => !r.ok);
  console.log(`\n${rows.length - failed.length}/${rows.length} 通过`);
  if (failed.length > 0) {
    console.error(`失败 ${failed.length} 项`);
    process.exitCode = 1;
  }
}

try {
  await main();
} finally {
  await takeClient.end({ timeout: 1 });
  await sql.end({ timeout: 1 });
}
