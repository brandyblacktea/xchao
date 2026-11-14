import { createHash } from "node:crypto";

import { PGlite } from "@electric-sql/pglite";
import { drizzle } from "drizzle-orm/pglite";
import { migrate } from "drizzle-orm/pglite/migrator";
import { and, eq } from "drizzle-orm";
import { beforeAll, describe, expect, it } from "vitest";

import * as schema from "@/db/schema";
import { appUser, save, saveFile, worldState } from "@/db/schema";
import {
  listDirEntries,
  writeDirDelta,
  type DirDelta,
  type DirEntry,
  type DirMap,
} from "@/engine-client/dir";
import { mergeBackups, trimForTransport } from "@/engine-client/run";
import {
  applyDeltaToDir,
  computeDirDelta,
  selectEnginePathsForTransport,
} from "@/engine-client/transport-delta";

function sha256(buf: Buffer): string {
  return createHash("sha256").update(buf).digest("hex");
}

function dirEntriesOf(dir: DirMap): DirEntry[] {
  return Object.entries(dir).map(([path, buf]) => ({
    path,
    size: buf.length,
    sha256: sha256(buf),
  }));
}

function b(content: string): Buffer {
  return Buffer.from(content, "utf8");
}

/**
 * 核心对比辅助：分别用旧逻辑与新逻辑计算合并结果，并断言两者绝对一致。
 */
function assertEquivalenceWithOldImplementation(params: {
  before: DirMap;
  returnedFiles: DirMap;
  isUndo?: boolean;
}) {
  const { before, returnedFiles, isUndo = false } = params;

  // 1. 旧逻辑：trimForTransport 发送，mergeBackups 合并
  const oldSent = trimForTransport(before);
  const oldMerged = mergeBackups(before, returnedFiles);

  // 2. 新逻辑：selectEnginePathsForTransport 选择，computeDirDelta 差分，applyDeltaToDir 应用
  const entries = dirEntriesOf(before);
  const selected = selectEnginePathsForTransport(entries, { isUndo });
  const delta = computeDirDelta({
    existingEntries: entries,
    sentPaths: selected.pathsToSend,
    returnedFiles,
    isUndo,
    latestBackup: selected.latestBackup,
  });
  const newMerged = applyDeltaToDir(before, delta);

  // 3. 断言发送路径集合一致
  expect(new Set(selected.pathsToSend)).toEqual(new Set(Object.keys(oldSent)));

  // 4. 断言合并后路径集合完全一致
  const oldKeys = Object.keys(oldMerged).sort();
  const newKeys = Object.keys(newMerged).sort();
  expect(newKeys).toEqual(oldKeys);

  // 5. 断言每个文件的字节内容完全相同
  for (const key of oldKeys) {
    const oldBuf = oldMerged[key]!;
    const newBuf = newMerged[key]!;
    expect(newBuf.equals(oldBuf)).toBe(true);
  }

  return { oldMerged, newMerged, delta, selected };
}

describe("纯函数算子与新旧实现对照测试", () => {
  it("场景 1：无 ABM 基础推进（单次生成新备份，原样保全立绘与门禁）", () => {
    const before: DirMap = {
      "world.json": b(JSON.stringify({ turn: 1, date: "嘉靖元年正月早" })),
      "log.md": b("# 起居注\n"),
      "backups/world-20261031000000000000-t0000.json": b(JSON.stringify({ turn: 0 })),
      "portraits/hero.png": Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x01]),
      "system/version_binding.json": b(JSON.stringify({ formatVersion: 1 })),
    };

    const returnedFiles: DirMap = {
      "world.json": b(JSON.stringify({ turn: 2, date: "嘉靖元年正月午" })),
      "log.md": b("# 起居注\n- 推进一旬\n"),
      "backups/world-20261031000000000000-t0000.json": b(JSON.stringify({ turn: 0 })),
      "backups/world-20261031010000000000-t0001.json": b(JSON.stringify({ turn: 1 })),
    };

    const { delta, selected } = assertEquivalenceWithOldImplementation({
      before,
      returnedFiles,
    });

    // 门禁进 pathsToLoad 但不进 pathsToSend
    expect(selected.pathsToLoad).toContain("system/version_binding.json");
    expect(selected.pathsToSend).not.toContain("system/version_binding.json");
    expect(selected.latestBackup?.jsonPath).toBe("backups/world-20261031000000000000-t0000.json");
    expect(selected.latestBackup?.npzPath).toBeUndefined();

    // delta.deletes 为空，立绘与门禁被保留
    expect(delta.deletes).toHaveLength(0);
  });

  it("场景 2：全程开启 ABM（NPZ 配套生成、加载与传输）", () => {
    const before: DirMap = {
      "world.json": b(JSON.stringify({ turn: 1, abm: true })),
      "log.md": b("# 起居注\n"),
      "abm_state.npz": b("npz-data-1"),
      "backups/world-20261031000000000000-t0000.json": b(JSON.stringify({ turn: 0 })),
      "backups/world-20261031000000000000-t0000.npz": b("npz-backup-0"),
      "portraits/hero.png": b("portrait-bytes"),
    };

    const returnedFiles: DirMap = {
      "world.json": b(JSON.stringify({ turn: 2, abm: true })),
      "log.md": b("# 起居注\n- 推进\n"),
      "abm_state.npz": b("npz-data-2"),
      "backups/world-20261031000000000000-t0000.json": b(JSON.stringify({ turn: 0 })),
      "backups/world-20261031000000000000-t0000.npz": b("npz-backup-0"),
      "backups/world-20261031010000000000-t0001.json": b(JSON.stringify({ turn: 1 })),
      "backups/world-20261031010000000000-t0001.npz": b("npz-backup-1"),
    };

    const { selected } = assertEquivalenceWithOldImplementation({
      before,
      returnedFiles,
    });

    expect(selected.pathsToSend).toContain("abm_state.npz");
    expect(selected.latestBackup?.jsonPath).toBe("backups/world-20261031000000000000-t0000.json");
    expect(selected.latestBackup?.npzPath).toBe("backups/world-20261031000000000000-t0000.npz");
  });

  it("场景 3：ABM 启停混合（历史部分快照带 NPZ，部分不带）", () => {
    const before: DirMap = {
      "world.json": b(JSON.stringify({ turn: 3, abm: true })),
      "log.md": b("# 起居注\n"),
      "abm_state.npz": b("npz-data-3"),
      // 早期未开 ABM，纯 JSON
      "backups/world-20261031000000000000-t0000.json": b(JSON.stringify({ turn: 0 })),
      "backups/world-20261031010000000000-t0001.json": b(JSON.stringify({ turn: 1 })),
      // 后期开启 ABM，带 NPZ
      "backups/world-20261031020000000000-t0002.json": b(JSON.stringify({ turn: 2 })),
      "backups/world-20261031020000000000-t0002.npz": b("npz-backup-2"),
      "portraits/hero.png": b("portrait-bytes"),
    };

    const returnedFiles: DirMap = {
      "world.json": b(JSON.stringify({ turn: 4, abm: true })),
      "log.md": b("# 起居注\n- 推进\n"),
      "abm_state.npz": b("npz-data-4"),
      "backups/world-20261031020000000000-t0002.json": b(JSON.stringify({ turn: 2 })),
      "backups/world-20261031020000000000-t0002.npz": b("npz-backup-2"),
      "backups/world-20261031030000000000-t0003.json": b(JSON.stringify({ turn: 3 })),
      "backups/world-20261031030000000000-t0003.npz": b("npz-backup-3"),
    };

    assertEquivalenceWithOldImplementation({ before, returnedFiles });
  });

  it("场景 4：旧命名格式备份兼容（world-回合-时间-微秒.json）", () => {
    const before: DirMap = {
      "world.json": b(JSON.stringify({ turn: 2 })),
      "log.md": b("# 起居注\n"),
      "backups/world-0001-20261029-000000.json": b(JSON.stringify({ turn: 0 })),
      "backups/world-0002-20261029-000001.json": b(JSON.stringify({ turn: 1 })),
    };

    const returnedFiles: DirMap = {
      "world.json": b(JSON.stringify({ turn: 3 })),
      "log.md": b("# 起居注\n"),
      "backups/world-0002-20261029-000001.json": b(JSON.stringify({ turn: 1 })),
      "backups/world-0003-20261029-000002.json": b(JSON.stringify({ turn: 2 })),
    };

    const { selected } = assertEquivalenceWithOldImplementation({ before, returnedFiles });
    expect(selected.latestBackup?.jsonPath).toBe("backups/world-0002-20261029-000001.json");
  });

  it("场景 5：超过 10 份轮转（JSON 计数、NPZ 存在才联动删除）", () => {
    const before: DirMap = {
      "world.json": b(JSON.stringify({ turn: 10 })),
      "log.md": b("# 起居注\n"),
      "portraits/hero.png": b("portrait"),
    };

    // 构造 10 份历史备份：
    // t0001 带 NPZ，t0002 不带 NPZ，其余均带 NPZ
    for (let i = 1; i <= 10; i++) {
      const pad = String(i).padStart(4, "0");
      const name = `backups/world-20261031${String(i).padStart(2, "0")}0000000000-t${pad}.json`;
      before[name] = b(JSON.stringify({ turn: i }));
      if (i !== 2) {
        before[name.replace(/\.json$/, ".npz")] = b(`npz-${i}`);
      }
    }

    // 引擎生成第 11 份备份（t0011）
    const returnedFiles: DirMap = {
      "world.json": b(JSON.stringify({ turn: 11 })),
      "log.md": b("# 起居注\n"),
      "backups/world-20261031100000000000-t0010.json": b(JSON.stringify({ turn: 10 })),
      "backups/world-20261031100000000000-t0010.npz": b("npz-10"),
      "backups/world-20261031110000000000-t0011.json": b(JSON.stringify({ turn: 11 })),
      "backups/world-20261031110000000000-t0011.npz": b("npz-11"),
    };

    // 轮转应该淘汰 t0001（带 NPZ），所以 t0001.json 和 t0001.npz 都被删除
    const res1 = assertEquivalenceWithOldImplementation({ before, returnedFiles });
    expect(res1.delta.deletes).toContain("backups/world-20261031010000000000-t0001.json");
    expect(res1.delta.deletes).toContain("backups/world-20261031010000000000-t0001.npz");

    // 再次在 res1.newMerged 基础上推进第 12 步，轮转淘汰 t0002（该备份原本就没有 NPZ）
    const before2 = res1.newMerged;
    const returnedFiles2: DirMap = {
      "world.json": b(JSON.stringify({ turn: 12 })),
      "log.md": b("# 起居注\n"),
      "backups/world-20261031110000000000-t0011.json": b(JSON.stringify({ turn: 11 })),
      "backups/world-20261031110000000000-t0011.npz": b("npz-11"),
      "backups/world-20261031120000000000-t0012.json": b(JSON.stringify({ turn: 12 })),
      "backups/world-20261031120000000000-t0012.npz": b("npz-12"),
    };

    const res2 = assertEquivalenceWithOldImplementation({ before: before2, returnedFiles: returnedFiles2 });
    // t0002.json 被删除，但 deletes 中不应伪造不存在的 t0002.npz
    expect(res2.delta.deletes).toContain("backups/world-20261031020000000000-t0002.json");
    expect(res2.delta.deletes).not.toContain("backups/world-20261031020000000000-t0002.npz");

    // 最终正好保留 10 份备份 JSON
    const finalJsons = Object.keys(res2.newMerged).filter((p) => p.startsWith("backups/") && p.endsWith(".json"));
    expect(finalJsons).toHaveLength(10);
  });

  it("场景 6：撤销消费（最新备份被物理消费与移除）", () => {
    const before: DirMap = {
      "world.json": b(JSON.stringify({ turn: 2 })),
      "log.md": b("# 起居注\n- 推进至2\n"),
      "backups/world-20261031010000000000-t0001.json": b(JSON.stringify({ turn: 1 })),
      "backups/world-20261031020000000000-t0002.json": b(JSON.stringify({ turn: 2 })),
      "backups/world-20261031020000000000-t0002.npz": b("npz-backup-2"),
      "portraits/hero.png": b("portrait"),
    };

    // 引擎回退到 turn 1，消费并删除了 t0002
    const returnedFiles: DirMap = {
      "world.json": b(JSON.stringify({ turn: 1 })),
      "log.md": b("# 起居注\n- 推进至2\n- ↩ 撤销：第2回合 → 回到第1回合\n"),
    };

    const { delta, newMerged } = assertEquivalenceWithOldImplementation({
      before,
      returnedFiles,
      isUndo: true,
    });

    expect(delta.deletes).toContain("backups/world-20261031020000000000-t0002.json");
    expect(delta.deletes).toContain("backups/world-20261031020000000000-t0002.npz");
    expect(newMerged["backups/world-20261031010000000000-t0001.json"]).toBeDefined();
    expect(newMerged["backups/world-20261031020000000000-t0002.json"]).toBeUndefined();
    expect(newMerged["portraits/hero.png"]).toBeDefined();
  });

  it("场景 7：撤销后 abm_state.npz 消失（退回至 ABM 关闭前状态）", () => {
    const before: DirMap = {
      "world.json": b(JSON.stringify({ turn: 1, abm: true })),
      "log.md": b("# 起居注\n- 开启ABM\n"),
      "abm_state.npz": b("current-npz"),
      // 备份当时 ABM 未开
      "backups/world-20261031010000000000-t0001.json": b(JSON.stringify({ turn: 0, abm: false })),
    };

    // 引擎按 sim.py:1043 删除 abm_state.npz
    const returnedFiles: DirMap = {
      "world.json": b(JSON.stringify({ turn: 0, abm: false })),
      "log.md": b("# 起居注\n- 开启ABM\n- ↩ 撤销\n"),
    };

    const { delta, newMerged } = assertEquivalenceWithOldImplementation({
      before,
      returnedFiles,
      isUndo: true,
    });

    expect(delta.deletes).toContain("abm_state.npz");
    expect(newMerged["abm_state.npz"]).toBeUndefined();
  });

  it("场景 8：非引擎路径绝对免疫（无论引擎回传何内容，portraits/upgrades/system 永不进入 deletes）", () => {
    const before: DirMap = {
      "world.json": b(JSON.stringify({ turn: 1 })),
      "log.md": b("# 起居注\n"),
      "portraits/hero.png": b("hero-portrait"),
      "upgrades/plan-v1.json": b("upgrade-json"),
      "system/version_binding.json": b("version-json"),
    };

    const returnedFiles: DirMap = {
      "world.json": b(JSON.stringify({ turn: 2 })),
      "log.md": b("# 起居注\n"),
    };

    const { delta, newMerged } = assertEquivalenceWithOldImplementation({
      before,
      returnedFiles,
    });

    for (const d of delta.deletes ?? []) {
      expect(d.startsWith("portraits/")).toBe(false);
      expect(d.startsWith("upgrades/")).toBe(false);
      expect(d.startsWith("system/")).toBe(false);
    }

    expect(newMerged["portraits/hero.png"]).toBeDefined();
    expect(newMerged["upgrades/plan-v1.json"]).toBeDefined();
    expect(newMerged["system/version_binding.json"]).toBeDefined();
  });

  it("场景 9：保守回退（inbox/**、huishang/**、ticks.jsonl、.auto.lock 原样送入与更新）", () => {
    const before: DirMap = {
      "world.json": b(JSON.stringify({ turn: 1 })),
      "log.md": b("# 起居注\n"),
      "inbox/顾惜珠.jsonl": b('{"id":1}\n'),
      "inbox/.read.json": b('{"顾惜珠":[1]}'),
      "inbox/_旬摘.md": b("# 旬摘\n"),
      "huishang/H01.json": b('{"open":1}'),
      "ticks.jsonl": b("2026-10-31 派单\n"),
      ".auto.lock": b(""),
      "open_cache.json": b('{"cache":1}'),
    };

    // 引擎更新了 inbox，删除了 open_cache.json
    const returnedFiles: DirMap = {
      "world.json": b(JSON.stringify({ turn: 2 })),
      "log.md": b("# 起居注\n- 更新\n"),
      "inbox/顾惜珠.jsonl": b('{"id":1}\n{"id":2}\n'),
      "inbox/.read.json": b('{"顾惜珠":[1,2]}'),
      "inbox/_旬摘.md": b("# 旬摘\n- 新要点\n"),
      "huishang/H01.json": b('{"open":0}'),
      "ticks.jsonl": b("2026-10-31 派单\n2026-10-31 午\n"),
      ".auto.lock": b(""),
    };

    const { delta, newMerged, selected } = assertEquivalenceWithOldImplementation({
      before,
      returnedFiles,
    });

    expect(selected.pathsToSend).toContain("inbox/顾惜珠.jsonl");
    expect(selected.pathsToSend).toContain("inbox/.read.json");
    expect(selected.pathsToSend).toContain("inbox/_旬摘.md");
    expect(selected.pathsToSend).toContain("huishang/H01.json");
    expect(selected.pathsToSend).toContain("ticks.jsonl");
    expect(selected.pathsToSend).toContain(".auto.lock");
    expect(selected.pathsToSend).toContain("open_cache.json");

    // open_cache.json 未在回包中，应被显式删除
    expect(delta.deletes).toContain("open_cache.json");
    expect(newMerged["open_cache.json"]).toBeUndefined();
    expect(newMerged["inbox/顾惜珠.jsonl"]?.toString("utf8")).toContain('{"id":2}');
  });

  it("场景 10：upserts 与 deletes 冲突即抛错", () => {
    // 1. 纯函数 computeDirDelta 冲突检查：当回包异常包含超过 10 份备份导致待删除的最旧备份同时出现在 upserts 中
    const overflowReturned: DirMap = {};
    for (let i = 1; i <= 11; i++) {
      const pad = String(i).padStart(4, "0");
      overflowReturned[`backups/world-20261031${String(i).padStart(2, "0")}0000000000-t${pad}.json`] = b(`t${i}`);
    }

    expect(() => {
      computeDirDelta({
        existingEntries: [],
        sentPaths: [],
        returnedFiles: overflowReturned,
      });
    }).toThrow("DirDelta 冲突：路径 backups/world-20261031010000000000-t0001.json 同时存在于 upserts 和 deletes");
  });
});

describe("writeDirDelta 在 PGlite 上的行为验证", () => {
  const client = new PGlite();
  const db = drizzle(client, { schema });
  let testUserId = "";
  let testSaveId = "";

  beforeAll(async () => {
    await migrate(db, { migrationsFolder: "drizzle" });
    const [user] = await db
      .insert(appUser)
      .values({ email: "delta-tester@test.invalid" })
      .returning();
    testUserId = user!.id;
    const [saveRow] = await db
      .insert(save)
      .values({ userId: testUserId, name: "delta-test-save", rulesVersion: "dev", version: 1 })
      .returning();
    testSaveId = saveRow!.id;
  });

  it("只删 deletes 里的路径，未提及的路径原样保留；upserts 同步 world_state", async () => {
    // 1. 预置基础目录
    const initialFiles: Record<string, string> = {
      "fileA.txt": "content A",
      "fileB.txt": "content B",
      "fileC.txt": "content C (to delete)",
      "portraits/hero.png": "portrait binary",
      "system/version_binding.json": '{"v":1}',
    };

    for (const [p, content] of Object.entries(initialFiles)) {
      const buf = b(content);
      await db.insert(saveFile).values({
        saveId: testSaveId,
        path: p,
        content: buf,
        size: buf.length,
        sha256: sha256(buf),
      });
    }

    // 验证初始清单
    const initialEntries = await listDirEntries(db, testSaveId);
    expect(initialEntries).toHaveLength(5);
    const initialMap = new Map(initialEntries.map((e) => [e.path, e.sha256]));

    // 2. 执行 writeDirDelta：
    // - 更新 fileB.txt
    // - 新增 fileD.txt
    // - 新增 world.json（触发 world_state 投影）
    // - 删除 fileC.txt
    // - fileA.txt、portraits/hero.png、system/version_binding.json 未在 delta 中提及
    const delta: DirDelta = {
      upserts: {
        "fileB.txt": b("content B updated"),
        "fileD.txt": b("content D brand new"),
        "world.json": b(JSON.stringify({ turn: 5, date: "嘉靖元年五月早" })),
      },
      deletes: ["fileC.txt"],
    };

    await db.transaction(async (tx) => {
      await writeDirDelta(tx, testSaveId, delta);
    });

    // 3. 验证数据库 save_file 状态
    const updatedEntries = await listDirEntries(db, testSaveId);
    const updatedMap = new Map(updatedEntries.map((e) => [e.path, e.sha256]));

    // 未提及的文件 100% 原样保留
    expect(updatedMap.get("fileA.txt")).toBe(initialMap.get("fileA.txt"));
    expect(updatedMap.get("portraits/hero.png")).toBe(initialMap.get("portraits/hero.png"));
    expect(updatedMap.get("system/version_binding.json")).toBe(initialMap.get("system/version_binding.json"));

    // fileB.txt 内容更新，sha256 变动
    expect(updatedMap.get("fileB.txt")).toBe(sha256(b("content B updated")));

    // fileD.txt 与 world.json 正确新增
    expect(updatedMap.get("fileD.txt")).toBe(sha256(b("content D brand new")));
    expect(updatedMap.get("world.json")).toBe(sha256(delta.upserts["world.json"]!));

    // fileC.txt 被彻底物理删除
    expect(updatedMap.has("fileC.txt")).toBe(false);

    // 4. 验证 world_state 投影同步写入
    const [ws] = await db.select().from(worldState).where(eq(worldState.saveId, testSaveId));
    expect(ws).toBeDefined();
    expect(ws?.turn).toBe(5);
    expect(ws?.dateLabel).toBe("嘉靖元年五月早");
    expect((ws?.worldJson as { turn: number })?.turn).toBe(5);

    // 5. 验证幂等跳过：用相同内容再次写入，不报错且结果一致
    await db.transaction(async (tx) => {
      await writeDirDelta(tx, testSaveId, {
        upserts: { "fileB.txt": b("content B updated") },
      });
    });
    const finalEntries = await listDirEntries(db, testSaveId);
    expect(finalEntries).toHaveLength(updatedEntries.length);
  });

  it("writeDirDelta 遇 upserts 与 deletes 冲突时抛错且事务回滚", async () => {
    const conflictDelta: DirDelta = {
      upserts: { "fileA.txt": b("new content") },
      deletes: ["fileA.txt"],
    };

    await expect(
      db.transaction(async (tx) => {
        await writeDirDelta(tx, testSaveId, conflictDelta);
      })
    ).rejects.toThrow("DirDelta 冲突：路径 fileA.txt 同时存在于 upserts 和 deletes");

    // 确认 fileA.txt 原内容未变
    const [row] = await db
      .select()
      .from(saveFile)
      .where(and(eq(saveFile.saveId, testSaveId), eq(saveFile.path, "fileA.txt")));
    expect(Buffer.from(row!.content).toString("utf8")).toBe("content A");
  });
});

describe("因果归档只收不送", () => {
  for (const isUndo of [false, true]) {
    it(`归档不读不送，近期日志照送，新增归档入库且旧归档不删除（撤销=${isUndo}）`, () => {
      const oldArchives = ["events/arch-0-30.jsonl", "events/arch-31-60.jsonl"];
      const recent = ["events/cur.jsonl", "events/index.json"];
      const existing = ["world.json", ...recent, ...oldArchives];
      const selected = selectEnginePathsForTransport(existing, { isUndo });
      for (const paths of [selected.pathsToLoad, selected.pathsToSend]) {
        expect(paths).toEqual(["world.json", ...recent]);
      }
      expect(Object.keys(trimForTransport(Object.fromEntries(existing.map(p => [p, b(p)]))))).toEqual(selected.pathsToSend);
      const newArchive = "events/arch-61-90.jsonl";
      const delta = computeDirDelta({ existingEntries: existing, sentPaths: selected.pathsToSend,
        returnedFiles: { "world.json": b("{}"), [newArchive]: b("归档原文") }, isUndo });
      expect(delta.upserts[newArchive]).toEqual(b("归档原文"));
      for (const archive of oldArchives) expect(delta.deletes).not.toContain(archive);
      expect(delta.deletes).toEqual(recent);
    });
  }
  it("没有因果日志时发送集合与既有选路逐项一致", () => {
    const entries = ["world.json", "log.md", "open_cache.json", "inbox/a.jsonl", "backups/world-1.json", "backups/world-2.json", "system/version_binding.json", "portraits/a.png"];
    expect(selectEnginePathsForTransport(entries)).toEqual({
      pathsToLoad: ["system/version_binding.json", "world.json", "log.md", "backups/world-2.json", "open_cache.json", "inbox/a.jsonl"],
      pathsToSend: ["world.json", "log.md", "backups/world-2.json", "open_cache.json", "inbox/a.jsonl"],
      latestBackup: { jsonPath: "backups/world-2.json", npzPath: undefined },
    });
  });
});
