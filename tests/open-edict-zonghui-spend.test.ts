/**
 * 开放旨意 spend.src="总会" 网页接入专项真实引擎集成测试。
 *
 * 依据：spec/实施卡_开放旨意spend总会网页接入_2026-11-15.md、spec/SPEC.md §2.12。
 *
 * 特点：**不 mock `@/engine-client/client.callEngine` 也不 mock `@/ai/open-parse.checkPlan`**。
 * 全链路走 PGlite 真实迁移 + 真实 Next route handler（preview -> confirm -> review -> execute -> undo）
 * + 真实 Python 引擎子进程，并与同制品目录直调真实 Python 引擎（sim.py）逐项对照。
 */

import { PGlite } from "@electric-sql/pglite";
import { eq } from "drizzle-orm";
import { drizzle } from "drizzle-orm/pglite";
import { migrate } from "drizzle-orm/pglite/migrator";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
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
import { POST as postPayload } from "@/app/api/saves/[id]/workflow/[workflowId]/payload/route";
import { POST as postConfirm } from "@/app/api/saves/[id]/workflow/[workflowId]/payload/confirm/route";
import { POST as postReview } from "@/app/api/saves/[id]/workflow/[workflowId]/review/route";
import { POST as postExecute } from "@/app/api/saves/[id]/workflow/[workflowId]/execute/route";
import { POST as postUndo } from "@/app/api/saves/[id]/undo/route";
import { loadFiles, writeDir } from "@/engine-client/dir";
import { resolveArtifactExecution } from "@/lib/versioning/manifest";
import { payloadFingerprint } from "@/lib/api";
import { mapPayloadFromModel } from "@/lib/workflow/model-payload";
import { buildExecutablePayload } from "@/lib/workflow/payload";
import {
  buildStoryInterpretPrompt,
  buildSummonStoryInterpretPrompt,
  validateOpenEdictPlan,
} from "@/prompts/story-interpret";

const client = new PGlite();
const db = drizzle(client, { schema });

let ownerId = "";

/** 递归收集临时存档目录下所有相对路径及字节内容。 */
function collectDirFiles(rootDir: string, relPrefix = ""): Record<string, Buffer> {
  const out: Record<string, Buffer> = {};
  for (const name of readdirSync(rootDir)) {
    const full = path.join(rootDir, name);
    const rel = relPrefix ? `${relPrefix}/${name}` : name;
    if (statSync(full).isDirectory()) {
      Object.assign(out, collectDirFiles(full, rel));
    } else {
      out[rel] = readFileSync(full);
    }
  }
  return out;
}

/** 用指定规则制品目录初始化真实存档目录并按需修改世界后收集文件。 */
function buildRealEngineDir(opts: {
  artifactId?: string;
  initArgs?: string[];
  enableZh?: boolean;
  injectCash?: number;
  mutateWorld?: (w: Record<string, any>) => void;
}): { files: Record<string, Buffer>; world: Record<string, any>; artifactDir: string } {
  const { artifactDir } = resolveArtifactExecution(opts.artifactId, process.cwd());
  const simPath = path.join(artifactDir, "sim.py");
  const dir = mkdtempSync(path.join(tmpdir(), "xchao-zh-open-"));
  try {
    const worldPath = path.join(dir, "world.json");
    const initRes = spawnSync(
      "python3",
      [simPath, "--world", worldPath, "init", "--force", ...(opts.initArgs ?? [])],
      { cwd: artifactDir, encoding: "utf8" },
    );
    if (initRes.status !== 0) {
      throw new Error(`init 失败 rc=${initRes.status}: ${initRes.stdout} ${initRes.stderr}`);
    }
    if (opts.enableZh) {
      const onRes = spawnSync(
        "python3",
        [simPath, "--world", worldPath, "zh", "on", "--by", "圣裁（测试开启总会）"],
        { cwd: artifactDir, encoding: "utf8" },
      );
      if (onRes.status !== 0) {
        throw new Error(`zh on 失败 rc=${onRes.status}: ${onRes.stdout} ${onRes.stderr}`);
      }
    }
    if (opts.injectCash && opts.injectCash > 0) {
      const injRes = spawnSync(
        "python3",
        [simPath, "--world", worldPath, "zh", "inject", String(opts.injectCash), "--by", "圣裁（测试初始注资）"],
        { cwd: artifactDir, encoding: "utf8" },
      );
      if (injRes.status !== 0) {
        throw new Error(`zh inject 失败 rc=${injRes.status}: ${injRes.stdout} ${injRes.stderr}`);
      }
    }
    if (opts.mutateWorld) {
      const w = JSON.parse(readFileSync(worldPath, "utf8")) as Record<string, any>;
      opts.mutateWorld(w);
      writeFileSync(worldPath, JSON.stringify(w, null, 2), "utf8");
    }
    const world = JSON.parse(readFileSync(worldPath, "utf8")) as Record<string, any>;
    const files = collectDirFiles(dir);
    return { files, world, artifactDir };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/** 在同一制品目录中直接用文件快照调真实 sim.py（用于与网页端结果同源对照）。 */
function runDirectEngineFromFiles(
  artifactDir: string,
  files: Record<string, Buffer>,
  argv: string[],
): { code: number; stdout: string; stderr: string; world: Record<string, any> } {
  const simPath = path.join(artifactDir, "sim.py");
  const dir = mkdtempSync(path.join(tmpdir(), "xchao-zh-direct-"));
  try {
    for (const [rel, buf] of Object.entries(files)) {
      const dst = path.join(dir, ...rel.split("/"));
      const parent = path.dirname(dst);
      spawnSync("mkdir", ["-p", parent]);
      writeFileSync(dst, buf);
    }
    const worldPath = path.join(dir, "world.json");
    const res = spawnSync("python3", [simPath, "--world", worldPath, ...argv], {
      cwd: artifactDir,
      encoding: "utf8",
    });
    const world = JSON.parse(readFileSync(worldPath, "utf8")) as Record<string, any>;
    return {
      code: res.status ?? 1,
      stdout: res.stdout ?? "",
      stderr: res.stderr ?? "",
      world,
    };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/** 构造确定性世界变更钩子：清零省税与军费并留预置工程吸收随机贪墨，便于精确验证太仓/内帑是否被偷扣。 */
function zeroTaxDeterministicWorld(world: Record<string, any>): void {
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
}

async function createSaveFromFiles(opts: {
  name: string;
  files: Record<string, Buffer>;
  artifactId?: string;
  bindingExtra?: Record<string, unknown>;
}): Promise<string> {
  const rulesVersion = opts.artifactId ?? "v1.5-j1-aa0f6fa";
  const [row] = await db
    .insert(save)
    .values({ userId: ownerId, name: opts.name, rulesVersion, version: 1 })
    .returning();
  const saveId = row!.id;
  const allFiles: Record<string, Buffer> = { ...opts.files };
  if (opts.artifactId || opts.bindingExtra) {
    const { artifact } = resolveArtifactExecution(opts.artifactId, process.cwd());
    allFiles["system/version_binding.json"] = Buffer.from(
      JSON.stringify({
        artifactId: artifact.artifactId,
        pythonTreeDigest: artifact.pythonTreeDigest,
        dataFormatVersions: opts.bindingExtra ?? artifact.dataFormatVersions,
      }),
      "utf8",
    );
  }
  await db.transaction((tx) => writeDir(tx, saveId, allFiles));
  return saveId;
}

async function insertDraftWorkflow(
  saveId: string,
  title: string,
  oracleText: string,
  actionPayload: Record<string, unknown>,
  status: "draft" | "awaiting_review" | "approved" = "awaiting_review",
): Promise<{ workflowId: string; revision: number }> {
  const [inserted] = await db
    .insert(governanceWorkflow)
    .values({
      saveId,
      userId: ownerId,
      sourceType: "chat",
      title,
      oracleText,
      actionPayload,
      status,
      revision: status === "approved" ? 2 : 1,
      ...(status === "approved" ? { approvedBy: "emperor", approvedOrgRevision: 0 } : {}),
    })
    .returning();
  const workflowId = inserted!.id;
  if (status === "approved") {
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
  }
  return { workflowId, revision: inserted!.revision };
}

function postReq(url: string, body: unknown, idemKey?: string): Request {
  return new Request(url, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      ...(idemKey ? { "idempotency-key": idemKey } : {}),
    },
    body: JSON.stringify(body),
  });
}

async function loadWorld(saveId: string): Promise<Record<string, any>> {
  const files = await db.transaction((tx) => loadFiles(tx, saveId, ["world.json"]));
  return JSON.parse(files["world.json"]!.toString("utf8")) as Record<string, any>;
}

async function snapshot(saveId: string) {
  const [saveRow] = await db.select().from(save).where(eq(save.id, saveId));
  const files = await db.select().from(saveFile).where(eq(saveFile.saveId, saveId));
  const logs = await db.select().from(eventLog).where(eq(eventLog.saveId, saveId));
  const wfs = await db.select().from(governanceWorkflow).where(eq(governanceWorkflow.saveId, saveId));
  return {
    version: saveRow!.version,
    files: files
      .map((f) => ({ path: f.path, sha256: f.sha256 }))
      .sort((a, b) => a.path.localeCompare(b.path)),
    logCount: logs.length,
    wfs: wfs.map((w) => ({
      id: w.id,
      status: w.status,
      revision: w.revision,
      executedVersion: w.executedVersion,
    })),
  };
}

beforeAll(async () => {
  state.db = db;
  await migrate(db, { migrationsFolder: "drizzle" });
  const [user] = await db
    .insert(appUser)
    .values({ email: "zonghui-open-spend@test.invalid", role: "admin" })
    .returning();
  ownerId = user!.id;
  state.user = { id: ownerId, role: "admin" };
  state.meta.mockResolvedValue({ rosterFacs: {}, rosterDefaults: {}, cfgSpec: [] });
}, 30_000);

afterAll(async () => {
  await client.close();
});

describe("开放旨意 spend.src='总会' 网页接入与真实引擎对照验收", () => {
  it("1. 总会合法来源正例：提示词、方案校验、model-payload、结构化/既有 open argv 均放行且保留 src='总会'", async () => {
    const singlePrompt = buildStoryInterpretPrompt({
      speechText: "着由总会出资修通州水次仓，交顾惜珠督办。",
    }).user;
    expect(singlePrompt).toContain("太仓/内帑/太仓粮/总会");
    expect(singlePrompt).toContain("选总会时以当前存档是否开启总会及引擎预览为准");
    expect(singlePrompt).not.toContain("本单不改");

    const summonPrompt = buildSummonStoryInterpretPrompt({
      mode: "summon",
      turns: [{ role: "player", body: "用总会银子修通州水次仓，顾惜珠去办" }],
    }).user;
    expect(summonPrompt).toContain("太仓/内帑/太仓粮/总会");
    expect(summonPrompt).toContain("选总会时以当前存档是否开启总会及引擎预览为准");

    const plan = {
      title: "总会修通州仓",
      actor: "顾惜珠",
      ops: [
        { op: "spend", src: "总会" },
        { op: "project", name: "通州水次仓", kind: "工程", tier: "中" },
      ],
    };
    const planCheck = validateOpenEdictPlan(plan);
    expect(planCheck.valid).toBe(true);

    // 真实引擎世界 + 真实 checkPlan（不 mock）
    const { world } = buildRealEngineDir({ injectCash: 50 });
    const mapped = await mapPayloadFromModel(
      {
        summary: "由总会出资修通州水次仓",
        proposal: { kind: "edict_open", plan },
      },
      {
        saveId: "00000000-0000-0000-0000-000000000001",
        oracleText: "着由总会出资修通州水次仓",
        world,
      },
    );
    expect(mapped.proposal).toBeDefined();
    expect((mapped.proposal as any).plan.ops[0]).toEqual({ op: "spend", src: "总会" });

    // 结构化 proposal 路径
    const builtFromProposal = buildExecutablePayload({}, mapped.proposal);
    expect(builtFromProposal.ok).toBe(true);
    if (builtFromProposal.ok) {
      const argv = builtFromProposal.actionPayload.argv as string[];
      expect(argv[0]).toBe("open");
      const canonicalPlan = JSON.parse(argv[2]!);
      expect(canonicalPlan.ops[0]).toEqual({ op: "spend", src: "总会" });
    }

    // 既有 open argv 路径（即使原计划含外层空白也能保持一致）
    const builtFromArgv = buildExecutablePayload({
      argv: ["open", "--plan", JSON.stringify(plan)],
    });
    expect(builtFromArgv.ok).toBe(true);
    if (builtFromArgv.ok) {
      const argv = builtFromArgv.actionPayload.argv as string[];
      const parsedPlan = JSON.parse(argv[2]!);
      expect(parsedPlan.ops[0]).toEqual({ op: "spend", src: "总会" });
    }
  });

  it("2. 非法来源、模型填金额、超过四原语全链路拒绝；旧三来源行为不变", async () => {
    for (const badSrc of ["兵", "", "  ", undefined, 123, null] as unknown[]) {
      const ops = [
        badSrc === undefined ? { op: "spend" } : { op: "spend", src: badSrc },
        { op: "story" },
      ];
      const badPlan = { title: "非法来源测试", actor: "顾惜珠", ops };
      expect(validateOpenEdictPlan(badPlan).valid).toBe(false);

      const mapped = await mapPayloadFromModel({
        summary: "非法来源",
        proposal: { kind: "edict_open", plan: badPlan },
      });
      expect(mapped.proposal).toBeUndefined();
      expect(mapped.rejectReason).toBe("此旨不可办理：spend.src 仅支持 太仓/内帑/太仓粮/总会。");

      const builtProposal = buildExecutablePayload({}, { kind: "edict_open", plan: badPlan });
      expect(builtProposal.ok).toBe(false);
      if (!builtProposal.ok) expect(builtProposal.errorCode).toBe("PAYLOAD_INVALID");

      const builtArgv = buildExecutablePayload({
        argv: ["open", "--plan", JSON.stringify(badPlan)],
      });
      expect(builtArgv.ok).toBe(false);
      if (!builtArgv.ok) expect(builtArgv.errorCode).toBe("PAYLOAD_INVALID");
    }

    // 模型填金额 / amt 仍拒绝
    const numericAmtPlan = {
      title: "私填金额",
      actor: "顾惜珠",
      ops: [{ op: "spend", src: "总会", amt: 30 }, { op: "story" }],
    };
    expect(validateOpenEdictPlan(numericAmtPlan).valid).toBe(false);
    const builtNum = buildExecutablePayload({}, { kind: "edict_open", plan: numericAmtPlan });
    expect(builtNum.ok).toBe(false);

    // 超过四原语仍拒绝
    const fiveOpsPlan = {
      title: "超限五项",
      actor: "顾惜珠",
      ops: [
        { op: "spend", src: "总会" },
        { op: "story" },
        { op: "story" },
        { op: "story" },
        { op: "story" },
      ],
    };
    expect(validateOpenEdictPlan(fiveOpsPlan).valid).toBe(false);
    const builtFive = buildExecutablePayload({}, { kind: "edict_open", plan: fiveOpsPlan });
    expect(builtFive.ok).toBe(false);

    // 旧三来源行为不变
    for (const legacySrc of ["太仓", "内帑", "太仓粮"]) {
      const legacyPlan = {
        title: `${legacySrc}礼仪`,
        actor: "顾惜珠",
        ops: [{ op: "spend", src: legacySrc }, { op: "story" }],
      };
      expect(validateOpenEdictPlan(legacyPlan).valid).toBe(true);
      const builtLegacy = buildExecutablePayload({}, { kind: "edict_open", plan: legacyPlan });
      expect(builtLegacy.ok).toBe(true);
    }
  });

  it("3. 总会开启且有资金（确定性零税世界 + 常规含税世界）：预览/执行一致，支出记入总会账本且不偷扣太仓/内帑", async () => {
    // (a) 确定性零税/零军费世界：校验太仓、内帑精确零变动，支出精确从总会 cash 扣 30.0 万两
    const { files, world: beforeWorld } = buildRealEngineDir({
      injectCash: 50,
      mutateWorld: zeroTaxDeterministicWorld,
    });
    const saveId = await createSaveFromFiles({ name: "总会出资确定性档", files });
    const plan = {
      title: "总会修通州仓",
      actor: "顾惜珠",
      ops: [
        { op: "spend", src: "总会" },
        { op: "project", name: "通州水次仓", kind: "工程", tier: "中" },
      ],
    };
    const mapped = await mapPayloadFromModel(
      { summary: "总会修通州水次仓", proposal: { kind: "edict_open", plan } },
      { saveId, oracleText: "着由总会出资修通州水次仓", world: beforeWorld },
    );
    const { workflowId } = await insertDraftWorkflow(
      saveId,
      "总会修通州仓",
      "着由总会出资修通州水次仓",
      mapped,
      "awaiting_review",
    );

    // 预览 -> 确认 -> 批准 -> 执行
    const rPrev = await postPayload(
      postReq(`http://local/api/saves/${saveId}/workflow/${workflowId}/payload`, { expectedRevision: 1 }),
      { params: Promise.resolve({ id: saveId, workflowId }) },
    );
    expect(rPrev.status).toBe(200);
    const bPrev = (await rPrev.json()) as any;
    expect(bPrev.data.estimate.pays).toEqual([["总会", 30]]);
    expect(JSON.parse(bPrev.data.actionPayload.argv[2]).ops[0]).toEqual({ op: "spend", src: "总会" });

    const rConf = await postConfirm(
      postReq(
        `http://local/api/saves/${saveId}/workflow/${workflowId}/payload/confirm`,
        { expectedRevision: 1, previewPayloadFp: bPrev.data.previewPayloadFp },
      ),
      { params: Promise.resolve({ id: saveId, workflowId }) },
    );
    expect(rConf.status).toBe(200);
    const bConf = (await rConf.json()) as any;

    const rRev = await postReview(
      postReq(
        `http://local/api/saves/${saveId}/workflow/${workflowId}/review`,
        { expectedRevision: 1, action: "approve", confirmationToken: bConf.data.confirmationToken },
        "zh-open-approve-1",
      ),
      { params: Promise.resolve({ id: saveId, workflowId }) },
    );
    expect(rRev.status).toBe(200);

    const execIdemKey = "zh-open-exec-1";
    const rExec = await postExecute(
      postReq(
        `http://local/api/saves/${saveId}/workflow/${workflowId}/execute`,
        { expectedRevision: 2 },
        execIdemKey,
      ),
      { params: Promise.resolve({ id: saveId, workflowId }) },
    );
    expect(rExec.status).toBe(200);
    const bExec = (await rExec.json()) as any;
    expect(bExec.data.execution.persisted).toBe(true);
    expect(bExec.data.workflow.executedVersion).toBe(2);

    const afterWorld = await loadWorld(saveId);
    // 总会实际支出 30.0 万两（50 -> 20），且账本写明 spend -30.0 含总裁加签，朝廷 acc.out 为 0，太仓/内帑未扣任何支出
    expect(afterWorld.zh.cash).toBeCloseTo(beforeWorld.zh.cash - 30.0, 6);
    expect(afterWorld.tc).toBeCloseTo(beforeWorld.tc, 6);
    expect(afterWorld.nt).toBeCloseTo(beforeWorld.nt, 6);
    expect(afterWorld.acc.out).toBe(0);
    const spendLedgers = afterWorld.zh.ledger.filter((e: any) => e.k === "spend");
    expect(spendLedgers).toHaveLength(1);
    expect(spendLedgers[0]).toMatchObject({ k: "spend", amt: -30 });
    expect(spendLedgers[0].memo).toContain("加签");

    // (b) 重复提交执行幂等：同键回放不得再扣一次总会银两
    const rExecReplay = await postExecute(
      postReq(
        `http://local/api/saves/${saveId}/workflow/${workflowId}/execute`,
        { expectedRevision: 2 },
        execIdemKey,
      ),
      { params: Promise.resolve({ id: saveId, workflowId }) },
    );
    expect(rExecReplay.status).toBe(200);
    const bExecReplay = (await rExecReplay.json()) as any;
    expect(bExecReplay.data.replayed).toBe(true);
    const afterReplayWorld = await loadWorld(saveId);
    expect(afterReplayWorld.zh.cash).toBeCloseTo(afterWorld.zh.cash, 6);

    // (c) 常规含税世界：区分正常跨旬税收等变化，确认未将 30 万两支出换扣太仓/内帑（acc.out 仍为 0，仅太仓按正常税入/军费变动）
    const { files: normalFiles, world: normalBefore } = buildRealEngineDir({ injectCash: 50 });
    const normalSaveId = await createSaveFromFiles({ name: "常规含税总会档", files: normalFiles });
    const builtNormal = buildExecutablePayload({}, { kind: "edict_open", plan });
    if (!builtNormal.ok) throw new Error(builtNormal.message);
    const normalWf = await insertDraftWorkflow(
      normalSaveId,
      "总会常规档",
      "着由总会出资修通州水次仓",
      builtNormal.actionPayload,
      "approved",
    );
    const rNormalExec = await postExecute(
      postReq(
        `http://local/api/saves/${normalSaveId}/workflow/${normalWf.workflowId}/execute`,
        { expectedRevision: normalWf.revision },
        "zh-normal-exec-1",
      ),
      { params: Promise.resolve({ id: normalSaveId, workflowId: normalWf.workflowId }) },
    );
    expect(rNormalExec.status).toBe(200);
    const normalAfter = await loadWorld(normalSaveId);
    expect(normalAfter.zh.cash).toBeCloseTo(normalBefore.zh.cash - 30.0, 6);
    expect(normalAfter.acc.out).toBe(0); // 开放 spend=总会 不计入朝廷月账 out，未改扣太仓/内帑
    expect(normalAfter.nt).toBeCloseTo(normalBefore.nt, 6);
    const normalSpendLedgers = normalAfter.zh.ledger.filter((e: any) => e.k === "spend");
    expect(normalSpendLedgers).toHaveLength(1);
    expect(normalSpendLedgers[0].amt).toBe(-30);
  });

  it("4. 总会关闭（init --p4 与 init --legacy）：真实引擎拒绝；版本、世界文件与台账零写入，无隐式开启/升级/太仓扣款", async () => {
    for (const caseSpec of [
      { key: "p4", name: "p4关闭总会档", initArgs: ["--p4"] },
      { key: "legacy", name: "legacy旧档", initArgs: ["--legacy"] },
    ]) {
      const { files } = buildRealEngineDir({ initArgs: caseSpec.initArgs });
      const saveId = await createSaveFromFiles({ name: caseSpec.name, files });
      const plan = {
        title: "总会修通州仓",
        actor: "顾惜珠",
        ops: [
          { op: "spend", src: "总会" },
          { op: "project", name: "通州水次仓", kind: "工程", tier: "中" },
        ],
      };
      const built = buildExecutablePayload({}, { kind: "edict_open", plan });
      if (!built.ok) throw new Error(built.message);

      // (a) 预览与确认阶段由真实引擎 checkPlan 拒绝（HTTP 400）
      const draftWf = await insertDraftWorkflow(
        saveId,
        caseSpec.name,
        "着由总会出资修通州水次仓",
        built.actionPayload,
        "awaiting_review",
      );
      const rPrev = await postPayload(
        postReq(`http://local/api/saves/${saveId}/workflow/${draftWf.workflowId}/payload`, { expectedRevision: 1 }),
        { params: Promise.resolve({ id: saveId, workflowId: draftWf.workflowId }) },
      );
      expect(rPrev.status).toBe(400);
      const bPrev = (await rPrev.json()) as any;
      expect(bPrev.data.errorCode).toBe("PAYLOAD_INVALID");
      expect(bPrev.error).toContain("spend 来源须为 太仓/内帑/太仓粮");

      // (b) 纵深防御：即使直接写入已批准行调用执行路由，真实引擎也以 rc=3 拒绝且零写回
      const saveIdExec = await createSaveFromFiles({ name: `${caseSpec.name}-exec`, files });
      const approvedWf = await insertDraftWorkflow(
        saveIdExec,
        caseSpec.name,
        "着由总会出资修通州水次仓",
        built.actionPayload,
        "approved",
      );
      const snapBefore = await snapshot(saveIdExec);
      const worldBefore = await loadWorld(saveIdExec);

      const rExec = await postExecute(
        postReq(
          `http://local/api/saves/${saveIdExec}/workflow/${approvedWf.workflowId}/execute`,
          { expectedRevision: approvedWf.revision },
          `zh-closed-exec-${caseSpec.key}`,
        ),
        { params: Promise.resolve({ id: saveIdExec, workflowId: approvedWf.workflowId }) },
      );
      expect(rExec.status).toBe(409);
      const bExec = (await rExec.json()) as any;
      expect(bExec.data.errorCode).toBe("EXECUTION_NOT_PERSISTED");
      expect(bExec.data.engineCode).toBe(3);

      const snapAfter = await snapshot(saveIdExec);
      const worldAfter = await loadWorld(saveIdExec);
      expect(snapAfter).toEqual(snapBefore);
      expect(worldAfter).toEqual(worldBefore);
      expect(worldAfter.zh).toBeUndefined();
    }
  });

  it("5. 总会余额不足与缺大额加签：结果与同一制品目录直调实际制品完全一致（按实付结算 / 拒绝无总裁加签）", async () => {
    const plan = {
      title: "总会修通州仓",
      actor: "顾惜珠",
      ops: [
        { op: "spend", src: "总会" },
        { op: "project", name: "通州水次仓", kind: "工程", tier: "中" },
      ],
    };

    // (a) 余额不足（zh.cash=10 < 首付 30，有总裁加签）：网页不得擅自拦截，按引擎“实付 10 万”执行并与直调一致
    const { files: lowCashFiles, world: lowCashBefore, artifactDir } = buildRealEngineDir({
      injectCash: 10,
      mutateWorld: zeroTaxDeterministicWorld,
    });
    const directLow = runDirectEngineFromFiles(artifactDir, lowCashFiles, [
      "open",
      "--plan",
      JSON.stringify(plan),
      "--seed",
      "7",
    ]);
    expect(directLow.code).toBe(0);
    expect(directLow.world.zh.cash).toBe(0);
    expect(directLow.world.tc).toBeCloseTo(lowCashBefore.tc, 6);
    expect(directLow.stdout).toContain("只余10.0万两，实付10.0");

    const lowSaveId = await createSaveFromFiles({ name: "总会余额不足档", files: lowCashFiles });
    const builtLow = buildExecutablePayload({}, { kind: "edict_open", plan });
    if (!builtLow.ok) throw new Error(builtLow.message);
    const lowWf = await insertDraftWorkflow(
      lowSaveId,
      "余额不足",
      "着由总会出资修通州水次仓",
      builtLow.actionPayload,
      "awaiting_review",
    );
    const rLowPrev = await postPayload(
      postReq(`http://local/api/saves/${lowSaveId}/workflow/${lowWf.workflowId}/payload`, { expectedRevision: 1 }),
      { params: Promise.resolve({ id: lowSaveId, workflowId: lowWf.workflowId }) },
    );
    expect(rLowPrev.status).toBe(200);
    const bLowPrev = (await rLowPrev.json()) as any;
    const rLowConf = await postConfirm(
      postReq(
        `http://local/api/saves/${lowSaveId}/workflow/${lowWf.workflowId}/payload/confirm`,
        { expectedRevision: 1, previewPayloadFp: bLowPrev.data.previewPayloadFp },
      ),
      { params: Promise.resolve({ id: lowSaveId, workflowId: lowWf.workflowId }) },
    );
    expect(rLowConf.status).toBe(200);
    const bLowConf = (await rLowConf.json()) as any;
    const rLowRev = await postReview(
      postReq(
        `http://local/api/saves/${lowSaveId}/workflow/${lowWf.workflowId}/review`,
        { expectedRevision: 1, action: "approve", confirmationToken: bLowConf.data.confirmationToken },
        "zh-low-approve-1",
      ),
      { params: Promise.resolve({ id: lowSaveId, workflowId: lowWf.workflowId }) },
    );
    expect(rLowRev.status).toBe(200);
    const rLowExec = await postExecute(
      postReq(
        `http://local/api/saves/${lowSaveId}/workflow/${lowWf.workflowId}/execute`,
        { expectedRevision: 2 },
        "zh-low-exec-1",
      ),
      { params: Promise.resolve({ id: lowSaveId, workflowId: lowWf.workflowId }) },
    );
    expect(rLowExec.status).toBe(200);
    const lowWorldAfter = await loadWorld(lowSaveId);
    expect(lowWorldAfter.zh.cash).toBe(0);
    expect(lowWorldAfter.tc).toBeCloseTo(lowCashBefore.tc, 6);
    expect(lowWorldAfter.zh.ledger.find((e: any) => e.k === "spend")?.amt).toBe(-10);

    // (b) 缺大额加签（移除名册中的总裁，zh.cash=50, big=5.0, first=30 >= 5）：网页与直调均拒绝，且零写入
    const { files: noCosignFiles, artifactDir: artDir2 } = buildRealEngineDir({
      injectCash: 50,
      mutateWorld: (w) => {
        zeroTaxDeterministicWorld(w);
        w.roster = (w.roster ?? []).filter((r: any) => !String(r.fen ?? "").includes("总裁"));
      },
    });
    const directNoCosign = runDirectEngineFromFiles(artDir2, noCosignFiles, [
      "open",
      "--plan",
      JSON.stringify(plan),
    ]);
    expect(directNoCosign.code).toBe(3);
    expect(directNoCosign.stdout + directNoCosign.stderr).toContain("总会大额支出（≥5万两）须总裁加签，名册无总裁");

    const noCosignSaveId = await createSaveFromFiles({ name: "缺总裁加签档", files: noCosignFiles });
    const noCosignWf = await insertDraftWorkflow(
      noCosignSaveId,
      "缺总裁加签",
      "着由总会出资修通州水次仓",
      builtLow.actionPayload,
      "awaiting_review",
    );
    const rNoCosPrev = await postPayload(
      postReq(`http://local/api/saves/${noCosignSaveId}/workflow/${noCosignWf.workflowId}/payload`, {
        expectedRevision: 1,
      }),
      { params: Promise.resolve({ id: noCosignSaveId, workflowId: noCosignWf.workflowId }) },
    );
    expect(rNoCosPrev.status).toBe(400);
    const bNoCosPrev = (await rNoCosPrev.json()) as any;
    expect(bNoCosPrev.error).toContain("总会大额支出（≥5万两）须总裁加签，名册无总裁");

    const noCosignExecSaveId = await createSaveFromFiles({ name: "缺总裁加签执行档", files: noCosignFiles });
    const noCosignApproved = await insertDraftWorkflow(
      noCosignExecSaveId,
      "缺总裁加签执行",
      "着由总会出资修通州水次仓",
      builtLow.actionPayload,
      "approved",
    );
    const beforeSnap = await snapshot(noCosignExecSaveId);
    const rNoCosExec = await postExecute(
      postReq(
        `http://local/api/saves/${noCosignExecSaveId}/workflow/${noCosignApproved.workflowId}/execute`,
        { expectedRevision: noCosignApproved.revision },
        "zh-nocosign-exec-1",
      ),
      { params: Promise.resolve({ id: noCosignExecSaveId, workflowId: noCosignApproved.workflowId }) },
    );
    expect(rNoCosExec.status).toBe(409);
    const bNoCosExec = (await rNoCosExec.json()) as any;
    expect(bNoCosExec.data.errorCode).toBe("EXECUTION_NOT_PERSISTED");
    expect(await snapshot(noCosignExecSaveId)).toEqual(beforeSnap);
  });

  it("6. 兼容旧制品 v1.2-s0-a2f4c0c、版本门禁拦截与执行后撤销（undo）回归", async () => {
    const plan = {
      title: "总会修通州仓",
      actor: "顾惜珠",
      ops: [
        { op: "spend", src: "总会" },
        { op: "project", name: "通州水次仓", kind: "工程", tier: "中" },
      ],
    };
    const built = buildExecutablePayload({}, { kind: "edict_open", plan });
    if (!built.ok) throw new Error(built.message);

    // (a) 兼容旧制品 v1.2-s0-a2f4c0c 绑定下执行 spend="总会" 后撤销回归
    const { files: v12Files, world: v12Before } = buildRealEngineDir({
      artifactId: "v1.2-s0-a2f4c0c",
      enableZh: true,
      injectCash: 50,
      mutateWorld: (w) => {
        zeroTaxDeterministicWorld(w);
      },
    });
    const v12SaveId = await createSaveFromFiles({
      name: "v1.2总会执行与撤销档",
      files: v12Files,
      artifactId: "v1.2-s0-a2f4c0c",
    });
    const wf12 = await insertDraftWorkflow(
      v12SaveId,
      "v1.2总会",
      "着由总会出资修通州水次仓",
      built.actionPayload,
      "approved",
    );
    const execKey = "zh-v12-exec-1";
    const rExec = await postExecute(
      postReq(
        `http://local/api/saves/${v12SaveId}/workflow/${wf12.workflowId}/execute`,
        { expectedRevision: wf12.revision },
        execKey,
      ),
      { params: Promise.resolve({ id: v12SaveId, workflowId: wf12.workflowId }) },
    );
    expect(rExec.status).toBe(200);
    const worldAfterExec = await loadWorld(v12SaveId);
    expect(worldAfterExec.zh.cash).toBeCloseTo(v12Before.zh.cash - 30.0, 6);

    // 真实引擎撤销：恢复总会银两与世界状态，并把工作流置为 voided
    const rUndo = await postUndo(
      postReq(`http://local/api/saves/${v12SaveId}/undo`, {}, "zh-v12-undo-1"),
      { params: Promise.resolve({ id: v12SaveId }) },
    );
    expect(rUndo.status).toBe(200);
    const worldAfterUndo = await loadWorld(v12SaveId);
    expect(worldAfterUndo.zh.cash).toBeCloseTo(v12Before.zh.cash, 6);
    expect(worldAfterUndo.zh.ledger).toHaveLength(v12Before.zh.ledger.length);
    const [wfRowAfterUndo] = await db
      .select()
      .from(governanceWorkflow)
      .where(eq(governanceWorkflow.id, wf12.workflowId));
    expect(wfRowAfterUndo!.status).toBe("voided");

    // 撤销后同键回放执行必须被拒绝（EXECUTION_REVOKED）
    const rExecAfterUndo = await postExecute(
      postReq(
        `http://local/api/saves/${v12SaveId}/workflow/${wf12.workflowId}/execute`,
        { expectedRevision: wf12.revision },
        execKey,
      ),
      { params: Promise.resolve({ id: v12SaveId, workflowId: wf12.workflowId }) },
    );
    expect(rExecAfterUndo.status).toBe(409);
    const bAfterUndo = (await rExecAfterUndo.json()) as any;
    expect(bAfterUndo.data.errorCode).toBe("EXECUTION_REVOKED");

    // (b) 版本只读门禁不被绕过（worldSchema 高于当前支持上限 -> 422 READ_ONLY_VERSION_GATE 零写）
    const gatedSaveId = await createSaveFromFiles({
      name: "高版本只读门禁档",
      files: v12Files,
      artifactId: "v1.2-s0-a2f4c0c",
      bindingExtra: { worldSchema: 999, orgExtSchema: 1, abmSchema: 2 },
    });
    const gatedWf = await insertDraftWorkflow(
      gatedSaveId,
      "版本门禁测试",
      "着由总会出资修通州水次仓",
      built.actionPayload,
      "approved",
    );
    const gatedSnapBefore = await snapshot(gatedSaveId);
    const rGated = await postExecute(
      postReq(
        `http://local/api/saves/${gatedSaveId}/workflow/${gatedWf.workflowId}/execute`,
        { expectedRevision: gatedWf.revision },
        "zh-gated-exec-1",
      ),
      { params: Promise.resolve({ id: gatedSaveId, workflowId: gatedWf.workflowId }) },
    );
    expect(rGated.status).toBe(422);
    const bGated = (await rGated.json()) as any;
    expect(bGated.data?.errorCode ?? bGated.errorName ?? JSON.stringify(bGated)).toContain("READ_ONLY_VERSION_GATE");
    expect(await snapshot(gatedSaveId)).toEqual(gatedSnapBefore);
  });
});
