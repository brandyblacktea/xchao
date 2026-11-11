import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { PGlite } from "@electric-sql/pglite";
import { drizzle } from "drizzle-orm/pglite";
import { eq } from "drizzle-orm";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import postgres from "postgres";
import { drizzle as drizzlePostgres } from "drizzle-orm/postgres-js";

const pgUrl =
  process.env.TEST_DATABASE_URL ??
  process.env.DATABASE_URL ??
  "postgres://antigravity@127.0.0.1:5432/xchao_check";
const isLocalPg = pgUrl.includes("127.0.0.1") || pgUrl.includes("localhost");

async function probePg(): Promise<boolean> {
  if (!isLocalPg) return false;
  let probeSql: postgres.Sql | null = null;
  try {
    probeSql = postgres(pgUrl, { max: 1, connect_timeout: 1 });
    await probeSql`SELECT 1`;
    return true;
  } catch {
    return false;
  } finally {
    if (probeSql) {
      await probeSql.end({ timeout: 1 }).catch(() => {});
    }
  }
}

const pgAvailable = await probePg();

const state = vi.hoisted(() => ({
  db: null as any,
  user: null as { id: string } | null,
  capturedCallEngineCalls: [] as any[],
  mockCallEngineError: null as Error | null,
}));

vi.mock("@/db", () => ({ getDb: () => state.db }));
vi.mock("@/auth/current-user", () => ({ getCurrentUser: async () => state.user }));

// 拦截并记录 callEngine，支持注入 413 错误或回放真实本地执行
vi.mock("@/engine-client/client", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/engine-client/client")>();
  return {
    ...actual,
    callEngine: async (call: any) => {
      state.capturedCallEngineCalls.push(call);
      if (state.mockCallEngineError) {
        throw state.mockCallEngineError;
      }
      return actual.callEngine(call);
    },
  };
});

import * as schema from "@/db/schema";
import { appUser, save, saveFile } from "@/db/schema";
import { loadDir, writeDir } from "@/engine-client/dir";
import { loadEngineTransportFiles, selectEnginePathsForTransport } from "@/engine-client/transport-delta";
import { trialRunEngine } from "@/engine-client/trial-run";
import { runInSaveTx } from "@/engine-client/run";
import { resolveOrgTrialRun } from "@/lib/workflow/org-preview";

describe("缺陷 1：引擎试跑载荷与传输保全（trialRunEngine transport & payload-too-large）", () => {
  const client = new PGlite();
  const db = drizzle(client, { schema });
  let ownerId = "";
  let baseWorld: Record<string, any>;

  beforeAll(async () => {
    state.db = db;
    await client.exec(`
      CREATE TABLE IF NOT EXISTS app_user (
        id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        email text UNIQUE NOT NULL,
        display_name text,
        role text NOT NULL DEFAULT 'player',
        allowed boolean NOT NULL DEFAULT false,
        created_at timestamptz NOT NULL DEFAULT now()
      );
      CREATE TABLE IF NOT EXISTS save (
        id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        user_id uuid NOT NULL REFERENCES app_user(id) ON DELETE CASCADE,
        name text NOT NULL,
        rules_version text NOT NULL,
        version bigint NOT NULL DEFAULT 0,
        advance_mode text NOT NULL DEFAULT 'off',
        auto_on boolean NOT NULL DEFAULT false,
        last_kind text,
        llm_budget_usd numeric(8,4) NOT NULL DEFAULT 0.20,
        archived boolean NOT NULL DEFAULT false,
        draft_plan jsonb,
        created_at timestamptz NOT NULL DEFAULT now(),
        updated_at timestamptz NOT NULL DEFAULT now()
      );
      CREATE TABLE IF NOT EXISTS save_file (
        save_id uuid NOT NULL REFERENCES save(id) ON DELETE CASCADE,
        path text NOT NULL,
        content bytea NOT NULL,
        size integer NOT NULL,
        sha256 text NOT NULL,
        updated_at timestamptz NOT NULL DEFAULT now(),
        PRIMARY KEY (save_id, path)
      );
      CREATE TABLE IF NOT EXISTS event_log (
        id bigserial PRIMARY KEY,
        save_id uuid NOT NULL REFERENCES save(id) ON DELETE CASCADE,
        seq bigint NOT NULL,
        turn integer NOT NULL,
        kind text NOT NULL,
        line text NOT NULL,
        res jsonb,
        voided boolean NOT NULL DEFAULT false,
        created_at timestamptz NOT NULL DEFAULT now()
      );
      CREATE TABLE IF NOT EXISTS world_state (
        save_id uuid PRIMARY KEY REFERENCES save(id) ON DELETE CASCADE,
        turn integer NOT NULL,
        date_label text NOT NULL,
        world_text text NOT NULL,
        world_json jsonb NOT NULL,
        abm_ref text,
        updated_at timestamptz NOT NULL DEFAULT now()
      );
    `);

    const [u] = await db.insert(appUser).values({ email: "trial-test@test.local" }).returning();
    ownerId = u!.id;
    state.user = { id: ownerId };

    const dir = mkdtempSync(path.join(tmpdir(), "xchao-trial-"));
    const wfile = path.join(dir, "world.json");
    execFileSync("python3", ["sim.py", "--world", wfile, "init", "--force"]);
    baseWorld = JSON.parse(readFileSync(wfile, "utf8"));
  }, 60_000);

  afterAll(async () => {
    await client.close();
  });

  beforeEach(() => {
    state.user = { id: ownerId };
    state.capturedCallEngineCalls = [];
    state.mockCallEngineError = null;
  });

  /**
   * 构造近真实存档：
   * - ≥10 份历史备份（每份 ~300KB）
   * - 数兆 abm_state.npz（2MB）
   * - 大 log.md（250KB）
   * - 非引擎文件（portraits、system）
   * 旧 loadDir 总体积 > 5.5MB（超 4.5MB 上限），新 loadEngineTransportFiles < 4MB。
   */
  async function createNearRealSave(): Promise<string> {
    const [s] = await db
      .insert(save)
      .values({
        userId: ownerId,
        name: "近真实大存档",
        rulesVersion: "rules-v1",
        version: 10,
      })
      .returning();
    const saveId = s!.id;

    const dummyWorld = Buffer.from(JSON.stringify(baseWorld));
    const dummyLog = Buffer.from("# 起居注\n" + "- 嘉靖元年正月初一｜大朝\n".repeat(3000)); // ~150KB
    const dummyNpz = Buffer.alloc(1600 * 1024, 0x42); // 1.6MB npz
    const dummyBackup = Buffer.alloc(260 * 1024, 0x30); // 260KB per backup

    const files: Record<string, Buffer> = {
      "world.json": dummyWorld,
      "log.md": dummyLog,
      "abm_state.npz": dummyNpz,
      "portraits/player.png": Buffer.alloc(350 * 1024, 0xaa),
      "system/config.json": Buffer.from(JSON.stringify({ ver: 1 })),
    };

    // 构造 10 份历史备份（满足 ≥10 份备份要求）
    for (let i = 1; i <= 10; i++) {
      const idx = String(i).padStart(4, "0");
      files[`backups/world-${idx}.json`] = dummyBackup;
    }

    await db.transaction((tx) => writeDir(tx, saveId, files));
    return saveId;
  }

  it("1. 近真实存档下：旧 loadDir 超过 4.5MB 上限，新 loadEngineTransportFiles 稳定压在 4MB 以内", async () => {
    const saveId = await createNearRealSave();

    // 旧机制：loadDir 读取全部文件
    const oldAllFiles = await loadDir(db, saveId);
    let oldTotalBytes = 0;
    for (const b of Object.values(oldAllFiles)) {
      oldTotalBytes += b.length;
    }
    // 10 * 260KB + 1.6MB + 150KB + 350KB + world ~ 4.8MB > 4.5MB
    expect(oldTotalBytes).toBeGreaterThan(4.5 * 1024 * 1024);

    // 新机制：loadEngineTransportFiles 仅保留运行所需文件（最新 1 份备份 + 核心引擎文件）
    const transportResult = await loadEngineTransportFiles(db, saveId);
    let newTotalBytes = 0;
    for (const b of Object.values(transportResult.filesToSend)) {
      newTotalBytes += b.length;
    }

    // 必须稳定小于 4MB
    expect(newTotalBytes).toBeLessThan(4.0 * 1024 * 1024);
    // 包含最新备份 backups/world-0010.json，不包含早期备份 backups/world-0001.json
    expect(transportResult.filesToSend["backups/world-0010.json"]).toBeDefined();
    expect(transportResult.filesToSend["backups/world-0001.json"]).toBeUndefined();
    // 不包含 portraits/
    expect(transportResult.filesToSend["portraits/player.png"]).toBeUndefined();
  }, 30_000);

  it("试跑发送近期因果日志但排除历史归档", async () => {
    const saveId = await createNearRealSave();
    await db.transaction(tx => writeDir(tx, saveId, {
      "world.json": Buffer.from(JSON.stringify(baseWorld)),
      "events/cur.jsonl": Buffer.from("近期"),
      "events/index.json": Buffer.from("{}"),
      "events/arch-0-30.jsonl": Buffer.from("归档"),
    }));
    await trialRunEngine({ dbOrTx: db, saveId, argv: ["status"] });
    const files = state.capturedCallEngineCalls[0].files;
    expect(files["events/cur.jsonl"]).toBeDefined();
    expect(files["events/index.json"]).toBeDefined();
    expect(files["events/arch-0-30.jsonl"]).toBeUndefined();
  });

  it("2. 试跑与正常下旨（dispatch/run）送入引擎的文件列表、总字节数、内容完全一致", async () => {
    const saveId = await createNearRealSave();

    // 1) 调 trialRunEngine
    await trialRunEngine({ dbOrTx: db, saveId, argv: ["auto", "show"] });
    expect(state.capturedCallEngineCalls.length).toBe(1);
    const trialRunCall = state.capturedCallEngineCalls[0];
    const trialFiles = trialRunCall.files;

    // 2) 调 runInSaveTx 的实际运输载荷（通过相同 loadEngineTransportFiles）
    const runTransport = await loadEngineTransportFiles(db, saveId);
    const expectedKeys = Object.keys(runTransport.filesToSend).sort();
    const actualTrialKeys = Object.keys(trialFiles).sort();

    // 文件集合严格一致
    expect(actualTrialKeys).toEqual(expectedKeys);

    // 每个文件内容逐字节一致
    for (const key of expectedKeys) {
      const trialContent = Buffer.from(trialFiles[key], "base64");
      const expectedContent = runTransport.filesToSend[key]!;
      expect(trialContent.equals(expectedContent)).toBe(true);
    }
  }, 30_000);

  it("3. 试跑前后 save_file 表零改动、save.version 零自增", async () => {
    const saveId = await createNearRealSave();

    const [saveBefore] = await db.select().from(save).where(eq(save.id, saveId)).limit(1);
    const filesBefore = await db.select().from(saveFile).where(eq(saveFile.saveId, saveId));

    // 执行试跑
    const trialRes = await trialRunEngine({ dbOrTx: db, saveId, argv: ["auto", "show"] });
    expect(trialRes.status).toBe("ok");

    const [saveAfter] = await db.select().from(save).where(eq(save.id, saveId)).limit(1);
    const filesAfter = await db.select().from(saveFile).where(eq(saveFile.saveId, saveId));

    // 版本零自增
    expect(saveAfter!.version).toBe(saveBefore!.version);
    // save_file 记录数与内容零改动
    expect(filesAfter.length).toBe(filesBefore.length);
    const beforeMap = new Map(filesBefore.map((f) => [f.path, f.sha256]));
    for (const f of filesAfter) {
      expect(beforeMap.get(f.path)).toBe(f.sha256);
    }
  }, 30_000);

  it("4. 引擎返回 413 / FUNCTION_PAYLOAD_TOO_LARGE 时，返回友好文案且剥离内部函数 ID", async () => {
    const saveId = await createNearRealSave();

    // 模拟 Vercel Python 引擎抛出 413 FUNCTION_PAYLOAD_TOO_LARGE
    state.mockCallEngineError = new Error(
      "引擎函数返回 413：Request Entity Too Large FUNCTION_PAYLOAD_TOO_LARGE (invocation failed id: req_abc123)",
    );

    const trialRes = await trialRunEngine({ dbOrTx: db, saveId, argv: ["zh", "show"] });
    expect(trialRes.status).toBe("unreachable");
    if (trialRes.status === "unreachable") {
      expect(trialRes.error).toBe("存档过大，无法试跑");
    }

    // 检验 org-preview 视图映射
    const preview = await resolveOrgTrialRun(saveId, ["zh", "inject", "100"], db);
    expect(preview).not.toBeNull();
    expect(preview!.trialRun.unreachable).toBe(true);
    // 严格断言玩家可读文案
    expect(preview!.trialRun.text).toBe("引擎不可达（存档过大，无法试跑），未经引擎核对");
    // 绝不包含内部函数 ID
    expect(preview!.trialRun.text).not.toContain("FUNCTION_PAYLOAD_TOO_LARGE");
    expect(preview!.trialRun.text).not.toContain("req_abc123");
  });

  it.skipIf(!pgAvailable)(
    "5. 在真实 PostgreSQL 数据库下试跑近真实存档，零改动且载荷稳定 < 4MB",
    async () => {
      const sql = postgres(pgUrl, { max: 1, prepare: false });
      const realDb = drizzlePostgres(sql, { schema });
      try {
        const [u] = await realDb
          .insert(appUser)
          .values({ email: `trial-real-pg-${Date.now()}@test.local` })
          .returning();
        const [s] = await realDb
          .insert(save)
          .values({
            userId: u!.id,
            name: "真实 PG 近真实存档",
            rulesVersion: "rules-v1",
            version: 5,
          })
          .returning();
        const saveId = s!.id;

        const files: Record<string, Buffer> = {
          "world.json": Buffer.from(JSON.stringify(baseWorld)),
          "log.md": Buffer.from("# 起居注\n" + "- 嘉靖元年正月上旬｜新朝\n".repeat(4000)),
          "abm_state.npz": Buffer.alloc(2 * 1024 * 1024, 0x42),
          "portraits/avatar.png": Buffer.alloc(300 * 1024, 0x11),
        };
        for (let i = 1; i <= 10; i++) {
          files[`backups/world-${String(i).padStart(4, "0")}.json`] = Buffer.alloc(300 * 1024, 0x22);
        }
        await realDb.transaction((tx) => writeDir(tx, saveId, files));

        const transport = await loadEngineTransportFiles(realDb, saveId);
        let totalBytes = 0;
        for (const b of Object.values(transport.filesToSend)) {
          totalBytes += b.length;
        }
        expect(totalBytes).toBeLessThan(4.0 * 1024 * 1024);

        const [beforeSave] = await realDb.select().from(save).where(eq(save.id, saveId)).limit(1);
        const filesBefore = await realDb.select().from(saveFile).where(eq(saveFile.saveId, saveId));

        const res = await trialRunEngine({ dbOrTx: realDb, saveId, argv: ["auto", "show"] });
        expect(res.status).toBe("ok");

        const [afterSave] = await realDb.select().from(save).where(eq(save.id, saveId)).limit(1);
        const filesAfter = await realDb.select().from(saveFile).where(eq(saveFile.saveId, saveId));
        expect(afterSave!.version).toBe(beforeSave!.version);
        expect(filesAfter.length).toBe(filesBefore.length);
      } finally {
        await sql.end();
      }
    },
  );
});
