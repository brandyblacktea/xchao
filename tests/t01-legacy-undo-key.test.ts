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
 * T01-A · A-3 旧撤销键升级兼容 / A-4 发布交错共享边界 / A-5 用户隔离。
 *
 * 旧生产 undo 用原始 Idempotency-Key 存库；新版用 scoped undo 键，同时在 raw 键上
 * 写一条镜像行，让新旧入口共用同一个唯一索引边界（A-4）。
 *
 * 覆盖：旧成功、旧失败、旧 pending/中断、同用户跨存档/域键重用、新版完成后旧入口
 * 恢复（发布交错）、同键异载荷；跨用户键必须互不影响、不读取、不回放、不泄露（A-5）。
 * 共同硬断言：同一业务请求最多执行一次撤销，世界/备份/版本不被二次消耗。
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
import {
  claimLegacyUndoBoundary,
  looksLikeLegacyUndoResult,
  runInSave,
  scopedIdempotencyKey,
  withIdempotency,
} from "@/engine-client/run";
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

  it("跨用户原始键：他人的记录不影响本用户撤销，也不被读取/回放/改写", async () => {
    const f = await fixture({ auto: autoBase });
    expect((await dispatchEvent(f.id, 4, crypto.randomUUID())).body.ok).toBe(true);
    const [other] = await db.insert(appUser).values({ email: "t01-a3-other@test.invalid" }).returning();
    const key = crypto.randomUUID();
    const otherResponse = { code: 0, stdout: "他人已撤销", stderr: "", version: 2, persisted: true, ms: 1 };
    await insertRaw(key, other!.id, otherResponse);

    // 本用户从未用过这个键：必须按自己的 scoped 键正常撤销一次。
    const res = await undoWithKey(f.id, key);
    expect(res.body.ok, JSON.stringify(res.body)).toBe(true);
    expect(res.body.data?.replayed).toBe(false);
    expect(res.body.data?.version).toBe(3);
    expect(res.body.data?.persisted).toBe(true);
    expect(JSON.stringify(res.body), "不得泄露他人键的存在").not.toContain("其他用户");
    // 响应形状与「该 key 完全空闲」时的正常撤销一致，不因他人记录多出任何字段。
    expect(Object.keys(res.body.data ?? {}).sort()).toEqual(
      ["code", "ms", "persisted", "replayed", "stderr", "stdout", "version"],
    );

    // 他人记录原样保留：不删除、不改写、不把内容回放给本用户。
    const [otherRow] = await db.select().from(idempotency).where(eq(idempotency.key, key));
    expect(otherRow!.userId).toBe(other!.id);
    expect(otherRow!.response).toEqual(otherResponse);

    // 本用户自己的 scoped 记录存在，且 raw 键仍归他人所有（没有抢占）。
    const scoped = scopedIdempotencyKey("undo", owner, f.id, key);
    const own = await db.select().from(idempotency).where(eq(idempotency.key, scoped));
    expect(own.length).toBe(1);
    expect((own[0]!.response as Record<string, any>).version).toBe(3);
    const rawRows = await db.select().from(idempotency).where(eq(idempotency.key, key));
    expect(rawRows.length).toBe(1);
  }, 30_000);

  it("跨用户 pending 原始键：同样不阻断本用户撤销", async () => {
    const f = await fixture({ auto: autoBase });
    expect((await dispatchEvent(f.id, 4, crypto.randomUUID())).body.ok).toBe(true);
    const [other] = await db.insert(appUser).values({ email: "t01-a3-other-pending@test.invalid" }).returning();
    const key = crypto.randomUUID();
    await db.insert(idempotency).values({ key, userId: other!.id, response: { pending: true } as never });

    const res = await undoWithKey(f.id, key);
    expect(res.body.ok, JSON.stringify(res.body)).toBe(true);
    expect(res.body.data?.version).toBe(3);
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

  it("A-3 遗留的 scoped-only 记录：同键重试回放并补写 raw 镜像", async () => {
    const f = await fixture({ auto: autoBase });
    expect((await dispatchEvent(f.id, 4, crypto.randomUUID())).body.ok).toBe(true);
    expect((await dispatchEvent(f.id, 20, crypto.randomUUID())).body.ok).toBe(true);
    const key = crypto.randomUUID();
    const scoped = scopedIdempotencyKey("undo", owner, f.id, key);
    const before = await readWorld(f.id);
    const beforeVersion = await versionOf(f.id);
    // 模拟 A-3 已上线版本写下的“只有 scoped、没有 raw 镜像”的完成记录。
    await db.insert(idempotency).values({
      key: scoped,
      userId: owner,
      response: {
        code: 0, stdout: "已回退", stderr: "", version: beforeVersion + 1, persisted: true, ms: 1,
      } as never,
    });

    const res = await undoWithKey(f.id, key);
    expect(res.body.ok, JSON.stringify(res.body)).toBe(true);
    expect(res.body.data?.replayed).toBe(true);
    expect(res.body.data?.version).toBe(beforeVersion + 1);

    // 不能重新执行 undo：世界/版本不变。
    const after = await readWorld(f.id);
    expect(after.files["world.json"]!.equals(before.files["world.json"]!)).toBe(true);
    expect(await versionOf(f.id)).toBe(beforeVersion);

    // 同键重试应补写 raw 镜像，且形状是旧二进制认得的 undo 回执。
    const [mirror] = await db.select().from(idempotency).where(eq(idempotency.key, key));
    expect(mirror, "应补写 raw 镜像供旧二进制回放").toBeDefined();
    expect(looksLikeLegacyUndoResult(mirror!.response)).toBe(true);
    const replay = await withIdempotency(key, owner, async () => {
      throw new Error("旧入口不得执行");
    }, db);
    expect(replay.replayed).toBe(true);
  }, 60_000);

  it("撤销失败回执也写 raw 镜像，旧入口回放失败回执且不执行", async () => {
    const f = await fixture(); // 没有备份：undo 会失败（code≠0）
    const key = crypto.randomUUID();
    const res = await undoWithKey(f.id, key);
    expect(res.body.ok).toBe(false);

    const [mirror] = await db.select().from(idempotency).where(eq(idempotency.key, key));
    expect(mirror, "失败回执也必须写 raw 镜像，否则旧二进制会再执行一次").toBeDefined();
    expect((mirror!.response as Record<string, unknown>).code).not.toBe(0);

    let executed = false;
    const replay = await withIdempotency(key, owner, async () => {
      executed = true;
      throw new Error("旧入口不得执行");
    }, db);
    expect(executed).toBe(false);
    expect(replay.replayed).toBe(true);
  }, 30_000);

  it("发布交错 A-4：旧入口停在新版之后恢复，必须回放而不能再次撤销", async () => {
    const f = await fixture({ auto: autoBase });
    expect((await dispatchEvent(f.id, 4, crypto.randomUUID())).body.ok).toBe(true);
    expect((await dispatchEvent(f.id, 20, crypto.randomUUID())).body.ok).toBe(true);
    const key = crypto.randomUUID();
    const beforeVersion = await versionOf(f.id);

    // 新版先执行同一原始键（旧请求此刻还没做 raw 键 INSERT）。
    const newer = await undoWithKey(f.id, key);
    expect(newer.body.ok).toBe(true);
    expect(newer.body.data?.replayed).toBe(false);
    const afterNew = await readWorld(f.id);
    const afterNewVersion = await versionOf(f.id);
    expect(afterNewVersion).toBe(beforeVersion + 1);

    // 旧入口按生产旧代码继续：withIdempotency(rawKey) 先 INSERT 再跑 undo。
    // 新版已占据 raw 键，旧入口必须读到完成结果回放，绝不调用引擎。
    let executed = false;
    const older = await withIdempotency(key, owner, async () => {
      executed = true;
      const out = await runInSave({ saveId: f.id, argv: ["undo"], kind: "admin" });
      return {
        code: out.code,
        stdout: out.stdout,
        stderr: out.stderr,
        version: out.version,
        persisted: out.persisted,
        ms: out.ms,
      };
    }, db);
    expect(executed, "旧入口回放时不得再次执行引擎").toBe(false);
    expect(older.replayed).toBe(true);
    expect(older.value.version).toBe(afterNewVersion);
    // raw 镜像行的 response 必须仍是旧二进制认得的 undo 结果形状。
    const [mirror] = await db.select().from(idempotency).where(eq(idempotency.key, key));
    expect(mirror!.userId).toBe(owner);
    expect(looksLikeLegacyUndoResult(mirror!.response)).toBe(true);

    // 世界、版本、备份都只变化一次。
    expect(await versionOf(f.id)).toBe(afterNewVersion);
    const after = await readWorld(f.id);
    expect(after.files["world.json"]!.equals(afterNew.files["world.json"]!)).toBe(true);
    expect(backupCount(after.files)).toBe(backupCount(afterNew.files));
    expect(backupCount(after.files)).toBe(1);
  }, 60_000);

  it("新版边界申请后事务回滚：raw 键不残留，旧入口仍可正常执行一次", async () => {
    const f = await fixture({ auto: autoBase });
    expect((await dispatchEvent(f.id, 4, crypto.randomUUID())).body.ok).toBe(true);
    expect((await dispatchEvent(f.id, 20, crypto.randomUUID())).body.ok).toBe(true);
    const key = crypto.randomUUID();
    const scoped = scopedIdempotencyKey("undo", owner, f.id, key);

    await expect(
      db.transaction(async (tx) => {
        const boundary = await claimLegacyUndoBoundary(tx, owner, key, scoped);
        expect(boundary.claimed).toBe(true);
        throw new Error("模拟新版事务失败");
      }),
    ).rejects.toThrow("模拟新版事务失败");

    // 事务回滚后不能留下 pending 镜像行，否则旧入口会被误判为“正在处理”。
    const leftovers = await db.select().from(idempotency).where(eq(idempotency.key, key));
    expect(leftovers.length).toBe(0);

    let executed = false;
    const old = await withIdempotency(key, owner, async () => {
      executed = true;
      const out = await runInSave({ saveId: f.id, argv: ["undo"], kind: "admin" });
      return {
        code: out.code,
        stdout: out.stdout,
        stderr: out.stderr,
        version: out.version,
        persisted: out.persisted,
        ms: out.ms,
      };
    }, db);
    expect(executed).toBe(true);
    expect(old.replayed).toBe(false);
    expect(old.value.code).toBe(0);
  }, 60_000);

  it("旧版 TTL 接管 delete→insert 间隙：claim 会重试一次并抢到 raw 键（F1）", async () => {
    // 用受控假 tx 精确模拟：第一次 INSERT 撞上旧 pending（返回 0 行），随后旧版接管
    // 已提交 DELETE、递归 INSERT 还没发出（本用户 SELECT 读不到），claim 必须重试。
    let insertCalls = 0;
    let selectCalls = 0;
    const tx = {
      insert: () => ({
        values: () => ({
          onConflictDoNothing: () => ({
            returning: async () => {
              const ok = insertCalls === 1;
              insertCalls += 1;
              return ok ? [{ key: "raw" }] : [];
            },
          }),
        }),
      }),
      select: () => ({
        from: () => ({
          where: () => ({
            for: () => ({
              limit: async () => {
                selectCalls += 1;
                return [];
              },
            }),
          }),
        }),
      }),
      update: () => ({ set: () => ({ where: () => ({ returning: async () => [{ key: "raw" }] }) }) }),
    };
    const scoped = scopedIdempotencyKey("undo", owner, "fake-save", "fake-raw");
    const claim = await claimLegacyUndoBoundary(tx as never, owner, "fake-raw", scoped);
    expect(claim, "重试后应占据 raw 键").toEqual({ claimed: true, blocker: null });
    expect(insertCalls, "第一次冲突后必须再 INSERT 一次").toBe(2);
    expect(selectCalls).toBe(1);
  }, 10_000);

  it("F1 重试后仍读不到本用户行：不阻断（其他用户的 raw 行，A-5）", async () => {
    let insertCalls = 0;
    let selectCalls = 0;
    const tx = {
      insert: () => ({
        values: () => ({
          onConflictDoNothing: () => ({
            returning: async () => {
              insertCalls += 1;
              return [];
            },
          }),
        }),
      }),
      select: () => ({
        from: () => ({
          where: () => ({
            for: () => ({
              limit: async () => {
                selectCalls += 1;
                return [];
              },
            }),
          }),
        }),
      }),
      update: () => ({ set: () => ({ where: () => ({ returning: async () => [] }) }) }),
    };
    const scoped = scopedIdempotencyKey("undo", owner, "fake-save2", "fake-raw2");
    const claim = await claimLegacyUndoBoundary(tx as never, owner, "fake-raw2", scoped);
    expect(claim).toEqual({ claimed: false, blocker: null });
    expect(insertCalls).toBe(2);
    expect(selectCalls).toBe(2);
  }, 10_000);

  it("F1 重试后读到本用户 pending：按旧 pending 409，不执行", async () => {
    let insertCalls = 0;
    let selectCalls = 0;
    const tx = {
      insert: () => ({
        values: () => ({
          onConflictDoNothing: () => ({
            returning: async () => {
              insertCalls += 1;
              return [];
            },
          }),
        }),
      }),
      select: () => ({
        from: () => ({
          where: () => ({
            for: () => ({
              limit: async () => {
                selectCalls += 1;
                return selectCalls === 2 ? [{ userId: owner, response: { pending: true } }] : [];
              },
            }),
          }),
        }),
      }),
      update: () => ({ set: () => ({ where: () => ({ returning: async () => [] }) }) }),
    };
    const scoped = scopedIdempotencyKey("undo", owner, "fake-save3", "fake-raw3");
    const claim = await claimLegacyUndoBoundary(tx as never, owner, "fake-raw3", scoped);
    expect(claim.blocker?.kind).toBe("pending");
    expect(insertCalls).toBe(2);
    expect(selectCalls).toBe(2);
  }, 10_000);

  it("同一用户同原始键跨存档：第二档 409，不回放第一档结果", async () => {
    const a = await fixture({ auto: autoBase });
    const b = await fixture({ auto: autoBase });
    expect((await dispatchEvent(a.id, 4, crypto.randomUUID())).body.ok).toBe(true);
    expect((await dispatchEvent(a.id, 20, crypto.randomUUID())).body.ok).toBe(true);
    const key = crypto.randomUUID();
    expect((await undoWithKey(a.id, key)).body.ok).toBe(true);
    const beforeB = await readWorld(b.id);
    const beforeBVersion = await versionOf(b.id);

    const second = await undoWithKey(b.id, key);
    expect(second.status).toBe(409);
    expect(second.body.ok).toBe(false);
    expect(String(second.body.error)).toContain("另一笔撤销");

    const afterB = await readWorld(b.id);
    expect(afterB.files["world.json"]!.equals(beforeB.files["world.json"]!), "不能把 A 的结果用到 B").toBe(true);
    expect(await versionOf(b.id)).toBe(beforeBVersion);
  }, 60_000);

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
