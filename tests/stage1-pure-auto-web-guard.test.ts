/**
 * 阶段 1 纯自主网页推进入口真 PG 零模型调用守护测试（J5-T1）。
 *
 * 契约（《实施卡：阶段1 J5-T1》第五节）：
 * 1. 仅使用真实 PostgreSQL（读取环境变量 TEST_DATABASE_URL；缺失时明确 skip，配置后不得 skip）；
 *    绝不用 PGlite 代替真 PG，绝不 mock 引擎调用或补算计划。
 * 2. 沿用既有 Drizzle 0018 迁移表结构，创建独立测试用户与存档，按 user_id 彻底清理。
 * 3. 通过真实 Python local transport 分别执行 `dispatchInSaveTx(mode="tick")` 与 `executeCatchUp`，
 *    验证 runTask / openai-compatible.chat / provider fetch 调用企图均为 0，且该用户 llm_usage 增量为 0。
 * 4. 负例暗调探针：在测试内显式暗调一次 runTask 与一次 provider 入口，必须被探针计数检出并阻断。
 * 5. 生产 Python 子进程不透传 XCHAO_NOW，网页补算日期锚取自真实引擎写出的 last_adv.date。
 */

import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { drizzle } from "drizzle-orm/postgres-js";
import { eq } from "drizzle-orm";
import postgres from "postgres";
import { execFileSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import * as schema from "@/db/schema";
import { appUser, llmUsage, save, tickRun, worldState } from "@/db/schema";
import { dirToPayload, loadDir, payloadToDir, writeDir } from "@/engine-client/dir";
import { callEngine, engineTransport } from "@/engine-client/client";
import { dispatchInSaveTx } from "@/engine-client/dispatch";
import { addDays, executeCatchUp } from "@/lib/cron/catch-up";
import { applyEnable, type DefaultRosterRow } from "@/lib/org/changes/enable";
import { commitNoAdvance } from "@/lib/org/changes/settle";
import { getEngineArtifact, getEngineManifest } from "@/lib/versioning/manifest";
import type { VersionBindingRecord } from "@/lib/versioning/schema";
import * as runTaskMod from "@/ai/runTask";
import * as openaiCompatMod from "@/ai/openai-compatible";

const testDatabaseUrl = process.env.TEST_DATABASE_URL?.trim() ?? "";
const hasTestPg = testDatabaseUrl.length > 0;

const dbState = vi.hoisted(() => ({
  db: null as any,
}));

vi.mock("@/db", () => ({
  getDb: () => dbState.db,
}));

function buildVersionBinding(input: {
  saveId: string;
  userId: string;
  artifactId: string;
  boundAtSaveVersion: number;
  boundAtTurn: number;
  worldBytes: Buffer;
}): Buffer {
  const artifact = getEngineArtifact(input.artifactId);
  if (!artifact) {
    throw new Error(`找不到制品清单项：${input.artifactId}`);
  }
  const boundStateDigest = `sha256:${crypto.createHash("sha256").update(input.worldBytes).digest("hex")}`;
  const unsigned: Omit<VersionBindingRecord, "signature"> = {
    schemaVersion: "v1",
    saveId: input.saveId,
    userId: input.userId,
    originKind: "explicit_upgrade",
    boundAtSaveVersion: input.boundAtSaveVersion,
    boundAtTurn: input.boundAtTurn,
    priorDeclaredRef: null,
    artifactId: artifact.artifactId,
    commitSha: artifact.commitSha,
    pythonTreeDigest: artifact.pythonTreeDigest,
    tsAdapterId: artifact.tsAdapter.id,
    tsAdapterDigest: artifact.tsAdapter.digest,
    configDigest: artifact.configDigest,
    boundStateDigest,
    dataFormatVersions: artifact.dataFormatVersions,
    rngSpec: artifact.rngSpec,
  };
  const signature = `sha256:${crypto.createHash("sha256").update(JSON.stringify(unsigned)).digest("hex")}`;
  return Buffer.from(JSON.stringify({ ...unsigned, signature }, null, 2), "utf8");
}

async function readInitFilesWithPureSetup(saveId: string): Promise<Record<string, Buffer>> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "xchao-web-guard-init-"));
  try {
    const worldPath = path.join(dir, "world.json");
    execFileSync("python3", ["-B", "sim.py", "--world", worldPath, "init"], { encoding: "utf8" });
    execFileSync("python3", ["-B", "sim.py", "--world", worldPath, "abm", "on"], { encoding: "utf8" });
    execFileSync("python3", ["-B", "sim.py", "--world", worldPath, "auto", "on", "--by", "网页探针夹具"], {
      encoding: "utf8",
    });
    execFileSync(
      "python3",
      ["-B", "sim.py", "--world", worldPath, "auto", "set", "xun_per_tick", "1", "--by", "网页探针夹具"],
      { encoding: "utf8" },
    );
    execFileSync(
      "python3",
      ["-B", "sim.py", "--world", worldPath, "auto", "set", "every_days", "1", "--by", "网页探针夹具"],
      { encoding: "utf8" },
    );
    execFileSync(
      "python3",
      ["-B", "sim.py", "--world", worldPath, "auto", "set", "cadence", "day", "--by", "网页探针夹具"],
      { encoding: "utf8" },
    );
    execFileSync(
      "python3",
      ["-B", "sim.py", "--world", worldPath, "auto", "set", "skip_if_edict", "0", "--by", "网页探针夹具"],
      { encoding: "utf8" },
    );

    const artifactId = getEngineManifest().currentArtifactId;
    const art = getEngineArtifact(artifactId);
    if (!art) {
      throw new Error(`找不到当前制品 ${artifactId}`);
    }

    const world = JSON.parse(fs.readFileSync(worldPath, "utf8")) as Record<string, any>;
    const metaOut = execFileSync(
      "python3",
      [
        "-B",
        "-c",
        "import sys,json; sys.path.insert(0,'api/engine'); import index; print(json.dumps(index.run(json.loads(sys.stdin.read())),ensure_ascii=False))",
      ],
      {
        input: JSON.stringify({ meta_op: true, artifactId, pythonTreeDigest: art.pythonTreeDigest }),
        encoding: "utf8",
      },
    );
    const metaRes = JSON.parse(metaOut) as {
      code: number;
      meta?: { rosterFacs?: Record<string, string>; rosterDefaults?: DefaultRosterRow[] };
    };
    if (metaRes.code !== 0 || !metaRes.meta) {
      throw new Error("读取引擎 meta_op 失败");
    }

    const facets = new Map<string, string>(Object.entries(metaRes.meta.rosterFacs ?? {}));
    for (const row of (world.roster as { name: string; fac?: string }[] | undefined) ?? []) {
      if (row.fac) facets.set(row.name, row.fac);
    }
    const applied = applyEnable(
      world,
      saveId,
      1,
      1,
      null,
      (name) => facets.get(name),
      metaRes.meta.rosterDefaults,
    );
    const nextWorld: Record<string, any> = {
      ...world,
      org_ext: applied.ext,
      roster: applied.roster.roster.map((r) => ({
        name: r.name,
        post: r.post,
        fac: r.fac,
        org: r.org,
        fen: r.fen,
        since: r.since,
        by: r.by,
      })),
    };

    const rawFiles: Record<string, string> = {};
    const packWalk = (cur: string, relBase: string): void => {
      for (const ent of fs.readdirSync(cur, { withFileTypes: true })) {
        if (ent.name.startsWith(".")) continue;
        const full = path.join(cur, ent.name);
        const rel = relBase ? `${relBase}/${ent.name}` : ent.name;
        if (ent.isDirectory()) packWalk(full, rel);
        else if (ent.isFile()) rawFiles[rel] = fs.readFileSync(full).toString("base64");
      }
    };
    packWalk(dir, "");

    const committed = await commitNoAdvance({
      files: rawFiles,
      world: nextWorld,
      logLine: "- R0 嘉靖元年正月上旬｜网页真PG探针测试启用组织扩展",
      artifactId,
      pythonTreeDigest: art.pythonTreeDigest,
    });
    if (committed.code !== 0 || !committed.files) {
      throw new Error(`commitNoAdvance 失败：${committed.stderr}`);
    }
    return payloadToDir(committed.files);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

describe.skipIf(!hasTestPg)("阶段 1 纯自主网页推进入口真 PG 零模型探针与暗调检测", () => {
  let sqlClient: postgres.Sql;
  let realDb: ReturnType<typeof drizzle<typeof schema>>;
  let testUserId = "";
  let testSaveId = "";
  let initFilesTemplate: Record<string, Buffer>;

  let runTaskAttempts = 0;
  let chatAttempts = 0;
  let providerFetchAttempts = 0;

  let runTaskSpy: ReturnType<typeof vi.spyOn>;
  let chatSpy: ReturnType<typeof vi.spyOn>;
  let fetchSpy: ReturnType<typeof vi.spyOn>;

  function resetProbeCounters(): void {
    runTaskAttempts = 0;
    chatAttempts = 0;
    providerFetchAttempts = 0;
  }

  async function countUserLlmUsage(): Promise<number> {
    const rows = await realDb.select().from(llmUsage).where(eq(llmUsage.userId, testUserId));
    return rows.length;
  }

  async function seedCleanSave(): Promise<string> {
    if (testSaveId) {
      await sqlClient`DELETE FROM tick_run WHERE save_id = ${testSaveId}`;
      await sqlClient`DELETE FROM save WHERE id = ${testSaveId}`;
    }
    const artifactId = getEngineManifest().currentArtifactId;
    const [sRow] = await realDb
      .insert(save)
      .values({
        userId: testUserId,
        name: "阶段1网页探针存档",
        rulesVersion: artifactId,
        version: 1,
        advanceMode: "lazy",
        autoOn: true,
        archived: false,
      })
      .returning();
    testSaveId = sRow!.id;

    // 复制并在 world.json 绑定系统历史初始槽 2026-11-01，供首次 dispatchInSaveTx(tick) 使用
    const files: Record<string, Buffer> = {};
    for (const [k, buf] of Object.entries(initFilesTemplate)) {
      files[k] = Buffer.from(buf);
    }
    const worldBytes = files["world.json"]!;
    files["ticks.jsonl"] = Buffer.from(
      JSON.stringify({ slot: "2026-11-01", r: "推进", at: "2026-11-01T00:00:00" }) + "\n",
      "utf8",
    );
    files["system/version_binding.json"] = buildVersionBinding({
      saveId: testSaveId,
      userId: testUserId,
      artifactId,
      boundAtSaveVersion: 1,
      boundAtTurn: 0,
      worldBytes,
    });
    await realDb.transaction((tx) => writeDir(tx, testSaveId, files));
    await realDb.insert(tickRun).values({
      saveId: testSaveId,
      slot: "2026-11-01",
      status: "done",
      turnFrom: 0,
      turnTo: 0,
    });
    return testSaveId;
  }

  beforeAll(async () => {
    expect(engineTransport()).toBe("local");
    // 确认生产环境 Python 绝不透传 XCHAO_NOW
    delete process.env.XCHAO_NOW;

    sqlClient = postgres(testDatabaseUrl, { max: 3, prepare: false });
    realDb = drizzle(sqlClient, { schema });
    dbState.db = realDb;

    // 验证已有 0018 迁移表存在
    await sqlClient`SELECT 1 FROM app_user LIMIT 1`;
    await sqlClient`SELECT 1 FROM llm_usage LIMIT 1`;

    const uniqueEmail = `stage1-web-guard-${crypto.randomUUID()}@test.local`;
    const [u] = await realDb
      .insert(appUser)
      .values({ email: uniqueEmail, displayName: "阶段1网页守护用户", role: "player", allowed: true })
      .returning();
    testUserId = u!.id;

    initFilesTemplate = await readInitFilesWithPureSetup(testUserId);
  }, 60_000);

  beforeEach(async () => {
    delete process.env.XCHAO_NOW;
    resetProbeCounters();

    runTaskSpy = vi.spyOn(runTaskMod, "runTask").mockImplementation(async (input) => {
      runTaskAttempts += 1;
      throw new Error(`阶段1网页守护拦截 runTask 调用：taskKey=${input.taskKey}`);
    });
    chatSpy = vi.spyOn(openaiCompatMod, "chat").mockImplementation(async (cfg, opts) => {
      chatAttempts += 1;
      throw new Error(`阶段1网页守护拦截 provider chat 调用：provider=${cfg.name}, model=${opts.model}`);
    });
    fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      providerFetchAttempts += 1;
      const target = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      throw new Error(`阶段1网页守护拦截外部 HTTP/Provider 请求：${target}`);
    });

    await seedCleanSave();
  }, 60_000);

  afterAll(async () => {
    runTaskSpy?.mockRestore();
    chatSpy?.mockRestore();
    fetchSpy?.mockRestore();
    delete process.env.XCHAO_NOW;

    if (sqlClient && testUserId) {
      await sqlClient`DELETE FROM llm_usage WHERE user_id = ${testUserId}`.catch(() => {});
      await sqlClient`DELETE FROM idempotency WHERE user_id = ${testUserId}`.catch(() => {});
      await sqlClient`DELETE FROM save WHERE user_id = ${testUserId}`.catch(() => {});
      await sqlClient`DELETE FROM app_user WHERE id = ${testUserId}`.catch(() => {});
      await sqlClient.end({ timeout: 2 }).catch(() => {});
    }
  });

  it("真实 dispatchInSaveTx(mode='tick') 与 executeCatchUp 经真实 Python 推进零模型调用且 llm_usage 增量为 0", async () => {
    const usageBefore = await countUserLlmUsage();

    // 1. 真实 Python local transport 执行 dispatchInSaveTx(mode="tick")
    const tickOutcome = await realDb.transaction((tx) =>
      dispatchInSaveTx(tx, {
        saveId: testSaveId,
        userId: testUserId,
        mode: "tick",
        slot: "2026-11-02",
        rejectSlotsCadence: true,
      }),
    );
    expect(tickOutcome.code).toBe(0);
    expect(tickOutcome.persisted).toBe(true);
    expect(tickOutcome.turn).toBe(1);
    expect(runTaskAttempts).toBe(0);
    expect(chatAttempts).toBe(0);
    expect(providerFetchAttempts).toBe(0);
    expect((await countUserLlmUsage()) - usageBefore).toBe(0);

    // 2. 不透传 XCHAO_NOW：从真实引擎推进后的 world.json 读取实际引擎日期建锚，再跑 executeCatchUp 推进 2 槽
    const dirAfterTick = await loadDir(realDb, testSaveId);
    const worldAfterTick = JSON.parse(dirAfterTick["world.json"]!.toString("utf8")) as Record<string, any>;
    const engineDay = String(worldAfterTick.auto?.last_adv?.date ?? "");
    expect(engineDay).toMatch(/^\d{4}-\d{2}-\d{2}$/);

    const catchupUntilDay = addDays(engineDay, 2);
    const catchupRes = await executeCatchUp(realDb, testSaveId, testUserId, {
      now: () => new Date(`${catchupUntilDay}T12:00:00Z`),
    });

    expect(catchupRes.done).toBe(true);
    expect(catchupRes.advancedSlots).toBe(2);
    expect(catchupRes.turn).toBe(3);

    // 确认落盘 tick_run 与 world_state 确为真实引擎推进结果，且全程零模型企图、零用量增长
    const [wsRow] = await realDb.select().from(worldState).where(eq(worldState.saveId, testSaveId));
    expect(wsRow?.turn).toBe(3);
    expect(runTaskAttempts).toBe(0);
    expect(chatAttempts).toBe(0);
    expect(providerFetchAttempts).toBe(0);
    expect((await countUserLlmUsage()) - usageBefore).toBe(0);
  }, 60_000);

  it("负例暗调探针：在测试内暗调 runTask 与 provider chat 必须立即被检出并计数阻断", async () => {
    await expect(
      runTaskMod.runTask({
        taskKey: "npc_reply",
        system: "probe",
        user: "dark-call",
        saveId: testSaveId,
        userId: testUserId,
      }),
    ).rejects.toThrow("阶段1网页守护拦截 runTask 调用");
    expect(runTaskAttempts).toBe(1);

    await expect(
      openaiCompatMod.chat(
        { baseUrl: "https://api.example.invalid", apiKey: "sk-probe", name: "probe-provider" },
        { model: "probe-model", messages: [{ role: "user", content: "dark-provider-call" }] },
      ),
    ).rejects.toThrow("阶段1网页守护拦截 provider chat 调用");
    expect(chatAttempts).toBe(1);

    await expect(globalThis.fetch("https://api.openai.com/v1/chat/completions")).rejects.toThrow(
      "阶段1网页守护拦截外部 HTTP/Provider 请求",
    );
    expect(providerFetchAttempts).toBe(1);

    // 重置计数后验证直调 callEngine 执行纯时间推算（对照）不触发任何 TS 模型或 HTTP 探针
    resetProbeCounters();
    const dir = await loadDir(realDb, testSaveId);
    const w0 = JSON.parse(dir["world.json"]!.toString("utf8")) as Record<string, any>;
    expect(w0.turn).toBe(0);
    const engRes = await callEngine({
      argv: ["tick", "--slot", "2026-11-02", "--json"],
      files: dirToPayload(dir),
      artifactId: getEngineManifest().currentArtifactId,
    });
    expect(engRes.code).toBe(0);
    expect(runTaskAttempts).toBe(0);
    expect(chatAttempts).toBe(0);
    expect(providerFetchAttempts).toBe(0);
  }, 60_000);
});
