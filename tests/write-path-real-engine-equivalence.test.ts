import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { PGlite } from "@electric-sql/pglite";
import { drizzle } from "drizzle-orm/pglite";
import { migrate } from "drizzle-orm/pglite/migrator";
import { eq } from "drizzle-orm";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import * as schema from "@/db/schema";
import { appUser, save, saveFile } from "@/db/schema";
import {
  dirToPayload,
  listDirEntries,
  loadDir,
  loadFiles,
  payloadToDir,
  writeDir,
  writeDirDelta,
} from "@/engine-client/dir";
import { mergeBackups, trimForTransport } from "@/engine-client/run";
import { extractAppendedLogLines } from "@/engine-client/dispatch";
import { computeDirDelta, selectEnginePathsForTransport } from "@/engine-client/transport-delta";
import { callEngine, type EngineFiles } from "@/engine-client/client";
import { commitNoAdvance, settleFormal, type SettleFormalInput } from "@/lib/org/changes/settle";
import { seedOrgExt } from "@/lib/org/seed";

const roster = [
  { name: "沈清漪", post: "首辅·内阁", org: "朝廷", fac: "neige", fen: "票拟" },
  { name: "秦惊鸿", post: "兵部", org: "朝廷", fac: "neige", fen: "戎政" },
  { name: "温若兰", post: "户部", org: "朝廷", fac: "neige", fen: "度支" },
];

describe("R1: 真实引擎（sim.py 与 authority_change.py）双轨长序列确定性等价证明", { timeout: 90_000 }, () => {
  const client = new PGlite();
  const db = drizzle(client, { schema });
  let ownerId = "";
  let baseWorld: Record<string, any>;
  let autoBase: Record<string, any>;

  beforeAll(async () => {
    await migrate(db, { migrationsFolder: "drizzle" });
    const [u] = await db
      .insert(appUser)
      .values({ email: "real-engine-eq@test.invalid", role: "admin" })
      .returning();
    ownerId = u!.id;

    // 获取真实的 auto 基础配置
    autoBase = JSON.parse(
      execFileSync("python3", ["-c", "import auto,json; print(json.dumps(auto.new_auto()))"], {
        encoding: "utf8",
      }),
    );

    // 用真实 sim.py 初始化干净的世界数据
    const tmp = mkdtempSync(path.join(tmpdir(), "xchao-real-engine-base-"));
    const worldFile = path.join(tmp, "world.json");
    execFileSync("python3", ["sim.py", "--world", worldFile, "init", "--force"]);
    baseWorld = JSON.parse(readFileSync(worldFile, "utf8"));
  }, 30_000);

  afterAll(async () => {
    await client.close();
  });

  /**
   * 逐步双轨执行核对器：
   * 1. 根据当前新轨条目提取按需运输集合 pathsToSend 并组装载荷；
   * 2. 调用真引擎（sim.py 或 authority_change.py）一次，获得真实回包；
   * 3. 同一份回包分别交给旧轨（mergeBackups + writeDir）与新轨（computeDirDelta + writeDirDelta）；
   * 4. 查询两轨 save_file 全表，断言路径列表、sha256 与正文字节 100% 完全相同。
   */
  async function runDualEngineStep(
    saveIdOld: string,
    saveIdNew: string,
    action:
      | { type: "engine"; argv: string[]; kind?: "act" | "event" | "tick" | "undo" | "admin" }
      | { type: "commit_no_advance"; updateWorld: (w: any) => void; logLine: string }
      | { type: "settle"; input: (files: EngineFiles, world: any) => SettleFormalInput },
  ) {
    const isUndo = action.type === "engine" && action.argv[0] === "undo";
    const kind = action.type === "engine"
      ? (isUndo ? "undo" : action.kind ?? (action.argv[0] as any))
      : "apply";

    // 1. 新轨按需计算待运输路径集合与待加载文件
    const entriesNew = await db.transaction((tx) => listDirEntries(tx, saveIdNew));
    const { pathsToLoad, pathsToSend, latestBackup } = selectEnginePathsForTransport(entriesNew, { kind });
    const loadedNew = await db.transaction((tx) => loadFiles(tx, saveIdNew, pathsToLoad));

    // 同时也对旧轨检查运输载荷一致性
    const beforeDirOld = await db.transaction((tx) => loadDir(tx, saveIdOld));
    const trimmedOld = trimForTransport(beforeDirOld);
    expect(Object.keys(trimmedOld).sort()).toEqual([...pathsToSend].sort());

    const payloadFiles: EngineFiles = dirToPayload(
      Object.fromEntries(pathsToSend.map((p) => [p, loadedNew[p]!])),
    );

    let returnedFiles: Record<string, Buffer>;
    let worldOverride: Record<string, any> | null = null;

    if (action.type === "engine") {
      // 本地直跑真实 sim.py 进程
      const res = await callEngine({
        argv: action.argv,
        files: payloadFiles,
      });
      if (res.code !== 0) {
        console.error("callEngine failed code:", res.code, "stdout:", res.stdout, "stderr:", res.stderr);
      }
      expect(res.code).toBe(0);
      expect(res.files).not.toBeNull();
      returnedFiles = payloadToDir(res.files!);
      if (action.argv[0] === "tick") {
        const beforeWorld = JSON.parse(loadedNew["world.json"]!.toString("utf8"));
        const afterWorld = JSON.parse(returnedFiles["world.json"]!.toString("utf8"));
        expect(afterWorld.turn - beforeWorld.turn).toBe(3);
        const appended = extractAppendedLogLines(loadedNew["log.md"], returnedFiles["log.md"]);
        expect(appended).toHaveLength(3);
        expect(appended.every((line) => line.includes("空旬"))).toBe(true);
      }
    } else if (action.type === "commit_no_advance") {
      // 本地直跑真实 api/org/authority_change.py:commit_no_advance
      const currentWorld = JSON.parse(loadedNew["world.json"]!.toString("utf8"));
      const nextWorld = JSON.parse(JSON.stringify(currentWorld));
      action.updateWorld(nextWorld);
      worldOverride = nextWorld;

      const committed = await commitNoAdvance({
        files: payloadFiles,
        world: nextWorld,
        logLine: action.logLine,
      });
      expect(committed.code).toBe(0);
      expect(committed.files).not.toBeNull();
      returnedFiles = payloadToDir(committed.files!);
      returnedFiles["world.json"] = Buffer.from(JSON.stringify(nextWorld, null, 1), "utf8");
    } else if (action.type === "settle") {
      // 本地直跑真实 api/org/authority_change.py:settle
      const currentWorld = JSON.parse(loadedNew["world.json"]!.toString("utf8"));
      const settleParams = action.input(payloadFiles, currentWorld);
      const settled = await settleFormal(settleParams);
      expect(settled.code).toBe(0);
      expect(settled.files).not.toBeNull();
      returnedFiles = payloadToDir(settled.files!);
      if (settled.world) {
        returnedFiles["world.json"] = Buffer.from(JSON.stringify(settled.world, null, 1), "utf8");
        worldOverride = settled.world;
      }
    } else {
      throw new Error("未知动作类型");
    }

    // 2. 将同一份真实回包分别应用至两轨：
    // 旧轨：mergeBackups + writeDir
    await db.transaction(async (tx) => {
      const afterDirOld = mergeBackups(beforeDirOld, returnedFiles);
      if (worldOverride) {
        afterDirOld["world.json"] = Buffer.from(JSON.stringify(worldOverride, null, 1), "utf8");
      }
      await writeDir(tx, saveIdOld, afterDirOld);
    });

    // 新轨：computeDirDelta + writeDirDelta
    await db.transaction(async (tx) => {
      const delta = computeDirDelta({
        existingEntries: entriesNew,
        sentPaths: pathsToSend,
        returnedFiles,
        isUndo,
        latestBackup,
      });
      await writeDirDelta(tx, saveIdNew, delta);
    });

    // 3. 逐级严格断言：save_file 全表 path、sha256 与正文字节 100% 一致！
    const rowsOld = await db
      .select({ path: saveFile.path, sha256: saveFile.sha256, content: saveFile.content })
      .from(saveFile)
      .where(eq(saveFile.saveId, saveIdOld))
      .orderBy(saveFile.path);

    const rowsNew = await db
      .select({ path: saveFile.path, sha256: saveFile.sha256, content: saveFile.content })
      .from(saveFile)
      .where(eq(saveFile.saveId, saveIdNew))
      .orderBy(saveFile.path);

    expect(rowsNew.map((r) => ({ path: r.path, sha256: r.sha256 })))
      .toEqual(rowsOld.map((r) => ({ path: r.path, sha256: r.sha256 })));

    for (let i = 0; i < rowsOld.length; i++) {
      expect(Buffer.from(rowsNew[i]!.content).equals(Buffer.from(rowsOld[i]!.content))).toBe(true);
    }
  }

  it("无 ABM 真实长序列：下旨、派单 event、推三旬 tick、组织变更双路、连续双撤销与 >10 份备份轮转逐步 100% 等价", async () => {
    const [sOld] = await db
      .insert(save)
      .values({ userId: ownerId, name: "无ABM旧轨", rulesVersion: "v1.2-s0-a2f4c0c" })
      .returning();
    const [sNew] = await db
      .insert(save)
      .values({ userId: ownerId, name: "无ABM新轨", rulesVersion: "v1.2-s0-a2f4c0c" })
      .returning();

    const worldCopy = JSON.parse(JSON.stringify(baseWorld));
    worldCopy.roster = roster;
    worldCopy.date = "1522-01-01";
    worldCopy.turn = 1;
    worldCopy.auto = JSON.parse(JSON.stringify(autoBase));
    const { ext } = seedOrgExt(sOld!.id, roster);
    worldCopy.org_ext = ext;

    const initialFiles: Record<string, Buffer> = {
      "world.json": Buffer.from(JSON.stringify(worldCopy, null, 2), "utf8"),
      "log.md": Buffer.from("# 起居注\n\n- R1 1522-01-01｜新局开启\n", "utf8"),
      "portraits/hero-coronation.png": Buffer.from("fake-png-coronation-bytes-1"),
      "portraits/hero-default.png": Buffer.from("fake-png-default-bytes-2"),
      "system/version_binding.json": Buffer.from(JSON.stringify({ schemaVersion: 1 })),
      "upgrades/notes.txt": Buffer.from("升级备注内容，运输隔离不送引擎"),
    };

    await db.transaction((tx) => writeDir(tx, sOld!.id, initialFiles));
    await db.transaction((tx) => writeDir(tx, sNew!.id, initialFiles));

    // ── 步骤 1: 下旨 act ──
    await runDualEngineStep(sOld!.id, sNew!.id, {
      type: "engine",
      argv: ["act", "--type", "拨款", "--target", "太仆寺", "--amount", "10", "--actor", "温若兰"],
      kind: "act",
    });

    // ── 步骤 2: 派单 event ──
    await runDualEngineStep(sOld!.id, sNew!.id, {
      type: "engine",
      argv: ["event", "--seed", "42"],
      kind: "event",
    });

    // ── 步骤 3: 组织变更路径 ①: commit_no_advance（微调配置一次推三旬 xun_per_tick = 3）──
    await runDualEngineStep(sOld!.id, sNew!.id, {
      type: "commit_no_advance",
      updateWorld: (w) => {
        w.auto.cfg.xun_per_tick = 3;
        w.auto.cfg.skip_if_edict = 0;
      },
      logLine: "- R2 组织微调：配置每次调度推进三旬",
    });

    // ── 步骤 4: 派单 tick 一次推三旬 ──
    await runDualEngineStep(sOld!.id, sNew!.id, {
      type: "engine",
      argv: ["tick", "--slot", "2026-01-01", "--json"],
      kind: "tick",
    });

    // ── 步骤 5: 组织变更路径 ②: settle（正式职权结算）──
    await runDualEngineStep(sOld!.id, sNew!.id, {
      type: "settle",
      input: (files) => ({
        files,
        kind: "authority",
        seed: "77",
        actor: "温若兰",
        field: "duty_allow",
        value: { 户部: ["拨款", "赈灾"] },
      }),
    });

    // ── 步骤 6: 再次下旨 act ──
    await runDualEngineStep(sOld!.id, sNew!.id, {
      type: "engine",
      argv: ["act", "--type", "赈灾", "--target", "浙江", "--amount", "20", "--actor", "温若兰"],
      kind: "act",
    });

    // ── 步骤 7: 连续撤销第 1 次（撤销步骤 6 的下旨）──
    await runDualEngineStep(sOld!.id, sNew!.id, {
      type: "engine",
      argv: ["undo", "--force"],
      kind: "undo",
    });

    // ── 步骤 8: 连续撤销第 2 次（撤销步骤 5 的组织动作）──
    await runDualEngineStep(sOld!.id, sNew!.id, {
      type: "engine",
      argv: ["undo", "--force"],
      kind: "undo",
    });

    // ── 步骤 9–18: 连续推进 10 次，累积备份超过 10 份，触发真实 sim.py 备份轮转删除 ──
    const targets = ["太仓", "太仆寺", "光禄寺", "国子监", "工部", "礼部", "刑部", "兵部", "户部", "吏部"];
    for (let i = 0; i < 10; i++) {
      await runDualEngineStep(sOld!.id, sNew!.id, {
        type: "engine",
        argv: ["act", "--type", "拨款", "--target", targets[i]!, "--amount", "5", "--actor", "温若兰"],
        kind: "act",
      });
    }

    // 最终断言：
    // 1. 备份列表严格保持 10 份上限，多余旧备份被显式删除且两轨完全相同
    const finalFiles = await db
      .select({ path: saveFile.path })
      .from(saveFile)
      .where(eq(saveFile.saveId, sNew!.id));
    const backupFiles = finalFiles.filter((f) => f.path.startsWith("backups/"));
    expect(backupFiles.length).toBe(10);

    // 2. 非引擎保全文件全程毫发无损
    const portraitPaths = finalFiles.filter((f) => f.path.startsWith("portraits/")).map((f) => f.path).sort();
    expect(portraitPaths).toEqual(["portraits/hero-coronation.png", "portraits/hero-default.png"]);
    expect(finalFiles.some((f) => f.path === "system/version_binding.json")).toBe(true);
    expect(finalFiles.some((f) => f.path === "upgrades/notes.txt")).toBe(true);
  });

  it("有 ABM 真实长序列：带配套 NPZ 的备份生成、轮转成对清理与撤销成对消费逐步 100% 等价", async () => {
    const [sOld] = await db
      .insert(save)
      .values({ userId: ownerId, name: "有ABM旧轨", rulesVersion: "v1.2-s0-a2f4c0c" })
      .returning();
    const [sNew] = await db
      .insert(save)
      .values({ userId: ownerId, name: "有ABM新轨", rulesVersion: "v1.2-s0-a2f4c0c" })
      .returning();

    // 初始化社会模拟层：生成真实的合规小型 abm_state.npz
    const tmpAbmDir = mkdtempSync(path.join(tmpdir(), "xchao-socsim-init-"));
    const worldForAbm = JSON.parse(JSON.stringify(baseWorld));
    worldForAbm.abm = true;
    worldForAbm.turn = 1;
    const worldPath = path.join(tmpAbmDir, "world.json");
    const npzPath = path.join(tmpAbmDir, "abm_state.npz");
    writeFileSync(worldPath, JSON.stringify(worldForAbm), "utf8");
    const initCode = `
import sys, json
sys.path.insert(0, ${JSON.stringify(process.cwd())})
import socsim
with open(${JSON.stringify(worldPath)}) as f:
    w = json.load(f)
S = socsim.init(w, n=100)
socsim.save(S, ${JSON.stringify(npzPath)})
with open(${JSON.stringify(worldPath)}, 'w') as f:
    json.dump(w, f)
`;
    execFileSync("python3", ["-c", initCode]);
    const realNpzBuffer = readFileSync(npzPath);
    const worldAfterAbmInit = JSON.parse(readFileSync(worldPath, "utf8"));

    const worldCopy = JSON.parse(JSON.stringify(worldAfterAbmInit));
    worldCopy.roster = roster;
    worldCopy.date = "1522-01-01";
    worldCopy.turn = 1;
    worldCopy.auto = JSON.parse(JSON.stringify(autoBase));
    const { ext } = seedOrgExt(sOld!.id, roster);
    worldCopy.org_ext = ext;

    const initialFiles: Record<string, Buffer> = {
      "world.json": Buffer.from(JSON.stringify(worldCopy, null, 2), "utf8"),
      "log.md": Buffer.from("# 起居注\n\n- R1 1522-01-01｜ABM 新局开启\n", "utf8"),
      "abm_state.npz": realNpzBuffer,
      "portraits/hero-default.png": Buffer.from("fake-png-default-bytes-abm"),
      "system/version_binding.json": Buffer.from(JSON.stringify({ schemaVersion: 1 })),
    };

    await db.transaction((tx) => writeDir(tx, sOld!.id, initialFiles));
    await db.transaction((tx) => writeDir(tx, sNew!.id, initialFiles));

    // ── 步骤 1: 下旨 act（带 ABM，真引擎自动生成备份 .json 与配套 .npz）──
    await runDualEngineStep(sOld!.id, sNew!.id, {
      type: "engine",
      argv: ["act", "--type", "拨款", "--target", "太仆寺", "--amount", "10", "--actor", "温若兰"],
      kind: "act",
    });

    // ── 步骤 2: 组织变更 commit_no_advance（带 ABM，authority_change.py 生成备份对）──
    await runDualEngineStep(sOld!.id, sNew!.id, {
      type: "commit_no_advance",
      updateWorld: (w) => {
        w.auto.cfg.xun_per_tick = 3;
        w.auto.cfg.skip_if_edict = 0;
      },
      logLine: "- R2 ABM 组织微调",
    });

    // ── 步骤 3: 派单 tick 一次推三旬 ──
    await runDualEngineStep(sOld!.id, sNew!.id, {
      type: "engine",
      argv: ["tick", "--slot", "2026-01-01", "--json"],
      kind: "tick",
    });

    // ── 步骤 4: 撤销 undo（真引擎成对消费最新备份 .json 与 .npz 并恢复 abm_state.npz）──
    await runDualEngineStep(sOld!.id, sNew!.id, {
      type: "engine",
      argv: ["undo", "--force"],
      kind: "undo",
    });

    // ── 步骤 5–15: 连续推进 11 步，备份对超过 10 对，验证配套 NPZ 轮转删除成对剔除 ──
    for (let i = 0; i < 11; i++) {
      await runDualEngineStep(sOld!.id, sNew!.id, {
        type: "engine",
        argv: ["act", "--type", "拨款", "--target", "太仆寺", "--amount", "5", "--actor", "温若兰"],
        kind: "act",
      });
    }

    // 最终断言：
    // 1. 备份目录下严格保持 10 对配套文件（10 个 .json + 10 个 .npz = 20 个文件）
    const finalFiles = await db
      .select({ path: saveFile.path })
      .from(saveFile)
      .where(eq(saveFile.saveId, sNew!.id));
    const backupJsonFiles = finalFiles.filter((f) => f.path.startsWith("backups/") && f.path.endsWith(".json"));
    const backupNpzFiles = finalFiles.filter((f) => f.path.startsWith("backups/") && f.path.endsWith(".npz"));
    expect(backupJsonFiles.length).toBe(10);
    expect(backupNpzFiles.length).toBe(10);

    // 每个 json 备份都有同名的 npz 备份配套
    const jsonPrefixes = backupJsonFiles.map((f) => f.path.replace(/\.json$/, "")).sort();
    const npzPrefixes = backupNpzFiles.map((f) => f.path.replace(/\.npz$/, "")).sort();
    expect(npzPrefixes).toEqual(jsonPrefixes);

    // 2. 根目录社会模拟状态与非引擎文件完整保留
    expect(finalFiles.some((f) => f.path === "abm_state.npz")).toBe(true);
    expect(finalFiles.some((f) => f.path === "portraits/hero-default.png")).toBe(true);
    expect(finalFiles.some((f) => f.path === "system/version_binding.json")).toBe(true);
  });
});
