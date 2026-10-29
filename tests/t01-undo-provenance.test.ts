import { PGlite } from "@electric-sql/pglite";
import { and, eq, like, sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/pglite";
import { migrate } from "drizzle-orm/pglite/migrator";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * T01-A · A-2 连续撤销与备份来源回归。
 *
 * 这些用例覆盖审阅第三轮的组合：派单/微调/正式动作/多旬 tick 交错、
 * 连续 undo、undo 后新动作、无备份版本写入、旧命名备份、失败不误标、
 * 已 voided 不被 upsert 复活、同键回放与异载荷拒绝。
 *
 * 使用真 Python 引擎 + 内存 PGlite；真实 PostgreSQL 并发另由
 * `scripts/check-t01-postgres.ts` 覆盖，不用这里的快测冒充。
 */

const state = vi.hoisted(() => ({
  db: null as unknown,
  user: null as { id: string; role?: string } | null,
  meta: vi.fn(),
}));
vi.mock("@/db", () => ({ getDb: () => state.db }));
vi.mock("@/auth/current-user", () => ({ getCurrentUser: async () => state.user }));
vi.mock("@/ai/meta", () => ({ fetchEngineMeta: state.meta }));

import * as schema from "@/db/schema";
import { appUser, save, saveFile } from "@/db/schema";
import { loadDir, writeDir } from "@/engine-client/dir";
import { runInSave } from "@/engine-client/run";
import { POST as apply } from "@/app/api/saves/[id]/organization/apply/route";
import { POST as undo } from "@/app/api/saves/[id]/undo/route";
import { POST as dispatch } from "@/app/api/saves/[id]/organization/dispatch/route";
import { seedOrgExt } from "@/lib/org/seed";
import type { OrgExt } from "@/lib/org/schema";
import {
  backupSortKey,
  changedBackupPaths,
  latestBackupPath,
  listActions,
  readAction,
  recordAction,
} from "@/lib/org/changes/undo-ledger";

const client = new PGlite();
const db = drizzle(client, { schema });
let owner = "";
let base: Record<string, any>;
let autoBase: Record<string, any>;
let engineMeta: Record<string, any>;
const roster = [
  { name: "沈清漪", post: "首辅·内阁", org: "朝廷", fac: "neige", fen: "票拟" },
  { name: "秦惊鸿", post: "兵部", org: "朝廷", fac: "neige", fen: "戎政" },
];

beforeAll(async () => {
  state.db = db;
  await migrate(db, { migrationsFolder: "drizzle" });
  const [u] = await db.insert(appUser).values({ email: "t01-a2@test.invalid", role: "admin" }).returning();
  owner = u!.id;
  state.user = { id: owner, role: "admin" };
  const metaCode = [
    "import importlib.util,json",
    "spec=importlib.util.spec_from_file_location('t01_engine','api/engine/index.py')",
    "module=importlib.util.module_from_spec(spec);spec.loader.exec_module(module)",
    "print(json.dumps(module.meta_op({})['meta'],ensure_ascii=False))",
  ].join("\n");
  engineMeta = JSON.parse(execFileSync("python3", ["-c", metaCode], { encoding: "utf8" }));
  state.meta.mockResolvedValue(engineMeta);
  autoBase = JSON.parse(
    execFileSync("python3", ["-c", "import auto,json; print(json.dumps(auto.new_auto()))"], { encoding: "utf8" }),
  );
  const dir = mkdtempSync(path.join(tmpdir(), "xchao-t01-a2-"));
  const file = path.join(dir, "world.json");
  execFileSync("python3", ["sim.py", "--world", file, "init", "--force"]);
  base = JSON.parse(readFileSync(file, "utf8"));
}, 30_000);

afterAll(() => client.close());

beforeEach(() => {
  state.meta.mockResolvedValue(engineMeta);
});

async function fixture(overrides: Record<string, any> = {}): Promise<{ id: string; ext: OrgExt }> {
  const [row] = await db
    .insert(save)
    .values({ userId: owner, name: "T01-A2 回归", rulesVersion: "t01", version: 1 })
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

async function versionOf(id: string): Promise<number> {
  const [row] = await db.select({ version: save.version }).from(save).where(eq(save.id, id));
  return row!.version;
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

async function applyOps(
  id: string,
  ops: unknown[],
  revision: number | null,
  key: string,
  expectedVersion?: number,
) {
  const expectedSaveVersion = expectedVersion ?? (await versionOf(id));
  const res = await apply(
    req(id, { ops, expectedSaveVersion, expectedOrgRevision: revision }, key),
    params(id),
  );
  return { status: res.status, body: (await res.json()) as Record<string, any> };
}

async function doUndo(id: string, force = false) {
  const res = await undo(req(id, { force }), params(id));
  return { status: res.status, body: (await res.json()) as Record<string, any> };
}

async function dispatchEvent(id: string, seed: number, key: string) {
  const res = await dispatch(req(id, { mode: "event", seed }, key), params(id));
  return { status: res.status, body: (await res.json()) as Record<string, any> };
}

async function dispatchTick(id: string, slot: string, key: string) {
  const res = await dispatch(req(id, { mode: "tick", slot }, key), params(id));
  return { status: res.status, body: (await res.json()) as Record<string, any> };
}

describe("A-2 连续撤销与备份来源", () => {
  it("连续撤销两次后，A/B 两笔派单都按实际恢复备份永久失效", async () => {
    const f = await fixture({ auto: autoBase });
    const ka = crypto.randomUUID();
    const kb = crypto.randomUUID();
    const a = await dispatchEvent(f.id, 4, ka);
    const b = await dispatchEvent(f.id, 20, kb);
    expect(a.body.ok, JSON.stringify(a.body)).toBe(true);
    expect(b.body.ok, JSON.stringify(b.body)).toBe(true);
    expect(a.body.data.ledgerVersion).toBe(2);
    expect(b.body.data.ledgerVersion).toBe(3);
    expect((await readAction(db, f.id, 2))?.voided).toBe(false);
    expect((await readAction(db, f.id, 3))?.voided).toBe(false);

    expect((await doUndo(f.id)).body.ok).toBe(true);
    expect((await readAction(db, f.id, 3))?.voided, "第一次 undo 应撤掉 B").toBe(true);
    expect((await readAction(db, f.id, 2))?.voided, "第一次 undo 不能误标 A").toBe(false);

    expect((await doUndo(f.id)).body.ok).toBe(true);
    expect((await readAction(db, f.id, 2))?.voided, "第二次 undo 应撤掉 A").toBe(true);

    const replayA = await dispatchEvent(f.id, 4, ka);
    const replayB = await dispatchEvent(f.id, 20, kb);
    expect(replayA.body.data.voided, "A 原键回放必须标历史").toBe(true);
    expect(replayB.body.data.voided, "B 原键回放必须标历史").toBe(true);
  }, 60_000);

  it("撤销后新动作不复活旧回执；新动作自身仍有效", async () => {
    const f = await fixture({ auto: autoBase });
    const ka = crypto.randomUUID();
    const kc = crypto.randomUUID();
    const a = await dispatchEvent(f.id, 7, ka);
    expect(a.body.ok).toBe(true);
    expect((await doUndo(f.id)).body.ok).toBe(true);

    const c = await dispatchEvent(f.id, 31, kc);
    expect(c.body.ok, JSON.stringify(c.body)).toBe(true);
    const replayA = await dispatchEvent(f.id, 7, ka);
    const replayC = await dispatchEvent(f.id, 31, kc);
    expect(replayA.body.data.voided, "后续新动作不能把旧回执翻回有效").toBe(true);
    expect(replayC.body.data.replayed).toBe(true);
    expect(replayC.body.data.voided ?? false).toBe(false);
    expect((await readAction(db, f.id, a.body.data.ledgerVersion))?.voided).toBe(true);
    expect((await readAction(db, f.id, c.body.data.ledgerVersion))?.voided).toBe(false);
  }, 60_000);

  it("中间穿插不生成备份但增加版本的操作，撤销仍按备份来源定位", async () => {
    const f = await fixture({ auto: autoBase });
    const a = await dispatchEvent(f.id, 4, crypto.randomUUID());
    expect(a.body.ok).toBe(true);
    // 模拟一次只改 save.version、不生成备份的写入（真实 undo 也会这样）。
    await db.update(save).set({ version: sql`${save.version} + 1` }).where(eq(save.id, f.id));
    expect(await versionOf(f.id)).toBe(3);

    const out = await doUndo(f.id);
    expect(out.body.ok, JSON.stringify(out.body)).toBe(true);
    expect((await readAction(db, f.id, 2))?.voided, "不能按版本减一/减二猜").toBe(true);
    expect(await versionOf(f.id)).toBe(4);
  }, 60_000);

  it("组织微调、派单、正式动作交错：连续 undo 按实际备份逐笔失效", async () => {
    const f = await fixture({ auto: autoBase });
    const revision = f.ext.revision;

    const applyKey = crypto.randomUUID();
    const applied = await applyOps(
      f.id,
      [{ op: "set-authority", field: "roster.fen", value: { name: "秦惊鸿", value: "交错验收分管" } }],
      revision,
      applyKey,
    );
    expect(applied.body.ok, JSON.stringify(applied.body)).toBe(true);
    expect(applied.body.data.ledgerVersion).toBe(2);

    const dispatchKey = crypto.randomUUID();
    const dispatched = await dispatchEvent(f.id, 20, dispatchKey);
    expect(dispatched.body.ok, JSON.stringify(dispatched.body)).toBe(true);
    expect(dispatched.body.data.ledgerVersion).toBe(3);

    const act = await runInSave({
      saveId: f.id,
      userId: owner,
      argv: ["act", "--type", "赈灾", "--target", "浙江", "--amount", "10", "--actor", "沈清漪", "--seed", "7"],
      kind: "act",
      expectedVersion: 3,
    });
    expect(act.code, act.stderr).toBe(0);
    expect(act.version).toBe(4);
    expect((await readAction(db, f.id, 4))?.actionKind).toBe("act");

    // 第一次 undo：撤正式动作（最新备份）
    expect((await doUndo(f.id)).body.ok).toBe(true);
    expect((await readAction(db, f.id, 4))?.voided).toBe(true);
    expect((await readAction(db, f.id, 3))?.voided, "派单仍应有效").toBe(false);

    // 第二次 undo：撤派单
    expect((await doUndo(f.id)).body.ok).toBe(true);
    expect((await readAction(db, f.id, 3))?.voided).toBe(true);
    expect((await readAction(db, f.id, 2))?.voided, "微调仍应有效").toBe(false);

    // 第三次 undo：撤组织微调
    expect((await doUndo(f.id)).body.ok).toBe(true);
    expect((await readAction(db, f.id, 2))?.voided).toBe(true);

    // 三个入口的旧回执都只能当历史；不自动重做
    const applyReplay = await applyOps(
      f.id,
      [{ op: "set-authority", field: "roster.fen", value: { name: "秦惊鸿", value: "交错验收分管" } }],
      revision,
      applyKey,
      1,
    );
    expect(applyReplay.body.data.voided).toBe(true);
    expect((await dispatchEvent(f.id, 20, dispatchKey)).body.data.voided).toBe(true);
  }, 90_000);

  it("多旬 tick 的台账按 tick 恢复来源失效，世界回合回退", async () => {
    const f = await fixture({ auto: autoBase });
    const before = (await readWorld(f.id)).world.turn;
    const key = crypto.randomUUID();
    const tick = await dispatchTick(f.id, "2026-10-29", key);
    expect(tick.body.ok, JSON.stringify(tick.body)).toBe(true);
    expect(tick.body.data.persisted).toBe(true);
    const tickVersion = tick.body.data.ledgerVersion as number;
    expect((await readAction(db, f.id, tickVersion))?.actionKind).toBe("tick");
    const afterTick = (await readWorld(f.id)).world.turn;
    expect(afterTick).toBeGreaterThan(before);

    const undone = await doUndo(f.id, true);
    expect(undone.body.ok, JSON.stringify(undone.body)).toBe(true);
    expect((await readAction(db, f.id, tickVersion))?.voided).toBe(true);
    expect((await readWorld(f.id)).world.turn).toBe(before);
    const replay = await dispatchTick(f.id, "2026-10-29", key);
    expect(replay.body.data.voided, "tick 旧回执不能宣称仍推进").toBe(true);
  }, 120_000);

  it("apply 返回的 ledgerVersion 必须有持久台账；undo 后回执标历史", async () => {
    const f = await fixture({ auto: autoBase });
    const key = crypto.randomUUID();
    const first = await applyOps(
      f.id,
      [{ op: "set-authority", field: "roster.fen", value: { name: "秦惊鸿", value: "台账验收分管" } }],
      f.ext.revision,
      key,
    );
    expect(first.body.ok, JSON.stringify(first.body)).toBe(true);
    const ledgerVersion = first.body.data.ledgerVersion as number;
    const record = await readAction(db, f.id, ledgerVersion);
    expect(record, "apply 不能只写回执标签、不写台账").not.toBeNull();
    expect(record!.actionKind).toBe("apply");
    expect(record!.voided).toBe(false);

    expect((await doUndo(f.id)).body.ok).toBe(true);
    expect((await readAction(db, f.id, ledgerVersion))?.voided).toBe(true);

    const replay = await applyOps(
      f.id,
      [{ op: "set-authority", field: "roster.fen", value: { name: "秦惊鸿", value: "台账验收分管" } }],
      f.ext.revision,
      key,
      1,
    );
    expect(replay.body.data.voided).toBe(true);
  }, 60_000);

  it("已 voided 的台账不能被同版本 upsert 复活", async () => {
    const f = await fixture({ auto: autoBase });
    const a = await dispatchEvent(f.id, 11, crypto.randomUUID());
    expect(a.body.ok).toBe(true);
    const version = a.body.data.ledgerVersion as number;
    expect((await doUndo(f.id)).body.ok).toBe(true);
    expect((await readAction(db, f.id, version))?.voided).toBe(true);

    await db.transaction((tx) =>
      recordAction(tx, owner, {
        saveId: f.id,
        versionAfter: version,
        actionKind: "dispatch",
        idempotencyKey: null,
        preDigest: "重放",
        postDigest: "重放",
        turnBefore: 0,
        turnAfter: 0,
      }),
    );
    expect((await readAction(db, f.id, version))?.voided, "重复记录不能复活已 voided").toBe(true);
  }, 60_000);

  it("同键同载荷只回放；同键异载荷拒绝且不重派", async () => {
    const f = await fixture({ auto: autoBase });
    const key = crypto.randomUUID();
    const first = await dispatchEvent(f.id, 9, key);
    expect(first.body.ok).toBe(true);
    const version = first.body.data.version as number;
    const evn = (await readWorld(f.id)).world.evn;

    const replay = await dispatchEvent(f.id, 9, key);
    expect(replay.body.data.replayed).toBe(true);
    expect(replay.body.data.version).toBe(version);
    expect((await readWorld(f.id)).world.evn).toBe(evn);

    const changed = await dispatchEvent(f.id, 10, key);
    expect(changed.status).toBe(409);
    expect((await readWorld(f.id)).world.evn).toBe(evn);
    expect(await versionOf(f.id)).toBe(version);
  }, 60_000);

  it("撤销失败不误标台账、不改世界", async () => {
    const f = await fixture({ auto: autoBase });
    const a = await dispatchEvent(f.id, 13, crypto.randomUUID());
    expect(a.body.ok).toBe(true);
    const version = a.body.data.ledgerVersion as number;
    const before = await readWorld(f.id);
    const versionBefore = await versionOf(f.id);
    // 移除备份，制造引擎 undo 的失败路径（无备份可回退）。
    await db.delete(saveFile).where(and(eq(saveFile.saveId, f.id), like(saveFile.path, "backups/%")));

    const out = await doUndo(f.id);
    expect(out.body.ok).toBe(false);
    expect(await versionOf(f.id)).toBe(versionBefore);
    expect((await readWorld(f.id)).world.evn).toBe(before.world.evn);
    expect((await readAction(db, f.id, version))?.voided, "失败撤销不能误标").toBe(false);
  }, 60_000);

  it("旧命名备份按引擎时间键排序，迁移后仍取最新一份", () => {
    const oldA = "backups/world-0009-20261029120000-123456.json";
    const oldB = "backups/world-0010-20261029120001-123456.json";
    const newA = "backups/world-20261029120000123456-t0009.json";
    const newB = "backups/world-20261029120002123456-t0010.json";
    const sorted = [newB, oldB, newA, oldA].sort((a, b) => backupSortKey(a).localeCompare(backupSortKey(b)));
    expect(sorted.at(-1)).toBe(newB);
    expect(backupSortKey(oldA).localeCompare(backupSortKey(oldB))).toBeLessThan(0);
    expect(backupSortKey(newA).localeCompare(backupSortKey(newB))).toBeLessThan(0);

    const dir = { [oldA]: Buffer.from("a"), [oldB]: Buffer.from("b"), [newA]: Buffer.from("c"), [newB]: Buffer.from("d") };
    expect(latestBackupPath(dir)).toBe(newB);
    expect(changedBackupPaths({}, dir)).toEqual([oldA, oldB, newA, newB].sort((a, b) => backupSortKey(a).localeCompare(backupSortKey(b))));
  });


  it("旧记录兼容：没有备份绑定、只有 preDigest 时仍按备份内容定位来源", async () => {
    const f = await fixture({ auto: autoBase });
    const a = await dispatchEvent(f.id, 23, crypto.randomUUID());
    const b = await dispatchEvent(f.id, 29, crypto.randomUUID());
    expect(a.body.ok && b.body.ok).toBe(true);
    // 模拟本次修复前写入的旧台账：业务台账在，备份→版本绑定不在。
    await db.delete(schema.idempotency).where(like(schema.idempotency.key, `ledger-backup:${f.id}:%`));

    expect((await doUndo(f.id)).body.ok).toBe(true);
    expect((await doUndo(f.id)).body.ok).toBe(true);
    expect((await readAction(db, f.id, a.body.data.ledgerVersion))?.voided).toBe(true);
    expect((await readAction(db, f.id, b.body.data.ledgerVersion))?.voided).toBe(true);
  }, 60_000);

  it("有活台账但备份无法关联时，undo 拒办且零副作用", async () => {
    const f = await fixture({ auto: autoBase });
    const a = await dispatchEvent(f.id, 31, crypto.randomUUID());
    expect(a.body.ok).toBe(true);
    const versionBefore = await versionOf(f.id);
    const before = await readWorld(f.id);
    await db.delete(schema.idempotency).where(like(schema.idempotency.key, `ledger-backup:${f.id}:%`));

    // 把最新备份内容改成另一份合法 world，使其摘要不再等于任何台账的 preDigest。
    const dir = await loadDir(db, f.id);
    const top = latestBackupPath(dir)!;
    const tampered = JSON.parse(dir[top]!.toString("utf8")) as Record<string, any>;
    tampered.nt = Number(tampered.nt ?? 0) + 7;
    await db.transaction((tx) => writeDir(tx, f.id, { ...dir, [top]: Buffer.from(JSON.stringify(tampered)) }));

    const out = await doUndo(f.id);
    expect(out.body.ok).toBe(false);
    expect(out.body.code).toBe(3);
    expect(await versionOf(f.id)).toBe(versionBefore);
    expect((await readWorld(f.id)).world.nt).toBe(before.world.nt);
    expect((await readAction(db, f.id, a.body.data.ledgerVersion))?.voided).toBe(false);
  }, 60_000);

  it("台账列表能同时看到业务动作与撤销审计，后者不冒充业务回执", async () => {
    const f = await fixture({ auto: autoBase });
    const a = await dispatchEvent(f.id, 17, crypto.randomUUID());
    expect(a.body.ok).toBe(true);
    expect((await doUndo(f.id)).body.ok).toBe(true);
    const actions = await listActions(db, f.id);
    expect(actions.some((r) => r.actionKind === "dispatch" && r.voided)).toBe(true);
    const audit = actions.find((r) => r.actionKind === "undo");
    expect(audit, "撤销自身应留审计行").toBeTruthy();
    expect(audit!.undoOfVersion).toBe(a.body.data.ledgerVersion);
    expect(audit!.restoredFrom).toMatch(/^backups\//);
  }, 60_000);
});
