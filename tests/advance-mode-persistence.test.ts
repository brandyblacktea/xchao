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
  capturedRuns: [] as any[],
  mockRunFailure: null as { code: number; stdout: string; persisted: boolean } | null,
  tamperPostWorld: false,
}));

vi.mock("@/db", () => ({ getDb: () => state.db }));
vi.mock("@/auth/current-user", () => ({ getCurrentUser: async () => state.user }));

// 包装 runInSaveTx，可用于记录和注入命令失败
vi.mock("@/engine-client/run", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/engine-client/run")>();
  return {
    ...actual,
    runInSaveTx: async (tx: any, opts: any) => {
      state.capturedRuns.push(opts);
      if (state.mockRunFailure) {
        return {
          code: state.mockRunFailure.code,
          stdout: state.mockRunFailure.stdout,
          stderr: "",
          ms: 10,
          version: 1,
          persisted: state.mockRunFailure.persisted,
        };
      }
      const res = await actual.runInSaveTx(tx, opts);
      if (state.tamperPostWorld && res.persisted) {
        // 模拟引擎命令返回 code 0 且 persisted，但 world 中节律参数未按预期变更
        const { loadFiles: dirLoadFiles, writeDir: dirWriteDir } = await import("@/engine-client/dir");
        const files = await dirLoadFiles(tx, opts.saveId, ["world.json"]);
        if (files["world.json"]) {
          const w = JSON.parse(files["world.json"].toString("utf8"));
          if (w.auto && w.auto.cfg) {
            w.auto.cfg.xun_per_tick = 999; // 篡改与预期不符
          }
          await dirWriteDir(tx, opts.saveId, {
            "world.json": Buffer.from(JSON.stringify(w, null, 2)),
          });
        }
      }
      return res;
    },
  };
});

import * as schema from "@/db/schema";
import { appUser, save, saveFile, tickRun } from "@/db/schema";
import { loadFiles, writeDir } from "@/engine-client/dir";
import { seedOrgExt } from "@/lib/org/seed";
import {
  getAdvanceModeView,
  updateAdvanceModeTx,
  type AdvanceModeView,
} from "@/lib/cron/advance-mode";
import { PlayerFacingError } from "@/lib/api-error";

describe("缺陷 2：推进方式保存与落盘持久化（advance-mode persistence & world assertions）", () => {
  const client = new PGlite();
  const db = drizzle(client, { schema });
  let ownerId = "";
  let baseWorld: Record<string, any>;
  let autoBase: Record<string, any>;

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

    const [u] = await db.insert(appUser).values({ email: "adv-persist@test.local" }).returning();
    ownerId = u!.id;
    state.user = { id: ownerId };

    const dir = mkdtempSync(path.join(tmpdir(), "xchao-adv-persist-"));
    const wfile = path.join(dir, "world.json");
    execFileSync("python3", ["sim.py", "--world", wfile, "init", "--force"]);
    baseWorld = JSON.parse(readFileSync(wfile, "utf8"));

    autoBase = JSON.parse(
      execFileSync("python3", ["-c", "import auto,json; print(json.dumps(auto.new_auto()))"], {
        encoding: "utf8",
      }),
    );
  }, 60_000);

  afterAll(async () => {
    await client.close();
  });

  beforeEach(() => {
    state.user = { id: ownerId };
    state.capturedRuns = [];
    state.mockRunFailure = null;
    state.tamperPostWorld = false;
  });

  async function createSaveWithWorld(
    name: string,
    initialAdvanceMode: "off" | "lazy" | "background",
    worldMutator: (w: Record<string, any>) => void,
    extraFiles?: Record<string, Buffer>,
  ): Promise<string> {
    const [s] = await db
      .insert(save)
      .values({
        userId: ownerId,
        name,
        rulesVersion: "rules-v1",
        advanceMode: initialAdvanceMode,
        autoOn: initialAdvanceMode !== "off",
        version: 1,
      })
      .returning();
    const saveId = s!.id;

    const w = JSON.parse(JSON.stringify(baseWorld));
    const { ext } = seedOrgExt(saveId, []);
    w.org_ext = ext;
    w.auto = JSON.parse(JSON.stringify(autoBase));
    worldMutator(w);

    const filesToWrite: Record<string, Buffer> = {
      "world.json": Buffer.from(JSON.stringify(w, null, 2)),
      "log.md": Buffer.from("# 起居注\n- R1 1522-01-01｜新局\n"),
      ...(extraFiles ?? {}),
    };

    await db.transaction((tx) => writeDir(tx, saveId, filesToWrite));
    return saveId;
  }

  describe("1. 5 种近真实存档夹具下：PUT 保存 -> 独立连接 GET 读出 100% 对齐", () => {
    it("a) world.auto 已开且 cfg 是 tri/slots 预设（SPEC §2.16 老存档）", async () => {
      const saveId = await createSaveWithWorld("fixture-a-slots", "lazy", (w) => {
        w.auto.cfg.cadence = "slots";
        w.auto.cfg.tick_slots = ["早", "12:00", "19:00"];
        w.auto.cfg.xun_per_tick = 3;
        w.auto.cfg.deadline_mode = "ticks";
        w.auto.cfg.wake_per_tick = 2;
        w.auto.cfg.wake_per_day = 6;
      });

      // 切换到 每天 3 旬
      const putView = await db.transaction(async (tx) => {
        return updateAdvanceModeTx(tx, saveId, ownerId, {
          mode: "lazy",
          preset: "每天 3 旬",
        });
      });

      expect(putView.mode).toBe("lazy");
      expect(putView.cadence).toBe("day");
      expect(putView.xunPerTick).toBe(3);
      expect(putView.everyDays).toBe(1);
      expect(putView.autoOn).toBe(true);

      // 独立读取 GET
      const getView = await getAdvanceModeView(saveId, ownerId, db);
      expect(getView).toEqual(putView);
    });

    it("b) world.auto 已关但有 auto_saved", async () => {
      const saveId = await createSaveWithWorld("fixture-b-autosaved", "off", (w) => {
        w.auto_saved = JSON.parse(JSON.stringify(w.auto));
        delete w.auto;
      });

      // 切换到 lazy + 每天 3 旬
      const putView = await db.transaction(async (tx) => {
        return updateAdvanceModeTx(tx, saveId, ownerId, {
          mode: "lazy",
          preset: "每天 3 旬",
        });
      });

      expect(putView.mode).toBe("lazy");
      expect(putView.autoOn).toBe(true);
      expect(putView.cadence).toBe("day");
      expect(putView.xunPerTick).toBe(3);

      const getView = await getAdvanceModeView(saveId, ownerId, db);
      expect(getView).toEqual(putView);
    });

    it("c) world.auto 已开且 xun_per_tick 已是 3 再选“每天 1 旬”", async () => {
      const saveId = await createSaveWithWorld("fixture-c-already-3", "lazy", (w) => {
        w.auto.cfg.cadence = "day";
        w.auto.cfg.xun_per_tick = 3;
      });

      const putView = await db.transaction(async (tx) => {
        return updateAdvanceModeTx(tx, saveId, ownerId, {
          mode: "lazy",
          preset: "每天 1 旬",
        });
      });

      expect(putView.mode).toBe("lazy");
      expect(putView.cadence).toBe("day");
      expect(putView.xunPerTick).toBe(1);

      const getView = await getAdvanceModeView(saveId, ownerId, db);
      expect(getView).toEqual(putView);
    });

    it("d) 已有排队中的旨意/顺延事项（auto.queue / auto.defer）", async () => {
      const saveId = await createSaveWithWorld("fixture-d-queue-defer", "lazy", (w) => {
        w.auto.queue = [{ kind: "act", plan: "赈灾", by: "圣旨" }];
        w.auto.defer = [{ to: "严嵩", lvl: 1, id: "D01", kind: "人事" }];
      });

      const putView = await db.transaction(async (tx) => {
        return updateAdvanceModeTx(tx, saveId, ownerId, {
          mode: "lazy",
          preset: "每天 3 旬",
        });
      });

      expect(putView.mode).toBe("lazy");
      expect(putView.xunPerTick).toBe(3);

      // 验证 queue 与 defer 未丢失
      const files = await loadFiles(db, saveId, ["world.json"]);
      const w = JSON.parse(files["world.json"]!.toString("utf8"));
      expect(w.auto.queue).toHaveLength(1);
      expect(w.auto.defer).toHaveLength(1);

      const getView = await getAdvanceModeView(saveId, ownerId, db);
      expect(getView).toEqual(putView);
    });

    it("e) ticks.jsonl 很长", async () => {
      const longTicks = "{\"slot\":\"1522-01-01@19:00\",\"status\":\"done\"}\n".repeat(1000);
      const saveId = await createSaveWithWorld(
        "fixture-e-long-ticks",
        "lazy",
        () => {},
        { "ticks.jsonl": Buffer.from(longTicks) },
      );

      const putView = await db.transaction(async (tx) => {
        return updateAdvanceModeTx(tx, saveId, ownerId, {
          mode: "lazy",
          preset: "隔天 1 旬",
        });
      });

      expect(putView.mode).toBe("lazy");
      expect(putView.everyDays).toBe(2);
      expect(putView.xunPerTick).toBe(1);

      const getView = await getAdvanceModeView(saveId, ownerId, db);
      expect(getView).toEqual(putView);
    });

    it("f) 首次开启自动推进（含 org_ext，旧世界既无 auto 也无 auto_saved，验证带许可首次开启放行）", async () => {
      const saveId = await createSaveWithWorld("fixture-f-first-enable", "off", (w) => {
        delete w.auto;
        delete w.auto_saved;
      });

      const putView = await db.transaction(async (tx) => {
        return updateAdvanceModeTx(tx, saveId, ownerId, {
          mode: "lazy",
          preset: "每天 1 旬",
        });
      });

      expect(putView.mode).toBe("lazy");
      expect(putView.autoOn).toBe(true);
      expect(putView.cadence).toBe("day");
      expect(putView.xunPerTick).toBe(1);

      const files = await loadFiles(db, saveId, ["world.json"]);
      const w = JSON.parse(files["world.json"]!.toString("utf8"));
      expect(w.auto).toBeDefined();
      expect(w.org_ext).toBeDefined();

      const getView = await getAdvanceModeView(saveId, ownerId, db);
      expect(getView).toEqual(putView);
    });
  });

  describe("2. 事务回滚与防御性守住", () => {
    it("引擎命令失败时：整体验出事务回滚（save.advance_mode 不变、world.json 不变、版本不自增）", async () => {
      const saveId = await createSaveWithWorld("rollback-test", "off", (w) => {
        delete w.auto;
      });

      const [saveBefore] = await db.select().from(save).where(eq(save.id, saveId)).limit(1);
      const filesBefore = await loadFiles(db, saveId, ["world.json"]);

      // 注入引擎失败
      state.mockRunFailure = {
        code: 3,
        stdout: JSON.stringify({ 错误: "模拟引擎执行失败" }),
        persisted: false,
      };

      await expect(
        db.transaction(async (tx) => {
          return updateAdvanceModeTx(tx, saveId, ownerId, {
            mode: "lazy",
            preset: "每天 3 旬",
          });
        }),
      ).rejects.toThrow("推进设置保存失败（auto on --by 圣裁（网页设置））：模拟引擎执行失败");

      // 断言事务回滚
      const [saveAfter] = await db.select().from(save).where(eq(save.id, saveId)).limit(1);
      const filesAfter = await loadFiles(db, saveId, ["world.json"]);

      expect(saveAfter!.advanceMode).toBe(saveBefore!.advanceMode);
      expect(saveAfter!.version).toBe(saveBefore!.version);
      expect(filesAfter["world.json"]!.equals(filesBefore["world.json"]!)).toBe(true);
    });

    it("变异守卫 1（检查 runInSaveTx 返回值）：若引擎命令失败，必须抛出含引擎具体报错的 PlayerFacingError", async () => {
      const saveId = await createSaveWithWorld("guard-return-check", "off", (w) => {
        delete w.auto;
      });

      state.mockRunFailure = {
        code: 2,
        stdout: JSON.stringify({ 错误: "参数非法或约束拒绝" }),
        persisted: false,
      };

      let thrownErr: any;
      try {
        await db.transaction(async (tx) => {
          await updateAdvanceModeTx(tx, saveId, ownerId, {
            mode: "lazy",
            preset: "每天 3 旬",
          });
        });
      } catch (err) {
        thrownErr = err;
      }

      expect(thrownErr).toBeInstanceOf(PlayerFacingError);
      expect(thrownErr.message).toContain("推进设置保存失败");
      expect(thrownErr.message).toContain("参数非法或约束拒绝");
    });

    it("变异守卫 2（落盘 world.json 状态断言）：若引擎返回成功但 world.json 节律不符合所选预设，必须拒绝并回滚", async () => {
      const saveId = await createSaveWithWorld("guard-world-assertion", "lazy", (w) => {
        w.auto.cfg.cadence = "day";
        w.auto.cfg.xun_per_tick = 1;
      });

      // 开启 tamperPostWorld：模拟引擎命令返回成功但 world.json 内的 xun_per_tick 被篡改
      state.tamperPostWorld = true;

      await expect(
        db.transaction(async (tx) => {
          return updateAdvanceModeTx(tx, saveId, ownerId, {
            mode: "lazy",
            preset: "每天 3 旬",
          });
        }),
      ).rejects.toThrow("推进设置保存失败：每步旬数未更新为 3");
    });
  });

  describe("3. 真实 PostgreSQL 多连接推进方式往返（it.skipIf(!pgAvailable)）", () => {
    it.skipIf(!pgAvailable)(
      "在真实 PostgreSQL 独立连接下覆盖 5 种近真实夹具并验证 PUT 保存后 GET 读出完全一致",
      async () => {
        const sql1 = postgres(pgUrl, { max: 1, prepare: false });
        const db1 = drizzlePostgres(sql1, { schema });
        const sql2 = postgres(pgUrl, { max: 1, prepare: false });
        const db2 = drizzlePostgres(sql2, { schema });

        try {
          const runPgFixture = async (
            desc: string,
            preset: any,
            worldSetup: (w: any) => void,
          ) => {
            const [u] = await db1
              .insert(appUser)
              .values({ email: `adv-pg-${Date.now()}-${Math.random().toString(36).slice(2, 6)}@test.local` })
              .returning();
            const [s] = await db1
              .insert(save)
              .values({
                userId: u!.id,
                name: desc,
                rulesVersion: "rules-v1",
                advanceMode: "off",
                autoOn: false,
                version: 1,
              })
              .returning();

            const w = JSON.parse(JSON.stringify(baseWorld));
            const { ext } = seedOrgExt(s!.id, []);
            w.org_ext = ext;
            w.auto = JSON.parse(JSON.stringify(autoBase));
            worldSetup(w);

            await db1.transaction((tx) =>
              writeDir(tx, s!.id, {
                "world.json": Buffer.from(JSON.stringify(w, null, 2)),
                "log.md": Buffer.from("# 起居注\n- R1 1522-01-01｜新局\n"),
              }),
            );

            // 连接 1 执行 PUT
            const putView = await db1.transaction((tx) =>
              updateAdvanceModeTx(tx, s!.id, s!.userId, {
                mode: "lazy",
                preset,
              }),
            );

            // 连接 2（跨独立物理连接）执行 GET
            const getView = await getAdvanceModeView(s!.id, s!.userId, db2);

            expect(getView).not.toBeNull();
            expect(getView).toEqual(putView);
          };

          // 1. tri/slots
          await runPgFixture("pg-tri-slots", "每天 3 旬", (w) => {
            w.auto.cfg.cadence = "slots";
            w.auto.cfg.tick_slots = ["早", "12:00", "19:00"];
            w.auto.cfg.xun_per_tick = 3;
            w.auto.cfg.deadline_mode = "ticks";
          });

          // 2. auto_saved
          await runPgFixture("pg-auto-saved", "每天 3 旬", (w) => {
            w.auto_saved = JSON.parse(JSON.stringify(w.auto));
            delete w.auto;
          });

          // 3. already 3 -> select 1
          await runPgFixture("pg-already-3", "每天 1 旬", (w) => {
            w.auto.cfg.cadence = "day";
            w.auto.cfg.xun_per_tick = 3;
          });

          // 4. queue & defer
          await runPgFixture("pg-queue-defer", "每天 3 旬", (w) => {
            w.auto.queue = [{ kind: "act", plan: "赈灾", by: "圣旨" }];
            w.auto.defer = [{ to: "严嵩", lvl: 1, id: "D01", kind: "人事" }];
          });

          // 5. long ticks
          await runPgFixture("pg-long-ticks", "隔天 1 旬", () => {});

          // 6. first enable with org_ext
          await runPgFixture("pg-first-enable", "每天 1 旬", (w) => {
            delete w.auto;
            delete w.auto_saved;
          });
        } finally {
          await sql1.end();
          await sql2.end();
        }
      },
    );

    it.skipIf(!pgAvailable)(
      "在真实 PostgreSQL 下命令失败事务整体回滚（save.advance_mode 不变、world.json 不变、版本不自增）",
      async () => {
        const sql = postgres(pgUrl, { max: 1, prepare: false });
        const realDb = drizzlePostgres(sql, { schema });
        try {
          const [u] = await realDb
            .insert(appUser)
            .values({ email: `adv-pg-fail-${Date.now()}@test.local` })
            .returning();
          const [s] = await realDb
            .insert(save)
            .values({
              userId: u!.id,
              name: "pg-rollback",
              rulesVersion: "rules-v1",
              advanceMode: "off",
              autoOn: false,
              version: 1,
            })
            .returning();

          const w = JSON.parse(JSON.stringify(baseWorld));
          delete w.auto;

          await realDb.transaction((tx) =>
            writeDir(tx, s!.id, {
              "world.json": Buffer.from(JSON.stringify(w, null, 2)),
              "log.md": Buffer.from("# 起居注\n- R1 1522-01-01｜新局\n"),
            }),
          );

          const [saveBefore] = await realDb.select().from(save).where(eq(save.id, s!.id)).limit(1);
          const filesBefore = await loadFiles(realDb, s!.id, ["world.json"]);

          state.mockRunFailure = {
            code: 3,
            stdout: JSON.stringify({ 错误: "真实 PG 模拟失败" }),
            persisted: false,
          };

          await expect(
            realDb.transaction((tx) =>
              updateAdvanceModeTx(tx, s!.id, s!.userId, {
                mode: "lazy",
                preset: "每天 3 旬",
              }),
            ),
          ).rejects.toThrow("推进设置保存失败（auto on --by 圣裁（网页设置））：真实 PG 模拟失败");

          const [saveAfter] = await realDb.select().from(save).where(eq(save.id, s!.id)).limit(1);
          const filesAfter = await loadFiles(realDb, s!.id, ["world.json"]);

          expect(saveAfter!.advanceMode).toBe(saveBefore!.advanceMode);
          expect(saveAfter!.version).toBe(saveBefore!.version);
          expect(filesAfter["world.json"]!.equals(filesBefore["world.json"]!)).toBe(true);
        } finally {
          await sql.end();
        }
      },
    );
  });
});
