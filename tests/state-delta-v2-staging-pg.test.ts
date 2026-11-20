import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import path from "node:path";

import { and, eq } from "drizzle-orm";
import { drizzle } from "drizzle-orm/postgres-js";
import postgres, { type Sql } from "postgres";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import * as schema from "@/db/schema";
import {
  advanceStateDeltaV2Generation,
  cleanExpiredStateDeltaV2Staging,
  createStateDeltaV2Session,
  completeReadOnlyStateDeltaV2Session,
  markStateDeltaV2AttemptFailed,
  readStateDeltaV2Session,
  writeStateDeltaV2Chunk,
  writeStateDeltaV2FileManifest,
} from "@/engine-client/v2/staging";
import { sha256Hex, STATE_DELTA_V2_LIMITS } from "@/engine-client/v2/protocol";

const DATABASE_URL = process.env.TEST_DATABASE_URL;
const LOOPBACK_DATABASE_URL = DATABASE_URL && (() => {
  const parsed = new URL(DATABASE_URL);
  const database = parsed.pathname.replace(/^\//, "");
  if (!(["127.0.0.1", "localhost", "::1"].includes(parsed.hostname)) || !/(^|_)test($|_)/i.test(database)) {
    throw new Error("state_delta_v2 真 PG 测试只允许连接本机隔离测试库");
  }
  return DATABASE_URL;
})();

const PG描述 = LOOPBACK_DATABASE_URL ? describe : describe.skip;

let admin: Sql | undefined;
let scoped: Sql | undefined;
let db: ReturnType<typeof drizzle<typeof schema>> | undefined;
let userIds: string[] = [];
let saveIds: string[] = [];

function 要求PG(): { sql: Sql; orm: NonNullable<typeof db> } {
  if (!scoped || !db) throw new Error("本地隔离 PostgreSQL 尚未就绪");
  return { sql: scoped, orm: db };
}

function 拆分SQL(source: string): string[] {
  return source.split(/-->\s*statement-breakpoint/).map((part) => part.trim()).filter(Boolean);
}

function 打包目录(files: Record<string, Buffer>): Buffer {
  const paths = Object.keys(files).sort((a, b) => Buffer.compare(Buffer.from(a), Buffer.from(b)));
  const count = Buffer.alloc(4);
  count.writeUInt32BE(paths.length);
  const parts: Buffer<ArrayBufferLike>[] = [Buffer.from("XCHAO_V2"), count];
  for (const path of paths) {
    const pathBytes = Buffer.from(path, "utf8");
    const pathLength = Buffer.alloc(4);
    pathLength.writeUInt32BE(pathBytes.length);
    const dataLength = Buffer.alloc(8);
    dataLength.writeBigUInt64BE(BigInt(files[path]!.length));
    parts.push(pathLength, pathBytes, dataLength, files[path]!);
  }
  return Buffer.concat(parts);
}

async function 执行迁移(source: string): Promise<void> {
  const { sql: client } = 要求PG();
  for (const statement of 拆分SQL(source)) await client.unsafe(statement);
}

async function 建测试身份(client: Sql): Promise<{ userId: string; saveId: string }> {
  const userId = randomUUID();
  const saveId = randomUUID();
  await client.unsafe(
    "insert into public.app_user (id,email,role,allowed) values ($1,$2,'player',true)",
    [userId, `state-delta-v2-${userId}@example.test`],
  );
  await client.unsafe(
    "insert into public.save (id,user_id,name,rules_version) values ($1,$2,'state delta v2 测试档','v1.5-j1-aa0f6fa')",
    [saveId, userId],
  );
  userIds.push(userId);
  saveIds.push(saveId);
  return { userId, saveId };
}

function 新会话输入(owner: { userId: string; saveId: string }, overrides: Partial<Parameters<typeof createStateDeltaV2Session>[1]> = {}) {
  return {
    userId: owner.userId,
    saveId: owner.saveId,
    requestKey: randomUUID(),
    artifactId: "v1.5-j1-aa0f6fa",
    sealedVersion: "0",
    metadata: { selector: "现行传输目录" },
    ...overrides,
  };
}

async function 锁行并等待(table: "state_delta_v2_quota" | "state_delta_v2_session", id?: string) {
  const { sql: client } = 要求PG();
  if (table === "state_delta_v2_quota") {
    await client.unsafe("insert into state_delta_v2_quota (id) values (1) on conflict (id) do nothing");
  }
  let 已持锁!: () => void;
  let 放锁!: () => void;
  const 持锁完成 = new Promise<void>((resolve) => { 已持锁 = resolve; });
  const 解锁许可 = new Promise<void>((resolve) => { 放锁 = resolve; });
  const 持锁任务 = client.begin(async (tx) => {
    if (table === "state_delta_v2_quota") await tx`select id from state_delta_v2_quota where id = 1 for update`;
    else await tx`select id from state_delta_v2_session where id = ${id!}::uuid for update`;
    已持锁();
    await 解锁许可;
  });
  await 持锁完成;
  return { 放锁, 持锁任务 };
}

async function 等待真实PG锁等待(timeoutMs = 2_000): Promise<void> {
  const { sql: client } = 要求PG();
  const started = Date.now();
  let last: unknown;
  while (Date.now() - started < timeoutMs) {
    const rows = await client<{ pid: number; state: string; wait_event_type: string | null; query: string }[]>`
      select pid, state, wait_event_type, query from pg_stat_activity
      where datname = current_database() and pid <> pg_backend_pid()
    `;
    last = rows;
    if (rows.some((row) => row.wait_event_type === "Lock")) return;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  throw new Error(`未在第二条 PostgreSQL 连接观察到真实 Lock 等待：${JSON.stringify(last)}`);
}

async function 查询配额() {
  const { sql: client } = 要求PG();
  const rows = await client<{ reserved_bytes: string; row_count: number }[]>`
    select reserved_bytes::text, row_count from state_delta_v2_quota where id = 1
  `;
  return { bytes: Number(rows[0]?.reserved_bytes ?? 0), rows: Number(rows[0]?.row_count ?? 0) };
}

PG描述("state_delta_v2 隔离 PostgreSQL 暂存", () => {
  let owner: { userId: string; saveId: string };

  beforeAll(async () => {
    const url = LOOPBACK_DATABASE_URL;
    if (!url) throw new Error("必须设置 TEST_DATABASE_URL 指向本机隔离测试库");
    admin = postgres(url, { max: 1, prepare: false });
    scoped = postgres(url, {
      max: 12,
      prepare: false,
    });
    db = drizzle(scoped, { schema });
    await 执行迁移(readFileSync(path.join(process.cwd(), "drizzle/0019_down.sql"), "utf8"));
    await admin.unsafe("delete from public.app_user where email like 'state-delta-v2-%@example.test'");
    owner = await 建测试身份(admin);
    await 执行迁移(readFileSync(path.join(process.cwd(), "drizzle/0019_state_delta_v2_staging.sql"), "utf8"));
  }, 30_000);

  beforeEach(async () => {
    if (!scoped) return;
    await scoped.unsafe("truncate table state_delta_v2_chunk, state_delta_v2_file, state_delta_v2_session, state_delta_v2_tombstone");
    await scoped.unsafe("update state_delta_v2_quota set reserved_bytes = 0, row_count = 0 where id = 1");
  });

  afterAll(async () => {
    if (scoped) await scoped.end({ timeout: 5 });
    if (admin) {
      await admin.unsafe("truncate table public.state_delta_v2_chunk, public.state_delta_v2_file, public.state_delta_v2_session, public.state_delta_v2_tombstone");
      await admin.unsafe("update public.state_delta_v2_quota set reserved_bytes = 0, row_count = 0 where id = 1");
      if (saveIds.length > 0) await admin.unsafe("delete from public.save where id = any($1::uuid[])", [saveIds]);
      if (userIds.length > 0) await admin.unsafe("delete from public.app_user where id = any($1::uuid[])", [userIds]);
      await admin.end({ timeout: 5 });
    }
  });

  it("0019 迁移、回滚和再迁移在隔离测试库可逆且不触碰既有对象", async () => {
    const { sql: client } = 要求PG();
    const down = readFileSync(path.join(process.cwd(), "drizzle/0019_down.sql"), "utf8");
    await 执行迁移(down);
    const absent = await client<{ name: string | null }[]>`
      select to_regclass('public.state_delta_v2_session')::text as name
    `;
    expect(absent[0]?.name).toBeNull();
    const beforeColumns = await client<{ table_name: string; column_name: string; data_type: string; is_nullable: string }[]>`
      select table_name, column_name, data_type, is_nullable from information_schema.columns
      where table_schema = 'public' and table_name not like 'state_delta_v2_%'
      order by table_name, ordinal_position
    `;
    const beforeTableCount = await client<{ count: number }[]>`
      select count(*)::int as count from information_schema.tables
      where table_schema = 'public' and table_type = 'BASE TABLE'
    `;
    await 执行迁移(readFileSync(path.join(process.cwd(), "drizzle/0019_state_delta_v2_staging.sql"), "utf8"));
    const present = await client<{ name: string | null }[]>`
      select to_regclass('public.state_delta_v2_session')::text as name
    `;
    expect(present[0]?.name).toContain("state_delta_v2_session");
    const afterColumns = await client<{ table_name: string; column_name: string; data_type: string; is_nullable: string }[]>`
      select table_name, column_name, data_type, is_nullable from information_schema.columns
      where table_schema = 'public' and table_name not like 'state_delta_v2_%'
      order by table_name, ordinal_position
    `;
    expect(afterColumns).toEqual(beforeColumns);
    const stableTables = await client<{ count: string }[]>`
      select count(*)::text as count from information_schema.tables
      where table_schema = 'public' and table_type = 'BASE TABLE'
    `;
    expect(Number(stableTables[0]?.count)).toBeGreaterThanOrEqual(32);
    expect(Number(stableTables[0]?.count)).toBe(Number(beforeTableCount[0]?.count) + 5);
  });

  it("多连接并发同键抢建只产生一个活跃代次", async () => {
    const { orm } = 要求PG();
    const input = 新会话输入(owner);
    const results = await Promise.all(Array.from({ length: 8 }, () => createStateDeltaV2Session(orm, input)));
    expect(new Set(results.map((result) => result.session.id)).size).toBe(1);
    expect(results.filter((result) => result.created)).toHaveLength(1);
    expect(results.every((result) => result.session.generation === 1)).toBe(true);
    expect(await 查询配额()).toEqual({ bytes: STATE_DELTA_V2_LIMITS.reserveBytesPerSession, rows: 1 });
  });

  it("同一用户以不同 requestKey 不能开启第二个活跃会话，且封存版本必须匹配存档", async () => {
    const { orm } = 要求PG();
    const results = await Promise.allSettled([
      createStateDeltaV2Session(orm, 新会话输入(owner)),
      createStateDeltaV2Session(orm, 新会话输入(owner)),
    ]);
    expect(results.filter((result) => result.status === "fulfilled")).toHaveLength(1);
    expect(results.filter((result) => result.status === "rejected")).toHaveLength(1);
    expect(results.find((result) => result.status === "rejected")).toMatchObject({
      status: "rejected", reason: { code: "CAPACITY_BUSY", status: 429 },
    });
    await expect(createStateDeltaV2Session(orm, 新会话输入(owner, { sealedVersion: "999" })))
      .rejects.toMatchObject({ code: "SESSION_STATE_CONFLICT", status: 409 });
  });

  it("准备态不能换代，只有可重试失败能显式进入第二代且不能进入第三代", async () => {
    const { orm } = 要求PG();
    const session = (await createStateDeltaV2Session(orm, 新会话输入(owner))).session;
    const expiresAt = session.expiresAt;
    await expect(advanceStateDeltaV2Generation(orm, { userId: owner.userId, sessionId: session.id, expectedGeneration: 1 }))
      .rejects.toMatchObject({ code: "SESSION_STATE_CONFLICT", status: 409 });
    await markStateDeltaV2AttemptFailed(orm, { userId: owner.userId, sessionId: session.id, generation: 1, retryable: true });
    expect(await advanceStateDeltaV2Generation(orm, { userId: owner.userId, sessionId: session.id, expectedGeneration: 1 })).toBe(2);
    expect((await readStateDeltaV2Session(orm, { userId: owner.userId, sessionId: session.id })).expiresAt).toEqual(expiresAt);
    await expect(advanceStateDeltaV2Generation(orm, { userId: owner.userId, sessionId: session.id, expectedGeneration: 2 }))
      .rejects.toMatchObject({ code: "SESSION_STATE_CONFLICT", status: 409 });
  });

  it("prepare、push、retry、finalize 的双连接等锁均受绝对截止约束", async () => {
    const { orm, sql: client } = 要求PG();
    const 等锁后越过截止 = async (start: () => Promise<unknown>, unlock: { 放锁: () => void; 持锁任务: Promise<unknown> }) => {
      let attemptFinished = false;
      const attempt = start().then(() => ({ ok: true as const }), (error: unknown) => ({
        ok: false as const, error: error instanceof Error ? `${error.name}: ${error.message}` : String(error),
      })).finally(() => { attemptFinished = true; });
      let observed = true;
      try {
        try { await 等待真实PG锁等待(); } catch { observed = false; }
      await new Promise((resolve) => setTimeout(resolve, 1_400));
        expect(attemptFinished).toBe(true);
      } finally {
        unlock.放锁();
        await unlock.持锁任务;
      }
      const result = await attempt;
      if (!observed) throw new Error(`测试操作未进入真实锁等待：${JSON.stringify(result)}`);
      expect(result).toMatchObject({ ok: false });
    };

    const prepareLock = await 锁行并等待("state_delta_v2_quota");
    await 等锁后越过截止(() => createStateDeltaV2Session(orm, 新会话输入(owner, {
      monotonicDeadlineMs: performance.now() + 1_200, monotonicNow: () => performance.now(),
    })), prepareLock);
    expect(await 查询配额()).toEqual({ bytes: 0, rows: 0 });

    const pushOwner = await 建测试身份(client);
    const pushSession = (await createStateDeltaV2Session(orm, 新会话输入(pushOwner))).session;
    const pushLock = await 锁行并等待("state_delta_v2_session", pushSession.id);
    const pushBody = Buffer.from("push 截止");
    await 等锁后越过截止(() => writeStateDeltaV2Chunk(orm, {
      userId: pushOwner.userId, sessionId: pushSession.id, generation: 1, direction: "output", index: 0,
      body: pushBody, sha256: sha256Hex(pushBody), monotonicDeadlineMs: performance.now() + 1_200,
      monotonicNow: () => performance.now(),
    }), pushLock);
    const afterPush = await client<{ count: number }[]>`select count(*)::int as count from state_delta_v2_chunk where session_id = ${pushSession.id}::uuid and direction = 'output'`;
    expect(afterPush[0]?.count).toBe(0);
    await markStateDeltaV2AttemptFailed(orm, { userId: pushOwner.userId, sessionId: pushSession.id, generation: 1, retryable: true });
    const retryLock = await 锁行并等待("state_delta_v2_quota");
    await 等锁后越过截止(() => advanceStateDeltaV2Generation(orm, {
      userId: pushOwner.userId, sessionId: pushSession.id, expectedGeneration: 1,
      monotonicDeadlineMs: performance.now() + 1_200, monotonicNow: () => performance.now(),
    }), retryLock);
    expect((await readStateDeltaV2Session(orm, { userId: pushOwner.userId, sessionId: pushSession.id })).generation).toBe(1);
    expect(await advanceStateDeltaV2Generation(orm, {
      userId: pushOwner.userId, sessionId: pushSession.id, expectedGeneration: 1,
    })).toBe(2);
    const emptyDirectoryBody = Buffer.from("XCHAO_V2\0\0\0\0");
    await writeStateDeltaV2Chunk(orm, {
      userId: pushOwner.userId, sessionId: pushSession.id, generation: 2, direction: "output", index: 0,
      body: emptyDirectoryBody, sha256: sha256Hex(emptyDirectoryBody),
    });
    await writeStateDeltaV2FileManifest(orm, {
      userId: pushOwner.userId, sessionId: pushSession.id, generation: 2, direction: "output", entries: [],
    });
    const finalizeLock = await 锁行并等待("state_delta_v2_quota");
    await 等锁后越过截止(() => completeReadOnlyStateDeltaV2Session(orm, {
      userId: pushOwner.userId, sessionId: pushSession.id, expectedGeneration: 2,
      statusStdout: "finalize 截止", actualInputFiles: {}, outputFiles: {},
      monotonicDeadlineMs: performance.now() + 1_200, monotonicNow: () => performance.now(),
    }), finalizeLock);
    expect((await readStateDeltaV2Session(orm, { userId: pushOwner.userId, sessionId: pushSession.id })).status).toBe("staged");
  }, 15_000);

  it("只读 finalize 绑定会话封存目录，完成态 stdout 计量并在 TTL 清除正文", async () => {
    const { orm, sql: client } = 要求PG();
    const at = new Date("2026-11-20T00:00:00.000Z");
    const created = await createStateDeltaV2Session(orm, 新会话输入(owner, { now: at }));
    const emptyDirectoryBody = Buffer.from("XCHAO_V2\0\0\0\0");
    await writeStateDeltaV2Chunk(orm, {
      userId: owner.userId, sessionId: created.session.id, generation: 1,
      direction: "output", index: 0, body: emptyDirectoryBody, sha256: sha256Hex(emptyDirectoryBody), now: at,
    });
    await writeStateDeltaV2FileManifest(orm, {
      userId: owner.userId, sessionId: created.session.id, generation: 1, direction: "output", entries: [], now: at,
    });
    const completed = await completeReadOnlyStateDeltaV2Session(orm, {
      userId: owner.userId, sessionId: created.session.id, expectedGeneration: 1,
      statusStdout: "只读 status", actualInputFiles: {}, outputFiles: {}, now: at,
    });
    expect(completed.status).toBe("completed");
    expect(completed.resultSummary).toMatchObject({ stdout: "只读 status" });
    expect(completed.reservedBytes).toBe(completed.logicalBytes);
    const expiredAt = new Date(at.getTime() + STATE_DELTA_V2_LIMITS.absoluteTtlMs + 1);
    const cleaned = await cleanExpiredStateDeltaV2Staging(orm, { now: expiredAt });
    expect(cleaned.sessionsExpired).toBe(1);
    const rows = await client<{ result_summary: unknown }[]>`select result_summary from state_delta_v2_session where id = ${created.session.id}::uuid`;
    expect(rows).toHaveLength(0);
    const tombstoneColumns = await client<{ column_name: string }[]>`
      select column_name from information_schema.columns where table_name = 'state_delta_v2_tombstone'
    `;
    expect(tombstoneColumns.map((row) => row.column_name)).not.toContain("result_summary");
  });

  it("拒绝伪造的加载字节，并在封存版本竞争时持久化 conflict 而不 completed", async () => {
    const { orm, sql: client } = 要求PG();
    const archiveOwner = await 建测试身份(client);
    const archived = Buffer.from("封存 world.json 原始字节");
    await orm.insert(schema.saveFile).values({
      saveId: archiveOwner.saveId, path: "world.json", content: archived, size: archived.length, sha256: sha256Hex(archived),
    });
    const created = await createStateDeltaV2Session(orm, 新会话输入(archiveOwner));
    const entry = { path: "world.json", byteLength: archived.length, sha256: sha256Hex(archived) };
    const packed = 打包目录({ "world.json": archived });
    await writeStateDeltaV2Chunk(orm, {
      userId: archiveOwner.userId, sessionId: created.session.id, generation: 1, direction: "output", index: 0,
      body: packed, sha256: sha256Hex(packed),
    });
    await writeStateDeltaV2FileManifest(orm, {
      userId: archiveOwner.userId, sessionId: created.session.id, generation: 1, direction: "output", entries: [entry],
    });
    await expect(completeReadOnlyStateDeltaV2Session(orm, {
      userId: archiveOwner.userId, sessionId: created.session.id, expectedGeneration: 1, statusStdout: "status",
      actualInputFiles: { "world.json": Buffer.from("另一个请求者塞入的伪造输入") }, outputFiles: { "world.json": archived },
    })).rejects.toMatchObject({ code: "SHA_MISMATCH", status: 400 });
    expect((await readStateDeltaV2Session(orm, { userId: archiveOwner.userId, sessionId: created.session.id })).status).toBe("staged");

    await client`update public.save set version = 1 where id = ${archiveOwner.saveId}::uuid`;
    await expect(completeReadOnlyStateDeltaV2Session(orm, {
      userId: archiveOwner.userId, sessionId: created.session.id, expectedGeneration: 1, statusStdout: "status",
      actualInputFiles: { "world.json": archived }, outputFiles: { "world.json": archived },
    })).rejects.toMatchObject({ code: "SESSION_STATE_CONFLICT", status: 409 });
    const conflict = await readStateDeltaV2Session(orm, { userId: archiveOwner.userId, sessionId: created.session.id });
    expect(conflict).toMatchObject({ status: "conflict", reservedBytes: 0, resultSummary: null });
    expect(await 查询配额()).toEqual({ bytes: 0, rows: 1 });
    const lateBody = Buffer.from("冲突终态后的迟到输出");
    const lateEntry = { path: "world.json", byteLength: archived.length, sha256: sha256Hex(archived) };
    await expect(writeStateDeltaV2FileManifest(orm, {
      userId: archiveOwner.userId, sessionId: created.session.id, generation: 1, direction: "output", entries: [lateEntry],
    })).rejects.toMatchObject({ code: "SESSION_STATE_CONFLICT", status: 409 });
    await expect(writeStateDeltaV2FileManifest(orm, {
      userId: archiveOwner.userId, sessionId: created.session.id, generation: 1, direction: "output", entries: [],
    })).rejects.toMatchObject({ code: "SESSION_STATE_CONFLICT", status: 409 });
    await expect(writeStateDeltaV2Chunk(orm, {
      userId: archiveOwner.userId, sessionId: created.session.id, generation: 1, direction: "output", index: 0,
      body: lateBody, sha256: sha256Hex(lateBody),
    })).rejects.toMatchObject({ code: "SESSION_STATE_CONFLICT", status: 409 });
    const [lateState] = await orm.select().from(schema.stateDeltaV2Session).where(eq(schema.stateDeltaV2Session.id, created.session.id));
    const lateChunks = await orm.select().from(schema.stateDeltaV2Chunk).where(eq(schema.stateDeltaV2Chunk.sessionId, created.session.id));
    const lateFiles = await orm.select().from(schema.stateDeltaV2File).where(eq(schema.stateDeltaV2File.sessionId, created.session.id));
    expect(lateState).toMatchObject({ status: "conflict", reservedBytes: 0, logicalBytes: 0, resultSummary: null });
    expect(lateChunks).toHaveLength(0);
    expect(lateFiles).toHaveLength(0);
    expect(await 查询配额()).toEqual({ bytes: 0, rows: 1 });
    await client`update public.save set version = 0 where id = ${archiveOwner.saveId}::uuid`;
  });

  it("宿主只需原样返回本次选中文件，未发送归档不算删除", async () => {
    const { orm, sql: client } = 要求PG();
    const ownerWithArchives = await 建测试身份(client);
    const world = Buffer.from("当前世界原字节");
    const archive = Buffer.from("未发送的历史事件归档");
    for (const [filePath, content] of [["world.json", world], ["events/arch-0-1.jsonl", archive]] as const) {
      await orm.insert(schema.saveFile).values({
        saveId: ownerWithArchives.saveId, path: filePath, content, size: content.length, sha256: sha256Hex(content),
      });
    }
    const created = await createStateDeltaV2Session(orm, 新会话输入(ownerWithArchives));
    const inputRows = await orm.select().from(schema.stateDeltaV2File).where(and(
      eq(schema.stateDeltaV2File.sessionId, created.session.id), eq(schema.stateDeltaV2File.direction, "input"),
    ));
    expect(inputRows.map((row) => row.path)).toEqual(["world.json"]);
    const selected = { "world.json": world };
    const outputChunk = 打包目录(selected);
    await writeStateDeltaV2Chunk(orm, {
      userId: ownerWithArchives.userId, sessionId: created.session.id, generation: 1, direction: "output", index: 0,
      body: outputChunk, sha256: sha256Hex(outputChunk),
    });
    await writeStateDeltaV2FileManifest(orm, {
      userId: ownerWithArchives.userId, sessionId: created.session.id, generation: 1, direction: "output",
      entries: [{ path: "world.json", byteLength: world.length, sha256: sha256Hex(world) }],
    });
    expect(await writeStateDeltaV2Chunk(orm, {
      userId: ownerWithArchives.userId, sessionId: created.session.id, generation: 1, direction: "output", index: 0,
      body: outputChunk, sha256: sha256Hex(outputChunk),
    })).toEqual({ inserted: false });
    expect(await writeStateDeltaV2FileManifest(orm, {
      userId: ownerWithArchives.userId, sessionId: created.session.id, generation: 1, direction: "output",
      entries: [{ path: "world.json", byteLength: world.length, sha256: sha256Hex(world) }],
    })).toEqual({ inserted: false, fileCount: 1 });
    const invalidOutputs: Record<string, Buffer>[] = [
      { "world.json": Buffer.from("改写的选中文件") },
      { "world.json": world, "events/arch-0-1.jsonl": archive },
      {},
    ];
    for (const outputFiles of invalidOutputs) {
      await expect(completeReadOnlyStateDeltaV2Session(orm, {
        userId: ownerWithArchives.userId, sessionId: created.session.id, expectedGeneration: 1, statusStdout: "status",
        actualInputFiles: selected, outputFiles,
      })).rejects.toMatchObject({ code: "SHA_MISMATCH", status: 400 });
    }
    const completed = await completeReadOnlyStateDeltaV2Session(orm, {
      userId: ownerWithArchives.userId, sessionId: created.session.id, expectedGeneration: 1, statusStdout: "status",
      actualInputFiles: selected, outputFiles: selected,
    });
    expect(completed.status).toBe("completed");
    const filesRemain = await client<{ path: string; content: Buffer }[]>`
      select path, content from public.save_file where save_id = ${ownerWithArchives.saveId}::uuid order by path
    `;
    expect(filesRemain.map((row) => row.path)).toEqual(["events/arch-0-1.jsonl", "world.json"]);
    expect(filesRemain.find((row) => row.path === "events/arch-0-1.jsonl")?.content).toEqual(archive);
  });

  it("失败代次不能被迟到清单或分片重新打开", async () => {
    const { orm } = 要求PG();
    const input = 新会话输入(owner);
    const session = (await createStateDeltaV2Session(orm, input)).session;
    await markStateDeltaV2AttemptFailed(orm, { userId: owner.userId, sessionId: session.id, generation: 1, retryable: true });
    const failed = await readStateDeltaV2Session(orm, { userId: owner.userId, sessionId: session.id });
    const quota = await 查询配额();
    const payload = Buffer.from("迟到的失败代次输出");
    await expect(writeStateDeltaV2FileManifest(orm, {
      userId: owner.userId, sessionId: session.id, generation: 1, direction: "output", entries: [],
    })).rejects.toMatchObject({ code: "SESSION_STATE_CONFLICT", status: 409 });
    await expect(writeStateDeltaV2Chunk(orm, {
      userId: owner.userId, sessionId: session.id, generation: 1, direction: "output", index: 0,
      body: payload, sha256: sha256Hex(payload),
    })).rejects.toMatchObject({ code: "SESSION_STATE_CONFLICT", status: 409 });
    expect(await readStateDeltaV2Session(orm, { userId: owner.userId, sessionId: session.id })).toMatchObject({
      status: "failed", reservedBytes: failed.reservedBytes, logicalBytes: failed.logicalBytes,
    });
    expect(await 查询配额()).toEqual(quota);
  });

  it("迟到的旧代分片被代次隔离拒绝", async () => {
    const { orm } = 要求PG();
    const input = 新会话输入(owner);
    const session = (await createStateDeltaV2Session(orm, input)).session;
    await markStateDeltaV2AttemptFailed(orm, { userId: owner.userId, sessionId: session.id, generation: 1, retryable: true });
    const generation = await advanceStateDeltaV2Generation(orm, {
      userId: owner.userId,
      sessionId: session.id,
      expectedGeneration: 1,
    });
    expect(generation).toBe(2);
    const payload = Buffer.from("迟到旧代写入");
    await expect(writeStateDeltaV2Chunk(orm, {
      userId: owner.userId,
      sessionId: session.id,
      generation: 1,
      direction: "output",
      index: 0,
      body: payload,
      sha256: sha256Hex(payload),
    })).rejects.toMatchObject({ code: "GENERATION_CONFLICT", status: 409 });
    await writeStateDeltaV2Chunk(orm, {
      userId: owner.userId,
      sessionId: session.id,
      generation: 2,
      direction: "output",
      index: 0,
      body: payload,
      sha256: sha256Hex(payload),
    });
  });

  it("256 MiB 字节配额满额后原子拒绝第三份 128 MiB 预留", async () => {
    const { orm } = 要求PG();
    const first = await 建测试身份(要求PG().sql);
    const second = await 建测试身份(要求PG().sql);
    const third = await 建测试身份(要求PG().sql);
    await Promise.all([first, second].map((item) => createStateDeltaV2Session(orm, 新会话输入(item))));
    await expect(createStateDeltaV2Session(orm, 新会话输入(third))).rejects.toMatchObject({ code: "CAPACITY_BUSY", status: 429 });
    expect(await 查询配额()).toEqual({ bytes: 268_435_456, rows: 2 });
  });

  it("128 行额度包含墓碑且满额后拒新", async () => {
    const { sql: client, orm } = 要求PG();
    const tombstones = Array.from({ length: 127 }, () => ({
      id: randomUUID(),
      user_id: owner.userId,
      save_id: owner.saveId,
      request_key: randomUUID(),
      generation: 1,
      expired_at: new Date(),
      retain_until: new Date(Date.now() + STATE_DELTA_V2_LIMITS.tombstoneRetentionMs),
    }));
    await orm.insert(schema.stateDeltaV2Tombstone).values(tombstones.map((row) => ({
      id: row.id,
      userId: row.user_id,
      saveId: row.save_id,
      requestKey: row.request_key,
      generation: row.generation,
      expiredAt: row.expired_at,
      retainUntil: row.retain_until,
    })));
    await client`update state_delta_v2_quota set row_count = 127 where id = 1`;
    await createStateDeltaV2Session(orm, 新会话输入(owner));
    expect(await 查询配额()).toEqual({ bytes: STATE_DELTA_V2_LIMITS.reserveBytesPerSession, rows: 128 });
    await expect(createStateDeltaV2Session(orm, 新会话输入(owner))).rejects.toMatchObject({ code: "CAPACITY_BUSY", status: 429 });
  });

  it("4096 文件目录清单分表入库且拒绝第 4097 项", async () => {
    const { orm } = 要求PG();
    const created = await createStateDeltaV2Session(orm, 新会话输入(owner));
    const sha256 = "0".repeat(64);
    const entries = Array.from({ length: 4_096 }, (_, index) => ({
      path: `files/${index.toString().padStart(4, "0")}`,
      byteLength: 0,
      sha256,
    }));
    const result = await writeStateDeltaV2FileManifest(orm, {
      userId: owner.userId,
      sessionId: created.session.id,
      generation: 1,
      direction: "output",
      entries,
    });
    expect(result).toMatchObject({ inserted: true, fileCount: 4_096 });
    await expect(writeStateDeltaV2FileManifest(orm, {
      userId: owner.userId,
      sessionId: created.session.id,
      generation: 1,
      direction: "output",
      entries: [...entries, { path: "files/4096", byteLength: 0, sha256 }],
    })).rejects.toMatchObject({ code: "LIMIT_EXCEEDED", status: 413 });
  });

  it("300 秒绝对 TTL 到期释放正文与字节额度并保留 24 小时墓碑", async () => {
    const { orm, sql: client } = 要求PG();
    const at = new Date("2026-11-20T00:00:00.000Z");
    const input = 新会话输入(owner, { now: at });
    const created = await createStateDeltaV2Session(orm, input);
    const payload = Buffer.from("到期后释放的正文");
    await writeStateDeltaV2Chunk(orm, {
      userId: owner.userId,
      sessionId: created.session.id,
      generation: 1,
      direction: "output",
      index: 0,
      body: payload,
      sha256: sha256Hex(payload),
      now: at,
    });
    const expireAt = new Date(at.getTime() + STATE_DELTA_V2_LIMITS.absoluteTtlMs + 1);
    const cleaned = await cleanExpiredStateDeltaV2Staging(orm, { now: expireAt });
    expect(cleaned).toMatchObject({ sessionsExpired: 1, bytesReleased: 134_217_728, rowsReleased: 0 });
    expect(await 查询配额()).toEqual({ bytes: 0, rows: 1 });
    const tombstone = await client<{ retained_ms: number }[]>`
      select extract(epoch from (retain_until - expired_at)) * 1000 as retained_ms
      from state_delta_v2_tombstone where id = ${created.session.id}::uuid
    `;
    expect(Number(tombstone[0]?.retained_ms)).toBeGreaterThanOrEqual(86_400_000);
    await expect(createStateDeltaV2Session(orm, input)).rejects.toMatchObject({ code: "TOMBSTONE_REPLAY", status: 410 });
    await expect(readStateDeltaV2Session(orm, { userId: owner.userId, sessionId: created.session.id, now: expireAt }))
      .rejects.toMatchObject({ code: "SESSION_EXPIRED", status: 410 });
    await expect(writeStateDeltaV2Chunk(orm, {
      userId: owner.userId, sessionId: created.session.id, generation: 1, direction: "output", index: 1,
      body: payload, sha256: sha256Hex(payload), now: expireAt,
    })).rejects.toMatchObject({ code: "SESSION_EXPIRED", status: 410 });
    await expect(writeStateDeltaV2FileManifest(orm, {
      userId: owner.userId, sessionId: created.session.id, generation: 1, direction: "output", entries: [], now: expireAt,
    })).rejects.toMatchObject({ code: "SESSION_EXPIRED", status: 410 });
    const other = await 建测试身份(client);
    await expect(readStateDeltaV2Session(orm, { userId: other.userId, sessionId: created.session.id, now: expireAt }))
      .rejects.toMatchObject({ code: "FORBIDDEN", status: 404 });
    await expect(writeStateDeltaV2Chunk(orm, {
      userId: other.userId, sessionId: created.session.id, generation: 1, direction: "output", index: 1,
      body: payload, sha256: sha256Hex(payload), now: expireAt,
    })).rejects.toMatchObject({ code: "FORBIDDEN", status: 404 });
    const afterRetention = new Date(expireAt.getTime() + STATE_DELTA_V2_LIMITS.tombstoneRetentionMs + 1);
    const purged = await cleanExpiredStateDeltaV2Staging(orm, { now: afterRetention });
    expect(purged.tombstonesRemoved).toBe(1);
    expect(await 查询配额()).toEqual({ bytes: 0, rows: 0 });
  });

  it("跨 user_id 读写会话统一返回 404", async () => {
    const { orm } = 要求PG();
    const other = await 建测试身份(要求PG().sql);
    await expect(createStateDeltaV2Session(orm, 新会话输入({ userId: other.userId, saveId: owner.saveId })))
      .rejects.toMatchObject({ code: "FORBIDDEN", status: 404 });
    const created = await createStateDeltaV2Session(orm, 新会话输入(owner));
    await expect(readStateDeltaV2Session(orm, { userId: other.userId, sessionId: created.session.id }))
      .rejects.toMatchObject({ code: "FORBIDDEN", status: 404 });
    const payload = Buffer.from("跨租户拒绝");
    await expect(writeStateDeltaV2Chunk(orm, {
      userId: other.userId,
      sessionId: created.session.id,
      generation: 1,
      direction: "input",
      index: 0,
      body: payload,
      sha256: sha256Hex(payload),
    })).rejects.toMatchObject({ code: "FORBIDDEN", status: 404 });
    expect(await 查询配额()).toMatchObject({ bytes: STATE_DELTA_V2_LIMITS.reserveBytesPerSession });
  });
});
