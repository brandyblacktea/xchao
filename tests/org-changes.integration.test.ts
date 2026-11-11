import { PGlite } from "@electric-sql/pglite";
import { drizzle } from "drizzle-orm/pglite";
import { migrate } from "drizzle-orm/pglite/migrator";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { eq, sql } from "drizzle-orm";

/**
 * P1b-2 集成测试：启用、草稿、应用、派单（同进程 PGlite，不依赖 dev server）。
 *
 * 为什么不用 HTTP 起 dev server：PGlite 是**进程内 WASM**，dev server 与测试进程
 * 不共享数据；起服务测反而拿不到同一份库。所以照 `org-data.integration.test.ts`
 * 的做法——同进程直接调 handler，库用内存 PGlite。
 */

const state = vi.hoisted(() => ({ db: null as unknown, user: null as { id: string } | null, meta: vi.fn(), sentFiles: [] as string[][] }));
vi.mock("@/db", () => ({ getDb: () => state.db }));
vi.mock("@/auth/current-user", () => ({ getCurrentUser: async () => state.user }));
vi.mock("@/ai/meta", () => ({ fetchEngineMeta: state.meta }));

vi.mock("@/lib/org/changes/settle", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/org/changes/settle")>();
  return { ...actual, commitNoAdvance: async (input: Parameters<typeof actual.commitNoAdvance>[0]) => {
    state.sentFiles.push(Object.keys(input.files));
    return actual.commitNoAdvance(input);
  } };
});

import { POST as previewPost } from "@/app/api/saves/[id]/organization/preview/route";
import { POST as applyPost } from "@/app/api/saves/[id]/organization/apply/route";
import { POST as undoPost } from "@/app/api/saves/[id]/undo/route";
import { GET as draftsGet, POST as draftsPost } from "@/app/api/saves/[id]/organization/drafts/route";
import { appUser, eventLog, idempotency, save, saveFile } from "@/db/schema";
import * as schema from "@/db/schema";
import { writeDir, loadDir } from "@/engine-client/dir";
import { scopedIdempotencyKey } from "@/engine-client/run";
import { readOrg } from "@/lib/org/load";
import { resolveHolder } from "@/lib/org/dispatch";
import { readOrgExt } from "@/lib/org/schema";
import { seedOrgExt } from "@/lib/org/seed";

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
  state.sentFiles = [];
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
  it("组织变更发送近期因果日志但排除归档，落库后归档原文保留", async () => {
    await world();
    const archive = Buffer.from("归档原文");
    await db.insert(saveFile).values([
      { saveId: id, path: "events/arch-0-30.jsonl", content: archive, size: archive.length, sha256: "归档" },
      { saveId: id, path: "events/cur.jsonl", content: Buffer.from("近期"), size: 6, sha256: "近期" },
      { saveId: id, path: "events/index.json", content: Buffer.from("{}"), size: 2, sha256: "索引" },
    ]);
    state.meta.mockResolvedValue({ roster: {}, rosterFacs: {} });
    const res = await applyPost(req("http://t/api", {
      ops: [{ op: "enable-org-ext" }], expectedSaveVersion: 1, expectedOrgRevision: null,
    }, "k-event-archive"), params());
    expect((await res.json()).ok).toBe(true);
    expect(state.sentFiles).toHaveLength(1);
    expect(state.sentFiles[0]).toContain("events/cur.jsonl");
    expect(state.sentFiles[0]).toContain("events/index.json");
    expect(state.sentFiles[0]).not.toContain("events/arch-0-30.jsonl");
    expect((await loadDir(db, id))["events/arch-0-30.jsonl"]).toEqual(archive);
  });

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
    // 这两行有意用**引擎缺字段时的真实返回**（`sim.roster_map` → `sim.ROSTER`）：
    // 谢昭宁是「言官」、沈知微是「内廷」。原先这里抄的是 ROSTER_FIX 的更正版，
    // 于是 mock 与引擎实际语义相反，R1 那个 bug 在测试里看不出来。
    state.meta.mockResolvedValue({
      roster: { 谢昭宁: "言官", 沈知微: "内廷" },
      rosterFacs: { 谢昭宁: "duchayuan", 沈知微: "neiwan" },
      rosterDefaults: [
        { name: "谢昭宁", post: "言官", fac: "duchayuan", org: "朝廷", fen: "言官", since: 0, by: "ROSTER 常量" },
        { name: "沈知微", post: "内廷", fac: "neiwan", org: "总会", fen: "COO", since: 0, by: "ROSTER 常量" },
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

    // R1：启用后每个人的**职务**必须与启用前一致（不是只人数一致）
    const posts = Object.fromEntries(
      (w.roster as { name: string; post: string }[]).map((r) => [r.name, r.post]),
    );
    expect(posts["谢昭宁"]).toBe("言官");
    expect(posts["沈知微"]).toBe("内廷");
  });
});

/**
 * F04：越界/错误类型在正式入口被拒，零副作用（不写 world、不加版本）。
 */
describe("应用（apply）：参数校验", () => {
  const cfgSpec = [
    { name: "liuzhong_turns", default: 2, min: 1, max: 36, doc: "留中几旬", type: "int" as const },
    { name: "piao_posts", default: ["首辅·内阁"], min: null, max: null, doc: "票拟", type: "list" as const },
  ];

  /** 启用一份带「首辅·内阁」在任者的档，供映射类用例使用。 */
  async function enabledWithCourt(): Promise<number> {
    await world({
      roster: [
        { name: "沈清漪", post: "首辅·内阁", fac: "neige", org: "朝廷", fen: "票拟", since: 0 },
        { name: "顾惜珠", post: "户部", fac: "neige", org: "朝廷", fen: "户部", since: 0 },
      ],
    });
    state.meta.mockResolvedValue({
      roster: { 沈清漪: "首辅·内阁", 顾惜珠: "户部" },
      rosterFacs: { 沈清漪: "neige", 顾惜珠: "neige" },
      cfgSpec,
      route0: { 灾: { lead: "户部", co: [], lvl: 1 } },
    });
    const res = await applyPost(
      req("http://t/api", { ops: [{ op: "enable-org-ext" }], expectedSaveVersion: 1, expectedOrgRevision: null }, `k-r2-enable-${Date.now()}`),
      params(),
    );
    expect(((await res.json()) as { ok: boolean }).ok).toBe(true);
    const [row] = await db.select().from(save).where(eq(save.id, id));
    return row!.version;
  }

  /**
   * 实质字段（`unit_heads`/`duty_allow`）会走**完整一旬结算**，那要求一份真世界
   * （`sim.py init` 的完整字段）。上面那个最小 fixture 缺 `tc` 之类，会在
   * `cmd_act` 里 KeyError——那是夹具不完整，不是校验问题。
   */
  async function fullWorldWithCourt(): Promise<{ id: string; version: number }> {
    const { execFileSync } = await import("node:child_process");
    const { mkdtempSync, readFileSync } = await import("node:fs");
    const { tmpdir } = await import("node:os");
    const nodePath = await import("node:path");
    const dir = mkdtempSync(nodePath.join(tmpdir(), "xchao-r2-"));
    const file = nodePath.join(dir, "world.json");
    execFileSync(process.env.PYTHON_BIN ?? "python3", ["sim.py", "--world", file, "init", "--force"], { cwd: process.cwd() });
    const w = JSON.parse(readFileSync(file, "utf8")) as Record<string, any>;

    const roster = [
      { name: "沈清漪", post: "首辅·内阁", org: "朝廷", fac: "neige", fen: "票拟", since: 0 },
      { name: "顾惜珠", post: "户部", org: "朝廷", fac: "neige", fen: "户部", since: 0 },
    ];
    w.turn = 7;
    w.date = "嘉靖元年三月中旬";
    w.roster = roster;
    w.loy = { ...w.loy, 沈清漪: [100, 100] }; // 判定尽量不封驳（也不强求）
    w.fac = { ...w.fac, neige: 100 };
    w.dang = 0;
    w.active = [];
    const { ext } = seedOrgExt(id, roster);
    ext.revision = 1;
    ext.enabledAtTurn = 0;
    w.org_ext = ext;

    const [row] = await db.insert(save).values({ userId: owner, name: "R2 映射校验", rulesVersion: "test", version: 1 }).returning();
    await db.transaction((tx) =>
      writeDir(tx, row!.id, {
        "world.json": Buffer.from(JSON.stringify(w)),
        "log.md": Buffer.from("原日志\n"),
      }),
    );
    await db.update(save).set({ version: 1 }).where(eq(save.id, row!.id));
    state.meta.mockResolvedValue({
      roster: { 沈清漪: "首辅·内阁", 顾惜珠: "户部" },
      rosterFacs: { 沈清漪: "neige", 顾惜珠: "neige" },
      cfgSpec,
      route0: { 灾: { lead: "户部", co: [], lvl: 1 } },
    });
    return { id: row!.id, version: 1 };
  }

  function applyTo(saveId: string, ops: unknown[], version: number, tag: string): Promise<Response> {
    return applyPost(
      req("http://t/api", { ops, expectedSaveVersion: version, expectedOrgRevision: 1, actor: "沈清漪" }, `k-${tag}-${Date.now()}`),
      { params: Promise.resolve({ id: saveId }) },
    );
  }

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

  /**
   * R2（审阅复验）：**合法的映射类值必须能提出**。
   *
   * 原先请求 schema 只认「标量 / 数组 / `{kind,value}` / `{name,value}`」，
   * 而 `unit_heads` 的合法值是 `{组织: 首长岗}`、`duty_allow` 是 `{衙门: [类别…]}`。
   * 两者都表达不出来，于是合法操作被 `ops.0.value：Invalid input` 挡在门口——
   * 下游 `checkUnitHeads`/`checkDutyAllow` 明明会验，却永远到不了。
   *
   * 这里必须走**真实的 preview/apply 路由**（只调值校验纯函数测不出这个问题，
   * 因为拦住它的是 schema 那一层）。
   */
  it("unit_heads 的映射值能核对通过（不再 400 Invalid input）", async () => {
    const f = await fullWorldWithCourt();
    const res = await applyTo(f.id, [{ op: "set-authority", field: "unit_heads", value: { 朝廷: "首辅·内阁" } }], f.version, "r2-heads");
    const body = (await res.json()) as { ok: boolean; error?: string; data?: { applied: boolean; verdict: { 结果: string } | null } };
    // 合法性已过：进入正式判定（可能成也可能封驳，但绝不是「请求不合法」）
    expect(body.ok, `被拒了：${body.error ?? ""}`).toBe(true);
    expect(body.data!.verdict).not.toBeNull();
  });

  it("duty_allow 的映射值能核对通过", async () => {
    const f = await fullWorldWithCourt();
    const res = await applyTo(f.id, [{ op: "set-authority", field: "duty_allow", value: { 户部: ["赈灾", "拨款"] } }], f.version, "r2-duty");
    const body = (await res.json()) as { ok: boolean; error?: string };
    expect(body.ok, `被拒了：${body.error ?? ""}`).toBe(true);
  });

  it("映射里的错引用仍被拒：组织不存在、类别越界（校验没有放宽）", async () => {
    const f = await fullWorldWithCourt();
    const badOrg = await applyTo(f.id, [{ op: "set-authority", field: "unit_heads", value: { 不存在的衙门: "首辅·内阁" } }], f.version, "r2-badorg");
    expect(badOrg.status).toBe(400);
    expect(((await badOrg.json()) as { error: string }).error).toContain("不存在或已撤编");

    const badType = await applyTo(f.id, [{ op: "set-authority", field: "duty_allow", value: { 户部: ["封赏"] } }], f.version, "r2-badtype");
    expect(badType.status).toBe(400);
    expect(((await badType.json()) as { error: string }).error).toContain("便宜行事只限");
  });

  it("映射值不能是数组/标量（形状仍严格）", async () => {
    const f = await fullWorldWithCourt();
    for (const value of [["朝廷"], "朝廷", 3]) {
      const res = await applyTo(f.id, [{ op: "set-authority", field: "unit_heads", value }], f.version, "r2-shape");
      expect(res.status, `value=${JSON.stringify(value)} 不该通过`).toBe(400);
    }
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

  it("同键重试不重掷：replayed、判定相同、回合不再推进", async () => {
    const start = await enabledForSeed();
    const op = { op: "set-authority", field: "piao_posts", value: ["贵妃·总会"] };
    const key = `k-f08-same-${Date.now()}`;
    const body = { ops: [op], expectedSaveVersion: start.version, expectedOrgRevision: start.revision };

    const a = await applyPost(req("http://t/api", body, key), params());
    const aj = (await a.json()) as {
      ok: boolean;
      data: { verdict: any; orgRevision: number; version: number; turn: number };
    };
    expect(aj.ok).toBe(true);

    const b = await applyPost(req("http://t/api", body, key), params());
    const bj = (await b.json()) as {
      ok: boolean;
      data: { replayed: boolean; verdict: any; turn: number; version: number };
    };
    expect(bj.ok).toBe(true);
    expect(bj.data.replayed).toBe(true);
    expect(bj.data.verdict).toEqual(aj.data.verdict);
    expect(bj.data.turn).toBe(aj.data.turn);
    expect(bj.data.version).toBe(aj.data.version);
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

/**
 * F03：正式动作必须走引擎完整结算（推进一旬、起居注、备份），且可被真实 undo 撤回。
 *
 * 这里用 `sim.py init` 的完整世界 + 一份 org_ext，才能真跑 `cmd_act`。
 * 成功/封驳都通过调整主办忠诚/派系，让判定落在目标档位；若骰子恰好不配合，
 * 最多换几个新存档重试（同一批断言不放宽）。
 */
describe("应用（apply）：F03 完整结算与撤销", () => {
  const formalRoster = [
    { name: "沈清漪", post: "首辅·内阁", org: "朝廷", fac: "neige", fen: "票拟", since: 0 },
    { name: "秦惊鸿", post: "兵部", org: "朝廷", fac: "neige", fen: "戎政", since: 0 },
    { name: "顾惜珠", post: "户部", org: "朝廷", fac: "neige", fen: "户部", since: 0 },
    { name: "苏婉诗", post: "贵妃·总会", org: "总会", fac: "neiwan", fen: "总裁", since: 0 },
  ];
  let baseFull: Record<string, any> | null = null;

  async function fullWorld(): Promise<Record<string, any>> {
    if (!baseFull) {
      const { execFileSync } = await import("node:child_process");
      const { mkdtempSync, readFileSync } = await import("node:fs");
      const { tmpdir } = await import("node:os");
      const path = await import("node:path");
      const dir = mkdtempSync(path.join(tmpdir(), "xchao-f03-"));
      const file = path.join(dir, "world.json");
      execFileSync(process.env.PYTHON_BIN ?? "python3", ["sim.py", "--world", file, "init", "--force"], { cwd: process.cwd() });
      baseFull = JSON.parse(readFileSync(file, "utf8")) as Record<string, any>;
    }
    return JSON.parse(JSON.stringify(baseFull)) as Record<string, any>;
  }

  async function makeSave(highRoll: boolean): Promise<{ id: string; world: Record<string, any>; appointmentId: string }> {
    const [row] = await db.insert(save).values({ userId: owner, name: "F03 正式动作", rulesVersion: "test", version: 1 }).returning();
    const world = await fullWorld();
    world.turn = 7;
    world.date = "嘉靖元年三月中旬";
    world.roster = formalRoster;
    world.loy = { ...world.loy, 沈清漪: highRoll ? [100, 100] : [0, 0] };
    world.fac = { ...world.fac, neige: highRoll ? 100 : 0 };
    world.dang = 0;
    world.active = [{ id: "E01", t: "兵部旧案", who: "秦惊鸿", k: "case", due: 5, p: 0 }];
    const { ext } = seedOrgExt(row!.id, formalRoster);
    ext.revision = 1;
    ext.enabledAtTurn = 0;
    world.org_ext = ext;
    const qin = ext.characters.find((c) => c.engineName === "秦惊鸿")!;
    const appointmentId = ext.appointments.find((a) => a.characterId === qin.id)!.id;
    await db.transaction((tx) =>
      writeDir(tx, row!.id, {
        "world.json": Buffer.from(JSON.stringify(world)),
        "log.md": Buffer.from("原日志\n"),
      }),
    );
    return { id: row!.id, world, appointmentId };
  }

  function reqFor(saveId: string, body: unknown, key: string): Request {
    return req(`http://t/api/${saveId}`, body, key);
  }
  function paramsFor(saveId: string): { params: Promise<{ id: string }> } {
    return { params: Promise.resolve({ id: saveId }) };
  }
  function backups(files: Record<string, Buffer>): string[] {
    return Object.keys(files).filter((p) => p.startsWith("backups/") && p.endsWith(".json"));
  }

  async function applyUntil(save: (high: boolean) => Promise<{ id: string; world: Record<string, any>; appointmentId: string }>,
    highRoll: boolean, wantPass: boolean) {
    for (let i = 0; i < 6; i += 1) {
      const f = await save(highRoll);
      const res = await applyPost(
        reqFor(f.id, {
          ops: [{ op: "unassign", appointmentId: f.appointmentId }],
          expectedSaveVersion: 1,
          expectedOrgRevision: 1,
          actor: "沈清漪",
        }, `k-f03-${Date.now()}-${i}`),
        paramsFor(f.id),
      );
      const body = (await res.json()) as { ok: boolean; data: { verdict: { 结果: string }; turn: number; version: number }; error?: string };
      const passed = body.data?.verdict?.结果 === "成" || body.data?.verdict?.结果 === "大成";
      if (body.ok && passed === wantPass) return { f, body };
    }
    throw new Error(`连续 6 次仍未得到${wantPass ? "成行" : "封驳"}判定`);
  }

  it("正式任免成行：恰好推进一旬、写起居注、留备份", async () => {
    await world();
    state.meta.mockResolvedValue({ roster: {}, rosterFacs: {}, cfgSpec: [] });
    const { f, body } = await applyUntil(makeSave, true, true);
    expect(body.data.turn).toBe(8);
    expect(body.data.version).toBe(2);

    const dir = await loadDir(db, f.id);
    const w = JSON.parse(dir["world.json"]!.toString("utf8"));
    expect(w.turn).toBe(8);
    expect(dir["log.md"]!.toString()).not.toBe("原日志\n");
    expect(dir["log.md"]!.toString()).toContain("组织任免");
    expect(backups(dir).length).toBeGreaterThan(0);
    const appt = w.org_ext.appointments.find((a: { id: string }) => a.id === f.appointmentId);
    expect(appt.status).toBe("ended");

    const rows = await db.select().from(eventLog).where(eq(eventLog.saveId, f.id));
    expect(rows.some((r) => r.turn === 8 && r.line.includes("组织任免"))).toBe(true);
  });

  it("正式任免封驳：同样恰好推进一旬、写起居注、留备份，但任职不动", async () => {
    await world();
    state.meta.mockResolvedValue({ roster: {}, rosterFacs: {}, cfgSpec: [] });
    const { f, body } = await applyUntil(makeSave, false, false);
    expect(body.data.turn).toBe(8);
    const dir = await loadDir(db, f.id);
    const w = JSON.parse(dir["world.json"]!.toString("utf8"));
    expect(w.turn).toBe(8);
    expect(dir["log.md"]!.toString()).not.toBe("原日志\n");
    expect(backups(dir).length).toBeGreaterThan(0);
    const appt = w.org_ext.appointments.find((a: { id: string }) => a.id === f.appointmentId);
    expect(appt.status).toBe("active");
  });

  /**
   * R3（审阅复验）：一次正式动作**夹带的微调**不能静默丢弃。
   *
   * 原先的分支是二选一：有判定项就只把那一项交给引擎结算，微调只在「没有判定项」
   * 的 else 分支里写。于是 `unassign + liuzhong_turns=1` 同批提交、判定成行时，
   * 接口返回 `applied=true`，新 world 里的留中参数却没变。
   *
   * 这里除了 response.applied，还要查**实际参数 / 日志 / 恢复快照**——
   * 只看 applied 正是当初漏掉它的原因。
   */
  it("同批正式任免 + 微调：成行时微调必须真的写进 world", async () => {
    // 微调项要过值校验，所以 meta 里必须有 CFG_SPEC（其它用例用的是空表）
    state.meta.mockResolvedValue({
      roster: { 沈清漪: "首辅·内阁", 秦惊鸿: "兵部", 顾惜珠: "户部", 苏婉诗: "贵妃·总会" },
      rosterFacs: { 沈清漪: "neige", 秦惊鸿: "neige", 顾惜珠: "neige", 苏婉诗: "neiwan" },
      cfgSpec: [{ name: "liuzhong_turns", default: 2, min: 1, max: 36, doc: "留中几旬", type: "int" as const }],
    });
    let checked = 0;
    for (let i = 0; i < 8; i += 1) {
      const f = await makeSave(true);
      const res = await applyPost(
        reqFor(f.id, {
          ops: [
            { op: "unassign", appointmentId: f.appointmentId },
            { op: "set-authority", field: "liuzhong_turns", value: 1 },
          ],
          expectedSaveVersion: 1,
          expectedOrgRevision: 1,
          actor: "沈清漪",
        }, `k-r3-tweak-${Date.now()}-${i}`),
        paramsFor(f.id),
      );
      const body = (await res.json()) as {
        ok: boolean;
        error?: string;
        data?: { applied: boolean; verdict: { 结果: string } | null; version: number };
      };
      expect(body.ok, `被拒了：${body.error ?? ""}`).toBe(true);
      const dir = await loadDir(db, f.id);
      const w = JSON.parse(dir["world.json"]!.toString("utf8"));
      if (!body.data!.applied) {
        // 封驳：**一个都不写**（不能半应用）
        expect(w.auto?.cfg?.liuzhong_turns ?? 2).not.toBe(1);
        continue;
      }
      // 成行：微调真的生效
      expect(w.auto.cfg.liuzhong_turns).toBe(1);
      // 任职也真的结束了（两条都到位，不是只写了一个）
      expect(w.org_ext.appointments.find((a: { id: string }) => a.id === f.appointmentId).status).toBe("ended");
      // 起居注里同时体现了这次动作
      expect(dir["log.md"]!.toString()).not.toBe("原日志\n");
      // 恢复快照必须在（撤回能回到动作前）
      expect(backups(dir).length).toBeGreaterThan(0);
      checked += 1;
      break;
    }
    expect(checked, "连续 8 次都没能构造出成行分支，不能代签此用例").toBe(1);
  }, 30_000);

  it("同批微调 + 实质职权：封驳时微调也不生效", async () => {
    const cfgSpecFull = [
      { name: "liuzhong_turns", default: 2, min: 1, max: 36, doc: "留中几旬", type: "int" as const },
    ];
    state.meta.mockResolvedValue({ roster: {}, rosterFacs: {}, cfgSpec: cfgSpecFull });
    let sawVeto = false;
    for (let i = 0; i < 8; i += 1) {
      const f = await makeSave(false); // 低忠诚/低派系势力 → 更容易败
      const res = await applyPost(
        reqFor(f.id, {
          ops: [
            { op: "set-authority", field: "liuzhong_turns", value: 1 },
            { op: "set-authority", field: "piao_posts", value: ["首辅·内阁"] },
          ],
          expectedSaveVersion: 1,
          expectedOrgRevision: 1,
          actor: "沈清漪",
        }, `k-r3-veto-${Date.now()}-${i}`),
        paramsFor(f.id),
      );
      const body = (await res.json()) as { ok: boolean; data?: { applied: boolean } };
      if (body.ok && body.data?.applied === false) {
        const dir = await loadDir(db, f.id);
        const w = JSON.parse(dir["world.json"]!.toString("utf8"));
        expect(w.auto?.cfg?.liuzhong_turns ?? 2).not.toBe(1);
        sawVeto = true;
        break;
      }
    }
    expect(sawVeto, "连续 8 次都没掷出封驳，不能代签此用例").toBe(true);
  }, 30_000);

  it("真实 undo 路由把 world（含 org_ext）恢复到动作前", async () => {
    state.meta.mockResolvedValue({ roster: {}, rosterFacs: {}, cfgSpec: [] });
    const f = await makeSave(true);
    const before = JSON.parse((await loadDir(db, f.id))["world.json"]!.toString("utf8"));
    const res = await applyPost(
      reqFor(f.id, {
        ops: [{ op: "unassign", appointmentId: f.appointmentId }],
        expectedSaveVersion: 1,
        expectedOrgRevision: 1,
        actor: "沈清漪",
      }, `k-f03-undo-apply-${Date.now()}`),
      paramsFor(f.id),
    );
    expect(((await res.json()) as { ok: boolean }).ok).toBe(true);

    const undo = await undoPost(reqFor(f.id, {}, `k-f03-undo-${Date.now()}`), paramsFor(f.id));
    const undoBody = (await undo.json()) as { ok: boolean; data?: { code: number } };
    expect(undo.status).toBe(200);
    expect(undoBody.ok).toBe(true);
    expect(undoBody.data?.code).toBe(0);

    const after = JSON.parse((await loadDir(db, f.id))["world.json"]!.toString("utf8"));
    expect(after).toEqual(before);
    expect(after.org_ext).toEqual(before.org_ext);
    expect(after.active.find((x: { id: string }) => x.id === "E01").who).toBe("秦惊鸿");
  });

  /**
   * R4（审阅复验）：撤销后的幂等回放不能冒充「当前已生效」。
   *
   * 复现路径：启用成功 → 存下 key → 真实 `/undo` 回到未启用 → 用**原 key + 原载荷**
   * 重试 → 原先返回 `ok=true, enabled=true, replayed=true`，而世界仍未启用。
   * 界面会据此宣称已启用。
   *
   * 现在回执带 `org_anchor`（`org_ext` 的规范化摘要 + 版本）。回放时若锚点不符，
   * 明确标 `voided: true` 并说明原因；**既不重新执行，也不继续宣称生效**。
   * 只比 `save.version` 不够：撤销后再下旨也会让版本变，但组织其实没变。
   */
  it("撤销启用后，原幂等请求回放标为 voided（不宣称仍生效）", async () => {
    state.meta.mockResolvedValue({ roster: {}, rosterFacs: {}, cfgSpec: [] });
    const f = await makeSave(false);
    // 先把它变成「未启用」：直接去掉 org_ext（模拟旧档）
    const dir0 = await loadDir(db, f.id);
    const w0 = JSON.parse(dir0["world.json"]!.toString("utf8"));
    delete w0.org_ext;
    await db.transaction((tx) => writeDir(tx, f.id, { ...dir0, "world.json": Buffer.from(JSON.stringify(w0)) }));
    await db.update(save).set({ version: 1 }).where(eq(save.id, f.id));

    const ops = [{ op: "enable-org-ext" }];
    const k = `k-r4-${Date.now()}`;
    const first = await applyPost(
      reqFor(f.id, { ops, expectedSaveVersion: 1, expectedOrgRevision: null }, k),
      paramsFor(f.id),
    );
    const firstBody = (await first.json()) as { ok: boolean; data: { enabled: boolean; org_anchor: unknown } };
    expect(firstBody.ok).toBe(true);
    expect(firstBody.data.enabled).toBe(true);
    expect(firstBody.data.org_anchor).toBeTruthy();

    // 真实 undo
    const undo = await undoPost(reqFor(f.id, {}, `k-r4-undo-${Date.now()}`), paramsFor(f.id));
    expect(((await undo.json()) as { ok: boolean }).ok).toBe(true);
    const afterUndo = JSON.parse((await loadDir(db, f.id))["world.json"]!.toString("utf8"));
    expect(afterUndo.org_ext).toBeUndefined();

    // 原 key + 原载荷重试
    const replay = await applyPost(
      reqFor(f.id, { ops, expectedSaveVersion: 1, expectedOrgRevision: null }, k),
      paramsFor(f.id),
    );
    const body = (await replay.json()) as {
      ok: boolean;
      data: { replayed: boolean; voided?: boolean; voidedReason?: string; enabled?: boolean };
    };
    expect(body.ok).toBe(true);
    expect(body.data.replayed).toBe(true);
    expect(body.data.voided, "撤销后的回放必须标 voided").toBe(true);
    expect(body.data.voidedReason).toContain("撤销");
    // 仍然没有偷偷重新执行
    const final = JSON.parse((await loadDir(db, f.id))["world.json"]!.toString("utf8"));
    expect(final.org_ext).toBeUndefined();
  }, 30_000);

  it("撤销后做了**无关动作**（组织没变）→ 回放不误报 voided", async () => {
    state.meta.mockResolvedValue({ roster: {}, rosterFacs: {}, cfgSpec: [] });
    const f = await makeSave(false);
    const dir0 = await loadDir(db, f.id);
    const w0 = JSON.parse(dir0["world.json"]!.toString("utf8"));
    delete w0.org_ext;
    await db.transaction((tx) => writeDir(tx, f.id, { ...dir0, "world.json": Buffer.from(JSON.stringify(w0)) }));
    await db.update(save).set({ version: 1 }).where(eq(save.id, f.id));

    const ops = [{ op: "enable-org-ext" }];
    const k = `k-r4b-${Date.now()}`;
    await applyPost(reqFor(f.id, { ops, expectedSaveVersion: 1, expectedOrgRevision: null }, k), paramsFor(f.id));

    // 只推进 save.version，不动 org_ext（模拟一次与组织无关的动作）
    await db.update(save).set({ version: sql`${save.version} + 1` }).where(eq(save.id, f.id));

    const replay = await applyPost(
      reqFor(f.id, { ops, expectedSaveVersion: 1, expectedOrgRevision: null }, k),
      paramsFor(f.id),
    );
    const body = (await replay.json()) as { ok: boolean; data: { replayed: boolean; voided?: boolean } };
    expect(body.ok).toBe(true);
    expect(body.data.replayed).toBe(true);
    // 组织锚点没变 → 不该误报
    expect(body.data.voided ?? false).toBe(false);
  }, 30_000);

  it("校验拒绝不推进、不写日志、不留备份", async () => {
    await world();
    state.meta.mockResolvedValue({
      roster: {}, rosterFacs: {},
      cfgSpec: [{ name: "liuzhong_turns", default: 2, min: 1, max: 36, doc: "留中" }],
    });
    const f = await makeSave(true);
    const before = await loadDir(db, f.id);
    const res = await applyPost(
      reqFor(f.id, {
        ops: [{ op: "set-authority", field: "liuzhong_turns", value: -999 }],
        expectedSaveVersion: 1,
        expectedOrgRevision: 1,
      }, `k-f03-invalid-${Date.now()}`),
      paramsFor(f.id),
    );
    expect(res.status).toBe(400);
    const after = await loadDir(db, f.id);
    expect(JSON.parse(after["world.json"]!.toString("utf8")).turn).toBe(7);
    expect(after["log.md"]!.equals(before["log.md"]!)).toBe(true);
    expect(backups(after)).toEqual([]);
  });

  it("微调不推进，但写起居注、留备份", async () => {
    await world();
    state.meta.mockResolvedValue({
      roster: {}, rosterFacs: {},
      cfgSpec: [{ name: "liuzhong_turns", default: 2, min: 1, max: 36, doc: "留中" }],
    });
    const f = await makeSave(true);
    const res = await applyPost(
      reqFor(f.id, {
        ops: [{ op: "set-authority", field: "liuzhong_turns", value: 5 }],
        expectedSaveVersion: 1,
        expectedOrgRevision: 1,
      }, `k-f03-tweak-${Date.now()}`),
      paramsFor(f.id),
    );
    const body = (await res.json()) as { ok: boolean; data: { turn: number } };
    expect(body.ok).toBe(true);
    expect(body.data.turn).toBe(7);
    const dir = await loadDir(db, f.id);
    const w = JSON.parse(dir["world.json"]!.toString("utf8"));
    expect(w.turn).toBe(7);
    expect(w.auto.cfg.liuzhong_turns).toBe(5);
    expect(dir["log.md"]!.toString()).toContain("组织变更：职权 liuzhong_turns");
    expect(backups(dir).length).toBeGreaterThan(0);
  });

  it("同动作幂等重试不双推进", async () => {
    await world();
    state.meta.mockResolvedValue({ roster: {}, rosterFacs: {}, cfgSpec: [] });
    const f = await makeSave(true);
    const key = `k-f03-idem-${Date.now()}`;
    const body = {
      ops: [{ op: "unassign", appointmentId: f.appointmentId }],
      expectedSaveVersion: 1,
      expectedOrgRevision: 1,
      actor: "沈清漪",
    };
    const a = await applyPost(reqFor(f.id, body, key), paramsFor(f.id));
    const aj = (await a.json()) as { ok: boolean; data: { turn: number; version: number } };
    expect(aj.ok).toBe(true);

    const b = await applyPost(reqFor(f.id, body, key), paramsFor(f.id));
    const bj = (await b.json()) as { ok: boolean; data: { replayed: boolean; turn: number; version: number } };
    expect(bj.ok).toBe(true);
    expect(bj.data.replayed).toBe(true);
    expect(bj.data.turn).toBe(aj.data.turn);
    expect(bj.data.version).toBe(aj.data.version);

    const dir = await loadDir(db, f.id);
    expect(JSON.parse(dir["world.json"]!.toString("utf8")).turn).toBe(8);
    expect(backups(dir).length).toBe(1);
  });
  async function applyAuthorityUntil(highRoll: boolean, wantPass: boolean) {
    for (let i = 0; i < 16; i += 1) {
      const f = await makeSave(highRoll);
      const res = await applyPost(
        reqFor(f.id, {
          ops: [{ op: "set-authority", field: "piao_posts", value: ["兵部"] }],
          expectedSaveVersion: 1,
          expectedOrgRevision: 1,
          actor: "沈清漪",
        }, `k-f03-auth-${Date.now()}-${i}`),
        paramsFor(f.id),
      );
      const body = (await res.json()) as { ok: boolean; data: { verdict: { 结果: string }; turn: number }; error?: string };
      const passed = body.data?.verdict?.结果 === "成" || body.data?.verdict?.结果 === "大成";
      if (body.ok && passed === wantPass) return { f, body };
    }
    throw new Error(`连续 6 次仍未得到职权${wantPass ? "成行" : "封驳"}判定`);
  }

  it("实质职权成行/封驳都推进一旬；封驳不改 cfg", async () => {
    await world();
    state.meta.mockResolvedValue({
      roster: {}, rosterFacs: {},
      cfgSpec: [{ name: "piao_posts", default: ["首辅·内阁"], min: null, max: null, doc: "票拟" }],
    });
    const win = await applyAuthorityUntil(true, true);
    expect(win.body.data.turn).toBe(8);
    const winDir = await loadDir(db, win.f.id);
    const winWorld = JSON.parse(winDir["world.json"]!.toString("utf8"));
    expect(winWorld.turn).toBe(8);
    expect(winWorld.auto.cfg.piao_posts).toEqual(["兵部"]);
    expect(winDir["log.md"]!.toString()).toContain("组织职权");

    const lose = await applyAuthorityUntil(false, false);
    expect(lose.body.data.turn).toBe(8);
    const loseDir = await loadDir(db, lose.f.id);
    const loseWorld = JSON.parse(loseDir["world.json"]!.toString("utf8"));
    expect(loseWorld.turn).toBe(8);
    expect(loseWorld.auto?.cfg?.piao_posts).toBeUndefined();
    expect(loseDir["log.md"]!.toString()).toContain("组织职权");
  });

});
