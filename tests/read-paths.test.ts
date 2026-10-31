import { createHash } from "node:crypto";

import { PGlite } from "@electric-sql/pglite";
import { drizzle } from "drizzle-orm/pglite";
import { migrate } from "drizzle-orm/pglite/migrator";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * 只读路径不读大字段（Neon 流量超额修复）。
 *
 * 背景：`loadDir` 一次 `select *` 整个存档目录——其中 `backups/`（最多 10 份，每份
 * 带一份 ABM `.npz`）、`abm_state.npz`、`portraits/` 图片加起来可达 7 MB 以上，
 * 而朝堂页、组织页、立绘形象库这些只读路径其实只需要 `world.json` 或 `log.md`。
 *
 * 这组测试用真实 PGlite 建一个「大档」，并用 drizzle 的 query logger 拦截实际
 * 发出的 SQL：断言只读路径发出的 `save_file` 查询只带 `world.json`/`log.md` 路径，
 * **从未点名** `backups/`、`portraits/`、`abm_state.npz`；`listDirPaths` 只取
 * path/size、不取 content。
 */

interface QueryRecord {
  sql: string;
  params: unknown[];
}

const state = vi.hoisted(() => ({
  db: null as unknown,
  queries: [] as QueryRecord[],
}));

vi.mock("@/db", () => ({ getDb: () => state.db }));

import * as schema from "@/db/schema";
import { appUser, save, saveFile } from "@/db/schema";
import { loadCourt } from "@/app/court/[saveId]/data";
import { readOrg } from "@/lib/org/load";
import { portraitKeySet } from "@/lib/portrait/store";
import { loadFiles, listDirPaths } from "@/engine-client/dir";

const client = new PGlite();
const db = drizzle(client, {
  schema,
  logger: {
    logQuery(sql: string, params: unknown[]) {
      state.queries.push({ sql, params: params ?? [] });
    },
  },
});

const BIG = {
  backupJson: "backups/world-20261031000000000000-t0001.json",
  backupNpz: "backups/world-20261031000000000000-t0001.npz",
  abm: "abm_state.npz",
  portrait: "portraits/p_big.png",
};

let saveId = "";
let userId = "";

function sha(buf: Buffer): string {
  return createHash("sha256").update(buf).digest("hex");
}

async function insertFile(path: string, buf: Buffer): Promise<void> {
  await db.insert(saveFile).values({
    saveId,
    path,
    content: buf,
    size: buf.length,
    sha256: sha(buf),
  });
}

/** 本次用例里所有真正发到 `save_file` 的查询。 */
function saveFileQueries(): QueryRecord[] {
  return state.queries.filter((q) => /save_file/.test(q.sql));
}

/** 出现在 `save_file` 查询参数里的路径字符串（排除 saveId 等非路径参数）。 */
function requestedPaths(queries: QueryRecord[]): string[] {
  return queries
    .flatMap((q) => q.params)
    .filter((p): p is string => typeof p === "string")
    .filter((p) => p === "world.json" || p === "log.md" || p.startsWith("backups/") || p.startsWith("portraits/") || p === "abm_state.npz");
}

function expectNoBigPaths(queries: QueryRecord[]): void {
  const paths = requestedPaths(queries);
  expect(paths, `只读查询不应点名大字段：${paths.join(",")}`).not.toContain(BIG.backupJson);
  expect(paths, "只读查询不应点名备份 npz").not.toContain(BIG.backupNpz);
  expect(paths, "只读查询不应点名 abm_state.npz").not.toContain(BIG.abm);
  expect(paths, "只读查询不应点名 portraits/").not.toContain(BIG.portrait);
  const touched = queries.flatMap((q) => q.params).filter((p) => typeof p === "string");
  expect(touched.some((p) => p.startsWith("backups/") || p.startsWith("portraits/") || p === "abm_state.npz")).toBe(false);
}

beforeAll(async () => {
  state.db = db;
  await migrate(db, { migrationsFolder: "drizzle" });

  const [user] = await db.insert(appUser).values({ email: "read-paths@test.invalid" }).returning();
  userId = user!.id;
  const [row] = await db
    .insert(save)
    .values({ userId, name: "只读路径测试", rulesVersion: "test", version: 1 })
    .returning();
  saveId = row!.id;

  const world = {
    turn: 1,
    date: "嘉靖元年正月上旬",
    tc: 100,
    nt: 50,
    grain: 20,
    minxin: 60,
    beilu: 10,
    wokou: 5,
    dang: 20,
    active: [],
    flags: {},
    roster: [{ name: "沈清漪", post: "首辅·内阁", org: "朝廷", fac: "neige" }],
  };
  await insertFile("world.json", Buffer.from(JSON.stringify(world), "utf8"));
  await insertFile("log.md", Buffer.from("- R1 嘉靖元年正月上旬｜拨款 E04 30万两\n", "utf8"));
  // 大字段：只读路径一旦 loadDir 就会把它们一起读出来。
  await insertFile(BIG.backupJson, Buffer.alloc(1024 * 1024, "j"));
  await insertFile(BIG.backupNpz, Buffer.alloc(2 * 1024 * 1024, "n"));
  await insertFile(BIG.abm, Buffer.alloc(3 * 1024 * 1024, "a"));
  await insertFile(BIG.portrait, Buffer.alloc(2 * 1024 * 1024, "p"));
}, 60_000);

afterAll(() => client.close());

beforeEach(() => {
  state.queries.length = 0;
});

describe("只读路径不会读取大字段内容", () => {
  it("朝堂页数据（loadCourt）只读 world.json，不碰备份/立绘/abm", async () => {
    const data = await loadCourt(saveId, userId);
    expect(data?.save.id).toBe(saveId);

    const queries = saveFileQueries();
    expect(queries.length, "朝堂页应只有一条 save_file 查询").toBe(1);
    expect(queries[0]!.params).toContain("world.json");
    expect(queries[0]!.sql, "只读查询不能 select *").not.toContain("select *");
    expectNoBigPaths(queries);
  }, 30_000);

  it("组织数据（readOrg）只读 world.json，不碰备份/立绘/abm", async () => {
    const org = await readOrg(saveId, userId);
    expect(org?.save.id).toBe(saveId);

    const queries = saveFileQueries();
    expect(queries.length, "组织数据应只有一条 save_file 查询").toBe(1);
    expect(queries[0]!.params).toContain("world.json");
    expectNoBigPaths(queries);
  }, 30_000);

  it("立绘形象库（portraitKeySet）只读 world.json，不碰 portraits/ 图片内容", async () => {
    const keys = await portraitKeySet(saveId, "沈清漪");
    expect(keys.keys).toContain("沈清漪");

    const queries = saveFileQueries();
    expect(queries.length, "立绘形象库应只有一条 save_file 查询").toBe(1);
    expect(queries[0]!.params).toContain("world.json");
    expectNoBigPaths(queries);
  }, 30_000);

  it("loadFiles：只取点名路径，缺的路径不返回", async () => {
    const dir = await loadFiles(db, saveId, ["log.md", "not-there.json"]);
    expect(Object.keys(dir)).toEqual(["log.md"]);
    expect(dir["log.md"]!.toString("utf8")).toContain("拨款 E04");

    const queries = saveFileQueries();
    expect(queries.length).toBe(1);
    expect(requestedPaths(queries).sort()).toEqual(["log.md"]);
    expectNoBigPaths(queries);
  }, 30_000);

  it("listDirPaths：只取路径与大小，不 select content", async () => {
    const entries = await listDirPaths(db, saveId);
    const paths = entries.map((e) => e.path);
    expect(paths).toContain(BIG.backupNpz);
    expect(entries.find((e) => e.path === BIG.backupNpz)?.size).toBe(2 * 1024 * 1024);

    const queries = saveFileQueries();
    expect(queries.length).toBe(1);
    expect(queries[0]!.sql).not.toMatch(/"content"|\bcontent\b/);
    expect(queries[0]!.params.every((p) => typeof p !== "string" || p === saveId)).toBe(true);
  }, 30_000);
});
