import { PGlite } from "@electric-sql/pglite";
import { and, eq } from "drizzle-orm";
import { drizzle } from "drizzle-orm/pglite";
import { migrate } from "drizzle-orm/pglite/migrator";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * T04 · 任务二-2：统一执行、权限与幂等提交 —— 现状行为表征测试（Characterization Tests）。
 *
 * 目的：
 * 在修改任何业务代码之前，为 T04 将要统一的焦点入口建立可重复验证的现状行为基线：
 *   - `POST /api/saves/:id/edicts` 与 `POST /api/saves/:id/edicts/preview`
 *   - `POST /api/saves/:id/organization/apply`
 *   - `POST /api/saves/:id/organization/dispatch`
 *   - `POST / GET /api/saves/:id/organization/resolve`
 *   - `POST / GET /api/saves/:id/organization/drafts`
 *   - `POST /api/saves/:id/undo` 与 `GET /api/saves/:id/snapshots`
 *   - `POST /api/saves/:id/meetings/:meetingId/resolutions`
 *   - `POST / GET /api/saves/import`
 *
 * 覆盖五大维度：
 *   1. 同键重放（Same-key replay）
 *   2. 同键异载荷（Same-key different-payload）
 *   3. 并发同档（Concurrent requests on the same save）
 *   4. 撤销后重试（Retry after undo）
 *   5. 失败不写半份（Failure leaves no partial writes）
 *
 * 纪律：
 *   - 本 PR 只增 `tests/` 下的测试，不修改 `src/`、`api/`、10 个冻结 Python 文件或迁移；
 *   - 针对表征审计发现的现状缺陷（D-01 ~ D-11，已交回 `spec/T04_统一执行权限与幂等提交设计_2026-10-30.md` §1.2），
 *     同时提供「现状已知行为表征断言」与指向 T04 对应切片的 `it.todo` 目标规约。
 */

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
import {
  appUser,
  conversation,
  eventLog,
  idempotency,
  meetingParticipant,
  meetingSummary,
  resolutionDraft,
  save,
} from "@/db/schema";
import { loadDir, writeDir } from "@/engine-client/dir";
import { IdempotencyPending, withIdempotency } from "@/engine-client/run";
import { POST as postEdicts } from "@/app/api/saves/[id]/edicts/route";
import { POST as postEdictsPreview } from "@/app/api/saves/[id]/edicts/preview/route";
import { POST as postOrgApply } from "@/app/api/saves/[id]/organization/apply/route";
import { POST as postOrgDispatch } from "@/app/api/saves/[id]/organization/dispatch/route";
import {
  GET as getOrgResolve,
  POST as postOrgResolve,
} from "@/app/api/saves/[id]/organization/resolve/route";
import {
  GET as getOrgDrafts,
  POST as postOrgDrafts,
} from "@/app/api/saves/[id]/organization/drafts/route";
import { POST as postUndo } from "@/app/api/saves/[id]/undo/route";
import { GET as getSnapshots } from "@/app/api/saves/[id]/snapshots/route";
import { POST as postMeetingResolutions } from "@/app/api/saves/[id]/meetings/[meetingId]/resolutions/route";
import { GET as getSavesImport, POST as postSavesImport } from "@/app/api/saves/import/route";
import { readAction } from "@/lib/org/changes/undo-ledger";
import { seedOrgExt } from "@/lib/org/seed";
import type { OrgExt } from "@/lib/org/schema";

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
  state.db = db;
  await migrate(db, { migrationsFolder: "drizzle" });
  const [u1] = await db
    .insert(appUser)
    .values({ email: "t04-owner@test.invalid", role: "admin" })
    .returning();
  const [u2] = await db
    .insert(appUser)
    .values({ email: "t04-other@test.invalid", role: "player" })
    .returning();
  ownerId = u1!.id;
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

  const dir = mkdtempSync(path.join(tmpdir(), "xchao-t04-char-"));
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

async function createSaveFixture(opts: {
  withOrgExt?: boolean;
  overrides?: Record<string, any>;
  userId?: string;
} = {}): Promise<{ id: string; ext: OrgExt | null }> {
  const uid = opts.userId ?? ownerId;
  const [row] = await db
    .insert(save)
    .values({ userId: uid, name: "T04 表征测试档", rulesVersion: "t04-char", version: 1 })
    .returning();
  const w: Record<string, any> = {
    ...structuredClone(baseWorld),
    auto: structuredClone(autoBase),
    ...(opts.overrides ?? {}),
  };
  w.roster = structuredClone(roster);
  let ext: OrgExt | null = null;
  if (opts.withOrgExt !== false) {
    ext = seedOrgExt(row!.id, roster).ext;
    w.org_ext = ext;
  } else {
    delete w.org_ext;
  }
  await db.transaction((tx) =>
    writeDir(tx, row!.id, {
      "world.json": Buffer.from(JSON.stringify(w)),
      "log.md": Buffer.from("原日志\n"),
    }),
  );
  return { id: row!.id, ext };
}

async function createMeetingWithSummaryFixture(saveId: string): Promise<{
  meetingId: string;
  candidateId: string;
}> {
  const [conv] = await db
    .insert(conversation)
    .values({
      userId: ownerId,
      saveId,
      kind: "meeting",
      title: "户部度支廷议",
      agenda: "议浙江赈灾拨银",
      status: "active",
      version: 1,
    })
    .returning();
  await db.insert(meetingParticipant).values({
    meetingId: conv!.id,
    userId: ownerId,
    saveId,
    characterId: "c_shen",
    characterName: "沈清漪",
    posts: [{ post: "首辅·内阁", org: "朝廷" }],
    status: "joined",
  });
  const msgId = "00000000-0000-4000-8000-000000000101";
  await db.insert(meetingSummary).values({
    meetingId: conv!.id,
    userId: ownerId,
    saveId,
    sourceMessageIds: [msgId],
    sourceSeq: 1,
    opinions: [{ summary: "宜速拨银赈济", sourceMessageIds: [msgId] }],
    disagreements: [],
    todos: [],
    candidates: [
      {
        id: "cand-1",
        title: "拨银十万两赈浙江",
        body: "着户部即拨十万两赴浙江赈灾",
        sourceMessageIds: [msgId],
      },
      {
        id: "cand-2",
        title: "遣官勘灾",
        body: "着都察院协同户部勘核灾情",
        sourceMessageIds: [msgId],
      },
    ],
    model: "test-model",
  });
  return { meetingId: conv!.id, candidateId: "cand-1" };
}

async function versionOf(saveId: string): Promise<number> {
  const [row] = await db.select({ version: save.version }).from(save).where(eq(save.id, saveId));
  return row!.version;
}

async function readWorld(saveId: string): Promise<{
  files: Record<string, Buffer>;
  world: Record<string, any>;
}> {
  const files = await loadDir(db, saveId);
  return { files, world: JSON.parse(files["world.json"]!.toString("utf8")) };
}

function jsonRequest(url: string, body: unknown, key?: string, method = "POST"): Request {
  const headers: Record<string, string> = { "content-type": "application/json" };
  if (key !== undefined) headers["idempotency-key"] = key;
  return new Request(url, {
    method,
    headers,
    body: JSON.stringify(body),
  });
}

const idParams = (id: string) => ({ params: Promise.resolve({ id }) });

// ============================================================================
// 1. 同键重放（Same-key replay）
// ============================================================================
describe("1. 同键重放（Same-key replay）", () => {
  it("POST /edicts：同键同载荷重复提交返回 replayed=true，世界与版本只推进一次", async () => {
    const f = await createSaveFixture();
    const key = crypto.randomUUID();
    const payload = {
      argv: ["act", "--type", "赈灾", "--target", "浙江", "--amount", "10", "--actor", "温若兰"],
      text: "拨银十万两赈浙江",
    };

    const firstRes = await postEdicts(
      jsonRequest(`http://local/api/saves/${f.id}/edicts`, payload, key),
      idParams(f.id),
    );
    const first = (await firstRes.json()) as Record<string, any>;
    expect(firstRes.status).toBe(200);
    expect(first.ok).toBe(true);
    expect(first.data.replayed).toBe(false);
    expect(first.data.version).toBe(2);

    const afterFirst = await readWorld(f.id);
    const logsAfterFirst = await db
      .select()
      .from(eventLog)
      .where(eq(eventLog.saveId, f.id));
    expect(logsAfterFirst.length).toBe(1);

    const secondRes = await postEdicts(
      jsonRequest(`http://local/api/saves/${f.id}/edicts`, payload, key),
      idParams(f.id),
    );
    const second = (await secondRes.json()) as Record<string, any>;
    expect(secondRes.status).toBe(200);
    expect(second.ok).toBe(true);
    expect(second.data.replayed).toBe(true);
    expect(second.data.version).toBe(2);

    const afterSecond = await readWorld(f.id);
    expect(afterSecond.files["world.json"]!.equals(afterFirst.files["world.json"]!)).toBe(true);
    expect(await versionOf(f.id)).toBe(2);
    const logsAfterSecond = await db
      .select()
      .from(eventLog)
      .where(eq(eventLog.saveId, f.id));
    expect(logsAfterSecond.length, "同键重放不得重复写 event_log").toBe(1);
  }, 60_000);

  it("POST /organization/apply：同键同载荷（含 expectedSaveVersion）重放返回原结果，不因版本已变报 409", async () => {
    const f = await createSaveFixture();
    const key = crypto.randomUUID();
    const body = {
      ops: [{ op: "set-authority", field: "roster.fen", value: { name: "秦惊鸿", value: "京营协理" } }],
      expectedSaveVersion: 1,
      expectedOrgRevision: f.ext!.revision,
    };

    const r1 = await postOrgApply(
      jsonRequest(`http://local/api/saves/${f.id}/organization/apply`, body, key),
      idParams(f.id),
    );
    const b1 = (await r1.json()) as Record<string, any>;
    expect(r1.status).toBe(200);
    expect(b1.ok).toBe(true);
    expect(b1.data.replayed).toBe(false);
    expect(b1.data.version).toBe(2);
    expect(b1.data.orgRevision).toBe(f.ext!.revision + 1);

    // 第二次携带同样的 expectedSaveVersion: 1 与 expectedOrgRevision: 0 重试（模拟丢响应重传）
    const r2 = await postOrgApply(
      jsonRequest(`http://local/api/saves/${f.id}/organization/apply`, body, key),
      idParams(f.id),
    );
    const b2 = (await r2.json()) as Record<string, any>;
    expect(r2.status).toBe(200);
    expect(b2.ok).toBe(true);
    expect(b2.data.replayed).toBe(true);
    expect(b2.data.version).toBe(2);
    expect(b2.data.orgRevision).toBe(f.ext!.revision + 1);
    expect(await versionOf(f.id)).toBe(2);
  }, 60_000);

  it("POST /organization/dispatch：同键同载荷重复提交返回 replayed=true，不重复掷事件或递增版本", async () => {
    const f = await createSaveFixture();
    const key = crypto.randomUUID();
    const body = { mode: "event", seed: 12 };

    const r1 = await postOrgDispatch(
      jsonRequest(`http://local/api/saves/${f.id}/organization/dispatch`, body, key),
      idParams(f.id),
    );
    const b1 = (await r1.json()) as Record<string, any>;
    expect(b1.ok).toBe(true);
    expect(b1.data.replayed).toBe(false);
    expect(b1.data.version).toBe(2);
    const world1 = (await readWorld(f.id)).files["world.json"]!;

    const r2 = await postOrgDispatch(
      jsonRequest(`http://local/api/saves/${f.id}/organization/dispatch`, body, key),
      idParams(f.id),
    );
    const b2 = (await r2.json()) as Record<string, any>;
    expect(b2.ok).toBe(true);
    expect(b2.data.replayed).toBe(true);
    expect(b2.data.version).toBe(2);
    const world2 = (await readWorld(f.id)).files["world.json"]!;
    expect(world2.equals(world1)).toBe(true);
  }, 60_000);

  it("POST /undo：同键同载荷重复提交只撤一步，不会连续撤回第二份备份", async () => {
    const f = await createSaveFixture();
    // 先派单两次产生两份备份
    await postOrgDispatch(
      jsonRequest(`http://local/api/saves/${f.id}/organization/dispatch`, { mode: "event", seed: 4 }, crypto.randomUUID()),
      idParams(f.id),
    );
    await postOrgDispatch(
      jsonRequest(`http://local/api/saves/${f.id}/organization/dispatch`, { mode: "event", seed: 20 }, crypto.randomUUID()),
      idParams(f.id),
    );
    expect(await versionOf(f.id)).toBe(3);

    const undoKey = crypto.randomUUID();
    const u1 = await postUndo(
      jsonRequest(`http://local/api/saves/${f.id}/undo`, {}, undoKey),
      idParams(f.id),
    );
    const ub1 = (await u1.json()) as Record<string, any>;
    expect(ub1.ok).toBe(true);
    expect(ub1.data.replayed).toBe(false);
    expect(ub1.data.version).toBe(4);
    const afterFirstUndo = await readWorld(f.id);

    const u2 = await postUndo(
      jsonRequest(`http://local/api/saves/${f.id}/undo`, {}, undoKey),
      idParams(f.id),
    );
    const ub2 = (await u2.json()) as Record<string, any>;
    expect(ub2.ok).toBe(true);
    expect(ub2.data.replayed).toBe(true);
    expect(ub2.data.version).toBe(4);
    const afterSecondUndo = await readWorld(f.id);
    expect(afterSecondUndo.files["world.json"]!.equals(afterFirstUndo.files["world.json"]!)).toBe(true);
  }, 60_000);

  it("POST /meetings/:meetingId/resolutions：同键同载荷重复确认只生成一条 pending 决议草稿，且不改 save.version", async () => {
    const f = await createSaveFixture();
    const { meetingId, candidateId } = await createMeetingWithSummaryFixture(f.id);
    const key = crypto.randomUUID();
    const params = { params: Promise.resolve({ id: f.id, meetingId }) };

    const r1 = await postMeetingResolutions(
      jsonRequest(`http://local/api/saves/${f.id}/meetings/${meetingId}/resolutions`, { candidateId }, key),
      params,
    );
    const b1 = (await r1.json()) as Record<string, any>;
    expect(r1.status).toBe(200);
    expect(b1.ok).toBe(true);
    expect(b1.data.replayed).toBe(false);
    expect(b1.data.resolution.status).toBe("pending");

    const r2 = await postMeetingResolutions(
      jsonRequest(`http://local/api/saves/${f.id}/meetings/${meetingId}/resolutions`, { candidateId }, key),
      params,
    );
    const b2 = (await r2.json()) as Record<string, any>;
    expect(r2.status).toBe(200);
    expect(b2.ok).toBe(true);
    expect(b2.data.replayed).toBe(true);
    expect(b2.data.resolution.id).toBe(b1.data.resolution.id);

    const rows = await db
      .select()
      .from(resolutionDraft)
      .where(eq(resolutionDraft.meetingId, meetingId));
    expect(rows.length).toBe(1);
    expect(await versionOf(f.id), "会议决议草稿不得推进存档版本").toBe(1);
  });

  it("POST /saves/import：分片同 index 同 hash 重传返回 replayed=true；重复 commit 返回同一 saveId", async () => {
    const worldBytes = Buffer.from(JSON.stringify(baseWorld), "utf8");
    const sha = createHash("sha256").update(worldBytes).digest("hex");

    const beginRes = await postSavesImport(
      jsonRequest("http://local/api/saves/import", {
        phase: "begin",
        totalChunks: 1,
        totalBytes: worldBytes.length,
        archiveSha256: sha,
        chunkHashes: [sha],
        name: "分片幂等测试档",
      }),
    );
    const beginBody = (await beginRes.json()) as Record<string, any>;
    expect(beginBody.ok).toBe(true);
    const importId = beginBody.data.importId as string;

    const makeChunkReq = () => {
      const form = new FormData();
      form.set("phase", "chunk");
      form.set("importId", importId);
      form.set("index", "0");
      form.set("sha256", sha);
      form.set("file", new File([worldBytes], "chunk-0.bin", { type: "application/octet-stream" }));
      return new Request("http://local/api/saves/import", { method: "POST", body: form });
    };

    const c1 = await (await postSavesImport(makeChunkReq())).json();
    expect(c1.ok).toBe(true);
    expect(c1.data.replayed).toBe(false);

    const c2 = await (await postSavesImport(makeChunkReq())).json();
    expect(c2.ok).toBe(true);
    expect(c2.data.replayed).toBe(true);

    const commit1 = await (
      await postSavesImport(jsonRequest("http://local/api/saves/import", { phase: "commit", importId }))
    ).json();
    expect(commit1.ok).toBe(true);
    expect(commit1.data.replayed).toBe(false);

    const commit2 = await (
      await postSavesImport(jsonRequest("http://local/api/saves/import", { phase: "commit", importId }))
    ).json();
    expect(commit2.ok).toBe(true);
    expect(commit2.data.replayed).toBe(true);
    expect(commit2.data.id).toBe(commit1.data.id);

    const statusRes = await getSavesImport(
      new Request(`http://local/api/saves/import?importId=${encodeURIComponent(importId)}`),
    );
    const statusBody = (await statusRes.json()) as Record<string, any>;
    expect(statusBody.ok).toBe(true);
    expect(statusBody.data.status).toBe("committed");
    expect(statusBody.data.committed.id).toBe(commit1.data.id);
  });
});

// ============================================================================
// 2. 同键异载荷（Same-key different-payload）
// ============================================================================
describe("2. 同键异载荷（Same-key different-payload）", () => {
  it("POST /organization/apply：同一 Idempotency-Key 篡改 ops 载荷返回 409，世界与版本不变", async () => {
    const f = await createSaveFixture();
    const key = crypto.randomUUID();

    const r1 = await postOrgApply(
      jsonRequest(
        `http://local/api/saves/${f.id}/organization/apply`,
        {
          ops: [{ op: "set-authority", field: "roster.fen", value: { name: "秦惊鸿", value: "分管甲" } }],
          expectedSaveVersion: 1,
          expectedOrgRevision: f.ext!.revision,
        },
        key,
      ),
      idParams(f.id),
    );
    expect((await r1.json()).ok).toBe(true);
    const after1 = await readWorld(f.id);

    const r2 = await postOrgApply(
      jsonRequest(
        `http://local/api/saves/${f.id}/organization/apply`,
        {
          ops: [{ op: "set-authority", field: "roster.fen", value: { name: "秦惊鸿", value: "分管乙" } }],
          expectedSaveVersion: 1,
          expectedOrgRevision: f.ext!.revision,
        },
        key,
      ),
      idParams(f.id),
    );
    const b2 = (await r2.json()) as Record<string, any>;
    expect(r2.status).toBe(409);
    expect(b2.ok).toBe(false);
    expect((await readWorld(f.id)).files["world.json"]!.equals(after1.files["world.json"]!)).toBe(true);
    expect(await versionOf(f.id)).toBe(2);
  }, 60_000);

  it("POST /organization/dispatch：同一 Idempotency-Key 改 seed 或 mode 返回 409", async () => {
    const f = await createSaveFixture();
    const key = crypto.randomUUID();

    const r1 = await postOrgDispatch(
      jsonRequest(`http://local/api/saves/${f.id}/organization/dispatch`, { mode: "event", seed: 5 }, key),
      idParams(f.id),
    );
    expect((await r1.json()).ok).toBe(true);

    const r2 = await postOrgDispatch(
      jsonRequest(`http://local/api/saves/${f.id}/organization/dispatch`, { mode: "event", seed: 6 }, key),
      idParams(f.id),
    );
    expect(r2.status).toBe(409);
    expect((await r2.json()).ok).toBe(false);
    expect(await versionOf(f.id)).toBe(2);
  }, 60_000);

  it("POST /undo：同一 Idempotency-Key 改 force 参数返回 409", async () => {
    const f = await createSaveFixture();
    await postOrgDispatch(
      jsonRequest(`http://local/api/saves/${f.id}/organization/dispatch`, { mode: "event", seed: 4 }, crypto.randomUUID()),
      idParams(f.id),
    );
    const key = crypto.randomUUID();
    const u1 = await postUndo(
      jsonRequest(`http://local/api/saves/${f.id}/undo`, { force: false }, key),
      idParams(f.id),
    );
    expect((await u1.json()).ok).toBe(true);

    const u2 = await postUndo(
      jsonRequest(`http://local/api/saves/${f.id}/undo`, { force: true }, key),
      idParams(f.id),
    );
    expect(u2.status).toBe(409);
    expect((await u2.json()).ok).toBe(false);
  }, 60_000);

  it("POST /meetings/:meetingId/resolutions：同一 Idempotency-Key 改 candidateId 或 body 返回 409", async () => {
    const f = await createSaveFixture();
    const { meetingId } = await createMeetingWithSummaryFixture(f.id);
    const key = crypto.randomUUID();
    const params = { params: Promise.resolve({ id: f.id, meetingId }) };

    const r1 = await postMeetingResolutions(
      jsonRequest(
        `http://local/api/saves/${f.id}/meetings/${meetingId}/resolutions`,
        { candidateId: "cand-1" },
        key,
      ),
      params,
    );
    expect(r1.status).toBe(200);

    const r2 = await postMeetingResolutions(
      jsonRequest(
        `http://local/api/saves/${f.id}/meetings/${meetingId}/resolutions`,
        { candidateId: "cand-2" },
        key,
      ),
      params,
    );
    expect(r2.status).toBe(409);
    expect((await r2.json()).ok).toBe(false);
  });

  it("POST /saves/import：分片同 index 上传不同内容（不同 sha256）返回 409", async () => {
    const bytesA = Buffer.from(JSON.stringify(baseWorld), "utf8");
    const bytesB = Buffer.from(JSON.stringify({ ...baseWorld, nt: 9999 }), "utf8");
    const shaA = createHash("sha256").update(bytesA).digest("hex");
    const shaB = createHash("sha256").update(bytesB).digest("hex");

    const begin = await (
      await postSavesImport(
        jsonRequest("http://local/api/saves/import", {
          phase: "begin",
          totalChunks: 2,
        }),
      )
    ).json();
    const importId = begin.data.importId as string;

    const sendChunk0 = (buf: Buffer, sha: string) => {
      const form = new FormData();
      form.set("phase", "chunk");
      form.set("importId", importId);
      form.set("index", "0");
      form.set("sha256", sha);
      form.set("file", new File([new Uint8Array(buf)], "c0.bin"));
      return postSavesImport(new Request("http://local/api/saves/import", { method: "POST", body: form }));
    };

    expect((await sendChunk0(bytesA, shaA)).status).toBe(200);
    const conflict = await sendChunk0(bytesB, shaB);
    expect(conflict.status).toBe(409);
    expect((await conflict.json()).ok).toBe(false);
  });

  it("[已修复 D-02] POST /edicts 接入 saveId 作用域与载荷指纹：同键异载荷报 409，跨存档同原始键独立执行互不串档", async () => {
    const saveA = await createSaveFixture();
    const saveB = await createSaveFixture();
    const sharedKey = crypto.randomUUID();

    // 在 saveA 上下达拨银 10 万两
    const rA = await postEdicts(
      jsonRequest(
        `http://local/api/saves/${saveA.id}/edicts`,
        { argv: ["act", "--type", "赈灾", "--target", "浙江", "--amount", "10", "--actor", "温若兰"] },
        sharedKey,
      ),
      idParams(saveA.id),
    );
    const bA = (await rA.json()) as Record<string, any>;
    expect(bA.ok).toBe(true);
    expect(bA.data.replayed).toBe(false);

    // 同一存档同键但把金额改为 50 万两：返回 409 IdempotencyConflict
    const rDiffPayload = await postEdicts(
      jsonRequest(
        `http://local/api/saves/${saveA.id}/edicts`,
        { argv: ["act", "--type", "赈灾", "--target", "浙江", "--amount", "50", "--actor", "温若兰"] },
        sharedKey,
      ),
      idParams(saveA.id),
    );
    expect(rDiffPayload.status).toBe(409);
    const bDiffPayload = (await rDiffPayload.json()) as Record<string, any>;
    expect(bDiffPayload.ok).toBe(false);

    // 跨存档 saveB 使用同一个 sharedKey：按 scopedIdempotencyKey 隔离，独立执行，版本推进为 2
    const rCrossSave = await postEdicts(
      jsonRequest(
        `http://local/api/saves/${saveB.id}/edicts`,
        { argv: ["act", "--type", "赈灾", "--target", "浙江", "--amount", "10", "--actor", "温若兰"] },
        sharedKey,
      ),
      idParams(saveB.id),
    );
    const bCrossSave = (await rCrossSave.json()) as Record<string, any>;
    expect(bCrossSave.ok).toBe(true);
    expect(bCrossSave.data.replayed).toBe(false);
    expect(await versionOf(saveB.id)).toBe(2);
  }, 60_000);
});

// ============================================================================
// 3. 并发同档（Concurrent requests on the same save）
// ============================================================================
describe("3. 并发同档（Concurrent requests on the same save）", () => {
  it("POST /organization/apply：同档并发提交两个基于同一版本的不同变更，仅一个成功（version=2）、另一个返回 409 VersionConflict", async () => {
    const f = await createSaveFixture();
    const rev = f.ext!.revision;

    const req1 = postOrgApply(
      jsonRequest(
        `http://local/api/saves/${f.id}/organization/apply`,
        {
          ops: [{ op: "set-authority", field: "roster.fen", value: { name: "秦惊鸿", value: "并发甲" } }],
          expectedSaveVersion: 1,
          expectedOrgRevision: rev,
        },
        crypto.randomUUID(),
      ),
      idParams(f.id),
    );
    const req2 = postOrgApply(
      jsonRequest(
        `http://local/api/saves/${f.id}/organization/apply`,
        {
          ops: [{ op: "set-authority", field: "roster.fen", value: { name: "温若兰", value: "并发乙" } }],
          expectedSaveVersion: 1,
          expectedOrgRevision: rev,
        },
        crypto.randomUUID(),
      ),
      idParams(f.id),
    );

    const [res1, res2] = await Promise.all([req1, req2]);
    const statuses = [res1.status, res2.status].sort();
    expect(statuses, "并发同版本变更必须一成（200）一拒（409）").toEqual([200, 409]);
    expect(await versionOf(f.id), "存档版本只能递增一次").toBe(2);
  }, 60_000);

  it("POST /organization/dispatch：同档同键并发请求不会双派单（至多执行一次）", async () => {
    const f = await createSaveFixture();
    const sameKey = crypto.randomUUID();
    const payload = { mode: "event", seed: 15 };

    const [res1, res2] = await Promise.all([
      postOrgDispatch(
        jsonRequest(`http://local/api/saves/${f.id}/organization/dispatch`, payload, sameKey),
        idParams(f.id),
      ),
      postOrgDispatch(
        jsonRequest(`http://local/api/saves/${f.id}/organization/dispatch`, payload, sameKey),
        idParams(f.id),
      ),
    ]);

    const b1 = (await res1.json()) as Record<string, any>;
    const b2 = (await res2.json()) as Record<string, any>;
    const executedCount = [b1, b2].filter((b) => b.ok && b.data?.replayed === false).length;
    expect(executedCount, "同键并发请求只能真正执行一次").toBe(1);
    expect(await versionOf(f.id)).toBe(2);
  }, 60_000);

  it("POST /saves/import：同一 importId 并发 commit 只有一个建档，另一个回放同一 saveId", async () => {
    const worldBytes = Buffer.from(JSON.stringify(baseWorld), "utf8");
    const sha = createHash("sha256").update(worldBytes).digest("hex");

    const begin = await (
      await postSavesImport(
        jsonRequest("http://local/api/saves/import", {
          phase: "begin",
          totalChunks: 1,
          totalBytes: worldBytes.length,
          archiveSha256: sha,
          chunkHashes: [sha],
        }),
      )
    ).json();
    const importId = begin.data.importId as string;

    const form = new FormData();
    form.set("phase", "chunk");
    form.set("importId", importId);
    form.set("index", "0");
    form.set("sha256", sha);
    form.set("file", new File([worldBytes], "c0.bin"));
    await postSavesImport(new Request("http://local/api/saves/import", { method: "POST", body: form }));

    const [c1, c2] = await Promise.all([
      postSavesImport(jsonRequest("http://local/api/saves/import", { phase: "commit", importId })),
      postSavesImport(jsonRequest("http://local/api/saves/import", { phase: "commit", importId })),
    ]);
    const jb1 = (await c1.json()) as Record<string, any>;
    const jb2 = (await c2.json()) as Record<string, any>;
    expect(jb1.ok && jb2.ok).toBe(true);
    expect(jb1.data.id).toBe(jb2.data.id);
    expect([jb1.data.replayed, jb2.data.replayed].sort()).toEqual([false, true]);
  });
});

// ============================================================================
// 4. 撤销后重试（Retry after undo）
// ============================================================================
describe("4. 撤销后重试（Retry after undo）与快照联动", () => {
  it("POST /organization/apply 与 /organization/dispatch：执行 → GET /snapshots → POST /undo → 原键重试返回 voided=true 且不重做", async () => {
    const f = await createSaveFixture();
    const applyKey = crypto.randomUUID();
    const dispatchKey = crypto.randomUUID();

    // 1) 执行组织微调（version -> 2，生成第 1 份备份）
    const appRes = await postOrgApply(
      jsonRequest(
        `http://local/api/saves/${f.id}/organization/apply`,
        {
          ops: [{ op: "set-authority", field: "roster.fen", value: { name: "秦惊鸿", value: "撤销测试分管" } }],
          expectedSaveVersion: 1,
          expectedOrgRevision: f.ext!.revision,
        },
        applyKey,
      ),
      idParams(f.id),
    );
    expect((await appRes.json()).ok).toBe(true);

    // 2) 执行事件派单（version -> 3，生成第 2 份备份）
    const dispRes = await postOrgDispatch(
      jsonRequest(`http://local/api/saves/${f.id}/organization/dispatch`, { mode: "event", seed: 20 }, dispatchKey),
      idParams(f.id),
    );
    expect((await dispRes.json()).ok).toBe(true);

    // 3) GET /snapshots 应看到 2 份快照
    const snap1 = await (
      await getSnapshots(new Request(`http://local/api/saves/${f.id}/snapshots`), idParams(f.id))
    ).json();
    expect(snap1.ok).toBe(true);
    expect(snap1.data.snapshots.length).toBe(2);

    // 4) 第一次 undo：撤掉 dispatch（version -> 4，快照剩 1 份）
    const u1 = await (
      await postUndo(jsonRequest(`http://local/api/saves/${f.id}/undo`, {}, crypto.randomUUID()), idParams(f.id))
    ).json();
    expect(u1.ok).toBe(true);
    const snap2 = await (
      await getSnapshots(new Request(`http://local/api/saves/${f.id}/snapshots`), idParams(f.id))
    ).json();
    expect(snap2.data.snapshots.length).toBe(1);

    // 原 dispatchKey 重放：必须标 voided=true，且不重新派单
    const replayDisp = await (
      await postOrgDispatch(
        jsonRequest(`http://local/api/saves/${f.id}/organization/dispatch`, { mode: "event", seed: 20 }, dispatchKey),
        idParams(f.id),
      )
    ).json();
    expect(replayDisp.ok).toBe(true);
    expect(replayDisp.data.replayed).toBe(true);
    expect(replayDisp.data.voided).toBe(true);
    expect(replayDisp.data.voidedReasonKind).toBe("ledger");
    expect(await versionOf(f.id)).toBe(4);

    // 此时 apply 尚未被撤，原 applyKey 重放仍有效（voided 为 undefined/false）
    const replayApplyBefore = await (
      await postOrgApply(
        jsonRequest(
          `http://local/api/saves/${f.id}/organization/apply`,
          {
            ops: [{ op: "set-authority", field: "roster.fen", value: { name: "秦惊鸿", value: "撤销测试分管" } }],
            expectedSaveVersion: 1,
            expectedOrgRevision: f.ext!.revision,
          },
          applyKey,
        ),
        idParams(f.id),
      )
    ).json();
    expect(replayApplyBefore.data.replayed).toBe(true);
    expect(replayApplyBefore.data.voided ?? false).toBe(false);

    // 5) 第二次 undo：撤掉 apply（version -> 5，快照剩 0 份）
    const u2 = await (
      await postUndo(jsonRequest(`http://local/api/saves/${f.id}/undo`, {}, crypto.randomUUID()), idParams(f.id))
    ).json();
    expect(u2.ok).toBe(true);

    const replayApplyAfter = await (
      await postOrgApply(
        jsonRequest(
          `http://local/api/saves/${f.id}/organization/apply`,
          {
            ops: [{ op: "set-authority", field: "roster.fen", value: { name: "秦惊鸿", value: "撤销测试分管" } }],
            expectedSaveVersion: 1,
            expectedOrgRevision: f.ext!.revision,
          },
          applyKey,
        ),
        idParams(f.id),
      )
    ).json();
    expect(replayApplyAfter.data.replayed).toBe(true);
    expect(replayApplyAfter.data.voided).toBe(true);
    expect(replayApplyAfter.data.voidedReasonKind).toBe("ledger");
  }, 90_000);

  it("[已修复 D-03] POST /edicts 返回值携带 ledgerVersion 与 receipt 并接入 replayVerdict：被 undo 撤回后原键重放返回 voided=true", async () => {
    const f = await createSaveFixture();
    const edictKey = crypto.randomUUID();
    const payload = {
      argv: ["act", "--type", "赈灾", "--target", "浙江", "--amount", "10", "--actor", "温若兰"],
      text: "拨银十万两赈浙江",
    };

    const res1 = await postEdicts(
      jsonRequest(`http://local/api/saves/${f.id}/edicts`, payload, edictKey),
      idParams(f.id),
    );
    const b1 = (await res1.json()) as Record<string, any>;
    expect(b1.ok).toBe(true);
    expect(b1.data.version).toBe(2);

    // 台账里 versionAfter=2 已由 runInSaveTx 写入
    expect((await readAction(db, f.id, 2))?.voided).toBe(false);

    // 执行 undo 撤回这次下旨
    const uRes = await postUndo(
      jsonRequest(`http://local/api/saves/${f.id}/undo`, {}, crypto.randomUUID()),
      idParams(f.id),
    );
    expect((await uRes.json()).ok).toBe(true);

    // 台账里 versionAfter=2 已被 markRestoredFrom 标为 voided=true
    expect((await readAction(db, f.id, 2))?.voided).toBe(true);

    // 用 edictKey 重放时，接入 replayVerdict，返回 replayed=true, voided=true
    const replayRes = await postEdicts(
      jsonRequest(`http://local/api/saves/${f.id}/edicts`, payload, edictKey),
      idParams(f.id),
    );
    const replayBody = (await replayRes.json()) as Record<string, any>;
    expect(replayBody.ok).toBe(true);
    expect(replayBody.data.replayed).toBe(true);
    expect(replayBody.data.voided).toBe(true);
    expect(replayBody.data.voidedReasonKind).toBe("ledger");

    // 切片二 D-08 修复：event_log 表中被撤动作的行同步标记 voided = true
    const [logRow] = await db.select().from(eventLog).where(eq(eventLog.saveId, f.id));
    expect(logRow!.voided).toBe(true);
  }, 60_000);

  it("[已修复 T04-Slice2 D-08] POST /undo 在 markRestoredFrom 同事务内将对应被撤动作的 event_log 行标记为 voided=true", async () => {
    const f = await createSaveFixture();
    const edictKey = crypto.randomUUID();
    const payload = {
      argv: ["act", "--type", "拨款", "--target", "太仆寺", "--amount", "5", "--actor", "温若兰"],
      text: "拨银五万两予太仆寺",
    };

    const res1 = await postEdicts(
      jsonRequest(`http://local/api/saves/${f.id}/edicts`, payload, edictKey),
      idParams(f.id),
    );
    expect((await res1.json()).ok).toBe(true);

    const [beforeUndo] = await db.select().from(eventLog).where(eq(eventLog.saveId, f.id));
    expect(beforeUndo).toBeDefined();
    expect(beforeUndo!.voided).toBe(false);

    const undoRes = await postUndo(
      jsonRequest(`http://local/api/saves/${f.id}/undo`, {}, crypto.randomUUID()),
      idParams(f.id),
    );
    expect((await undoRes.json()).ok).toBe(true);

    const [afterUndo] = await db.select().from(eventLog).where(eq(eventLog.saveId, f.id));
    expect(afterUndo).toBeDefined();
    expect(afterUndo!.voided).toBe(true);
  }, 60_000);
});

// ============================================================================
// 5. 失败不写半份（Failure leaves no partial writes）与只读/草稿/权限边界表征
// ============================================================================
describe("5. 失败不写半份（Failure leaves no partial writes）与边界表征", () => {
  it("POST /organization/apply：含未定规则操作（structural-undefined）或版本冲突时零副作用，不留 idempotency 记录", async () => {
    const f = await createSaveFixture();
    const before = await readWorld(f.id);

    // 1) structural-undefined 提前拦截（400）
    const k1 = crypto.randomUUID();
    const r1 = await postOrgApply(
      jsonRequest(
        `http://local/api/saves/${f.id}/organization/apply`,
        {
          ops: [{ op: "add-unit", id: "u_new", name: "新衙门", parentId: null, kind: "court" }],
          expectedSaveVersion: 1,
          expectedOrgRevision: f.ext!.revision,
        },
        k1,
      ),
      idParams(f.id),
    );
    expect(r1.status).toBe(400);
    expect((await r1.json()).ok).toBe(false);

    // 2) 版本冲突事务回滚（409），且修正版本后使用同一个幂等键 k2 可正常成功（证明 withIdempotencyTx 回滚后零残留）
    const k2 = crypto.randomUUID();
    const r2 = await postOrgApply(
      jsonRequest(
        `http://local/api/saves/${f.id}/organization/apply`,
        {
          ops: [{ op: "set-authority", field: "roster.fen", value: { name: "秦惊鸿", value: "回滚重用键验证" } }],
          expectedSaveVersion: 99,
          expectedOrgRevision: f.ext!.revision,
        },
        k2,
      ),
      idParams(f.id),
    );
    expect(r2.status).toBe(409);
    expect(await versionOf(f.id)).toBe(1);
    expect((await readWorld(f.id)).files["world.json"]!.equals(before.files["world.json"]!)).toBe(true);

    // 修正 expectedSaveVersion=1 后复用 k2：因上一次事务已回滚，不会卡在 pending
    const r3 = await postOrgApply(
      jsonRequest(
        `http://local/api/saves/${f.id}/organization/apply`,
        {
          ops: [{ op: "set-authority", field: "roster.fen", value: { name: "秦惊鸿", value: "回滚重用键验证" } }],
          expectedSaveVersion: 1,
          expectedOrgRevision: f.ext!.revision,
        },
        k2,
      ),
      idParams(f.id),
    );
    expect(r3.status).toBe(200);
    expect((await r3.json()).ok).toBe(true);
  }, 60_000);

  it("POST /organization/dispatch：未启用 org_ext 的存档拒绝派单，世界与版本不变", async () => {
    const f = await createSaveFixture({ withOrgExt: false });
    const before = await readWorld(f.id);

    const res = await postOrgDispatch(
      jsonRequest(
        `http://local/api/saves/${f.id}/organization/dispatch`,
        { mode: "event", seed: 1 },
        crypto.randomUUID(),
      ),
      idParams(f.id),
    );
    const body = (await res.json()) as Record<string, any>;
    expect(body.ok).toBe(false);
    expect(body.code).toBe(3);
    expect(await versionOf(f.id)).toBe(1);
    expect((await readWorld(f.id)).files["world.json"]!.equals(before.files["world.json"]!)).toBe(true);
  });

  it("POST /saves/import：坏 JSON 或分片整包 sha256 不符时回滚，不留半份存档", async () => {
    const savesBefore = await db.select({ id: save.id }).from(save).where(eq(save.userId, ownerId));

    // 1) 一次性导入缺 turn 字段
    const badForm = new FormData();
    badForm.set("file", new File([Buffer.from(JSON.stringify({ hello: "world" }))], "bad.json"));
    const badRes = await postSavesImport(
      new Request("http://local/api/saves/import", { method: "POST", body: badForm }),
    );
    expect((await badRes.json()).ok).toBe(false);

    // 2) 分片导入声明错误的整包 archiveSha256
    const validBytes = Buffer.from(JSON.stringify(baseWorld), "utf8");
    const chunkSha = createHash("sha256").update(validBytes).digest("hex");
    const wrongArchiveSha = "0".repeat(64);

    const begin = await (
      await postSavesImport(
        jsonRequest("http://local/api/saves/import", {
          phase: "begin",
          totalChunks: 1,
          totalBytes: validBytes.length,
          archiveSha256: wrongArchiveSha,
          chunkHashes: [chunkSha],
        }),
      )
    ).json();
    const importId = begin.data.importId as string;

    const cForm = new FormData();
    cForm.set("phase", "chunk");
    cForm.set("importId", importId);
    cForm.set("index", "0");
    cForm.set("sha256", chunkSha);
    cForm.set("file", new File([validBytes], "c0.bin"));
    await postSavesImport(new Request("http://local/api/saves/import", { method: "POST", body: cForm }));

    const commitRes = await postSavesImport(
      jsonRequest("http://local/api/saves/import", { phase: "commit", importId }),
    );
    expect((await commitRes.json()).ok).toBe(false);

    const savesAfter = await db.select({ id: save.id }).from(save).where(eq(save.userId, ownerId));
    expect(savesAfter.length, "失败导入不得多出任何 save 行").toBe(savesBefore.length);
  });

  it("POST /edicts/preview 与 POST/GET /organization/drafts：预览零写入；草稿只写 save.draftPlan 不改 world.json 与 save.version", async () => {
    const f = await createSaveFixture();
    const before = await readWorld(f.id);

    // 1) edicts/preview 快路径解析不改库
    const prevRes = await postEdictsPreview(
      jsonRequest(`http://local/api/saves/${f.id}/edicts/preview`, { text: "赏宣大军十万两" }),
      idParams(f.id),
    );
    const prevBody = (await prevRes.json()) as Record<string, any>;
    expect(prevRes.status).toBe(200);
    expect(prevBody.ok).toBe(true);
    expect(prevBody.data.source).toBe("local");
    expect(prevBody.data.route).toBe("act");
    expect(await versionOf(f.id)).toBe(1);

    // 2) organization/drafts 允许存含 structural-undefined 的草稿，但 effective=false 且不改 world.json
    const draftRes = await postOrgDrafts(
      jsonRequest(`http://local/api/saves/${f.id}/organization/drafts`, {
        ops: [{ op: "add-unit", id: "u_draft", name: "草稿衙门", parentId: null, kind: "court" }],
        note: "待产品定夺的机构草案",
      }),
      idParams(f.id),
    );
    const draftBody = (await draftRes.json()) as Record<string, any>;
    expect(draftRes.status).toBe(200);
    expect(draftBody.ok).toBe(true);
    expect(draftBody.data.saved).toBe(true);
    expect(draftBody.data.blocked).toBe(true);
    expect(draftBody.data.effective).toBe(false);

    const getDraftRes = await getOrgDrafts(
      new Request(`http://local/api/saves/${f.id}/organization/drafts`),
      idParams(f.id),
    );
    const getDraftBody = (await getDraftRes.json()) as Record<string, any>;
    expect(getDraftBody.ok).toBe(true);
    expect(getDraftBody.data.stale).toBe(false);
    expect(getDraftBody.data.draft.basedOnSaveVersion).toBe(1);

    expect(await versionOf(f.id), "保存草稿不得递增 save.version").toBe(1);
    expect(
      (await readWorld(f.id)).files["world.json"]!.equals(before.files["world.json"]!),
      "保存草稿不得改动 world.json",
    ).toBe(true);
  });

  it("[已修复 D-01] 非事务 withIdempotency 在内部函数抛错后清理 pending，重试不会残留 IdempotencyPending", async () => {
    const key = crypto.randomUUID();
    await expect(
      withIdempotency(
        key,
        ownerId,
        async () => {
          throw new Error("模拟业务异常中断");
        },
        db,
      ),
    ).rejects.toThrow("模拟业务异常中断");

    // 修复后：idempotency 表清理了本次插入的 pending 行，同键立即重试成功
    const [leftover] = await db.select().from(idempotency).where(eq(idempotency.key, key));
    expect(leftover).toBeUndefined();

    const retryRes = await withIdempotency(key, ownerId, async () => "retry-ok", db);
    expect(retryRes).toEqual({ replayed: false, value: "retry-ok" });
  });

  it("[已修复 D-04] POST /edicts 启用 argv 白名单：拒绝非下旨子命令或客户端自传 --seed/--world/--force/--json", async () => {
    const f = await createSaveFixture();
    // 客户端在 edicts 传带 --seed 的 act 命令，被白名单拦截返回 400
    const res = await postEdicts(
      jsonRequest(
        `http://local/api/saves/${f.id}/edicts`,
        {
          argv: ["act", "--type", "赈灾", "--target", "浙江", "--amount", "10", "--actor", "温若兰", "--seed", "777"],
        },
        crypto.randomUUID(),
      ),
      idParams(f.id),
    );
    const body = (await res.json()) as Record<string, any>;
    expect(res.status).toBe(400);
    expect(body.ok).toBe(false);
  }, 60_000);

  it("[已修复 D-07] GET /organization/resolve 校验 userId 归属，跨用户访问返回 404", async () => {
    const ownerSave = await createSaveFixture({ userId: ownerId });

    // 切换到另一位用户 otherUserId
    state.user = { id: otherUserId, role: "player" };

    // POST 已通过 readOrg(id, auth.user.id) 拦截跨用户访问（404）
    const postRes = await postOrgResolve(
      jsonRequest(`http://local/api/saves/${ownerSave.id}/organization/resolve`, { subject: "户部" }),
      idParams(ownerSave.id),
    );
    expect(postRes.status).toBe(404);

    // GET 补齐了 getSave(auth.user.id, id) 校验，跨用户访问返回 404
    const getRes = await getOrgResolve(
      new Request(`http://local/api/saves/${ownerSave.id}/organization/resolve`),
      idParams(ownerSave.id),
    );
    expect(getRes.status).toBe(404);
  });
});
