import { PGlite } from "@electric-sql/pglite";
import { eq } from "drizzle-orm";
import { drizzle } from "drizzle-orm/pglite";
import { migrate } from "drizzle-orm/pglite/migrator";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * T01 · PR A 的长期回归：分管写权威、撤销回执、派单幂等。
 *
 * 三条都是补充复验（`spec/补充复验_PR13-16_2026-10-29.md`）里的实际缺陷，
 * 这里把当时的复现固化成常态用例。与 `tools/golden/review-batch-13-16.repro.ts`
 * 的区别：那份是**审阅专用诊断**（显式运行、不进日常统计），这份进日常测试。
 */

const state = vi.hoisted(() => ({
  db: null as unknown,
  user: null as { id: string } | null,
  meta: vi.fn(),
}));
vi.mock("@/db", () => ({ getDb: () => state.db }));
vi.mock("@/auth/current-user", () => ({ getCurrentUser: async () => state.user }));
vi.mock("@/ai/meta", () => ({ fetchEngineMeta: state.meta }));

import * as schema from "@/db/schema";
import { appUser, save } from "@/db/schema";
import { loadDir, writeDir } from "@/engine-client/dir";
import { POST as apply } from "@/app/api/saves/[id]/organization/apply/route";
import { POST as undo } from "@/app/api/saves/[id]/undo/route";
import { POST as dispatch } from "@/app/api/saves/[id]/organization/dispatch/route";
import { seedOrgExt } from "@/lib/org/seed";
import { projectToLegacyRoster } from "@/lib/org/projection";
import { resolveFenBinding } from "@/lib/org/changes/fen";
import { applyChanges } from "@/lib/org/changes/apply";
import { interpretApplyReceipt, canExecuteAfterVoided, type ApplyReceipt } from "@/lib/org/changes/receipt-view";
import { buildReceipt, judgeReplay, readReceipt, worldDigest } from "@/lib/org/changes/receipt";
import { orgAnchor, sameAnchor } from "@/lib/org/changes/anchor";
import type { OrgExt } from "@/lib/org/schema";

const client = new PGlite();
const db = drizzle(client, { schema });
let owner = "";
let base: Record<string, any>;
let engineMeta: Record<string, any>;
const roster = [
  { name: "沈清漪", post: "首辅·内阁", org: "朝廷", fac: "neige", fen: "票拟" },
  { name: "秦惊鸿", post: "兵部", org: "朝廷", fac: "neige", fen: "戎政" },
];

beforeAll(async () => {
  state.db = db;
  await migrate(db, { migrationsFolder: "drizzle" });
  const [u] = await db.insert(appUser).values({ email: "t01-pr-a@test.invalid" }).returning();
  owner = u!.id;
  state.user = { id: owner };
  // 引擎元数据用真 Python 取一次：CFG_SPEC 只从引擎来，TS 不抄表
  const metaCode = [
    "import importlib.util,json",
    "spec=importlib.util.spec_from_file_location('t01_engine','api/engine/index.py')",
    "module=importlib.util.module_from_spec(spec);spec.loader.exec_module(module)",
    "print(json.dumps(module.meta_op({})['meta'],ensure_ascii=False))",
  ].join("\n");
  engineMeta = JSON.parse(execFileSync("python3", ["-c", metaCode], { encoding: "utf8" }));
  state.meta.mockResolvedValue(engineMeta);
  const dir = mkdtempSync(path.join(tmpdir(), "xchao-t01-a-"));
  const file = path.join(dir, "world.json");
  execFileSync("python3", ["sim.py", "--world", file, "init", "--force"]);
  base = JSON.parse(readFileSync(file, "utf8"));
}, 30_000);

afterAll(() => client.close());

beforeEach(() => {
  // 每个用例都重新给：`mockReset()` 会清掉返回值，缺了 meta 的 rosterFacs 会 500
  state.meta.mockResolvedValue(engineMeta);
});

async function fixture(overrides: Record<string, any> = {}): Promise<{ id: string; ext: OrgExt }> {
  const [row] = await db
    .insert(save)
    .values({ userId: owner, name: "T01 回归", rulesVersion: "t01", version: 1 })
    .returning();
  const w = { ...structuredClone(base), ...overrides };
  w.roster = roster;
  const ext = seedOrgExt(row!.id, roster).ext;
  w.org_ext = ext;
  await db.transaction((tx) =>
    writeDir(tx, row!.id, {
      "world.json": Buffer.from(JSON.stringify(w)),
      "log.md": Buffer.from("原日志\n"),
    }),
  );
  return { id: row!.id, ext };
}

async function readWorld(id: string): Promise<{ files: Record<string, Buffer>; world: Record<string, any> }> {
  const files = await loadDir(db, id);
  return { files, world: JSON.parse(files["world.json"]!.toString()) };
}

function req(id: string, body: unknown, key = crypto.randomUUID()): Request {
  return new Request(`http://local/api/saves/${id}`, {
    method: "POST",
    headers: { "content-type": "application/json", "idempotency-key": key },
    body: JSON.stringify(body),
  });
}

const params = (id: string) => ({ params: Promise.resolve({ id }) });

async function applyOps(id: string, ops: unknown[], revision: number | null, key?: string) {
  const res = await apply(req(id, { ops, expectedSaveVersion: 1, expectedOrgRevision: revision }, key), params(id));
  return { status: res.status, body: (await res.json()) as Record<string, any> };
}

async function doUndo(id: string) {
  const res = await undo(req(id, {}), params(id));
  return { status: res.status, body: (await res.json()) as Record<string, any> };
}

describe("B1 分管写权威任职，再由投影生成旧名册", () => {
  it("微调分管后重新读取，任职与兼容投影一致（不再被投影覆盖）", async () => {
    const f = await fixture();
    const first = await applyOps(f.id, [
      { op: "set-authority", field: "roster.fen", value: { name: "秦惊鸿", value: "新增验收分管" } },
    ], f.ext.revision);
    expect(first.body.ok, JSON.stringify(first.body)).toBe(true);
    expect(first.body.data.applied).toBe(true);

    const { world } = await readWorld(f.id);
    // 权威：任职
    const person = world.org_ext.characters.find((c: any) => c.engineName === "秦惊鸿");
    const primary = world.org_ext.appointments.find((a: any) => a.characterId === person.id && a.primary);
    expect(primary.fen).toBe("新增验收分管");
    // 投影：旧名册（同一份数据、两种形状）
    expect(world.roster.find((r: any) => r.name === "秦惊鸿").fen).toBe("新增验收分管");
  });

  it("兼任者只改主职那一条，其余任职的分管一字不动", async () => {
    // 一人两职：主职「兵部」、兼任「内阁行走」。名册是**投影产物**，所以按投影生成。
    const rosterBoth = [
      { name: "沈清漪", post: "首辅·内阁", org: "朝廷", fac: "neige", fen: "票拟" },
      { name: "秦惊鸿", post: "兵部", org: "朝廷", fac: "neige", fen: "戎政" },
      { name: "秦惊鸿", post: "内阁行走", org: "朝廷", fac: "neige", fen: "副署" },
    ];
    const [row] = await db
      .insert(save)
      .values({ userId: owner, name: "T01 兼任", rulesVersion: "t01", version: 1 })
      .returning();
    const seeded = seedOrgExt(row!.id, rosterBoth).ext;
    // 播种不替玩家决定主职；这里显式指定「兵部」为主职（模拟玩家先做过 change-primary）
    const person = seeded.characters.find((c) => c.engineName === "秦惊鸿")!;
    const appointments = seeded.appointments.filter((a) => a.characterId === person.id);
    const main = appointments.find((a) => seeded.positions.find((p) => p.id === a.positionId)?.name === "兵部")!;
    for (const a of appointments) a.primary = a.id === main.id;
    seeded.legacyBindings.find((b) => b.characterId === person.id)!.primaryAppointmentId = main.id;

    const projected = projectToLegacyRoster(seeded, 0, () => "neige");
    expect(projected.pending).toEqual([]);
    const w = { ...structuredClone(base), roster: projected.roster, org_ext: seeded };
    await db.transaction((tx) =>
      writeDir(tx, row!.id, {
        "world.json": Buffer.from(JSON.stringify(w)),
        "log.md": Buffer.from("原日志\n"),
      }),
    );

    const res = await applyOps(row!.id, [
      { op: "set-authority", field: "roster.fen", value: { name: "秦惊鸿", value: "新戎政" } },
    ], seeded.revision);
    expect(res.body.ok, JSON.stringify(res.body)).toBe(true);

    const after = await readWorld(row!.id);
    const appts = after.world.org_ext.appointments.filter((a: any) => a.characterId === person.id);
    const byPos = new Map(appts.map((a: any) => [
      after.world.org_ext.positions.find((p: any) => p.id === a.positionId).name,
      a.fen,
    ]));
    expect(byPos.get("兵部")).toBe("新戎政");
    expect(byPos.get("内阁行走")).toBe("副署");
    // 投影只反映主职那一条
    expect(after.world.roster.find((r: any) => r.name === "秦惊鸿").fen).toBe("新戎政");
  });

  it("没有主职/没有在任时明确拒绝，零副作用", async () => {
    const f = await fixture();
    // 把秦惊鸿唯一的任职去掉 primary：没有主职就无法确定改哪一条
    const { world } = await readWorld(f.id);
    const person = world.org_ext.characters.find((c: any) => c.engineName === "秦惊鸿");
    for (const a of world.org_ext.appointments) if (a.characterId === person.id) a.primary = false;
    await db.transaction((tx) =>
      writeDir(tx, f.id, { "world.json": Buffer.from(JSON.stringify(world)) }),
    );

    const before = await readWorld(f.id);
    const res = await applyOps(f.id, [
      { op: "set-authority", field: "roster.fen", value: { name: "秦惊鸿", value: "改不动的分管" } },
    ], world.org_ext.revision);

    // 核对阶段就拦住（400），不是「执行了才发现」——两条路径用同一套绑定规则
    expect(res.status).toBe(400);
    expect(String(res.body.error ?? "")).toMatch(/主职/);
    const after = await readWorld(f.id);
    expect(after.world).toEqual(before.world);
  });

  it("绑定规则本身：唯一主职才算得出改哪一条", () => {
    const ext = seedOrgExt("fen-unit", roster).ext;
    const person = ext.characters.find((c) => c.engineName === "秦惊鸿")!;
    // 唯一任职由播种自动成为主职
    expect(ext.appointments.find((a) => a.characterId === person.id)!.primary).toBe(true);
    const ok = resolveFenBinding(ext, "秦惊鸿", 0);
    expect(ok.ok).toBe(true);

    // 加一条兼任但不指定主职 → 播种后仍只有原主职，绑定不变
    const noSuch = resolveFenBinding(ext, "查无此人", 0);
    expect(noSuch.ok).toBe(false);

    // 两条主职（数据矛盾）→ 不猜
    const copy = JSON.parse(JSON.stringify(ext)) as OrgExt;
    const two = copy.appointments.filter((a) => a.characterId === person.id);
    if (two.length === 1) two[0]!.primary = true;
    copy.appointments.push({
      id: "a_extra", characterId: person.id, positionId: copy.positions[0]!.id,
      startTurn: 0, endTurn: null, primary: true, source: "manual", status: "active",
    });
    const conflict = resolveFenBinding(copy, "秦惊鸿", 0);
    expect(conflict.ok).toBe(false);
  });

  it("applyChanges 里 roster.fen 与组织变更同一遍生效（不存在先写后被覆盖）", () => {
    const ext = seedOrgExt("fen-batch", roster).ext;
    const outcome = applyChanges(ext, [
      { op: "set-authority", field: "roster.fen", value: { name: "沈清漪", value: "总揽票拟" } },
    ], null, 0, { ext, turn: 0 });
    expect(outcome.applied).toBe(true);
    const person = outcome.ext.characters.find((c) => c.engineName === "沈清漪")!;
    expect(outcome.ext.appointments.find((a) => a.characterId === person.id)!.fen).toBe("总揽票拟");
    // 原对象没被就地改（applyChanges 必须返回新副本）
    const origPerson = ext.characters.find((c) => c.engineName === "沈清漪")!;
    expect(ext.appointments.find((a) => a.characterId === origPerson.id)!.fen).toBe("票拟");
  });

  it("混合批次：减兼成行时分管一起写进权威；封驳则两者都不生效", async () => {
    // 减兼（还有别的在任）才算得出可投影的结果：若免到「无在任」，
    // 投影会明确报 pending（在册但无在任岗位），旧名册按规矩不更新。
    const build = async () => {
      const rosterBoth = [
        { name: "沈清漪", post: "首辅·内阁", org: "朝廷", fac: "neige", fen: "票拟" },
        { name: "秦惊鸿", post: "兵部", org: "朝廷", fac: "neige", fen: "戎政" },
        { name: "秦惊鸿", post: "内阁行走", org: "朝廷", fac: "neige", fen: "副署" },
      ];
      const [row] = await db
        .insert(save)
        .values({ userId: owner, name: "T01 混批", rulesVersion: "t01", version: 1 })
        .returning();
      const seeded = seedOrgExt(row!.id, rosterBoth).ext;
      const person = seeded.characters.find((c) => c.engineName === "秦惊鸿")!;
      const appts = seeded.appointments.filter((a) => a.characterId === person.id);
      const main = appts.find((a) => seeded.positions.find((p) => p.id === a.positionId)?.name === "兵部")!;
      for (const a of appts) a.primary = a.id === main.id;
      seeded.legacyBindings.find((b) => b.characterId === person.id)!.primaryAppointmentId = main.id;
      const side = appts.find((a) => a.id !== main.id)!;

      const projected = projectToLegacyRoster(seeded, 0, () => "neige");
      expect(projected.pending, "夹具必须可无损投影").toEqual([]);
      const w = {
        ...structuredClone(base),
        roster: projected.roster,
        org_ext: seeded,
        // 让判定更容易成行：主办好感满、无党争
        diff: "宽仁", dang: 0,
        loy: { ...base.loy, 沈清漪: [100, 100] }, fac: { ...base.fac, neige: 100 },
      };
      await db.transaction((tx) =>
        writeDir(tx, row!.id, {
          "world.json": Buffer.from(JSON.stringify(w)),
          "log.md": Buffer.from("原日志\n"),
        }),
      );
      return { id: row!.id, revision: seeded.revision, sideId: side.id };
    };

    let sawApplied = false;
    let sawVeto = false;
    for (let i = 0; i < 8 && !(sawApplied && sawVeto); i += 1) {
      const fx = await build();
      const res = await applyOps(fx.id, [
        { op: "unassign", appointmentId: fx.sideId },
        { op: "set-authority", field: "roster.fen", value: { name: "沈清漪", value: "兼任票拟" } },
      ], fx.revision);
      expect(res.body.ok, JSON.stringify(res.body)).toBe(true);
      const after = await readWorld(fx.id);
      const shen = after.world.org_ext.characters.find((c: any) => c.engineName === "沈清漪");
      const shenPrimary = after.world.org_ext.appointments.find((a: any) => a.characterId === shen.id && a.primary);
      const projected = after.world.roster.find((r: any) => r.name === "沈清漪");

      if (res.body.data.applied === false) {
        // 封驳也是完成的一次判定：分管与任职都不许动
        sawVeto = true;
        expect(shenPrimary.fen).toBe("票拟");
        expect(projected.fen).toBe("票拟");
      } else {
        sawApplied = true;
        // 成行：分管写进权威任职，投影随之更新（不再「接口说生效、读到还是旧值」）
        expect(shenPrimary.fen).toBe("兼任票拟");
        expect(projected.fen).toBe("兼任票拟");
      }
    }
    expect(sawApplied || sawVeto, "八次都没跑出任何一种分支，不能代签").toBe(true);
  }, 60_000);
});

describe("B2 撤销后的原键重试只作历史回执", () => {
  it("微调成功后撤销 → 原键原载荷重试：voided、不重新执行", async () => {
    const f = await fixture();
    const ops = [{ op: "set-authority", field: "roster.fen", value: { name: "秦惊鸿", value: "会被撤销的分管" } }];
    const key = crypto.randomUUID();
    const first = await applyOps(f.id, ops, f.ext.revision, key);
    expect(first.body.ok).toBe(true);
    expect(first.body.data.applied).toBe(true);

    const undone = await doUndo(f.id);
    expect(undone.body.ok, JSON.stringify(undone.body)).toBe(true);

    const afterUndo = await readWorld(f.id);
    const person = afterUndo.world.org_ext.characters.find((c: any) => c.engineName === "秦惊鸿");
    const primary = afterUndo.world.org_ext.appointments.find((a: any) => a.characterId === person.id && a.primary);
    expect(primary.fen).toBe("戎政");

    const replay = await applyOps(f.id, ops, f.ext.revision, key);
    expect(replay.body.ok).toBe(true);
    expect(replay.body.data.replayed).toBe(true);
    expect(replay.body.data.voided, "撤销后的回放必须标 voided").toBe(true);
    expect(String(replay.body.data.voidedReason)).toContain("撤销");
    // 回执里给出当前版本，供界面刷新（不用旧回执里的版本号）
    expect(replay.body.data.currentSaveVersion).toBeTypeOf("number");
    // 没有偷偷重新执行
    const final = await readWorld(f.id);
    const p2 = final.world.org_ext.characters.find((c: any) => c.engineName === "秦惊鸿");
    expect(final.world.org_ext.appointments.find((a: any) => a.characterId === p2.id && a.primary).fen).toBe("戎政");
  }, 30_000);

  it("撤销后又做无关动作 → 回放不误报 voided（撤销的不是它）", async () => {
    const f = await fixture();
    const ops = [{ op: "set-authority", field: "roster.fen", value: { name: "秦惊鸿", value: "保留的分管" } }];
    const key = crypto.randomUUID();
    const first = await applyOps(f.id, ops, f.ext.revision, key);
    expect(first.body.ok).toBe(true);

    // 无关动作：世界内容被别的东西改了（不是撤销回原样），版本也推进。
    // 回放应当仍算有效——判据不是 save.version，也不是「内容变过」。
    const { world } = await readWorld(f.id);
    world.turn = Number(world.turn) + 1;
    world.date = "另一旬";
    world.nt = Number(world.nt ?? 0) + 1;
    await db.transaction((tx) => writeDir(tx, f.id, { "world.json": Buffer.from(JSON.stringify(world)) }));
    await db.update(save).set({ version: 5 }).where(eq(save.id, f.id));

    // 原键原载荷：expectedOrgRevision 必须与第一次一致（指纹含它，换了就是异载荷）
    const replay = await applyOps(f.id, ops, f.ext.revision, key);
    expect(replay.body.ok).toBe(true);
    expect(replay.body.data.replayed).toBe(true);
    expect(replay.body.data.voided ?? false, "无关动作不该把正常回放误报成失效").toBe(false);
  }, 30_000);

  it("微调之后**未撤销**的正常回放必须判有效（证据不能被就地写入污染）", async () => {
    // 这条是给一个自己改出来的缺陷加的回归：apply 路由的微调分支会就地
    // `writeAuthorityField(world, …)`，若 `worldBefore` 与 `world` 是同一引用，
    // 回执的「之前」就变成了「之后」，于是**每一次正常回放**都被误报成
    // 「世界正好退回动作之前」→ voided。用非 roster.fen 的微调复现最直接。
    const f = await fixture();
    const ops = [{ op: "set-authority", field: "liuzhong_turns", value: 5 }];
    const key = crypto.randomUUID();
    const first = await applyOps(f.id, ops, f.ext.revision, key);
    expect(first.body.ok, JSON.stringify(first.body)).toBe(true);
    expect(first.body.data.applied).toBe(true);
    const r = readReceipt(first.body.data.receipt);
    expect(r, "回执必须带世界状态证据").toBeTruthy();
    expect(r!.preDigest, "「之前」不能被就地改写污染").not.toBe(r!.postDigest);

    const replay = await applyOps(f.id, ops, f.ext.revision, key);
    expect(replay.body.ok).toBe(true);
    expect(replay.body.data.replayed).toBe(true);
    expect(replay.body.data.voided ?? false, "没撤销就不许判失效").toBe(false);
  }, 30_000);

  it("回执解释：voided 时保留方案、刷新版本、不宣称生效", () => {
    const receiptRes: ApplyReceipt = {
      ok: true,
      data: {
        applied: true, replayed: true, voided: true,
        voidedReason: "这次动作已被撤销：…请重新核对。",
        currentSaveVersion: 7, currentOrgRevision: 3,
      },
    };
    const view = interpretApplyReceipt(receiptRes, 200);
    expect(view.phase).toBe("voided");
    expect(view.historical).toBe(true);
    expect(view.keepPlan).toBe(true);
    expect(view.saveVersion).toBe(7);
    expect(view.orgRevision).toBe(3);
    expect(canExecuteAfterVoided(view)).toBe(false);

    // 普通成功：清方案、刷新版本
    const ok = interpretApplyReceipt({ ok: true, data: { applied: true, version: 9, orgRevision: 4 } }, 200);
    expect(ok.phase).toBe("applied");
    expect(ok.keepPlan).toBe(false);
    expect(ok.historical).toBe(false);

    // 封驳：清方案（后果已入账，不能原样重提）
    const rejected = interpretApplyReceipt({ ok: true, data: { applied: false, verdict: { 结果: "败" }, version: 10 } }, 200);
    expect(rejected.phase).toBe("rejected");
    expect(rejected.keepPlan).toBe(false);
  });
});

describe("A-1 撤销必须持久关联到具体操作（不靠当前摘要猜）", () => {
  it("派单撤销后**另做一次派单**，旧回执仍须永久失效", async () => {
    // 审阅实测的失败形态：撤销后新事件一提交，世界就不再等于旧快照，
    // 旧回执又被当成有效（replayed=true、persisted=true、缺 voided）。
    const auto = JSON.parse(execFileSync("python3", ["-c", "import auto,json; print(json.dumps(auto.new_auto()))"], { encoding: "utf8" }));
    const f = await fixture({ auto });
    const key = crypto.randomUUID();
    const makeReq = () =>
      new Request(`http://local/dispatch`, {
        method: "POST",
        headers: { "content-type": "application/json", "idempotency-key": key },
        body: JSON.stringify({ mode: "event", seed: 4 }),
      });

    const first = (await (await dispatch(makeReq(), params(f.id))).json()) as Record<string, any>;
    expect(first.ok, JSON.stringify(first)).toBe(true);
    expect(first.data.voided ?? false).toBe(false);

    const undone = await doUndo(f.id);
    expect(undone.body.ok, JSON.stringify(undone.body)).toBe(true);

    // 撤销之后再做一次**不同的**派单（新键、新种子）
    const other = (await (await dispatch(
      new Request(`http://local/dispatch`, {
        method: "POST",
        headers: { "content-type": "application/json", "idempotency-key": crypto.randomUUID() },
        body: JSON.stringify({ mode: "event", seed: 20 }),
      }),
      params(f.id),
    )).json()) as Record<string, any>;
    expect(other.ok, JSON.stringify(other)).toBe(true);

    // 原键原载荷重试：旧回执必须仍然是失效的
    const replay = (await (await dispatch(makeReq(), params(f.id))).json()) as Record<string, any>;
    expect(replay.ok).toBe(true);
    expect(replay.data.replayed).toBe(true);
    expect(replay.data.voided, "撤销后另做事件不许让旧回执复活").toBe(true);
    expect(replay.data.voidedReasonKind).toBe("ledger");

    // 也不许重新派单/重掷
    const final = await readWorld(f.id);
    const otherEvn = other.data.version;
    expect(final.world.evn).toBeGreaterThan(0);
    expect(final.world.turn).toBe(other.data.turn);
    void otherEvn;
  }, 40_000);

  it("先读到失效回执、再继续操作，失效状态不翻转", async () => {
    const auto = JSON.parse(execFileSync("python3", ["-c", "import auto,json; print(json.dumps(auto.new_auto()))"], { encoding: "utf8" }));
    const f = await fixture({ auto });
    const key = crypto.randomUUID();
    const makeReq = () =>
      new Request(`http://local/dispatch`, {
        method: "POST",
        headers: { "content-type": "application/json", "idempotency-key": key },
        body: JSON.stringify({ mode: "event", seed: 4 }),
      });
    await (await dispatch(makeReq(), params(f.id))).json();
    expect((await doUndo(f.id)).body.ok).toBe(true);

    const first = (await (await dispatch(makeReq(), params(f.id))).json()) as Record<string, any>;
    expect(first.data.voided).toBe(true);

    // 再做一个完全无关的动作
    await (await dispatch(
      new Request(`http://local/dispatch`, {
        method: "POST",
        headers: { "content-type": "application/json", "idempotency-key": crypto.randomUUID() },
        body: JSON.stringify({ mode: "event", seed: 31 }),
      }),
      params(f.id),
    )).json();

    const again = (await (await dispatch(makeReq(), params(f.id))).json()) as Record<string, any>;
    expect(again.data.voided, "失效一旦成立，不应因后续动作翻转回有效").toBe(true);
  }, 40_000);

  it("未撤销的普通回放仍有效（台账不许把所有回放都判成失效）", async () => {
    const auto = JSON.parse(execFileSync("python3", ["-c", "import auto,json; print(json.dumps(auto.new_auto()))"], { encoding: "utf8" }));
    const f = await fixture({ auto });
    const key = crypto.randomUUID();
    const makeReq = () =>
      new Request(`http://local/dispatch`, {
        method: "POST",
        headers: { "content-type": "application/json", "idempotency-key": key },
        body: JSON.stringify({ mode: "event", seed: 7 }),
      });
    const first = (await (await dispatch(makeReq(), params(f.id))).json()) as Record<string, any>;
    expect(first.data.persisted).toBe(true);
    const replay = (await (await dispatch(makeReq(), params(f.id))).json()) as Record<string, any>;
    expect(replay.data.replayed).toBe(true);
    expect(replay.data.voided ?? false).toBe(false);
  }, 30_000);

  it("台账按存档版本一一对应；撤销只作废被撤的那一笔", async () => {
    const auto = JSON.parse(execFileSync("python3", ["-c", "import auto,json; print(json.dumps(auto.new_auto()))"], { encoding: "utf8" }));
    const f = await fixture({ auto });
    // 连续两次派单，再撤销一次 → 只应有第二次被作废
    const a = (await (await dispatch(
      new Request(`http://local/dispatch`, { method: "POST", headers: { "content-type": "application/json", "idempotency-key": crypto.randomUUID() }, body: JSON.stringify({ mode: "event", seed: 3 }) }),
      params(f.id))).json()) as Record<string, any>;
    const b = (await (await dispatch(
      new Request(`http://local/dispatch`, { method: "POST", headers: { "content-type": "application/json", "idempotency-key": crypto.randomUUID() }, body: JSON.stringify({ mode: "event", seed: 5 }) }),
      params(f.id))).json()) as Record<string, any>;

    const { readAction } = await import("@/lib/org/changes/undo-ledger");
    expect((await readAction(db, f.id, a.data.ledgerVersion))?.voided).toBe(false);
    expect((await readAction(db, f.id, b.data.ledgerVersion))?.voided).toBe(false);

    expect((await doUndo(f.id)).body.ok).toBe(true);

    // 撤掉的是最后一次落库（b）
    expect((await readAction(db, f.id, b.data.ledgerVersion))?.voided, "被撤的那一笔要标作废").toBe(true);
    const aRec = await readAction(db, f.id, a.data.ledgerVersion);
    expect(aRec?.voided, "更早的那一笔不属于这次撤销，不该被标").toBe(false);
  }, 40_000);

  it("回执解释：ledger 判据的失效也保留方案、不宣称生效", () => {
    const view = interpretApplyReceipt({
      ok: true,
      data: { applied: true, replayed: true, voided: true, voidedReason: "这次动作已被撤销（撤销记录与它按存档版本一一对应）。" },
    }, 200);
    expect(view.phase).toBe("voided");
    expect(view.keepPlan).toBe(true);
    expect(view.historical).toBe(true);
  });
});

describe("B3 派单撤销后的幂等判断", () => {
  it("派单 → undo（org_ext 完全没变）→ 原键重试：voided，不再宣称已投递", async () => {
    const auto = JSON.parse(execFileSync("python3", ["-c", "import auto,json; print(json.dumps(auto.new_auto()))"], { encoding: "utf8" }));
    const f = await fixture({ auto });
    const before = await readWorld(f.id);
    const key = crypto.randomUUID();
    const makeReq = () =>
      new Request(`http://local/dispatch`, {
        method: "POST",
        headers: { "content-type": "application/json", "idempotency-key": key },
        body: JSON.stringify({ mode: "event", seed: 4 }),
      });

    const first = (await (await dispatch(makeReq(), params(f.id))).json()) as Record<string, any>;
    expect(first.ok, JSON.stringify(first)).toBe(true);
    expect(first.data.persisted).toBe(true);

    const undone = await doUndo(f.id);
    expect(undone.body.ok, JSON.stringify(undone.body)).toBe(true);

    const after = await readWorld(f.id);
    // 撤销确实把世界退回去了，而组织一字未变（正是原判据看不见的情形）
    expect(after.world.evn).toBe(before.world.evn);
    expect(after.world.org_ext).toEqual(before.world.org_ext);

    const replay = (await (await dispatch(makeReq(), params(f.id))).json()) as Record<string, any>;
    expect(replay.ok).toBe(true);
    expect(replay.data.replayed).toBe(true);
    expect(replay.data.voided, "组织没变也必须能识别派单已撤销").toBe(true);
    // 不重复派单：回合、evn 都不再往前
    const final = await readWorld(f.id);
    expect(final.world.evn).toBe(before.world.evn);
    expect(final.world.turn).toBe(before.world.turn);
  }, 30_000);

  it("无撤销的普通回放：不误报，且不重复派单/不重掷", async () => {
    const auto = JSON.parse(execFileSync("python3", ["-c", "import auto,json; print(json.dumps(auto.new_auto()))"], { encoding: "utf8" }));
    const f = await fixture({ auto });
    const key = crypto.randomUUID();
    const makeReq = () =>
      new Request(`http://local/dispatch`, {
        method: "POST",
        headers: { "content-type": "application/json", "idempotency-key": key },
        body: JSON.stringify({ mode: "event", seed: 9 }),
      });

    const first = (await (await dispatch(makeReq(), params(f.id))).json()) as Record<string, any>;
    expect(first.data.persisted).toBe(true);
    const evnAfterFirst = (await readWorld(f.id)).world.evn;
    const versionAfterFirst = first.data.version;

    const again = (await (await dispatch(makeReq(), params(f.id))).json()) as Record<string, any>;
    expect(again.data.replayed).toBe(true);
    expect(again.data.voided ?? false).toBe(false);
    expect(again.data.version).toBe(versionAfterFirst);
    expect((await readWorld(f.id)).world.evn).toBe(evnAfterFirst);
  }, 30_000);

  it("判据本身：世界回到动作之前即视为已撤销，更晚动作被撤则不误报", () => {
    const w0 = { turn: 3, evn: 0, tc: 100 };
    const w1 = { turn: 3, evn: 1, tc: 100 };   // 派单之后
    const w2 = { turn: 4, evn: 1, tc: 99 };    // 又下了一道旨
    const anchor = orgAnchor(null);

    const receipt = buildReceipt({ worldBefore: w0, worldAfter: w1, turnBefore: 3, turnAfter: 3 });
    expect(receipt.preDigest).toBe(worldDigest(w0));
    expect(readReceipt(receipt)).toEqual(receipt);

    // 撤销回到 w0 → voided
    expect(judgeReplay({
      receipt, orgAnchorBefore: anchor, nowWorld: w0, nowOrgAnchor: anchor, sameOrgAnchor: sameAnchor,
    }).voided).toBe(true);

    // 撤销了更晚的那道旨（世界回到 w1，不等于 w0）→ 仍有效
    expect(judgeReplay({
      receipt, orgAnchorBefore: anchor, nowWorld: w1, nowOrgAnchor: anchor, sameOrgAnchor: sameAnchor,
    }).voided).toBe(false);

    // tick 推三旬、撤销一次：回合退到动作之后之前 → voided
    const tickReceipt = buildReceipt({ worldBefore: w0, worldAfter: { ...w2, turn: 6 }, turnBefore: 3, turnAfter: 6 });
    expect(judgeReplay({
      receipt: tickReceipt, orgAnchorBefore: anchor, nowWorld: { ...w2, turn: 5 }, nowOrgAnchor: anchor, sameOrgAnchor: sameAnchor,
    }).voided).toBe(true);

    // 旧回执没有 receipt：只看组织锚点，不因缺证据就谎报失效
    expect(judgeReplay({
      receipt: null, orgAnchorBefore: anchor, nowWorld: w1, nowOrgAnchor: anchor, sameOrgAnchor: sameAnchor,
    }).voided).toBe(false);
  });
});
