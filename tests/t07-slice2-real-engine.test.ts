/**
 * T07 第二切片第三轮（R7 金额单位 + R8 主办人）真实引擎集成测试。
 *
 * 契约：spec/执行契约_T07第二切片_R7-R10修订_2026-11-01.md §1、§2、§5。
 *
 * 验证方式：**不 mock `@/engine-client/client.callEngine`**。
 * - PGlite 全量迁移；`python3 sim.py init` 生成真实 world；
 * - 直接 insert `governance_workflow` 的 approved 行（绕过 review/confirm 确认流程，
 *   本文件只验执行与落账），approved_payload_fp 按 jsonb 回读载荷复算（与 executor 同口径）；
 * - 调 `POST /api/saves/:id/workflow/:workflowId/execute` 走真实 submitEdict → Python 引擎 → 落库。
 *
 * 为了让「钱数」断言只取决于 pay/扣款（不被随机事件干扰），把世界里的省份税入与军费
 * 清零，并预置一个带零头的在办工程：随机「丰」按税入比例加钱（税入 0 → +0），
 * 随机「贪」只会吞该工程的款（不碰太仓）。其余随机事件不影响太仓/内帑金额。
 * 于是：拨款/查案给金额时太仓精确 −0.1 万两（引擎 r1 精度），赏赐按自身进位规则落账。
 */

import { PGlite } from "@electric-sql/pglite";
import { eq } from "drizzle-orm";
import { drizzle } from "drizzle-orm/pglite";
import { migrate } from "drizzle-orm/pglite/migrator";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({
  db: null as unknown,
  user: null as { id: string; role?: "admin" | "player" } | null,
  meta: vi.fn(),
  runTask: vi.fn(),
  hasRoute: vi.fn(async () => false),
}));

vi.mock("@/db", () => ({ getDb: () => state.db }));
vi.mock("@/auth/current-user", () => ({ getCurrentUser: async () => state.user }));
vi.mock("@/ai/meta", () => ({ fetchEngineMeta: state.meta }));
vi.mock("@/ai/runTask", () => ({
  runTask: state.runTask,
  hasRoute: state.hasRoute,
  routeAvailability: async () => "configured",
  TASK_KEYS: ["story_interpret", "parse", "report", "open_parse", "npc_chat"] as const,
}));

import * as schema from "@/db/schema";
import { appUser, eventLog, governanceWorkflow, save, saveFile } from "@/db/schema";
import { POST as postExecute } from "@/app/api/saves/[id]/workflow/[workflowId]/execute/route";
import { loadFiles, writeDir } from "@/engine-client/dir";
import { payloadFingerprint } from "@/lib/api";
import { buildExecutablePayload } from "@/lib/workflow/payload";

const client = new PGlite();
const db = drizzle(client, { schema });

let ownerId = "";
let baseWorld: Record<string, any>;

beforeAll(async () => {
  state.db = db;
  await migrate(db, { migrationsFolder: "drizzle" });
  const [user] = await db
    .insert(appUser)
    .values({ email: "t07-r78@test.invalid", role: "admin" })
    .returning();
  ownerId = user!.id;
  state.user = { id: ownerId, role: "admin" };
  state.meta.mockResolvedValue({ rosterFacs: {}, rosterDefaults: {}, cfgSpec: [] });

  // 真实引擎 init：不手写 world.json，保证与线上同源。
  const dir = mkdtempSync(path.join(tmpdir(), "xchao-t07-r78-"));
  try {
    const file = path.join(dir, "world.json");
    execFileSync("python3", ["sim.py", "--world", file, "init", "--force"]);
    baseWorld = JSON.parse(readFileSync(file, "utf8")) as Record<string, any>;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}, 30_000);

afterAll(async () => {
  await client.close();
});

// ── 夹具 ────────────────────────────────────────────────────────────────

/** 确定性钱数世界：税入 0、军费 0、预置带零头的在办工程（吸收随机「贪」）。 */
function controlledWorld(): Record<string, any> {
  const world = JSON.parse(JSON.stringify(baseWorld)) as Record<string, any>;
  for (const name of Object.keys(world.prov)) world.prov[name].tax = 0.0;
  for (const key of Object.keys(world.army)) world.army[key] = 0.0;
  world.active.push({
    id: "E90",
    t: "旧工程",
    k: "project",
    due: 50,
    p: 0,
    r: 0,
    cost: 10,
    fund: 5,
    src: "旨意",
  });
  return world;
}

async function createSaveFixture(): Promise<string> {
  const [row] = await db
    .insert(save)
    .values({ userId: ownerId, name: "T07-R7R8 测试档", rulesVersion: "v1.2-s0-a2f4c0c", version: 1 })
    .returning();
  const saveId = row!.id;
  const world = controlledWorld();
  await db.transaction((tx) =>
    writeDir(tx, saveId, {
      "world.json": Buffer.from(JSON.stringify(world, null, 2), "utf8"),
      "log.md": Buffer.from("# 起居注\n\n- R0 嘉靖元年正月上旬｜新局开启\n", "utf8"),
    }),
  );
  return saveId;
}

/** 用构建器生成 argv/actionPayload；构建失败直接抛错（测试夹具必须合法）。 */
function buildFor(proposal: Record<string, unknown>): {
  argv: string[];
  actionPayload: Record<string, unknown>;
} {
  const built = buildExecutablePayload(
    { summary: "真实引擎落账测试摘要", target: null, details: "拟办细节" },
    proposal,
  );
  if (!built.ok) throw new Error(`${built.errorCode}: ${built.message}`);
  return { argv: built.preview.argv!, actionPayload: built.actionPayload };
}

/**
 * 直接插入已批准的治理工作流（绕过 review/confirm）。
 *
 * approved_payload_fp 必须用 **jsonb 回读后的载荷**复算：executor 也是从库里回读载荷
 * 复算指纹（jsonb 会重排对象键序），用 JS 字面量算会误判不符。
 */
async function insertApprovedWorkflow(
  saveId: string,
  actionPayload: Record<string, unknown>,
): Promise<{ workflowId: string; revision: number }> {
  const oracleText = "真实引擎落账测试口谕";
  const [inserted] = await db
    .insert(governanceWorkflow)
    .values({
      saveId,
      userId: ownerId,
      sourceType: "chat",
      title: "R7/R8 真实引擎落账",
      oracleText,
      actionPayload,
      status: "approved",
      revision: 2,
      approvedBy: "emperor",
      approvedOrgRevision: 0,
    })
    .returning();
  const workflowId = inserted!.id;
  const [stored] = await db
    .select()
    .from(governanceWorkflow)
    .where(eq(governanceWorkflow.id, workflowId));
  const fp = payloadFingerprint({
    oracleText: stored!.oracleText,
    actionPayload: stored!.actionPayload,
  });
  await db
    .update(governanceWorkflow)
    .set({ approvedPayloadFp: fp })
    .where(eq(governanceWorkflow.id, workflowId));
  return { workflowId, revision: inserted!.revision };
}

function jsonRequest(url: string, body: unknown, key: string): Request {
  return new Request(url, {
    method: "POST",
    headers: { "content-type": "application/json", "idempotency-key": key },
    body: JSON.stringify(body),
  });
}

function idParams(id: string, workflowId: string) {
  return { params: Promise.resolve({ id, workflowId }) };
}

async function executeWorkflow(saveId: string, workflowId: string, revision: number) {
  return postExecute(
    jsonRequest(
      `http://local/api/saves/${saveId}/workflow/${workflowId}/execute`,
      { expectedRevision: revision },
      crypto.randomUUID(),
    ),
    idParams(saveId, workflowId),
  );
}

async function loadWorld(saveId: string): Promise<Record<string, any>> {
  const files = await db.transaction((tx) => loadFiles(tx, saveId, ["world.json"]));
  return JSON.parse(files["world.json"]!.toString("utf8")) as Record<string, any>;
}

async function loadLog(saveId: string): Promise<string> {
  const files = await db.transaction((tx) => loadFiles(tx, saveId, ["log.md"]));
  return files["log.md"]!.toString("utf8");
}

async function loadSaveVersion(saveId: string): Promise<number> {
  const [row] = await db.select().from(save).where(eq(save.id, saveId));
  return row!.version;
}

async function loadEventLogs(saveId: string) {
  return db.select().from(eventLog).where(eq(eventLog.saveId, saveId));
}

function lastLogLine(log: string): string {
  return log.split("\n").map((l) => l.trim()).filter(Boolean).at(-1) ?? "";
}

/** 世界/存档/台账全量快照（用于「persisted=false 路径零写」断言）。 */
async function snapshot(saveId: string) {
  const [saveRow] = await db.select().from(save).where(eq(save.id, saveId));
  const files = await db.select().from(saveFile).where(eq(saveFile.saveId, saveId));
  const logs = await loadEventLogs(saveId);
  const [workflow] = await db
    .select()
    .from(governanceWorkflow)
    .where(eq(governanceWorkflow.saveId, saveId));
  return {
    version: saveRow!.version,
    lastKind: saveRow!.lastKind,
    files: files
      .map((f) => ({ path: f.path, sha256: f.sha256, updatedAt: f.updatedAt.getTime() }))
      .sort((a, b) => a.path.localeCompare(b.path)),
    logCount: logs.length,
    workflow: {
      status: workflow!.status,
      revision: workflow!.revision,
      executedVersion: workflow!.executedVersion,
      executedLedgerKey: workflow!.executedLedgerKey,
      approvedPayloadFp: workflow!.approvedPayloadFp,
    },
  };
}

// ── 场景 ────────────────────────────────────────────────────────────────

describe("R7/R8 真实引擎落账（PGlite + 真实 python3 sim.py，不 mock callEngine）", () => {
  it("场景 1：拨款 1000 两（proposal 两）→ 引擎 --amount 0.1 万两，太仓精确 −0.1，version+1 且写 executedVersion", async () => {
    const saveId = await createSaveFixture();
    const beforeWorld = await loadWorld(saveId);
    const beforeVersion = await loadSaveVersion(saveId);

    const built = buildFor({
      kind: "edict_act",
      type: "拨款",
      target: "河工",
      amount: "1000",
      amount_unit: "两",
      actor: "沈清漪",
      note: "拨银一千两",
    });
    expect(built.argv).toEqual([
      "act",
      "--type",
      "拨款",
      "--target",
      "河工",
      "--amount",
      "0.1",
      "--actor",
      "沈清漪",
    ]);

    const { workflowId, revision } = await insertApprovedWorkflow(saveId, built.actionPayload);
    const res = await executeWorkflow(saveId, workflowId, revision);
    expect(res.status).toBe(200);
    const body = (await res.json()) as any;
    expect(body.ok).toBe(true);
    expect(body.data.execution.persisted).toBe(true);
    expect(body.data.workflow.executedVersion).toBe(beforeVersion + 1);

    const afterWorld = await loadWorld(saveId);
    expect(await loadSaveVersion(saveId)).toBe(beforeVersion + 1);
    expect(afterWorld.turn).toBe(beforeWorld.turn + 1);
    // 玩家输入 1000 两 = 引擎 0.1 万两：太仓精确 −0.1（r1 精度，允许 1e-6）
    expect(afterWorld.tc).toBeCloseTo(beforeWorld.tc - 0.1, 6);
    expect(afterWorld.nt).toBe(beforeWorld.nt);

    const logLine = lastLogLine(await loadLog(saveId));
    expect(logLine).toContain("0.1万两");
    expect(logLine).toContain("沈清漪");
    expect(logLine).not.toContain("1000万两");

    const logs = await loadEventLogs(saveId);
    expect(logs).toHaveLength(1);
    expect(logs[0]!.kind).toBe("旨意");
    expect(logs[0]!.actor).toBe("沈清漪");
    expect((logs[0]!.res as any)["变化"]["太仓"]).toContain("-0.1");
  });

  it("场景 2：赏赐 50 两（proposal 两）→ 引擎 0.005 万两；内帑不立即扣、零头记 0.005，无 50 万两扩大", async () => {
    const saveId = await createSaveFixture();
    const beforeWorld = await loadWorld(saveId);

    const built = buildFor({
      kind: "edict_act",
      type: "赏赐",
      target: "沈清漪",
      amount: "50",
      amount_unit: "两",
      actor: null,
      note: "赏沈清漪银五十两",
    });
    expect(built.argv).toEqual(["act", "--type", "赏赐", "--target", "沈清漪", "--amount", "0.005"]);
    expect(built.argv).not.toContain("--actor");

    const { workflowId, revision } = await insertApprovedWorkflow(saveId, built.actionPayload);
    const res = await executeWorkflow(saveId, workflowId, revision);
    expect(res.status).toBe(200);
    const body = (await res.json()) as any;
    expect(body.ok).toBe(true);
    expect(body.data.execution.persisted).toBe(true);

    const afterWorld = await loadWorld(saveId);
    expect(await loadSaveVersion(saveId)).toBe(body.data.execution.version);
    // 不足一钱：内帑不立即扣，零头记入 shang.frac["银:内帑"] = 0.005
    expect(afterWorld.nt).toBe(beforeWorld.nt);
    expect(afterWorld.nt).toBe(150);
    expect(afterWorld.shang.frac["银:内帑"]).toBeCloseTo(0.005, 9);
    // 绝无 50 万两 / 500000 的错误扩大
    expect(afterWorld.nt).not.toBe(beforeWorld.nt - 50);
    expect(afterWorld.shang.frac["银:内帑"]).toBeLessThan(1);

    const logLine = lastLogLine(await loadLog(saveId));
    expect(logLine).toContain("0.005万两");
    expect(logLine).not.toContain("50万两");
    expect(logLine).toContain("苏婉诗"); // 缺省主办由引擎按出处默认（内帑→管内帑者）

    // 引擎自己的账与注：实扣 0、未扣零头 0.005
    const logs = await loadEventLogs(saveId);
    expect(logs).toHaveLength(1);
    expect((logs[0]!.res as any)["主办"]).toBe("苏婉诗");
    expect(((logs[0]!.res as any)["注"] as string[]).join("")).toContain("未扣零头 0.005");
  });

  it("场景 3：赏赐 1000 两（两）→ 引擎 0.1 万两，内帑精确 −0.1", async () => {
    const saveId = await createSaveFixture();
    const beforeWorld = await loadWorld(saveId);

    const built = buildFor({
      kind: "edict_act",
      type: "赏赐",
      target: "沈清漪",
      amount: "1000",
      amount_unit: "两",
      actor: "温若兰",
    });
    expect(built.argv).toEqual([
      "act",
      "--type",
      "赏赐",
      "--target",
      "沈清漪",
      "--amount",
      "0.1",
      "--actor",
      "温若兰",
    ]);

    const { workflowId, revision } = await insertApprovedWorkflow(saveId, built.actionPayload);
    const res = await executeWorkflow(saveId, workflowId, revision);
    expect(res.status).toBe(200);
    expect(((await res.json()) as any).data.execution.persisted).toBe(true);

    const afterWorld = await loadWorld(saveId);
    expect(afterWorld.nt).toBeCloseTo(beforeWorld.nt - 0.1, 6);
    expect(afterWorld.nt).toBeCloseTo(149.9, 6);
    const logLine = lastLogLine(await loadLog(saveId));
    expect(logLine).toContain("0.1万两");
    expect(logLine).toContain("温若兰");
    const logs = await loadEventLogs(saveId);
    expect((logs[0]!.res as any)["变化"]["内帑"]).toContain("-0.1");
  });

  it("场景 4：赏赐 1 万两（proposal 单位万两）→ 引擎 --amount 1，内帑精确 −1", async () => {
    const saveId = await createSaveFixture();
    const beforeWorld = await loadWorld(saveId);

    const built = buildFor({
      kind: "edict_act",
      type: "赏赐",
      target: "沈清漪",
      amount: "1",
      amount_unit: "万两",
      actor: "温若兰",
    });
    expect(built.argv).toEqual([
      "act",
      "--type",
      "赏赐",
      "--target",
      "沈清漪",
      "--amount",
      "1",
      "--actor",
      "温若兰",
    ]);

    const { workflowId, revision } = await insertApprovedWorkflow(saveId, built.actionPayload);
    const res = await executeWorkflow(saveId, workflowId, revision);
    expect(res.status).toBe(200);
    expect(((await res.json()) as any).data.execution.persisted).toBe(true);

    const afterWorld = await loadWorld(saveId);
    expect(afterWorld.nt).toBeCloseTo(beforeWorld.nt - 1, 6);
    expect(afterWorld.nt).toBeCloseTo(149, 6);
    expect(lastLogLine(await loadLog(saveId))).toContain("1万两");
    const logs = await loadEventLogs(saveId);
    expect((logs[0]!.res as any)["变化"]["内帑"]).toContain("-1");
  });

  it("场景 5：查案（actor 必填）真实引擎成功；给 1000 两时太仓 −0.1", async () => {
    const saveId = await createSaveFixture();
    const beforeWorld = await loadWorld(saveId);
    const beforeVersion = await loadSaveVersion(saveId);

    const built = buildFor({
      kind: "edict_act",
      type: "查案",
      target: "贪墨案",
      amount: "1000",
      amount_unit: "两",
      actor: "温若兰",
    });
    expect(built.argv).toEqual([
      "act",
      "--type",
      "查案",
      "--target",
      "贪墨案",
      "--amount",
      "0.1",
      "--actor",
      "温若兰",
    ]);

    const { workflowId, revision } = await insertApprovedWorkflow(saveId, built.actionPayload);
    const res = await executeWorkflow(saveId, workflowId, revision);
    expect(res.status).toBe(200);
    const body = (await res.json()) as any;
    expect(body.ok).toBe(true);
    expect(body.data.execution.persisted).toBe(true);
    expect(body.data.workflow.executedVersion).toBe(beforeVersion + 1);

    const afterWorld = await loadWorld(saveId);
    expect(await loadSaveVersion(saveId)).toBe(beforeVersion + 1);
    expect(afterWorld.tc).toBeCloseTo(beforeWorld.tc - 0.1, 6);
    const logLine = lastLogLine(await loadLog(saveId));
    expect(logLine).toContain("0.1万两");
    expect(logLine).toContain("温若兰");
    const logs = await loadEventLogs(saveId);
    expect(logs[0]!.actor).toBe("温若兰");
    expect((logs[0]!.res as any)["变化"]["太仓"]).toContain("-0.1");
  });

  it("场景 5b：查案 amount 可省（actor 仍必填）→ 真实引擎成功、无 --amount", async () => {
    const saveId = await createSaveFixture();
    const built = buildFor({
      kind: "edict_act",
      type: "查案",
      target: "贪墨案",
      actor: "温若兰",
    });
    expect(built.argv).toEqual(["act", "--type", "查案", "--target", "贪墨案", "--actor", "温若兰"]);

    const { workflowId, revision } = await insertApprovedWorkflow(saveId, built.actionPayload);
    const res = await executeWorkflow(saveId, workflowId, revision);
    expect(res.status).toBe(200);
    expect(((await res.json()) as any).data.execution.persisted).toBe(true);
    expect(lastLogLine(await loadLog(saveId))).toContain("查案");
  });

  it("场景 6：缺 --actor 的直接 argv approved 行 → execute 409 且 persisted=false 路径零写", async () => {
    const saveId = await createSaveFixture();
    // 直接构造缺 --actor 的 argv（模拟旧数据/绕过构建器的行）；批准快照按库内载荷复算。
    const actionPayload = {
      summary: "旧式拨款，缺主办",
      argv: ["act", "--type", "拨款", "--target", "河工", "--amount", "0.1"],
      note: "缺主办人",
    };
    const { workflowId, revision } = await insertApprovedWorkflow(saveId, actionPayload);
    const before = await snapshot(saveId);

    const res = await executeWorkflow(saveId, workflowId, revision);
    expect(res.status).toBe(409);
    const body = (await res.json()) as any;
    expect(body.ok).toBe(false);
    expect(body.code).not.toBe(0);
    expect(body.data.errorCode).toBe("EXECUTION_NOT_PERSISTED");

    const after = await snapshot(saveId);
    expect(after.version).toBe(before.version);
    expect(after.lastKind).toBe(before.lastKind);
    expect(after.logCount).toBe(before.logCount);
    expect(after.files).toEqual(before.files);
    // 工作流仍为 approved、未执行、批准快照原样保留（失败路径零写）
    expect(after.workflow).toEqual(before.workflow);
    expect(after.workflow.status).toBe("approved");
    expect(after.workflow.executedVersion).toBeNull();
    expect(after.workflow.approvedPayloadFp).not.toBeNull();
  });
});
