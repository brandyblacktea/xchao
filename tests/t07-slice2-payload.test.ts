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

import { POST as postOralDecree } from "@/app/api/saves/[id]/workflow/oral-decree/route";
import { PATCH as patchDraft } from "@/app/api/saves/[id]/workflow/[workflowId]/draft/route";
import { POST as postReview } from "@/app/api/saves/[id]/workflow/[workflowId]/review/route";
import { POST as postPayload } from "@/app/api/saves/[id]/workflow/[workflowId]/payload/route";
import { POST as postConfirm } from "@/app/api/saves/[id]/workflow/[workflowId]/payload/confirm/route";
import { POST as postExecute } from "@/app/api/saves/[id]/workflow/[workflowId]/execute/route";
import * as schema from "@/db/schema";
import {
  appUser,
  conversation,
  governanceWorkflow,
  message,
  save,
  saveFile,
  worldState,
} from "@/db/schema";
import { writeDir } from "@/engine-client/dir";
import { payloadFingerprint } from "@/lib/api";
import { ledgerKey } from "@/lib/org/changes/undo-ledger";
import { buildExecutablePayload, PAYLOAD_MESSAGES } from "@/lib/workflow/payload";

const clients: PGlite[] = [];
afterEach(async () => {
  for (const client of clients.splice(0)) await client.close();
});

interface Fixture {
  userA: string;
  userB: string;
  saveA: string;
  saveB: string;
  convA: string;
  msgDoneA: string;
}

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

/**
 * R10：预览 → 确认 拿 token 的测试助手。
 * 正常流程下 proposal 已在 PATCH 时落库，`body` 传空即可；需要临时补参时两处传同一份。
 */
async function previewAndConfirm(
  fix: Fixture,
  workflowId: string,
  expectedRevision: number,
  body: Record<string, unknown> = {},
): Promise<{ token: string; previewPayloadFp: string }> {
  const rPreview = await postPayload(
    plainPostRequest(
      `http://local/api/saves/${fix.saveA}/workflow/${workflowId}/payload`,
      { expectedRevision, ...body },
    ),
    idParams(fix.saveA, workflowId),
  );
  expect(rPreview.status).toBe(200);
  const bPreview = (await rPreview.json()) as any;

  const rConfirm = await postConfirm(
    plainPostRequest(
      `http://local/api/saves/${fix.saveA}/workflow/${workflowId}/payload/confirm`,
      { expectedRevision, previewPayloadFp: bPreview.data.previewPayloadFp, ...body },
    ),
    idParams(fix.saveA, workflowId),
  );
  expect(rConfirm.status).toBe(200);
  const bConfirm = (await rConfirm.json()) as any;
  return {
    token: bConfirm.data.confirmationToken as string,
    previewPayloadFp: bConfirm.data.previewPayloadFp as string,
  };
}

function mockFiles(files: Record<string, string | object>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(files)) {
    const str = typeof v === "string" ? v : JSON.stringify(v);
    out[k] = Buffer.from(str, "utf8").toString("base64");
  }
  return out;
}

function idParams(id: string, workflowId?: string): { params: Promise<{ id: string; workflowId: string }> } {
  return { params: Promise.resolve({ id, workflowId: workflowId ?? "" }) };
}

async function createFixture(db: PgliteDatabase<typeof schema>): Promise<Fixture> {
  const [uA] = await db.insert(appUser).values({ email: "user_a@example.com" }).returning();
  const [uB] = await db.insert(appUser).values({ email: "user_b@example.com" }).returning();
  const userA = uA!.id;
  const userB = uB!.id;

  const [sA] = await db
    .insert(save)
    .values({ userId: userA, name: "测试档A", rulesVersion: "v1.2-s0-a2f4c0c", version: 1 })
    .returning();
  const [sB] = await db
    .insert(save)
    .values({ userId: userB, name: "测试档B", rulesVersion: "v1.2-s0-a2f4c0c", version: 1 })
    .returning();
  const saveA = sA!.id;
  const saveB = sB!.id;

  const initialWorld = {
    turn: 1,
    date: "1522-01-01",
    seed: 42,
    roster: [{ name: "沈清漪", post: "尚宝司卿", fen: "司宝" }],
    active: [],
  };

  await db.transaction((tx) =>
    writeDir(tx, saveA, {
      "world.json": Buffer.from(JSON.stringify(initialWorld, null, 2), "utf8"),
      "log.md": Buffer.from("# 嘉靖元年春\n- 登极改元\n", "utf8"),
    }),
  );
  await db.transaction((tx) =>
    writeDir(tx, saveB, {
      "world.json": Buffer.from(JSON.stringify(initialWorld, null, 2), "utf8"),
      "log.md": Buffer.from("# 嘉靖元年春\n- 登极改元\n", "utf8"),
    }),
  );

  const [cA] = await db
    .insert(conversation)
    .values({
      userId: userA,
      saveId: saveA,
      kind: "direct",
      characterId: "c_guxizhu",
      characterName: "顾惜珠",
      status: "active",
      summonNo: 1,
      title: "西暖阁密谈",
    })
    .returning();

  const [mA] = await db
    .insert(message)
    .values({
      conversationId: cA!.id,
      userId: userA,
      saveId: saveA,
      role: "character",
      characterId: "c_guxizhu",
      body: "臣顾希竹领旨。（躬身一拜）",
      seq: 1,
      summonNo: 1,
      roundNo: 1,
      idempotencyKey: "raw-msg-key-1",
      status: "done",
    })
    .returning();

  return { userA, userB, saveA, saveB, convA: cA!.id, msgDoneA: mA!.id };
}

// ── 纯函数单测：构建器规则 ─────────────────────────────────────────────

describe("T07 R7/R8 · buildExecutablePayload 纯函数规则", () => {
  it("拨款/赏赐/查案 均可构建白名单 argv，保留摘要并删除 ops", () => {
    const cases = [
      {
        proposal: { kind: "edict_act", type: "拨款", target: " 户部 ", amount: 1000, amount_unit: "两", actor: "温若兰" },
        type: "拨款",
        target: "户部",
        amount: "0.1",
        actor: "温若兰",
      },
      {
        proposal: { kind: "edict_act", type: "赏赐", target: "边军", amount: 50, amount_unit: "两" },
        type: "赏赐",
        target: "边军",
        amount: "0.005",
        actor: undefined,
      },
      {
        proposal: { kind: "edict_act", type: "查案", target: "贪墨案", actor: "沈清漪" },
        type: "查案",
        target: "贪墨案",
        amount: undefined,
        actor: "沈清漪",
      },
    ] as const;

    for (const item of cases) {
      const res = buildExecutablePayload(
        { summary: "治理摘要", target: null, details: "拟办细节" },
        item.proposal,
      );
      if (!res.ok) throw new Error(res.message);
      expect(res.kind).toBe("edict");
      expect(res.preview.kind).toBe("edict");
      const expectedArgv = ["act", "--type", item.type, "--target", item.target];
      if (item.amount) expectedArgv.push("--amount", item.amount);
      if (item.actor) expectedArgv.push("--actor", item.actor);
      expect(res.preview.argv).toEqual(expectedArgv);
      expect(res.actionPayload.summary).toBe("治理摘要");
      expect(res.actionPayload.details).toBe("拟办细节");
      expect(res.actionPayload.target).toBe(item.target);
      expect(res.actionPayload.argv).toEqual(expectedArgv);
      expect(res.actionPayload.ops).toBeUndefined();
      expect(res.actionPayload.proposal).toMatchObject({ kind: "edict_act", type: item.type });
    }
  });

  it("amount 接受纯数字字符串并 trim，按明确单位精确换算成引擎万两", () => {
    const res = buildExecutablePayload(
      {},
      { kind: "edict_act", type: "赏赐", target: "边军", amount: " 500 ", amount_unit: "两" },
    );
    if (!res.ok) throw new Error(res.message);
    // 500 两 = 0.05 万两（十进制字符串移位）；赏赐缺省主办由引擎按出处默认，不猜人名。
    expect(res.preview.argv).toEqual(["act", "--type", "赏赐", "--target", "边军", "--amount", "0.05"]);
    expect(res.preview.input).toEqual({ amount: "500", unit: "两" });
    expect(res.preview.engine).toEqual({ amount: "0.05", unit: "万两" });
    expect(res.preview.actor).toBeNull();
    expect(res.preview.actorSource).toBe("engine_default");
    expect(res.actionPayload.proposal).toMatchObject({
      amount: "500",
      amount_unit: "两",
      actor: null,
    });
  });

  it("缺 target / 缺 amount / 缺单位 / 缺主办 / 无 proposal 均返回 PAYLOAD_INCOMPLETE + missing，不猜", () => {
    const noTarget = buildExecutablePayload(
      {},
      { kind: "edict_act", type: "拨款", target: null, amount: 100, amount_unit: "两", actor: "温若兰" },
    );
    if (noTarget.ok) throw new Error("应当失败");
    expect(noTarget.errorCode).toBe("PAYLOAD_INCOMPLETE");
    expect(noTarget.missing).toEqual(["target"]);
    expect(noTarget.message).toBe(PAYLOAD_MESSAGES.MISSING_TARGET);

    const noAmount = buildExecutablePayload(
      {},
      { kind: "edict_act", type: "拨款", target: "户部", amount_unit: "两", actor: "温若兰" },
    );
    if (noAmount.ok) throw new Error("应当失败");
    expect(noAmount.errorCode).toBe("PAYLOAD_INCOMPLETE");
    expect(noAmount.missing).toEqual(["amount"]);
    expect(noAmount.message).toBe(PAYLOAD_MESSAGES.MISSING_AMOUNT);

    const noUnit = buildExecutablePayload(
      {},
      { kind: "edict_act", type: "拨款", target: "户部", amount: 100, actor: "温若兰" },
    );
    if (noUnit.ok) throw new Error("应当失败");
    expect(noUnit.errorCode).toBe("PAYLOAD_INCOMPLETE");
    expect(noUnit.missing).toEqual(["amount_unit"]);
    expect(noUnit.message).toBe(PAYLOAD_MESSAGES.MISSING_AMOUNT_UNIT);

    const noActor = buildExecutablePayload(
      {},
      { kind: "edict_act", type: "拨款", target: "户部", amount: 1000, amount_unit: "两" },
    );
    if (noActor.ok) throw new Error("应当失败");
    expect(noActor.errorCode).toBe("PAYLOAD_INCOMPLETE");
    expect(noActor.missing).toEqual(["actor"]);
    expect(noActor.message).toBe(PAYLOAD_MESSAGES.MISSING_ACTOR);

    const noProposal = buildExecutablePayload({ summary: "只有摘要" });
    if (noProposal.ok) throw new Error("应当失败");
    expect(noProposal.errorCode).toBe("PAYLOAD_INCOMPLETE");
    expect(noProposal.missing).toEqual(["proposal"]);
    expect(noProposal.message).toBe(PAYLOAD_MESSAGES.MISSING_PROPOSAL);
  });

  it("首期不支持的类型返回 PAYLOAD_UNSUPPORTED 并列出支持范围", () => {
    const res = buildExecutablePayload(
      { summary: "任免官员" },
      { kind: "edict_act", type: "任免", target: "严嵩", amount: 1, amount_unit: "两", actor: "温若兰" },
    );
    if (res.ok) throw new Error("应当失败");
    expect(res.errorCode).toBe("PAYLOAD_UNSUPPORTED");
    expect(res.missing).toEqual([]);
    expect(res.message).toBe("本切片暂不支持「任免」类动作；当前支持：拨款、赏赐、查案。");
  });

  it("amount 空白/负数/非数字/带单位、target 以 - 开头 → PAYLOAD_INVALID", () => {
    const badAmounts: unknown[] = ["", "   ", -5, 0, "abc", "12万", "1.5两"];
    for (const amount of badAmounts) {
      const res = buildExecutablePayload(
        {},
        { kind: "edict_act", type: "拨款", target: "户部", amount, amount_unit: "两", actor: "温若兰" },
      );
      if (res.ok) throw new Error(`amount=${String(amount)} 应当失败`);
      expect(res.errorCode).toBe("PAYLOAD_INVALID");
    }
    const badTarget = buildExecutablePayload(
      {},
      { kind: "edict_act", type: "拨款", target: "-force", amount: 100, amount_unit: "两", actor: "温若兰" },
    );
    if (badTarget.ok) throw new Error("应当失败");
    expect(badTarget.errorCode).toBe("PAYLOAD_INVALID");
  });

  it("已有合法 argv / 合法 ops 校验后接受；argv 与 ops 同时出现判非法", () => {
    const argv = ["act", "--type", "赏赐", "--target", "边军", "--amount", "1000"];
    const fromArgv = buildExecutablePayload({ summary: "旧载荷", argv });
    if (!fromArgv.ok) throw new Error(fromArgv.message);
    expect(fromArgv.kind).toBe("edict");
    // 既有 argv 的 --amount 已按引擎单位（万两）解释，不做二次换算。
    expect(fromArgv.preview.engine).toEqual({ amount: "1000", unit: "万两" });
    expect(fromArgv.preview.text).toBe("赏赐：对象 边军；引擎金额 1000 万两；主办 由引擎按出处默认（未指定）");
    expect(fromArgv.actionPayload.argv).toEqual(argv);

    const fromOps = buildExecutablePayload({ summary: "组织", ops: [{ op: "enable-org-ext" }] });
    if (!fromOps.ok) throw new Error(fromOps.message);
    expect(fromOps.kind).toBe("apply");
    expect(fromOps.preview.kind).toBe("apply");
    expect(fromOps.preview.ops).toHaveLength(1);

    const both = buildExecutablePayload({ argv, ops: [{ op: "enable-org-ext" }] });
    if (both.ok) throw new Error("应当失败");
    expect(both.errorCode).toBe("PAYLOAD_INVALID");

    const badArgv = buildExecutablePayload({ argv: ["undo", "--force"] });
    if (badArgv.ok) throw new Error("应当失败");
    expect(badArgv.errorCode).toBe("PAYLOAD_INVALID");

    // R8：既有 argv 也校验主办人——拨款缺 --actor 不得放行。
    const legacyNoActor = buildExecutablePayload({
      argv: ["act", "--type", "拨款", "--target", "户部", "--amount", "100"],
    });
    if (legacyNoActor.ok) throw new Error("拨款缺 actor 应当失败");
    expect(legacyNoActor.missing).toEqual(["actor"]);
  });

  it("R5 复审: 显式非 null override 提案优先于已有 argv/ops（改参数必须生效）", () => {
    const oldArgv = ["act", "--type", "拨款", "--target", "户部", "--amount", "100", "--actor", "温若兰"];

    // 已有 argv 时传新 proposal：必须重新构建、覆盖旧 argv（而不是回放旧金额）。
    const overridden = buildExecutablePayload(
      { summary: "旧摘要", argv: oldArgv, note: "旧备注" },
      { kind: "edict_act", type: "拨款", target: "户部", amount: 2000, amount_unit: "两", actor: "温若兰" },
    );
    if (!overridden.ok) throw new Error(overridden.message);
    expect(overridden.preview.argv).toEqual([
      "act",
      "--type",
      "拨款",
      "--target",
      "户部",
      "--amount",
      "0.2",
      "--actor",
      "温若兰",
    ]);
    expect(overridden.actionPayload.argv).toEqual(overridden.preview.argv);

    // 已有合法 ops 时传新 proposal：提案优先，旧 ops 删除（赏赐缺省主办）。
    const overrideOps = buildExecutablePayload(
      { summary: "组织变更", ops: [{ op: "enable-org-ext" }] },
      { kind: "edict_act", type: "赏赐", target: "边军", amount: 100, amount_unit: "两" },
    );
    if (!overrideOps.ok) throw new Error(overrideOps.message);
    expect(overrideOps.kind).toBe("edict");
    expect(overrideOps.actionPayload.ops).toBeUndefined();
    expect(overrideOps.actionPayload.argv).toEqual([
      "act",
      "--type",
      "赏赐",
      "--target",
      "边军",
      "--amount",
      "0.01",
    ]);

    // 不传 override：旧 argv 仍按原样接受（旧客户端兼容）。
    const legacy = buildExecutablePayload({ summary: "旧摘要", argv: oldArgv });
    if (!legacy.ok) throw new Error(legacy.message);
    expect(legacy.preview.argv).toEqual(oldArgv);

    // 显式 null：清空提案，已有 argv 仍接受。
    const cleared = buildExecutablePayload({ summary: "旧摘要", argv: oldArgv }, null);
    if (!cleared.ok) throw new Error(cleared.message);
    expect(cleared.preview.argv).toEqual(oldArgv);
  });
});

// ── 集成测试：L0 路由 + 数据库 ─────────────────────────────────────────

describe("T07 R5 · 口谕到可执行载荷闭环（路由 + 持久化）", () => {
  let db: PgliteDatabase<typeof schema>;
  let fix: Fixture;

  beforeEach(async () => {
    const client = new PGlite();
    clients.push(client);
    db = drizzle(client, { schema });
    state.db = db;
    state.userRole = "player";

    await migrate(db, { migrationsFolder: path.join(process.cwd(), "drizzle") });
    fix = await createFixture(db);
    state.userId = fix.userA;
    state.runTask.mockReset();
    state.routeAvailability.mockReset();
    state.routeAvailability.mockResolvedValue("configured");
    state.callEngine.mockReset();
    state.fetchEngineMeta.mockReset();
    state.fetchEngineMeta.mockResolvedValue({
      rosterFacs: { 沈清漪: "司宝" },
      rosterDefaults: {},
      cfgSpec: [{ name: "dedup_turns", type: "int", default: 3, min: 0, max: 100 }],
    });
  });

  async function createDraft(payload: Record<string, unknown>, key = "oral-key"): Promise<string> {
    state.runTask.mockResolvedValueOnce({
      text: JSON.stringify({ title: "测试草稿", detectedIntentType: "oral_edict", actionPayload: payload }),
      providerName: "mock-model",
      fallback: false,
    });
    const res = await postOralDecree(
      jsonRequest(
        `http://local/api/saves/${fix.saveA}/workflow/oral-decree`,
        { conversationId: fix.convA, characterId: "c_guxizhu", sourceMessageId: fix.msgDoneA },
        key,
      ),
      idParams(fix.saveA),
    );
    expect(res.status).toBe(200);
    return ((await res.json()) as any).data.id as string;
  }

  async function getWorkflow(id: string) {
    const [row] = await db.select().from(governanceWorkflow).where(eq(governanceWorkflow.id, id));
    return row!;
  }

  async function snapshotSave(saveId: string) {
    const [row] = await db.select().from(save).where(eq(save.id, saveId));
    const files = await db.select().from(saveFile).where(eq(saveFile.saveId, saveId));
    const [world] = await db.select().from(worldState).where(eq(worldState.saveId, saveId));
    return { row: row!, files, world: world! };
  }

  function expectNoWorldWrites(before: Awaited<ReturnType<typeof snapshotSave>>) {
    return snapshotSave(fix.saveA).then((after) => {
      expect(after.row.version).toBe(before.row.version);
      expect(after.row.updatedAt.getTime()).toBe(before.row.updatedAt.getTime());
      expect(after.world.worldText).toBe(before.world.worldText);
      expect(after.world.turn).toBe(before.world.turn);
      expect(after.files.length).toBe(before.files.length);
      const beforeMap = new Map(before.files.map((f) => [f.path, f]));
      for (const f of after.files) {
        const b = beforeMap.get(f.path);
        expect(b).toBeDefined();
        expect(f.sha256).toBe(b!.sha256);
        expect(f.updatedAt.getTime()).toBe(b!.updatedAt.getTime());
      }
    });
  }

  // R7/R8：金额必须带单位（两/万两）、拨款必须明确主办人。
  const PROPOSAL = {
    kind: "edict_act",
    type: "拨款",
    target: "户部",
    amount: 1000,
    amount_unit: "两",
    actor: "温若兰",
  } as const;
  // 构建器落库/返回的 proposal 是归一化形状（amount 为字符串，补齐单位/主办/note）。
  const PERSISTED_PROPOSAL = {
    kind: "edict_act",
    type: "拨款",
    target: "户部",
    amount: "1000",
    amount_unit: "两",
    actor: "温若兰",
    note: null,
  } as const;
  // 1000 两 = 0.1 万两（引擎单位固定万两）。
  const EXPECTED_ARGV = ["act", "--type", "拨款", "--target", "户部", "--amount", "0.1", "--actor", "温若兰"];

  it("R5-1: story-interpret 返回摘要+proposal 的草稿：摘要保留、proposal 原样落库", async () => {
    const workflowId = await createDraft(
      { summary: "拟拨太仓银赈济", target: "户部", details: "拨银一千两", proposal: PROPOSAL },
      "r5-1-key",
    );
    const row = await getWorkflow(workflowId);
    expect(row.status).toBe("draft");
    expect(row.revision).toBe(1);
    expect(row.actionPayload).toMatchObject({
      summary: "拟拨太仓银赈济",
      target: "户部",
      details: "拨银一千两",
      proposal: PROPOSAL,
    });
    const payload = row.actionPayload as Record<string, unknown>;
    expect(payload.argv).toBeUndefined();
    expect(state.runTask).toHaveBeenCalledTimes(1);
  });

  it("R5-2: PATCH 送审（无 argv）后 approve 被 400 PAYLOAD_INCOMPLETE，状态与快照均不变", async () => {
    const workflowId = await createDraft({ summary: "只有摘要", target: null, details: "无参数" }, "r5-2-key");

    const rPatch = await patchDraft(
      patchRequest(
        `http://local/api/saves/${fix.saveA}/workflow/${workflowId}/draft`,
        { expectedRevision: 1, title: "送审草稿" },
        "r5-2-patch",
      ),
      idParams(fix.saveA, workflowId),
    );
    expect(rPatch.status).toBe(200);

    const rApprove = await postReview(
      jsonRequest(
        `http://local/api/saves/${fix.saveA}/workflow/${workflowId}/review`,
        { expectedRevision: 2, action: "approve" },
        "r5-2-approve",
      ),
      idParams(fix.saveA, workflowId),
    );
    expect(rApprove.status).toBe(400);
    const bApprove = (await rApprove.json()) as any;
    expect(bApprove.ok).toBe(false);
    expect(bApprove.code).toBe(2);
    expect(bApprove.data.errorCode).toBe("PAYLOAD_INCOMPLETE");
    expect(bApprove.data.missing).toEqual(["proposal"]);

    const row = await getWorkflow(workflowId);
    expect(row.status).toBe("awaiting_review");
    expect(row.revision).toBe(2);
    expect(row.approvedPayloadFp).toBeNull();
    expect(row.approvedOrgRevision).toBeNull();
    expect(row.approvedBy).toBeNull();
    // 批准失败不调模型
    expect(state.runTask).toHaveBeenCalledTimes(1);
  });

  it("R5-3: POST payload 预览返回 argv 且零写（save.version/save_file/revision 不变）", async () => {
    const workflowId = await createDraft(
      { summary: "拟拨太仓银", target: "户部", details: "拨银一千两", proposal: PROPOSAL },
      "r5-3-key",
    );
    const before = await snapshotSave(fix.saveA);
    const wfBefore = await getWorkflow(workflowId);

    const res = await postPayload(
      plainPostRequest(
        `http://local/api/saves/${fix.saveA}/workflow/${workflowId}/payload`,
        { expectedRevision: 1 },
      ),
      idParams(fix.saveA, workflowId),
    );
    expect(res.status).toBe(200);
    const body = (await res.json()) as any;
    expect(body.ok).toBe(true);
    expect(body.data.workflowId).toBe(workflowId);
    expect(body.data.revision).toBe(1);
    expect(body.data.kind).toBe("edict");
    expect(body.data.preview.argv).toEqual(EXPECTED_ARGV);
    expect(body.data.preview.text).toBe("拨款：对象 户部；玩家输入 1000 两；引擎金额 0.1 万两；主办 温若兰");
    expect(body.data.actionPayload.argv).toEqual(EXPECTED_ARGV);
    expect(body.data.actionPayload.summary).toBe("拟拨太仓银");
    expect(body.data.actionPayload.proposal).toMatchObject(PERSISTED_PROPOSAL);
    // R10：预览返回确认指纹，供 .../payload/confirm 核对。
    expect(typeof body.data.previewPayloadFp).toBe("string");

    await expectNoWorldWrites(before);
    const wfAfter = await getWorkflow(workflowId);
    expect(wfAfter.revision).toBe(wfBefore.revision);
    expect(wfAfter.status).toBe(wfBefore.status);
    expect(wfAfter.updatedAt.getTime()).toBe(wfBefore.updatedAt.getTime());
    expect(wfAfter.actionPayload).toEqual(wfBefore.actionPayload);
    expect(state.runTask).toHaveBeenCalledTimes(1);
  });

  it("R5-4: PATCH proposal 服务端构建并持久化 argv（revision+1）；approve 写三项快照", async () => {
    const workflowId = await createDraft({ summary: "拟拨太仓银", target: "户部", details: "拨银一千两" }, "r5-4-key");

    // actionPayload 与 proposal 同时传 → 400（二选一）
    const rBoth = await patchDraft(
      patchRequest(
        `http://local/api/saves/${fix.saveA}/workflow/${workflowId}/draft`,
        { expectedRevision: 1, actionPayload: { summary: "x" }, proposal: PROPOSAL },
        "r5-4-both",
      ),
      idParams(fix.saveA, workflowId),
    );
    expect(rBoth.status).toBe(400);

    const rPatch = await patchDraft(
      patchRequest(
        `http://local/api/saves/${fix.saveA}/workflow/${workflowId}/draft`,
        { expectedRevision: 1, title: "拨款户部谕", proposal: PROPOSAL },
        "r5-4-patch",
      ),
      idParams(fix.saveA, workflowId),
    );
    expect(rPatch.status).toBe(200);
    const bPatch = (await rPatch.json()) as any;
    expect(bPatch.data.status).toBe("awaiting_review");
    expect(bPatch.data.revision).toBe(2);
    expect(bPatch.data.actionPayload.argv).toEqual(EXPECTED_ARGV);
    expect(bPatch.data.actionPayload.proposal).toMatchObject(PERSISTED_PROPOSAL);
    expect(bPatch.data.actionPayload.summary).toBe("拟拨太仓银");
    expect(bPatch.data.actionPayload.details).toBe("拨银一千两");
    expect(bPatch.data.actionPayload.ops).toBeUndefined();

    const stored = await getWorkflow(workflowId);
    expect(stored.actionPayload).toEqual(bPatch.data.actionPayload);

    // R10：批准必须携带确认令牌。
    const confirmation = await previewAndConfirm(fix, workflowId, 2);
    const rApprove = await postReview(
      jsonRequest(
        `http://local/api/saves/${fix.saveA}/workflow/${workflowId}/review`,
        { expectedRevision: 2, action: "approve", confirmationToken: confirmation.token },
        "r5-4-approve",
      ),
      idParams(fix.saveA, workflowId),
    );
    expect(rApprove.status).toBe(200);
    const bApprove = (await rApprove.json()) as any;
    expect(bApprove.data.status).toBe("approved");
    expect(bApprove.data.revision).toBe(3);
    expect(bApprove.data.approvedPayloadFp).toBe(
      payloadFingerprint({ oracleText: stored.oracleText, actionPayload: stored.actionPayload }),
    );
    expect(bApprove.data.approvedOrgRevision).toBe(0);
    expect(bApprove.data.approvedBy).toBe("emperor");
    // PATCH 的构建与 approve 的校验都不调模型
    expect(state.runTask).toHaveBeenCalledTimes(1);
  });

  it("R5-5: 预览→PATCH proposal→批准→执行成功；execute/preview/review 全程不调模型", async () => {
    const workflowId = await createDraft(
      { summary: "拟拨太仓银", target: "户部", details: "拨银一千两", proposal: PROPOSAL },
      "r5-5-key",
    );

    // 预览（不写、不调模型）
    const rPreview = await postPayload(
      plainPostRequest(
        `http://local/api/saves/${fix.saveA}/workflow/${workflowId}/payload`,
        { expectedRevision: 1 },
      ),
      idParams(fix.saveA, workflowId),
    );
    expect(rPreview.status).toBe(200);

    // PATCH proposal 持久化 argv
    const rPatch = await patchDraft(
      patchRequest(
        `http://local/api/saves/${fix.saveA}/workflow/${workflowId}/draft`,
        { expectedRevision: 1, proposal: PROPOSAL },
        "r5-5-patch",
      ),
      idParams(fix.saveA, workflowId),
    );
    expect(rPatch.status).toBe(200);

    // 预览→确认（R10）→批准（写三项快照）
    const confirmation = await previewAndConfirm(fix, workflowId, 2);
    const rApprove = await postReview(
      jsonRequest(
        `http://local/api/saves/${fix.saveA}/workflow/${workflowId}/review`,
        { expectedRevision: 2, action: "approve", confirmationToken: confirmation.token },
        "r5-5-approve",
      ),
      idParams(fix.saveA, workflowId),
    );
    expect(rApprove.status).toBe(200);

    // 执行：引擎 mock 一次持久化写回
    state.callEngine.mockResolvedValueOnce({
      code: 0,
      stdout: "【旨意结算】拨款户部 1000 完毕\n",
      stderr: "",
      ms: 40,
      files: mockFiles({
        "world.json": { turn: 2, date: "1522-01-11", roster: [] },
        "log.md": "# 嘉靖元年春\n- 登极改元\n- 拨款户部\n",
        "backups/world-20261101120000000000-t0001.json": { turn: 1 },
      }),
    });
    const rExec = await postExecute(
      jsonRequest(
        `http://local/api/saves/${fix.saveA}/workflow/${workflowId}/execute`,
        { expectedRevision: 3 },
        "r5-5-exec",
      ),
      idParams(fix.saveA, workflowId),
    );
    expect(rExec.status).toBe(200);
    const bExec = (await rExec.json()) as any;
    expect(bExec.data.ok).toBe(true);
    expect(bExec.data.workflow.executedVersion).toBe(2);
    expect(bExec.data.workflow.executedLedgerKey).toBe(ledgerKey(fix.saveA, 2));

    // 关键：创建草稿调用 story-interpret 1 次；execute/preview/review 都不调模型
    expect(state.runTask).toHaveBeenCalledTimes(1);
    expect(state.callEngine).toHaveBeenCalledTimes(1);
  });

  it("R5-6: 缺 amount / 缺 target 分别 400 + missing，且库中不写 argv（不猜）", async () => {
    const workflowId = await createDraft({ summary: "只给摘要", target: null, details: "无参数" }, "r5-6-key");

    // 缺 amount：预览与 PATCH 都明确报 missing=["amount"]
    const rPreviewAmount = await postPayload(
      plainPostRequest(
        `http://local/api/saves/${fix.saveA}/workflow/${workflowId}/payload`,
        { expectedRevision: 1, proposal: { kind: "edict_act", type: "拨款", target: "户部" } },
      ),
      idParams(fix.saveA, workflowId),
    );
    expect(rPreviewAmount.status).toBe(400);
    const bPreviewAmount = (await rPreviewAmount.json()) as any;
    expect(bPreviewAmount.data.errorCode).toBe("PAYLOAD_INCOMPLETE");
    expect(bPreviewAmount.data.missing).toEqual(["amount"]);
    expect(bPreviewAmount.error).toBe(PAYLOAD_MESSAGES.MISSING_AMOUNT);

    const rPatchAmount = await patchDraft(
      patchRequest(
        `http://local/api/saves/${fix.saveA}/workflow/${workflowId}/draft`,
        { expectedRevision: 1, proposal: { kind: "edict_act", type: "拨款", target: "户部" } },
        "r5-6-patch-amount",
      ),
      idParams(fix.saveA, workflowId),
    );
    expect(rPatchAmount.status).toBe(400);
    const bPatchAmount = (await rPatchAmount.json()) as any;
    expect(bPatchAmount.data.missing).toEqual(["amount"]);

    // 缺 target：预览与 PATCH 都明确报 missing=["target"]
    const rPreviewTarget = await postPayload(
      plainPostRequest(
        `http://local/api/saves/${fix.saveA}/workflow/${workflowId}/payload`,
        { expectedRevision: 1, proposal: { kind: "edict_act", type: "拨款", amount: 500 } },
      ),
      idParams(fix.saveA, workflowId),
    );
    expect(rPreviewTarget.status).toBe(400);
    const bPreviewTarget = (await rPreviewTarget.json()) as any;
    expect(bPreviewTarget.data.missing).toEqual(["target"]);
    expect(bPreviewTarget.error).toBe(PAYLOAD_MESSAGES.MISSING_TARGET);

    const rPatchTarget = await patchDraft(
      patchRequest(
        `http://local/api/saves/${fix.saveA}/workflow/${workflowId}/draft`,
        { expectedRevision: 1, proposal: { kind: "edict_act", type: "拨款", amount: 500 } },
        "r5-6-patch-target",
      ),
      idParams(fix.saveA, workflowId),
    );
    expect(rPatchTarget.status).toBe(400);

    // 失败后原行与 revision 不变，库中 actionPayload 没有 argv
    const row = await getWorkflow(workflowId);
    expect(row.status).toBe("draft");
    expect(row.revision).toBe(1);
    expect((row.actionPayload as Record<string, unknown>).argv).toBeUndefined();
    expect(row.actionPayload).toMatchObject({ summary: "只给摘要" });
  });

  it("R5-7: 不支持 任免 / proposal=null / 无 proposal 均明确 400 且零写", async () => {
    const workflowId = await createDraft({ summary: "只给摘要", target: null, details: "无参数" }, "r5-7-key");

    const rUnsupportedPreview = await postPayload(
      plainPostRequest(
        `http://local/api/saves/${fix.saveA}/workflow/${workflowId}/payload`,
        {
          expectedRevision: 1,
          proposal: { kind: "edict_act", type: "任免", target: "严嵩", amount: 1 },
        },
      ),
      idParams(fix.saveA, workflowId),
    );
    expect(rUnsupportedPreview.status).toBe(400);
    const bUnsupported = (await rUnsupportedPreview.json()) as any;
    expect(bUnsupported.data.errorCode).toBe("PAYLOAD_UNSUPPORTED");
    expect(bUnsupported.error).toBe("本切片暂不支持「任免」类动作；当前支持：拨款、赏赐、查案。");

    const rUnsupportedPatch = await patchDraft(
      patchRequest(
        `http://local/api/saves/${fix.saveA}/workflow/${workflowId}/draft`,
        { expectedRevision: 1, proposal: { kind: "edict_act", type: "任免", target: "严嵩", amount: 1 } },
        "r5-7-patch-unsupported",
      ),
      idParams(fix.saveA, workflowId),
    );
    expect(rUnsupportedPatch.status).toBe(400);

    // 无 proposal：预览与 PATCH 都是 PAYLOAD_INCOMPLETE + missing ["proposal"]
    const rNoProposalPreview = await postPayload(
      plainPostRequest(
        `http://local/api/saves/${fix.saveA}/workflow/${workflowId}/payload`,
        { expectedRevision: 1 },
      ),
      idParams(fix.saveA, workflowId),
    );
    expect(rNoProposalPreview.status).toBe(400);
    const bNoProposal = (await rNoProposalPreview.json()) as any;
    expect(bNoProposal.data.errorCode).toBe("PAYLOAD_INCOMPLETE");
    expect(bNoProposal.data.missing).toEqual(["proposal"]);

    const rNullProposal = await patchDraft(
      patchRequest(
        `http://local/api/saves/${fix.saveA}/workflow/${workflowId}/draft`,
        { expectedRevision: 1, proposal: null },
        "r5-7-patch-null",
      ),
      idParams(fix.saveA, workflowId),
    );
    expect(rNullProposal.status).toBe(400);
    const bNull = (await rNullProposal.json()) as any;
    expect(bNull.data.errorCode).toBe("PAYLOAD_INCOMPLETE");
    expect(bNull.data.missing).toEqual(["proposal"]);

    const row = await getWorkflow(workflowId);
    expect(row.status).toBe("draft");
    expect(row.revision).toBe(1);
    expect((row.actionPayload as Record<string, unknown>).argv).toBeUndefined();
  });

  it("R5-8: amount 空白/负数/非数字、target 以 - 开头 → PAYLOAD_INVALID，一律零写", async () => {
    const workflowId = await createDraft({ summary: "只给摘要", target: null, details: "无参数" }, "r5-8-key");
    const before = await snapshotSave(fix.saveA);

    const cases: Array<Record<string, unknown>> = [
      { kind: "edict_act", type: "拨款", target: "户部", amount: "" },
      { kind: "edict_act", type: "拨款", target: "户部", amount: "   " },
      { kind: "edict_act", type: "拨款", target: "户部", amount: -5 },
      { kind: "edict_act", type: "拨款", target: "户部", amount: 0 },
      { kind: "edict_act", type: "拨款", target: "户部", amount: "abc" },
      { kind: "edict_act", type: "拨款", target: "户部", amount: "12万" },
      { kind: "edict_act", type: "拨款", target: "-force", amount: 100 },
    ];
    for (let i = 0; i < cases.length; i++) {
      const res = await postPayload(
        plainPostRequest(
          `http://local/api/saves/${fix.saveA}/workflow/${workflowId}/payload`,
          { expectedRevision: 1, proposal: cases[i] },
        ),
        idParams(fix.saveA, workflowId),
      );
      expect(res.status).toBe(400);
      const body = (await res.json()) as any;
      expect(body.data.errorCode).toBe("PAYLOAD_INVALID");
    }

    const row = await getWorkflow(workflowId);
    expect(row.status).toBe("draft");
    expect(row.revision).toBe(1);
    expect((row.actionPayload as Record<string, unknown>).argv).toBeUndefined();
    await expectNoWorldWrites(before);
  });

  it("R5-9: 直接带合法 argv 的旧 payload 可批准，快照指纹与原载荷一致", async () => {
    const actionPayload = {
      summary: "旧式旨意",
      argv: ["act", "--type", "赏赐", "--target", "边军", "--amount", "1000"],
      note: "赏赐边军",
    };
    const oracleText = "赏赐边军银一千两";
    const [row] = await db
      .insert(governanceWorkflow)
      .values({
        saveId: fix.saveA,
        userId: fix.userA,
        sourceType: "chat",
        title: "旧式旨意",
        oracleText,
        actionPayload,
        status: "awaiting_review",
        revision: 1,
      })
      .returning();

    // R10：直接构造的旧载荷也必须先预览确认，才能批准。
    const confirmation = await previewAndConfirm(fix, row!.id, 1);
    const res = await postReview(
      jsonRequest(
        `http://local/api/saves/${fix.saveA}/workflow/${row!.id}/review`,
        { expectedRevision: 1, action: "approve", confirmationToken: confirmation.token },
        "r5-9-approve",
      ),
      idParams(fix.saveA, row!.id),
    );
    expect(res.status).toBe(200);
    const body = (await res.json()) as any;
    expect(body.data.status).toBe("approved");
    // 指纹按 DB 里 jsonb 回读后的载荷复算（jsonb 会重排键序，不能拿 JS 字面量顺序断言）。
    const storedBefore = await getWorkflow(row!.id);
    expect(body.data.approvedPayloadFp).toBe(
      payloadFingerprint({ oracleText: storedBefore.oracleText, actionPayload: storedBefore.actionPayload }),
    );
    expect(body.data.approvedOrgRevision).toBe(0);
    expect(body.data.approvedBy).toBe("emperor");

    const stored = await getWorkflow(row!.id);
    expect(stored.actionPayload).toEqual(actionPayload);
    expect(state.runTask).not.toHaveBeenCalled();
  });

  it("R5-10: 旧 summary-only 已批准行执行 400 且零写（不临时补参、不调模型/引擎）", async () => {
    const actionPayload = { summary: "历史摘要，没有可执行参数" };
    const oracleText = "历史口谕";
    const [row] = await db
      .insert(governanceWorkflow)
      .values({
        saveId: fix.saveA,
        userId: fix.userA,
        sourceType: "chat",
        title: "历史摘要事项",
        oracleText,
        actionPayload,
        status: "approved",
        revision: 2,
        approvedPayloadFp: payloadFingerprint({ oracleText, actionPayload }),
        approvedOrgRevision: 0,
        approvedBy: "emperor",
      })
      .returning();

    const before = await snapshotSave(fix.saveA);
    const res = await postExecute(
      jsonRequest(
        `http://local/api/saves/${fix.saveA}/workflow/${row!.id}/execute`,
        { expectedRevision: 2 },
        "r5-10-exec",
      ),
      idParams(fix.saveA, row!.id),
    );
    expect(res.status).toBe(400);
    const body = (await res.json()) as any;
    expect(body.code).toBe(2);

    const stored = await getWorkflow(row!.id);
    expect(stored.status).toBe("approved");
    expect(stored.executedVersion).toBeNull();
    expect(stored.executedLedgerKey).toBeNull();
    expect(stored.actionPayload).toEqual(actionPayload);
    expect(stored.revision).toBe(2);
    await expectNoWorldWrites(before);
    expect(state.callEngine).not.toHaveBeenCalled();
    expect(state.runTask).not.toHaveBeenCalled();
  });

  it("R5-11 (复审接缝): 已有 argv 的待御览行，PATCH 新 proposal 改金额必须覆盖生效", async () => {
    const oldArgv = ["act", "--type", "拨款", "--target", "户部", "--amount", "0.1", "--actor", "温若兰"];
    const [row] = await db
      .insert(governanceWorkflow)
      .values({
        saveId: fix.saveA,
        userId: fix.userA,
        sourceType: "chat",
        title: "已有 argv 的待御览草稿",
        oracleText: "拨银户部",
        actionPayload: {
          summary: "拟拨太仓银",
          target: "户部",
          details: "拨银一千两",
          argv: oldArgv,
          note: "旧金额",
        },
        status: "awaiting_review",
        revision: 1,
      })
      .returning();

    const rPatch = await patchDraft(
      patchRequest(
        `http://local/api/saves/${fix.saveA}/workflow/${row!.id}/draft`,
        {
          expectedRevision: 1,
          proposal: { kind: "edict_act", type: "拨款", target: "户部", amount: 2000, amount_unit: "两", actor: "温若兰" },
        },
        "r5-11-patch",
      ),
      idParams(fix.saveA, row!.id),
    );
    expect(rPatch.status).toBe(200);
    const bPatch = (await rPatch.json()) as any;
    expect(bPatch.data.status).toBe("awaiting_review");
    expect(bPatch.data.revision).toBe(2);
    expect(bPatch.data.actionPayload.argv).toEqual([
      "act",
      "--type",
      "拨款",
      "--target",
      "户部",
      "--amount",
      "0.2",
      "--actor",
      "温若兰",
    ]);

    const stored = await getWorkflow(row!.id);
    expect(stored.revision).toBe(2);
    expect((stored.actionPayload as Record<string, unknown>).argv).toEqual([
      "act",
      "--type",
      "拨款",
      "--target",
      "户部",
      "--amount",
      "0.2",
      "--actor",
      "温若兰",
    ]);

    // 再次预览并带新 proposal：必须返回新金额（而不是回放库里的 2000）。
    const rPreview = await postPayload(
      plainPostRequest(
        `http://local/api/saves/${fix.saveA}/workflow/${row!.id}/payload`,
        {
          expectedRevision: 2,
          proposal: { kind: "edict_act", type: "拨款", target: "户部", amount: 3000, amount_unit: "两", actor: "温若兰" },
        },
      ),
      idParams(fix.saveA, row!.id),
    );
    expect(rPreview.status).toBe(200);
    const bPreview = (await rPreview.json()) as any;
    expect(bPreview.data.revision).toBe(2);
    expect(bPreview.data.preview.argv).toEqual([
      "act",
      "--type",
      "拨款",
      "--target",
      "户部",
      "--amount",
      "0.3",
      "--actor",
      "温若兰",
    ]);
    expect(bPreview.data.actionPayload.argv).toEqual([
      "act",
      "--type",
      "拨款",
      "--target",
      "户部",
      "--amount",
      "0.3",
      "--actor",
      "温若兰",
    ]);

    // 预览零写：库中仍是 2000 / revision 2。
    const afterPreview = await getWorkflow(row!.id);
    expect(afterPreview.revision).toBe(2);
    expect((afterPreview.actionPayload as Record<string, unknown>).argv).toEqual([
      "act",
      "--type",
      "拨款",
      "--target",
      "户部",
      "--amount",
      "0.2",
      "--actor",
      "温若兰",
    ]);
    expect(state.runTask).not.toHaveBeenCalled();
  });

  it("R5-12 (复审接缝): 摘要+合法 proposal 草稿只 PATCH title 送审，approve 必须落库 argv 且可执行", async () => {
    const workflowId = await createDraft(
      { summary: "拟拨太仓银", target: "户部", details: "拨银一千两", proposal: PROPOSAL },
      "r5-12-key",
    );

    // 送审：不传 proposal、不传 argv，只改标题。
    const rPatch = await patchDraft(
      patchRequest(
        `http://local/api/saves/${fix.saveA}/workflow/${workflowId}/draft`,
        { expectedRevision: 1, title: "拨款户部谕" },
        "r5-12-patch",
      ),
      idParams(fix.saveA, workflowId),
    );
    expect(rPatch.status).toBe(200);

    const beforeApprove = await getWorkflow(workflowId);
    expect(beforeApprove.revision).toBe(2);
    expect((beforeApprove.actionPayload as Record<string, unknown>).argv).toBeUndefined();

    const confirmation = await previewAndConfirm(fix, workflowId, 2);
    const rApprove = await postReview(
      jsonRequest(
        `http://local/api/saves/${fix.saveA}/workflow/${workflowId}/review`,
        { expectedRevision: 2, action: "approve", confirmationToken: confirmation.token },
        "r5-12-approve",
      ),
      idParams(fix.saveA, workflowId),
    );
    expect(rApprove.status).toBe(200);
    const bApprove = (await rApprove.json()) as any;
    expect(bApprove.data.status).toBe("approved");
    expect(bApprove.data.revision).toBe(3);
    // 返回行必须带构建后的新 actionPayload。
    expect(bApprove.data.actionPayload.argv).toEqual(EXPECTED_ARGV);

    const approvedRow = await getWorkflow(workflowId);
    expect((approvedRow.actionPayload as Record<string, unknown>).argv).toEqual(EXPECTED_ARGV);
    expect(approvedRow.approvedPayloadFp).toBe(
      payloadFingerprint({ oracleText: approvedRow.oracleText, actionPayload: approvedRow.actionPayload }),
    );
    expect(approvedRow.approvedOrgRevision).toBe(0);
    expect(approvedRow.approvedBy).toBe("emperor");

    // 执行成功：证明批准指纹与库内载荷一致（否则 executor 会 fail-closed 退回御览）。
    state.callEngine.mockResolvedValueOnce({
      code: 0,
      stdout: "【旨意结算】拨款户部 1000 完毕\n",
      stderr: "",
      ms: 40,
      files: mockFiles({
        "world.json": { turn: 2, date: "1522-01-11", roster: [] },
        "log.md": "# 嘉靖元年春\n- 登极改元\n- 拨款户部\n",
        "backups/world-20261101120000000000-t0001.json": { turn: 1 },
      }),
    });
    const rExec = await postExecute(
      jsonRequest(
        `http://local/api/saves/${fix.saveA}/workflow/${workflowId}/execute`,
        { expectedRevision: 3 },
        "r5-12-exec",
      ),
      idParams(fix.saveA, workflowId),
    );
    expect(rExec.status).toBe(200);
    const bExec = (await rExec.json()) as any;
    expect(bExec.data.ok).toBe(true);
    expect(bExec.data.workflow.executedVersion).toBe(2);
    // approve 的构建、execute 都不调模型。
    expect(state.runTask).toHaveBeenCalledTimes(1);
    expect(state.callEngine).toHaveBeenCalledTimes(1);
  });

  it("R5-13 (复审接缝): 缺 amount 的 proposal 直接 approve 仍 400，载荷/快照/状态不变", async () => {
    const workflowId = await createDraft(
      {
        summary: "拟拨太仓银",
        target: "户部",
        details: "金额待定",
        proposal: { kind: "edict_act", type: "拨款", target: "户部" },
      },
      "r5-13-key",
    );
    const rPatch = await patchDraft(
      patchRequest(
        `http://local/api/saves/${fix.saveA}/workflow/${workflowId}/draft`,
        { expectedRevision: 1, title: "送审" },
        "r5-13-patch",
      ),
      idParams(fix.saveA, workflowId),
    );
    expect(rPatch.status).toBe(200);
    const before = await getWorkflow(workflowId);

    const rApprove = await postReview(
      jsonRequest(
        `http://local/api/saves/${fix.saveA}/workflow/${workflowId}/review`,
        { expectedRevision: 2, action: "approve" },
        "r5-13-approve",
      ),
      idParams(fix.saveA, workflowId),
    );
    expect(rApprove.status).toBe(400);
    const body = (await rApprove.json()) as any;
    expect(body.code).toBe(2);
    expect(body.data.errorCode).toBe("PAYLOAD_INCOMPLETE");
    expect(body.data.missing).toEqual(["amount"]);

    const after = await getWorkflow(workflowId);
    expect(after.status).toBe("awaiting_review");
    expect(after.revision).toBe(2);
    expect(after.actionPayload).toEqual(before.actionPayload);
    expect((after.actionPayload as Record<string, unknown>).argv).toBeUndefined();
    expect(after.approvedPayloadFp).toBeNull();
    expect(after.approvedOrgRevision).toBeNull();
    expect(after.approvedBy).toBeNull();
    expect(after.updatedAt.getTime()).toBe(before.updatedAt.getTime());
    expect(state.runTask).toHaveBeenCalledTimes(1);
    expect(state.callEngine).not.toHaveBeenCalled();
  });
});
