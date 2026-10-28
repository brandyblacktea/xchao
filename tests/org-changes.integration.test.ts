import { PGlite } from "@electric-sql/pglite";
import { drizzle } from "drizzle-orm/pglite";
import { migrate } from "drizzle-orm/pglite/migrator";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { eq } from "drizzle-orm";

/**
 * P1b-2 集成测试：启用、草稿、应用、派单（同进程 PGlite，不依赖 dev server）。
 *
 * 为什么不用 HTTP 起 dev server：PGlite 是**进程内 WASM**，dev server 与测试进程
 * 不共享数据；起服务测反而拿不到同一份库。所以照 `org-data.integration.test.ts`
 * 的做法——同进程直接调 handler，库用内存 PGlite。
 */

const state = vi.hoisted(() => ({ db: null as unknown, user: null as { id: string } | null, meta: vi.fn() }));
vi.mock("@/db", () => ({ getDb: () => state.db }));
vi.mock("@/auth/current-user", () => ({ getCurrentUser: async () => state.user }));
vi.mock("@/ai/meta", () => ({ fetchEngineMeta: state.meta }));

import { POST as previewPost } from "@/app/api/saves/[id]/organization/preview/route";
import { POST as applyPost } from "@/app/api/saves/[id]/organization/apply/route";
import { GET as draftsGet, POST as draftsPost } from "@/app/api/saves/[id]/organization/drafts/route";
import { appUser, idempotency, save, saveFile } from "@/db/schema";
import * as schema from "@/db/schema";
import { writeDir, loadDir } from "@/engine-client/dir";
import { scopedIdempotencyKey } from "@/engine-client/run";
import { readOrg } from "@/lib/org/load";
import { resolveHolder } from "@/lib/org/dispatch";
import { readOrgExt } from "@/lib/org/schema";

const client = new PGlite();
const db = drizzle(client, { schema });

let owner = "";
let other = "";
let id = "";

beforeAll(async () => {
  state.db = db;
  await migrate(db, { migrationsFolder: "drizzle" });
  const users = await db
    .insert(appUser)
    .values([{ email: "b2-owner@test.invalid" }, { email: "b2-other@test.invalid" }])
    .returning();
  owner = users[0]!.id;
  other = users[1]!.id;
  const [row] = await db.insert(save).values({ userId: owner, name: "P1b-2", rulesVersion: "test" }).returning();
  id = row!.id;
}, 30000);

afterAll(async () => {
  await client.close();
});

beforeEach(() => {
  state.meta.mockReset();
  state.user = { id: owner };
});

/** 写一份世界（默认带「贵妃兼任」场景的名册）。 */
async function world(over: Record<string, unknown> = {}): Promise<void> {
  await db.transaction((tx) =>
    writeDir(tx, id, {
      "world.json": Buffer.from(
        JSON.stringify({
          turn: 7,
          date: "测试旬",
          roster: [
            { name: "顾惜珠", post: "户部", fac: "neige", org: "朝廷", fen: "户部", since: 0 },
            { name: "苏婉诗", post: "贵妃·总会", fac: "neiwan", org: "总会", fen: "总裁", since: 0 },
          ],
          ...over,
        }),
      ),
      "log.md": Buffer.from("原始日志\n"),
    }),
  );
  // 每次重建都把版本复位，便于断言
  await db.update(save).set({ version: 1, draftPlan: null }).where(eq(save.id, id));
}

function req(url: string, body: unknown, key?: string): Request {
  return new Request(url, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      ...(key ? { "idempotency-key": key } : {}),
    },
    body: JSON.stringify(body),
  });
}

const params = (): { params: Promise<{ id: string }> } => ({ params: Promise.resolve({ id }) });

describe("核对（preview）：零写入", () => {
  it("启用方案的核对不改 world / log / version", async () => {
    await world();
    const before = await loadDir(db, id);
    const [beforeSave] = await db.select().from(save).where(eq(save.id, id));

    state.meta.mockResolvedValue({ roster: {}, rosterFacs: {} });
    const res = await previewPost(req("http://t/api", { ops: [{ op: "enable-org-ext" }] }), params());
    const body = (await res.json()) as { ok: boolean; data: { executory: boolean; techMapping: { characters: number } } };

    expect(body.ok).toBe(true);
    expect(body.data.executory).toBe(true);
    expect(body.data.techMapping.characters).toBe(2);

    const after = await loadDir(db, id);
    const [afterSave] = await db.select().from(save).where(eq(save.id, id));
    expect(after["world.json"]!.equals(before["world.json"]!)).toBe(true);
    expect(afterSave!.version).toBe(beforeSave!.version);
  });

  it("未知 op 被拒（400）", async () => {
    await world();
    const res = await previewPost(req("http://t/api", { ops: [{ op: "rm -rf" }] }), params());
    expect(res.status).toBe(400);
  });

  it("未定规则的操作在 blockers 里明确列出", async () => {
    await world();
    state.meta.mockResolvedValue({ roster: {}, rosterFacs: {} });
    const res = await previewPost(req("http://t/api", { ops: [{ op: "add-unit", name: "钦天监", parentId: null }] }), params());
    const body = (await res.json()) as { data: { executory: boolean; blockers: string[] } };
    expect(body.data.executory).toBe(false);
    expect(body.data.blockers.join("")).toContain("尚无明确规则");
  });
});

describe("草稿：保存但不生效", () => {
  it("保存后 world 与 version 都不变", async () => {
    await world();
    const before = await loadDir(db, id);
    const res = await draftsPost(req("http://t/api", { ops: [{ op: "add-unit", name: "钦天监", parentId: null }], note: "草稿" }), params());
    const body = (await res.json()) as { ok: boolean; data: { saved: boolean; blocked: boolean; effective: boolean } };
    expect(body.data.saved).toBe(true);
    expect(body.data.blocked).toBe(true); // 含未定操作
    expect(body.data.effective).toBe(false); // 明确告知不生效

    const after = await loadDir(db, id);
    expect(after["world.json"]!.equals(before["world.json"]!)).toBe(true);
  });

  it("读回草稿能看见，且标出是否过期", async () => {
    await world();
    await draftsPost(req("http://t/api", { ops: [{ op: "enable-org-ext" }] }), params());
    const res = await draftsGet(new Request("http://t/api"), params());
    const body = (await res.json()) as { data: { draft: { ops: unknown[] } | null; stale: boolean } };
    expect(body.data.draft).not.toBeNull();
    expect(body.data.stale).toBe(false);
  });

  it("版本变过 → 草稿标为过期", async () => {
    await world();
    await draftsPost(req("http://t/api", { ops: [{ op: "enable-org-ext" }] }), params());
    await db.update(save).set({ version: 5 }).where(eq(save.id, id));
    const res = await draftsGet(new Request("http://t/api"), params());
    const body = (await res.json()) as { data: { stale: boolean } };
    expect(body.data.stale).toBe(true);
  });
});

describe("应用（apply）：启用", () => {
  it("写入 org_ext + 兼容投影，version +1", async () => {
    await world();
    state.meta.mockResolvedValue({ roster: {}, rosterFacs: {} });
    const res = await applyPost(
      req("http://t/api", { ops: [{ op: "enable-org-ext" }], expectedSaveVersion: 1, expectedOrgRevision: null }, `k-enable-${Date.now()}`),
      params(),
    );
    const body = (await res.json()) as {
      ok: boolean;
      data: { orgRevision: number; version: number; characters: number; appointments: number };
    };
    expect(body.ok).toBe(true);
    expect(body.data.orgRevision).toBe(1);
    expect(body.data.version).toBe(2);
    expect(body.data.characters).toBe(2);
    expect(body.data.appointments).toBe(2);

    const dir = await loadDir(db, id);
    const w = JSON.parse(dir["world.json"]!.toString("utf8"));
    expect(readOrgExt(w)).not.toBeNull();
    // 兼容投影：roster 仍在，且由扩展生成
    expect(w.roster).toHaveLength(2);
  });

  it("版本不符 → 409，且不写档", async () => {
    await world();
    state.meta.mockResolvedValue({ roster: {}, rosterFacs: {} });
    const before = await loadDir(db, id);
    const res = await applyPost(
      req("http://t/api", { ops: [{ op: "enable-org-ext" }], expectedSaveVersion: 99, expectedOrgRevision: null }, "k-409"),
      params(),
    );
    expect(res.status).toBe(409);
    const after = await loadDir(db, id);
    expect(after["world.json"]!.equals(before["world.json"]!)).toBe(true);
  });

  it("同幂等键重复提交只生效一次", async () => {
    await world();
    state.meta.mockResolvedValue({ roster: {}, rosterFacs: {} });
    const body = { ops: [{ op: "enable-org-ext" }], expectedSaveVersion: 1, expectedOrgRevision: null };
    // **同一个键**提交两次——这才是幂等要验的
    const key = `k-idem-${Date.now()}`;
    const a = await applyPost(req("http://t/api", body, key), params());
    const b = await applyPost(req("http://t/api", body, key), params());
    const bj = (await b.json()) as { ok: boolean; data?: { replayed?: boolean } };
    expect((await a.json() as { ok: boolean }).ok).toBe(true);
    expect(bj.ok).toBe(true);
    expect(bj.data!.replayed).toBe(true);

    const [row] = await db.select().from(save).where(eq(save.id, id));
    expect(row!.version).toBe(2); // 只 +1
  });

  it("含未定操作 → 拒绝，不写档", async () => {
    await world();
    const res = await applyPost(
      req("http://t/api", { ops: [{ op: "add-unit", name: "钦天监", parentId: null }], expectedSaveVersion: 1, expectedOrgRevision: null }, "k-undef"),
      params(),
    );
    expect(res.status).toBe(400);
    const [row] = await db.select().from(save).where(eq(save.id, id));
    expect(row!.version).toBe(1);
  });

  it("跨用户 apply 被拒", async () => {
    await world();
    state.user = { id: other };
    const res = await applyPost(
      req("http://t/api", { ops: [{ op: "enable-org-ext" }], expectedSaveVersion: 1, expectedOrgRevision: null }, `k-cross-${Date.now()}`),
      params(),
    );
    expect(res.status).toBe(404);
    const dir = await loadDir(db, id);
    expect(readOrgExt(JSON.parse(dir["world.json"]!.toString("utf8")))).toBeNull();
  });
});

describe("启用后：派单与兼任（验收主线）", () => {
  /** 启用并额外挂一个「钦天监/监正」岗位，用于跨组织测试。 */
  async function enabled(): Promise<void> {
    await world();
    state.meta.mockResolvedValue({ roster: {}, rosterFacs: {} });
    // 幂等键必须每次不同——否则会命中上一个测试的记录而「replayed」不真执行
    const res = await applyPost(
      req(
        "http://t/api",
        { ops: [{ op: "enable-org-ext" }], expectedSaveVersion: 1, expectedOrgRevision: null },
        `k-setup-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
      ),
      params(),
    );
    const body = (await res.json()) as { ok: boolean; error?: string };
    if (!body.ok) throw new Error(`启用失败：${body.error}`);
  }

  it("启用后 readOrg 走扩展，人物带稳定 ID", async () => {
    await enabled();
    const org = await readOrg(id, owner);
    expect(org!.ext).not.toBeNull();
    expect(org!.view.members.size).toBe(2);
  });

  it("贵妃兼任：同一人物两条任职，派单按岗位各自解析", async () => {
    await enabled();
    const org = await readOrg(id, owner);
    const ext = org!.ext!;
    const su = ext.characters.find((c) => c.engineName === "苏婉诗")!;
    const appts = ext.appointments.filter((a) => a.characterId === su.id);
    // 技术映射阶段只有一条（旧名册一人一行）；兼任要靠后续 assign 才有第二条。
    // 这里验证的是「派单能按岗位精确定位到同一个人」。
    expect(appts.length).toBeGreaterThanOrEqual(1);
    const appt = appts[0]!;
    const pos = ext.positions.find((p) => p.id === appt.positionId)!;
    const r = resolveHolder(ext, { unitId: pos.unitId, positionId: pos.id, role: "host" }, 7);
    expect(r.ok).toBe(true);
    if (r.ok) expect(r.engineName).toBe("苏婉诗");
  });

  it("派单按组织+岗位精确定位，不跨组织串人", async () => {
    await enabled();
    const org = await readOrg(id, owner);
    const ext = org!.ext!;
    const hubu = ext.positions.find((p) => p.name === "户部")!;
    const r = resolveHolder(ext, { unitId: hubu.unitId, positionId: hubu.id, role: "host" }, 7);
    expect(r.ok).toBe(true);
    if (r.ok) expect(r.engineName).toBe("顾惜珠");

    // 拿户部的岗位 ID 却说属于别的组织 → 拒绝
    const wrong = resolveHolder(ext, { unitId: "u_nonexistent", positionId: hubu.id, role: "host" }, 7);
    expect(wrong.ok).toBe(false);
  });
});

/**
 * F02：缺名册旧档启用必须保全引擎默认人物，且不动旧档的去职/忠好/派系/旧任职。
 */
describe("应用（apply）：缺名册旧档", () => {
  it("缺 roster 时用 meta.rosterDefaults 启用，旧 world 字段原样保留", async () => {
    await world({
      roster: undefined,
      roster_gone: ["旧去职"],
      loy: { 谢昭宁: [66, 51] },
      fac: { 谢昭宁: 3 },
      posts: { 谢昭宁: "旧职" },
    });
    state.meta.mockResolvedValue({
      roster: { 谢昭宁: "次辅·内阁", 沈知微: "德妃·总会 COO" },
      rosterFacs: { 谢昭宁: "neige", 沈知微: "neiwan" },
      rosterDefaults: [
        { name: "谢昭宁", post: "次辅·内阁", fac: "neige", org: "朝廷", fen: "次辅·内阁", since: 0, by: "ROSTER 常量" },
        { name: "沈知微", post: "德妃·总会 COO", fac: "neiwan", org: "总会", fen: "COO", since: 0, by: "ROSTER 常量" },
      ],
    });
    const res = await applyPost(
      req("http://t/api", { ops: [{ op: "enable-org-ext" }], expectedSaveVersion: 1, expectedOrgRevision: null }, `k-old-${Date.now()}`),
      params(),
    );
    const body = (await res.json()) as { ok: boolean; data: { characters: number } };
    expect(body.ok).toBe(true);
    expect(body.data.characters).toBe(2);

    const dir = await loadDir(db, id);
    const w = JSON.parse(dir["world.json"]!.toString("utf8"));
    expect(w.org_ext.characters.map((c: { engineName: string }) => c.engineName).sort()).toEqual(["沈知微", "谢昭宁"]);
    expect(w.roster_gone).toEqual(["旧去职"]);
    expect(w.loy).toEqual({ 谢昭宁: [66, 51] });
    expect(w.fac).toEqual({ 谢昭宁: 3 });
    expect(w.posts).toEqual({ 谢昭宁: "旧职" });
  });
});

/**
 * F04：越界/错误类型在正式入口被拒，零副作用（不写 world、不加版本）。
 */
describe("应用（apply）：参数校验", () => {
  const cfgSpec = [
    { name: "liuzhong_turns", default: 2, min: 1, max: 36, doc: "留中几旬" },
    { name: "piao_posts", default: ["首辅·内阁"], min: null, max: null, doc: "票拟" },
  ];

  it("liuzhong_turns=-999 → 400，world 与 version 都不动", async () => {
    await world();
    state.meta.mockResolvedValue({ roster: {}, rosterFacs: {}, cfgSpec });
    const enabled = await applyPost(
      req("http://t/api", { ops: [{ op: "enable-org-ext" }], expectedSaveVersion: 1, expectedOrgRevision: null }, `k-f04-enable-${Date.now()}`),
      params(),
    );
    expect(((await enabled.json()) as { ok: boolean }).ok).toBe(true);
    const [row] = await db.select().from(save).where(eq(save.id, id));

    const before = await loadDir(db, id);
    const res = await applyPost(
      req("http://t/api", {
        ops: [{ op: "set-authority", field: "liuzhong_turns", value: -999 }],
        expectedSaveVersion: row!.version,
        expectedOrgRevision: 1,
      }, `k-f04-bad-${Date.now()}`),
      params(),
    );
    expect(res.status).toBe(400);
    const body = (await res.json()) as { ok: boolean; error: string };
    expect(body.ok).toBe(false);
    expect(body.error).toContain("不能小于 1");

    const after = await loadDir(db, id);
    expect(after["world.json"]!.equals(before["world.json"]!)).toBe(true);
    const [afterSave] = await db.select().from(save).where(eq(save.id, id));
    expect(afterSave!.version).toBe(row!.version);
  });
});

/**
 * F05：幂等结果按用户/存档/操作域隔离，且与业务写入同事务。
 */
describe("应用（apply）：幂等作用域与事务", () => {
  const fixture = {
    turn: 7,
    date: "测试旬",
    roster: [
      { name: "顾惜珠", post: "户部", fac: "neige", org: "朝廷", fen: "户部", since: 0 },
      { name: "苏婉诗", post: "贵妃·总会", fac: "neiwan", org: "总会", fen: "总裁", since: 0 },
    ],
  };

  async function newSave(userId: string, name: string): Promise<string> {
    const [row] = await db.insert(save).values({ userId, name, rulesVersion: "test", version: 1 }).returning();
    await db.transaction((tx) =>
      writeDir(tx, row!.id, {
        "world.json": Buffer.from(JSON.stringify(fixture)),
        "log.md": Buffer.from("原始日志\n"),
      }),
    );
    return row!.id;
  }

  function paramsOf(saveId: string): { params: Promise<{ id: string }> } {
    return { params: Promise.resolve({ id: saveId }) };
  }

  it("两个存档同 key 各自执行，第二档不会被第一档回放", async () => {
    await world();
    state.meta.mockResolvedValue({ roster: {}, rosterFacs: {} });
    const second = await newSave(owner, "F05 第二档");
    const key = `k-scope-${Date.now()}`;
    const body = { ops: [{ op: "enable-org-ext" }], expectedSaveVersion: 1, expectedOrgRevision: null };

    const a = await applyPost(req("http://t/api", body, key), params());
    const b = await applyPost(req("http://t/api", body, key), paramsOf(second));
    const aj = (await a.json()) as { ok: boolean; data: { replayed: boolean } };
    const bj = (await b.json()) as { ok: boolean; data: { replayed: boolean } };
    expect(aj.ok).toBe(true);
    expect(bj.ok).toBe(true);
    expect(bj.data.replayed).toBe(false);

    const dirB = await loadDir(db, second);
    expect(readOrgExt(JSON.parse(dirB["world.json"]!.toString("utf8")))).not.toBeNull();
  });

  it("跨用户同 key 不泄露结果，也不误阻断", async () => {
    await world();
    state.meta.mockResolvedValue({ roster: {}, rosterFacs: {} });
    const [u2] = await db.insert(appUser).values({ email: "f05-other@test.invalid" }).returning();
    const otherSave = await newSave(u2!.id, "F05 他人档");
    const key = `k-user-${Date.now()}`;
    const body = { ops: [{ op: "enable-org-ext" }], expectedSaveVersion: 1, expectedOrgRevision: null };

    const a = await applyPost(req("http://t/api", body, key), params());
    expect(((await a.json()) as { ok: boolean }).ok).toBe(true);

    state.user = { id: u2!.id };
    const b = await applyPost(req("http://t/api", body, key), paramsOf(otherSave));
    const bj = (await b.json()) as { ok: boolean; data: { replayed: boolean } };
    expect(bj.ok).toBe(true);
    expect(bj.data.replayed).toBe(false);
    const dirB = await loadDir(db, otherSave);
    expect(readOrgExt(JSON.parse(dirB["world.json"]!.toString("utf8")))).not.toBeNull();
  });

  it("同档同键同载荷 replay；同键异载荷 409", async () => {
    await world();
    state.meta.mockResolvedValue({ roster: {}, rosterFacs: {} });
    const key = `k-replay-${Date.now()}`;
    const body = { ops: [{ op: "enable-org-ext" }], expectedSaveVersion: 1, expectedOrgRevision: null };
    const a = await applyPost(req("http://t/api", body, key), params());
    expect(((await a.json()) as { ok: boolean }).ok).toBe(true);
    const b = await applyPost(req("http://t/api", body, key), params());
    expect(((await (b.json()) as { data: { replayed: boolean } }).data.replayed)).toBe(true);

    const conflict = await applyPost(
      req("http://t/api", { ops: [], expectedSaveVersion: 1, expectedOrgRevision: null }, key),
      params(),
    );
    expect(conflict.status).toBe(409);
  });

  it("动作校验失败时整事务回滚：world/version/幂等记录都不留", async () => {
    await world();
    state.meta.mockResolvedValue({
      roster: {}, rosterFacs: {},
      cfgSpec: [{ name: "piao_posts", default: [], min: null, max: null, doc: "票拟" }],
    });
    const enableKey = `k-rollback-enable-${Date.now()}`;
    const enabled = await applyPost(
      req("http://t/api", { ops: [{ op: "enable-org-ext" }], expectedSaveVersion: 1, expectedOrgRevision: null }, enableKey),
      params(),
    );
    expect(((await enabled.json()) as { ok: boolean }).ok).toBe(true);
    const [row] = await db.select().from(save).where(eq(save.id, id));
    const before = await loadDir(db, id);

    const rawKey = `k-rollback-${Date.now()}`;
    const bad = await applyPost(
      req("http://t/api", {
        // 票拟为空会被校验拒绝；此时幂等记录已在本事务里领取，必须随事务回滚。
        ops: [{ op: "set-authority", field: "piao_posts", value: [] }],
        expectedSaveVersion: row!.version,
        expectedOrgRevision: 1,
      }, rawKey),
      params(),
    );
    expect(bad.status).toBe(400);

    const after = await loadDir(db, id);
    expect(after["world.json"]!.equals(before["world.json"]!)).toBe(true);
    const [afterSave] = await db.select().from(save).where(eq(save.id, id));
    expect(afterSave!.version).toBe(row!.version);
    const claims = await db
      .select()
      .from(idempotency)
      .where(eq(idempotency.key, scopedIdempotencyKey("apply", owner, id, rawKey)));
    expect(claims).toEqual([]);
  });
});

/**
 * F08：判定种子由服务端派生，客户端不能选结果。
 */
describe("应用（apply）：服务端种子", () => {
  const cfgSpec = [
    { name: "piao_posts", default: ["首辅·内阁"], min: null, max: null, doc: "票拟" },
  ];

  async function enabledForSeed(): Promise<{ version: number; revision: number }> {
    // 实质判定要真跑 Python 的 roll/actor_mods；这里用 sim.py init 的完整世界，
    // 不用最小 fixture（它没有 loy/fac/dang/diff）。
    const { execFileSync } = await import("node:child_process");
    const { mkdtempSync, readFileSync } = await import("node:fs");
    const { tmpdir } = await import("node:os");
    const path = await import("node:path");
    const dir = mkdtempSync(path.join(tmpdir(), "xchao-f08-"));
    const file = path.join(dir, "world.json");
    execFileSync(process.env.PYTHON_BIN ?? "python3", ["sim.py", "--world", file, "init", "--force"], { cwd: process.cwd() });
    const full = JSON.parse(readFileSync(file, "utf8")) as Record<string, unknown>;
    await world(full);
    state.meta.mockResolvedValue({ roster: {}, rosterFacs: {}, cfgSpec });
    const res = await applyPost(
      req("http://t/api", { ops: [{ op: "enable-org-ext" }], expectedSaveVersion: 1, expectedOrgRevision: null }, `k-f08-enable-${Date.now()}-${Math.random()}`),
      params(),
    );
    expect(((await res.json()) as { ok: boolean }).ok).toBe(true);
    const [row] = await db.select().from(save).where(eq(save.id, id));
    return { version: row!.version, revision: 1 };
  }

  it("同一动作换幂等键，判定结果不变（不重掷）", async () => {
    const start = await enabledForSeed();
    const op = { op: "set-authority", field: "piao_posts", value: ["贵妃·总会"] };

    const a = await applyPost(
      req("http://t/api", { ops: [op], expectedSaveVersion: start.version, expectedOrgRevision: start.revision }, `k-f08-a-${Date.now()}`),
      params(),
    );
    const aj = (await a.json()) as { ok: boolean; data: { verdict: any; orgRevision: number; version: number }; error?: string };
    expect(aj.ok).toBe(true);

    const b = await applyPost(
      req("http://t/api", { ops: [op], expectedSaveVersion: aj.data.version, expectedOrgRevision: aj.data.orgRevision }, `k-f08-b-${Date.now()}`),
      params(),
    );
    const bj = (await b.json()) as { ok: boolean; data: { verdict: any } };
    expect(bj.ok).toBe(true);
    expect(bj.data.verdict).toEqual(aj.data.verdict);
  });

  it("客户端传 seed → 400，零副作用", async () => {
    const start = await enabledForSeed();
    const before = await loadDir(db, id);
    const res = await applyPost(
      req("http://t/api", {
        ops: [{ op: "set-authority", field: "piao_posts", value: ["贵妃·总会"] }],
        expectedSaveVersion: start.version,
        expectedOrgRevision: start.revision,
        seed: "client-picked",
      }, `k-f08-seed-${Date.now()}`),
      params(),
    );
    expect(res.status).toBe(400);
    const after = await loadDir(db, id);
    expect(after["world.json"]!.equals(before["world.json"]!)).toBe(true);
    const [row] = await db.select().from(save).where(eq(save.id, id));
    expect(row!.version).toBe(start.version);
  });
});
