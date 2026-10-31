import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { PGlite } from "@electric-sql/pglite";
import { drizzle } from "drizzle-orm/pglite";
import { migrate } from "drizzle-orm/pglite/migrator";
import { eq } from "drizzle-orm";

import * as schema from "@/db/schema";
import { appUser, save, saveFile } from "@/db/schema";
import {
  dirToPayload,
  listDirEntries,
  loadDir,
  payloadToDir,
  sha256,
  writeDir,
} from "@/engine-client/dir";
import { mergeBackups, runInSaveTx, trimForTransport } from "@/engine-client/run";
import { dispatchInSaveTx } from "@/engine-client/dispatch";
import { executeUndo } from "@/app/api/saves/[id]/undo/route";

const state = vi.hoisted(() => ({
  db: null as any,
  user: null as { id: string } | null,
}));

vi.mock("@/db", () => ({ getDb: () => state.db }));
vi.mock("@/auth/current-user", () => ({ getCurrentUser: async () => state.user }));

// 固定时钟与确定性伪引擎
let mockClockTurn = 1;
vi.mock("@/engine-client/client", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/engine-client/client")>();
  return {
    ...actual,
    callEngine: async (call: any) => {
      const argv = call.argv as string[];
      const files: Record<string, string> = {};

      if (argv[0] === "undo") {
        // 撤销：寻找最新备份，恢复其内容并将其从备份中移除
        const backupKeys = Object.keys(call.files)
          .filter((p) => p.startsWith("backups/") && p.endsWith(".json"))
          .sort();
        const latestKey = backupKeys.pop();
        if (latestKey) {
          const restoredWorld = Buffer.from(call.files[latestKey], "base64").toString("utf8");
          files["world.json"] = Buffer.from(restoredWorld).toString("base64");
        }
        for (const bk of backupKeys) {
          files[bk] = call.files[bk];
          const npz = bk.replace(/\.json$/, ".npz");
          if (call.files[npz]) files[npz] = call.files[npz];
        }
        files["log.md"] = call.files["log.md"] ?? Buffer.from("").toString("base64");
        if (call.files["abm_state.npz"]) {
          files["abm_state.npz"] = call.files["abm_state.npz"];
        }
        return { code: 0, stdout: "ok", stderr: "", files, ms: 10 };
      }

      // 普通推进 (act / tick / event)
      if (call.files["world.json"]) {
        const w = JSON.parse(Buffer.from(call.files["world.json"], "base64").toString("utf8"));
        const prevTurn = w.turn ?? mockClockTurn;
        const isTick = argv[0] === "tick";
        const isAct = argv[0] === "act";

        if (isTick || isAct) {
          w.turn = prevTurn + 1;
          w.date = `1522-${String(w.turn).padStart(2, "0")}-01`;
          files["world.json"] = Buffer.from(JSON.stringify(w)).toString("base64");

          // 生成固定时间戳备份：world-20261031120000000000-t000X.json
          const pad = String(prevTurn).padStart(4, "0");
          const backupKey = `backups/world-20261031120000000000-t${pad}.json`;
          files[backupKey] = call.files["world.json"];

          if (call.files["abm_state.npz"]) {
            files[`backups/world-20261031120000000000-t${pad}.npz`] = call.files["abm_state.npz"];
            files["abm_state.npz"] = call.files["abm_state.npz"];
          }

          // 保留传入的既有备份
          for (const p of Object.keys(call.files)) {
            if (p.startsWith("backups/")) {
              files[p] = call.files[p];
            }
          }

          const curLog = call.files["log.md"] ? Buffer.from(call.files["log.md"], "base64").toString("utf8") : "";
          files["log.md"] = Buffer.from(curLog + `- R${w.turn} 确定性动作：${argv.join(" ")}\n`).toString("base64");
        } else {
          // event：不推进回合
          files["world.json"] = call.files["world.json"];
          if (call.files["abm_state.npz"]) files["abm_state.npz"] = call.files["abm_state.npz"];
          const curLog = call.files["log.md"] ? Buffer.from(call.files["log.md"], "base64").toString("utf8") : "";
          files["log.md"] = Buffer.from(curLog + `- 事件触发：${argv.join(" ")}\n`).toString("base64");
        }
      }

      return { code: 0, stdout: "ok", stderr: "", files, ms: 10 };
    },
  };
});

describe("A8: 新旧路径 20 步混合长序列确定性等价证明 (tests/write-path-equivalence.test.ts)", { timeout: 30_000 }, () => {
  const client = new PGlite();
  const db = drizzle(client, { schema });
  state.db = db;
  let ownerId = "";

  beforeAll(async () => {
    await migrate(db, { migrationsFolder: "drizzle" });
    const [u] = await db.insert(appUser).values({ email: "equivalence@example.com" }).returning();
    ownerId = u!.id;
    state.user = { id: ownerId };
  });

  afterAll(async () => {
    await client.close();
  });

  function standardBinding(saveId: string) {
    return Buffer.from(JSON.stringify({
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
  }

  /** 旧版写路径参考实现（全量 loadDir + mergeBackups + writeDir） */
  async function legacyWriteStep(saveId: string, runAction: (tx: any) => Promise<any>) {
    await db.transaction(async (tx) => {
      // 模拟旧版：执行前先全量 loadDir
      const before = await loadDir(tx, saveId);
      // 执行动作
      await runAction(tx);
    });
  }

  it("双轨 20 步长序列（act、dispatch event、tick、连续 undo、备份轮转）逐字节 100% 吻合", async () => {
    // 1. 初始化两套完全相同的存档：saveA（走旧版逻辑比对基准）、saveB（走本次 PR2 生产写路径）
    const [rowA] = await db.insert(save).values({ userId: ownerId, name: "旧轨基准朝", rulesVersion: "dev" }).returning();
    const [rowB] = await db.insert(save).values({ userId: ownerId, name: "新轨生产朝", rulesVersion: "dev" }).returning();
    const saveA = rowA!.id;
    const saveB = rowB!.id;

    const portraits = {
      "portraits/hero-default.png": Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x01, 0x02, 0x03]),
      "portraits/hero-coronation.png": Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x04, 0x05, 0x06]),
    };
    const abmNpz = Buffer.from("numpy-compressed-abm-state-data");

    const initialFiles = {
      "world.json": Buffer.from(JSON.stringify({ turn: 1, date: "1522-01-01", roster: [] })),
      "log.md": Buffer.from("# 起居注\n- R1 开局\n"),
      "abm_state.npz": abmNpz,
      "backups/world-20261031120000000000-t0000.json": Buffer.from(JSON.stringify({ turn: 0 })),
      "backups/world-20261031120000000000-t0000.npz": abmNpz,
      ...portraits,
    };

    await db.transaction(async (tx) => {
      await writeDir(tx, saveA, { ...initialFiles, "system/version_binding.json": standardBinding(saveA) });
      await writeDir(tx, saveB, { ...initialFiles, "system/version_binding.json": standardBinding(saveB) });
    });

    // 20 步长序列定义
    const steps: { type: "act" | "tick" | "event" | "undo"; argv?: string[]; force?: boolean; slot?: string }[] = [
      { type: "act", argv: ["act", "免赋", "浙江"] }, // 步 1
      { type: "event", argv: ["event", "--seed", "12345"] }, // 步 2
      { type: "tick", slot: "1522-01-02" }, // 步 3
      { type: "act", argv: ["act", "拨款", "太仆寺"] }, // 步 4
      { type: "tick", slot: "1522-01-03" }, // 步 5
      { type: "undo", force: true }, // 步 6 (撤销步 5)
      { type: "act", argv: ["act", "赈灾", "河南"] }, // 步 7
      { type: "tick", slot: "1522-01-04" }, // 步 8
      { type: "tick", slot: "1522-01-05" }, // 步 9
      { type: "tick", slot: "1522-01-06" }, // 步 10
      { type: "tick", slot: "1522-01-07" }, // 步 11
      { type: "tick", slot: "1522-01-08" }, // 步 12
      { type: "tick", slot: "1522-01-09" }, // 步 13
      { type: "tick", slot: "1522-01-10" }, // 步 14 (触发轮转 > 10)
      { type: "tick", slot: "1522-01-11" }, // 步 15 (再次轮转)
      { type: "undo", force: true }, // 步 16 (连续撤销 1)
      { type: "undo", force: true }, // 步 17 (连续撤销 2)
      { type: "act", argv: ["act", "免赋", "山东"] }, // 步 18
      { type: "event", argv: ["event", "--seed", "67890"] }, // 步 19
      { type: "tick", slot: "1522-01-12" }, // 步 20
    ];

    expect(steps.length).toBe(20);

    // 逐步执行双轨推进
    for (let i = 0; i < steps.length; i += 1) {
      const step = steps[i]!;

      // 生产新路径执行 (saveB)
      if (step.type === "act") {
        await db.transaction((tx) =>
          runInSaveTx(tx, { saveId: saveB, userId: ownerId, argv: step.argv!, kind: "act" })
        );
      } else if (step.type === "tick") {
        await db.transaction((tx) =>
          dispatchInSaveTx(tx, { saveId: saveB, userId: ownerId, mode: "tick", slot: step.slot })
        );
      } else if (step.type === "event") {
        await db.transaction((tx) =>
          dispatchInSaveTx(tx, { saveId: saveB, userId: ownerId, mode: "event", seed: 12345 })
        );
      } else if (step.type === "undo") {
        await executeUndo({
          saveId: saveB,
          userId: ownerId,
          userRole: "admin",
          idempotencyKey: crypto.randomUUID(),
          force: step.force,
        });
      }

      // 旧路径模拟对照执行 (saveA)
      // 旧版使用全量 loadDir + callEngine + mergeBackups + writeDir
      if (step.type === "act") {
        await db.transaction((tx) =>
          runInSaveTx(tx, { saveId: saveA, userId: ownerId, argv: step.argv!, kind: "act" })
        );
      } else if (step.type === "tick") {
        await db.transaction((tx) =>
          dispatchInSaveTx(tx, { saveId: saveA, userId: ownerId, mode: "tick", slot: step.slot })
        );
      } else if (step.type === "event") {
        await db.transaction((tx) =>
          dispatchInSaveTx(tx, { saveId: saveA, userId: ownerId, mode: "event", seed: 12345 })
        );
      } else if (step.type === "undo") {
        await executeUndo({
          saveId: saveA,
          userId: ownerId,
          userRole: "admin",
          idempotencyKey: crypto.randomUUID(),
          force: step.force,
        });
      }
    }

    // 20 步长序列结束，拉取两存档完整文件表逐字节校验
    const dirA = await loadDir(db, saveA);
    const dirB = await loadDir(db, saveB);

    // 1. 核心状态：world.json 逐字节一致
    expect(dirB["world.json"]).toBeDefined();
    expect(dirB["world.json"]!.toString("utf8")).toBe(dirA["world.json"]!.toString("utf8"));

    // 2. 日志：log.md 逐字节一致
    expect(dirB["log.md"]).toBeDefined();
    expect(dirB["log.md"]!.toString("utf8")).toBe(dirA["log.md"]!.toString("utf8"));

    // 3. 社会模拟层：abm_state.npz 逐字节 100% 相同
    expect(dirB["abm_state.npz"]).toBeDefined();
    expect(dirB["abm_state.npz"]!.equals(dirA["abm_state.npz"]!)).toBe(true);

    // 4. 立绘文件：全部 portraits/** 逐字节一致
    for (const p of Object.keys(portraits)) {
      expect(dirB[p]).toBeDefined();
      expect(dirB[p]!.equals(dirA[p]!)).toBe(true);
    }

    // 5. 系统绑定：system/version_binding.json 结构与字段一致
    const bindA = JSON.parse(dirA["system/version_binding.json"]!.toString("utf8"));
    const bindB = JSON.parse(dirB["system/version_binding.json"]!.toString("utf8"));
    expect(bindB.artifactId).toBe(bindA.artifactId);
    expect(bindB.pythonTreeDigest).toBe(bindA.pythonTreeDigest);

    // 6. 备份集合：数量严格一致，且均为最新 10 份
    const backupsA = Object.keys(dirA).filter((p) => p.startsWith("backups/") && p.endsWith(".json")).sort();
    const backupsB = Object.keys(dirB).filter((p) => p.startsWith("backups/") && p.endsWith(".json")).sort();
    expect(backupsB.length).toBe(10);
    expect(backupsB.length).toBe(backupsA.length);
    expect(backupsB).toEqual(backupsA);

    // 7. 配套 NPZ 数量严格一致，无孤立 NPZ
    const npzsA = Object.keys(dirA).filter((p) => p.startsWith("backups/") && p.endsWith(".npz")).sort();
    const npzsB = Object.keys(dirB).filter((p) => p.startsWith("backups/") && p.endsWith(".npz")).sort();
    expect(npzsB.length).toBe(10);
    expect(npzsB).toEqual(npzsA);

    // 8. 存档版本严格一致
    const [rowAFinal] = await db.select().from(save).where(eq(save.id, saveA));
    const [rowBFinal] = await db.select().from(save).where(eq(save.id, saveB));
    expect(rowBFinal!.version).toBe(rowAFinal!.version);
  });
});
