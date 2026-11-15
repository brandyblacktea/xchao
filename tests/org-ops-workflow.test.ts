import { PGlite } from "@electric-sql/pglite";
import { and, eq } from "drizzle-orm";
import { drizzle, type PgliteDatabase } from "drizzle-orm/pglite";
import { drizzle as drizzlePostgres } from "drizzle-orm/postgres-js";
import { migrate } from "drizzle-orm/pglite/migrator";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import postgres from "postgres";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({
  db: null as unknown,
  userId: "",
  userRole: "player" as "admin" | "player",
  runTask: vi.fn(),
  routeAvailability: vi.fn(),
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

import * as schema from "@/db/schema";
import {
  appUser,
  conversation,
  eventLog,
  governanceWorkflow,
  message,
  save,
  saveFile,
} from "@/db/schema";
import { loadFiles, writeDir } from "@/engine-client/dir";
import { trialRunEngine } from "@/engine-client/trial-run";
import { resolveOrgTrialRun } from "@/lib/workflow/org-preview";
import { buildExecutablePayload } from "@/lib/workflow/payload";
import { payloadFingerprint } from "@/lib/api";
import { registerOrgModuleForTest } from "@/lib/org-ops/registry";
import { POST as postPayload } from "@/app/api/saves/[id]/workflow/[workflowId]/payload/route";
import { POST as postConfirm } from "@/app/api/saves/[id]/workflow/[workflowId]/payload/confirm/route";
import { POST as postReview } from "@/app/api/saves/[id]/workflow/[workflowId]/review/route";
import { POST as postExecute } from "@/app/api/saves/[id]/workflow/[workflowId]/execute/route";

const clients: PGlite[] = [];
afterEach(async () => {
  for (const client of clients.splice(0)) await client.close();
});

const pgUrl =
  process.env.TEST_DATABASE_URL ??
  process.env.DATABASE_URL ??
  "postgres://antigravity@127.0.0.1:5432/xchao_check";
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

interface Fixture {
  userA: string;
  saveA: string;
  convA: string;
  msgA: string;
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

function plainPostRequest(url: string, body: unknown): Request {
  return new Request(url, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
}

function idParams(saveId: string, workflowId: string) {
  return { params: Promise.resolve({ id: saveId, workflowId }) };
}

let baseWorldWithZh: Record<string, any>;

beforeAll(async () => {
  const dir = mkdtempSync(path.join(tmpdir(), "xchao-test-zh-"));
  try {
    const file = path.join(dir, "world.json");
    execFileSync("python3", ["sim.py", "--world", file, "init", "--force", "--p4"]);
    execFileSync("python3", ["sim.py", "--world", file, "zh", "on", "--by", "测试初始化"]);
    baseWorldWithZh = JSON.parse(readFileSync(file, "utf8")) as Record<string, any>;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}, 30_000);

async function createFixture(db: PgliteDatabase<typeof schema>): Promise<Fixture> {
  const [u] = await db
    .insert(appUser)
    .values({ email: "user_zh@test.local", role: "player" })
    .returning();
  const userId = u!.id;

  const [s] = await db
    .insert(save)
    .values({
      userId,
      name: "总会测试档",
      rulesVersion: "v1.2-s0-test",
      version: 1,
    })
    .returning();
  const saveId = s!.id;

  await db.transaction((tx) =>
    writeDir(tx, saveId, {
      "world.json": Buffer.from(JSON.stringify(baseWorldWithZh, null, 2), "utf8"),
      "log.md": Buffer.from("# 嘉靖元年春\n- 登极改元\n", "utf8"),
    }),
  );

  const [c] = await db
    .insert(conversation)
    .values({
      userId,
      saveId,
      kind: "direct",
      characterId: "c_linzhixia",
      characterName: "林知夏",
      status: "active",
      summonNo: 1,
      title: "总会商议",
    })
    .returning();

  const [m] = await db
    .insert(message)
    .values({
      conversationId: c!.id,
      userId,
      saveId,
      role: "character",
      characterId: "c_linzhixia",
      body: "臣妾参见皇上。总会初立，请皇上圣裁。",
      seq: 1,
      summonNo: 1,
      roundNo: 1,
      idempotencyKey: "k-zh-msg-1",
      status: "done",
    })
    .returning();

  return {
    userA: userId,
    saveA: saveId,
    convA: c!.id,
    msgA: m!.id,
  };
}

describe("T07 组织经营：总会（edict_org）试跑、确认与真实引擎执行集成", () => {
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
    state.routeAvailability.mockResolvedValue("available");
    state.fetchEngineMeta.mockResolvedValue({
      rosterFacs: {},
      rosterDefaults: {},
      cfgSpec: [],
    });
  });

  // 1. 试跑零落盘与类型纯粹性断言
  it("试跑零落盘：trialRunEngine 只返回 stdout/stderr/rc，不返回 files，且 DB 存档版本与文件零变动", async () => {
    const beforeSave = await db.query.save.findFirst({
      where: eq(save.id, fix.saveA),
    });
    const beforeFiles = await db.query.saveFile.findMany({
      where: eq(saveFile.saveId, fix.saveA),
    });

    const trial = await trialRunEngine({
      saveId: fix.saveA,
      argv: ["zh", "inject", "10", "--by", "圣裁（网页口谕）"],
      dbOrTx: db,
    });

    expect(trial.status).toBe("ok");
    if (trial.status === "ok") {
      expect(trial.rc).toBe(0);
      expect(trial.stdout).toContain("内帑注资总会10.0万两");
      // 关键断言：返回结果严格不包含 files 属性，防止意外回写落盘
      expect("files" in trial).toBe(false);
    }

    const afterSave = await db.query.save.findFirst({
      where: eq(save.id, fix.saveA),
    });
    const afterFiles = await db.query.saveFile.findMany({
      where: eq(saveFile.saveId, fix.saveA),
    });

    // 版本零变动
    expect(afterSave!.version).toBe(beforeSave!.version);
    // 文件完全一致
    expect(afterFiles.length).toBe(beforeFiles.length);
    for (const bf of beforeFiles) {
      const af = afterFiles.find((f) => f.path === bf.path);
      expect(af).toBeDefined();
      expect(af!.sha256).toBe(bf.sha256);
      expect(af!.size).toBe(bf.size);
    }
  });

  // 2. 预览路由与确认路由返回试跑结果、提取主办人/加签人、固定仅供参考
  it("预览与确认路由：真实试跑成功提取主办人与加签人，返回固定仅供参考提示", async () => {
    // 注入总会草稿：竞拍置产
    const proposal = {
      kind: "edict_org",
      org: "zonghui",
      op: "bid",
      params: {
        name: "货栈甲",
        need: 5,
        prov: "浙江",
        kind: "货栈",
      },
      note: "竞拍浙江货栈",
    };

    const built = buildExecutablePayload({}, proposal);
    expect(built.ok).toBe(true);
    if (!built.ok) return;

    // 先注资让总会有银库
    const tempInject = await trialRunEngine({
      saveId: fix.saveA,
      argv: ["zh", "inject", "10", "--by", "圣裁（网页口谕）"],
      dbOrTx: db,
    });
    expect(tempInject.status).toBe("ok");

    // 真正把注资落到世界里，以便随后的 bid 试跑成功
    const files = await loadFiles(db, fix.saveA, ["world.json"]);
    const w = JSON.parse(files["world.json"]!.toString("utf8"));
    w.zh.cash = 10.0;
    await db.transaction((tx) =>
      writeDir(tx, fix.saveA, {
        "world.json": Buffer.from(JSON.stringify(w), "utf8"),
      }),
    );

    const [wf] = await db
      .insert(governanceWorkflow)
      .values({
        saveId: fix.saveA,
        userId: fix.userA,
        sourceType: "chat",
        sourceMessageId: fix.msgA,
        title: "竞拍浙江货栈",
        oracleText: "准在浙江置办货栈",
        actionPayload: built.actionPayload,
        status: "draft",
        revision: 1,
      })
      .returning();

    // 1. 调用 payload 预览路由
    const rPreview = await postPayload(
      plainPostRequest(`http://local/api/saves/${fix.saveA}/workflow/${wf!.id}/payload`, {
        expectedRevision: 1,
      }),
      idParams(fix.saveA, wf!.id),
    );
    expect(rPreview.status).toBe(200);
    const bPreview = (await rPreview.json()) as any;
    expect(bPreview.ok).toBe(true);
    expect(bPreview.data.preview.text).toContain("总会竞拍置产：名称 货栈甲");
    expect(bPreview.data.preview.notes).toContain("仅供参考，执行时以当时的总会账为准");
    expect(bPreview.data.preview.trialRun.ok).toBe(true);
    expect(bPreview.data.preview.trialRun.host).toBe("林知夏");
    expect(bPreview.data.preview.trialRun.cosigner).toBe("苏婉诗");
    expect(bPreview.data.undoBlocked).toBe(false);

    // 2. 调用 payload confirm 确认路由
    const rConfirm = await postConfirm(
      plainPostRequest(`http://local/api/saves/${fix.saveA}/workflow/${wf!.id}/payload/confirm`, {
        expectedRevision: 1,
        previewPayloadFp: bPreview.data.previewPayloadFp,
      }),
      idParams(fix.saveA, wf!.id),
    );
    expect(rConfirm.status).toBe(200);
    const bConfirm = (await rConfirm.json()) as any;
    expect(bConfirm.ok).toBe(true);
    expect(bConfirm.data.confirmationToken).toBeTruthy();
    expect(bConfirm.data.undoBlocked).toBe(false);
  });

  // 3. 不可收回标识（undoBlocked）
  it("undoBlocked：当 world.auto.last_kind 为 tick 时标记不可收回", async () => {
    // 模拟推进过 tick 的世界
    const files = await loadFiles(db, fix.saveA, ["world.json"]);
    const w = JSON.parse(files["world.json"]!.toString("utf8"));
    w.auto = { last_kind: "tick", seq: 1 };
    await db.transaction((tx) =>
      writeDir(tx, fix.saveA, {
        "world.json": Buffer.from(JSON.stringify(w), "utf8"),
      }),
    );

    const res = await resolveOrgTrialRun(fix.saveA, ["zh", "inject", "10"], db);
    expect(res).not.toBeNull();
    expect(res!.undoBlocked).toBe(true);
    expect(res!.notes).toContain("批准后此项不可收回");
  });

  // 4. 引擎不可达兜底
  it("引擎不可达时降级并标记未经引擎核对", async () => {
    // 传入不存在的存档 ID 模拟加载/运行失败
    const res = await resolveOrgTrialRun("00000000-0000-0000-0000-000000000000", ["zh", "inject", "10"], db);
    expect(res).not.toBeNull();
    expect(res!.trialRun.ok).toBe(false);
    expect(res!.trialRun.unreachable).toBe(true);
    expect(res!.trialRun.unverified).toBe(true);
    expect(res!.notes).toContain("未经引擎核对");
  });

  // 5. 真实引擎全链路执行成功（POST /execute）
  it("真实引擎执行成功：落账更新世界，写入 executedVersion 与 event_log", async () => {
    const proposal = {
      kind: "edict_org",
      org: "zonghui",
      op: "inject",
      params: { amount: 10 },
      note: "注资总会十万两",
    };
    const built = buildExecutablePayload({}, proposal);
    expect(built.ok).toBe(true);
    if (!built.ok) return;

    const [wf] = await db
      .insert(governanceWorkflow)
      .values({
        saveId: fix.saveA,
        userId: fix.userA,
        sourceType: "chat",
        sourceMessageId: fix.msgA,
        title: "注资总会",
        oracleText: "注资总会十万两",
        actionPayload: built.actionPayload,
        status: "awaiting_review",
        revision: 1,
      })
      .returning();

    // 预览并确认
    const rPreview = await postPayload(
      plainPostRequest(`http://local/api/saves/${fix.saveA}/workflow/${wf!.id}/payload`, {
        expectedRevision: 1,
      }),
      idParams(fix.saveA, wf!.id),
    );
    const bPreview = (await rPreview.json()) as any;

    const rConfirm = await postConfirm(
      plainPostRequest(`http://local/api/saves/${fix.saveA}/workflow/${wf!.id}/payload/confirm`, {
        expectedRevision: 1,
        previewPayloadFp: bPreview.data.previewPayloadFp,
      }),
      idParams(fix.saveA, wf!.id),
    );
    const bConfirm = (await rConfirm.json()) as any;

    // 批准工作流
    const rReview = await postReview(
      jsonRequest(
        `http://local/api/saves/${fix.saveA}/workflow/${wf!.id}/review`,
        {
          expectedRevision: 1,
          action: "approve",
          confirmationToken: bConfirm.data.confirmationToken,
        },
        "k-review-inject",
      ),
      idParams(fix.saveA, wf!.id),
    );
    expect(rReview.status).toBe(200);
    const bReview = (await rReview.json()) as any;
    expect(bReview.data.status).toBe("approved");

    // 执行工作流
    const rExec = await postExecute(
      jsonRequest(
        `http://local/api/saves/${fix.saveA}/workflow/${wf!.id}/execute`,
        { expectedRevision: 2 },
        "k-exec-inject",
      ),
      idParams(fix.saveA, wf!.id),
    );
    expect(rExec.status).toBe(200);
    const bExec = (await rExec.json()) as any;
    expect(bExec.ok).toBe(true);
    expect(bExec.data.replayed).toBe(false);
    expect(bExec.data.workflow.executedVersion).toBe(2);

    // 验证世界落盘
    const files = await loadFiles(db, fix.saveA, ["world.json"]);
    const w = JSON.parse(files["world.json"]!.toString("utf8"));
    expect(w.zh.cash).toBe(10.0);
    expect(w.nt).toBe(140.0);

    // 验证 event_log
    const logs = await db.query.eventLog.findMany({
      where: eq(eventLog.saveId, fix.saveA),
    });
    expect(logs.length).toBeGreaterThan(0);
    const zhLog = logs.find((l) => l.line.includes("注资总会"));
    expect(zhLog).toBeDefined();

    // 同键幂等重试回放
    const rExecReplay = await postExecute(
      jsonRequest(
        `http://local/api/saves/${fix.saveA}/workflow/${wf!.id}/execute`,
        { expectedRevision: 2 },
        "k-exec-inject",
      ),
      idParams(fix.saveA, wf!.id),
    );
    expect(rExecReplay.status).toBe(200);
    const bExecReplay = (await rExecReplay.json()) as any;
    expect(bExecReplay.data.replayed).toBe(true);
  });

  // 6. 真实引擎执行失败回滚与不落 executedVersion
  it("真实引擎执行失败：引擎拒绝时回滚事务，不递增存档版本，不写 executedVersion", async () => {
    // 总会银库当前只有 0，直接竞拍 9999 万两必失败
    const proposal = {
      kind: "edict_org",
      org: "zonghui",
      op: "bid",
      params: {
        name: "巨型码头",
        need: 9999,
        prov: "浙江",
        kind: "码头地",
      },
      note: "无款竞拍",
    };
    const built = buildExecutablePayload({}, proposal);
    expect(built.ok).toBe(true);
    if (!built.ok) return;

    const [wf] = await db
      .insert(governanceWorkflow)
      .values({
        saveId: fix.saveA,
        userId: fix.userA,
        sourceType: "chat",
        sourceMessageId: fix.msgA,
        title: "无款竞拍",
        oracleText: "置办巨型码头",
        actionPayload: built.actionPayload,
        status: "draft",
        revision: 1,
      })
      .returning();

    // 绕过 review 批准快照直接设置 approved 与合法 fp
    const fp = payloadFingerprint({
      oracleText: "置办巨型码头",
      actionPayload: built.actionPayload,
    });
    await db
      .update(governanceWorkflow)
      .set({
        status: "approved",
        approvedPayloadFp: fp,
        approvedBy: "emperor",
        approvedOrgRevision: 0,
        revision: 2,
      })
      .where(eq(governanceWorkflow.id, wf!.id));

    const beforeSave = await db.query.save.findFirst({
      where: eq(save.id, fix.saveA),
    });

    // 执行
    const rExec = await postExecute(
      jsonRequest(
        `http://local/api/saves/${fix.saveA}/workflow/${wf!.id}/execute`,
        { expectedRevision: 2 },
        "k-exec-fail",
      ),
      idParams(fix.saveA, wf!.id),
    );
    expect(rExec.status).toBe(409);

    const afterSave = await db.query.save.findFirst({
      where: eq(save.id, fix.saveA),
    });
    expect(afterSave!.version).toBe(beforeSave!.version);

    const wfRow = await db.query.governanceWorkflow.findFirst({
      where: eq(governanceWorkflow.id, wf!.id),
    });
    expect(wfRow!.executedVersion).toBeNull();
  });

  // 7. 篡改 argv 导致指纹不匹配被 409 拦截
  it("指纹防篡改：批准后若 actionPayload.argv 被篡改，执行时 409 PAYLOAD_FINGERPRINT_MISMATCH 拦截", async () => {
    const proposal = {
      kind: "edict_org",
      org: "zonghui",
      op: "inject",
      params: { amount: 10 },
      note: "注资十万两",
    };
    const built = buildExecutablePayload({}, proposal);
    expect(built.ok).toBe(true);
    if (!built.ok) return;

    const fp = payloadFingerprint({
      oracleText: "注资十万两",
      actionPayload: built.actionPayload,
    });

    const [wf] = await db
      .insert(governanceWorkflow)
      .values({
        saveId: fix.saveA,
        userId: fix.userA,
        sourceType: "chat",
        sourceMessageId: fix.msgA,
        title: "注资",
        oracleText: "注资十万两",
        // 恶意篡改为注资 100 万两
        actionPayload: {
          argv: ["zh", "inject", "100", "--by", "圣裁（网页口谕）"],
        },
        approvedPayloadFp: fp,
        approvedBy: "emperor",
        approvedOrgRevision: 0,
        status: "approved",
        revision: 2,
      })
      .returning();

    const rExec = await postExecute(
      jsonRequest(
        `http://local/api/saves/${fix.saveA}/workflow/${wf!.id}/execute`,
        { expectedRevision: 2 },
        "k-exec-tamper",
      ),
      idParams(fix.saveA, wf!.id),
    );
    expect(rExec.status).toBe(409);
    const bExec = (await rExec.json()) as any;
    expect(bExec.error).toContain("指纹不符");
  });

  // 8. 执行时严格白名单复验：即使库中已有不合规 argv 且批准指纹匹配，执行时依然坚决拦截拒绝
  it("执行时严格白名单复验：即使库中已有不合规 argv 且批准指纹匹配，执行时依然坚决 400 拦截、零写库", async () => {
    const badCases = [
      {
        argv: ["zh", "load", "/etc/passwd", "--by", "圣裁（网页口谕）"],
        expected: "zh load 命令涉及文件读取，严禁开放",
      },
      {
        argv: ["zh", "rule", "set", "big", "0", "--by", "圣裁（网页口谕）"],
        expected: "zh rule 命令未开放",
      },
      {
        argv: ["zh", "inject", "5", "--by", "恶意出处"],
        expected: "--by 由服务端指定，不接受客户端传入",
      },
      {
        argv: ["zh", "on", "--by", "圣裁（网页口谕）"],
        expected: "zh on 命令未开放",
      },
    ];

    for (let i = 0; i < badCases.length; i++) {
      const { argv: badArgv, expected: expectedErr } = badCases[i]!;

      // 记录执行前状态：存档版本与存档文件
      const [beforeSave] = await db
        .select()
        .from(save)
        .where(eq(save.id, fix.saveA));
      const beforeVersion = beforeSave!.version;
      const beforeFiles = await loadFiles(db, fix.saveA, ["world.json"]);

      const actionPayload = { argv: badArgv };
      const oracleText = `非法组织命令测试 ${i}: ${badArgv.join(" ")}`;
      // 恶意或历史绕过构建器存入：批准指纹完全匹配 actionPayload
      const fp = payloadFingerprint({
        oracleText,
        actionPayload,
      });

      const [msg] = await db
        .insert(message)
        .values({
          conversationId: fix.convA,
          userId: fix.userA,
          saveId: fix.saveA,
          role: "player",
          body: `非法命令 ${i}`,
          seq: 100 + i,
          summonNo: 1,
          roundNo: 10 + i,
          idempotencyKey: `k-msg-bad-${i}`,
        })
        .returning();

      const [wf] = await db
        .insert(governanceWorkflow)
        .values({
          saveId: fix.saveA,
          userId: fix.userA,
          sourceType: "chat",
          sourceMessageId: msg!.id,
          title: `恶意命令-${i}`,
          oracleText,
          actionPayload,
          approvedPayloadFp: fp,
          approvedBy: "emperor",
          approvedOrgRevision: 0,
          status: "approved",
          revision: 2,
        })
        .returning();

      const rExec = await postExecute(
        jsonRequest(
          `http://local/api/saves/${fix.saveA}/workflow/${wf!.id}/execute`,
          { expectedRevision: 2 },
          `k-exec-bad-argv-${i}`,
        ),
        idParams(fix.saveA, wf!.id),
      );

      // 验证执行器在锁内入引擎前调用 parseZhArgvStrict 拦截，返回 400
      expect(rExec.status).toBe(400);
      const bExec = (await rExec.json()) as any;
      expect(bExec.ok).toBe(false);
      expect(bExec.code).toBe(2);
      expect(bExec.error).toContain(expectedErr);

      // 验证零写库：存档版本未变、存档文件未变、workflow.executedVersion 为 null
      const [afterSave] = await db
        .select()
        .from(save)
        .where(eq(save.id, fix.saveA));
      expect(afterSave!.version).toBe(beforeVersion);

      const afterFiles = await loadFiles(db, fix.saveA, ["world.json"]);
      expect(afterFiles["world.json"]).toEqual(beforeFiles["world.json"]);

      const [wfRow] = await db
        .select()
        .from(governanceWorkflow)
        .where(eq(governanceWorkflow.id, wf!.id));
      expect(wfRow!.executedVersion).toBeNull();
      expect(wfRow!.status).toBe("approved");
    }
  });

  // 9. 假组织模块测试：零侵入验证
  it("假组织模块：通过 registerOrgModuleForTest 注册新模块，全流程零改动核心代码", async () => {
    const unregister = registerOrgModuleForTest({
      id: "neiwufu",
      engineVerb: "nwf",
      isEnabled: () => true,
      ops: [
        {
          key: "procure",
          label: "内务府采买",
          params: [
            {
              name: "item",
              label: "物品",
              type: "string",
              required: true,
              description: "采买物品",
            },
            {
              name: "qty",
              label: "数量",
              type: "number",
              required: true,
              description: "采买数量",
            },
          ],
          requiredPosts: ["内务府总管"],
          cosign: false,
          resolveHost: () => "李公公",
          buildArgv: (params) => [
            "nwf",
            "procure",
            String(params.item),
            "--qty",
            String(params.qty),
          ],
        },
      ],
      parseArgvStrict: (argv) => {
        if (argv[0] !== "nwf" || argv[1] !== "procure") {
          throw new Error("无效的内务府命令");
        }
        return { canonicalArgv: argv, op: "procure" };
      },
      summarize: () => "内务府总管负责皇家采买",
      promptHint: "内务府采买：item 物品，qty 数量",
    });

    try {
      const proposal = {
        kind: "edict_org",
        org: "neiwufu",
        op: "procure",
        params: { item: "贡茶", qty: 20 },
        note: "采买贡茶",
      };

      const built = buildExecutablePayload({}, proposal);
      expect(built.ok).toBe(true);
      if (!built.ok) return;

      expect(built.preview.text).toContain("neiwufu·内务府采买");
      expect(built.preview.argv).toEqual(["nwf", "procure", "贡茶", "--qty", "20"]);

      const [wf] = await db
        .insert(governanceWorkflow)
        .values({
          saveId: fix.saveA,
          userId: fix.userA,
          sourceType: "chat",
          sourceMessageId: fix.msgA,
          title: "内务府采买",
          oracleText: "采买贡茶二十斤",
          actionPayload: built.actionPayload,
          status: "draft",
          revision: 1,
        })
        .returning();

      // 预览路由验证：走通 resolveOrgTrialRun
      const rPreview = await postPayload(
        plainPostRequest(`http://local/api/saves/${fix.saveA}/workflow/${wf!.id}/payload`, {
          expectedRevision: 1,
        }),
        idParams(fix.saveA, wf!.id),
      );
      expect(rPreview.status).toBe(200);
      const bPreview = (await rPreview.json()) as any;
      expect(bPreview.ok).toBe(true);
      expect(bPreview.data.preview.text).toContain("内务府采买");
    } finally {
      unregister();
    }
  });

  // 8.5 请求体里塞 _world:{cos:{}} 也不能绕过商号开启前置门禁
  it("工作流 payload 路由：存档未开启商号时，请求体夹带 _world: { cos: {} } 也不能绕过 isEnabled 门禁", async () => {
    // 存档当前 world.json 仅有 zh，没有 cos
    const files = await loadFiles(db, fix.saveA, ["world.json"]);
    const w = JSON.parse(files["world.json"]!.toString("utf8"));
    expect(w.cos).toBeUndefined();

    // 创建一个包含 co_invest 意图的草稿
    const [wf] = await db
      .insert(governanceWorkflow)
      .values({
        saveId: fix.saveA,
        userId: fix.userA,
        sourceType: "chat",
        sourceMessageId: fix.msgA,
        title: "投资商号",
        oracleText: "总会投资商号 C01",
        actionPayload: {},
        status: "draft",
        revision: 1,
      })
      .returning();

    // 客户端试图在请求体与提案里注入伪造的 _world: { cos: {} }
    const rBypass = await postPayload(
      plainPostRequest(`http://local/api/saves/${fix.saveA}/workflow/${wf!.id}/payload`, {
        expectedRevision: 1,
        _world: { cos: { list: [{ id: "C01" }] } },
        proposal: {
          kind: "edict_org",
          org: "zonghui",
          op: "co_invest",
          params: {
            coId: "C01",
            pct: 10,
            _world: { cos: {} },
          },
          _world: { cos: {} },
        },
      }),
      idParams(fix.saveA, wf!.id),
    );

    // 服务端必须读取真实的存档世界并拒绝，返回 400 与 "请先开启商号名册"
    expect(rBypass.status).toBe(400);
    const bBypass = (await rBypass.json()) as any;
    expect(bBypass.ok).toBe(false);
    expect(bBypass.error).toContain("请先开启商号名册");
  });

  // 9. 真实 PostgreSQL 多连接与事务验证
  describe("真实 PostgreSQL 连接与事务验证", () => {
    it.skipIf(!pgAvailable)("在真实 PG 15 中端到端执行总会注资口谕", async () => {
      const sqlClient = postgres(pgUrl, { max: 2 });
      const realUserId = "00000000-0000-0000-0000-000000000088";
      const realSaveId = "e0000000-0000-0000-0000-000000000001";
      const realConvId = "e0000000-0000-0000-0000-000000000002";
      const realMsgId = "e0000000-0000-0000-0000-000000000003";
      const realWfId = "e0000000-0000-0000-0000-000000000004";

      const originalDb = state.db;
      const originalUserId = state.userId;

      try {
        await sqlClient`DELETE FROM idempotency WHERE user_id = ${realUserId}`;
        await sqlClient`DELETE FROM event_log WHERE save_id = ${realSaveId}`;
        await sqlClient`DELETE FROM governance_workflow WHERE save_id = ${realSaveId}`;
        await sqlClient`DELETE FROM save_file WHERE save_id = ${realSaveId}`;
        await sqlClient`DELETE FROM message WHERE conversation_id = ${realConvId}`;
        await sqlClient`DELETE FROM conversation WHERE id = ${realConvId}`;
        await sqlClient`DELETE FROM save WHERE id = ${realSaveId}`;
        await sqlClient`DELETE FROM app_user WHERE id = ${realUserId}`;

        await sqlClient`INSERT INTO app_user (id, email) VALUES (${realUserId}, 'realpg-zh@test.local') ON CONFLICT DO NOTHING`;
        await sqlClient`INSERT INTO save (id, user_id, name, rules_version, version) VALUES (${realSaveId}, ${realUserId}, 'PG ZH Save', 'test', 1)`;
        await sqlClient`INSERT INTO conversation (id, save_id, user_id, kind, character_id, character_name, status, summon_no)
          VALUES (${realConvId}, ${realSaveId}, ${realUserId}, 'direct', 'c_linzhixia', '林知夏', 'active', 1)`;
        await sqlClient`INSERT INTO message (id, conversation_id, save_id, user_id, seq, summon_no, round_no, idempotency_key, role, body, status)
          VALUES (${realMsgId}, ${realConvId}, ${realSaveId}, ${realUserId}, 1, 1, 1, 'k-real-zh-msg', 'player', '注资总会', 'done')`;

        const realDb = drizzlePostgres(sqlClient, { schema });
        state.db = realDb;
        state.userId = realUserId;

        // 写入初始 world.json
        await realDb.transaction((tx) =>
          writeDir(tx, realSaveId, {
            "world.json": Buffer.from(JSON.stringify(baseWorldWithZh, null, 2), "utf8"),
            "log.md": Buffer.from("# 嘉靖元年春\n- 登极改元\n", "utf8"),
          }),
        );

        const proposal = {
          kind: "edict_org",
          org: "zonghui",
          op: "inject",
          params: { amount: 5 },
          note: "真实PG注资五万两",
        };
        const built = buildExecutablePayload({}, proposal);
        expect(built.ok).toBe(true);
        if (!built.ok) return;

        await sqlClient`INSERT INTO governance_workflow (
          id, save_id, user_id, source_type, source_message_id, source_mode, title, oracle_text,
          action_payload, status, revision, updated_at
        ) VALUES (
          ${realWfId}, ${realSaveId}, ${realUserId}, 'chat', ${realMsgId}, 'single_message', '真实PG注资', '注资总会五万两',
          ${JSON.stringify(built.actionPayload)}::jsonb, 'awaiting_review', 1, NOW()
        )`;

        // 预览与确认
        const rPreview = await postPayload(
          plainPostRequest(`http://local/api/saves/${realSaveId}/workflow/${realWfId}/payload`, {
            expectedRevision: 1,
          }),
          idParams(realSaveId, realWfId),
        );
        expect(rPreview.status).toBe(200);
        const bPreview = (await rPreview.json()) as any;

        const rConfirm = await postConfirm(
          plainPostRequest(`http://local/api/saves/${realSaveId}/workflow/${realWfId}/payload/confirm`, {
            expectedRevision: 1,
            previewPayloadFp: bPreview.data.previewPayloadFp,
          }),
          idParams(realSaveId, realWfId),
        );
        expect(rConfirm.status).toBe(200);
        const bConfirm = (await rConfirm.json()) as any;

        // 批准
        const rReview = await postReview(
          jsonRequest(
            `http://local/api/saves/${realSaveId}/workflow/${realWfId}/review`,
            {
              expectedRevision: 1,
              action: "approve",
              confirmationToken: bConfirm.data.confirmationToken,
            },
            "k-real-zh-approve",
          ),
          idParams(realSaveId, realWfId),
        );
        expect(rReview.status).toBe(200);

        // 执行
        const rExec = await postExecute(
          jsonRequest(
            `http://local/api/saves/${realSaveId}/workflow/${realWfId}/execute`,
            { expectedRevision: 2 },
            "k-real-zh-exec",
          ),
          idParams(realSaveId, realWfId),
        );
        expect(rExec.status).toBe(200);
        const bExec = (await rExec.json()) as any;
        expect(bExec.ok).toBe(true);
        expect(bExec.data.workflow.executedVersion).toBe(2);

        // 验证真实 PG 中的 save 与 world_state / save_file
        const [savedSave] = await sqlClient`SELECT version FROM save WHERE id = ${realSaveId}`;
        expect(savedSave?.version).toBe("2");

        const [savedWf] = await sqlClient`SELECT executed_version, status FROM governance_workflow WHERE id = ${realWfId}`;
        expect(savedWf?.executed_version).toBe("2");
        expect(savedWf?.status).toBe("approved");
      } finally {
        state.db = originalDb;
        state.userId = originalUserId;
        await sqlClient`DELETE FROM idempotency WHERE user_id = ${realUserId}`.catch(() => {});
        await sqlClient`DELETE FROM event_log WHERE save_id = ${realSaveId}`.catch(() => {});
        await sqlClient`DELETE FROM governance_workflow WHERE save_id = ${realSaveId}`.catch(() => {});
        await sqlClient`DELETE FROM save_file WHERE save_id = ${realSaveId}`.catch(() => {});
        await sqlClient`DELETE FROM message WHERE conversation_id = ${realConvId}`.catch(() => {});
        await sqlClient`DELETE FROM conversation WHERE id = ${realConvId}`.catch(() => {});
        await sqlClient`DELETE FROM save WHERE id = ${realSaveId}`.catch(() => {});
        await sqlClient`DELETE FROM app_user WHERE id = ${realUserId}`.catch(() => {});
        await sqlClient.end({ timeout: 5 }).catch(() => {});
      }
    });

    it.skipIf(!pgAvailable)(
      "在真实 PG 15 中验证执行时拦截坏 argv：库中匹配指纹的坏 argv 坚决在执行前 400 拦截、零写库",
      async () => {
        const sqlClient = postgres(pgUrl, { max: 2 });
        const realUserId = "00000000-0000-0000-0000-000000000089";
        const realSaveId = "e0000000-0000-0000-0000-000000000011";
        const realConvId = "e0000000-0000-0000-0000-000000000012";
        const realMsgId = "e0000000-0000-0000-0000-000000000013";
        const realWfId = "e0000000-0000-0000-0000-000000000014";

        const originalDb = state.db;
        const originalUserId = state.userId;

        try {
          await sqlClient`DELETE FROM idempotency WHERE user_id = ${realUserId}`;
          await sqlClient`DELETE FROM event_log WHERE save_id = ${realSaveId}`;
          await sqlClient`DELETE FROM governance_workflow WHERE save_id = ${realSaveId}`;
          await sqlClient`DELETE FROM save_file WHERE save_id = ${realSaveId}`;
          await sqlClient`DELETE FROM message WHERE conversation_id = ${realConvId}`;
          await sqlClient`DELETE FROM conversation WHERE id = ${realConvId}`;
          await sqlClient`DELETE FROM save WHERE id = ${realSaveId}`;
          await sqlClient`DELETE FROM app_user WHERE id = ${realUserId}`;

          await sqlClient`INSERT INTO app_user (id, email) VALUES (${realUserId}, 'realpg-bad-zh@test.local') ON CONFLICT DO NOTHING`;
          await sqlClient`INSERT INTO save (id, user_id, name, rules_version, version) VALUES (${realSaveId}, ${realUserId}, 'PG Bad ZH Save', 'test', 1)`;
          await sqlClient`INSERT INTO conversation (id, save_id, user_id, kind, character_id, character_name, status, summon_no)
            VALUES (${realConvId}, ${realSaveId}, ${realUserId}, 'direct', 'c_linzhixia', '林知夏', 'active', 1)`;
          await sqlClient`INSERT INTO message (id, conversation_id, save_id, user_id, seq, summon_no, round_no, idempotency_key, role, body, status)
            VALUES (${realMsgId}, ${realConvId}, ${realSaveId}, ${realUserId}, 1, 1, 1, 'k-real-bad-zh-msg', 'player', '恶意口谕', 'done')`;

          const realDb = drizzlePostgres(sqlClient, { schema });
          state.db = realDb;
          state.userId = realUserId;

          // 写入初始 world.json
          await realDb.transaction((tx) =>
            writeDir(tx, realSaveId, {
              "world.json": Buffer.from(JSON.stringify(baseWorldWithZh, null, 2), "utf8"),
              "log.md": Buffer.from("# 嘉靖元年春\n- 登极改元\n", "utf8"),
            }),
          );

          // 构造直接存库的恶意 load 指令并计算匹配的批准指纹
          const badArgv = ["zh", "load", "/etc/passwd", "--by", "圣裁（网页口谕）"];
          const actionPayload = { argv: badArgv };
          const oracleText = "读取敏感文件";
          const fp = payloadFingerprint({ oracleText, actionPayload });

          await sqlClient`INSERT INTO governance_workflow (
            id, save_id, user_id, source_type, source_message_id, source_mode, title, oracle_text,
            action_payload, approved_payload_fp, approved_by, approved_org_revision, status, revision, updated_at
          ) VALUES (
            ${realWfId}, ${realSaveId}, ${realUserId}, 'chat', ${realMsgId}, 'single_message', '恶意读取', ${oracleText},
            ${JSON.stringify(actionPayload)}::jsonb, ${fp}, 'emperor', 0, 'approved', 2, NOW()
          )`;

          const rExec = await postExecute(
            jsonRequest(
              `http://local/api/saves/${realSaveId}/workflow/${realWfId}/execute`,
              { expectedRevision: 2 },
              "k-real-bad-zh-exec",
            ),
            idParams(realSaveId, realWfId),
          );

          expect(rExec.status).toBe(400);
          const bExec = (await rExec.json()) as any;
          expect(bExec.ok).toBe(false);
          expect(bExec.code).toBe(2);
          expect(bExec.error).toContain("zh load 命令涉及文件读取，严禁开放");

          // 验证真实 PG 中的 save 与 world_state / save_file 零改动
          const [savedSave] = await sqlClient`SELECT version FROM save WHERE id = ${realSaveId}`;
          expect(savedSave?.version).toBe("1");

          const [savedWf] = await sqlClient`SELECT executed_version, status FROM governance_workflow WHERE id = ${realWfId}`;
          expect(savedWf?.executed_version).toBeNull();
          expect(savedWf?.status).toBe("approved");
        } finally {
          state.db = originalDb;
          state.userId = originalUserId;
          await sqlClient`DELETE FROM idempotency WHERE user_id = ${realUserId}`.catch(() => {});
          await sqlClient`DELETE FROM event_log WHERE save_id = ${realSaveId}`.catch(() => {});
          await sqlClient`DELETE FROM governance_workflow WHERE save_id = ${realSaveId}`.catch(() => {});
          await sqlClient`DELETE FROM save_file WHERE save_id = ${realSaveId}`.catch(() => {});
          await sqlClient`DELETE FROM message WHERE conversation_id = ${realConvId}`.catch(() => {});
          await sqlClient`DELETE FROM conversation WHERE id = ${realConvId}`.catch(() => {});
          await sqlClient`DELETE FROM save WHERE id = ${realSaveId}`.catch(() => {});
          await sqlClient`DELETE FROM app_user WHERE id = ${realUserId}`.catch(() => {});
          await sqlClient.end({ timeout: 5 }).catch(() => {});
        }
      },
    );
  });
});
