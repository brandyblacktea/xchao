import { PGlite } from "@electric-sql/pglite";
import { and, eq } from "drizzle-orm";
import { drizzle } from "drizzle-orm/pglite";
import { migrate } from "drizzle-orm/pglite/migrator";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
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
import { loadDir, writeDir } from "@/engine-client/dir";
import { POST as postEdicts } from "@/app/api/saves/[id]/edicts/route";
import { POST as postOrgDispatch } from "@/app/api/saves/[id]/organization/dispatch/route";
import { POST as postUndo } from "@/app/api/saves/[id]/undo/route";
import { seedOrgExt } from "@/lib/org/seed";
import type { OrgExt } from "@/lib/org/schema";

const client = new PGlite();
const db = drizzle(client, { schema });

let ownerId = "";
let baseWorld: Record<string, any>;
let autoBase: Record<string, any>;
let engineMeta: Record<string, any>;

const roster = [
  { name: "沈清漪", post: "首辅·内阁", org: "朝廷", fac: "neige", fen: "票拟" },
  { name: "秦惊鸿", post: "兵部", org: "朝廷", fac: "neige", fen: "戎政" },
  { name: "温若兰", post: "户部", org: "朝廷", fac: "neige", fen: "度支" },
];

beforeAll(async () => {
  state.db = db;
  await migrate(db, { migrationsFolder: "drizzle" });
  const [u1] = await db
    .insert(appUser)
    .values({ email: "t05-owner@test.invalid", role: "admin" })
    .returning();
  ownerId = u1!.id;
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

  const dir = mkdtempSync(path.join(tmpdir(), "xchao-t05-slice1-"));
  const file = path.join(dir, "world.json");
  execFileSync("python3", ["sim.py", "--world", file, "init", "--force"]);
  baseWorld = JSON.parse(readFileSync(file, "utf8"));
}, 30_000);

afterAll(async () => {
  await client.close();
});

beforeEach(() => {
  state.user = { id: ownerId, role: "admin" };
  state.meta.mockResolvedValue(engineMeta);
  state.hasRoute.mockResolvedValue(false);
  state.runTask.mockReset();
});

function jsonRequest(url: string, body: unknown, key?: string): Request {
  return new Request(url, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      ...(key ? { "Idempotency-Key": key } : {}),
    },
    body: JSON.stringify(body),
  });
}

function idParams(id: string) {
  return { params: Promise.resolve({ id }) };
}

async function createSaveFixture(opts?: {
  withOrgExt?: boolean;
  autoOn?: boolean;
  autoOverrides?: Record<string, any>;
  extraFiles?: Record<string, Buffer>;
}): Promise<{ id: string; ext?: OrgExt }> {
  const withOrgExt = opts?.withOrgExt ?? true;
  const autoOn = opts?.autoOn ?? true;
  const [row] = await db
    .insert(save)
    .values({
      userId: ownerId,
      name: "T05-S1 测试存档",
      rulesVersion: "v1.2-s0-a2f4c0c",
      version: 1,
      autoOn,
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

describe("T05 切片一：自动推进槽（tick_run）幂等与调度内核（真实引擎集成验证）", () => {
  it("场景 1: 日进模式（cadence: day）推进、版本递增、起居注落盘与空旬撤销限制", async () => {
    // 1.1 合法日期推进
    const f = await createSaveFixture({
      autoOverrides: { cadence: "day", xun_per_tick: 1, skip_if_edict: 0 },
    });
    const slot = "1522-01-01";
    const res = await postOrgDispatch(
      jsonRequest(
        `http://local/api/saves/${f.id}/organization/dispatch`,
        { mode: "tick", slot },
        crypto.randomUUID(),
      ),
      idParams(f.id),
    );
    expect(res.status).toBe(200);
    const body = (await res.json()) as Record<string, any>;
    expect(body.ok).toBe(true);
    expect(body.data.persisted).toBe(true);
    expect(body.data.version).toBe(2);

    // 断言实际回合差
    const dirAfter = await db.transaction((tx) => loadDir(tx, f.id));
    const worldAfter = JSON.parse(dirAfter["world.json"]!.toString("utf8"));
    expect(worldAfter.turn).toBe(2); // turn 从 1 推进到 2，差值为 1

    // 断言起居注与 tick_run 表
    const logs = await db.select().from(eventLog).where(eq(eventLog.saveId, f.id));
    expect(logs.length).toBe(1);
    expect(logs[0]!.kind).toBe("空旬");

    const [tickRow] = await db
      .select()
      .from(tickRun)
      .where(and(eq(tickRun.saveId, f.id), eq(tickRun.slot, slot)));
    expect(tickRow).toBeDefined();
    expect(tickRow!.status).toBe("done");
    expect(tickRow!.turnFrom).toBe(1);
    expect(tickRow!.turnTo).toBe(2);

    // 1.2 撤销断言：普通玩家撤销（不带 force）被拒（rc=3，天时已过，空旬不可撤）
    state.user = { id: ownerId, role: "player" };
    const undoPlayerRes = await postUndo(
      jsonRequest(`http://local/api/saves/${f.id}/undo`, {}, crypto.randomUUID()),
      idParams(f.id),
    );
    expect(undoPlayerRes.status).toBe(200);
    const undoPlayerBody = (await undoPlayerRes.json()) as Record<string, any>;
    expect(undoPlayerBody.ok).toBe(false);
    expect(undoPlayerBody.error).toContain("空旬不可收回");

    // 管理员带 force 撤销成功
    state.user = { id: ownerId, role: "admin" };
    const undoAdminRes = await postUndo(
      jsonRequest(`http://local/api/saves/${f.id}/undo`, { force: true }, crypto.randomUUID()),
      idParams(f.id),
    );
    expect(undoAdminRes.status).toBe(200);
    const undoAdminBody = (await undoAdminRes.json()) as Record<string, any>;
    expect(undoAdminBody.ok).toBe(true);

    const dirAfterUndo = await db.transaction((tx) => loadDir(tx, f.id));
    const worldAfterUndo = JSON.parse(dirAfterUndo["world.json"]!.toString("utf8"));
    expect(worldAfterUndo.turn).toBe(1); // 回复至 turn 1
  });

  it("场景 2: AC-T05-1.4 槽名格式校验（cadence: day 下传入带 @ 槽名前置拒绝，不调子进程）", async () => {
    const f = await createSaveFixture({
      autoOverrides: { cadence: "day" },
    });
    const res = await postOrgDispatch(
      jsonRequest(
        `http://local/api/saves/${f.id}/organization/dispatch`,
        { mode: "tick", slot: "1522-01-01@早" }, // 非法带有 @
        crypto.randomUUID(),
      ),
      idParams(f.id),
    );
    // 服务层前置拦截返回 400
    expect(res.status).toBe(400);
    const body = (await res.json()) as Record<string, any>;
    expect(body.ok).toBe(false);
    expect(body.error).toContain("须为日期 YYYY-MM-DD");

    // 断言世界零改动，版本无虚增
    const [row] = await db.select().from(save).where(eq(save.id, f.id));
    expect(row!.version).toBe(1);
    const tickRows = await db.select().from(tickRun).where(eq(tickRun.saveId, f.id));
    expect(tickRows.length).toBe(0);
  });

  it("场景 3: 槽进模式（cadence: slots）合法槽推进与非法槽名白名单拒绝", async () => {
    const f = await createSaveFixture({
      autoOverrides: {
        cadence: "slots",
        tick_slots: ["早", "12:00", "19:00"],
        xun_per_tick: 1,
        skip_if_edict: 0,
      },
    });

    // 3.1 非白名单槽名拒绝
    const badRes = await postOrgDispatch(
      jsonRequest(
        `http://local/api/saves/${f.id}/organization/dispatch`,
        { mode: "tick", slot: "1522-01-01@午夜" },
        crypto.randomUUID(),
      ),
      idParams(f.id),
    );
    expect(badRes.status).toBe(400);
    const badBody = (await badRes.json()) as Record<string, any>;
    expect(badBody.ok).toBe(false);
    expect(badBody.error).toContain("须为 早/12:00/19:00 之一");

    // 3.2 白名单槽名推进成功
    const goodSlot = "1522-01-01@早";
    const goodRes = await postOrgDispatch(
      jsonRequest(
        `http://local/api/saves/${f.id}/organization/dispatch`,
        { mode: "tick", slot: goodSlot },
        crypto.randomUUID(),
      ),
      idParams(f.id),
    );
    expect(goodRes.status).toBe(200);
    const goodBody = (await goodRes.json()) as Record<string, any>;
    expect(goodBody.ok).toBe(true);
    expect(goodBody.data.persisted).toBe(true);

    const [tickRow] = await db
      .select()
      .from(tickRun)
      .where(and(eq(tickRun.saveId, f.id), eq(tickRun.slot, goodSlot)));
    expect(tickRow).toBeDefined();
    expect(tickRow!.status).toBe("done");
  });

  it("场景 4: AC-T05-1.2 因旨跳过（skip_edict）持久化、不造新备份与普通撤销可撤前一道旨意", async () => {
    const f = await createSaveFixture({
      autoOverrides: {
        cadence: "day",
        skip_if_edict: 1,
      },
    });

    // 1. 提交一道旨意（下旨：拨款）
    const edictRes = await postEdicts(
      jsonRequest(
        `http://local/api/saves/${f.id}/edicts`,
        {
          argv: ["act", "--type", "拨款", "--target", "太仆寺", "--amount", "10", "--actor", "温若兰"],
        },
        crypto.randomUUID(),
      ),
      idParams(f.id),
    );
    expect(edictRes.status).toBe(200);
    const edictBody = (await edictRes.json()) as Record<string, any>;
    expect(edictBody.ok).toBe(true);

    const [saveAfterEdict] = await db.select().from(save).where(eq(save.id, f.id));
    expect(saveAfterEdict!.version).toBe(2);
    expect(saveAfterEdict!.lastKind).toBe("act");

    // 2. 同日发起 tick 推进：命中 skip_if_edict
    const todaySlot = execFileSync("python3", ["-c", "import auto; print(auto.today())"], { encoding: "utf8" }).trim();
    const tickRes = await postOrgDispatch(
      jsonRequest(
        `http://local/api/saves/${f.id}/organization/dispatch`,
        { mode: "tick", slot: todaySlot },
        crypto.randomUUID(),
      ),
      idParams(f.id),
    );
    expect(tickRes.status).toBe(200);
    const tickBody = (await tickRes.json()) as Record<string, any>;
    expect(tickBody.ok).toBe(true);
    expect(tickBody.data.persisted).toBe(true);
    expect(tickBody.data.version).toBe(3); // 有字节变动（world.json 的 defer/woke、ticks.jsonl），版本正常递增

    // 断言回合差为 0（因旨跳过不推回合）
    const dirAfterTick = await db.transaction((tx) => loadDir(tx, f.id));
    const worldAfterTick = JSON.parse(dirAfterTick["world.json"]!.toString("utf8"));
    expect(worldAfterTick.turn).toBe(2); // 回合保持在 2

    // 断言 save.lastKind 保持 "act"（根据 world.auto.last_kind 未被改动为 tick）
    const [saveAfterTick] = await db.select().from(save).where(eq(save.id, f.id));
    expect(saveAfterTick!.lastKind).toBe("act");

    // 断言起居注行数不变（不把因旨跳过伪装成空旬）
    const logs = await db.select().from(eventLog).where(eq(eventLog.saveId, f.id));
    expect(logs.length).toBe(1); // 仅有之前下旨的一条记录
    expect(logs[0]!.kind).toBe("旨意");

    // 断言 tick_run 记录为 skip_edict
    const [tickRow] = await db
      .select()
      .from(tickRun)
      .where(and(eq(tickRun.saveId, f.id), eq(tickRun.slot, todaySlot)));
    expect(tickRow!.status).toBe("skip_edict");
    expect(tickRow!.turnFrom).toBe(2);
    expect(tickRow!.turnTo).toBe(2);

    // 3. 普通玩家执行 POST /undo（不带 force）：能够成功撤销前一道旨意！
    state.user = { id: ownerId, role: "player" };
    const undoRes = await postUndo(
      jsonRequest(`http://local/api/saves/${f.id}/undo`, {}, crypto.randomUUID()),
      idParams(f.id),
    );
    expect(undoRes.status).toBe(200);
    const undoBody = (await undoRes.json()) as Record<string, any>;
    expect(undoBody.ok).toBe(true);

    const dirAfterUndo = await db.transaction((tx) => loadDir(tx, f.id));
    const worldAfterUndo = JSON.parse(dirAfterUndo["world.json"]!.toString("utf8"));
    expect(worldAfterUndo.turn).toBe(1); // 回合恢复至 1
  });

  it("场景 5: 非推进日（every_days > 1）写回并加版本，tick_run 记录 done，回合差为 0", async () => {
    const f = await createSaveFixture({
      autoOverrides: {
        cadence: "day",
        every_days: 3, // 每 3 天一推
        skip_if_edict: 0,
      },
    });

    // 1522-01-02 的 ordinal 日期 555535 % 3 = 1（非 0），为非推进日
    const slot = "1522-01-02";
    const res = await postOrgDispatch(
      jsonRequest(
        `http://local/api/saves/${f.id}/organization/dispatch`,
        { mode: "tick", slot },
        crypto.randomUUID(),
      ),
      idParams(f.id),
    );
    expect(res.status).toBe(200);
    const body = (await res.json()) as Record<string, any>;
    expect(body.ok).toBe(true);

    // ticks.jsonl 发生变化，写入了非推进日记录，版本正常递增
    expect(body.data.persisted).toBe(true);
    expect(body.data.version).toBe(2);

    // 回合差为 0
    const dirAfter = await db.transaction((tx) => loadDir(tx, f.id));
    const worldAfter = JSON.parse(dirAfter["world.json"]!.toString("utf8"));
    expect(worldAfter.turn).toBe(1);

    // tick_run 记录为 done
    const [tickRow] = await db
      .select()
      .from(tickRun)
      .where(and(eq(tickRun.saveId, f.id), eq(tickRun.slot, slot)));
    expect(tickRow!.status).toBe("done");
  });

  it("场景 6: AC-T05-1.5 同槽重复回放零改动与版本不变（无多推、无版本虚增、不写 save_file）", async () => {
    const f = await createSaveFixture({
      autoOverrides: { cadence: "day", xun_per_tick: 1, skip_if_edict: 0 },
    });
    const slot = "1522-01-01";

    // 第一次推进成功
    const res1 = await postOrgDispatch(
      jsonRequest(
        `http://local/api/saves/${f.id}/organization/dispatch`,
        { mode: "tick", slot },
        crypto.randomUUID(),
      ),
      idParams(f.id),
    );
    expect(res1.status).toBe(200);
    const body1 = (await res1.json()) as Record<string, any>;
    expect(body1.data.persisted).toBe(true);
    expect(body1.data.version).toBe(2);

    const [saveAfterFirst] = await db.select().from(save).where(eq(save.id, f.id));
    const filesAfterFirst = await db.select().from(saveFile).where(eq(saveFile.saveId, f.id));
    const countAfterFirst = filesAfterFirst.length;

    // 第二次用新键重复请求同一已完成槽位（同槽回放）
    const res2 = await postOrgDispatch(
      jsonRequest(
        `http://local/api/saves/${f.id}/organization/dispatch`,
        { mode: "tick", slot },
        crypto.randomUUID(),
      ),
      idParams(f.id),
    );
    expect(res2.status).toBe(200);
    const body2 = (await res2.json()) as Record<string, any>;
    expect(body2.ok).toBe(true);

    // 明确断言：未重推、未写档、版本零增加
    expect(body2.data.persisted).toBe(false);
    expect(body2.data.version).toBe(2); // 版本仍为 2，无虚增！

    const [saveAfterSecond] = await db.select().from(save).where(eq(save.id, f.id));
    expect(saveAfterSecond!.version).toBe(2);

    const dirAfterSecond = await db.transaction((tx) => loadDir(tx, f.id));
    const worldAfterSecond = JSON.parse(dirAfterSecond["world.json"]!.toString("utf8"));
    expect(worldAfterSecond.turn).toBe(2); // 回合依然为 2，绝对未多推！

    const filesAfterSecond = await db.select().from(saveFile).where(eq(saveFile.saveId, f.id));
    expect(filesAfterSecond.length).toBe(countAfterFirst); // 文件数零增加
  });

  it("场景 7: 多旬推进（xun_per_tick = 3）实际推进三旬与三行起居注连续作废", async () => {
    const f = await createSaveFixture({
      autoOverrides: { cadence: "day", xun_per_tick: 3, skip_if_edict: 0 },
    });
    const slot = "1522-01-01";

    const res = await postOrgDispatch(
      jsonRequest(
        `http://local/api/saves/${f.id}/organization/dispatch`,
        { mode: "tick", slot },
        crypto.randomUUID(),
      ),
      idParams(f.id),
    );
    expect(res.status).toBe(200);
    const body = (await res.json()) as Record<string, any>;
    expect(body.ok).toBe(true);

    // 实际推进三旬
    const dirAfter = await db.transaction((tx) => loadDir(tx, f.id));
    const worldAfter = JSON.parse(dirAfter["world.json"]!.toString("utf8"));
    expect(worldAfter.turn).toBe(4); // 1 + 3 = 4

    // 产生 3 行新起居注
    const logs = await db.select().from(eventLog).where(eq(eventLog.saveId, f.id)).orderBy(eventLog.seq);
    expect(logs.length).toBe(3);

    // 撤销后 3 行全部 voided
    const undoRes = await postUndo(
      jsonRequest(`http://local/api/saves/${f.id}/undo`, { force: true }, crypto.randomUUID()),
      idParams(f.id),
    );
    expect(undoRes.status).toBe(200);

    const logsAfterUndo = await db.select().from(eventLog).where(eq(eventLog.saveId, f.id));
    expect(logsAfterUndo.every((l) => l.voided)).toBe(true);
  });

  it("场景 8: 未开启自动推进（auto: null）拒办，世界与版本不变，不写档", async () => {
    const f = await createSaveFixture({ autoOn: false });
    const res = await postOrgDispatch(
      jsonRequest(
        `http://local/api/saves/${f.id}/organization/dispatch`,
        { mode: "tick", slot: "1522-01-01" },
        crypto.randomUUID(),
      ),
      idParams(f.id),
    );
    // 引擎拒办返回 code=1
    const body = (await res.json()) as Record<string, any>;
    expect(body.ok).toBe(false);
    expect(body.error).toContain("自动推进未开");

    const [saveRow] = await db.select().from(save).where(eq(save.id, f.id));
    expect(saveRow!.version).toBe(1); // 版本零增加
  });

  it("场景 9: 媒体（portraits/）与旧备份在整套流程中原字节保全", async () => {
    const portraitPng = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x01, 0x02]);
    const oldBackup = Buffer.from(JSON.stringify({ turn: 0, date: "1521-12-21" }));

    const f = await createSaveFixture({
      autoOverrides: { cadence: "day", xun_per_tick: 1, skip_if_edict: 0 },
      extraFiles: {
        "portraits/p1.png": portraitPng,
        "backups/world-15211221000000-t0.json": oldBackup,
      },
    });

    // 运行两次不同的推进
    await postOrgDispatch(
      jsonRequest(
        `http://local/api/saves/${f.id}/organization/dispatch`,
        { mode: "tick", slot: "1522-01-01" },
        crypto.randomUUID(),
      ),
      idParams(f.id),
    );

    await postOrgDispatch(
      jsonRequest(
        `http://local/api/saves/${f.id}/organization/dispatch`,
        { mode: "tick", slot: "1522-01-02" },
        crypto.randomUUID(),
      ),
      idParams(f.id),
    );

    // 验证媒体文件与旧备份依然原字节保存在 save_file 中
    const dirAfter = await db.transaction((tx) => loadDir(tx, f.id));
    expect(dirAfter["portraits/p1.png"]).toBeDefined();
    expect(Buffer.compare(dirAfter["portraits/p1.png"]!, portraitPng)).toBe(0);
    expect(dirAfter["backups/world-15211221000000-t0.json"]).toBeDefined();
    expect(Buffer.compare(dirAfter["backups/world-15211221000000-t0.json"]!, oldBackup)).toBe(0);
  });
});
