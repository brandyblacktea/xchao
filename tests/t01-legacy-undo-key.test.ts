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
 * T01-A · A-3 旧撤销键升级兼容。
 *
 * 旧生产 undo 用原始 Idempotency-Key 存库；新版用 scoped undo 键。
 * 这些用例覆盖：旧成功、旧失败、旧 pending/中断、跨用户/存档/域键重用、
 * 新旧键交错、同键异载荷；共同硬断言是旧键重试绝不再撤一次、世界/备份/版本不变。
 */

const state = vi.hoisted(() => ({
  db: null as unknown,
  user: null as { id: string; role?: string } | null,
}));
vi.mock("@/db", () => ({ getDb: () => state.db }));
vi.mock("@/auth/current-user", () => ({ getCurrentUser: async () => state.user }));
vi.mock("@/ai/meta", () => ({ fetchEngineMeta: async () => ({}) }));

import * as schema from "@/db/schema";
import { appUser, idempotency, save } from "@/db/schema";
import { loadDir, writeDir } from "@/engine-client/dir";
import { runInSave, scopedIdempotencyKey, withIdempotency } from "@/engine-client/run";
import { POST as undo } from "@/app/api/saves/[id]/undo/route";
import { POST as dispatch } from "@/app/api/saves/[id]/organization/dispatch/route";
import { seedOrgExt } from "@/lib/org/seed";
import type { OrgExt } from "@/lib/org/schema";

const client = new PGlite();
const db = drizzle(client, { schema });
let owner = "";
let base: Record<string, any>;
let autoBase: Record<string, any>;
const roster = [
  { name: "沈清漪", post: "首辅·内阁", org: "朝廷", fac: "neige", fen: "票拟" },
  { name: "秦惊鸿", post: "兵部", org: "朝廷", fac: "neige", fen: "戎政" },
];

beforeAll(async () => {
  state.db = db;
  await migrate(db, { migrationsFolder: "drizzle" });
  const [u] = await db.insert(appUser).values({ email: "t01-a3@test.invalid", role: "admin" }).returning();
  owner = u!.id;
  state.user = { id: owner, role: "admin" };
  autoBase = JSON.parse(
    execFileSync("python3", ["-c", "import auto,json; print(json.dumps(auto.new_auto()))"], { encoding: "utf8" }),
  );
  const dir = mkdtempSync(path.join(tmpdir(), "xchao-t01-a3-"));
  const file = path.join(dir, "world.json");
  execFileSync("python3", ["sim.py", "--world", file, "init", "--force"]);
  base = JSON.parse(readFileSync(file, "utf8"));
}, 30_000);

afterAll(() => client.close());

beforeEach(() => {
  state.user = { id: owner, role: "admin" };
});

async function fixture(overrides: Record<string, any> = {}): Promise<{ id: string; ext: OrgExt }> {
  const [row] = await db
    .insert(save)
    .values({ userId: owner, name: "T01-A3 回归", rulesVersion: "t01", version: 1 })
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

function req(id: string, body: unknown, key: string): Request {
  return new Request(`http://local/api/saves/${id}`, {
    method: "POST",
    headers: { "content-type": "application/json", "idempotency-key": key },
    body: JSON.stringify(body),
  });
}

const params = (id: string) => ({ params: Promise.resolve({ id }) });

async function undoWithKey(id: string, key: string, body: unknown = {}) {
  const res = await undo(req(id, body, key), params(id));
  return { status: res.status, body: (await res.json()) as Record<string, any> };
}

async function dispatchEvent(id: string, seed: number, key: string) {
  const res = await dispatch(req(id, { mode: "event", seed }, key), params(id));
  return { status: res.status, body: (await res.json()) as Record<string, any> };
}

/** 按旧生产入口的方式写一条完成记录：原始 key + 旧 undo 返回字段。 */
async function oldUndoSuccess(id: string, key: string) {
  return withIdempotency(key, owner, async () => {
    const out = await runInSave({ saveId: id, argv: ["undo"], kind: "admin" });
    return {
      code: out.code,
      stdout: out.stdout,
      stderr: out.stderr,
      version: out.version,
      persisted: out.persisted,
      ms: out.ms,
    };
  }, db);
}

async function insertRaw(key: string, userId: string, response: unknown) {
  await db.insert(idempotency).values({ key, userId, response: response as never });
}

function backupCount(files: Record<string, Buffer>): number {
  return Object.keys(files).filter((p) => p.startsWith("backups/")).length;
}

describe("A-3 旧撤销键升级兼容", () => {
  it("旧成功原始键重试：409，世界/备份/版本不变，不创建 scoped 记录", async () => {
    const f = await fixture({ auto: autoBase });
    expect((await dispatchEvent(f.id, 4, crypto.randomUUID())).body.ok).toBe(true);
    expect((await dispatchEvent(f.id, 20, crypto.randomUUID())).body.ok).toBe(true);

    const oldKey = crypto.randomUUID();
    const old = await oldUndoSuccess(f.id, oldKey);
    expect(old.replayed).toBe(false);
    expect(old.value.code).toBe(0);
    const before = await readWorld(f.id);
    const beforeVersion = await versionOf(f.id);

    const retry = await undoWithKey(f.id, oldKey);
    expect(retry.status).toBe(409);
    expect(retry.body.ok).toBe(false);
    expect(String(retry.body.error)).toContain("没有存档标识");

    const after = await readWorld(f.id);
    expect(after.files["world.json"]!.equals(before.files["world.json"]!), "旧成功重试不能再改世界").toBe(true);
    expect(backupCount(after.files)).toBe(backupCount(before.files));
    expect(await versionOf(f.id)).toBe(beforeVersion);

    const scoped = scopedIdempotencyKey("undo", owner, f.id, oldKey);
    const rows = await db.select().from(idempotency).where(eq(idempotency.key, scoped));
    expect(rows.length, "拒办不能留下 scoped pending").toBe(0);
    const rawRows = await db.select().from(idempotency).where(eq(idempotency.key, oldKey));
    expect(rawRows.length, "旧记录必须保留供审计").toBe(1);
  }, 60_000);

  it("旧失败记录：409，不接管、不执行", async () => {
    const f = await fixture({ auto: autoBase });
    const key = crypto.randomUUID();
    await insertRaw(key, owner, { code: 1, stdout: "无备份可回退", stderr: "", version: 1, persisted: false, ms: 0 });
    const before = await readWorld(f.id);
    const retry = await undoWithKey(f.id, key);
    expect(retry.status).toBe(409);
    expect(retry.body.ok).toBe(false);
    const after = await readWorld(f.id);
    expect(after.files["world.json"]!.equals(before.files["world.json"]!)).toBe(true);
    expect(backupCount(after.files)).toBe(backupCount(before.files));
  }, 30_000);

  it("旧 pending/中断：即使超过 TTL 也不接管、不执行", async () => {
    const f = await fixture({ auto: autoBase });
    const key = crypto.randomUUID();
    await db.insert(idempotency).values({
      key,
      userId: owner,
      response: { pending: true } as never,
      createdAt: new Date(Date.now() - 3_600_000),
    });
    const before = await readWorld(f.id);
    const retry = await undoWithKey(f.id, key);
    expect(retry.status).toBe(409);
    expect(String(retry.body.error)).toContain("仍在处理或已中断");
    const after = await readWorld(f.id);
    expect(after.files["world.json"]!.equals(before.files["world.json"]!)).toBe(true);
  }, 30_000);

  it("跨用户原始键：409，不泄露、不执行", async () => {
    const f = await fixture({ auto: autoBase });
    const [other] = await db.insert(appUser).values({ email: "t01-a3-other@test.invalid" }).returning();
    const key = crypto.randomUUID();
    await insertRaw(key, other!.id, { code: 0, stdout: "已回退到第0回合", stderr: "", version: 2, persisted: true, ms: 1 });
    const before = await readWorld(f.id);
    const retry = await undoWithKey(f.id, key);
    expect(retry.status).toBe(409);
    expect(String(retry.body.error)).toContain("其他用户");
    const after = await readWorld(f.id);
    expect(after.files["world.json"]!.equals(before.files["world.json"]!)).toBe(true);
  }, 30_000);

  it("跨存档重用旧 undo 键：不把 A 的回执回放给 B", async () => {
    const a = await fixture({ auto: autoBase });
    const b = await fixture({ auto: autoBase });
    expect((await dispatchEvent(a.id, 4, crypto.randomUUID())).body.ok).toBe(true);
    expect((await dispatchEvent(a.id, 20, crypto.randomUUID())).body.ok).toBe(true);
    const key = crypto.randomUUID();
    expect((await oldUndoSuccess(a.id, key)).value.code).toBe(0);
    const beforeB = await readWorld(b.id);

    const retry = await undoWithKey(b.id, key);
    expect(retry.status).toBe(409);
    const afterB = await readWorld(b.id);
    expect(afterB.files["world.json"]!.equals(beforeB.files["world.json"]!), "不能把 A 的旧结果当 B 的撤销").toBe(true);
    expect(backupCount(afterB.files)).toBe(0);
  }, 60_000);

  it("旧版其他入口的原始键：409，不当成本档 undo 回执", async () => {
    const f = await fixture({ auto: autoBase });
    const key = crypto.randomUUID();
    await insertRaw(key, owner, {
      code: 0,
      res: { 回合: 0 },
      report: "旬报",
      reportSrc: "none",
      logLine: null,
      version: 2,
      persisted: true,
      ms: 1,
    });
    const before = await readWorld(f.id);
    const retry = await undoWithKey(f.id, key);
    expect(retry.status).toBe(409);
    expect(String(retry.body.error)).toContain("其他操作");
    const after = await readWorld(f.id);
    expect(after.files["world.json"]!.equals(before.files["world.json"]!)).toBe(true);
  }, 30_000);

  it("旧键 409 后新键只撤一次；新键同键异载荷 409", async () => {
    const f = await fixture({ auto: autoBase });
    expect((await dispatchEvent(f.id, 4, crypto.randomUUID())).body.ok).toBe(true);
    expect((await dispatchEvent(f.id, 20, crypto.randomUUID())).body.ok).toBe(true);

    const oldKey = crypto.randomUUID();
    expect((await oldUndoSuccess(f.id, oldKey)).value.code).toBe(0);
    const afterOld = await readWorld(f.id);

    // 旧键再试：仍然 409，且不再撤一次
    expect((await undoWithKey(f.id, oldKey)).status).toBe(409);
    expect((await readWorld(f.id)).files["world.json"]!.equals(afterOld.files["world.json"]!)).toBe(true);

    // 新键正常执行一次；A-2 连续撤销链路保持
    const newKey = crypto.randomUUID();
    const first = await undoWithKey(f.id, newKey);
    expect(first.body.ok, JSON.stringify(first.body)).toBe(true);
    expect(first.body.data?.replayed).toBe(false);
    const afterNew = await readWorld(f.id);

    // 新键同载荷重试：只回放
    const replay = await undoWithKey(f.id, newKey);
    expect(replay.body.data?.replayed).toBe(true);
    expect(replay.body.data?.version).toBe(first.body.data?.version);
    expect((await readWorld(f.id)).files["world.json"]!.equals(afterNew.files["world.json"]!)).toBe(true);

    // 新键异载荷（改 force）：必须 409，且世界不变
    const changed = await undoWithKey(f.id, newKey, { force: true });
    expect(changed.status).toBe(409);
    expect((await readWorld(f.id)).files["world.json"]!.equals(afterNew.files["world.json"]!)).toBe(true);
  }, 60_000);
});
