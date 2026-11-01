/**
 * T07 第二切片第三轮 R9/R10：原文绑定 + 预览确认闭环。
 *
 * 覆盖：
 * 1. 确认令牌纯函数：签发/验签、claim 绑定、过期、篡改、缺失、缺密钥 fail closed；
 * 2. approve 无 token → 400 CONFIRMATION_REQUIRED 且状态/revision/快照/载荷零改动；
 * 3. preview → confirm → approve 成功，approved_payload_fp 等于确认后的载荷指纹；
 * 4. PREVIEW_STALE：预览后改稿再确认必须 409，要求重新预览；
 * 5. 跨用户/跨工作流 token 一律拒绝（CONFIRMATION_INVALID / 404 隔离）；
 * 6. PATCH 新 proposal 使旧 token 失效，重新确认后可批准；
 * 7. R9 全链路：仅改原文 → 旧 argv/proposal 清空、旧 token 不能批准、直接
 *    actionPayload+oracleText 400；重新 PATCH proposal → confirm → approve →
 *    execute 新 argv 生效 → undo 后 workflow voided；
 * 8. 执行阶段不调模型（runTask 零调用）。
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

import { POST as postPayload } from "@/app/api/saves/[id]/workflow/[workflowId]/payload/route";
import { POST as postConfirm } from "@/app/api/saves/[id]/workflow/[workflowId]/payload/confirm/route";
import { POST as postReview } from "@/app/api/saves/[id]/workflow/[workflowId]/review/route";
import { POST as postExecute } from "@/app/api/saves/[id]/workflow/[workflowId]/execute/route";
import { PATCH as patchDraft } from "@/app/api/saves/[id]/workflow/[workflowId]/draft/route";
import { POST as postUndo } from "@/app/api/saves/[id]/undo/route";
import * as schema from "@/db/schema";
import { appUser, governanceWorkflow, save, saveFile } from "@/db/schema";
import { writeDir } from "@/engine-client/dir";
import { payloadFingerprint } from "@/lib/api";
import { ledgerKey } from "@/lib/org/changes/undo-ledger";
import {
  issuePayloadConfirmation,
  PAYLOAD_CONFIRMATION_TTL_MS,
  PAYLOAD_CONFIRMATION_TOKEN_MAX_LENGTH,
  PayloadConfirmationError,
  payloadConfirmationFingerprint,
  verifyPayloadConfirmation,
} from "@/lib/workflow/confirmation";

const clients: PGlite[] = [];
afterEach(async () => {
  for (const client of clients.splice(0)) await client.close();
});

interface Fixture {
  userA: string;
  userB: string;
  saveA: string;
  saveB: string;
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

function idParams(id: string, workflowId?: string): { params: Promise<{ id: string; workflowId: string }> } {
  return { params: Promise.resolve({ id, workflowId: workflowId ?? "" }) };
}

function mockFiles(files: Record<string, string | object>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(files)) {
    const str = typeof v === "string" ? v : JSON.stringify(v);
    out[k] = Buffer.from(str, "utf8").toString("base64");
  }
  return out;
}

/** 从 argv 中读取旗标值（同时支持 `--flag value` 与 `--flag=value`）。 */
function argvFlag(argv: unknown, flag: string): string | undefined {
  if (!Array.isArray(argv)) return undefined;
  for (let i = 0; i < argv.length; i++) {
    const token = argv[i];
    if (typeof token !== "string") continue;
    if (token === flag) return typeof argv[i + 1] === "string" ? (argv[i + 1] as string) : undefined;
    if (token.startsWith(`${flag}=`)) return token.slice(flag.length + 1);
  }
  return undefined;
}

/** 语义化断言 argv 关键字段（不绑定旗标顺序，便于 R78 调整构建顺序）。 */
function expectEdictArgv(
  argv: unknown,
  expected: { type: string; target: string; amount?: string; actor?: string },
): void {
  expect(Array.isArray(argv)).toBe(true);
  expect((argv as unknown[])[0]).toBe("act");
  expect(argvFlag(argv, "--type")).toBe(expected.type);
  expect(argvFlag(argv, "--target")).toBe(expected.target);
  expect(argvFlag(argv, "--amount")).toBe(expected.amount);
  expect(argvFlag(argv, "--actor")).toBe(expected.actor);
}

async function createFixture(db: PgliteDatabase<typeof schema>): Promise<Fixture> {
  const [uA] = await db.insert(appUser).values({ email: "confirm_user_a@example.com" }).returning();
  const [uB] = await db.insert(appUser).values({ email: "confirm_user_b@example.com" }).returning();
  const userA = uA!.id;
  const userB = uB!.id;

  const [sA] = await db
    .insert(save)
    .values({ userId: userA, name: "确认测试档A", rulesVersion: "v1.2-s0-a2f4c0c", version: 1 })
    .returning();
  const [sB] = await db
    .insert(save)
    .values({ userId: userB, name: "确认测试档B", rulesVersion: "v1.2-s0-a2f4c0c", version: 1 })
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

  for (const sid of [saveA, saveB]) {
    await db.transaction((tx) =>
      writeDir(tx, sid, {
        "world.json": Buffer.from(JSON.stringify(initialWorld, null, 2), "utf8"),
        "log.md": Buffer.from("# 嘉靖元年春\n- 登极改元\n", "utf8"),
      }),
    );
  }

  return { userA, userB, saveA, saveB };
}

describe("R10 确认令牌纯函数", () => {
  const claim = {
    userId: "11111111-1111-4111-8111-111111111111",
    saveId: "22222222-2222-4222-8222-222222222222",
    workflowId: "33333333-3333-4333-8333-333333333333",
    revision: 2,
    oracleText: "着赏边军银一千两",
    actionPayload: { summary: "赏赐", argv: ["act", "--type", "赏赐", "--target", "边军", "--amount", "0.1"] },
  };

  it("签发/验签 roundtrip：fp 与 payloadConfirmationFingerprint 一致，30 分钟过期", () => {
    const now = 1_800_000_000_000;
    const issued = issuePayloadConfirmation(claim, now);
    expect(issued.payloadFp).toBe(payloadConfirmationFingerprint(claim));
    expect(issued.expiresAt).toBe(now + PAYLOAD_CONFIRMATION_TTL_MS);
    expect(issued.token.length).toBeGreaterThan(0);
    expect(issued.token.length).toBeLessThanOrEqual(PAYLOAD_CONFIRMATION_TOKEN_MAX_LENGTH);
    // 令牌形状：base64url(body).base64url(hmac)
    expect(issued.token.split(".")).toHaveLength(2);

    const verified = verifyPayloadConfirmation(claim, issued.token, now + 1000);
    expect(verified.payloadFp).toBe(issued.payloadFp);
    expect(verified.issuedAt).toBe(now);
    expect(verified.expiresAt).toBe(now + PAYLOAD_CONFIRMATION_TTL_MS);
  });

  it("超过 30 分钟 → CONFIRMATION_EXPIRED；未带令牌 → CONFIRMATION_REQUIRED", () => {
    const now = 1_800_000_000_000;
    const issued = issuePayloadConfirmation(claim, now);
    try {
      verifyPayloadConfirmation(claim, issued.token, now + PAYLOAD_CONFIRMATION_TTL_MS + 1);
      throw new Error("应当过期");
    } catch (err) {
      expect(err).toBeInstanceOf(PayloadConfirmationError);
      expect((err as PayloadConfirmationError).errorCode).toBe("CONFIRMATION_EXPIRED");
    }

    try {
      verifyPayloadConfirmation(claim, undefined, now);
      throw new Error("应当拒绝");
    } catch (err) {
      expect(err).toBeInstanceOf(PayloadConfirmationError);
      expect((err as PayloadConfirmationError).errorCode).toBe("CONFIRMATION_REQUIRED");
    }
  });

  it("claim 任一字段不符 / 签名被篡改 → CONFIRMATION_INVALID", () => {
    const now = 1_800_000_000_000;
    const issued = issuePayloadConfirmation(claim, now);

    const variants = [
      { ...claim, revision: claim.revision + 1 },
      { ...claim, oracleText: "篡改后的原文" },
      { ...claim, actionPayload: { ...claim.actionPayload, argv: ["act", "--type", "赏赐"] } },
      { ...claim, workflowId: "44444444-4444-4444-8444-444444444444" },
      { ...claim, userId: "55555555-5555-4555-8555-555555555555" },
    ];
    for (const variant of variants) {
      expect(() => verifyPayloadConfirmation(variant, issued.token, now)).toThrow(PayloadConfirmationError);
    }

    const tampered = `${issued.token.slice(0, -2)}${issued.token.endsWith("aa") ? "bb" : "aa"}`;
    expect(() => verifyPayloadConfirmation(claim, tampered, now)).toThrow(PayloadConfirmationError);
  });

  it("线上缺 APP_SECRET 时 fail closed（不签发、不认可）", () => {
    const previousVercel = process.env.VERCEL;
    const previousSecret = process.env.APP_SECRET;
    delete process.env.APP_SECRET;
    process.env.VERCEL = "1";
    try {
      try {
        issuePayloadConfirmation(claim, 1_800_000_000_000);
        throw new Error("缺密钥仍签发了令牌");
      } catch (err) {
        expect(err).toBeInstanceOf(PayloadConfirmationError);
      }
      try {
        verifyPayloadConfirmation(claim, "whatever.token", 1_800_000_000_000);
        throw new Error("缺密钥仍认可令牌");
      } catch (err) {
        expect(err).toBeInstanceOf(PayloadConfirmationError);
      }
    } finally {
      if (previousVercel === undefined) delete process.env.VERCEL;
      else process.env.VERCEL = previousVercel;
      if (previousSecret === undefined) delete process.env.APP_SECRET;
      else process.env.APP_SECRET = previousSecret;
    }
  });
});

describe("R10 确认闭环（路由 + 数据库）", () => {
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

  async function getWorkflow(id: string) {
    const [row] = await db.select().from(governanceWorkflow).where(eq(governanceWorkflow.id, id));
    return row!;
  }

  async function insertAwaitingWorkflow(options?: {
    oracleText?: string;
    actionPayload?: Record<string, unknown>;
    revision?: number;
    saveId?: string;
    userId?: string;
  }): Promise<string> {
    const [row] = await db
      .insert(governanceWorkflow)
      .values({
        saveId: options?.saveId ?? fix.saveA,
        userId: options?.userId ?? fix.userA,
        sourceType: "chat",
        title: "确认闭环测试事项",
        oracleText: options?.oracleText ?? "着赏边军银一千两",
        actionPayload: options?.actionPayload ?? {
          summary: "赏赐边军",
          target: "边军",
          details: "赏银一千两",
          argv: ["act", "--type", "赏赐", "--target", "边军", "--amount", "0.1"],
          note: "赏赐边军",
        },
        status: "awaiting_review",
        revision: options?.revision ?? 1,
      })
      .returning();
    return row!.id;
  }

  async function previewAndConfirm(
    workflowId: string,
    options?: { expectedRevision?: number; proposal?: unknown },
  ): Promise<{ token: string; previewPayloadFp: string; body: any }> {
    const expectedRevision = options?.expectedRevision ?? (await getWorkflow(workflowId)).revision;
    const requestBody: Record<string, unknown> = { expectedRevision };
    if (options?.proposal !== undefined) requestBody.proposal = options.proposal;

    const rPreview = await postPayload(
      plainPostRequest(
        `http://local/api/saves/${fix.saveA}/workflow/${workflowId}/payload`,
        requestBody,
      ),
      idParams(fix.saveA, workflowId),
    );
    expect(rPreview.status).toBe(200);
    const bPreview = (await rPreview.json()) as any;
    expect(typeof bPreview.data.previewPayloadFp).toBe("string");

    const rConfirm = await postConfirm(
      plainPostRequest(
        `http://local/api/saves/${fix.saveA}/workflow/${workflowId}/payload/confirm`,
        {
          expectedRevision,
          previewPayloadFp: bPreview.data.previewPayloadFp,
          ...(options?.proposal !== undefined ? { proposal: options.proposal } : {}),
        },
      ),
      idParams(fix.saveA, workflowId),
    );
    expect(rConfirm.status).toBe(200);
    const bConfirm = (await rConfirm.json()) as any;
    expect(bConfirm.data.previewPayloadFp).toBe(bPreview.data.previewPayloadFp);
    return {
      token: bConfirm.data.confirmationToken as string,
      previewPayloadFp: bConfirm.data.previewPayloadFp as string,
      body: bConfirm,
    };
  }

  async function approve(
    saveId: string,
    workflowId: string,
    expectedRevision: number,
    token?: string,
    key = `approve-${workflowId}`,
  ) {
    return postReview(
      jsonRequest(
        `http://local/api/saves/${saveId}/workflow/${workflowId}/review`,
        {
          expectedRevision,
          action: "approve",
          ...(token ? { confirmationToken: token } : {}),
        },
        key,
      ),
      idParams(saveId, workflowId),
    );
  }

  function mockEdictExecution() {
    state.callEngine.mockResolvedValueOnce({
      code: 0,
      stdout: "【旨意结算】执行完毕\n",
      stderr: "",
      ms: 40,
      files: mockFiles({
        "world.json": { turn: 2, date: "1522-01-11", roster: [] },
        "log.md": "# 嘉靖元年春\n- 登极改元\n- 旨意结算\n",
        "backups/world-20261101120000000000-t0001.json": { turn: 1 },
      }),
    });
  }

  async function executeWorkflow(workflowId: string, expectedRevision: number, key = `exec-${workflowId}`) {
    return postExecute(
      jsonRequest(
        `http://local/api/saves/${fix.saveA}/workflow/${workflowId}/execute`,
        { expectedRevision },
        key,
      ),
      idParams(fix.saveA, workflowId),
    );
  }

  it("approve 无 token → 400 CONFIRMATION_REQUIRED，状态/revision/快照/载荷零改动", async () => {
    const workflowId = await insertAwaitingWorkflow();
    const before = await getWorkflow(workflowId);

    const res = await approve(fix.saveA, workflowId, 1);
    expect(res.status).toBe(400);
    const body = (await res.json()) as any;
    expect(body.ok).toBe(false);
    expect(body.code).toBe(2);
    expect(body.data.errorCode).toBe("CONFIRMATION_REQUIRED");

    const after = await getWorkflow(workflowId);
    expect(after.status).toBe("awaiting_review");
    expect(after.revision).toBe(before.revision);
    expect(after.actionPayload).toEqual(before.actionPayload);
    expect(after.approvedPayloadFp).toBeNull();
    expect(after.approvedOrgRevision).toBeNull();
    expect(after.approvedBy).toBeNull();
    expect(after.updatedAt.getTime()).toBe(before.updatedAt.getTime());
    expect(state.callEngine).not.toHaveBeenCalled();
    expect(state.runTask).not.toHaveBeenCalled();
  });

  it("preview → confirm → approve 成功，approved_payload_fp 等于确认载荷指纹；execute 不调模型", async () => {
    const workflowId = await insertAwaitingWorkflow();
    const before = await getWorkflow(workflowId);

    const confirmed = await previewAndConfirm(workflowId, { expectedRevision: 1 });
    // 确认返回的是玩家预览到的那份载荷。
    expect(confirmed.body.data.actionPayload).toEqual(before.actionPayload);
    expect(confirmed.token.length).toBeLessThanOrEqual(PAYLOAD_CONFIRMATION_TOKEN_MAX_LENGTH);
    expect(confirmed.body.data.expiresAt).toBeGreaterThan(Date.now());

    const res = await approve(fix.saveA, workflowId, 1, confirmed.token);
    expect(res.status).toBe(200);
    const body = (await res.json()) as any;
    expect(body.data.status).toBe("approved");
    expect(body.data.revision).toBe(2);

    const stored = await getWorkflow(workflowId);
    expect(stored.status).toBe("approved");
    // 批准快照必须由确认后的载荷计算（jsonb 回读后复算）。
    expect(stored.approvedPayloadFp).toBe(
      payloadFingerprint({ oracleText: stored.oracleText, actionPayload: stored.actionPayload }),
    );
    expect(stored.approvedOrgRevision).toBe(0);
    expect(stored.approvedBy).toBe("emperor");
    expect(stored.actionPayload).toEqual(before.actionPayload);

    // 执行阶段只读已批准载荷、不调模型。
    mockEdictExecution();
    const rExec = await executeWorkflow(workflowId, 2);
    expect(rExec.status).toBe(200);
    const bExec = (await rExec.json()) as any;
    expect(bExec.data.ok).toBe(true);
    expect(bExec.data.workflow.executedVersion).toBe(2);
    expect(bExec.data.workflow.executedLedgerKey).toBe(ledgerKey(fix.saveA, 2));
    expect(state.runTask).not.toHaveBeenCalled();
    expect(state.callEngine).toHaveBeenCalledTimes(1);
    const engineCall = state.callEngine.mock.calls[0]![0] as { argv: string[] };
    // 执行器把已批准 argv 原样交给引擎（引擎自身可能追加 --note 等结算参数）。
    const storedArgv = (stored.actionPayload as Record<string, unknown>).argv as string[];
    expect(engineCall.argv.slice(0, storedArgv.length)).toEqual(storedArgv);
    expectEdictArgv(engineCall.argv, { type: "赏赐", target: "边军", amount: "0.1" });
  });

  it("PREVIEW_STALE：预览后改稿（revision/载荷变化）再确认必须 409，要求重新预览", async () => {
    const workflowId = await insertAwaitingWorkflow({
      actionPayload: {
        summary: "赏赐边军",
        target: "边军",
        details: "赏银一千两",
        proposal: { kind: "edict_act", type: "赏赐", target: "边军", amount: 1000, amount_unit: "两" },
      },
    });

    const rPreview = await postPayload(
      plainPostRequest(
        `http://local/api/saves/${fix.saveA}/workflow/${workflowId}/payload`,
        { expectedRevision: 1 },
      ),
      idParams(fix.saveA, workflowId),
    );
    expect(rPreview.status).toBe(200);
    const bPreview = (await rPreview.json()) as any;

    // 预览之后玩家又改了提案（revision+1、载荷变化）。
    const rPatch = await patchDraft(
      patchRequest(
        `http://local/api/saves/${fix.saveA}/workflow/${workflowId}/draft`,
        {
          expectedRevision: 1,
          proposal: { kind: "edict_act", type: "赏赐", target: "边军", amount: 2000, amount_unit: "两" },
        },
        "stale-patch",
      ),
      idParams(fix.saveA, workflowId),
    );
    expect(rPatch.status).toBe(200);

    // 用旧 previewPayloadFp 确认（不带 expectedRevision，让服务端按「重建结果」判定）。
    const rConfirm = await postConfirm(
      plainPostRequest(
        `http://local/api/saves/${fix.saveA}/workflow/${workflowId}/payload/confirm`,
        { previewPayloadFp: bPreview.data.previewPayloadFp },
      ),
      idParams(fix.saveA, workflowId),
    );
    expect(rConfirm.status).toBe(409);
    const bConfirm = (await rConfirm.json()) as any;
    expect(bConfirm.data.errorCode).toBe("PREVIEW_STALE");

    // 零写：库中仍是 r2 且未批准。
    const stored = await getWorkflow(workflowId);
    expect(stored.status).toBe("awaiting_review");
    expect(stored.revision).toBe(2);
    expect(stored.approvedPayloadFp).toBeNull();
  });

  it("跨用户 / 跨工作流 token 一律拒绝", async () => {
    const workflowA = await insertAwaitingWorkflow();
    const tokenA = (await previewAndConfirm(workflowA, { expectedRevision: 1 })).token;

    // 1) 跨工作流：同一用户的另一条工作流，载荷相同但 claim.workflowId 不同。
    const workflowB = await insertAwaitingWorkflow({ oracleText: "着赏边军银一千两" });
    const resCrossWorkflow = await approve(fix.saveA, workflowB, 1, tokenA, "cross-workflow");
    expect(resCrossWorkflow.status).toBe(400);
    const bCrossWorkflow = (await resCrossWorkflow.json()) as any;
    expect(bCrossWorkflow.data.errorCode).toBe("CONFIRMATION_INVALID");

    // 2) 跨用户：用户 B 访问用户 A 的工作流 → 404 隔离。
    state.userId = fix.userB;
    const resCrossUser = await approve(fix.saveB, workflowA, 1, tokenA, "cross-user");
    expect(resCrossUser.status).toBe(404);

    // 3) 手动签发给别的用户/工作流组合的 token → 400 CONFIRMATION_INVALID。
    const rowB = await getWorkflow(workflowB);
    const forged = issuePayloadConfirmation({
      userId: fix.userB,
      saveId: fix.saveA,
      workflowId: workflowB,
      revision: rowB.revision,
      oracleText: rowB.oracleText,
      actionPayload: rowB.actionPayload,
    });
    state.userId = fix.userA;
    const resForged = await approve(fix.saveA, workflowB, 1, forged.token, "forged-user");
    expect(resForged.status).toBe(400);
    const bForged = (await resForged.json()) as any;
    expect(bForged.data.errorCode).toBe("CONFIRMATION_INVALID");
  });

  it("PATCH 新 proposal 后旧 token 失效；重新 confirm 后批准成功", async () => {
    const workflowId = await insertAwaitingWorkflow({
      actionPayload: {
        summary: "赏赐边军",
        target: "边军",
        details: "赏银一千两",
        proposal: { kind: "edict_act", type: "赏赐", target: "边军", amount: 1000, amount_unit: "两" },
      },
    });

    const confirmedV1 = await previewAndConfirm(workflowId, { expectedRevision: 1 });
    expectEdictArgv(confirmedV1.body.data.actionPayload.argv, {
      type: "赏赐",
      target: "边军",
      amount: "0.1",
    });

    const rPatch = await patchDraft(
      patchRequest(
        `http://local/api/saves/${fix.saveA}/workflow/${workflowId}/draft`,
        {
          expectedRevision: 1,
          proposal: { kind: "edict_act", type: "赏赐", target: "边军", amount: 2000, amount_unit: "两" },
        },
        "reproposal-patch",
      ),
      idParams(fix.saveA, workflowId),
    );
    expect(rPatch.status).toBe(200);
    const bPatch = (await rPatch.json()) as any;
    expect(bPatch.data.revision).toBe(2);
    expectEdictArgv(bPatch.data.actionPayload.argv, {
      type: "赏赐",
      target: "边军",
      amount: "0.2",
    });

    // 旧 token 绑定 r1+旧载荷，r2 必须拒绝且零改动。
    const resOldToken = await approve(fix.saveA, workflowId, 2, confirmedV1.token, "old-token");
    expect(resOldToken.status).toBe(400);
    const bOldToken = (await resOldToken.json()) as any;
    expect(bOldToken.data.errorCode).toBe("CONFIRMATION_INVALID");
    const untouched = await getWorkflow(workflowId);
    expect(untouched.status).toBe("awaiting_review");
    expect(untouched.revision).toBe(2);
    expect(untouched.approvedPayloadFp).toBeNull();

    // 新 revision 下重新预览确认 → 批准成功，载荷为新提案。
    const confirmedV2 = await previewAndConfirm(workflowId, { expectedRevision: 2 });
    expectEdictArgv(confirmedV2.body.data.actionPayload.argv, {
      type: "赏赐",
      target: "边军",
      amount: "0.2",
    });
    const res = await approve(fix.saveA, workflowId, 2, confirmedV2.token, "new-token");
    expect(res.status).toBe(200);
    const stored = await getWorkflow(workflowId);
    expect(stored.status).toBe("approved");
    expectEdictArgv((stored.actionPayload as Record<string, unknown>).argv, {
      type: "赏赐",
      target: "边军",
      amount: "0.2",
    });
    expect(stored.approvedPayloadFp).toBe(
      payloadFingerprint({ oracleText: stored.oracleText, actionPayload: stored.actionPayload }),
    );
  });

  it("R9 全链路：改原文清空旧 argv/proposal、旧 token 失效、直接 actionPayload 400；重新提案→确认→批准→执行→撤销", async () => {
    const workflowId = await insertAwaitingWorkflow({
      oracleText: "着赏边军银一千两",
      actionPayload: {
        summary: "赏赐边军",
        target: "边军",
        details: "赏银一千两",
        argv: ["act", "--type", "赏赐", "--target", "边军", "--amount", "0.1"],
        proposal: { kind: "edict_act", type: "赏赐", target: "边军", amount: 1000, amount_unit: "两" },
        note: "赏赐边军",
      },
    });
    const oldToken = (await previewAndConfirm(workflowId, { expectedRevision: 1 })).token;

    // 1) 仅改原文：旧 argv/ops/proposal 必须立即清空，摘要保留。
    const rPatchOracle = await patchDraft(
      patchRequest(
        `http://local/api/saves/${fix.saveA}/workflow/${workflowId}/draft`,
        { expectedRevision: 1, oracleText: "取消赏赐，改为拨款户部一千两" },
        "r9-oracle-patch",
      ),
      idParams(fix.saveA, workflowId),
    );
    expect(rPatchOracle.status).toBe(200);
    const bPatchOracle = (await rPatchOracle.json()) as any;
    expect(bPatchOracle.data.revision).toBe(2);
    const stripped = bPatchOracle.data.actionPayload as Record<string, unknown>;
    expect(stripped.argv).toBeUndefined();
    expect(stripped.ops).toBeUndefined();
    expect(stripped.proposal).toBeUndefined();
    expect(stripped.note).toBeUndefined();
    expect(stripped.summary).toBe("赏赐边军");
    expect(stripped.target).toBe("边军");
    expect(stripped.details).toBe("赏银一千两");

    // 2) 旧 token 不能批准（载荷已不可执行；即便可执行，revision 也已变）。
    const resOldToken = await approve(fix.saveA, workflowId, 2, oldToken, "r9-old-token");
    expect(resOldToken.status).toBe(400);
    const bOldToken = (await resOldToken.json()) as any;
    expect(["PAYLOAD_INCOMPLETE", "CONFIRMATION_INVALID"]).toContain(bOldToken.data.errorCode);
    const afterOldToken = await getWorkflow(workflowId);
    expect(afterOldToken.status).toBe("awaiting_review");
    expect(afterOldToken.revision).toBe(2);
    expect(afterOldToken.approvedPayloadFp).toBeNull();

    // 3) 同一 PATCH 里直接带 actionPayload 改原文 → 400，不许绕过重新确认。
    const rDirect = await patchDraft(
      patchRequest(
        `http://local/api/saves/${fix.saveA}/workflow/${workflowId}/draft`,
        {
          expectedRevision: 2,
          oracleText: "再改一次原文",
          actionPayload: {
            summary: "绕过确认",
            argv: ["act", "--type", "赏赐", "--target", "边军", "--amount", "0.1"],
          },
        },
        "r9-direct-payload",
      ),
      idParams(fix.saveA, workflowId),
    );
    expect(rDirect.status).toBe(400);
    const bDirect = (await rDirect.json()) as any;
    expect(bDirect.code).toBe(2);
    expect(bDirect.data.errorCode).toBe("ORACLE_TEXT_CHANGED_REEXECUTE");
    const afterDirect = await getWorkflow(workflowId);
    expect(afterDirect.revision).toBe(2);
    expect(afterDirect.oracleText).toBe("取消赏赐，改为拨款户部一千两");

    // 4) 重新 PATCH 新 proposal（改成拨款，主办温若兰）→ 确定性重建 argv。
    const rReproposal = await patchDraft(
      patchRequest(
        `http://local/api/saves/${fix.saveA}/workflow/${workflowId}/draft`,
        {
          expectedRevision: 2,
          proposal: {
            kind: "edict_act",
            type: "拨款",
            target: "户部",
            amount: 1000,
            amount_unit: "两",
            actor: "温若兰",
          },
        },
        "r9-reproposal",
      ),
      idParams(fix.saveA, workflowId),
    );
    expect(rReproposal.status).toBe(200);
    const bReproposal = (await rReproposal.json()) as any;
    expect(bReproposal.data.revision).toBe(3);
    expectEdictArgv(bReproposal.data.actionPayload.argv, {
      type: "拨款",
      target: "户部",
      amount: "0.1",
      actor: "温若兰",
    });

    // 5) 重新预览确认 → 批准（指纹=确认载荷）→ 执行新 argv 生效。
    const confirmed = await previewAndConfirm(workflowId, { expectedRevision: 3 });
    const rApprove = await approve(fix.saveA, workflowId, 3, confirmed.token, "r9-approve");
    expect(rApprove.status).toBe(200);
    const approved = await getWorkflow(workflowId);
    expect(approved.status).toBe("approved");
    expect(approved.revision).toBe(4);
    expect(approved.approvedPayloadFp).toBe(
      payloadFingerprint({ oracleText: approved.oracleText, actionPayload: approved.actionPayload }),
    );
    expectEdictArgv((approved.actionPayload as Record<string, unknown>).argv, {
      type: "拨款",
      target: "户部",
      amount: "0.1",
      actor: "温若兰",
    });

    mockEdictExecution();
    const rExec = await executeWorkflow(workflowId, 4, "r9-exec");
    expect(rExec.status).toBe(200);
    const bExec = (await rExec.json()) as any;
    expect(bExec.data.ok).toBe(true);
    expect(bExec.data.workflow.executedVersion).toBe(2);
    expect(state.callEngine).toHaveBeenCalledTimes(1);
    const engineCall = state.callEngine.mock.calls[0]![0] as { argv: string[] };
    expectEdictArgv(engineCall.argv, { type: "拨款", target: "户部", amount: "0.1", actor: "温若兰" });
    expect(state.runTask).not.toHaveBeenCalled();

    // 6) 撤销后 workflow voided（执行过的旧事项与撤销来源绑定）。
    state.callEngine.mockResolvedValueOnce({
      code: 0,
      stdout: "撤销成功\n",
      stderr: "",
      ms: 40,
      files: mockFiles({
        "world.json": { turn: 1, date: "1522-01-01" },
        "log.md": "# 嘉靖元年春\n- 登极改元\n",
      }),
    });
    const rUndo = await postUndo(
      jsonRequest(`http://local/api/saves/${fix.saveA}/undo`, {}, "r9-undo"),
      idParams(fix.saveA),
    );
    expect(rUndo.status).toBe(200);
    const voided = await getWorkflow(workflowId);
    expect(voided.status).toBe("voided");
    expect(voided.executedVersion).toBe(2);
    expect(state.runTask).not.toHaveBeenCalled();
  });
});
