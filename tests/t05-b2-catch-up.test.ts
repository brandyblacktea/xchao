import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from "vitest";
import { PGlite } from "@electric-sql/pglite";
import { and, asc, eq } from "drizzle-orm";
import { drizzle } from "drizzle-orm/pglite";
import { drizzle as drizzlePostgres } from "drizzle-orm/postgres-js";
import postgres from "postgres";
import { execFileSync } from "node:child_process";
import { readFileSync, mkdtempSync } from "node:fs";
import path from "node:path";
import os from "node:os";

import * as schema from "@/db/schema";
import { appUser, eventLog, save, saveFile, tickRun, worldState } from "@/db/schema";
import { writeDir } from "@/engine-client/dir";
import { GET, POST } from "@/app/api/saves/[id]/catch-up/route";
import { addDays, executeCatchUp, generateDateSequence } from "@/lib/cron/catch-up";

const state = vi.hoisted(() => ({
  user: null as { id: string; role?: string } | null,
  db: null as any,
}));

vi.mock("@/lib/api", async () => {
  const actual = await vi.importActual<typeof import("@/lib/api")>("@/lib/api");
  return {
    ...actual,
    apiUser: vi.fn(async () => {
      if (!state.user) {
        return {
          response: Response.json({ ok: false, code: 1, message: "未登录" }, { status: 401 }),
        };
      }
      return { user: state.user };
    }),
  };
});

vi.mock("@/db", () => ({
  getDb: () => state.db,
}));

const pgUrl =
  process.env.TEST_DATABASE_URL ??
  process.env.DATABASE_URL ??
  "postgres://127.0.0.1:5432/xchao_check";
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

describe("T05-b2 打开时补算与只读规划（GET/POST /api/saves/:id/catch-up）", () => {
  const client = new PGlite();
  const db = drizzle(client, { schema });

  let ownerId = "";
  let otherUserId = "";
  let baseWorld: Record<string, any>;
  let autoBase: Record<string, any>;

  beforeAll(async () => {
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
        advance_mode text NOT NULL DEFAULT 'off' CHECK (advance_mode IN ('off','lazy','background')),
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
      CREATE TABLE IF NOT EXISTS idempotency (
        key text PRIMARY KEY,
        user_id uuid NOT NULL REFERENCES app_user(id) ON DELETE CASCADE,
        response jsonb NOT NULL,
        created_at timestamptz NOT NULL DEFAULT now()
      );
      CREATE TABLE IF NOT EXISTS tick_run (
        save_id uuid NOT NULL REFERENCES save(id) ON DELETE CASCADE,
        slot text NOT NULL,
        status text NOT NULL CHECK (status IN ('running','done','skip_edict','missed','error')),
        turn_from integer,
        turn_to integer,
        woke jsonb,
        created_at timestamptz NOT NULL DEFAULT now(),
        PRIMARY KEY (save_id, slot)
      );
      CREATE TABLE IF NOT EXISTS event_log (
        id bigserial PRIMARY KEY,
        save_id uuid NOT NULL REFERENCES save(id) ON DELETE CASCADE,
        seq bigint NOT NULL,
        turn integer NOT NULL,
        kind text NOT NULL,
        line text NOT NULL,
        res jsonb,
        edict_text text,
        actor text,
        report text,
        report_src text,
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

    const [u1] = await db
      .insert(appUser)
      .values({ email: "t05-catchup-owner@test.local", role: "player" })
      .returning();
    ownerId = u1!.id;

    const [u2] = await db
      .insert(appUser)
      .values({ email: "t05-catchup-other@test.local", role: "player" })
      .returning();
    otherUserId = u2!.id;

    autoBase = JSON.parse(
      execFileSync("python3", ["-c", "import auto,json; print(json.dumps(auto.new_auto()))"], {
        encoding: "utf8",
      }),
    );

    const dir = mkdtempSync(path.join(os.tmpdir(), "xchao-sim-t05-catchup-"));
    const file = path.join(dir, "world.json");
    execFileSync("python3", ["sim.py", "--world", file, "init", "--force"]);
    baseWorld = JSON.parse(readFileSync(file, "utf8"));
  }, 60_000);

  afterAll(async () => {
    await client.close();
  });

  beforeEach(async () => {
    await db.delete(schema.idempotency);
    await db.delete(tickRun);
    await db.delete(schema.worldState);
    await db.delete(saveFile);
    await db.delete(eventLog);
    await db.delete(save);

    state.db = db;
    state.user = { id: ownerId, role: "player" };
  });

  async function createSaveFixture(opts?: {
    userId?: string;
    advanceMode?: "off" | "lazy" | "background";
    autoOn?: boolean;
    cadence?: "day" | "slots";
    xunPerTick?: number;
    everyDays?: number;
    lastSlotDate?: string;
    version?: number;
    turn?: number;
  }) {
    const targetUserId = opts?.userId ?? ownerId;
    const [s] = await db
      .insert(save)
      .values({
        userId: targetUserId,
        name: "Test Catch-Up Save",
        rulesVersion: "v1.2-s0-a2f4c0c",
        version: opts?.version ?? 1,
        advanceMode: opts?.advanceMode ?? "lazy",
        autoOn: opts?.autoOn ?? true,
        archived: false,
      })
      .returning();

    const world = JSON.parse(JSON.stringify(baseWorld)) as Record<string, any>;
    world.date = "嘉靖元年正月上旬";
    world.turn = opts?.turn ?? 0;
    world.auto = JSON.parse(JSON.stringify(autoBase));
    world.auto.cfg = {
      ...world.auto.cfg,
      cadence: opts?.cadence ?? "day",
      xun_per_tick: opts?.xunPerTick ?? 1,
      every_days: opts?.everyDays ?? 1,
      skip_if_edict: 0,
    };

    if (opts?.lastSlotDate) {
      world.auto.last_adv = {
        date: opts.lastSlotDate,
        turn: opts.turn ?? 0,
        kind: "tick",
      };
    }

    const files: Record<string, Buffer> = {
      "world.json": Buffer.from(JSON.stringify(world, null, 2), "utf8"),
      "log.md": Buffer.from("# 起居注\n\n- R0 嘉靖元年正月上旬｜新局开启\n", "utf8"),
    };
    if (opts?.lastSlotDate) {
      files["ticks.jsonl"] = Buffer.from(
        JSON.stringify({ slot: opts.lastSlotDate, r: "推进", at: `${opts.lastSlotDate}T00:00:00` }) + "\n",
        "utf8",
      );
    }
    await db.transaction((tx) => writeDir(tx, s!.id, files));

    if (opts?.lastSlotDate) {
      await db.insert(tickRun).values({
        saveId: s!.id,
        slot: opts.lastSlotDate,
        status: "done",
        turnFrom: 0,
        turnTo: 0,
      });
    }

    return s!;
  }

  // ────────────────────────────────────────────────────────────────
  // 1. 日期工具纯函数测试
  // ────────────────────────────────────────────────────────────────
  describe("纯函数日期计算", () => {
    it("addDays 正确计算跨月与跨年", () => {
      expect(addDays("2026-11-01", 1)).toBe("2026-11-02");
      expect(addDays("2026-11-30", 1)).toBe("2026-12-01");
      expect(addDays("2026-12-31", 1)).toBe("2027-01-01");
      expect(addDays("2026-02-28", 1)).toBe("2026-03-01"); // 非闰年
      expect(addDays("2024-02-28", 1)).toBe("2024-02-29"); // 闰年
    });

    it("generateDateSequence 生成严格升序日期列表", () => {
      const list = generateDateSequence("2026-11-01", "2026-11-04");
      expect(list).toEqual(["2026-11-01", "2026-11-02", "2026-11-03", "2026-11-04"]);
      expect(generateDateSequence("2026-11-05", "2026-11-04")).toEqual([]);
    });
  });

  // ────────────────────────────────────────────────────────────────
  // 2. GET /api/saves/:id/catch-up 只读规划与门禁测试
  // ────────────────────────────────────────────────────────────────
  describe("GET /api/saves/:id/catch-up 只读规划", () => {
    it("GET: 401 未登录", async () => {
      state.user = null;
      const res = await GET(new Request("http://localhost/api/saves/invalid-id/catch-up"), {
        params: Promise.resolve({ id: "invalid-id" }),
      });
      expect(res.status).toBe(401);
    });

    it("GET: 404 他人存档或不存在", async () => {
      const s = await createSaveFixture({ userId: otherUserId });
      const res = await GET(new Request(`http://localhost/api/saves/${s.id}/catch-up`), {
        params: Promise.resolve({ id: s.id }),
      });
      expect(res.status).toBe(404);
    });

    it("GET: 409 非 lazy 推进方式拒绝补算", async () => {
      const s = await createSaveFixture({ advanceMode: "off" });
      const res = await GET(new Request(`http://localhost/api/saves/${s.id}/catch-up`), {
        params: Promise.resolve({ id: s.id }),
      });
      expect(res.status).toBe(409);
      const body = await res.json();
      expect(body.error).toContain("本存档推进方式未设置为「打开时补算」");
    });

    it("GET: 409 auto_on 为 false 拒绝补算并提示撤销影响", async () => {
      const s = await createSaveFixture({ advanceMode: "lazy", autoOn: false });
      const res = await GET(new Request(`http://localhost/api/saves/${s.id}/catch-up`), {
        params: Promise.resolve({ id: s.id }),
      });
      expect(res.status).toBe(409);
      const body = await res.json();
      expect(body.error).toContain("自动推进已因撤销而关闭，请重新开启");
    });

    it("GET: 409 cadence=slots 拒绝补算", async () => {
      const s = await createSaveFixture({ cadence: "slots" });
      const res = await GET(new Request(`http://localhost/api/saves/${s.id}/catch-up`), {
        params: Promise.resolve({ id: s.id }),
      });
      expect(res.status).toBe(409);
      const body = await res.json();
      expect(body.error).toContain("本存档的节律暂不支持网页推进");
    });

    it("GET: 零数据库写入保证（纯只读，前后数据完全无任何变化）", async () => {
      const s = await createSaveFixture({ lastSlotDate: "2026-11-05" });

      const countBefore = {
        save: (await db.select().from(save)).length,
        tickRun: (await db.select().from(tickRun)).length,
        saveFile: (await db.select().from(saveFile)).length,
        eventLog: (await db.select().from(eventLog)).length,
      };

      const res = await GET(new Request(`http://localhost/api/saves/${s.id}/catch-up`), {
        params: Promise.resolve({ id: s.id }),
      });
      expect(res.status).toBe(200);

      const countAfter = {
        save: (await db.select().from(save)).length,
        tickRun: (await db.select().from(tickRun)).length,
        saveFile: (await db.select().from(saveFile)).length,
        eventLog: (await db.select().from(eventLog)).length,
      };

      expect(countAfter).toEqual(countBefore);
    });

    it("GET: 正常计算补算计划（返回 pendingSlots, pendingXun, capped, abandonedSlots 等）", async () => {
      // 模拟当前时钟为 2026-11-05
      process.env.XCHAO_NOW = "2026-11-05T12:00:00";
      try {
        // 上次推进是 2026-11-02，积压 11-03, 11-04, 11-05 共 3 天
        const s = await createSaveFixture({ lastSlotDate: "2026-11-02", xunPerTick: 1 });
        const res = await GET(new Request(`http://localhost/api/saves/${s.id}/catch-up`), {
          params: Promise.resolve({ id: s.id }),
        });
        expect(res.status).toBe(200);
        const body = await res.json();
        expect(body.data).toEqual({
          pendingSlots: 3,
          pendingXun: 3,
          capped: false,
          abandonedSlots: 0,
          fromDate: "2026-11-03",
          toDate: "2026-11-05",
          skipEdictMayReduce: true,
          undoBlockedAfter: true,
        });
      } finally {
        delete process.env.XCHAO_NOW;
      }
    });

    it("GET: 90 旬上限截断（断流半年 180 天只补 90 旬，更早的直接放弃）", async () => {
      process.env.XCHAO_NOW = "2026-11-05T12:00:00";
      try {
        // 上次推进为 180 天前（约 2026-05-09）
        const pastDate = addDays("2026-11-05", -180);
        const s = await createSaveFixture({ lastSlotDate: pastDate, xunPerTick: 1 });

        const res = await GET(new Request(`http://localhost/api/saves/${s.id}/catch-up`), {
          params: Promise.resolve({ id: s.id }),
        });
        expect(res.status).toBe(200);
        const body = await res.json();

        expect(body.data.capped).toBe(true);
        expect(body.data.pendingSlots).toBe(90);
        expect(body.data.pendingXun).toBe(90);
        expect(body.data.abandonedSlots).toBe(90); // 180 - 90 = 90
        expect(body.data.fromDate).toBe(addDays("2026-11-05", -89));
        expect(body.data.toDate).toBe("2026-11-05");
      } finally {
        delete process.env.XCHAO_NOW;
      }
    });

    it("GET: 每 tick 3 旬时上限为 30 个 slot（30 * 3 = 90 旬）", async () => {
      process.env.XCHAO_NOW = "2026-11-05T12:00:00";
      try {
        const pastDate = addDays("2026-11-05", -60);
        const s = await createSaveFixture({ lastSlotDate: pastDate, xunPerTick: 3 });

        const res = await GET(new Request(`http://localhost/api/saves/${s.id}/catch-up`), {
          params: Promise.resolve({ id: s.id }),
        });
        expect(res.status).toBe(200);
        const body = await res.json();

        expect(body.data.capped).toBe(true);
        expect(body.data.pendingSlots).toBe(30); // 90 / 3 = 30
        expect(body.data.pendingXun).toBe(90);
        expect(body.data.abandonedSlots).toBe(30); // 60 - 30 = 30
      } finally {
        delete process.env.XCHAO_NOW;
      }
    });
  });

  // ────────────────────────────────────────────────────────────────
  // 3. POST /api/saves/:id/catch-up 执行测试
  // ────────────────────────────────────────────────────────────────
  describe("POST /api/saves/:id/catch-up 执行", () => {
    it("POST: 严格升序与独立事务推进（逐日加版本、记录 tick_run）", async () => {
      process.env.XCHAO_NOW = "2026-11-04T12:00:00";
      try {
        // 上次推进 2026-11-01，待补 11-02, 11-03, 11-04 共 3 天
        const s = await createSaveFixture({ lastSlotDate: "2026-11-01", xunPerTick: 1, version: 10, turn: 0 });

        const res = await POST(
          new Request(`http://localhost/api/saves/${s.id}/catch-up`, { method: "POST" }),
          { params: Promise.resolve({ id: s.id }) },
        );
        expect(res.status).toBe(200);
        const body = await res.json();

        expect(body.data.done).toBe(true);
        expect(body.data.advancedSlots).toBe(3);
        expect(body.data.advancedXun).toBe(3);
        expect(body.data.remainingSlots).toBe(0);
        expect(body.data.turn).toBe(3);

        // 验证版本号：每次独立 transaction 递增 1，3 槽共递增 3（10 -> 13）
        const [saveRow] = await db.select().from(save).where(eq(save.id, s.id));
        expect(saveRow!.version).toBe(13);

        // 验证 tick_run 中每个槽严格升序记录为 done
        const tickRows = await db
          .select()
          .from(tickRun)
          .where(eq(tickRun.saveId, s.id))
          .orderBy(asc(tickRun.slot));

        // 11-01 (初始), 11-02, 11-03, 11-04
        expect(tickRows.map((r) => r.slot)).toEqual([
          "2026-11-01",
          "2026-11-02",
          "2026-11-03",
          "2026-11-04",
        ]);
        expect(tickRows.every((r) => r.status === "done")).toBe(true);
      } finally {
        delete process.env.XCHAO_NOW;
      }
    });

    it("POST: 90 旬上限执行（直接放弃早于 90 旬的槽，引擎记录缺槽 missed）", async () => {
      process.env.XCHAO_NOW = "2026-11-05T12:00:00";
      try {
        // 断流 100 天，上限 90 天，丢弃前 10 天
        const pastDate = addDays("2026-11-05", -100);
        const s = await createSaveFixture({ lastSlotDate: pastDate, xunPerTick: 1 });

        const res = await POST(
          new Request(`http://localhost/api/saves/${s.id}/catch-up`, { method: "POST" }),
          { params: Promise.resolve({ id: s.id }) },
        );
        expect(res.status).toBe(200);
        const body = await res.json();

        expect(body.data.done).toBe(true);
        expect(body.data.advancedSlots).toBe(90);

        // 检查 tick_run 中是否持久化了放弃槽位的 missed 记录
        const missedRows = await db
          .select()
          .from(tickRun)
          .where(and(eq(tickRun.saveId, s.id), eq(tickRun.status, "missed")));

        // 引擎在推进第一槽时会把断流的缺口记为缺
        expect(missedRows.length).toBeGreaterThan(0);
      } finally {
        delete process.env.XCHAO_NOW;
      }
    }, 60_000);

    it("函数级: 时间预算截断与分批断点续跑（预算耗尽返回 done: false，再次调用从断点继续补全）", async () => {
      process.env.XCHAO_NOW = "2026-11-04T12:00:00";
      try {
        // 待补 11-02, 11-03, 11-04 共 3 槽
        const s = await createSaveFixture({ lastSlotDate: "2026-11-01", xunPerTick: 1 });

        // 第一次调用：测试专用 options 设置极小预算，执行完第 1 槽后预算用尽截断退出
        const result1 = await executeCatchUp(db, s.id, ownerId, { totalBudgetMs: 50, perSlotBudgetMs: 5000 });
        expect(result1.done).toBe(false);
        expect(result1.advancedSlots).toBe(1);
        expect(result1.remainingSlots).toBe(2);

        // 第二次调用：正常预算，从第 2 槽继续推进剩余 2 槽直到完成
        const result2 = await executeCatchUp(db, s.id, ownerId);
        expect(result2.done).toBe(true);
        expect(result2.advancedSlots).toBe(2);
        expect(result2.remainingSlots).toBe(0);
      } finally {
        delete process.env.XCHAO_NOW;
      }
    });

    it("POST: 路由完全忽略客户端传入的预算参数（传入超大预算或 0 均不生效，仍按默认常量运行）", async () => {
      process.env.XCHAO_NOW = "2026-11-04T12:00:00";
      try {
        // 待补 11-02, 11-03, 11-04 共 3 槽
        const s = await createSaveFixture({ lastSlotDate: "2026-11-01", xunPerTick: 1 });

        // 客户端尝试传入超大预算 99999999
        const res = await POST(
          new Request(`http://localhost/api/saves/${s.id}/catch-up`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ totalBudgetMs: 99999999, perSlotBudgetMs: 0 }),
          }),
          { params: Promise.resolve({ id: s.id }) },
        );
        expect(res.status).toBe(200);
        const body = await res.json();
        expect(body.ok).toBe(true);
        expect(body.data.done).toBe(true);
        expect(body.data.advancedSlots).toBe(3);
        expect(body.data.remainingSlots).toBe(0);

        // 客户端尝试传入微小预算 0（若生效会导致在跑完第 1 槽后立即截断并返回 done: false）
        const s2 = await createSaveFixture({ lastSlotDate: "2026-11-01", xunPerTick: 1 });
        const resZero = await POST(
          new Request(`http://localhost/api/saves/${s2.id}/catch-up`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ totalBudgetMs: 0, perSlotBudgetMs: 5000 }),
          }),
          { params: Promise.resolve({ id: s2.id }) },
        );
        expect(resZero.status).toBe(200);
        const bodyZero = await resZero.json();
        expect(bodyZero.ok).toBe(true);
        expect(bodyZero.data.done).toBe(true);
        expect(bodyZero.data.advancedSlots).toBe(3);
      } finally {
        delete process.env.XCHAO_NOW;
      }
    });
  });

  // ────────────────────────────────────────────────────────────────
  // 4. 真实本地 PostgreSQL 双标签页并发测试
  // ────────────────────────────────────────────────────────────────
  describe("真实本地 PostgreSQL 双标签页并发测试", () => {
    const sqlClient = postgres(pgUrl, { max: 10, prepare: false });
    const realDb = drizzlePostgres(sqlClient, { schema });
    const realUserId = "00000000-0000-0000-0000-000000000077";
    const realSaveId = "a0000000-0000-0000-0000-000000000077";

    async function cleanupRealPg() {
      if (!pgAvailable) return;
      await sqlClient`DELETE FROM tick_run WHERE save_id = ${realSaveId}`;
      await sqlClient`DELETE FROM world_state WHERE save_id = ${realSaveId}`;
      await sqlClient`DELETE FROM save_file WHERE save_id = ${realSaveId}`;
      await sqlClient`DELETE FROM event_log WHERE save_id = ${realSaveId}`;
      await sqlClient`DELETE FROM save WHERE id = ${realSaveId}`;
      await sqlClient`DELETE FROM app_user WHERE id = ${realUserId}`;
    }

    beforeEach(async () => {
      if (!pgAvailable) return;
      await cleanupRealPg();

      await sqlClient`INSERT INTO app_user (id, email) VALUES (${realUserId}, 'concurrent-catchup@test.local') ON CONFLICT DO NOTHING`;
      await sqlClient`INSERT INTO save (id, user_id, name, rules_version, version, advance_mode, auto_on, archived)
        VALUES (${realSaveId}, ${realUserId}, 'Concurrent Catch-Up Save', 'v1.2-s0-a2f4c0c', 1, 'lazy', true, false)`;

      const world = JSON.parse(JSON.stringify(baseWorld)) as Record<string, any>;
      world.date = "嘉靖元年正月上旬";
      world.turn = 0;
      world.auto = JSON.parse(JSON.stringify(autoBase));
      world.auto.cfg = {
        ...world.auto.cfg,
        cadence: "day",
        xun_per_tick: 1,
        every_days: 1,
        skip_if_edict: 0,
      };
      world.auto.last_adv = {
        date: "2026-11-01",
        turn: 0,
        kind: "tick",
      };

      const files: Record<string, Buffer> = {
        "world.json": Buffer.from(JSON.stringify(world, null, 2), "utf8"),
        "log.md": Buffer.from("# 起居注\n\n- R0 嘉靖元年正月上旬｜新局开启\n", "utf8"),
      };
      await realDb.transaction((tx) => writeDir(tx, realSaveId, files));

      await sqlClient`INSERT INTO tick_run (save_id, slot, status, turn_from, turn_to)
        VALUES (${realSaveId}, '2026-11-01', 'done', 0, 0)`;

      state.db = realDb;
      state.user = { id: realUserId, role: "player" };
    });

    afterAll(async () => {
      await cleanupRealPg().catch(() => {});
      await sqlClient.end({ timeout: 1 }).catch(() => {});
    });

    it.skipIf(!pgAvailable)(
      "双标签页并发调 POST /api/saves/:id/catch-up：依赖 acquireTickRun 互斥，每个 slot 严格推进一次，零 500",
      async () => {
        // 模拟今天为 2026-11-03（待补 11-02, 11-03 共 2 槽）
        process.env.XCHAO_NOW = "2026-11-03T12:00:00";
        try {
          const reqTab1 = new Request(`http://localhost/api/saves/${realSaveId}/catch-up`, {
            method: "POST",
            headers: { "Idempotency-Key": "tab-1-key" },
          });
          const reqTab2 = new Request(`http://localhost/api/saves/${realSaveId}/catch-up`, {
            method: "POST",
            headers: { "Idempotency-Key": "tab-2-key" },
          });

          // 两个标签页几乎同时触发 POST catch-up
          const [res1, res2] = await Promise.all([
            POST(reqTab1, { params: Promise.resolve({ id: realSaveId }) }),
            POST(reqTab2, { params: Promise.resolve({ id: realSaveId }) }),
          ]);

          expect(res1.status).toBe(200);
          expect(res2.status).toBe(200);

          const body1 = await res1.json();
          const body2 = await res2.json();

          // 两个标签页推进的槽位之和严格等于 2，绝不多推！
          const totalAdvanced = body1.data.advancedSlots + body2.data.advancedSlots;
          expect(totalAdvanced).toBe(2);

          // 最终版本递增严格为 2（从 1 递增到 3）
          const [saveRow] = await sqlClient`SELECT version FROM save WHERE id = ${realSaveId}`;
          expect(Number(saveRow!.version)).toBe(3);

          // tick_run 表针对 11-02 与 11-03 状态严格为 done，且各自仅 1 条记录
          const runs = await sqlClient`SELECT slot, status FROM tick_run WHERE save_id = ${realSaveId} AND slot IN ('2026-11-02', '2026-11-03') ORDER BY slot ASC`;
          expect(runs.length).toBe(2);
          expect(runs[0]!.slot).toBe("2026-11-02");
          expect(runs[0]!.status).toBe("done");
          expect(runs[1]!.slot).toBe("2026-11-03");
          expect(runs[1]!.status).toBe("done");
        } finally {
          delete process.env.XCHAO_NOW;
        }
      },
      60_000,
    );
  });
});
