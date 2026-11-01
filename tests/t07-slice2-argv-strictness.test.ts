/**
 * T07 第二切片第四轮 R11：act argv 严格解析（重复旗标不得 last-wins / first-wins）。
 *
 * 背景：真实 Python argparse 对重复旗标取**最后一个**；网页端原先 `flagValue` 取**第一个**。
 * `act --type 拨款 --target 工部 --amount 0.1 --amount 0.05 --actor 张三`
 * 会被预览/确认成 0.1 万两，真实引擎却按 0.05 万两执行；重复 type/target/actor
 * 同样让确认内容与实际执行不一致，并可绕过 R7 精度 / R8 主办人门禁。
 *
 * 本文件覆盖：
 * 1. `parseActArgvStrict` 纯函数：合法多旗标（`--flag value` / `--flag=value` 混用、
 *    `--text` 一次）→ canonical；任何旗标重复、缺值、空值、位置参数、`--`、短选项、
 *    缩写、未知旗标、`--text=...` 一律拒绝；
 * 2. `buildExecutablePayload` 既有 argv 路径：重复/畸形 argv → `PAYLOAD_INVALID`
 *    （错误消息统一为「可执行命令校验未通过：…」），合法 `=` 写法被归一化为 canonical；
 * 3. 入口负例（PGlite + 迁移 + 路由）：PATCH 直接写重复 argv 后，preview / confirm /
 *    approve 全部 400 且状态、revision、批准快照、世界/存档零写；直接 DB 插 approved
 *    重复 argv 行 execute 400，callEngine 未调用，save.version/save_file/event_log/
 *    executed_version/world 全部零写；
 * 4. 正例：proposal 构建 → 预览 → 确认 → 批准 → 执行仍按 R7/R8 正确（canonical argv）。
 */

import { PGlite } from "@electric-sql/pglite";
import { eq } from "drizzle-orm";
import { drizzle, type PgliteDatabase } from "drizzle-orm/pglite";
import { migrate } from "drizzle-orm/pglite/migrator";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({
  db: null as unknown,
  userId: "",
  userRole: "player" as "admin" | "player",
  runTask: vi.fn(),
  routeAvailability: vi.fn(),
  callEngine: vi.fn(),
  fetchEngineMeta: vi.fn(),
}));

vi.mock("@/db", () => ({ getDb: () => state.db }));
vi.mock("@/lib/api", async (original) => ({
  ...(await original<typeof import("@/lib/api")>()),
  apiUser: async () => ({ user: { id: state.userId, role: state.userRole } }),
}));
vi.mock("@/ai/meta", () => ({
  fetchEngineMeta: state.fetchEngineMeta,
}));
vi.mock("@/ai/runTask", () => ({
  runTask: state.runTask,
  routeAvailability: state.routeAvailability,
  TASK_KEYS: ["story_interpret", "parse", "report", "open_parse", "npc_chat"] as const,
}));
vi.mock("@/engine-client/client", async (original) => ({
  ...(await original<typeof import("@/engine-client/client")>()),
  callEngine: state.callEngine,
}));

import { PATCH as patchDraft } from "@/app/api/saves/[id]/workflow/[workflowId]/draft/route";
import { POST as postPayload } from "@/app/api/saves/[id]/workflow/[workflowId]/payload/route";
import { POST as postConfirm } from "@/app/api/saves/[id]/workflow/[workflowId]/payload/confirm/route";
import { POST as postReview } from "@/app/api/saves/[id]/workflow/[workflowId]/review/route";
import { POST as postExecute } from "@/app/api/saves/[id]/workflow/[workflowId]/execute/route";
import * as schema from "@/db/schema";
import { appUser, eventLog, governanceWorkflow, save, saveFile } from "@/db/schema";
import { parseActArgvStrict } from "@/engine-client/argv-whitelist";
import { loadFiles, writeDir } from "@/engine-client/dir";
import { PlayerFacingError } from "@/lib/api-error";
import { payloadFingerprint } from "@/lib/api";
import { buildExecutablePayload } from "@/lib/workflow/payload";

const clients: PGlite[] = [];
afterEach(async () => {
  for (const client of clients.splice(0)) await client.close();
});

// ── 测试夹具与工具 ──────────────────────────────────────────────────────

let db: PgliteDatabase<typeof schema>;
let userId = "";
let saveId = "";

function jsonRequest(url: string, body: unknown, key?: string): Request {
  return new Request(url, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      ...(key ? { "idempotency-key": key } : {}),
    },
    body: JSON.stringify(body),
  });
}

function patchRequest(url: string, body: unknown, key?: string): Request {
  return new Request(url, {
    method: "PATCH",
    headers: {
      "content-type": "application/json",
      ...(key ? { "idempotency-key": key } : {}),
    },
    body: JSON.stringify(body),
  });
}

function plainPostRequest(url: string, body: unknown): Request {
  return new Request(url, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
}

function idParams(id: string, workflowId = ""): { params: Promise<{ id: string; workflowId: string }> } {
  return { params: Promise.resolve({ id, workflowId }) };
}

function mockFiles(files: Record<string, string | object>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(files)) {
    const str = typeof v === "string" ? v : JSON.stringify(v);
    out[k] = Buffer.from(str, "utf8").toString("base64");
  }
  return out;
}

/** 单存档夹具：一个玩家、一份带 world.json/log.md 的存档。 */
async function createFixture(): Promise<void> {
  const [user] = await db
    .insert(appUser)
    .values({ email: `r11-${crypto.randomUUID()}@test.invalid`, role: "player" })
    .returning();
  userId = user!.id;

  const [row] = await db
    .insert(save)
    .values({ userId, name: "R11 严格 argv 测试档", rulesVersion: "v1.2-s0-a2f4c0c", version: 1 })
    .returning();
  saveId = row!.id;

  const initialWorld = { turn: 0, date: "嘉靖元年正月上旬", seed: 42, tc: 400, nt: 150 };
  await db.transaction((tx) =>
    writeDir(tx, saveId, {
      "world.json": Buffer.from(JSON.stringify(initialWorld, null, 2), "utf8"),
      "log.md": Buffer.from("# 起居注\n\n- R0 嘉靖元年正月上旬｜新局开启\n", "utf8"),
    }),
  );
}

/** 取单条工作流行（按 id）。 */
async function getWorkflow(workflowId: string) {
  const [row] = await db.select().from(governanceWorkflow).where(eq(governanceWorkflow.id, workflowId));
  return row!;
}

/** 工作流「零改动」快照：状态 / revision / 三项批准快照 / 载荷 / 执行戳。 */
function workflowSnapshotOf(row: Awaited<ReturnType<typeof getWorkflow>>) {
  return {
    status: row.status,
    revision: row.revision,
    approvedPayloadFp: row.approvedPayloadFp,
    approvedOrgRevision: row.approvedOrgRevision,
    approvedBy: row.approvedBy,
    executedVersion: row.executedVersion,
    executedLedgerKey: row.executedLedgerKey,
    actionPayload: row.actionPayload,
  };
}

/** 世界/存档/台账全量快照（用于「零写」断言）。 */
async function saveSnapshot() {
  const [saveRow] = await db.select().from(save).where(eq(save.id, saveId));
  const files = await db.select().from(saveFile).where(eq(saveFile.saveId, saveId));
  const logs = await db.select().from(eventLog).where(eq(eventLog.saveId, saveId));
  const worldFiles = await db.transaction((tx) => loadFiles(tx, saveId, ["world.json", "log.md"]));
  return {
    version: saveRow!.version,
    lastKind: saveRow!.lastKind,
    files: files
      .map((f) => ({ path: f.path, sha256: f.sha256, updatedAt: f.updatedAt.getTime() }))
      .sort((a, b) => a.path.localeCompare(b.path)),
    logCount: logs.length,
    world: worldFiles["world.json"]?.toString("utf8") ?? null,
    log: worldFiles["log.md"]?.toString("utf8") ?? null,
  };
}

function expectSaveUnchanged(
  before: Awaited<ReturnType<typeof saveSnapshot>>,
  after: Awaited<ReturnType<typeof saveSnapshot>>,
): void {
  expect(after.version).toBe(before.version);
  expect(after.lastKind).toBe(before.lastKind);
  expect(after.files).toEqual(before.files);
  expect(after.logCount).toBe(before.logCount);
  expect(after.world).toBe(before.world);
  expect(after.log).toBe(before.log);
}

/** 插一条 draft 工作流（revision 1），供 PATCH 直接写 actionPayload。 */
async function insertDraftWorkflow(): Promise<string> {
  const [row] = await db
    .insert(governanceWorkflow)
    .values({
      saveId,
      userId,
      sourceType: "chat",
      title: "R11 入口负例",
      oracleText: "着拨款工部银",
      actionPayload: { summary: "只有摘要", target: null, details: "无参数" },
      status: "draft",
      revision: 1,
    })
    .returning();
  return row!.id;
}

/** 插一条 approved 工作流（绕过 review/confirm），指纹按 jsonb 回读载荷复算（与 executor 同口径）。 */
async function insertApprovedWorkflow(actionPayload: Record<string, unknown>): Promise<string> {
  const oracleText = "R11 已批准旨意口谕";
  const [inserted] = await db
    .insert(governanceWorkflow)
    .values({
      saveId,
      userId,
      sourceType: "chat",
      title: "R11 已批准重复 argv",
      oracleText,
      actionPayload,
      status: "approved",
      revision: 2,
      approvedBy: "emperor",
      approvedOrgRevision: 0,
    })
    .returning();
  const workflowId = inserted!.id;
  const [stored] = await db.select().from(governanceWorkflow).where(eq(governanceWorkflow.id, workflowId));
  await db
    .update(governanceWorkflow)
    .set({
      approvedPayloadFp: payloadFingerprint({
        oracleText: stored!.oracleText,
        actionPayload: stored!.actionPayload,
      }),
    })
    .where(eq(governanceWorkflow.id, workflowId));
  return workflowId;
}

// ── 一、parseActArgvStrict 纯函数 ───────────────────────────────────────

describe("R11 · parseActArgvStrict 纯函数", () => {
  it("合法的多旗标（--flag value 与 --flag=value 混用、--text 一次）→ canonical argv + values + text", () => {
    const parsed = parseActArgvStrict([
      "act",
      "--type=拨款",
      "--target",
      "工部",
      "--amount=0.1",
      "--actor",
      "温若兰",
      "--text",
    ]);
    expect(parsed.argv).toEqual([
      "act",
      "--type",
      "拨款",
      "--target",
      "工部",
      "--amount",
      "0.1",
      "--actor",
      "温若兰",
      "--text",
    ]);
    expect(parsed.values.get("--type")).toBe("拨款");
    expect(parsed.values.get("--target")).toBe("工部");
    expect(parsed.values.get("--amount")).toBe("0.1");
    expect(parsed.values.get("--actor")).toBe("温若兰");
    expect(parsed.values.has("--text")).toBe(false);
    expect(parsed.text).toBe(true);
  });

  it("保留原旗标顺序；canonical argv 再解析幂等", () => {
    const input = [
      "act",
      "--amount=0.05",
      "--actor",
      "张三",
      "--type",
      "赏赐",
      "--target=沈清漪",
    ];
    const parsed = parseActArgvStrict(input);
    expect(parsed.argv).toEqual([
      "act",
      "--amount",
      "0.05",
      "--actor",
      "张三",
      "--type",
      "赏赐",
      "--target",
      "沈清漪",
    ]);
    const again = parseActArgvStrict(parsed.argv);
    expect(again.argv).toEqual(parsed.argv);
    expect(again.values).toEqual(parsed.values);
    expect(again.text).toBe(parsed.text);
  });

  it("不带 --text 时 text 为 false，values 不含 --text", () => {
    const parsed = parseActArgvStrict(["act", "--type", "查案", "--target", "贪墨案", "--actor", "温若兰"]);
    expect(parsed.text).toBe(false);
    expect(parsed.values.has("--text")).toBe(false);
  });

  const DUPLICATE_CASES: Array<{ name: string; argv: string[]; keyword: RegExp }> = [
    {
      name: "重复 --amount（--flag value 两次）",
      argv: ["act", "--type", "拨款", "--target", "工部", "--amount", "0.1", "--amount", "0.05", "--actor", "温若兰"],
      keyword: /重复出现/,
    },
    {
      name: "重复 --amount（= 写法在前、value 写法在后）",
      argv: ["act", "--type", "拨款", "--target", "工部", "--amount=0.1", "--amount", "0.05", "--actor", "温若兰"],
      keyword: /重复出现/,
    },
    {
      name: "重复 --amount（value 写法在前、= 写法在后）",
      argv: ["act", "--type", "拨款", "--target", "工部", "--amount", "0.1", "--amount=0.05", "--actor", "温若兰"],
      keyword: /重复出现/,
    },
    {
      name: "重复 --amount（同值重复）",
      argv: ["act", "--type", "拨款", "--target", "工部", "--amount", "0.1", "--amount", "0.1", "--actor", "温若兰"],
      keyword: /重复出现/,
    },
    {
      name: "重复 --type",
      argv: ["act", "--type", "拨款", "--type", "赏赐", "--target", "工部", "--amount", "0.1", "--actor", "温若兰"],
      keyword: /重复出现/,
    },
    {
      name: "重复 --target",
      argv: ["act", "--type", "拨款", "--target", "工部", "--target", "户部", "--amount", "0.1", "--actor", "温若兰"],
      keyword: /重复出现/,
    },
    {
      name: "重复 --actor",
      argv: ["act", "--type", "拨款", "--target", "工部", "--amount", "0.1", "--actor", "张三", "--actor", "李四"],
      keyword: /重复出现/,
    },
    {
      name: "重复 --text",
      argv: ["act", "--type", "拨款", "--target", "工部", "--amount", "0.1", "--actor", "温若兰", "--text", "--text"],
      keyword: /重复出现/,
    },
  ];

  for (const c of DUPLICATE_CASES) {
    it(`${c.name} → PlayerFacingError（绝不 last-wins / first-wins）`, () => {
      expect(() => parseActArgvStrict(c.argv)).toThrow(PlayerFacingError);
      expect(() => parseActArgvStrict(c.argv)).toThrow(c.keyword);
    });
  }

  const MALFORMED_CASES: Array<{ name: string; argv: string[]; keyword?: RegExp }> = [
    { name: "缺值（结尾）", argv: ["act", "--type", "拨款", "--target"], keyword: /缺少值/ },
    {
      name: "缺值（后接 --flag）",
      argv: ["act", "--type", "拨款", "--target", "--amount", "0.1", "--actor", "温若兰"],
      keyword: /缺少值/,
    },
    {
      name: "缺值（后接短选项）",
      argv: ["act", "--type", "拨款", "--target", "-x"],
      keyword: /缺少值/,
    },
    {
      name: "缺值（后接 --）",
      argv: ["act", "--type", "拨款", "--target", "--"],
      // 先走既有白名单校验（"--" 不是允许的 act 旗标），照样拒绝。
    },
    {
      name: "= 空值",
      argv: ["act", "--type", "拨款", "--target", "工部", "--amount=", "--actor", "温若兰"],
      keyword: /值为空/,
    },
    { name: "--text=1（store_true 不接受值）", argv: ["act", "--type", "拨款", "--target", "工部", "--amount", "0.1", "--actor", "温若兰", "--text=1"], keyword: /不接受值/ },
    {
      name: "裸位置参数",
      argv: ["act", "--type", "拨款", "--target", "工部", "--amount", "0.1", "--actor", "温若兰", "多余"],
      keyword: /位置参数/,
    },
    {
      name: "短选项",
      argv: ["act", "--type", "拨款", "--target", "工部", "--amount", "0.1", "--actor", "温若兰", "-x"],
      keyword: /短选项/,
    },
    {
      name: "单个 -",
      argv: ["act", "--type", "拨款", "--target", "工部", "--amount", "0.1", "--actor", "温若兰", "-"],
      keyword: /短选项/,
    },
    {
      name: "未知旗标",
      argv: ["act", "--type", "拨款", "--target", "工部", "--amount", "0.1", "--actor", "温若兰", "--bogus", "x"],
    },
    {
      name: "argparse 缩写（--tar）",
      argv: ["act", "--type", "拨款", "--tar", "工部", "--amount", "0.1", "--actor", "温若兰"],
    },
    { name: "-- 分隔符", argv: ["act", "--", "--type", "拨款"] },
  ];

  for (const c of MALFORMED_CASES) {
    it(`${c.name} → 拒绝`, () => {
      expect(() => parseActArgvStrict(c.argv)).toThrow(PlayerFacingError);
      if (c.keyword) expect(() => parseActArgvStrict(c.argv)).toThrow(c.keyword);
    });
  }
});

// ── 二、buildExecutablePayload 既有 argv 路径 ───────────────────────────

describe("R11 · buildExecutablePayload 既有 argv 严格校验", () => {
  const DUPLICATE_ARGV: Array<{ name: string; argv: string[] }> = [
    {
      name: "重复 --amount（会预览 0.1、真实执行 0.05）",
      argv: ["act", "--type", "拨款", "--target", "工部", "--amount", "0.1", "--amount", "0.05", "--actor", "温若兰"],
    },
    {
      name: "重复 --amount（= 混用）",
      argv: ["act", "--type", "拨款", "--target", "工部", "--amount=0.1", "--amount=0.05", "--actor", "温若兰"],
    },
    {
      name: "重复 --type",
      argv: ["act", "--type", "赏赐", "--type", "拨款", "--target", "工部", "--amount", "0.1", "--actor", "温若兰"],
    },
    {
      name: "重复 --target",
      argv: ["act", "--type", "拨款", "--target", "工部", "--target", "户部", "--amount", "0.1", "--actor", "温若兰"],
    },
    {
      name: "重复 --actor",
      argv: ["act", "--type", "拨款", "--target", "工部", "--amount", "0.1", "--actor", "张三", "--actor", "李四"],
    },
    {
      name: "重复 --text",
      argv: ["act", "--type", "赏赐", "--target", "边军", "--amount", "0.1", "--text", "--text"],
    },
  ];

  for (const c of DUPLICATE_ARGV) {
    it(`${c.name} → PAYLOAD_INVALID，统一包装为「可执行命令校验未通过：…」`, () => {
      const res = buildExecutablePayload({ summary: "旧载荷", argv: c.argv });
      if (res.ok) throw new Error("重复旗标的既有 argv 不得被接受");
      expect(res.errorCode).toBe("PAYLOAD_INVALID");
      expect(res.message.startsWith("可执行命令校验未通过：")).toBe(true);
      expect(res.message).toMatch(/重复出现/);
    });
  }

  it("畸形既有 argv（缺值 / --text=1 / 位置参数）→ PAYLOAD_INVALID", () => {
    const cases = [
      ["act", "--type", "拨款", "--target"],
      ["act", "--type", "拨款", "--target", "工部", "--amount", "0.1", "--actor", "温若兰", "--text=1"],
      ["act", "--type", "拨款", "--target", "工部", "--amount", "0.1", "--actor", "温若兰", "多余"],
    ];
    for (const argv of cases) {
      const res = buildExecutablePayload({ argv });
      if (res.ok) throw new Error(`畸形 argv 不得被接受：${JSON.stringify(argv)}`);
      expect(res.errorCode).toBe("PAYLOAD_INVALID");
      expect(res.message.startsWith("可执行命令校验未通过：")).toBe(true);
    }
  });

  it("合法 = 写法既有 argv 被归一化为 canonical，金额取唯一值", () => {
    const res = buildExecutablePayload({
      summary: "旧载荷",
      argv: ["act", "--type=赏赐", "--target=边军", "--amount=1000"],
    });
    if (!res.ok) throw new Error(res.message);
    expect(res.preview.argv).toEqual(["act", "--type", "赏赐", "--target", "边军", "--amount", "1000"]);
    expect(res.actionPayload.argv).toEqual(res.preview.argv);
    expect(res.preview.engine).toEqual({ amount: "1000", unit: "万两" });
    expect(res.preview.actorSource).toBe("engine_default");
  });

  it("构建 proposal 的 argv 也过严格解析：仍是 canonical 且金额/主办正确", () => {
    const res = buildExecutablePayload(
      {},
      { kind: "edict_act", type: "拨款", target: "户部", amount: 1000, amount_unit: "两", actor: "温若兰" },
    );
    if (!res.ok) throw new Error(res.message);
    expect(res.preview.argv).toEqual([
      "act",
      "--type",
      "拨款",
      "--target",
      "户部",
      "--amount",
      "0.1",
      "--actor",
      "温若兰",
    ]);
    expect(res.actionPayload.argv).toEqual(res.preview.argv);
  });
});

// ── 三、入口负例：PGlite + 路由 ─────────────────────────────────────────

describe("R11 · 入口负例（PATCH 直接写重复 argv）", () => {
  beforeEach(async () => {
    const client = new PGlite();
    clients.push(client);
    db = drizzle(client, { schema });
    state.db = db;
    state.userRole = "player";
    await migrate(db, { migrationsFolder: path.join(process.cwd(), "drizzle") });
    await createFixture();
    state.userId = userId;
    state.runTask.mockReset();
    state.routeAvailability.mockReset();
    state.routeAvailability.mockResolvedValue("configured");
    state.callEngine.mockReset();
    state.fetchEngineMeta.mockReset();
    state.fetchEngineMeta.mockResolvedValue({ rosterFacs: {}, rosterDefaults: {}, cfgSpec: [] });
  });

  const ENTRY_DUPLICATES: Array<{ name: string; argv: string[] }> = [
    {
      name: "重复 --amount（0.1 / 0.05）",
      argv: ["act", "--type", "拨款", "--target", "工部", "--amount", "0.1", "--amount", "0.05", "--actor", "温若兰"],
    },
    {
      name: "重复 --type",
      argv: ["act", "--type", "赏赐", "--type", "拨款", "--target", "工部", "--amount", "0.1", "--actor", "温若兰"],
    },
    {
      name: "重复 --target",
      argv: ["act", "--type", "拨款", "--target", "工部", "--target", "户部", "--amount", "0.1", "--actor", "温若兰"],
    },
    {
      name: "重复 --actor",
      argv: ["act", "--type", "拨款", "--target", "工部", "--amount", "0.1", "--actor", "张三", "--actor", "李四"],
    },
  ];

  for (const c of ENTRY_DUPLICATES) {
    it(`${c.name}：preview / confirm / approve 全部 400 PAYLOAD_INVALID，状态与快照零改动`, async () => {
      const workflowId = await insertDraftWorkflow();
      const draftUrl = `http://local/api/saves/${saveId}/workflow/${workflowId}/draft`;
      const payloadUrl = `http://local/api/saves/${saveId}/workflow/${workflowId}/payload`;

      // 1) PATCH 直接 actionPayload 写重复 argv（PATCH 只存不解释，必须放行落库）。
      const rPatch = await patchDraft(
        patchRequest(draftUrl, { expectedRevision: 1, actionPayload: { summary: "重复旗标", argv: c.argv } }, crypto.randomUUID()),
        idParams(saveId, workflowId),
      );
      expect(rPatch.status).toBe(200);
      const bPatch = (await rPatch.json()) as any;
      expect(bPatch.data.status).toBe("awaiting_review");
      expect(bPatch.data.revision).toBe(2);

      const beforeWorkflow = workflowSnapshotOf(await getWorkflow(workflowId));
      const beforeSave = await saveSnapshot();

      // 2) 预览：构建器严格解析失败 → 400。
      const rPreview = await postPayload(
        plainPostRequest(payloadUrl, { expectedRevision: 2 }),
        idParams(saveId, workflowId),
      );
      expect(rPreview.status).toBe(400);
      const bPreview = (await rPreview.json()) as any;
      expect(bPreview.data.errorCode).toBe("PAYLOAD_INVALID");
      expect(bPreview.error).toMatch(/重复出现/);

      // 3) 确认：同一行重建同样失败 → 400（不会签发 token）。
      const rConfirm = await postConfirm(
        plainPostRequest(
          `${payloadUrl}/confirm`,
          { expectedRevision: 2, previewPayloadFp: "deadbeefdeadbeef" },
        ),
        idParams(saveId, workflowId),
      );
      expect(rConfirm.status).toBe(400);
      const bConfirm = (await rConfirm.json()) as any;
      expect(bConfirm.data.errorCode).toBe("PAYLOAD_INVALID");
      expect(bConfirm.data.confirmationToken).toBeUndefined();

      // 4) 批准：构建门禁先于确认令牌校验 → 400（无 token 也是这个错误）。
      const rApprove = await postReview(
        jsonRequest(
          `http://local/api/saves/${saveId}/workflow/${workflowId}/review`,
          { expectedRevision: 2, action: "approve" },
          crypto.randomUUID(),
        ),
        idParams(saveId, workflowId),
      );
      expect(rApprove.status).toBe(400);
      const bApprove = (await rApprove.json()) as any;
      expect(bApprove.data.errorCode).toBe("PAYLOAD_INVALID");

      // 5) 状态、revision、批准快照、载荷、执行戳全部不变；世界/存档/台账零写。
      expect(workflowSnapshotOf(await getWorkflow(workflowId))).toEqual(beforeWorkflow);
      expectSaveUnchanged(beforeSave, await saveSnapshot());
      expect(state.callEngine).not.toHaveBeenCalled();
    });
  }

  it("直接 DB 插 approved 重复 argv 行：execute 400，callEngine 未调用，save.version/save_file/event_log/executed_version/world 零写", async () => {
    const cases: Array<{ name: string; argv: string[]; keyword: RegExp }> = [
      {
        name: "重复 --amount",
        argv: ["act", "--type", "拨款", "--target", "工部", "--amount", "0.1", "--amount", "0.05", "--actor", "温若兰"],
        keyword: /重复出现/,
      },
      {
        name: "重复 --type",
        argv: ["act", "--type", "赏赐", "--type", "拨款", "--target", "工部", "--amount", "0.1", "--actor", "温若兰"],
        keyword: /重复出现/,
      },
      {
        name: "畸形（缺值）",
        argv: ["act", "--type", "拨款", "--target"],
        keyword: /缺少值|白名单|缺少/,
      },
    ];

    for (const c of cases) {
      const workflowId = await insertApprovedWorkflow({ summary: c.name, argv: c.argv });
      const beforeWorkflow = workflowSnapshotOf(await getWorkflow(workflowId));
      const beforeSave = await saveSnapshot();

      const res = await postExecute(
        jsonRequest(
          `http://local/api/saves/${saveId}/workflow/${workflowId}/execute`,
          { expectedRevision: 2 },
          crypto.randomUUID(),
        ),
        idParams(saveId, workflowId),
      );
      expect(res.status).toBe(400);
      const body = (await res.json()) as any;
      expect(body.code).toBe(2);
      expect(body.error).toMatch(c.keyword);

      // 防御纵深：执行前（锁内）也严格拒绝，且没有调用引擎。
      expect(state.callEngine).not.toHaveBeenCalled();
      expect(workflowSnapshotOf(await getWorkflow(workflowId))).toEqual(beforeWorkflow);
      expectSaveUnchanged(beforeSave, await saveSnapshot());
      // 已执行戳仍为空。
      const after = await getWorkflow(workflowId);
      expect(after.status).toBe("approved");
      expect(after.executedVersion).toBeNull();
      expect(after.executedLedgerKey).toBeNull();
    }
  });
});

// ── 四、正例：proposal 构建 → 确认 → 批准 → 执行 ─────────────────────────

describe("R11 · 正例（proposal 走 R7/R8 仍正确）", () => {
  const PROPOSAL = {
    kind: "edict_act",
    type: "拨款",
    target: "户部",
    amount: "1000",
    amount_unit: "两",
    actor: "温若兰",
    note: "拨银一千两",
  } as const;
  const EXPECTED_ARGV = ["act", "--type", "拨款", "--target", "户部", "--amount", "0.1", "--actor", "温若兰"];

  beforeEach(async () => {
    const client = new PGlite();
    clients.push(client);
    db = drizzle(client, { schema });
    state.db = db;
    state.userRole = "player";
    await migrate(db, { migrationsFolder: path.join(process.cwd(), "drizzle") });
    await createFixture();
    state.userId = userId;
    state.runTask.mockReset();
    state.routeAvailability.mockReset();
    state.routeAvailability.mockResolvedValue("configured");
    state.callEngine.mockReset();
    state.fetchEngineMeta.mockReset();
    state.fetchEngineMeta.mockResolvedValue({ rosterFacs: {}, rosterDefaults: {}, cfgSpec: [] });
  });

  it("PATCH proposal 落 canonical argv → 预览 → 确认 → 批准 → 执行，引擎收到 canonical argv", async () => {
    const workflowId = await insertDraftWorkflow();
    const baseUrl = `http://local/api/saves/${saveId}/workflow/${workflowId}`;

    // PATCH 新 proposal：服务端确定性构建 canonical argv。
    const rPatch = await patchDraft(
      patchRequest(`${baseUrl}/draft`, { expectedRevision: 1, proposal: PROPOSAL }, crypto.randomUUID()),
      idParams(saveId, workflowId),
    );
    expect(rPatch.status).toBe(200);
    const bPatch = (await rPatch.json()) as any;
    expect(bPatch.data.status).toBe("awaiting_review");
    expect(bPatch.data.revision).toBe(2);
    expect(bPatch.data.actionPayload.argv).toEqual(EXPECTED_ARGV);

    // 预览。
    const rPreview = await postPayload(
      plainPostRequest(`${baseUrl}/payload`, { expectedRevision: 2 }),
      idParams(saveId, workflowId),
    );
    expect(rPreview.status).toBe(200);
    const bPreview = (await rPreview.json()) as any;
    expect(bPreview.data.preview.argv).toEqual(EXPECTED_ARGV);
    expect(bPreview.data.preview.engine).toEqual({ amount: "0.1", unit: "万两" });
    expect(bPreview.data.preview.actor).toBe("温若兰");

    // 确认（R10 token）。
    const rConfirm = await postConfirm(
      plainPostRequest(
        `${baseUrl}/payload/confirm`,
        { expectedRevision: 2, previewPayloadFp: bPreview.data.previewPayloadFp },
      ),
      idParams(saveId, workflowId),
    );
    expect(rConfirm.status).toBe(200);
    const bConfirm = (await rConfirm.json()) as any;
    expect(bConfirm.data.actionPayload.argv).toEqual(EXPECTED_ARGV);

    // 批准。
    const rApprove = await postReview(
      jsonRequest(
        `${baseUrl}/review`,
        { expectedRevision: 2, action: "approve", confirmationToken: bConfirm.data.confirmationToken },
        crypto.randomUUID(),
      ),
      idParams(saveId, workflowId),
    );
    expect(rApprove.status).toBe(200);
    const bApprove = (await rApprove.json()) as any;
    expect(bApprove.data.status).toBe("approved");
    expect(bApprove.data.revision).toBe(3);
    expect(bApprove.data.approvedBy).toBe("emperor");
    expect(bApprove.data.approvedOrgRevision).toBe(0);

    // 执行：引擎 mock 一次持久化写回。
    state.callEngine.mockResolvedValueOnce({
      code: 0,
      stdout: "【旨意结算】拨款户部 0.1 完毕\n",
      stderr: "",
      ms: 20,
      files: mockFiles({
        "world.json": { turn: 1, date: "嘉靖元年正月中旬", roster: [] },
        "log.md": "# 起居注\n\n- R1 嘉靖元年正月上旬｜拨款 户部 0.1万两（温若兰）\n",
      }),
    });
    const rExec = await postExecute(
      jsonRequest(`${baseUrl}/execute`, { expectedRevision: 3 }, crypto.randomUUID()),
      idParams(saveId, workflowId),
    );
    expect(rExec.status).toBe(200);
    const bExec = (await rExec.json()) as any;
    expect(bExec.data.ok).toBe(true);
    expect(bExec.data.execution.persisted).toBe(true);
    expect(bExec.data.workflow.executedVersion).toBe(2);

    // 执行器交给引擎的是 canonical argv（submitEdict 之后追加 --note 原旨，前缀一致）。
    expect(state.callEngine).toHaveBeenCalledTimes(1);
    const engineArgv = (state.callEngine.mock.calls[0]![0] as { argv: string[] }).argv;
    expect(engineArgv.slice(0, EXPECTED_ARGV.length)).toEqual(EXPECTED_ARGV);

    const stored = await getWorkflow(workflowId);
    expect((stored.actionPayload as Record<string, unknown>).argv).toEqual(EXPECTED_ARGV);
    expect(stored.executedVersion).toBe(2);
    expect(stored.executedLedgerKey).not.toBeNull();
  });
});
