import { PGlite } from "@electric-sql/pglite";
import { eq } from "drizzle-orm";
import { drizzle } from "drizzle-orm/pglite";
import { migrate } from "drizzle-orm/pglite/migrator";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({
  db: null as unknown,
  execute: vi.fn(),
}));

vi.mock("@/db", () => ({
  getDb: () => (state.db ?? { execute: state.execute }),
}));

import { GET as healthGet } from "@/app/api/health/route";
import { clearEngineMetaCache, fetchEngineMeta } from "@/ai/meta";
import { SESSION_COOKIE, signSession } from "@/auth/session";
import * as schema from "@/db/schema";
import { appUser, save, saveFile, worldState } from "@/db/schema";
import { sha256, writeDir } from "@/engine-client/dir";
import { exportArchive } from "@/lib/portrait/archive";
import { appendChunk, beginImport, cancelImport, getImportStatus } from "@/lib/portrait/chunks";
import { createExportSession, getExportManifest, readExportChunk } from "@/lib/portrait/export-session";

describe("审计第一批：/api/health 生产态探活鉴权边界", () => {
  afterEach(() => {
    state.db = null;
    state.execute.mockReset();
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  function stubProdEnv(extra: Record<string, string> = {}): void {
    vi.stubEnv("NODE_ENV", "production");
    vi.stubEnv("APP_PASSWORD", "prod-password-123");
    vi.stubEnv("APP_SECRET", "prod-secret-value-for-session-signing");
    vi.stubEnv("DATABASE_URL", "postgres://test.invalid/test");
    vi.stubEnv("ENGINE_BASE_URL", "https://engine.test.internal");
    vi.stubEnv("ENGINE_TOKEN", "engine-token-test");
    for (const [k, v] of Object.entries(extra)) vi.stubEnv(k, v);
  }

  it("生产态不带参数的基础 /api/health 仍公开返回 200，且不连库不触引擎", async () => {
    stubProdEnv();
    const fetchSpy = vi.spyOn(globalThis, "fetch");
    const res = await healthGet(new Request("http://localhost/api/health"));
    expect(res.status).toBe(200);
    const body = (await res.json()) as { ok: boolean; engineProbe?: unknown; dbProbe?: unknown };
    expect(body.ok).toBe(true);
    expect(body.engineProbe).toBeUndefined();
    expect(body.dbProbe).toBeUndefined();
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(state.execute).not.toHaveBeenCalled();
  });

  it("生产态匿名请求 ?engine=1 与 ?db=1 一律返回 401，且零连库零请求", async () => {
    stubProdEnv({ HEALTH_PROBE_TOKEN: "probe-secret-xyz", CRON_SECRET: "cron-secret-xyz" });
    const fetchSpy = vi.spyOn(globalThis, "fetch");

    const r1 = await healthGet(new Request("http://localhost/api/health?engine=1"));
    expect(r1.status).toBe(401);
    const r2 = await healthGet(new Request("http://localhost/api/health?db=1"));
    expect(r2.status).toBe(401);
    const badToken = `wrong-${Math.random().toString(36).slice(2)}`;
    const r3 = await healthGet(
      new Request("http://localhost/api/health?engine=1", {
        headers: { authorization: `Bearer ${badToken}` },
      }),
    );
    expect(r3.status).toBe(401);

    expect(fetchSpy).not.toHaveBeenCalled();
    expect(state.execute).not.toHaveBeenCalled();
  });

  it("生产态携带有效 HEALTH_PROBE_TOKEN / CRON_SECRET / 已登录会话 Cookie 放行探活", async () => {
    const probeToken = `hp-${Math.random().toString(36).slice(2)}`;
    const cronToken = `cr-${Math.random().toString(36).slice(2)}`;
    stubProdEnv({ HEALTH_PROBE_TOKEN: probeToken, CRON_SECRET: cronToken });

    vi.spyOn(globalThis, "fetch").mockImplementation(async () =>
      new Response(
        JSON.stringify({
          python: "3.12.15",
          numpy: "2.3.3",
          engineFiles: { "sim.py": true },
          manifestOk: true,
          currentArtifactId: "v1.5.1-evlog-9b72bec",
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      ),
    );

    const byProbe = await healthGet(
      new Request("http://localhost/api/health?engine=1", {
        headers: { authorization: `Bearer ${probeToken}` },
      }),
    );
    expect(byProbe.status).toBe(200);
    expect(((await byProbe.json()) as { ok: boolean }).ok).toBe(true);

    const byCron = await healthGet(
      new Request("http://localhost/api/health?engine=1", {
        headers: { authorization: `Bearer ${cronToken}` },
      }),
    );
    expect(byCron.status).toBe(200);
    expect(((await byCron.json()) as { ok: boolean }).ok).toBe(true);

    const cookieVal = signSession(
      { uid: "00000000-0000-0000-0000-000000000001", exp: Date.now() + 60_000 },
      "prod-secret-value-for-session-signing",
    );
    const byCookie = await healthGet(
      new Request("http://localhost/api/health?engine=1", {
        headers: { cookie: `${SESSION_COOKIE}=${cookieVal}` },
      }),
    );
    expect(byCookie.status).toBe(200);
    expect(((await byCookie.json()) as { ok: boolean }).ok).toBe(true);
  });
});

describe("审计第一批：fetchEngineMeta 缓存隔离", () => {
  afterEach(() => {
    clearEngineMetaCache();
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  it("修改单次返回对象的 hasXiang 与 abm 不得污染缓存中的后续调用", async () => {
    clearEngineMetaCache();
    vi.stubEnv("ENGINE_BASE_URL", "https://engine.test.internal");
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(
      new Response(
        JSON.stringify({
          ok: true,
          meta: {
            actArgs: {},
            edicts: [],
            types: [],
            provs: [],
            roster: {},
            rosterFacs: {},
            rosterDefaults: {},
            rosterCorrected: [],
            cfgSpec: {},
            route0: {},
            policies: {},
          },
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      ),
    );

    const first = await fetchEngineMeta(true);
    expect(first.hasXiang).toBe(false);
    expect(first.abm).toBe(false);
    first.hasXiang = true;
    first.abm = true;

    const second = await fetchEngineMeta();
    expect(second).not.toBe(first);
    expect(second.hasXiang).toBe(false);
    expect(second.abm).toBe(false);
    expect(fetchSpy).toHaveBeenCalledTimes(1);
  });
});

describe("审计第一批：world_state 精简写入与分片导出/导入数据库端切片", () => {
  const client = new PGlite();
  const db = drizzle(client, { schema });
  let owner = "";
  let saveId = "";

  beforeAll(async () => {
    await migrate(db, { migrationsFolder: "drizzle" });
    const [u] = await db.insert(appUser).values({ email: "audit-b1@test.invalid" }).returning();
    owner = u!.id;
    const [s] = await db.insert(save).values({ userId: owner, name: "精简写入验证档", rulesVersion: "test" }).returning();
    saveId = s!.id;
  }, 120_000);

  afterAll(async () => {
    await client.close();
  });

  it("writeDir 保留完整 world.json 于 save_file，world_state 仅存轻量 turn/date 投影", async () => {
    const bigPayload = {
      turn: 12,
      date: "嘉靖二年四月早",
      roster: [],
      extra: "长文本".repeat(500),
    };
    const rawWorld = Buffer.from(JSON.stringify(bigPayload), "utf8");
    await db.transaction(async (tx) => {
      await writeDir(tx, saveId, {
        "world.json": rawWorld,
        "backups/world-old.json": Buffer.from("{\"turn\":1}", "utf8"),
        "abm_state.npz": Buffer.from([1, 2, 3, 4]),
      });
    });

    const [sf] = await db.select().from(saveFile).where(eq(saveFile.saveId, saveId));
    expect(sf).toBeDefined();

    const [ws] = await db.select().from(worldState).where(eq(worldState.saveId, saveId));
    expect(ws).toBeDefined();
    expect(ws!.turn).toBe(12);
    expect(ws!.dateLabel).toBe("嘉靖二年四月早");
    expect(ws!.worldText).toBe("");
    expect(ws!.worldJson).toEqual({ turn: 12, date: "嘉靖二年四月早" });

    // exportArchive 仅按需读 world.json 与立绘路径，结果包含逐字节一致的 worldBytes
    const archive = await exportArchive(saveId, owner, db);
    expect(sha256(Buffer.from(archive.worldBytes, "base64"))).toBe(sha256(rawWorld));
  });

  it("export_session 通过 SQL substring 逐片读取与整包逐字节一致，import_batch 仅凭元数据完成收片与取消", async () => {
    const manifest = await createExportSession(saveId, owner, 64 * 1024, db);
    const fetchedManifest = await getExportManifest(saveId, owner, manifest.sessionId, db);
    expect(fetchedManifest.archiveSha256).toBe(manifest.archiveSha256);

    const parts: Buffer[] = [];
    for (let i = 0; i < manifest.chunkCount; i += 1) {
      const part = await readExportChunk(saveId, owner, manifest.sessionId, i, db);
      expect(sha256(part.bytes)).toBe(manifest.chunks[i]!.sha256);
      parts.push(part.bytes);
    }
    const assembled = Buffer.concat(parts);
    expect(assembled.length).toBe(manifest.totalBytes);
    expect(sha256(assembled)).toBe(manifest.archiveSha256);

    // 验证 import_batch 收片（octet_length 校验）、查状态与取消
    const { importId } = await beginImport(owner, 2, "测试导入", { totalBytes: 10 }, db);
    const r0 = await appendChunk(owner, importId, 0, Buffer.from("hello"), undefined, db);
    expect(r0.received).toBe(1);
    const st = await getImportStatus(owner, importId, db);
    expect(st.status).toBe("open");
    expect(st.received).toEqual([0]);
    const cancelled = await cancelImport(owner, importId, db);
    expect(cancelled.status).toBe("cancelled");
  });
});
