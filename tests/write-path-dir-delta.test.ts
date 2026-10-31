import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { PGlite } from "@electric-sql/pglite";
import { drizzle } from "drizzle-orm/pglite";
import { migrate } from "drizzle-orm/pglite/migrator";
import { and, eq, sql } from "drizzle-orm";

import * as schema from "@/db/schema";
import { appUser, eventLog, idempotency, save, saveFile } from "@/db/schema";
import {
  listDirEntries,
  loadFiles,
  sha256,
  writeDir,
} from "@/engine-client/dir";
import { runInSaveTx } from "@/engine-client/run";
import { dispatchInSaveTx } from "@/engine-client/dispatch";
import { executeUndo } from "@/app/api/saves/[id]/undo/route";
import { ReadOnlyVersionGateError } from "@/lib/versioning/gate";

const state = vi.hoisted(() => ({
  db: null as any,
  user: null as { id: string } | null,
  simulatedEngineError: false,
  multiXunTick: false,
}));

vi.mock("@/db", () => ({ getDb: () => state.db }));
vi.mock("@/auth/current-user", () => ({ getCurrentUser: async () => state.user }));

// 截获并模拟真实 callEngine 行为
vi.mock("@/engine-client/client", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/engine-client/client")>();
  return {
    ...actual,
    callEngine: async (call: any) => {
      if (state.simulatedEngineError) {
        throw new Error("Simulated engine crash / timeout failure");
      }

      const files: Record<string, string> = {};
      const argv = call.argv as string[];
      const isUndo = argv[0] === "undo";

      if (isUndo) {
        // 撤销：恢复 world 并删除最新备份
        const backupKeys = Object.keys(call.files)
          .filter((p) => p.startsWith("backups/") && p.endsWith(".json"))
          .sort();
        const latestKey = backupKeys.pop();
        if (latestKey) {
          const restoredWorld = Buffer.from(call.files[latestKey], "base64").toString("utf8");
          files["world.json"] = Buffer.from(restoredWorld).toString("base64");
          // 撤销消费：不回传 latestKey
        }
        for (const bk of backupKeys) {
          files[bk] = call.files[bk];
          const npz = bk.replace(/\.json$/, ".npz");
          if (call.files[npz]) files[npz] = call.files[npz];
        }
        files["log.md"] = call.files["log.md"] ?? Buffer.from("").toString("base64");
        return { code: 0, stdout: "撤销成功", stderr: "", files, ms: 10 };
      }

      // 正常推进（act / tick）
      if (call.files["world.json"]) {
        const w = JSON.parse(Buffer.from(call.files["world.json"], "base64").toString("utf8"));
        const prevTurn = w.turn ?? 0;
        const advanceTurns = state.multiXunTick ? 3 : 1;
        w.turn = prevTurn + advanceTurns;
        files["world.json"] = Buffer.from(JSON.stringify(w)).toString("base64");

        if (call.files["abm_state.npz"]) {
          files["abm_state.npz"] = call.files["abm_state.npz"];
        }

        // 引擎生成备份：保存推进前的状态
        const pad = String(prevTurn).padStart(4, "0");
        const newBackupKey = `backups/world-${pad}.json`;
        files[newBackupKey] = call.files["world.json"];
        if (call.files["abm_state.npz"]) {
          files[`backups/world-${pad}.npz`] = call.files["abm_state.npz"];
        }

        // 保持原样带回传过来的旧备份
        for (const p of Object.keys(call.files)) {
          if (p.startsWith("backups/")) {
            files[p] = call.files[p];
          }
        }
      }

      if (state.multiXunTick) {
        const curLog = call.files["log.md"] ? Buffer.from(call.files["log.md"], "base64").toString("utf8") : "";
        const appended = "\n- R1 推进第一旬\n- R2 推进第二旬\n- R3 推进第三旬\n";
        files["log.md"] = Buffer.from(curLog + appended).toString("base64");
      } else {
        const curLog = call.files["log.md"] ? Buffer.from(call.files["log.md"], "base64").toString("utf8") : "";
        files["log.md"] = Buffer.from(curLog + `\n- R${call.files["world.json"] ? JSON.parse(Buffer.from(call.files["world.json"], "base64").toString("utf8")).turn : 1} 单旬推进\n`).toString("base64");
      }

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

describe("A2–A6: 契约保全、轮转配套、撤销作废与原子回滚 (tests/write-path-dir-delta.test.ts)", { timeout: 30_000 }, () => {
  const client = new PGlite();
  const db = drizzle(client, { schema });
  state.db = db;
  let ownerId = "";

  beforeAll(async () => {
    await migrate(db, { migrationsFolder: "drizzle" });
    const [u] = await db.insert(appUser).values({ email: "delta-user@example.com" }).returning();
    ownerId = u!.id;
    state.user = { id: ownerId };
  });

  afterAll(async () => {
    await client.close();
  });

  function makeStandardBinding(saveId: string, customArtifactId?: string) {
    return Buffer.from(JSON.stringify({
      schemaVersion: "v1",
      saveId,
      userId: ownerId,
      originKind: "system_init",
      artifactId: customArtifactId ?? "v1.2-s0-a2f4c0c",
      commitSha: "a2f4c0cf1b223963402e66ad599b7730202d6387",
      pythonTreeDigest: "sha256:ed0490091e9639012deff8775a18e2ad4a0056f34aee8447d8e5b01de7a71d42",
      tsAdapterId: "ts-org-v1b2-s0",
      tsAdapterDigest: "sha256:4dde6823c8a43338d9a5c50ee95b9ad1677d15be2d74693321cb85e3a71cfe92",
      configDigest: "sha256:2c8ac66cc0117c105f6f32edf9dce3e571669bb3f29b37d019f263a18a9a5c02",
      boundStateDigest: "sha256:dummy",
    }));
  }

  it("A2: 媒体文件（立绘）原字节保全：在下旨、推进、撤销长序列中行数、大小与 sha256 100% 恒等", async () => {
    const [row] = await db.insert(save).values({ userId: ownerId, name: "立绘保全验证朝", rulesVersion: "dev" }).returning();
    const saveId = row!.id;

    // 预置 3 套真实立绘二进制
    const portraits = {
      "portraits/hero-chaofu.png": Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x01, 0x02, 0x03]),
      "portraits/hero-changfu.png": Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x04, 0x05, 0x06]),
      "portraits/hero-bianfu.png": Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x07, 0x08, 0x09]),
    };
    const portraitHashes = Object.fromEntries(
      Object.entries(portraits).map(([p, buf]) => [p, sha256(buf)])
    );

    const initialFiles = {
      "world.json": Buffer.from(JSON.stringify({ turn: 1, date: "1522-01-01", roster: [] })),
      "log.md": Buffer.from("# 起居注\n- R1 开局\n"),
      "system/version_binding.json": makeStandardBinding(saveId),
      ...portraits,
    };
    await db.transaction((tx) => writeDir(tx, saveId, initialFiles));

    // 1. 下旨 (act)
    await db.transaction((tx) =>
      runInSaveTx(tx, {
        saveId,
        userId: ownerId,
        argv: ["act", "免赋", "浙江"],
        kind: "act",
      })
    );

    // 2. 派单 (tick)
    await db.transaction((tx) =>
      dispatchInSaveTx(tx, {
        saveId,
        userId: ownerId,
        mode: "tick",
      })
    );

    // 3. 撤销 (undo)
    await executeUndo({
      saveId,
      userId: ownerId,
      userRole: "admin",
      idempotencyKey: crypto.randomUUID(),
      force: true,
    });

    // 4. 严格断言：save_file 中所有 portraits/** 行数仍为 3，且每张图哈希与大小 100% 恒等
    const dbEntries = await listDirEntries(db, saveId);
    const portraitEntries = dbEntries.filter((e) => e.path.startsWith("portraits/"));
    expect(portraitEntries.length).toBe(3);

    const loadedPortraits = await loadFiles(db, saveId, Object.keys(portraits));
    for (const [p, expectedBuf] of Object.entries(portraits)) {
      expect(loadedPortraits[p]).toBeDefined();
      expect(loadedPortraits[p]!.byteLength).toBe(expectedBuf.byteLength);
      expect(sha256(loadedPortraits[p]!)).toBe(portraitHashes[p]);
    }
  });

  it("A3: 系统元数据与版本门禁保全：正常写入元数据无损；门禁拦截 422 立即中止零写入", async () => {
    const [row] = await db.insert(save).values({ userId: ownerId, name: "版本门禁保全验证朝", rulesVersion: "dev" }).returning();
    const saveId = row!.id;
    const bindingBuf = makeStandardBinding(saveId);
    const bindingHash = sha256(bindingBuf);

    await db.transaction((tx) =>
      writeDir(tx, saveId, {
        "world.json": Buffer.from(JSON.stringify({ turn: 1, date: "1522-01-01" })),
        "log.md": Buffer.from("# 起居注\n"),
        "system/version_binding.json": bindingBuf,
      })
    );

    // 1. 正常写入：system/version_binding.json 完好无损
    await db.transaction((tx) =>
      runInSaveTx(tx, {
        saveId,
        userId: ownerId,
        argv: ["act", "免赋", "江西"],
        kind: "act",
      })
    );
    const loaded = await loadFiles(db, saveId, ["system/version_binding.json"]);
    expect(loaded["system/version_binding.json"]).toBeDefined();
    expect(sha256(loaded["system/version_binding.json"]!)).toBe(bindingHash);

    // 2. 门禁拦截测试：将 system/version_binding.json 篡改为未在 manifest 注册的非法 artifactId
    const illegalBinding = makeStandardBinding(saveId, "unknown-unsupported-artifact-xyz");
    await db.transaction((tx) =>
      writeDir(tx, saveId, { "system/version_binding.json": illegalBinding })
    );

    // 尝试在非法版本下执行写入
    let gateError: any = null;
    try {
      await db.transaction((tx) =>
        runInSaveTx(tx, {
          saveId,
          userId: ownerId,
          argv: ["act", "赈灾", "河南"],
          kind: "act",
        })
      );
    } catch (err) {
      gateError = err;
    }

    // 必须抛出只读版本门禁异常
    expect(gateError).toBeInstanceOf(ReadOnlyVersionGateError);
    expect(gateError.code).toBe(422);

    // 事务被安全中止，版本与内容零写入
    const [saveRow] = await db.select().from(save).where(eq(save.id, saveId));
    expect(saveRow!.version).toBe(1); // 未自增
  });

  it("A4: 备份轮转与 NPZ 可选配套：备份达 12 份时始终精确保留最新 10 份，旧 NPZ 联动删除，零孤立 NPZ", async () => {
    const [row] = await db.insert(save).values({ userId: ownerId, name: "备份轮转配套验证朝", rulesVersion: "dev" }).returning();
    const saveId = row!.id;

    // 预置基础世界与初始 9 份带配套 NPZ 的备份
    const npzDummy = Buffer.from("dummy-npz-content");
    const initialFiles: Record<string, Buffer> = {
      "world.json": Buffer.from(JSON.stringify({ turn: 10, date: "1522-04-01" })),
      "log.md": Buffer.from("# 起居注\n"),
      "abm_state.npz": npzDummy,
      "system/version_binding.json": makeStandardBinding(saveId),
    };
    for (let i = 1; i <= 9; i += 1) {
      const pad = String(i).padStart(4, "0");
      initialFiles[`backups/world-${pad}.json`] = Buffer.from(JSON.stringify({ turn: i }));
      initialFiles[`backups/world-${pad}.npz`] = npzDummy;
    }
    await db.transaction((tx) => writeDir(tx, saveId, initialFiles));

    // 推进第 1 次 -> 产生第 10 份备份 (world-0010)
    await db.transaction((tx) =>
      dispatchInSaveTx(tx, { saveId, userId: ownerId, mode: "tick", slot: "1522-04-02" })
    );
    // 推进第 2 次 -> 产生第 11 份备份 (world-0011)，触发轮转，删除最旧的 world-0001.json 与 world-0001.npz
    await db.transaction((tx) =>
      dispatchInSaveTx(tx, { saveId, userId: ownerId, mode: "tick", slot: "1522-04-03" })
    );
    // 推进第 3 次 -> 产生第 12 份备份 (world-0012)，再次轮转，删除 world-0002.json 与 world-0002.npz
    await db.transaction((tx) =>
      dispatchInSaveTx(tx, { saveId, userId: ownerId, mode: "tick", slot: "1522-04-04" })
    );

    const currentEntries = await listDirEntries(db, saveId);
    const currentPaths = currentEntries.map((e) => e.path);

    const backupJsons = currentPaths.filter((p) => p.startsWith("backups/") && p.endsWith(".json")).sort();
    const backupNpzs = currentPaths.filter((p) => p.startsWith("backups/") && p.endsWith(".npz")).sort();

    // 1. 精确只保留最新 10 份 JSON
    expect(backupJsons.length).toBe(10);
    // 2. 最旧的 0001 和 0002 物理删除
    expect(currentPaths).not.toContain("backups/world-0001.json");
    expect(currentPaths).not.toContain("backups/world-0001.npz");
    expect(currentPaths).not.toContain("backups/world-0002.json");
    expect(currentPaths).not.toContain("backups/world-0002.npz");

    // 3. 每一个保留的 JSON 都有对应的配套 NPZ，零孤立 NPZ
    expect(backupNpzs.length).toBe(10);
    for (const j of backupJsons) {
      const companion = j.replace(/\.json$/, ".npz");
      expect(currentPaths).toContain(companion);
    }
  });

  it("A5: 多旬推进与撤销全部作废：xun_per_tick=3 新增 3 行起居注，undo 后最新备份删除且 3 行全部 voided", async () => {
    const [row] = await db.insert(save).values({ userId: ownerId, name: "多旬推进撤销作废朝", rulesVersion: "dev" }).returning();
    const saveId = row!.id;

    await db.transaction((tx) =>
      writeDir(tx, saveId, {
        "world.json": Buffer.from(JSON.stringify({ turn: 1, date: "1522-01-01" })),
        "log.md": Buffer.from("# 起居注\n"),
        "system/version_binding.json": makeStandardBinding(saveId),
      })
    );

    // 启用多旬推进模拟 (3 旬)
    state.multiXunTick = true;
    try {
      await db.transaction((tx) =>
        dispatchInSaveTx(tx, { saveId, userId: ownerId, mode: "tick" })
      );
    } finally {
      state.multiXunTick = false;
    }

    // 检查写入了 3 条 event_log
    const logs = await db.select().from(eventLog).where(eq(eventLog.saveId, saveId)).orderBy(eventLog.seq);
    expect(logs.length).toBe(3);
    expect(logs.every((l) => !l.voided)).toBe(true);

    const entriesBeforeUndo = await listDirEntries(db, saveId);
    expect(entriesBeforeUndo.some((e) => e.path === "backups/world-0001.json")).toBe(true);

    // 执行撤销
    const undoRes = await executeUndo({
      saveId,
      userId: ownerId,
      userRole: "admin",
      idempotencyKey: crypto.randomUUID(),
      force: true,
    });
    expect(undoRes.code).toBe(0);

    // 断言 1：多旬推进生成的最新备份被物理消费删除
    const entriesAfterUndo = await listDirEntries(db, saveId);
    expect(entriesAfterUndo.some((e) => e.path === "backups/world-0001.json")).toBe(false);

    // 断言 2：对应的 3 行起居注全部被标记为 voided = true
    const logsAfterUndo = await db.select().from(eventLog).where(eq(eventLog.saveId, saveId)).orderBy(eventLog.seq);
    expect(logsAfterUndo.length).toBe(3);
    expect(logsAfterUndo.every((l) => l.voided)).toBe(true);
  });

  it("A6: 异常中断原子回滚：引擎报错或异常崩溃，数据库事务完整回滚，零虚增，零半份写入，零 pending 残留", async () => {
    const [row] = await db.insert(save).values({ userId: ownerId, name: "原子回滚验证朝", rulesVersion: "dev" }).returning();
    const saveId = row!.id;
    const initialFiles = {
      "world.json": Buffer.from(JSON.stringify({ turn: 1, date: "1522-01-01" })),
      "log.md": Buffer.from("# 起居注\n"),
      "system/version_binding.json": makeStandardBinding(saveId),
    };
    await db.transaction((tx) => writeDir(tx, saveId, initialFiles));

    const initialEntries = await listDirEntries(db, saveId);

    // 开启模拟引擎异常崩溃
    state.simulatedEngineError = true;
    let runError: any = null;
    const idempotencyKey = crypto.randomUUID();

    try {
      await db.transaction((tx) =>
        runInSaveTx(tx, {
          saveId,
          userId: ownerId,
          argv: ["act", "免赋", "浙江"],
          kind: "act",
          idempotencyKey,
        })
      );
    } catch (err) {
      runError = err;
    } finally {
      state.simulatedEngineError = false;
    }

    expect(runError).not.toBeNull();

    // 断言 1：save.version 绝不虚增
    const [saveAfter] = await db.select().from(save).where(eq(save.id, saveId));
    expect(saveAfter!.version).toBe(0);

    // 断言 2：save_file 零半份写入，文件集合与元数据严格等同初始状态
    const currentEntries = await listDirEntries(db, saveId);
    expect(currentEntries.map((e) => e.path).sort()).toEqual(initialEntries.map((e) => e.path).sort());

    // 断言 3：idempotency 表无 pending 记录残留
    const pendingRows = await db.select().from(idempotency).where(eq(idempotency.userId, ownerId));
    const hasPending = pendingRows.some((r) => {
      const resp = r.response as any;
      return resp && resp.pending === true;
    });
    expect(hasPending).toBe(false);
  });
});
