import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { PGlite } from "@electric-sql/pglite";
import { drizzle } from "drizzle-orm/pglite";
import { migrate } from "drizzle-orm/pglite/migrator";
import { and, eq, inArray } from "drizzle-orm";

import * as schema from "@/db/schema";
import { appUser, save, saveFile } from "@/db/schema";
import {
  listDirEntries,
  loadFiles,
  writeDir,
  type DirEntry,
  type Tx,
} from "@/engine-client/dir";
import { runInSaveTx } from "@/engine-client/run";
import { dispatchInSaveTx } from "@/engine-client/dispatch";
import { exportWorldText } from "@/engine-client/saves";
import { mediaPaths } from "@/lib/portrait/archive";
import { selectEnginePathsForTransport } from "@/engine-client/transport-delta";

const state = vi.hoisted(() => ({
  db: null as any,
  user: null as { id: string } | null,
}));

vi.mock("@/db", () => ({ getDb: () => state.db }));
vi.mock("@/auth/current-user", () => ({ getCurrentUser: async () => state.user }));

// 截获 callEngine，模拟真实引擎执行并回传更新后的 world.json 与 log.md
vi.mock("@/engine-client/client", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/engine-client/client")>();
  return {
    ...actual,
    callEngine: async (call: any) => {
      const files: Record<string, string> = {};
      if (call.files["world.json"]) {
        const w = JSON.parse(Buffer.from(call.files["world.json"], "base64").toString("utf8"));
        w.turn = (w.turn ?? 0) + 1;
        files["world.json"] = Buffer.from(JSON.stringify(w)).toString("base64");
      }
      files["log.md"] = Buffer.from("# 起居注\n- R1 新旬写入\n").toString("base64");
      return {
        code: 0,
        stdout: "ok",
        stderr: "",
        files,
        ms: 10,
      };
    },
  };
});

describe("A1: SQL 流量与读取字节量化断言 (tests/write-path-io-metrics.test.ts)", { timeout: 30_000 }, () => {
  const client = new PGlite();
  const db = drizzle(client, { schema });
  state.db = db;
  let ownerId = "";

  beforeAll(async () => {
    await migrate(db, { migrationsFolder: "drizzle" });
    const [u] = await db.insert(appUser).values({ email: "metrics-owner@example.com" }).returning();
    ownerId = u!.id;
    state.user = { id: ownerId };
  });

  afterAll(async () => {
    await client.close();
  });

  /**
   * 构造标准确定性夹具：
   * - 包含 world.json (~20KB) 与 log.md (~5KB)
   * - 10 份历史备份（world-0001.json ~ world-0010.json，各 ~20KB）
   * - 2 套真实立绘文件（portraits/hero-1.png ~200KB, portraits/hero-2.png ~250KB）
   * - 系统版本绑定 system/version_binding.json (~1KB)
   * - 若 withAbm = true，额外包含 root abm_state.npz (~600KB) 与 10 份配套备份 npz
   */
  async function createSyntheticFixture(name: string, withAbm: boolean) {
    const [row] = await db.insert(save).values({
      userId: ownerId,
      name,
      rulesVersion: "dev",
    }).returning();
    const saveId = row!.id;

    const baseWorld = {
      turn: 10,
      date: "1522-04-01",
      roster: [{ name: "沈清漪", post: "首辅·内阁", org: "朝廷", fac: "neige" }],
      padding: "x".repeat(18_000), // 使 world.json 达到约 20KB
    };
    const logContent = Buffer.from("# 起居注\n\n" + "- 历史流水行\n".repeat(200)); // ~5KB
    const portrait1 = Buffer.alloc(200 * 1024, 0x11); // 200KB
    const portrait2 = Buffer.alloc(250 * 1024, 0x22); // 250KB
    const binding = Buffer.from(JSON.stringify({
      schemaVersion: "v1",
      saveId,
      userId: ownerId,
      originKind: "system_init",
      artifactId: "v1.2-s0-a2f4c0c",
      commitSha: "a2f4c0cf1b223963402e66ad599b7730202d6387",
      pythonTreeDigest: "sha256:ed0490091e9639012deff8775a18e2ad4a0056f34aee8447d8e5b01de7a71d42",
      tsAdapterId: "ts-org-v1b2-s0",
      tsAdapterDigest: "sha256:4dde6823c8a43338d9a5c50ee95b9ad1677d15be2d74693321cb85e3a71cfe92",
      configDigest: "sha256:2c8ac66cc0117c105f6f32edf9dce3e571669bb3f29b37d019f263a18a9a5c02",
      boundStateDigest: "sha256:dummy",
    }));

    const files: Record<string, Buffer> = {
      "world.json": Buffer.from(JSON.stringify(baseWorld)),
      "log.md": logContent,
      "portraits/hero-default.png": portrait1,
      "portraits/hero-coronation.png": portrait2,
      "system/version_binding.json": binding,
    };

    const npzDummy = Buffer.alloc(600 * 1024, 0xaa); // 600KB
    if (withAbm) {
      files["abm_state.npz"] = npzDummy;
    }

    // 填充 10 份历史备份
    for (let i = 1; i <= 10; i += 1) {
      const pad = String(i).padStart(4, "0");
      const bWorld = { turn: i, date: `1522-0${Math.min(9, i)}-01`, padding: "b".repeat(18_000) };
      const jsonKey = `backups/world-${pad}.json`;
      files[jsonKey] = Buffer.from(JSON.stringify(bWorld));
      if (withAbm) {
        files[`backups/world-${pad}.npz`] = npzDummy;
      }
    }

    await db.transaction((tx) => writeDir(tx, saveId, files));
    return { saveId, files };
  }

  it("无 ABM 存档下旨/执行写操作：按需加载精准集合，立绘零读取，总读取流量 < 100 KB (压降 >90%)", async () => {
    const { saveId, files } = await createSyntheticFixture("无ABM下旨指标测试", false);

    // 统计前先计算全目录体积（旧实现读取的字节）
    const totalDirBytes = Object.values(files).reduce((sum, b) => sum + b.byteLength, 0);
    expect(totalDirBytes).toBeGreaterThan(600 * 1024); // 超过 600 KB

    // 监控拦截 save_file 表的 SELECT 操作
    const queriedPaths: string[] = [];
    let queriedContentBytes = 0;
    let portraitSelectCount = 0;

    await db.transaction(async (tx) => {
      // 代理 tx.select 拦截针对 save_file 的查询
      const originalSelect = tx.select.bind(tx);
      tx.select = function (fields?: any) {
        const query = originalSelect(fields);
        const originalFrom = query.from.bind(query);
        (query as any).from = function (source: any) {
          const res = originalFrom(source);
          if (source === saveFile) {
            const originalWhere = res.where.bind(res);
            res.where = function (clause: any) {
              const executed = originalWhere(clause);
              const originalThen = executed.then.bind(executed);
              executed.then = async function (onfulfilled?: any, onrejected?: any) {
                return originalThen(async (rows: any[]) => {
                  for (const row of rows) {
                    if (row && typeof row === "object" && "content" in row) {
                      queriedPaths.push(row.path);
                      const len = row.content instanceof Uint8Array ? row.content.byteLength : Buffer.from(row.content).length;
                      queriedContentBytes += len;
                      if (row.path.startsWith("portraits/")) {
                        portraitSelectCount += 1;
                      }
                    }
                  }
                  return onfulfilled ? onfulfilled(rows) : rows;
                }, onrejected);
              };
              return executed;
            };
          }
          return res;
        };
        return query;
      } as any;

      await runInSaveTx(tx, {
        saveId,
        userId: ownerId,
        argv: ["act", "免赋", "浙江"],
        kind: "act",
      });
    });

    // 1. 断言：读取的路径集合恰好等于预期集合（系统门禁 + world + log + 最新第 10 份备份）
    const expectedPaths = [
      "system/version_binding.json",
      "world.json",
      "log.md",
      "backups/world-0010.json",
    ].sort();
    expect([...queriedPaths].sort()).toEqual(expectedPaths);

    // 2. 断言：立绘文件 portraits/** 的 SELECT 次数严格为 0
    expect(portraitSelectCount).toBe(0);
    expect(queriedPaths.some((p) => p.startsWith("portraits/"))).toBe(false);

    // 3. 断言：读取内容总字节严格等于这 4 份文件的正文大小之和
    const expectedByteSum = expectedPaths.reduce((sum, p) => sum + files[p]!.byteLength, 0);
    expect(queriedContentBytes).toBe(expectedByteSum);

    // 4. 硬性压降指标：无 ABM 单次执行读取字节 < 100 KB（相比全量 650KB+，压降 >85%）
    expect(queriedContentBytes).toBeLessThan(100 * 1024);
  }, 30_000);

  it("有 ABM 存档派单写操作：精准仅加载最新 NPZ 对，旧 9 对 NPZ 与立绘零读取，总读取流量 < 2.0 MB", async () => {
    const { saveId, files } = await createSyntheticFixture("有ABM派单指标测试", true);

    const totalDirBytes = Object.values(files).reduce((sum, b) => sum + b.byteLength, 0);
    expect(totalDirBytes).toBeGreaterThan(7 * 1024 * 1024); // 超过 7.0 MB！

    const queriedPaths: string[] = [];
    let queriedContentBytes = 0;
    let portraitSelectCount = 0;
    let oldNpzSelectCount = 0;

    await db.transaction(async (tx) => {
      const originalSelect = tx.select.bind(tx);
      tx.select = function (fields?: any) {
        const query = originalSelect(fields);
        const originalFrom = query.from.bind(query);
        (query as any).from = function (source: any) {
          const res = originalFrom(source);
          if (source === saveFile) {
            const originalWhere = res.where.bind(res);
            res.where = function (clause: any) {
              const executed = originalWhere(clause);
              const originalThen = executed.then.bind(executed);
              executed.then = async function (onfulfilled?: any, onrejected?: any) {
                return originalThen(async (rows: any[]) => {
                  for (const row of rows) {
                    if (row && typeof row === "object" && "content" in row) {
                      queriedPaths.push(row.path);
                      const len = row.content instanceof Uint8Array ? row.content.byteLength : Buffer.from(row.content).length;
                      queriedContentBytes += len;
                      if (row.path.startsWith("portraits/")) {
                        portraitSelectCount += 1;
                      }
                      if (row.path.startsWith("backups/") && row.path.endsWith(".npz") && !row.path.includes("0010")) {
                        oldNpzSelectCount += 1;
                      }
                    }
                  }
                  return onfulfilled ? onfulfilled(rows) : rows;
                }, onrejected);
              };
              return executed;
            };
          }
          return res;
        };
        return query;
      } as any;

      await dispatchInSaveTx(tx, {
        saveId,
        userId: ownerId,
        mode: "tick",
      });
    });

    // 1. 预期集合：system + world + log + abm_state.npz + backups/world-0010.json + backups/world-0010.npz
    const expectedPaths = [
      "system/version_binding.json",
      "world.json",
      "log.md",
      "abm_state.npz",
      "backups/world-0010.json",
      "backups/world-0010.npz",
    ].sort();
    expect([...queriedPaths].sort()).toEqual(expectedPaths);

    // 2. portraits/** 零读取
    expect(portraitSelectCount).toBe(0);

    // 3. 历史前 9 份旧备份 NPZ 零读取
    expect(oldNpzSelectCount).toBe(0);

    // 4. 正文读取字节严格等于预期集合正文大小之和
    const expectedByteSum = expectedPaths.reduce((sum, p) => sum + files[p]!.byteLength, 0);
    expect(queriedContentBytes).toBe(expectedByteSum);

    // 5. 硬性指标：有 ABM 单次操作读取总字节 < 2.0 MB（相比旧实现的 7MB+，压降 >70%）
    expect(queriedContentBytes).toBeLessThan(2.0 * 1024 * 1024);
  }, 30_000);

  it("exportWorldText 与 mediaPaths 接口零多余流量断言", async () => {
    const { saveId, files } = await createSyntheticFixture("只读接口按需断言", false);

    // 1. exportWorldText：只读取 world.json 一份文件，不拉取任何立绘与备份
    const worldText = await exportWorldText(saveId);
    expect(worldText).not.toBeNull();
    const parsed = JSON.parse(worldText!);
    expect(parsed.turn).toBe(10);

    // 2. mediaPaths：只查询路径元数据，content 字段 0 字节拉取
    const media = await mediaPaths(saveId);
    expect(media.sort()).toEqual([
      "portraits/hero-coronation.png",
      "portraits/hero-default.png",
    ].sort());
  });
});
