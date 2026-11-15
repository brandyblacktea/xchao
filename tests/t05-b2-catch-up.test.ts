import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from "vitest";
import { PGlite } from "@electric-sql/pglite";
import { and, asc, eq } from "drizzle-orm";
import { drizzle } from "drizzle-orm/pglite";
import { drizzle as drizzlePostgres } from "drizzle-orm/postgres-js";
import postgres from "postgres";
import { execFileSync } from "node:child_process";
import crypto from "node:crypto";
import { readFileSync, mkdtempSync, rmSync } from "node:fs";
import path from "node:path";
import os from "node:os";

import * as schema from "@/db/schema";
import { appUser, eventLog, idempotency, save, saveFile, tickRun, worldState } from "@/db/schema";
import { dirToPayload, loadDir, loadFiles, writeDir } from "@/engine-client/dir";
import { callEngine } from "@/engine-client/client";
import { dispatchInSaveTx } from "@/engine-client/dispatch";
import { isJ9CatchupSupportedArtifact } from "@/engine-client/tick-run";
import { GET, POST } from "@/app/api/saves/[id]/catch-up/route";
import { POST as postCos } from "@/app/api/saves/[id]/org/zonghui/cos/route";
import { addDays, executeCatchUp, generateDateSequence } from "@/lib/cron/catch-up";
import { PlayerFacingError } from "@/lib/api-error";
import { ORG_SCHEMA_VERSION, type OrgExt } from "@/lib/org/schema";
import { SEED_VERSION, stableId } from "@/lib/org/seed";
import { readVersionBindingFromDir } from "@/lib/versioning/gate";
import { getEngineArtifact, getEngineManifest } from "@/lib/versioning/manifest";
import type { VersionBindingRecord } from "@/lib/versioning/schema";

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
  let baseWorldWithZh: Record<string, any>;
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
    try {
      const file = path.join(dir, "world.json");
      execFileSync("python3", ["sim.py", "--world", file, "init", "--force", "--p4"]);
      execFileSync("python3", ["sim.py", "--world", file, "roster", "init", "--by", "董事会"]);
      baseWorld = JSON.parse(readFileSync(file, "utf8"));

      const zhFile = path.join(dir, "world-zh.json");
      execFileSync("python3", ["sim.py", "--world", zhFile, "init", "--force", "--p4"]);
      execFileSync("python3", ["sim.py", "--world", zhFile, "roster", "init", "--by", "董事会"]);
      execFileSync("python3", ["sim.py", "--world", zhFile, "zh", "on", "--by", "董事会"]);
      baseWorldWithZh = JSON.parse(readFileSync(zhFile, "utf8"));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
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

  /** 构造带名册人物的最小 org_ext 映射，用于验证补算不触发误清空收件箱的重投逻辑 */
  function makeTestOrgExt(namespace: string): OrgExt {
    const u = (name: string) => stableId(namespace, "u", name);
    const p = (org: string, post: string) => stableId(namespace, "p", JSON.stringify([org, post]));
    const c = (name: string) => stableId(namespace, "c", name);
    const a = (name: string, org: string, post: string) => stableId(namespace, "a", JSON.stringify([name, org, post]));
    return {
      schemaVersion: ORG_SCHEMA_VERSION,
      revision: 1,
      enabledAtTurn: 0,
      source: `seed-v${SEED_VERSION}`,
      units: [{ id: u("朝廷"), name: "朝廷", parentId: null, kind: "court", status: "active" }],
      positions: [
        { id: p("朝廷", "户部"), unitId: u("朝廷"), name: "户部", maxHolders: 1 },
        { id: p("朝廷", "司礼监"), unitId: u("朝廷"), name: "司礼监", maxHolders: 1 },
      ],
      characters: [
        { id: c("顾惜珠"), engineName: "顾惜珠", status: "active" },
        { id: c("魏芷凝"), engineName: "魏芷凝", status: "active" },
      ],
      appointments: [
        { id: a("顾惜珠", "朝廷", "户部"), characterId: c("顾惜珠"), positionId: p("朝廷", "户部"), startTurn: 0, primary: true, source: "seed", status: "active" },
        { id: a("魏芷凝", "朝廷", "司礼监"), characterId: c("魏芷凝"), positionId: p("朝廷", "司礼监"), startTurn: 0, primary: true, source: "seed", status: "active" },
      ],
      powers: [],
      grants: [],
      restrictions: [],
      requirements: [],
      flowRoles: [],
      legacyBindings: [],
    };
  }

  /** 构造符合现有路由签名算法的完整 explicit_upgrade 版本绑定文件 */
  function buildExplicitBindingBuffer(input: {
    saveId: string;
    userId: string;
    artifactId: string;
    boundAtSaveVersion: number;
    boundAtTurn: number;
    worldBytes: Buffer;
  }): Buffer {
    const artifact = getEngineArtifact(input.artifactId);
    if (!artifact) {
      throw new Error(`测试夹具找不到制品 ${input.artifactId}`);
    }
    const boundStateDigest = `sha256:${crypto.createHash("sha256").update(input.worldBytes).digest("hex")}`;
    const unsigned: Omit<VersionBindingRecord, "signature"> = {
      schemaVersion: "v1",
      saveId: input.saveId,
      userId: input.userId,
      originKind: "explicit_upgrade",
      boundAtSaveVersion: input.boundAtSaveVersion,
      boundAtTurn: input.boundAtTurn,
      priorDeclaredRef: null,
      artifactId: artifact.artifactId,
      commitSha: artifact.commitSha,
      pythonTreeDigest: artifact.pythonTreeDigest,
      tsAdapterId: artifact.tsAdapter.id,
      tsAdapterDigest: artifact.tsAdapter.digest,
      configDigest: artifact.configDigest,
      boundStateDigest,
      dataFormatVersions: artifact.dataFormatVersions,
      rngSpec: artifact.rngSpec,
    };
    const signature = `sha256:${crypto.createHash("sha256").update(JSON.stringify(unsigned)).digest("hex")}`;
    const fullRecord: VersionBindingRecord = { ...unsigned, signature };
    return Buffer.from(JSON.stringify(fullRecord, null, 2), "utf8");
  }

  async function createSaveFixture(opts?: {
    userId?: string;
    rulesVersion?: string;
    bindingArtifactId?: string;
    advanceMode?: "off" | "lazy" | "background";
    autoOn?: boolean;
    cadence?: "day" | "slots";
    xunPerTick?: number;
    everyDays?: number;
    lastSlotDate?: string;
    version?: number;
    turn?: number;
    withOrgExt?: boolean;
    withZai?: boolean;
  }) {
    const targetUserId = opts?.userId ?? ownerId;
    const initialVersion = opts?.version ?? 1;
    const initialTurn = opts?.turn ?? 0;
    const [s] = await db
      .insert(save)
      .values({
        userId: targetUserId,
        name: "Test Catch-Up Save",
        rulesVersion: opts?.rulesVersion ?? "v1.4.1-j9-f1bfc0f",
        version: initialVersion,
        advanceMode: opts?.advanceMode ?? "lazy",
        autoOn: opts?.autoOn ?? true,
        archived: false,
      })
      .returning();

    const world = JSON.parse(JSON.stringify(baseWorld)) as Record<string, any>;
    world.date = "嘉靖元年正月上旬";
    world.turn = initialTurn;
    world.auto = JSON.parse(JSON.stringify(autoBase));
    world.auto.cfg = {
      ...world.auto.cfg,
      cadence: opts?.cadence ?? "day",
      xun_per_tick: opts?.xunPerTick ?? 1,
      every_days: opts?.everyDays ?? 1,
      skip_if_edict: 0,
    };

    if (opts?.withOrgExt) {
      world.org_ext = makeTestOrgExt(s!.id);
    }
    if (opts?.withZai) {
      world.flags = { ...(world.flags ?? {}), zai: { 北直隶: 2 } };
    }

    if (opts?.lastSlotDate) {
      world.auto.last_adv = {
        date: opts.lastSlotDate,
        turn: initialTurn,
        kind: "tick",
      };
    }

    const worldBytes = Buffer.from(JSON.stringify(world, null, 2), "utf8");
    const files: Record<string, Buffer> = {
      "world.json": worldBytes,
      "log.md": Buffer.from("# 起居注\n\n- R0 嘉靖元年正月上旬｜新局开启\n", "utf8"),
    };
    if (opts?.bindingArtifactId) {
      files["system/version_binding.json"] = buildExplicitBindingBuffer({
        saveId: s!.id,
        userId: targetUserId,
        artifactId: opts.bindingArtifactId,
        boundAtSaveVersion: initialVersion,
        boundAtTurn: initialTurn,
        worldBytes,
      });
    }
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
    it("POST: 单块补算写入 ticks.jsonl / tick_run / event_log 并递增一次版本", async () => {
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

        // 单块补算在同一事务内落库，3 槽共递增 1 次版本（10 -> 11）
        const [saveRow] = await db.select().from(save).where(eq(save.id, s.id));
        expect(saveRow!.version).toBe(11);
        expect(saveRow!.lastKind).toBe("tick");

        // 验证 ticks.jsonl 记录 "r": "补" 且 wake: []
        const loadedAfter = await loadFiles(db, s.id, ["ticks.jsonl"]);
        expect(loadedAfter["ticks.jsonl"]).toBeDefined();
        const ticksRows = loadedAfter["ticks.jsonl"]!
          .toString("utf8")
          .trim()
          .split("\n")
          .filter(Boolean)
          .map((l) => JSON.parse(l) as Record<string, any>);
        const catchupTickRows = ticksRows.filter((r) => ["2026-11-02", "2026-11-03", "2026-11-04"].includes(r.slot));
        expect(catchupTickRows.map((r) => r.slot)).toEqual(["2026-11-02", "2026-11-03", "2026-11-04"]);
        expect(catchupTickRows.every((r) => r.r === "补" && Array.isArray(r.wake) && r.wake.length === 0)).toBe(true);

        // 验证 tick_run 中每个槽严格同步为 done，且 turnFrom/turnTo/woke 正确
        const tickRows = await db
          .select()
          .from(tickRun)
          .where(eq(tickRun.saveId, s.id))
          .orderBy(asc(tickRun.slot));

        expect(tickRows.map((r) => r.slot)).toEqual([
          "2026-11-01",
          "2026-11-02",
          "2026-11-03",
          "2026-11-04",
        ]);
        expect(tickRows.every((r) => r.status === "done")).toBe(true);
        expect(tickRows.slice(1).map((r) => ({ slot: r.slot, from: r.turnFrom, to: r.turnTo, woke: r.woke }))).toEqual([
          { slot: "2026-11-02", from: 0, to: 1, woke: [] },
          { slot: "2026-11-03", from: 1, to: 2, woke: [] },
          { slot: "2026-11-04", from: 2, to: 3, woke: [] },
        ]);

        // 验证 event_log 已同步写入 3 条新增起居注行（kind = "空旬"）
        const eventRows = await db
          .select()
          .from(eventLog)
          .where(eq(eventLog.saveId, s.id))
          .orderBy(asc(eventLog.seq));
        expect(eventRows.length).toBe(3);
        expect(eventRows.every((e) => e.kind === "空旬")).toBe(true);
        expect(eventRows.map((e) => e.turn)).toEqual([1, 2, 3]);

        // 验证后续 GET /api/saves/:id/catch-up 待补为 0
        const getAfter = await GET(new Request(`http://localhost/api/saves/${s.id}/catch-up`), {
          params: Promise.resolve({ id: s.id }),
        });
        expect(getAfter.status).toBe(200);
        const getAfterBody = await getAfter.json();
        expect(getAfterBody.data.pendingSlots).toBe(0);
        expect(getAfterBody.data.pendingXun).toBe(0);
      } finally {
        delete process.env.XCHAO_NOW;
      }
    });

    it("POST: 开启 org_ext 且补算期产生事件时，单块完成 5 槽补算并完整保留 inbox/*.jsonl 与 world.auto.defer", async () => {
      process.env.XCHAO_NOW = "2026-11-06T12:00:00";
      try {
        const s = await createSaveFixture({
          lastSlotDate: "2026-11-01",
          xunPerTick: 1,
          version: 5,
          turn: 0,
          withOrgExt: true,
          withZai: true,
        });

        const res = await POST(
          new Request(`http://localhost/api/saves/${s.id}/catch-up`, { method: "POST" }),
          { params: Promise.resolve({ id: s.id }) },
        );
        expect(res.status).toBe(200);
        const body = await res.json();
        expect(body.data.done).toBe(true);
        expect(body.data.advancedSlots).toBe(5);
        expect(body.data.advancedXun).toBe(5);
        expect(body.data.turn).toBe(5);

        // 版本递增一次（5 -> 6）
        const [saveRow] = await db.select().from(save).where(eq(save.id, s.id));
        expect(saveRow!.version).toBe(6);

        // 引擎补算期间写入的 inbox/*.jsonl 必须完整保留，不得被 redeliverEngineEvents 清空
        const dirAfter = await loadDir(db, s.id);
        const inboxEntries = Object.entries(dirAfter).filter(
          ([p]) => p.startsWith("inbox/") && p.endsWith(".jsonl"),
        );
        const nonEmptyInboxLines = inboxEntries.flatMap(([, buf]) =>
          buf
            .toString("utf8")
            .split("\n")
            .map((l) => l.trim())
            .filter(Boolean),
        );
        expect(nonEmptyInboxLines.length).toBeGreaterThan(0);

        // world.auto.defer 完整保留（包含补算期间延后处理的事件/状态），world.auto.woke 为空
        expect(dirAfter["world.json"]).toBeDefined();
        const updatedWorld = JSON.parse(dirAfter["world.json"]!.toString("utf8")) as Record<string, any>;
        expect(Array.isArray(updatedWorld.auto?.defer)).toBe(true);
        expect(updatedWorld.auto.defer.length).toBeGreaterThan(0);
        expect(updatedWorld.auto?.woke ?? {}).toEqual({});

        // ticks.jsonl、tick_run、event_log 与后续 GET 全部一致
        const expectedSlots = ["2026-11-02", "2026-11-03", "2026-11-04", "2026-11-05", "2026-11-06"];
        expect(dirAfter["ticks.jsonl"]).toBeDefined();
        const ticksRows = dirAfter["ticks.jsonl"]!
          .toString("utf8")
          .trim()
          .split("\n")
          .filter(Boolean)
          .map((l) => JSON.parse(l) as Record<string, any>)
          .filter((r) => expectedSlots.includes(r.slot));
        expect(ticksRows.length).toBe(5);
        expect(ticksRows.every((r) => r.r === "补" && Array.isArray(r.wake) && r.wake.length === 0)).toBe(true);

        const tickRows = await db
          .select()
          .from(tickRun)
          .where(eq(tickRun.saveId, s.id))
          .orderBy(asc(tickRun.slot));
        expect(tickRows.map((r) => r.slot)).toEqual(["2026-11-01", ...expectedSlots]);
        expect(tickRows.every((r) => r.status === "done")).toBe(true);

        const eventRows = await db
          .select()
          .from(eventLog)
          .where(eq(eventLog.saveId, s.id))
          .orderBy(asc(eventLog.seq));
        expect(eventRows.length).toBe(5);
        expect(eventRows.every((e) => e.kind === "空旬")).toBe(true);

        const getAfter = await GET(new Request(`http://localhost/api/saves/${s.id}/catch-up`), {
          params: Promise.resolve({ id: s.id }),
        });
        expect(getAfter.status).toBe(200);
        const getAfterBody = await getAfter.json();
        expect(getAfterBody.data.pendingSlots).toBe(0);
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

        // 检查 tick_run 中是否持久化了放弃槽位的 missed 记录与补算完成的 done 记录
        const missedRows = await db
          .select()
          .from(tickRun)
          .where(and(eq(tickRun.saveId, s.id), eq(tickRun.status, "missed")));
        expect(missedRows.length).toBe(10);

        const doneRows = await db
          .select()
          .from(tickRun)
          .where(and(eq(tickRun.saveId, s.id), eq(tickRun.status, "done")));
        // 初始 1 槽 + 本次补算 90 槽
        expect(doneRows.length).toBe(91);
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

    it("函数级: 引擎零字节变化时不写库不递增版本且不记台账（幂等重复补算）", async () => {
      process.env.XCHAO_NOW = "2026-11-03T12:00:00";
      try {
        const s = await createSaveFixture({ lastSlotDate: "2026-11-01", xunPerTick: 1, version: 1 });
        const first = await executeCatchUp(db, s.id, ownerId);
        expect(first.done).toBe(true);
        expect(first.advancedSlots).toBe(2);

        const [saveAfterFirst] = await db.select().from(save).where(eq(save.id, s.id));
        expect(saveAfterFirst!.version).toBe(2);

        const eventCountBefore = (await db.select().from(eventLog).where(eq(eventLog.saveId, s.id))).length;
        const tickCountBefore = (await db.select().from(tickRun).where(eq(tickRun.saveId, s.id))).length;
        const ledgerCountBefore = (await db.select().from(idempotency)).length;

        // 重复直接调用 dispatchInSaveTx(mode: "catchup") 到同一个 until 日期
        const repeatRes = await db.transaction((tx) =>
          dispatchInSaveTx(tx, {
            saveId: s.id,
            userId: ownerId,
            mode: "catchup",
            catchupUntil: "2026-11-03",
            catchupMaxXun: 90,
            rejectSlotsCadence: true,
          }),
        );

        expect(repeatRes.persisted).toBe(false);
        expect(repeatRes.version).toBe(2);

        const [saveAfterRepeat] = await db.select().from(save).where(eq(save.id, s.id));
        expect(saveAfterRepeat!.version).toBe(2);
        expect((await db.select().from(eventLog).where(eq(eventLog.saveId, s.id))).length).toBe(eventCountBefore);
        expect((await db.select().from(tickRun).where(eq(tickRun.saveId, s.id))).length).toBe(tickCountBefore);
        expect((await db.select().from(idempotency)).length).toBe(ledgerCountBefore);
      } finally {
        delete process.env.XCHAO_NOW;
      }
    });

    it("函数级: dispatchInSaveTx catchup 模式遇到 cadence=slots 时按门禁拒推", async () => {
      const s = await createSaveFixture({ cadence: "slots", lastSlotDate: "2026-11-01" });
      await expect(
        db.transaction((tx) =>
          dispatchInSaveTx(tx, {
            saveId: s.id,
            userId: ownerId,
            mode: "catchup",
            catchupUntil: "2026-11-03",
            catchupMaxXun: 90,
            rejectSlotsCadence: true,
          }),
        ),
      ).rejects.toThrowError(new PlayerFacingError("本存档的节律暂不支持网页推进"));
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
  // 3.5 历史制品绑定矩阵兼容回归（v1.2 / v1.3 / v1.4 与未绑定/v1.4.1 对照）
  // ────────────────────────────────────────────────────────────────
  describe("历史制品绑定矩阵兼容回归", () => {
    it("isJ9CatchupSupportedArtifact 严格按 artifactId 与 manifest 判定能力", () => {
      const currentId = getEngineManifest().currentArtifactId;
      expect(isJ9CatchupSupportedArtifact(undefined)).toBe(true);
      expect(isJ9CatchupSupportedArtifact(currentId)).toBe(true);
      expect(isJ9CatchupSupportedArtifact("v1.4.1-j9-f1bfc0f")).toBe(true);
      expect(isJ9CatchupSupportedArtifact("v1.2-s0-a2f4c0c")).toBe(false);
      expect(isJ9CatchupSupportedArtifact("v1.3-z6-210cda4")).toBe(false);
      expect(isJ9CatchupSupportedArtifact("v1.4-j2-4f3cf19")).toBe(false);
      expect(isJ9CatchupSupportedArtifact("v99-nonexistent")).toBe(false);
    });

    it.each([
      { artifactId: "v1.2-s0-a2f4c0c", label: "v1.2" },
      { artifactId: "v1.3-z6-210cda4", label: "v1.3" },
      { artifactId: "v1.4-j2-4f3cf19", label: "v1.4" },
    ])(
      "旧制品 $label（$artifactId，即便 rules_version 为 v1.4.1）按原逐槽 tick 补算 2 槽且不改绑定",
      async ({ artifactId }) => {
        process.env.XCHAO_NOW = "2026-11-03T12:00:00";
        try {
          // 刻意把 save.rulesVersion 设为新版本标签，验证路由依据只能是 system/version_binding.json
          const s = await createSaveFixture({
            rulesVersion: "v1.4.1-j9-f1bfc0f",
            bindingArtifactId: artifactId,
            lastSlotDate: "2026-11-01",
            xunPerTick: 1,
            version: 1,
            turn: 0,
          });
          const beforeBinding = await loadFiles(db, s.id, ["system/version_binding.json"]);
          const bindingBytesBefore = beforeBinding["system/version_binding.json"]!;
          expect(bindingBytesBefore).toBeDefined();

          const res = await POST(
            new Request(`http://localhost/api/saves/${s.id}/catch-up`, { method: "POST" }),
            { params: Promise.resolve({ id: s.id }) },
          );
          expect(res.status).toBe(200);
          const body = await res.json();
          expect(body.ok).toBe(true);
          expect(body.data.done).toBe(true);
          expect(body.data.advancedSlots).toBe(2);
          expect(body.data.advancedXun).toBe(2);
          expect(body.data.remainingSlots).toBe(0);
          expect(body.data.turn).toBe(2);

          // 旧制品走原逐槽 tick：2 槽各自独立事务提交，save.version 从 1 递增到 3
          const [saveRow] = await db.select().from(save).where(eq(save.id, s.id));
          expect(saveRow!.version).toBe(3);

          // ticks.jsonl 为原有逐槽 "推进" 语义，而非 J9 批量 "补"
          const afterFiles = await loadFiles(db, s.id, ["ticks.jsonl", "system/version_binding.json"]);
          const ticksRows = afterFiles["ticks.jsonl"]!
            .toString("utf8")
            .trim()
            .split("\n")
            .filter(Boolean)
            .map((l) => JSON.parse(l) as Record<string, any>)
            .filter((r) => ["2026-11-02", "2026-11-03"].includes(r.slot));
          expect(ticksRows.map((r) => r.slot)).toEqual(["2026-11-02", "2026-11-03"]);
          expect(ticksRows.every((r) => r.r === "推进")).toBe(true);

          // 严禁静默升级或篡改 system/version_binding.json
          expect(afterFiles["system/version_binding.json"]).toBeDefined();
          expect(Buffer.compare(afterFiles["system/version_binding.json"]!, bindingBytesBefore)).toBe(0);

          // tick_run 与 event_log 完整落库，且后续 GET 待补为 0
          const tickRows = await db
            .select()
            .from(tickRun)
            .where(eq(tickRun.saveId, s.id))
            .orderBy(asc(tickRun.slot));
          expect(tickRows.map((r) => r.slot)).toEqual(["2026-11-01", "2026-11-02", "2026-11-03"]);
          expect(tickRows.every((r) => r.status === "done")).toBe(true);

          const eventRows = await db
            .select()
            .from(eventLog)
            .where(eq(eventLog.saveId, s.id))
            .orderBy(asc(eventLog.seq));
          expect(eventRows.length).toBe(2);
          expect(eventRows.every((e) => e.kind === "空旬")).toBe(true);

          const getAfter = await GET(new Request(`http://localhost/api/saves/${s.id}/catch-up`), {
            params: Promise.resolve({ id: s.id }),
          });
          expect(getAfter.status).toBe(200);
          const getAfterBody = await getAfter.json();
          expect(getAfterBody.data.pendingSlots).toBe(0);
        } finally {
          delete process.env.XCHAO_NOW;
        }
      },
      30_000,
    );

    it("旧制品 v1.3-z6-210cda4 支持时间预算截断与断点续跑且保持绑定不变", async () => {
      process.env.XCHAO_NOW = "2026-11-04T12:00:00";
      try {
        const s = await createSaveFixture({
          rulesVersion: "v1.3-z6-210cda4",
          bindingArtifactId: "v1.3-z6-210cda4",
          lastSlotDate: "2026-11-01",
          xunPerTick: 1,
          version: 1,
          turn: 0,
        });
        const beforeBinding = (await loadFiles(db, s.id, ["system/version_binding.json"]))[
          "system/version_binding.json"
        ]!;

        const part1 = await executeCatchUp(db, s.id, ownerId, {
          totalBudgetMs: 50,
          perSlotBudgetMs: 5000,
        });
        expect(part1.done).toBe(false);
        expect(part1.advancedSlots).toBe(1);
        expect(part1.remainingSlots).toBe(2);

        const part2 = await executeCatchUp(db, s.id, ownerId);
        expect(part2.done).toBe(true);
        expect(part2.advancedSlots).toBe(2);
        expect(part2.remainingSlots).toBe(0);
        expect(part2.turn).toBe(3);

        const [saveRow] = await db.select().from(save).where(eq(save.id, s.id));
        expect(saveRow!.version).toBe(4); // 1 + 3 槽逐次提交

        const afterBinding = (await loadFiles(db, s.id, ["system/version_binding.json"]))[
          "system/version_binding.json"
        ]!;
        expect(Buffer.compare(afterBinding, beforeBinding)).toBe(0);
      } finally {
        delete process.env.XCHAO_NOW;
      }
    });

    it("dispatchInSaveTx 直接传 mode=catchup 遇到旧制品绑定时前置拒绝而不调用引擎", async () => {
      const s = await createSaveFixture({
        rulesVersion: "v1.4.1-j9-f1bfc0f",
        bindingArtifactId: "v1.3-z6-210cda4",
        lastSlotDate: "2026-11-01",
        version: 5,
      });
      await expect(
        db.transaction((tx) =>
          dispatchInSaveTx(tx, {
            saveId: s.id,
            userId: ownerId,
            mode: "catchup",
            catchupUntil: "2026-11-03",
            catchupMaxXun: 90,
            rejectSlotsCadence: true,
          }),
        ),
      ).rejects.toThrowError(new PlayerFacingError("规则制品 v1.3-z6-210cda4 不支持批量离线补算"));

      const [saveRow] = await db.select().from(save).where(eq(save.id, s.id));
      expect(saveRow!.version).toBe(5);
    });

    it("显式绑定 v1.4.1-j9-f1bfc0f（即便 rules_version 标为 v1.2）走 J9 单块批量补算且绑定不变", async () => {
      process.env.XCHAO_NOW = "2026-11-03T12:00:00";
      try {
        const s = await createSaveFixture({
          rulesVersion: "v1.2-s0-a2f4c0c",
          bindingArtifactId: "v1.4.1-j9-f1bfc0f",
          lastSlotDate: "2026-11-01",
          xunPerTick: 1,
          version: 1,
          turn: 0,
        });
        const beforeBinding = (await loadFiles(db, s.id, ["system/version_binding.json"]))[
          "system/version_binding.json"
        ]!;

        const res = await POST(
          new Request(`http://localhost/api/saves/${s.id}/catch-up`, { method: "POST" }),
          { params: Promise.resolve({ id: s.id }) },
        );
        expect(res.status).toBe(200);
        const body = await res.json();
        expect(body.data.done).toBe(true);
        expect(body.data.advancedSlots).toBe(2);
        expect(body.data.turn).toBe(2);

        // 单块批量补算仅递增 1 次版本（1 -> 2）
        const [saveRow] = await db.select().from(save).where(eq(save.id, s.id));
        expect(saveRow!.version).toBe(2);

        const afterFiles = await loadFiles(db, s.id, ["ticks.jsonl", "system/version_binding.json"]);
        const ticksRows = afterFiles["ticks.jsonl"]!
          .toString("utf8")
          .trim()
          .split("\n")
          .filter(Boolean)
          .map((l) => JSON.parse(l) as Record<string, any>)
          .filter((r) => ["2026-11-02", "2026-11-03"].includes(r.slot));
        expect(ticksRows.every((r) => r.r === "补" && Array.isArray(r.wake) && r.wake.length === 0)).toBe(true);
        expect(Buffer.compare(afterFiles["system/version_binding.json"]!, beforeBinding)).toBe(0);
      } finally {
        delete process.env.XCHAO_NOW;
      }
    });

    it("无 system/version_binding.json 的未绑定档（即便 rules_version 为 v1.2）沿用当前制品批量补算", async () => {
      process.env.XCHAO_NOW = "2026-11-03T12:00:00";
      try {
        const s = await createSaveFixture({
          rulesVersion: "v1.2-s0-a2f4c0c",
          lastSlotDate: "2026-11-01",
          xunPerTick: 1,
          version: 1,
          turn: 0,
        });

        const res = await POST(
          new Request(`http://localhost/api/saves/${s.id}/catch-up`, { method: "POST" }),
          { params: Promise.resolve({ id: s.id }) },
        );
        expect(res.status).toBe(200);
        const body = await res.json();
        expect(body.data.done).toBe(true);
        expect(body.data.advancedSlots).toBe(2);
        expect(body.data.turn).toBe(2);

        // 使用当前制品（manifest.currentArtifactId）单块补算，save.version 为 2，且不凭空写回 binding 文件
        const [saveRow] = await db.select().from(save).where(eq(save.id, s.id));
        expect(saveRow!.version).toBe(2);

        const afterFiles = await loadFiles(db, s.id, ["ticks.jsonl", "system/version_binding.json"]);
        expect(afterFiles["system/version_binding.json"]).toBeUndefined();
        const ticksRows = afterFiles["ticks.jsonl"]!
          .toString("utf8")
          .trim()
          .split("\n")
          .filter(Boolean)
          .map((l) => JSON.parse(l) as Record<string, any>)
          .filter((r) => ["2026-11-02", "2026-11-03"].includes(r.slot));
        expect(ticksRows.every((r) => r.r === "补" && Array.isArray(r.wake) && r.wake.length === 0)).toBe(true);
      } finally {
        delete process.env.XCHAO_NOW;
      }
    });

    it("R3 对照：历史槽 tick 自然生成 last_adv 晚于 ticks 最大槽日时，网页与直调引擎结果一致且零变化不写库", async () => {
      try {
        // 保持历史显式绑定 v1.4.1-j9-f1bfc0f，复现 R3 审阅场景：初始 2026-11-01
        const s = await createSaveFixture({
          rulesVersion: "v1.4.1-j9-f1bfc0f",
          bindingArtifactId: "v1.4.1-j9-f1bfc0f",
          lastSlotDate: "2026-11-01",
          xunPerTick: 1,
          everyDays: 1,
          version: 1,
          turn: 0,
        });

        // 执行历史槽，由真实引擎写入当前日期；不能假定回归运行日永远是 2026-11-15
        const tickRes = await db.transaction((tx) =>
          dispatchInSaveTx(tx, {
            saveId: s.id,
            userId: ownerId,
            mode: "tick",
            slot: "2026-11-02",
            rejectSlotsCadence: true,
          }),
        );
        expect(tickRes.persisted).toBe(true);
        expect(tickRes.turn).toBe(1);
        expect(tickRes.version).toBe(2);

        const dirBefore = await loadDir(db, s.id);
        const worldBeforeCatchup = JSON.parse(dirBefore["world.json"]!.toString("utf8")) as Record<string, any>;
        const engineDay = String(worldBeforeCatchup.auto?.last_adv?.date ?? "");
        expect(engineDay).toMatch(/^\d{4}-\d{2}-\d{2}$/);
        expect(engineDay > "2026-11-02").toBe(true);
        // 网页时钟与真实引擎的已观察日期对齐，不放宽生产环境的时间变量白名单。
        process.env.XCHAO_NOW = `${engineDay}T12:00:00`;
        expect(worldBeforeCatchup.auto?.last_adv).toMatchObject({
          date: engineDay,
          kind: "tick",
          turn: 1,
        });

        const tickCountBefore = (await db.select().from(tickRun).where(eq(tickRun.saveId, s.id))).length;
        const eventCountBefore = (await db.select().from(eventLog).where(eq(eventLog.saveId, s.id))).length;
        const idempotencyBefore = (await db.select().from(idempotency)).length;

        // 1. 直接对同一绑定、同一原始目录调用引擎 auto catchup --until <引擎当前日期>
        const directRes = await callEngine({
          argv: ["auto", "catchup", "--until", engineDay, "--max-xun", "90", "--json"],
          files: dirToPayload(dirBefore),
          artifactId: "v1.4.1-j9-f1bfc0f",
        });
        expect(directRes.code).toBe(0);
        const directSummary = JSON.parse(directRes.stdout) as Record<string, any>;
        expect(directSummary.done).toBe(true);
        expect(directSummary.advanced_slots).toBe(0);
        expect(directSummary.advanced_xun).toBe(0);
        expect(directSummary.turn).toBe(1);

        // 2. 直接经 dispatchInSaveTx(mode: "catchup") 原样透传 payload 调引擎：不改日期、零变化不写库
        const txCatchupRes = await db.transaction((tx) =>
          dispatchInSaveTx(tx, {
            saveId: s.id,
            userId: ownerId,
            mode: "catchup",
            catchupUntil: engineDay,
            catchupMaxXun: 90,
            rejectSlotsCadence: true,
          }),
        );
        expect(txCatchupRes.persisted).toBe(false);
        expect(txCatchupRes.version).toBe(2);
        expect(txCatchupRes.catchup?.done).toBe(true);
        expect(txCatchupRes.catchup?.advancedSlots).toBe(0);
        expect(txCatchupRes.catchup?.turn).toBe(1);

        // 3. 在同一份原始目录状态上调用实际网页 GET / POST /api/saves/:id/catch-up，必须与直调引擎一致
        const getRes = await GET(new Request(`http://localhost/api/saves/${s.id}/catch-up`), {
          params: Promise.resolve({ id: s.id }),
        });
        expect(getRes.status).toBe(200);
        const getBody = await getRes.json();
        expect(getBody.data.pendingSlots).toBe(0);
        expect(getBody.data.pendingXun).toBe(0);

        const webRes = await POST(
          new Request(`http://localhost/api/saves/${s.id}/catch-up`, { method: "POST" }),
          { params: Promise.resolve({ id: s.id }) },
        );
        expect(webRes.status).toBe(200);
        const webBody = await webRes.json();
        expect(webBody.ok).toBe(true);
        expect(webBody.data.done).toBe(directSummary.done);
        expect(webBody.data.advancedSlots).toBe(directSummary.advanced_slots);
        expect(webBody.data.advancedXun).toBe(directSummary.advanced_xun);
        expect(webBody.data.remainingSlots).toBe(directSummary.remaining_slots);
        expect(webBody.data.turn).toBe(directSummary.turn);

        // 4. 零变化不变式：版本、全部存档文件、tick_run、event_log、idempotency 台账均严格不变
        const [saveAfter] = await db.select().from(save).where(eq(save.id, s.id));
        expect(saveAfter!.version).toBe(2);

        const dirAfter = await loadDir(db, s.id);
        expect(Object.keys(dirAfter).sort()).toEqual(Object.keys(dirBefore).sort());
        for (const p of Object.keys(dirBefore)) {
          expect(Buffer.compare(dirAfter[p]!, dirBefore[p]!)).toBe(0);
        }

        expect((await db.select().from(tickRun).where(eq(tickRun.saveId, s.id))).length).toBe(tickCountBefore);
        expect((await db.select().from(eventLog).where(eq(eventLog.saveId, s.id))).length).toBe(eventCountBefore);
        expect((await db.select().from(idempotency)).length).toBe(idempotencyBefore);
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
    const sqlClient2 = postgres(pgUrl, { max: 5, prepare: false });
    const realDb2 = drizzlePostgres(sqlClient2, { schema });
    const realUserId = "00000000-0000-0000-0000-000000000077";
    const realSaveId = "a0000000-0000-0000-0000-000000000077";

    function createDeferred<T = void>() {
      let resolve!: (value: T | PromiseLike<T>) => void;
      let reject!: (reason?: unknown) => void;
      const promise = new Promise<T>((res, rej) => {
        resolve = res;
        reject = rej;
      });
      return { promise, resolve, reject };
    }

    function withTxInterception(
      baseDb: typeof realDb,
      hooks: {
        beforeTx?: (txIndex: number) => Promise<void>;
        beforeCommit?: (txIndex: number) => Promise<void>;
      },
    ): typeof realDb {
      let txIndex = 0;
      return new Proxy(baseDb, {
        get(target, prop, receiver) {
          if (prop === "transaction") {
            return async (cb: (tx: any) => Promise<any>, config?: any) => {
              txIndex += 1;
              const currentIndex = txIndex;
              if (hooks.beforeTx) {
                await hooks.beforeTx(currentIndex);
              }
              return target.transaction(async (tx) => {
                const res = await cb(tx);
                if (hooks.beforeCommit) {
                  await hooks.beforeCommit(currentIndex);
                }
                return res;
              }, config);
            };
          }
          const value = Reflect.get(target, prop, receiver);
          return typeof value === "function" ? value.bind(target) : value;
        },
      });
    }

    async function seedRealPgSave(opts?: {
      rulesVersion?: string;
      bindingArtifactId?: string;
      withZh?: boolean;
      withOrgExt?: boolean;
      withZai?: boolean;
      version?: number;
      lastSlotDate?: string;
    }) {
      await cleanupRealPg();

      const rulesVersion = opts?.rulesVersion ?? "v1.4.1-j9-f1bfc0f";
      const version = opts?.version ?? 1;
      const lastSlotDate = opts?.lastSlotDate ?? "2026-11-01";

      await sqlClient`INSERT INTO app_user (id, email) VALUES (${realUserId}, 'concurrent-catchup@test.local') ON CONFLICT DO NOTHING`;
      await sqlClient`INSERT INTO save (id, user_id, name, rules_version, version, advance_mode, auto_on, archived)
        VALUES (${realSaveId}, ${realUserId}, 'Concurrent Catch-Up Save', ${rulesVersion}, ${version}, 'lazy', true, false)`;

      const sourceWorld = opts?.withZh ? baseWorldWithZh : baseWorld;
      const world = JSON.parse(JSON.stringify(sourceWorld)) as Record<string, any>;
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
      if (opts?.withOrgExt) {
        world.org_ext = makeTestOrgExt(realSaveId);
      }
      if (opts?.withZai) {
        world.flags = { ...(world.flags ?? {}), zai: { 北直隶: 2 } };
      }
      world.auto.last_adv = {
        date: lastSlotDate,
        turn: 0,
        kind: "tick",
      };

      const worldBytes = Buffer.from(JSON.stringify(world, null, 2), "utf8");
      const files: Record<string, Buffer> = {
        "world.json": worldBytes,
        "log.md": Buffer.from("# 起居注\n\n- R0 嘉靖元年正月上旬｜新局开启\n", "utf8"),
        "ticks.jsonl": Buffer.from(
          JSON.stringify({ slot: lastSlotDate, r: "推进", at: `${lastSlotDate}T00:00:00` }) + "\n",
          "utf8",
        ),
      };
      if (opts?.bindingArtifactId) {
        files["system/version_binding.json"] = buildExplicitBindingBuffer({
          saveId: realSaveId,
          userId: realUserId,
          artifactId: opts.bindingArtifactId,
          boundAtSaveVersion: version,
          boundAtTurn: 0,
          worldBytes,
        });
      }
      await realDb.transaction((tx) => writeDir(tx, realSaveId, files));

      await sqlClient`INSERT INTO tick_run (save_id, slot, status, turn_from, turn_to)
        VALUES (${realSaveId}, ${lastSlotDate}, 'done', 0, 0)`;

      state.db = realDb;
      state.user = { id: realUserId, role: "player" };
    }

    async function cleanupRealPg() {
      if (!pgAvailable) return;
      await sqlClient`DELETE FROM idempotency WHERE user_id = ${realUserId}`;
      await sqlClient`DELETE FROM tick_run WHERE save_id = ${realSaveId}`;
      await sqlClient`DELETE FROM world_state WHERE save_id = ${realSaveId}`;
      await sqlClient`DELETE FROM save_file WHERE save_id = ${realSaveId}`;
      await sqlClient`DELETE FROM event_log WHERE save_id = ${realSaveId}`;
      await sqlClient`DELETE FROM save WHERE id = ${realSaveId}`;
      await sqlClient`DELETE FROM app_user WHERE id = ${realUserId}`;
    }

    beforeEach(async () => {
      if (!pgAvailable) return;
      await seedRealPgSave();
    });

    afterAll(async () => {
      await cleanupRealPg().catch(() => {});
      await sqlClient.end({ timeout: 1 }).catch(() => {});
      await sqlClient2.end({ timeout: 1 }).catch(() => {});
    });

    it.skipIf(!pgAvailable)(
      "双标签页并发调 POST /api/saves/:id/catch-up：依赖存档行锁互斥与零变化保护，2 槽单块补算最终 save.version 为 2",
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

          // 两个标签页推进的槽位之和严格等于 2（先入锁者完成 2 槽，后者零变化跳过）
          const totalAdvanced = body1.data.advancedSlots + body2.data.advancedSlots;
          expect(totalAdvanced).toBe(2);

          // 最终版本递增严格为 1（从 1 递增到 2）
          const [saveRow] = await sqlClient`SELECT version FROM save WHERE id = ${realSaveId}`;
          expect(Number(saveRow!.version)).toBe(2);

          // tick_run 表针对 11-02 与 11-03 状态严格为 done，且各自仅 1 条记录
          const runs = await sqlClient`SELECT slot, status FROM tick_run WHERE save_id = ${realSaveId} AND slot IN ('2026-11-02', '2026-11-03') ORDER BY slot ASC`;
          expect(runs.length).toBe(2);
          expect(runs[0]!.slot).toBe("2026-11-02");
          expect(runs[0]!.status).toBe("done");
          expect(runs[1]!.slot).toBe("2026-11-03");
          expect(runs[1]!.status).toBe("done");

          // 验证 ticks.jsonl 记录 "r": "补" 且 wake: []，event_log 写入 2 条 "空旬"
          const [ticksFileRow] = await sqlClient`SELECT content FROM save_file WHERE save_id = ${realSaveId} AND path = 'ticks.jsonl'`;
          const ticksRows = Buffer.from(ticksFileRow!.content)
            .toString("utf8")
            .trim()
            .split("\n")
            .filter(Boolean)
            .map((l) => JSON.parse(l) as Record<string, any>)
            .filter((r) => ["2026-11-02", "2026-11-03"].includes(r.slot));
          expect(ticksRows.map((r) => r.slot)).toEqual(["2026-11-02", "2026-11-03"]);
          expect(ticksRows.every((r) => r.r === "补" && Array.isArray(r.wake) && r.wake.length === 0)).toBe(true);

          const eventRows = await sqlClient`SELECT kind, turn FROM event_log WHERE save_id = ${realSaveId} ORDER BY seq ASC`;
          expect(eventRows.length).toBe(2);
          expect(eventRows.every((r) => r.kind === "空旬")).toBe(true);
        } finally {
          delete process.env.XCHAO_NOW;
        }
      },
      60_000,
    );

    it.skipIf(!pgAvailable)(
      "真 PG 双连接行锁并发 + 真实开启商号接口：计划后、首事务进锁前从 v1.3 升级为当前 J9 制品，锁内切为 J9 批量补算且零唤醒",
      async () => {
        const targetArtifactId = getEngineManifest().currentArtifactId;
        await seedRealPgSave({
          rulesVersion: "v1.3-z6-210cda4",
          bindingArtifactId: "v1.3-z6-210cda4",
          withZh: true,
          withOrgExt: true,
          withZai: true,
          version: 1,
          lastSlotDate: "2026-11-01",
        });

        process.env.XCHAO_NOW = "2026-11-03T12:00:00";
        try {
          const catchupAtTxEntry = createDeferred();
          const allowCatchupTx = createDeferred();
          const cosHoldingRowLock = createDeferred();
          const allowCosCommit = createDeferred();

          const proxiedCatchUpDb = withTxInterception(realDb, {
            beforeTx: async (txIndex) => {
              if (txIndex === 1) {
                catchupAtTxEntry.resolve();
                await allowCatchupTx.promise;
              }
            },
          });

          const proxiedCosDb = withTxInterception(realDb2, {
            beforeCommit: async () => {
              cosHoldingRowLock.resolve();
              await allowCosCommit.promise;
            },
          });

          // 1. 先发起补算请求，使其在锁外完成计划读取（此时库内仍为 v1.3），并停在首事务入锁前
          state.db = proxiedCatchUpDb;
          const catchupPromise = POST(
            new Request(`http://localhost/api/saves/${realSaveId}/catch-up`, { method: "POST" }),
            { params: Promise.resolve({ id: realSaveId }) },
          );
          await catchupAtTxEntry.promise;

          // 2. 通过第二条真 PG 连接发起真实 POST /org/zonghui/cos 升级绑定到当前制品（v1.5），并在提交前持有 save FOR UPDATE 行锁
          state.db = proxiedCosDb;
          const cosPromise = postCos(
            new Request(`http://localhost/api/saves/${realSaveId}/org/zonghui/cos`, {
              method: "POST",
              headers: {
                "content-type": "application/json",
                "idempotency-key": "pg-r2-upgrade-before-tx1",
              },
              body: "{}",
            }),
            { params: Promise.resolve({ id: realSaveId }) },
          );
          await cosHoldingRowLock.promise;

          // 3. 放行补算进入首事务，使其真实阻塞在 PostgreSQL 的 save FOR UPDATE 行锁队列上
          allowCatchupTx.resolve();

          let sawPgLockWait = false;
          const deadline = Date.now() + 3000;
          while (Date.now() < deadline) {
            const locks = await sqlClient`
              SELECT wait_event_type, wait_event
              FROM pg_stat_activity
              WHERE datname = current_database()
                AND wait_event_type = 'Lock'
                AND state = 'active'
            `;
            if (locks.length > 0) {
              sawPgLockWait = true;
              break;
            }
            await new Promise((r) => setTimeout(r, 20));
          }
          expect(sawPgLockWait).toBe(true);

          // 4. 放行商号接口提交：绑定变为当前制品；随后 PG 唤醒补算首事务，锁内重读绑定并自动切换 J9 catchup
          allowCosCommit.resolve();
          const [cosRes, catchupRes] = await Promise.all([cosPromise, catchupPromise]);

          expect(cosRes.status).toBe(200);
          expect(catchupRes.status).toBe(200);
          const catchupBody = await catchupRes.json();
          expect(catchupBody.ok).toBe(true);
          expect(catchupBody.data.done).toBe(true);
          expect(catchupBody.data.advancedSlots).toBe(2);
          expect(catchupBody.data.turn).toBe(2);

          // 版本：初始 1 -> 开启商号升级 2 -> J9 单块补算 3
          const [saveRow] = await sqlClient`SELECT version FROM save WHERE id = ${realSaveId}`;
          expect(Number(saveRow!.version)).toBe(3);

          const dirAfter = await loadDir(realDb, realSaveId);
          expect(readVersionBindingFromDir(dirAfter)?.artifactId).toBe(targetArtifactId);

          // 核心断言：两条补算槽位均为 r="补" 且 wake=[]（即使带 org_ext + 灾情也不得出现传统 tick 唤醒 顾惜珠）
          const ticksRows = dirAfter["ticks.jsonl"]!
            .toString("utf8")
            .trim()
            .split("\n")
            .filter(Boolean)
            .map((l) => JSON.parse(l) as Record<string, any>)
            .filter((r) => ["2026-11-02", "2026-11-03"].includes(r.slot));
          expect(ticksRows.map((r) => r.slot)).toEqual(["2026-11-02", "2026-11-03"]);
          expect(ticksRows.every((r) => r.r === "补" && Array.isArray(r.wake) && r.wake.length === 0)).toBe(true);

          // world.auto.woke 为空、defer 与 inbox/*.jsonl 完整保留
          const worldAfter = JSON.parse(dirAfter["world.json"]!.toString("utf8")) as Record<string, any>;
          expect(worldAfter.auto?.woke ?? {}).toEqual({});
          expect(Array.isArray(worldAfter.auto?.defer)).toBe(true);
          expect(worldAfter.auto.defer.length).toBeGreaterThan(0);
          const inboxLines = Object.entries(dirAfter)
            .filter(([p]) => p.startsWith("inbox/") && p.endsWith(".jsonl"))
            .flatMap(([, buf]) => buf.toString("utf8").split("\n").map((l) => l.trim()).filter(Boolean));
          expect(inboxLines.length).toBeGreaterThan(0);

          const runs = await sqlClient`
            SELECT slot, status FROM tick_run
            WHERE save_id = ${realSaveId} AND slot IN ('2026-11-02', '2026-11-03')
            ORDER BY slot ASC
          `;
          expect(runs.map((r) => ({ slot: r.slot, status: r.status }))).toEqual([
            { slot: "2026-11-02", status: "done" },
            { slot: "2026-11-03", status: "done" },
          ]);

          state.db = realDb;
          const getAfter = await GET(new Request(`http://localhost/api/saves/${realSaveId}/catch-up`), {
            params: Promise.resolve({ id: realSaveId }),
          });
          expect(getAfter.status).toBe(200);
          const getAfterBody = await getAfter.json();
          expect(getAfterBody.data.pendingSlots).toBe(0);
        } finally {
          delete process.env.XCHAO_NOW;
        }
      },
      60_000,
    );

    it.skipIf(!pgAvailable)(
      "真 PG 双连接交错 + 真实开启商号接口：旧制品逐槽补算槽 1 与槽 2 之间升级为当前 J9 制品，槽 2 锁内切 J9 且尊重引擎判定不退回 tick 唤醒",
      async () => {
        const targetArtifactId = getEngineManifest().currentArtifactId;
        await seedRealPgSave({
          rulesVersion: "v1.3-z6-210cda4",
          bindingArtifactId: "v1.3-z6-210cda4",
          withZh: true,
          withOrgExt: true,
          withZai: true,
          version: 1,
          lastSlotDate: "2026-11-01",
        });

        process.env.XCHAO_NOW = "2026-11-03T12:00:00";
        try {
          const betweenSlotsEntry = createDeferred();
          const allowSlot2Tx = createDeferred();

          const proxiedCatchUpDb = withTxInterception(realDb, {
            beforeTx: async (txIndex) => {
              if (txIndex === 2) {
                // 槽 1 已在 v1.3 下完成并释放行锁；此时在槽 2 进入行锁前暂停并插入商号升级
                betweenSlotsEntry.resolve();
                await allowSlot2Tx.promise;
              }
            },
          });

          state.db = proxiedCatchUpDb;
          const catchupPromise = POST(
            new Request(`http://localhost/api/saves/${realSaveId}/catch-up`, { method: "POST" }),
            { params: Promise.resolve({ id: realSaveId }) },
          );

          await betweenSlotsEntry.promise;

          // 在第二条真 PG 连接上调用真实 POST /org/zonghui/cos 从 v1.3 升级为当前 J9 制品
          state.db = realDb2;
          const cosRes = await postCos(
            new Request(`http://localhost/api/saves/${realSaveId}/org/zonghui/cos`, {
              method: "POST",
              headers: {
                "content-type": "application/json",
                "idempotency-key": "pg-r2-upgrade-between-slots",
              },
              body: "{}",
            }),
            { params: Promise.resolve({ id: realSaveId }) },
          );
          expect(cosRes.status).toBe(200);

          // 放行槽 2 进入事务：锁内发现绑定已变更为当前 J9 制品，切为 J9 catchup；
          // 因槽 1 在旧版 tick 执行时自然把 last_adv.date 写为 2026-11-03，尊重 J9 max(ticks_last, last_adv.date) 判定无需补算
          allowSlot2Tx.resolve();
          const catchupRes = await catchupPromise;
          expect(catchupRes.status).toBe(200);
          const catchupBody = await catchupRes.json();
          expect(catchupBody.ok).toBe(true);
          expect(catchupBody.data.done).toBe(true);
          expect(catchupBody.data.advancedSlots).toBe(1);
          expect(catchupBody.data.remainingSlots).toBe(0);
          expect(catchupBody.data.turn).toBe(1);

          // 版本：初始 1 -> 槽 1 旧版 tick 2 -> 商号升级 3 -> 槽 2 J9 catchup 零字节变化不递增版本（保持 3）
          const [saveRow] = await sqlClient`SELECT version FROM save WHERE id = ${realSaveId}`;
          expect(Number(saveRow!.version)).toBe(3);

          const dirAfter = await loadDir(realDb, realSaveId);
          expect(readVersionBindingFromDir(dirAfter)?.artifactId).toBe(targetArtifactId);

          const ticksRows = dirAfter["ticks.jsonl"]!
            .toString("utf8")
            .trim()
            .split("\n")
            .filter(Boolean)
            .map((l) => JSON.parse(l) as Record<string, any>)
            .filter((r) => ["2026-11-02", "2026-11-03"].includes(r.slot));
          expect(ticksRows.length).toBe(1);
          // 槽 1（升级前）保留旧逐槽 r="推进"；槽 2 不得退回普通 tick，也未伪造推进
          expect(ticksRows[0]!.slot).toBe("2026-11-02");
          expect(ticksRows[0]!.r).toBe("推进");

          const worldAfter = JSON.parse(dirAfter["world.json"]!.toString("utf8")) as Record<string, any>;
          expect(worldAfter.auto?.last_adv?.date).toMatch(/^\d{4}-\d{2}-\d{2}$/);
          expect(String(worldAfter.auto?.last_adv?.date) >= "2026-11-03").toBe(true);
          expect(worldAfter.auto?.woke?.["2026-11-03"]).toBeUndefined();
          const allWokenNames = Object.values(worldAfter.auto?.woke ?? {}).flatMap((v: any) => v?.n ?? []);
          expect(allWokenNames).toEqual([]);
          expect(Array.isArray(worldAfter.auto?.defer)).toBe(true);

          const runs = await sqlClient`
            SELECT slot, status FROM tick_run
            WHERE save_id = ${realSaveId} AND slot IN ('2026-11-02', '2026-11-03')
            ORDER BY slot ASC
          `;
          expect(runs.map((r) => ({ slot: r.slot, status: r.status }))).toEqual([
            { slot: "2026-11-02", status: "done" },
          ]);

          // 只读计划与 J9 引擎判定一致：pendingSlots === 0
          state.db = realDb;
          const getAfter = await GET(new Request(`http://localhost/api/saves/${realSaveId}/catch-up`), {
            params: Promise.resolve({ id: realSaveId }),
          });
          expect(getAfter.status).toBe(200);
          const getAfterBody = await getAfter.json();
          expect(getAfterBody.data.pendingSlots).toBe(0);
        } finally {
          delete process.env.XCHAO_NOW;
        }
      },
      60_000,
    );

    it.skipIf(!pgAvailable)(
      "真 PG 双连接交错 + 真实开启商号接口：槽 1 与槽 2 间升级且尚有未来槽待补时，槽 1 保持推进、槽 2 锁内切 J9 补算零唤醒并保留收件箱",
      async () => {
        const targetArtifactId = getEngineManifest().currentArtifactId;
        const baseRealDay = new Date().toISOString().slice(0, 10);
        const lastSlot = addDays(baseRealDay, 2);
        const slot1 = addDays(baseRealDay, 3);
        const slot2 = addDays(baseRealDay, 4);

        await seedRealPgSave({
          rulesVersion: "v1.3-z6-210cda4",
          bindingArtifactId: "v1.3-z6-210cda4",
          withZh: true,
          withOrgExt: true,
          withZai: true,
          version: 1,
          lastSlotDate: lastSlot,
        });

        process.env.XCHAO_NOW = `${slot2}T12:00:00`;
        try {
          const betweenSlotsEntry = createDeferred();
          const allowSlot2Tx = createDeferred();

          const proxiedCatchUpDb = withTxInterception(realDb, {
            beforeTx: async (txIndex) => {
              if (txIndex === 2) {
                betweenSlotsEntry.resolve();
                await allowSlot2Tx.promise;
              }
            },
          });

          state.db = proxiedCatchUpDb;
          const catchupPromise = POST(
            new Request(`http://localhost/api/saves/${realSaveId}/catch-up`, { method: "POST" }),
            { params: Promise.resolve({ id: realSaveId }) },
          );

          await betweenSlotsEntry.promise;

          state.db = realDb2;
          const cosRes = await postCos(
            new Request(`http://localhost/api/saves/${realSaveId}/org/zonghui/cos`, {
              method: "POST",
              headers: {
                "content-type": "application/json",
                "idempotency-key": "pg-r2-upgrade-between-slots-advance",
              },
              body: "{}",
            }),
            { params: Promise.resolve({ id: realSaveId }) },
          );
          expect(cosRes.status).toBe(200);

          allowSlot2Tx.resolve();
          const catchupRes = await catchupPromise;
          expect(catchupRes.status).toBe(200);
          const catchupBody = await catchupRes.json();
          expect(catchupBody.ok).toBe(true);
          expect(catchupBody.data.done).toBe(true);
          expect(catchupBody.data.advancedSlots).toBe(2);
          expect(catchupBody.data.turn).toBe(2);

          // 版本：初始 1 -> 槽 1 旧版 tick 2 -> 商号升级 3 -> 槽 2 J9 catchup 4
          const [saveRow] = await sqlClient`SELECT version FROM save WHERE id = ${realSaveId}`;
          expect(Number(saveRow!.version)).toBe(4);

          const dirAfter = await loadDir(realDb, realSaveId);
          expect(readVersionBindingFromDir(dirAfter)?.artifactId).toBe(targetArtifactId);

          const ticksRows = dirAfter["ticks.jsonl"]!
            .toString("utf8")
            .trim()
            .split("\n")
            .filter(Boolean)
            .map((l) => JSON.parse(l) as Record<string, any>)
            .filter((r) => [slot1, slot2].includes(r.slot));
          expect(ticksRows.length).toBe(2);
          expect(ticksRows[0]!.slot).toBe(slot1);
          expect(ticksRows[0]!.r).toBe("推进");
          expect(ticksRows[1]!.slot).toBe(slot2);
          expect(ticksRows[1]!.r).toBe("补");
          expect(ticksRows[1]!.wake).toEqual([]);

          const worldAfter = JSON.parse(dirAfter["world.json"]!.toString("utf8")) as Record<string, any>;
          expect(worldAfter.auto?.woke?.[slot2]).toBeUndefined();
          expect(Array.isArray(worldAfter.auto?.defer)).toBe(true);
          expect(worldAfter.auto.defer.length).toBeGreaterThan(0);
          const inboxLines = Object.entries(dirAfter)
            .filter(([p]) => p.startsWith("inbox/") && p.endsWith(".jsonl"))
            .flatMap(([, buf]) => buf.toString("utf8").split("\n").map((l) => l.trim()).filter(Boolean));
          expect(inboxLines.length).toBeGreaterThan(0);

          const runs = await sqlClient`
            SELECT slot, status FROM tick_run
            WHERE save_id = ${realSaveId} AND slot IN (${slot1}, ${slot2})
            ORDER BY slot ASC
          `;
          expect(runs.map((r) => ({ slot: r.slot, status: r.status }))).toEqual([
            { slot: slot1, status: "done" },
            { slot: slot2, status: "done" },
          ]);

          state.db = realDb;
          const getAfter = await GET(new Request(`http://localhost/api/saves/${realSaveId}/catch-up`), {
            params: Promise.resolve({ id: realSaveId }),
          });
          expect(getAfter.status).toBe(200);
          const getAfterBody = await getAfter.json();
          expect(getAfterBody.data.pendingSlots).toBe(0);
        } finally {
          delete process.env.XCHAO_NOW;
        }
      },
      60_000,
    );
  });
});
