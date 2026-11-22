import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { PGlite } from "@electric-sql/pglite";
import { drizzle } from "drizzle-orm/pglite";
import { migrate } from "drizzle-orm/pglite/migrator";
import { eq } from "drizzle-orm";

const state = vi.hoisted(() => ({
  db: null as unknown,
  user: null as { id: string } | null,
  meta: null as unknown,
  engineCalled: false,
}));

vi.mock("@/db", () => ({ getDb: () => state.db }));
vi.mock("@/auth/current-user", () => ({ getCurrentUser: async () => state.user }));
vi.mock("@/ai/meta", () => ({ fetchEngineMeta: async () => state.meta }));

// 截获 callEngine 调用，确保在门禁拒绝时引擎绝对不会被调用
vi.mock("@/engine-client/client", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/engine-client/client")>();
  return {
    ...actual,
    callEngine: async (call: any) => {
      state.engineCalled = true;
      const files: Record<string, string> = {};
      if (call.files["world.json"]) {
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
import { appUser, eventLog, save, saveFile, worldState } from "@/db/schema";
import {
  assertReadOnlyVersionGate,
  checkReadOnlyVersionGate,
  getCurrentDataFormatCeiling,
  readVersionBindingFromDir,
  ReadOnlyVersionGateError,
} from "@/lib/versioning/gate";
import { getEngineManifest, setCachedManifest } from "@/lib/versioning/manifest";
import { loadDir, writeDir } from "@/engine-client/dir";
import { seedOrgExt } from "@/lib/org/seed";

// 引入 4 个写世界的 API 路由出口
import { POST as edictsRoute } from "@/app/api/saves/[id]/edicts/route";
import { POST as undoRoute } from "@/app/api/saves/[id]/undo/route";
import { POST as applyRoute } from "@/app/api/saves/[id]/organization/apply/route";
import { POST as dispatchRoute } from "@/app/api/saves/[id]/organization/dispatch/route";

// 引入只读/浏览与导出路由
import { GET as stateRoute } from "@/app/api/saves/[id]/state/route";
import { GET as monthRoute } from "@/app/api/saves/[id]/month/route";
import { GET as exportRoute } from "@/app/api/saves/[id]/export/route";

const client = new PGlite();
const db = drizzle(client, { schema });
let ownerId = "";

const ROSTER = [
  { name: "李成梁", post: "辽东总兵", org: "辽东", fac: "wuchen", fen: "总兵", since: 0 },
  { name: "张居正", post: "首辅", org: "内阁", fac: "neige", fen: "首辅", since: 0 },
];

beforeAll(async () => {
  state.db = db;
  state.meta = {
    roster: Object.fromEntries(ROSTER.map((r) => [r.name, r.post])),
    rosterFacs: Object.fromEntries(ROSTER.map((r) => [r.name, r.fac])),
  };
  await migrate(db, { migrationsFolder: "drizzle" });
  const [u] = await db.insert(appUser).values({ email: "t03-gate@test.invalid" }).returning();
  ownerId = u!.id;
  state.user = { id: ownerId };
}, 60_000);

afterAll(async () => {
  await client.close();
});

beforeEach(() => {
  state.user = { id: ownerId };
  state.engineCalled = false;
  setCachedManifest(null); // 重置清单缓存
});

describe("T03 切片 2b · 版本只读门禁 (READ_ONLY_VERSION_GATE)", () => {
  describe("1. checkReadOnlyVersionGate 判定单元测试", () => {
    it("无 system/version_binding.json 的现存/旧存档视为当前格式、直接放行", () => {
      const dir: Record<string, Buffer> = {
        "world.json": Buffer.from('{"turn": 1}'),
      };
      const res = checkReadOnlyVersionGate(dir);
      expect(res.ok).toBe(true);
      if (res.ok) {
        expect(res.binding).toBeNull();
      }
      expect(() => assertReadOnlyVersionGate(dir)).not.toThrow();
    });

    it("system/version_binding.json 内容为空或非法 JSON 时拒绝 (422 READ_ONLY_VERSION_GATE)", () => {
      const dir: Record<string, Buffer> = {
        "world.json": Buffer.from('{"turn": 1}'),
        "system/version_binding.json": Buffer.from("not-a-valid-json"),
      };
      const res = checkReadOnlyVersionGate(dir);
      expect(res.ok).toBe(false);
      if (!res.ok) {
        expect(res.error).toBeInstanceOf(ReadOnlyVersionGateError);
        expect(res.error.name).toBe("READ_ONLY_VERSION_GATE");
        expect(res.error.code).toBe(422);
        expect(res.error.status).toBe(422);
      }
      expect(() => assertReadOnlyVersionGate(dir)).toThrow(ReadOnlyVersionGateError);
    });

    it("绑定制品在 engine_manifest.json 中不存在时拒绝 (422 READ_ONLY_VERSION_GATE)", () => {
      const dir: Record<string, Buffer> = {
        "world.json": Buffer.from('{"turn": 1}'),
        "system/version_binding.json": Buffer.from(
          JSON.stringify({
            schemaVersion: "v1",
            artifactId: "v9.9-future-artifact-not-in-manifest",
            dataFormatVersions: { worldSchema: 1, orgExtSchema: 1, abmSchema: 2 },
          }),
        ),
      };
      const res = checkReadOnlyVersionGate(dir);
      expect(res.ok).toBe(false);
      if (!res.ok) {
        expect(res.error.name).toBe("READ_ONLY_VERSION_GATE");
        expect(res.error.message).toContain("在 engine_manifest.json 中无法解析");
      }
      expect(() => assertReadOnlyVersionGate(dir)).toThrow(ReadOnlyVersionGateError);
    });

    it("绑定制品已停用 (status: retired) 时拒绝 (422 READ_ONLY_VERSION_GATE)", () => {
      const manifest = getEngineManifest();
      const mockManifest = JSON.parse(JSON.stringify(manifest));
      mockManifest.artifacts["v1.2-s0-a2f4c0c"].status = "retired";

      const dir: Record<string, Buffer> = {
        "world.json": Buffer.from('{"turn": 1}'),
        "system/version_binding.json": Buffer.from(
          JSON.stringify({
            schemaVersion: "v1",
            artifactId: "v1.2-s0-a2f4c0c",
          }),
        ),
      };
      const res = checkReadOnlyVersionGate(dir, mockManifest);
      expect(res.ok).toBe(false);
      if (!res.ok) {
        expect(res.error.name).toBe("READ_ONLY_VERSION_GATE");
        expect(res.error.message).toContain("已被停用");
      }
    });

    it("当前二进制数据格式上限基准为 worldSchema: 1, orgExtSchema: 1, abmSchema: 2", () => {
      const ceiling = getCurrentDataFormatCeiling();
      expect(ceiling.worldSchema).toBe(1);
      expect(ceiling.orgExtSchema).toBe(1);
      expect(ceiling.abmSchema).toBe(2);
    });

    it("dataFormatVersions 声明更高版本时分别拒绝", () => {
      // worldSchema > 1
      const dirWorld = {
        "system/version_binding.json": Buffer.from(
          JSON.stringify({
            schemaVersion: "v1",
            artifactId: "v1.2-s0-a2f4c0c",
            dataFormatVersions: { worldSchema: 2, orgExtSchema: 1, abmSchema: 2 },
          }),
        ),
      };
      const resWorld = checkReadOnlyVersionGate(dirWorld);
      expect(resWorld.ok).toBe(false);
      if (!resWorld.ok) {
        expect(resWorld.error.message).toContain("worldSchema (2) 高于当前支持上限 (1)");
      }

      // orgExtSchema > 1
      const dirOrg = {
        "system/version_binding.json": Buffer.from(
          JSON.stringify({
            schemaVersion: "v1",
            artifactId: "v1.2-s0-a2f4c0c",
            dataFormatVersions: { worldSchema: 1, orgExtSchema: 2, abmSchema: 2 },
          }),
        ),
      };
      const resOrg = checkReadOnlyVersionGate(dirOrg);
      expect(resOrg.ok).toBe(false);
      if (!resOrg.ok) {
        expect(resOrg.error.message).toContain("orgExtSchema (2) 高于当前支持上限 (1)");
      }

      // abmSchema > 2
      const dirAbm = {
        "system/version_binding.json": Buffer.from(
          JSON.stringify({
            schemaVersion: "v1",
            artifactId: "v1.2-s0-a2f4c0c",
            dataFormatVersions: { worldSchema: 1, orgExtSchema: 1, abmSchema: 3 },
          }),
        ),
      };
      const resAbm = checkReadOnlyVersionGate(dirAbm);
      expect(resAbm.ok).toBe(false);
      if (!resAbm.ok) {
        expect(resAbm.error.message).toContain("abmSchema (3) 高于当前支持上限 (2)");
      }
    });

    it("声明当前受支持版本与合规制品时放行", () => {
      const dir = {
        "system/version_binding.json": Buffer.from(
          JSON.stringify({
            schemaVersion: "v1",
            artifactId: "v1.2-s0-a2f4c0c",
            dataFormatVersions: { worldSchema: 1, orgExtSchema: 1, abmSchema: 2 },
          }),
        ),
      };
      const res = checkReadOnlyVersionGate(dir);
      expect(res.ok).toBe(true);
      if (res.ok) {
        expect(res.binding?.artifactId).toBe("v1.2-s0-a2f4c0c");
      }
    });
  });

  describe("2. 写入口全覆盖与状态零修改验证 (All Write Endpoints)", () => {
    async function setupGatedSave(bindingPayload: Record<string, unknown>): Promise<{
      saveId: string;
      initialWorldJson: Buffer;
      initialBackupJson: Buffer;
    }> {
      const [s] = await db.insert(save).values({
        userId: ownerId,
        name: "只读门禁受测存档",
        rulesVersion: "dev",
        version: 10,
      }).returning();
      const saveId = s!.id;

      const { ext } = seedOrgExt(saveId, ROSTER);
      ext.revision = 1;
      ext.enabledAtTurn = 1;

      const worldData = {
        turn: 10,
        date: "万历元年三月中旬",
        roster: ROSTER,
        org_ext: ext,
        tc: 1000000,
        nt: 500000,
      };
      const initialWorldJson = Buffer.from(JSON.stringify(worldData));
      const initialBackupJson = Buffer.from(JSON.stringify({ turn: 9, date: "万历元年三月初旬" }));
      const bindingBuf = Buffer.from(JSON.stringify(bindingPayload));

      await db.transaction((tx) =>
        writeDir(tx, saveId, {
          "world.json": initialWorldJson,
          "log.md": Buffer.from("万历初年起居注\n"),
          "system/version_binding.json": bindingBuf,
          "backups/world-0009.json": initialBackupJson,
        }),
      );

      return { saveId, initialWorldJson, initialBackupJson };
    }

    async function assertDatabaseUntouched(
      saveId: string,
      expectedVersion: number,
      initialWorldJson: Buffer,
      initialBackupJson: Buffer,
    ) {
      // 1. save 表中的版本与字段未变
      const [currentRow] = await db.select().from(save).where(eq(save.id, saveId)).limit(1);
      expect(currentRow!.version).toBe(expectedVersion);

      // 2. world_state 轻量索引投影未被改写（完整 world.json 原始字节见下方 save_file 逐字节核验）
      const [currentWs] = await db.select().from(worldState).where(eq(worldState.saveId, saveId)).limit(1);
      expect(currentWs!.turn).toBe(10);
      expect(currentWs!.dateLabel).toBe("万历元年三月中旬");
      expect(currentWs!.worldText).toBe("");
      expect(currentWs!.worldJson).toEqual({ turn: 10, date: "万历元年三月中旬" });

      // 3. save_file 中的所有原始字节未变
      const currentDir = await loadDir(db, saveId);
      expect(currentDir["world.json"]!.equals(initialWorldJson)).toBe(true);
      expect(currentDir["backups/world-0009.json"]!.equals(initialBackupJson)).toBe(true);

      // 4. event_log 零增长
      const logs = await db.select().from(eventLog).where(eq(eventLog.saveId, saveId));
      expect(logs).toHaveLength(0);

      // 5. 引擎绝对未被调用
      expect(state.engineCalled).toBe(false);
    }

    it("写入口 1 (edicts / 下旨)：高版本存档返回 422 READ_ONLY_VERSION_GATE，世界与版本零改动", async () => {
      const { saveId, initialWorldJson, initialBackupJson } = await setupGatedSave({
        schemaVersion: "v1",
        artifactId: "v1.2-s0-a2f4c0c",
        dataFormatVersions: { worldSchema: 2, orgExtSchema: 1, abmSchema: 2 },
      });

      const req = new Request(`http://localhost/api/saves/${saveId}/edicts`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "idempotency-key": "test-key-edict-gate",
        },
        body: JSON.stringify({
          argv: ["act", "--type", "赈灾", "--target", "浙江", "--amount", "10", "--actor", "温若兰"],
        }),
      });

      const res = await edictsRoute(req, { params: Promise.resolve({ id: saveId }) });
      expect(res.status).toBe(422);

      const json = await res.json();
      expect(json.ok).toBe(false);
      expect(json.code).toBe(422);
      expect(json.error).toContain("READ_ONLY_VERSION_GATE");
      expect(json.data?.errorName).toBe("READ_ONLY_VERSION_GATE");

      await assertDatabaseUntouched(saveId, 10, initialWorldJson, initialBackupJson);
    });

    it("写入口 2 (undo / 撤销)：未知制品存档返回 422 READ_ONLY_VERSION_GATE，世界与备份零改动", async () => {
      const { saveId, initialWorldJson, initialBackupJson } = await setupGatedSave({
        schemaVersion: "v1",
        artifactId: "v-unknown-unresolvable",
        dataFormatVersions: { worldSchema: 1, orgExtSchema: 1, abmSchema: 2 },
      });

      const req = new Request(`http://localhost/api/saves/${saveId}/undo`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "idempotency-key": "test-key-undo-gate",
        },
        body: JSON.stringify({}),
      });

      const res = await undoRoute(req, { params: Promise.resolve({ id: saveId }) });
      expect(res.status).toBe(422);

      const json = await res.json();
      expect(json.ok).toBe(false);
      expect(json.code).toBe(422);
      expect(json.error).toContain("READ_ONLY_VERSION_GATE");
      expect(json.data?.errorName).toBe("READ_ONLY_VERSION_GATE");

      await assertDatabaseUntouched(saveId, 10, initialWorldJson, initialBackupJson);
    });

    it("写入口 3 (organization/apply / 组织变更与分管)：高版本存档返回 422 READ_ONLY_VERSION_GATE，世界零改动", async () => {
      const { saveId, initialWorldJson, initialBackupJson } = await setupGatedSave({
        schemaVersion: "v1",
        artifactId: "v1.2-s0-a2f4c0c",
        dataFormatVersions: { worldSchema: 1, orgExtSchema: 2, abmSchema: 2 },
      });

      const req = new Request(`http://localhost/api/saves/${saveId}/organization/apply`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "idempotency-key": "test-key-apply-gate",
        },
        body: JSON.stringify({
          expectedSaveVersion: 10,
          expectedOrgRevision: 1,
          ops: [
            {
              op: "set-authority",
              field: "roster.fen",
              value: { name: "李成梁", value: "特管辽东" },
            },
          ],
        }),
      });

      const res = await applyRoute(req, { params: Promise.resolve({ id: saveId }) });
      expect(res.status).toBe(422);

      const json = await res.json();
      expect(json.ok).toBe(false);
      expect(json.code).toBe(422);
      expect(json.error).toContain("READ_ONLY_VERSION_GATE");
      expect(json.data?.errorName).toBe("READ_ONLY_VERSION_GATE");

      await assertDatabaseUntouched(saveId, 10, initialWorldJson, initialBackupJson);
    });

    it("写入口 4 (organization/dispatch / 派单)：高社会模拟版本存档返回 422 READ_ONLY_VERSION_GATE，世界零改动", async () => {
      const { saveId, initialWorldJson, initialBackupJson } = await setupGatedSave({
        schemaVersion: "v1",
        artifactId: "v1.2-s0-a2f4c0c",
        dataFormatVersions: { worldSchema: 1, orgExtSchema: 1, abmSchema: 3 },
      });

      const req = new Request(`http://localhost/api/saves/${saveId}/organization/dispatch`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "idempotency-key": "test-key-dispatch-gate",
        },
        body: JSON.stringify({
          mode: "event",
          seed: 42,
        }),
      });

      const res = await dispatchRoute(req, { params: Promise.resolve({ id: saveId }) });
      expect(res.status).toBe(422);

      const json = await res.json();
      expect(json.ok).toBe(false);
      expect(json.code).toBe(422);
      expect(json.error).toContain("READ_ONLY_VERSION_GATE");
      expect(json.data?.errorName).toBe("READ_ONLY_VERSION_GATE");

      await assertDatabaseUntouched(saveId, 10, initialWorldJson, initialBackupJson);
    });

    it("受门禁保护的高版本存档：浏览与导出功能完全照常 (Read-only routes allowed)", async () => {
      const { saveId } = await setupGatedSave({
        schemaVersion: "v1",
        artifactId: "v1.2-s0-a2f4c0c",
        dataFormatVersions: { worldSchema: 2, orgExtSchema: 2, abmSchema: 3 },
      });

      // 1. GET /api/saves/[id]/state (浏览状态)
      const stateReq = new Request(`http://localhost/api/saves/${saveId}/state`);
      const stateRes = await stateRoute(stateReq, { params: Promise.resolve({ id: saveId }) });
      expect(stateRes.status).toBe(200);
      const stateJson = await stateRes.json();
      expect(stateJson.ok).toBe(true);
      expect(stateJson.data?.turn).toBe(10);

      // 2. GET /api/saves/[id]/month (月账概览)
      const monthReq = new Request(`http://localhost/api/saves/${saveId}/month`);
      const monthRes = await monthRoute(monthReq, { params: Promise.resolve({ id: saveId }) });
      expect(monthRes.status).toBe(200);
      const monthJson = await monthRes.json();
      expect(monthJson.ok).toBe(true);
      expect(monthJson.data?.太仓).toBe(1000000);

      // 3. GET /api/saves/[id]/export (归档导出)
      const exportReq = new Request(`http://localhost/api/saves/${saveId}/export`);
      const exportRes = await exportRoute(exportReq, { params: Promise.resolve({ id: saveId }) });
      expect(exportRes.status).toBe(200);
      const exportJson = await exportRes.json();
      expect(exportJson.format).toBe("archive-v1");
      const exportedWorld = JSON.parse(Buffer.from(exportJson.worldBytes, "base64").toString("utf8"));
      expect(exportedWorld.turn).toBe(10);
    });

    it("没有 system/version_binding.json 的现存存档：所有写入口行为完全不变、正常通过", async () => {
      // 构造无 binding 的现存旧档
      const [s] = await db.insert(save).values({
        userId: ownerId,
        name: "无绑定历史旧档",
        rulesVersion: "dev",
        version: 5,
      }).returning();
      const saveId = s!.id;

      await db.transaction((tx) =>
        writeDir(tx, saveId, {
          "world.json": Buffer.from(JSON.stringify({ turn: 5, date: "隆庆元年", roster: [] })),
          "log.md": Buffer.from("旧日志\n"),
        }),
      );

      const req = new Request(`http://localhost/api/saves/${saveId}/edicts`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "idempotency-key": "legacy-edict-key-1",
        },
        body: JSON.stringify({
          argv: ["act", "--type", "赈灾", "--target", "直隶", "--amount", "10", "--actor", "温若兰"],
        }),
      });

      const res = await edictsRoute(req, { params: Promise.resolve({ id: saveId }) });
      expect(res.status).toBe(200);

      const json = await res.json();
      expect(json.ok).toBe(true);
      expect(state.engineCalled).toBe(true);

      const [updated] = await db.select().from(save).where(eq(save.id, saveId)).limit(1);
      expect(updated!.version).toBe(6);
    });
  });
});
