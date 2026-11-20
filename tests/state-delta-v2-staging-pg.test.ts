import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import path from "node:path";

import { drizzle } from "drizzle-orm/postgres-js";
import postgres, { type Sql } from "postgres";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import * as schema from "@/db/schema";
import {
  advanceStateDeltaV2Generation,
  cleanExpiredStateDeltaV2Staging,
  createStateDeltaV2Session,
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

  it("迟到的旧代分片被代次隔离拒绝", async () => {
    const { orm } = 要求PG();
    const input = 新会话输入(owner);
    const session = (await createStateDeltaV2Session(orm, input)).session;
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
      direction: "input",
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
      direction: "input",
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
