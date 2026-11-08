import { PGlite } from "@electric-sql/pglite";
import { drizzle } from "drizzle-orm/pglite";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import * as schema from "@/db/schema";
import { appUser, eventLog, save, saveFile, tickRun } from "@/db/schema";
import { loadFiles, writeDir } from "@/engine-client/dir";
import * as argvWhitelist from "@/engine-client/argv-whitelist";
import { PlayerFacingError } from "@/lib/api-error";
import { GET, PUT } from "@/app/api/saves/[id]/advance-mode/route";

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

describe("T05-b3 推进方式开关与预设路由（GET/PUT /api/saves/:id/advance-mode）", () => {
  const client = new PGlite();
  const db = drizzle(client, { schema });

  let ownerId = "";
  let otherUserId = "";
  let baseWorld: Record<string, any>;
  let autoBase: Record<string, any>;

  beforeAll(async () => {
    // 初始化 Postgres 架构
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
      .values({ email: "owner-b3@test.local", role: "player" })
      .returning();
    ownerId = u1!.id;

    const [u2] = await db
      .insert(appUser)
      .values({ email: "other-b3@test.local", role: "player" })
      .returning();
    otherUserId = u2!.id;

    autoBase = JSON.parse(
      execFileSync("python3", ["-c", "import auto,json; print(json.dumps(auto.new_auto()))"], {
        encoding: "utf8",
      }),
    );

    const dir = mkdtempSync(path.join(tmpdir(), "xchao-t05-b3-"));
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
  }) {
    const targetUserId = opts?.userId ?? ownerId;
    const advanceMode = opts?.advanceMode ?? "off";
    const autoOn = opts?.autoOn ?? (advanceMode !== "off");

    const [s] = await db
      .insert(save)
      .values({
        userId: targetUserId,
        name: "B3测试存档",
        rulesVersion: "rules-v1",
        version: 1,
        advanceMode,
        autoOn,
        archived: false,
      })
      .returning();

    const world = JSON.parse(JSON.stringify(baseWorld)) as Record<string, any>;
    world.auto = JSON.parse(JSON.stringify(autoBase));
    world.auto.cfg.cadence = opts?.cadence ?? "day";
    world.auto.cfg.xun_per_tick = opts?.xunPerTick ?? 1;
    world.auto.cfg.every_days = opts?.everyDays ?? 1;
    if (!autoOn) {
      world.auto_saved = JSON.parse(JSON.stringify(world.auto));
      delete world.auto;
    }

    const files: Record<string, Buffer> = {
      "world.json": Buffer.from(JSON.stringify(world, null, 2), "utf8"),
      "log.md": Buffer.from("# 起居注\n\n- R1 1522-01-01｜新局开启\n", "utf8"),
    };
    await db.transaction((tx) => writeDir(tx, s!.id, files));
    return s!;
  }

  it("GET: 401 未登录", async () => {
    state.user = null;
    const res = await GET(new Request("http://localhost/api/saves/00000000-0000-0000-0000-000000000001/advance-mode"), {
      params: Promise.resolve({ id: "00000000-0000-0000-0000-000000000001" }),
    });
    expect(res.status).toBe(401);
  });

  it("GET: 404 他人存档或不存在", async () => {
    const s = await createSaveFixture({ userId: otherUserId });
    const res = await GET(new Request(`http://localhost/api/saves/${s.id}/advance-mode`), {
      params: Promise.resolve({ id: s.id }),
    });
    expect(res.status).toBe(404);
  });

  it("GET: 200 返回推进方式与节律视图", async () => {
    const s = await createSaveFixture({
      advanceMode: "lazy",
      autoOn: true,
      xunPerTick: 3,
      everyDays: 2,
    });

    const res = await GET(new Request(`http://localhost/api/saves/${s.id}/advance-mode`), {
      params: Promise.resolve({ id: s.id }),
    });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.ok).toBe(true);
    expect(body.data.mode).toBe("lazy");
    expect(body.data.autoOn).toBe(true);
    expect(body.data.cadence).toBe("day");
    expect(body.data.xunPerTick).toBe(3);
    expect(body.data.everyDays).toBe(2);
    expect(body.data.canCatchUp).toBe(true);
  });

  it("PUT: 缺失 Idempotency-Key 返回 400", async () => {
    const s = await createSaveFixture();
    const res = await PUT(
      new Request(`http://localhost/api/saves/${s.id}/advance-mode`, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ mode: "lazy" }),
      }),
      { params: Promise.resolve({ id: s.id }) },
    );
    expect(res.status).toBe(400);
    const body = await res.json();
    expect(body.error).toContain("Idempotency-Key");
  });

  it("PUT: 非法 mode 返回 400", async () => {
    const s = await createSaveFixture();
    const res = await PUT(
      new Request(`http://localhost/api/saves/${s.id}/advance-mode`, {
        method: "PUT",
        headers: { "Content-Type": "application/json", "Idempotency-Key": "test-key-1" },
        body: JSON.stringify({ mode: "invalid_mode" }),
      }),
      { params: Promise.resolve({ id: s.id }) },
    );
    expect(res.status).toBe(400);
  });

  it("PUT: 版本不匹配返回 409", async () => {
    const s = await createSaveFixture();
    const res = await PUT(
      new Request(`http://localhost/api/saves/${s.id}/advance-mode`, {
        method: "PUT",
        headers: { "Content-Type": "application/json", "Idempotency-Key": "test-key-2" },
        body: JSON.stringify({ mode: "lazy", expectedVersion: 999 }),
      }),
      { params: Promise.resolve({ id: s.id }) },
    );
    expect(res.status).toBe(409);
  });

  it("PUT: 从 off 切到 lazy 并应用 daily 预设（默认 每天 1 旬）", async () => {
    const s = await createSaveFixture({ advanceMode: "off", autoOn: false });

    const res = await PUT(
      new Request(`http://localhost/api/saves/${s.id}/advance-mode`, {
        method: "PUT",
        headers: { "Content-Type": "application/json", "Idempotency-Key": "test-key-3" },
        body: JSON.stringify({ mode: "lazy", preset: "每天 1 旬" }),
      }),
      { params: Promise.resolve({ id: s.id }) },
    );
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.ok).toBe(true);
    expect(body.data.mode).toBe("lazy");
    expect(body.data.autoOn).toBe(true);
    expect(body.data.cadence).toBe("day");
    expect(body.data.xunPerTick).toBe(1);
    expect(body.data.everyDays).toBe(1);

    const [row] = await db.select().from(save).where(eq(save.id, s.id));
    expect(row!.advanceMode).toBe("lazy");
    expect(row!.autoOn).toBe(true);
  });

  it("PUT: 从 lazy 切到每天 3 旬预设（同一事务内执行 daily 后 set xun_per_tick 3）", async () => {
    const s = await createSaveFixture({ advanceMode: "lazy", autoOn: true });

    const res = await PUT(
      new Request(`http://localhost/api/saves/${s.id}/advance-mode`, {
        method: "PUT",
        headers: { "Content-Type": "application/json", "Idempotency-Key": "test-key-4" },
        body: JSON.stringify({ mode: "lazy", preset: "每天 3 旬" }),
      }),
      { params: Promise.resolve({ id: s.id }) },
    );
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.ok).toBe(true);
    expect(body.data.xunPerTick).toBe(3);
    expect(body.data.everyDays).toBe(1);
  });

  it("PUT: 从 lazy 切到隔天 1 旬预设（同一事务内执行 daily 后 set every_days 2）", async () => {
    const s = await createSaveFixture({ advanceMode: "lazy", autoOn: true });

    const res = await PUT(
      new Request(`http://localhost/api/saves/${s.id}/advance-mode`, {
        method: "PUT",
        headers: { "Content-Type": "application/json", "Idempotency-Key": "test-key-5" },
        body: JSON.stringify({ mode: "lazy", preset: "隔天 1 旬" }),
      }),
      { params: Promise.resolve({ id: s.id }) },
    );
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.ok).toBe(true);
    expect(body.data.xunPerTick).toBe(1);
    expect(body.data.everyDays).toBe(2);
  });

  it("PUT: 切到 off 停用自动推进（auto off 且 save.advance_mode='off'）", async () => {
    const s = await createSaveFixture({ advanceMode: "background", autoOn: true });

    const res = await PUT(
      new Request(`http://localhost/api/saves/${s.id}/advance-mode`, {
        method: "PUT",
        headers: { "Content-Type": "application/json", "Idempotency-Key": "test-key-6" },
        body: JSON.stringify({ mode: "off" }),
      }),
      { params: Promise.resolve({ id: s.id }) },
    );
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.ok).toBe(true);
    expect(body.data.mode).toBe("off");
    expect(body.data.autoOn).toBe(false);

    const [row] = await db.select().from(save).where(eq(save.id, s.id));
    expect(row!.advanceMode).toBe("off");
    expect(row!.autoOn).toBe(false);
  });

  it("PUT: slots 档不带 preset 切 lazy → 409 且 save.advance_mode、世界都不变；带 preset → 成功", async () => {
    const s = await createSaveFixture({
      advanceMode: "off",
      autoOn: false,
      cadence: "slots",
    });

    // 1) 不带 preset 切换到 lazy：必须返回 409 且提示文案精确匹配
    const resFail = await PUT(
      new Request(`http://localhost/api/saves/${s.id}/advance-mode`, {
        method: "PUT",
        headers: { "Content-Type": "application/json", "Idempotency-Key": "test-key-slots-nopreset" },
        body: JSON.stringify({ mode: "lazy" }),
      }),
      { params: Promise.resolve({ id: s.id }) },
    );
    expect(resFail.status).toBe(409);
    const bodyFail = await resFail.json();
    expect(bodyFail.ok).toBe(false);
    expect(bodyFail.error).toBe("本存档是按时段推进，改成按天会覆盖原有节律，请在设置里明确选择一个预设后再切换");

    // 零改动验证：save.advance_mode 仍为 off，世界 cadence 仍为 slots
    const [rowUnchanged] = await db.select().from(save).where(eq(save.id, s.id));
    expect(rowUnchanged!.advanceMode).toBe("off");
    expect(rowUnchanged!.autoOn).toBe(false);

    const files = await loadFiles(db, s.id, ["world.json"]);
    const world = JSON.parse(files["world.json"]!.toString("utf8"));
    const cfgBefore = world.auto?.cfg ?? world.auto_saved?.cfg;
    expect(cfgBefore?.cadence).toBe("slots");

    // 2) 明确带 preset 切换到 lazy：成功且转为 day
    const resOk = await PUT(
      new Request(`http://localhost/api/saves/${s.id}/advance-mode`, {
        method: "PUT",
        headers: { "Content-Type": "application/json", "Idempotency-Key": "test-key-slots-preset" },
        body: JSON.stringify({ mode: "lazy", preset: "每天 1 旬" }),
      }),
      { params: Promise.resolve({ id: s.id }) },
    );
    expect(resOk.status).toBe(200);
    const bodyOk = await resOk.json();
    expect(bodyOk.ok).toBe(true);
    expect(bodyOk.data.mode).toBe("lazy");
    expect(bodyOk.data.cadence).toBe("day");

    const [rowUpdated] = await db.select().from(save).where(eq(save.id, s.id));
    expect(rowUpdated!.advanceMode).toBe("lazy");
  });

  it("PUT: 白名单守门证明（若白名单不允许 set xun_per_tick 3，则每天 3 旬的 PUT 必须随之失败）", async () => {
    const s = await createSaveFixture({ advanceMode: "off", autoOn: false });

    // 模拟白名单把 xun_per_tick 3 移出允许项
    const original = argvWhitelist.parseAutoArgvStrict;
    const spy = vi.spyOn(argvWhitelist, "parseAutoArgvStrict").mockImplementation((argv: string[]) => {
      if (argv.includes("xun_per_tick") && argv.includes("3")) {
        throw new PlayerFacingError('xun_per_tick 的值只能是 1（收到: "3"）');
      }
      return original(argv);
    });

    try {
      const res = await PUT(
        new Request(`http://localhost/api/saves/${s.id}/advance-mode`, {
          method: "PUT",
          headers: { "Content-Type": "application/json", "Idempotency-Key": "test-key-whitelist-fail" },
          body: JSON.stringify({ mode: "lazy", preset: "每天 3 旬" }),
        }),
        { params: Promise.resolve({ id: s.id }) },
      );
      expect(res.status).toBe(400);
      const body = await res.json();
      expect(body.ok).toBe(false);
      expect(body.error).toContain("xun_per_tick 的值只能是 1");

      // 数据库未写入 advanceMode
      const [row] = await db.select().from(save).where(eq(save.id, s.id));
      expect(row!.advanceMode).toBe("off");
    } finally {
      spy.mockRestore();
    }
  });

  it("PUT: 相同入参幂等回放", async () => {
    const s = await createSaveFixture({ advanceMode: "off", autoOn: false });

    const res1 = await PUT(
      new Request(`http://localhost/api/saves/${s.id}/advance-mode`, {
        method: "PUT",
        headers: { "Content-Type": "application/json", "Idempotency-Key": "replay-test-key" },
        body: JSON.stringify({ mode: "lazy", preset: "每天 1 旬" }),
      }),
      { params: Promise.resolve({ id: s.id }) },
    );
    expect(res1.status).toBe(200);
    const body1 = await res1.json();
    expect(body1.data.replayed).toBe(false);

    const res2 = await PUT(
      new Request(`http://localhost/api/saves/${s.id}/advance-mode`, {
        method: "PUT",
        headers: { "Content-Type": "application/json", "Idempotency-Key": "replay-test-key" },
        body: JSON.stringify({ mode: "lazy", preset: "每天 1 旬" }),
      }),
      { params: Promise.resolve({ id: s.id }) },
    );
    expect(res2.status).toBe(200);
    const body2 = await res2.json();
    expect(body2.data.replayed).toBe(true);
  });
});
