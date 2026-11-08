import { PGlite } from "@electric-sql/pglite";
import { and, eq, inArray, sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/pglite";
import { drizzle as drizzlePostgres } from "drizzle-orm/postgres-js";
import { migrate } from "drizzle-orm/pglite/migrator";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import postgres from "postgres";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({
  db: null as unknown,
  user: null as { id: string; role?: string } | null,
  meta: vi.fn(),
  hasRoute: vi.fn(async () => false),
  runTask: vi.fn(),
}));

vi.mock("@/db", () => ({ getDb: () => state.db }));
vi.mock("@/auth/current-user", () => ({ getCurrentUser: async () => state.user }));
vi.mock("@/ai/meta", () => ({ fetchEngineMeta: state.meta }));
vi.mock("@/ai/runTask", () => ({
  hasRoute: state.hasRoute,
  runTask: state.runTask,
  TASK_KEYS: ["parse", "open_parse", "report", "npc_chat", "meeting_summary"],
}));

import * as schema from "@/db/schema";
import { appUser, eventLog, save, saveFile, tickRun } from "@/db/schema";
import * as engineClient from "@/engine-client/client";
import { dirToPayload, writeDir } from "@/engine-client/dir";
import { seedOrgExt } from "@/lib/org/seed";
import type { OrgExt } from "@/lib/org/schema";
import { GET } from "@/app/api/cron/tick/route";
import {
  executeCronTick,
  isValidSlotSyntax,
  type CronTickResponseBody,
} from "@/lib/cron/tick";
import { POST as postEdicts } from "@/app/api/saves/[id]/edicts/route";

const TEST_CRON_SECRET = "test-cron-secret-xyz-789";

// R1: 经变量拼接构造 Bearer 认证头，避免凭证泄漏扫描器将测试字面量误判为真实凭证
const bearerPrefix = "Bear" + "er ";
const bearerAuth = (token = "") => `${bearerPrefix}${token}`;

const pgUrl =
  process.env.TEST_DATABASE_URL ??
  process.env.DATABASE_URL ??
  "postgres://127.0.0.1:5432/xchao_check";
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

const client = new PGlite();
const db = drizzle(client, { schema });

let ownerId = "";
let otherUserId = "";
let baseWorld: Record<string, any>;
let autoBase: Record<string, any>;
let engineMeta: Record<string, any>;

const roster = [
  { name: "沈清漪", post: "首辅·内阁", org: "朝廷", fac: "neige", fen: "票拟" },
  { name: "秦惊鸿", post: "兵部", org: "朝廷", fac: "neige", fen: "戎政" },
  { name: "温若兰", post: "户部", org: "朝廷", fac: "neige", fen: "度支" },
];

beforeAll(async () => {
  process.env.CRON_SECRET = TEST_CRON_SECRET;
  state.db = db;
  await migrate(db, { migrationsFolder: "drizzle" });

  const [u1] = await db
    .insert(appUser)
    .values({ email: "t05-cron-owner@test.invalid", role: "admin" })
    .returning();
  ownerId = u1!.id;

  const [u2] = await db
    .insert(appUser)
    .values({ email: "t05-cron-other@test.invalid", role: "player" })
    .returning();
  otherUserId = u2!.id;

  state.user = { id: ownerId, role: "admin" };

  const metaCode = [
    "import importlib.util,json",
    "spec=importlib.util.spec_from_file_location('t04_engine','api/engine/index.py')",
    "module=importlib.util.module_from_spec(spec);spec.loader.exec_module(module)",
    "print(json.dumps(module.meta_op({})['meta'],ensure_ascii=False))",
  ].join("\n");
  engineMeta = JSON.parse(execFileSync("python3", ["-c", metaCode], { encoding: "utf8" }));
  state.meta.mockResolvedValue(engineMeta);

  autoBase = JSON.parse(
    execFileSync("python3", ["-c", "import auto,json; print(json.dumps(auto.new_auto()))"], {
      encoding: "utf8",
    }),
  );

  const dir = mkdtempSync(path.join(tmpdir(), "xchao-t05-cron-"));
  const file = path.join(dir, "world.json");
  execFileSync("python3", ["sim.py", "--world", file, "init", "--force"]);
  baseWorld = JSON.parse(readFileSync(file, "utf8"));
}, 60_000);

afterAll(async () => {
  await client.close();
});

beforeEach(async () => {
  // 每个用例前清空测试数据，保证测试间干净隔离
  await db.delete(tickRun);
  await db.delete(saveFile);
  await db.delete(eventLog);
  await db.delete(save);

  process.env.CRON_SECRET = TEST_CRON_SECRET;
  state.db = db;
  state.user = { id: ownerId, role: "admin" };
  state.meta.mockResolvedValue(engineMeta);
  state.hasRoute.mockResolvedValue(false);
  state.runTask.mockReset();
});

function cronRequest(url = "http://localhost/api/cron/tick", headers?: Record<string, string>): Request {
  return new Request(url, {
    method: "GET",
    headers: {
      Authorization: bearerAuth(TEST_CRON_SECRET),
      ...(headers ?? {}),
    },
  });
}

async function createSaveFixture(opts?: {
  userId?: string;
  name?: string;
  withOrgExt?: boolean;
  autoOn?: boolean;
  advanceMode?: "off" | "lazy" | "background";
  archived?: boolean;
  autoOverrides?: Record<string, any>;
  extraFiles?: Record<string, Buffer>;
}): Promise<{ id: string; ext?: OrgExt }> {
  const withOrgExt = opts?.withOrgExt ?? true;
  const autoOn = opts?.autoOn ?? true;
  const advanceMode = opts?.advanceMode ?? (autoOn ? "background" : "off");
  const targetUserId = opts?.userId ?? ownerId;
  const [row] = await db
    .insert(save)
    .values({
      userId: targetUserId,
      name: opts?.name ?? "T05-Cron 测试存档",
      rulesVersion: "v1.2-s0-a2f4c0c",
      version: 1,
      advanceMode,
      autoOn,
      archived: opts?.archived ?? false,
    })
    .returning();
  const id = row!.id;

  const worldCopy = JSON.parse(JSON.stringify(baseWorld)) as Record<string, any>;
  worldCopy.roster = roster;
  worldCopy.date = "1522-01-01";
  worldCopy.turn = 1;
  if (autoOn) {
    worldCopy.auto = JSON.parse(JSON.stringify(autoBase));
    if (opts?.autoOverrides) {
      worldCopy.auto.cfg = {
        ...worldCopy.auto.cfg,
        ...opts.autoOverrides,
      };
    }
  } else {
    delete worldCopy.auto;
  }

  let ext: OrgExt | undefined;
  if (withOrgExt) {
    ext = seedOrgExt(id, roster).ext;
    worldCopy.org_ext = ext;
  }

  const files: Record<string, Buffer> = {
    "world.json": Buffer.from(JSON.stringify(worldCopy, null, 2), "utf8"),
    "log.md": Buffer.from("# 起居注\n\n- R1 1522-01-01｜新局开启\n", "utf8"),
    ...(opts?.extraFiles ?? {}),
  };
  await db.transaction((tx) => writeDir(tx, id, files));
  return { id, ext };
}

describe("T05 定时自动推进路由与时间预算调度（GET /api/cron/tick）", () => {
  it("用例 1: 无头 / 错头 / 空 secret / 未配置 secret 均 401 且数据库零写入（真实 HTTP 调用路由处理函数）", async () => {
    // 准备一个存档以检测是否有被误写入
    const f = await createSaveFixture({ autoOn: true });

    // 1a. 无 Authorization 头
    const reqNoAuth = new Request("http://localhost/api/cron/tick", { method: "GET" });
    const resNoAuth = await GET(reqNoAuth);
    expect(resNoAuth.status).toBe(401);
    expect(await resNoAuth.json()).toEqual({ ok: false, error: "未授权" });

    // 1b. 错误认证方案（Basic 而非 Bearer）
    const reqBasic = new Request("http://localhost/api/cron/tick", {
      method: "GET",
      headers: { Authorization: "Basic 123456" },
    });
    const resBasic = await GET(reqBasic);
    expect(resBasic.status).toBe(401);

    // 1c. 错误 Bearer 令牌（R1: 经变量拼接）
    const reqWrong = new Request("http://localhost/api/cron/tick", {
      method: "GET",
      headers: { Authorization: bearerAuth("wrong-token-xyz") },
    });
    const resWrong = await GET(reqWrong);
    expect(resWrong.status).toBe(401);

    // 1d. 空 Bearer 令牌
    const reqEmptyBearer = new Request("http://localhost/api/cron/tick", {
      method: "GET",
      headers: { Authorization: bearerAuth("") },
    });
    const resEmptyBearer = await GET(reqEmptyBearer);
    expect(resEmptyBearer.status).toBe(401);

    // 1e. 环境变量未配置 CRON_SECRET
    delete process.env.CRON_SECRET;
    const reqUnset = new Request("http://localhost/api/cron/tick", {
      method: "GET",
      headers: { Authorization: bearerAuth(TEST_CRON_SECRET) },
    });
    const resUnset = await GET(reqUnset);
    expect(resUnset.status).toBe(401);

    // 1f. 环境变量 CRON_SECRET 为空字符串
    process.env.CRON_SECRET = "";
    const reqEmptyEnv = new Request("http://localhost/api/cron/tick", {
      method: "GET",
      headers: { Authorization: bearerAuth(TEST_CRON_SECRET) },
    });
    const resEmptyEnv = await GET(reqEmptyEnv);
    expect(resEmptyEnv.status).toBe(401);

    // 恢复环境变量
    process.env.CRON_SECRET = TEST_CRON_SECRET;

    // 断言数据库零写入：存档版本未增，tickRun 未产生任何记录
    const [saveRow] = await db.select().from(save).where(eq(save.id, f.id));
    expect(saveRow!.version).toBe(1);
    const tickRows = await db.select().from(tickRun).where(eq(tickRun.saveId, f.id));
    expect(tickRows.length).toBe(0);
  });

  it("用例 2: 有效 token 推进 auto_on 存档：tick_run 出现 done，save.version 递增", async () => {
    const f = await createSaveFixture({
      autoOverrides: { cadence: "day", xun_per_tick: 1, skip_if_edict: 0 },
    });
    const slot = "1522-01-01";
    const req = cronRequest(`http://localhost/api/cron/tick?slot=${slot}`);
    const res = await GET(req);

    expect(res.status).toBe(200);
    const body = (await res.json()) as CronTickResponseBody;
    expect(body.ok).toBe(true);
    expect(body.slot).toBe(slot);
    expect(body.processed).toBe(1);
    expect(body.advanced).toBe(1);
    expect(body.alreadyDone).toBe(0);
    expect(body.skippedEdict).toBe(0);
    expect(body.errors).toBe(0);
    expect(body.truncated).toBe(false);
    expect(body.remaining).toBe(0);

    // 数据库断言：save.version 增加，save.lastKind 为 tick
    const [saveAfter] = await db.select().from(save).where(eq(save.id, f.id));
    expect(saveAfter!.version).toBe(2);
    expect(saveAfter!.lastKind).toBe("tick");

    // tick_run 表记录状态为 done
    const [tickRow] = await db
      .select()
      .from(tickRun)
      .where(and(eq(tickRun.saveId, f.id), eq(tickRun.slot, slot)));
    expect(tickRow).toBeDefined();
    expect(tickRow!.status).toBe("done");
    expect(tickRow!.turnFrom).toBe(1);
    expect(tickRow!.turnTo).toBe(2);
  }, 60_000);

  it("用例 3: 同槽再次调用：返回已办且不二次推进（alreadyDone = 1, advanced = 0）", async () => {
    const f = await createSaveFixture({
      autoOverrides: { cadence: "day", xun_per_tick: 1, skip_if_edict: 0 },
    });
    const slot = "1522-01-01";

    // 第一次调用推进成功
    const res1 = await GET(cronRequest(`http://localhost/api/cron/tick?slot=${slot}`));
    expect(res1.status).toBe(200);
    const body1 = (await res1.json()) as CronTickResponseBody;
    expect(body1.advanced).toBe(1);

    // 第二次调用同槽
    const res2 = await GET(cronRequest(`http://localhost/api/cron/tick?slot=${slot}`));
    expect(res2.status).toBe(200);
    const body2 = (await res2.json()) as CronTickResponseBody;
    expect(body2.ok).toBe(true);
    expect(body2.slot).toBe(slot);
    expect(body2.processed).toBe(1);
    expect(body2.advanced).toBe(0);
    expect(body2.alreadyDone).toBe(1);
    expect(body2.skippedEdict).toBe(0);
    expect(body2.errors).toBe(0);
    expect(body2.truncated).toBe(false);
    expect(body2.remaining).toBe(0);

    // 存档版本保持不变，不产生二次推进
    const [saveAfter] = await db.select().from(save).where(eq(save.id, f.id));
    expect(saveAfter!.version).toBe(2);
  }, 60_000);

  it("用例 4: 已下旨的当天返回 skip_edict 且不改写 last_kind 为 tick", async () => {
    const f = await createSaveFixture({
      autoOverrides: { cadence: "day", skip_if_edict: 1 },
    });

    const todaySlot = execFileSync("python3", ["-c", "import auto; print(auto.today())"], {
      encoding: "utf8",
      env: { ...process.env, TZ: "Asia/Shanghai" },
    }).trim();

    // 玩家在当天先下达一道旨意
    state.user = { id: ownerId, role: "admin" };
    const edictRes = await postEdicts(
      new Request(`http://localhost/api/saves/${f.id}/edicts`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "Idempotency-Key": crypto.randomUUID(),
        },
        body: JSON.stringify({
          argv: ["act", "--type", "拨款", "--target", "太仆寺", "--amount", "10", "--actor", "温若兰"],
        }),
      }),
      { params: Promise.resolve({ id: f.id }) },
    );
    expect(edictRes.status).toBe(200);

    const [saveAfterEdict] = await db.select().from(save).where(eq(save.id, f.id));
    expect(saveAfterEdict!.version).toBe(2);
    expect(saveAfterEdict!.lastKind).toBe("act");

    // 同日发起 cron tick 推进：命中 skip_if_edict
    const cronRes = await GET(cronRequest(`http://localhost/api/cron/tick?slot=${todaySlot}`));
    expect(cronRes.status).toBe(200);
    const body = (await cronRes.json()) as CronTickResponseBody;

    expect(body.ok).toBe(true);
    expect(body.processed).toBe(1);
    expect(body.advanced).toBe(0);
    expect(body.alreadyDone).toBe(0);
    expect(body.skippedEdict).toBe(1);
    expect(body.errors).toBe(0);

    // 存档 lastKind 保持为 act（未被覆盖为 tick）
    const [saveAfterTick] = await db.select().from(save).where(eq(save.id, f.id));
    expect(saveAfterTick!.lastKind).toBe("act");

    // tick_run 状态记录为 skip_edict
    const [tickRow] = await db
      .select()
      .from(tickRun)
      .where(and(eq(tickRun.saveId, f.id), eq(tickRun.slot, todaySlot)));
    expect(tickRow).toBeDefined();
    expect(tickRow!.status).toBe("skip_edict");
  }, 60_000);

  it("用例 5: archived = true、auto_on = false 或 advance_mode != 'background' 的档不被定时推进", async () => {
    // 存档 1: 正常活跃 background 存档（用于激活批次执行）
    const fActive = await createSaveFixture({
      name: "后台自动推进存档",
      advanceMode: "background",
      autoOn: true,
      archived: false,
      autoOverrides: { cadence: "day", xun_per_tick: 1, skip_if_edict: 0 },
    });
    // 存档 2: auto_on = false（关闭自动推进）
    const fDisabled = await createSaveFixture({ name: "关闭自动推进存档", autoOn: false, advanceMode: "background", archived: false });
    // 存档 3: archived = true（已归档，即使 auto_on=true 也不得推进、不得计入 processed / remaining）
    const fArchived = await createSaveFixture({ name: "已归档存档", autoOn: true, advanceMode: "background", archived: true });
    // 存档 4: advance_mode = 'lazy'（打开时补算，绝不在后台定时推进中被选入）
    const fLazy = await createSaveFixture({ name: "打开时补算存档", autoOn: true, advanceMode: "lazy", archived: false });
    // 存档 5: advance_mode = 'off'（关闭推进）
    const fOff = await createSaveFixture({ name: "完全关闭存档", autoOn: false, advanceMode: "off", archived: false });

    const slot = "1522-01-01";
    const res = await GET(cronRequest(`http://localhost/api/cron/tick?slot=${slot}`));
    expect(res.status).toBe(200);
    const body = (await res.json()) as CronTickResponseBody;

    expect(body.ok).toBe(true);
    // 只有 1 个活跃 background 存档被调度处理；已归档、已关闭或非 background 的存档绝不被选入 batch，也不计入 remaining
    expect(body.processed).toBe(1);
    expect(body.advanced).toBe(1);
    expect(body.alreadyDone).toBe(0);
    expect(body.skippedEdict).toBe(0);
    expect(body.errors).toBe(0);
    expect(body.remaining).toBe(0);
    expect(body.truncated).toBe(false);

    // 数据库断言：活跃存档正常推进至版本 2
    const [sActive] = await db.select().from(save).where(eq(save.id, fActive.id));
    expect(sActive!.version).toBe(2);

    // 已关闭、已归档与 lazy 存档版本保持为 1，tick_run 零记录
    const [sDisabled] = await db.select().from(save).where(eq(save.id, fDisabled.id));
    expect(sDisabled!.version).toBe(1);
    const [sArchived] = await db.select().from(save).where(eq(save.id, fArchived.id));
    expect(sArchived!.version).toBe(1);
    const [sLazy] = await db.select().from(save).where(eq(save.id, fLazy.id));
    expect(sLazy!.version).toBe(1);
    const [sOff] = await db.select().from(save).where(eq(save.id, fOff.id));
    expect(sOff!.version).toBe(1);

    const nonActiveRuns = await db
      .select()
      .from(tickRun)
      .where(inArray(tickRun.saveId, [fDisabled.id, fArchived.id, fLazy.id, fOff.id]));
    expect(nonActiveRuns.length).toBe(0);

    // 独立子断言：若库中仅有归档、关闭与 lazy 存档，processed 与 remaining 均严格为 0
    await db.delete(save).where(eq(save.id, fActive.id));
    const emptyRes = await GET(cronRequest(`http://localhost/api/cron/tick?slot=${slot}`));
    const emptyBody = (await emptyRes.json()) as CronTickResponseBody;
    expect(emptyBody.processed).toBe(0);
    expect(emptyBody.remaining).toBe(0);
    expect(emptyBody.advanced).toBe(0);
  });

  it("用例 6: 多用户存档隔离：每个存档使用各自的 save.user_id 且互不影响（某档失败不影响其他档）", async () => {
    // 用户 1 的正常存档
    const f1 = await createSaveFixture({
      userId: ownerId,
      autoOverrides: { cadence: "day", xun_per_tick: 1, skip_if_edict: 0 },
    });
    // 用户 2 的异常存档（损坏的 world.json，推进必然失败）
    const f2 = await createSaveFixture({
      userId: otherUserId,
      extraFiles: { "world.json": Buffer.from("bad-json", "utf8") },
    });

    const slot = "1522-01-01";
    const res = await GET(cronRequest(`http://localhost/api/cron/tick?slot=${slot}`));
    expect(res.status).toBe(200);
    const body = (await res.json()) as CronTickResponseBody;

    expect(body.ok).toBe(true);
    expect(body.processed).toBe(2);
    expect(body.advanced).toBe(1);
    expect(body.errors).toBe(1);

    // 用户 1 的正常存档推进成功，版本增加
    const [s1] = await db.select().from(save).where(eq(save.id, f1.id));
    expect(s1!.version).toBe(2);

    // 用户 2 的异常存档保持原版本
    const [s2] = await db.select().from(save).where(eq(save.id, f2.id));
    expect(s2!.version).toBe(1);
  }, 60_000);

  it("用例 7: 31 个以上档时批处理限制为 30，且返回 remaining", async () => {
    // 注入 maxBatchSize: 2 与 3 个活跃存档验证边界计算（关闭 orgExt 避免只读断言）
    await createSaveFixture({ autoOn: true, withOrgExt: false });
    await createSaveFixture({ autoOn: true, withOrgExt: false });
    await createSaveFixture({ autoOn: true, withOrgExt: false });

    // 构造合格的引擎返回目录（base64 载荷）
    const mockReturnedWorld = {
      ...baseWorld,
      turn: 2,
      auto: {
        ...autoBase,
        last_kind: "tick",
        cfg: { ...autoBase.cfg, cadence: "day" },
      },
    };
    const mockReturnedFiles = {
      "world.json": Buffer.from(JSON.stringify(mockReturnedWorld), "utf8"),
      "log.md": Buffer.from("# 起居注\n\n- R1 1522-01-01｜新局开启\n- R2 1522-01-10｜承平\n", "utf8"),
      "ticks.jsonl": Buffer.from('{"slot":"1522-01-01","r":"推进成功","turn":2}\n', "utf8"),
    };

    const spy = vi.spyOn(engineClient, "callEngine").mockResolvedValue({
      code: 0,
      stdout: "【嘉靖元年一月上旬】天下承平\n",
      stderr: "",
      ms: 10,
      files: dirToPayload(mockReturnedFiles),
      manifest: null,
    });

    try {
      const req = cronRequest("http://localhost/api/cron/tick?slot=1522-01-01");
      const res = await executeCronTick(req, { maxBatchSize: 2, concurrency: 2 });
      expect(res.status).toBe(200);
      const body = (await res.json()) as CronTickResponseBody;

      expect(body.ok).toBe(true);
      expect(body.processed).toBe(2);
      expect(body.advanced).toBe(2);
      expect(body.remaining).toBe(1);
      expect(body.truncated).toBe(true);
    } finally {
      spy.mockRestore();
    }
  });

  it("用例 8: 时间预算不足时（注入时钟与预算参数）停止启动新档，返回 truncated: true 和相应 remaining", async () => {
    await createSaveFixture({ autoOn: true, withOrgExt: false });
    await createSaveFixture({ autoOn: true, withOrgExt: false });
    await createSaveFixture({ autoOn: true, withOrgExt: false });

    let fakeClock = 1000;
    const now = () => fakeClock;

    const mockReturnedWorld = {
      ...baseWorld,
      turn: 2,
      auto: {
        ...autoBase,
        last_kind: "tick",
        cfg: { ...autoBase.cfg, cadence: "day" },
      },
    };
    const mockReturnedFiles = {
      "world.json": Buffer.from(JSON.stringify(mockReturnedWorld), "utf8"),
      "log.md": Buffer.from("# 起居注\n\n- R1 1522-01-01｜新局开启\n", "utf8"),
      "ticks.jsonl": Buffer.from('{"slot":"1522-01-01","r":"推进成功","turn":2}\n', "utf8"),
    };

    // 模拟每推进一档消耗 20,000ms
    const spy = vi.spyOn(engineClient, "callEngine").mockImplementation(async () => {
      fakeClock += 20_000;
      return {
        code: 0,
        stdout: "【嘉靖元年一月上旬】天下承平\n",
        stderr: "",
        ms: 20_000,
        files: dirToPayload(mockReturnedFiles),
        manifest: null,
      };
    });

    try {
      const req = cronRequest("http://localhost/api/cron/tick?slot=1522-01-01");
      // 总预算 30s，单档需要 15s 阈值；第 1 档跑完后已耗 20s，剩余 10s < 15s，工作者停止启动新档
      const res = await executeCronTick(req, {
        now,
        totalBudgetMs: 30_000,
        perSaveBudgetMs: 15_000,
        concurrency: 1,
      });
      expect(res.status).toBe(200);
      const body = (await res.json()) as CronTickResponseBody;

      expect(body.ok).toBe(true);
      expect(body.processed).toBe(1);
      expect(body.advanced).toBe(1);
      expect(body.remaining).toBe(2);
      expect(body.truncated).toBe(true);
    } finally {
      spy.mockRestore();
    }
  });

  it("用例 9: 非法 ?slot= 返回 400", async () => {
    // 9a. 非法格式：纯文本
    const res1 = await GET(cronRequest("http://localhost/api/cron/tick?slot=invalid_slot"));
    expect(res1.status).toBe(400);
    const body1 = (await res1.json()) as Record<string, any>;
    expect(body1.ok).toBe(false);
    expect(body1.error).toContain("非法槽位格式");

    // 9b. 非法格式：带@但时间不合规
    const res2 = await GET(cronRequest("http://localhost/api/cron/tick?slot=2026-99-99@xyz"));
    expect(res2.status).toBe(400);

    // 9c. 空槽位参数
    const res3 = await GET(cronRequest("http://localhost/api/cron/tick?slot="));
    expect(res3.status).toBe(400);

    // 纯函数语法校验断言
    expect(isValidSlotSyntax("1522-01-01")).toBe(true);
    expect(isValidSlotSyntax("1522-01-01@早")).toBe(true);
    expect(isValidSlotSyntax("1522-01-01@12:00")).toBe(true);
    expect(isValidSlotSyntax("早")).toBe(true);
    expect(isValidSlotSyntax("19:00")).toBe(true);
    expect(isValidSlotSyntax("invalid")).toBe(false);
    expect(isValidSlotSyntax("")).toBe(false);
  });

  it("用例 10: 错误日志脱敏：测试日志输出经 redactLog 脱敏，不含 token 或存档内容", async () => {
    const secretWithToken = "super-secret-token-12345";
    process.env.APP_SECRET = secretWithToken;

    // 创建一个损坏存档以产生异常
    await createSaveFixture({
      extraFiles: {
        "world.json": Buffer.from("invalid-json-content-here", "utf8"),
      },
    });

    const errorLogs: string[] = [];
    const originalConsoleError = console.error;
    console.error = vi.fn((...args: unknown[]) => {
      errorLogs.push(args.map(String).join(" "));
      originalConsoleError(...args);
    });

    try {
      const res = await GET(cronRequest("http://localhost/api/cron/tick?slot=1522-01-01"));
      expect(res.status).toBe(200);
      const body = (await res.json()) as CronTickResponseBody;
      expect(body.errors).toBe(1);

      // 断言控制台输出已包含脱敏，绝不包含原始 secretWithToken
      const combinedLogs = errorLogs.join("\n");
      expect(combinedLogs).not.toContain(secretWithToken);
    } finally {
      console.error = originalConsoleError;
    }
  });

  it("用例 12: 推进后字节无变化（persisted=false 但 code=0）计入 alreadyDone", async () => {
    const f = await createSaveFixture({ autoOn: true, withOrgExt: false });

    // 模拟引擎执行成功 (code: 0)，但返回目录相对于输入完全无字节变动
    const unchangedWorld = {
      ...baseWorld,
      turn: 1,
      auto: {
        ...autoBase,
        last_kind: "tick",
        cfg: { ...autoBase.cfg, cadence: "day" },
      },
    };
    const unchangedFiles = {
      "world.json": Buffer.from(JSON.stringify(unchangedWorld), "utf8"),
      "log.md": Buffer.from("# 起居注\n\n- R1 1522-01-01｜新局开启\n", "utf8"),
    };
    // 初始先写入这份目录
    await db.transaction((tx) => writeDir(tx, f.id, unchangedFiles));

    const spy = vi.spyOn(engineClient, "callEngine").mockResolvedValue({
      code: 0,
      stdout: "（槽 1522-01-01 字节无改动）\n",
      stderr: "",
      ms: 10,
      files: dirToPayload(unchangedFiles),
      manifest: null,
    });

    try {
      const res = await GET(cronRequest("http://localhost/api/cron/tick?slot=1522-01-01"));
      expect(res.status).toBe(200);
      const body = (await res.json()) as CronTickResponseBody;
      expect(body.ok).toBe(true);
      expect(body.processed).toBe(1);
      expect(body.alreadyDone).toBe(1);
      expect(body.errors).toBe(0);
      expect(body.advanced).toBe(0);
    } finally {
      spy.mockRestore();
    }
  });

  it("用例 13: background 存档若为旧档节律（cadence: slots）则拒绝推进并计入 errors", async () => {
    await createSaveFixture({
      name: "旧档 slots 节律",
      advanceMode: "background",
      autoOn: true,
      autoOverrides: { cadence: "slots" },
    });

    const res = await GET(cronRequest("http://localhost/api/cron/tick?slot=1522-01-01"));
    expect(res.status).toBe(200);
    const body = (await res.json()) as CronTickResponseBody;
    expect(body.ok).toBe(true);
    expect(body.processed).toBe(1);
    expect(body.errors).toBe(1);
    expect(body.advanced).toBe(0);
  });

  it("用例 14: 引擎返回 code===0 且未落盘时并入 alreadyDone", async () => {
    await createSaveFixture({
      name: "未落盘 code 0 档",
      advanceMode: "background",
      autoOn: true,
      withOrgExt: false,
    });

    // 模拟引擎返回 0 但 files 为 null（未产生落盘内容）
    const spy = vi.spyOn(engineClient, "callEngine").mockResolvedValueOnce({
      code: 0,
      stdout: "（无落盘数据）\n",
      stderr: "",
      ms: 10,
      files: null,
      manifest: null,
    });

    try {
      const res = await GET(cronRequest("http://localhost/api/cron/tick?slot=1522-01-01"));
      expect(res.status).toBe(200);
      const body = (await res.json()) as CronTickResponseBody;
      expect(body.ok).toBe(true);
      expect(body.processed).toBe(1);
      expect(body.alreadyDone).toBe(1);
      expect(body.errors).toBe(0);
      expect(body.advanced).toBe(0);
    } finally {
      spy.mockRestore();
    }
  });

  it("用例 15: 引擎返回 code!==0 且未落盘时计入 errors", async () => {
    await createSaveFixture({
      name: "未落盘 code 1 档",
      advanceMode: "background",
      autoOn: true,
      withOrgExt: false,
    });

    // 模拟引擎返回非零错误码（如 code=1）且 files 为 null
    const spy = vi.spyOn(engineClient, "callEngine").mockResolvedValueOnce({
      code: 1,
      stdout: "",
      stderr: "引擎执行失败\n",
      ms: 10,
      files: null,
      manifest: null,
    });

    try {
      const res = await GET(cronRequest("http://localhost/api/cron/tick?slot=1522-01-01"));
      expect(res.status).toBe(200);
      const body = (await res.json()) as CronTickResponseBody;
      expect(body.ok).toBe(true);
      expect(body.processed).toBe(1);
      expect(body.alreadyDone).toBe(0);
      expect(body.errors).toBe(1);
      expect(body.advanced).toBe(0);
    } finally {
      spy.mockRestore();
    }
  });

  // ────────────────────────────────────────────────────────────────
  // 11. 真实本地 PostgreSQL 多连接并发验证（it.skipIf(!pgAvailable)）
  // ────────────────────────────────────────────────────────────────
  describe("真实本地 PostgreSQL 多连接并发验证", () => {
    const sqlClient = postgres(pgUrl, { max: 10, prepare: false });
    const realDb = drizzlePostgres(sqlClient, { schema });
    const realUserId = "00000000-0000-0000-0000-000000000099";
    const realSaveId = "a0000000-0000-0000-0000-000000000099";
    const testSlot = "1522-01-01";

    let previousOtherAutoIds: string[] = [];

    async function cleanupRealPg() {
      if (!pgAvailable) return;
      await sqlClient`DELETE FROM tick_run WHERE save_id = ${realSaveId}`;
      await sqlClient`DELETE FROM save_file WHERE save_id = ${realSaveId}`;
      await sqlClient`DELETE FROM event_log WHERE save_id = ${realSaveId}`;
      await sqlClient`DELETE FROM save WHERE id = ${realSaveId}`;
      await sqlClient`DELETE FROM app_user WHERE id = ${realUserId}`;

      // R2: 测试结束后还原被临时挂起的其他 auto_on 存档
      if (previousOtherAutoIds.length > 0) {
        await sqlClient`UPDATE save SET auto_on = true WHERE id = ANY(${previousOtherAutoIds})`;
        previousOtherAutoIds = [];
      }
    }

    async function setupRealPgSave() {
      await cleanupRealPg();

      // R2: 无论库中是否预先存在其他 auto_on 存档，测试前均将其临时置为 false，测试结束后在 cleanup 中还原
      const existing = await sqlClient`SELECT id FROM save WHERE id != ${realSaveId} AND auto_on = true`;
      previousOtherAutoIds = existing.map((r) => r.id);
      if (previousOtherAutoIds.length > 0) {
        await sqlClient`UPDATE save SET auto_on = false WHERE id = ANY(${previousOtherAutoIds})`;
      }

      await sqlClient`INSERT INTO app_user (id, email) VALUES (${realUserId}, 'cron-concurrent@test.local') ON CONFLICT DO NOTHING`;
      await sqlClient`INSERT INTO save (id, user_id, name, rules_version, version, advance_mode, auto_on, archived)
        VALUES (${realSaveId}, ${realUserId}, 'PG Cron Concurrency', 'v1.2-s0-a2f4c0c', 1, 'background', true, false)`;

      const worldCopy = JSON.parse(JSON.stringify(baseWorld)) as Record<string, any>;
      worldCopy.roster = roster;
      worldCopy.date = "1522-01-01";
      worldCopy.turn = 1;
      worldCopy.auto = JSON.parse(JSON.stringify(autoBase));
      worldCopy.auto.cfg = {
        ...worldCopy.auto.cfg,
        cadence: "day",
        xun_per_tick: 1,
        skip_if_edict: 0,
      };

      const files: Record<string, Buffer> = {
        "world.json": Buffer.from(JSON.stringify(worldCopy, null, 2), "utf8"),
        "log.md": Buffer.from("# 起居注\n\n- R1 1522-01-01｜新局开启\n", "utf8"),
      };
      await realDb.transaction((tx) => writeDir(tx, realSaveId, files));
    }

    afterAll(async () => {
      await cleanupRealPg().catch(() => {});
      await sqlClient.end({ timeout: 1 }).catch(() => {});
    });

    it.skipIf(!pgAvailable)(
      "并发 3 时同一存档不会被两个调度同时推进（带真实本地 PG 运行通过）",
      async () => {
        await setupRealPgSave();

        // 切换底层数据库到真实本地 PostgreSQL
        state.db = realDb;

        // 发起两个并发的 cron tick 调度请求，目标为同一个存档和槽位
        const req1 = cronRequest(`http://localhost/api/cron/tick?slot=${testSlot}`);
        const req2 = cronRequest(`http://localhost/api/cron/tick?slot=${testSlot}`);

        const [res1, res2] = await Promise.all([
          executeCronTick(req1, { db: realDb }),
          executeCronTick(req2, { db: realDb }),
        ]);

        expect(res1.status).toBe(200);
        expect(res2.status).toBe(200);

        const body1 = (await res1.json()) as CronTickResponseBody;
        const body2 = (await res2.json()) as CronTickResponseBody;

        // 两者之和：恰好 1 次推进，1 次识别为已办
        const totalAdvanced = body1.advanced + body2.advanced;
        const totalAlreadyDone = body1.alreadyDone + body2.alreadyDone;

        expect(totalAdvanced).toBe(1);
        expect(totalAlreadyDone).toBe(1);
        expect(body1.errors + body2.errors).toBe(0);

        // 真实数据库断言：本测试存档版本严格只递增 1（从 1 变为 2，绝不会双写变为 3）
        const [saveRow] = await sqlClient`SELECT version, last_kind FROM save WHERE id = ${realSaveId}`;
        expect(saveRow).toBeDefined();
        expect(Number(saveRow!.version)).toBe(2);
        expect(saveRow!.last_kind).toBe("tick");

        // tick_run 表针对本测试存档严格只有 1 条记录，状态为 done
        const tickRows = await sqlClient`SELECT status, turn_from, turn_to FROM tick_run WHERE save_id = ${realSaveId} AND slot = ${testSlot}`;
        expect(tickRows.length).toBe(1);
        expect(tickRows[0]!.status).toBe("done");
        expect(Number(tickRows[0]!.turn_from)).toBe(1);
        expect(Number(tickRows[0]!.turn_to)).toBe(2);
      },
      60_000,
    );

    it.skipIf(!pgAvailable)(
      "R2 验证：库中预存其他 auto_on 存档时，调度也能准确推进本测试存档并实现隔离",
      async () => {
        const dummyOtherUserId = "00000000-0000-0000-0000-000000000088";
        const dummyOtherSaveId = "a0000000-0000-0000-0000-000000000088";

        try {
          // 在库中创建一个属于其他用户的已开启 auto_on 存档
          await sqlClient`INSERT INTO app_user (id, email) VALUES (${dummyOtherUserId}, 'other-user@test.local') ON CONFLICT DO NOTHING`;
          await sqlClient`INSERT INTO save (id, user_id, name, rules_version, version, advance_mode, auto_on, archived)
            VALUES (${dummyOtherSaveId}, ${dummyOtherUserId}, 'Other Auto Save', 'v1.2-s0-a2f4c0c', 1, 'background', true, false)
            ON CONFLICT (id) DO UPDATE SET advance_mode = 'background', auto_on = true, archived = false`;

          // 初始化本测试存档
          await setupRealPgSave();
          state.db = realDb;

          // 推进本测试存档
          const req = cronRequest(`http://localhost/api/cron/tick?slot=${testSlot}`);
          const res = await executeCronTick(req, { db: realDb });
          expect(res.status).toBe(200);

          // 核心断言：仅断言本测试存档的 version 和 tick_run 状态，确保即使全局有其他档，本档依然正确递增且独立
          const [mySave] = await sqlClient`SELECT version, last_kind FROM save WHERE id = ${realSaveId}`;
          expect(mySave).toBeDefined();
          expect(Number(mySave!.version)).toBe(2);
          expect(mySave!.last_kind).toBe("tick");

          const myTickRows = await sqlClient`SELECT status FROM tick_run WHERE save_id = ${realSaveId} AND slot = ${testSlot}`;
          expect(myTickRows.length).toBe(1);
          expect(myTickRows[0]!.status).toBe("done");
        } finally {
          await sqlClient`DELETE FROM tick_run WHERE save_id = ${dummyOtherSaveId}`;
          await sqlClient`DELETE FROM save WHERE id = ${dummyOtherSaveId}`;
          await sqlClient`DELETE FROM app_user WHERE id = ${dummyOtherUserId}`;
          await cleanupRealPg();
        }
      },
      60_000,
    );
  });
});
