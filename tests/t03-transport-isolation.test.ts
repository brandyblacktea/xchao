import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { PGlite } from "@electric-sql/pglite";
import { drizzle } from "drizzle-orm/pglite";
import { migrate } from "drizzle-orm/pglite/migrator";
import { eq } from "drizzle-orm";

const state = vi.hoisted(() => ({
  db: null as unknown,
  user: null as { id: string } | null,
  capturedCall: null as any,
}));

vi.mock("@/db", () => ({ getDb: () => state.db }));
vi.mock("@/auth/current-user", () => ({ getCurrentUser: async () => state.user }));

// 截获 callEngine 调用，记录实际发往引擎的 files 载荷
vi.mock("@/engine-client/client", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/engine-client/client")>();
  return {
    ...actual,
    callEngine: async (call: any) => {
      state.capturedCall = call;
      // 模拟引擎执行成功：若传了 world.json 则回传更新后的 world.json 与 log.md
      const files: Record<string, string> = {};
      if (call.files["world.json"]) {
        if (call.argv[0] === "act") {
          files["backups/world-0005.json"] = call.files["world.json"];
        }
        const w = JSON.parse(Buffer.from(call.files["world.json"], "base64").toString("utf8"));
        w.turn = (w.turn ?? 0) + 1;
        files["world.json"] = Buffer.from(JSON.stringify(w)).toString("base64");
      }
      files["log.md"] = Buffer.from("引擎写入日志\n").toString("base64");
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

import * as schema from "@/db/schema";
import { appUser, save, saveFile } from "@/db/schema";
import {
  isMediaPath,
  isNonEnginePath,
  mergeBackups,
  NON_ENGINE_PREFIXES,
  runInSave,
  trimForTransport,
} from "@/engine-client/run";
import { dirToPayload, loadDir, payloadToDir, writeDir } from "@/engine-client/dir";

const client = new PGlite();
const db = drizzle(client, { schema });
let ownerId = "";

beforeAll(async () => {
  state.db = db;
  await migrate(db, { migrationsFolder: "drizzle" });
  const [u] = await db.insert(appUser).values({ email: "t03-transport@test.invalid" }).returning();
  ownerId = u!.id;
  state.user = { id: ownerId };
}, 60_000);

afterAll(async () => {
  await client.close();
});

beforeEach(() => {
  state.user = { id: ownerId };
  state.capturedCall = null;
});

describe("T03 切片 2b · 运输隔离与写回保全 (Transport Isolation & Writeback Preservation)", () => {
  describe("1. NON_ENGINE_PREFIXES 与路径谓词判定", () => {
    it("NON_ENGINE_PREFIXES 严格包含 portraits/、upgrades/、system/", () => {
      expect(NON_ENGINE_PREFIXES).toContain("portraits/");
      expect(NON_ENGINE_PREFIXES).toContain("upgrades/");
      expect(NON_ENGINE_PREFIXES).toContain("system/");
      expect(NON_ENGINE_PREFIXES).toHaveLength(3);
    });

    it("isNonEnginePath 对非引擎路径返回 true，对核心计算与辅助文件返回 false", () => {
      // 非引擎文件：不进传输载荷
      expect(isNonEnginePath("portraits/characters/c1.png")).toBe(true);
      expect(isNonEnginePath("portraits/avatar.png")).toBe(true);
      expect(isNonEnginePath("upgrades/latest/meta.json")).toBe(true);
      expect(isNonEnginePath("upgrades/latest/world.json")).toBe(true);
      expect(isNonEnginePath("upgrades/latest/abm_state.npz")).toBe(true);
      expect(isNonEnginePath("system/version_binding.json")).toBe(true);
      expect(isNonEnginePath("system/config.json")).toBe(true);

      // 核心引擎文件：必须进传输载荷
      expect(isNonEnginePath("world.json")).toBe(false);
      expect(isNonEnginePath("abm_state.npz")).toBe(false);
      expect(isNonEnginePath("log.md")).toBe(false);
      expect(isNonEnginePath("ticks.jsonl")).toBe(false);
      expect(isNonEnginePath("open_cache.json")).toBe(false);
      expect(isNonEnginePath("inbox/李成梁.jsonl")).toBe(false);
      expect(isNonEnginePath("inbox/_旬摘.md")).toBe(false);
      expect(isNonEnginePath("backups/world-0001-2026-01-01.json")).toBe(false);
    });

    it("isMediaPath 保留对 portraits/ 的兼容判定", () => {
      expect(isMediaPath("portraits/test.png")).toBe(true);
      expect(isMediaPath("upgrades/latest/meta.json")).toBe(false);
      expect(isMediaPath("system/version_binding.json")).toBe(false);
      expect(isMediaPath("world.json")).toBe(false);
    });
  });

  describe("2. trimForTransport 纯函数载荷剔除", () => {
    it("凡 isNonEnginePath 为真的文件一律不进入载荷，backups 保持最新一对规则", () => {
      const dir: Record<string, Buffer> = {
        "world.json": Buffer.from('{"turn":1}'),
        "log.md": Buffer.from("起居注内容"),
        "ticks.jsonl": Buffer.from('{"slot":"2026-01-01"}\n'),
        "inbox/王家屏.jsonl": Buffer.from('{"msg":"奏报"}\n'),
        "portraits/char_1/hero.png": Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x01]),
        "upgrades/latest/meta.json": Buffer.from('{"migratorVersion":"v1"}'),
        "upgrades/latest/world.json": Buffer.from('{"turn":0}'),
        "system/version_binding.json": Buffer.from('{"schemaVersion":"v1","artifactId":"v1.2-s0-a2f4c0c"}'),
        "backups/world-0001-2026-01-01.json": Buffer.from('{"turn":1}'),
        "backups/world-0001-2026-01-01.npz": Buffer.from("npz1"),
        "backups/world-0002-2026-01-11.json": Buffer.from('{"turn":2}'),
        "backups/world-0002-2026-01-11.npz": Buffer.from("npz2"),
      };

      const trimmed = trimForTransport(dir);

      // 非引擎文件全部被剔除
      expect(trimmed["portraits/char_1/hero.png"]).toBeUndefined();
      expect(trimmed["upgrades/latest/meta.json"]).toBeUndefined();
      expect(trimmed["upgrades/latest/world.json"]).toBeUndefined();
      expect(trimmed["system/version_binding.json"]).toBeUndefined();

      // 核心引擎文件完整保留
      expect(trimmed["world.json"]).toBeDefined();
      expect(trimmed["log.md"]).toBeDefined();
      expect(trimmed["ticks.jsonl"]).toBeDefined();
      expect(trimmed["inbox/王家屏.jsonl"]).toBeDefined();

      // 备份只保留最新一对（0002），旧备份（0001）不进传输
      expect(trimmed["backups/world-0002-2026-01-11.json"]).toBeDefined();
      expect(trimmed["backups/world-0002-2026-01-11.npz"]).toBeDefined();
      expect(trimmed["backups/world-0001-2026-01-01.json"]).toBeUndefined();
      expect(trimmed["backups/world-0001-2026-01-01.npz"]).toBeUndefined();
    });
  });

  describe("3. mergeBackups 纯函数写回保全", () => {
    it("before 中所有 isNonEnginePath 为真的条目原样合回，且字节不变", () => {
      const portraitBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x99, 0x88]);
      const upgradeMetaBytes = Buffer.from('{"upgradeToken":"tok-123","hadAbm":true}');
      const systemBindingBytes = Buffer.from('{"schemaVersion":"v1","artifactId":"v1.2-s0-a2f4c0c"}');

      const before: Record<string, Buffer> = {
        "world.json": Buffer.from('{"turn":1}'),
        "log.md": Buffer.from("旧日志\n"),
        "portraits/hero.png": portraitBytes,
        "upgrades/latest/meta.json": upgradeMetaBytes,
        "system/version_binding.json": systemBindingBytes,
        "backups/world-0001.json": Buffer.from('{"turn":1}'),
        "backups/world-0002.json": Buffer.from('{"turn":2}'),
      };

      // 模拟引擎返回的目录：引擎没有收到也不认识 portraits/、upgrades/、system/
      // 引擎收到了最新的 world-0002，并写入了新的 world-0003
      const afterFromEngine: Record<string, Buffer> = {
        "world.json": Buffer.from('{"turn":3}'),
        "log.md": Buffer.from("旧日志\n新日志\n"),
        "backups/world-0002.json": Buffer.from('{"turn":2}'),
        "backups/world-0003.json": Buffer.from('{"turn":3}'),
      };

      const merged = mergeBackups(before, afterFromEngine);

      // 非引擎文件 100% 原样保全
      expect(merged["portraits/hero.png"]).toBeDefined();
      expect(merged["portraits/hero.png"]!.equals(portraitBytes)).toBe(true);

      expect(merged["upgrades/latest/meta.json"]).toBeDefined();
      expect(merged["upgrades/latest/meta.json"]!.equals(upgradeMetaBytes)).toBe(true);

      expect(merged["system/version_binding.json"]).toBeDefined();
      expect(merged["system/version_binding.json"]!.equals(systemBindingBytes)).toBe(true);

      // 引擎写入的变动被正确合并
      expect(merged["world.json"]!.toString("utf8")).toBe('{"turn":3}');
      expect(merged["log.md"]!.toString("utf8")).toBe("旧日志\n新日志\n");

      // 未送出的历史备份（0001）与送出保留/新增的备份也都在
      expect(merged["backups/world-0001.json"]).toBeDefined();
      expect(merged["backups/world-0002.json"]).toBeDefined();
      expect(merged["backups/world-0003.json"]).toBeDefined();
    });
  });

  describe("4. 真实数据库端到端验证：act / tick / undo 过程载荷不含非引擎文件且库中字节不丢", () => {
    it("act、tick、undo 之后，system/ 与 upgrades/ 不在发往引擎的载荷里，且字节原样留在 save_file 中", async () => {
      // 1. 初始化包含升级恢复包与系统绑定的真实存档
      const [row] = await db.insert(save).values({
        userId: ownerId,
        name: "运输隔离验证朝",
        rulesVersion: "dev",
      }).returning();
      const saveId = row!.id;

      const initialWorld = { turn: 5, date: "隆庆元年正月中旬", roster: [] };
      const metaContent = Buffer.from(JSON.stringify({
        upgradedFromVersion: 4,
        upgradedToVersion: 5,
        targetArtifactId: "v1.2-s0-a2f4c0c",
        timestamp: "2026-10-30T12:00:00Z",
      }));
      const bindingContent = Buffer.from(JSON.stringify({
        schemaVersion: "v1",
        saveId,
        userId: ownerId,
        originKind: "system_init",
        boundAtSaveVersion: 1,
        boundAtTurn: 0,
        priorDeclaredRef: null,
        artifactId: "v1.2-s0-a2f4c0c",
        commitSha: "a2f4c0cf1b223963402e66ad599b7730202d6387",
        pythonTreeDigest: "sha256:ed0490091e9639012deff8775a18e2ad4a0056f34aee8447d8e5b01de7a71d42",
        tsAdapterId: "ts-org-v1b2-s0",
        tsAdapterDigest: "sha256:4dde6823c8a43338d9a5c50ee95b9ad1677d15be2d74693321cb85e3a71cfe92",
        configDigest: "sha256:2c8ac66cc0117c105f6f32edf9dce3e571669bb3f29b37d019f263a18a9a5c02",
        boundStateDigest: "sha256:dummy",
      }));
      const portraitContent = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0xaa, 0xbb, 0xcc]);
      const initialBackupJson = Buffer.from(JSON.stringify({ turn: 4, date: "隆庆元年正月初旬" }));

      await db.transaction((tx) =>
        writeDir(tx, saveId, {
          "world.json": Buffer.from(JSON.stringify(initialWorld)),
          "log.md": Buffer.from("开局\n"),
          "portraits/su.png": portraitContent,
          "upgrades/latest/meta.json": metaContent,
          "system/version_binding.json": bindingContent,
          "backups/world-0004.json": initialBackupJson,
        }),
      );

      // 2. 执行 act 操作
      const actOut = await runInSave({
        saveId,
        userId: ownerId,
        argv: ["act", "免赋", "浙江"],
        kind: "act",
      });
      expect(actOut.code).toBe(0);

      // 断言发往引擎的载荷中 100% 不含非引擎文件
      expect(state.capturedCall).not.toBeNull();
      const actFiles = Object.keys(state.capturedCall.files);
      expect(actFiles.some((p) => p.startsWith("portraits/"))).toBe(false);
      expect(actFiles.some((p) => p.startsWith("upgrades/"))).toBe(false);
      expect(actFiles.some((p) => p.startsWith("system/"))).toBe(false);
      expect(actFiles).toContain("world.json");
      expect(actFiles).toContain("log.md");

      // 断言写回数据库后，save_file 中非引擎文件字节原样保全
      const dirAfterAct = await loadDir(db, saveId);
      expect(dirAfterAct["system/version_binding.json"]).toBeDefined();
      expect(dirAfterAct["system/version_binding.json"]!.equals(bindingContent)).toBe(true);

      expect(dirAfterAct["upgrades/latest/meta.json"]).toBeDefined();
      expect(dirAfterAct["upgrades/latest/meta.json"]!.equals(metaContent)).toBe(true);

      expect(dirAfterAct["portraits/su.png"]).toBeDefined();
      expect(dirAfterAct["portraits/su.png"]!.equals(portraitContent)).toBe(true);

      // 3. 执行 tick 操作
      state.capturedCall = null;
      const tickOut = await runInSave({
        saveId,
        userId: ownerId,
        argv: ["tick"],
        kind: "tick",
      });
      expect(tickOut.code).toBe(0);

      // 断言 tick 发往引擎的载荷中同样不含非引擎文件
      const tickFiles = Object.keys(state.capturedCall.files);
      expect(tickFiles.some((p) => p.startsWith("portraits/"))).toBe(false);
      expect(tickFiles.some((p) => p.startsWith("upgrades/"))).toBe(false);
      expect(tickFiles.some((p) => p.startsWith("system/"))).toBe(false);

      // 断言 tick 写回数据库后字节依然原封不动
      const dirAfterTick = await loadDir(db, saveId);
      expect(dirAfterTick["system/version_binding.json"]!.equals(bindingContent)).toBe(true);
      expect(dirAfterTick["upgrades/latest/meta.json"]!.equals(metaContent)).toBe(true);
      expect(dirAfterTick["portraits/su.png"]!.equals(portraitContent)).toBe(true);

      // 4. 执行 undo 操作
      state.capturedCall = null;
      const undoOut = await runInSave({
        saveId,
        userId: ownerId,
        argv: ["undo"],
        kind: "admin",
      });
      expect(undoOut.code).toBe(0);

      // 断言 undo 发往引擎的载荷中同样不含非引擎文件
      const undoFiles = Object.keys(state.capturedCall.files);
      expect(undoFiles.some((p) => p.startsWith("portraits/"))).toBe(false);
      expect(undoFiles.some((p) => p.startsWith("upgrades/"))).toBe(false);
      expect(undoFiles.some((p) => p.startsWith("system/"))).toBe(false);

      // 断言 undo 之后，system/ 与 upgrades/ 以及 portraits/ 字节原样留在 save_file 中
      const dirAfterUndo = await loadDir(db, saveId);
      expect(dirAfterUndo["system/version_binding.json"]!.equals(bindingContent)).toBe(true);
      expect(dirAfterUndo["upgrades/latest/meta.json"]!.equals(metaContent)).toBe(true);
      expect(dirAfterUndo["portraits/su.png"]!.equals(portraitContent)).toBe(true);
    });
  });
});
