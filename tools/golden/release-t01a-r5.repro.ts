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
 * 第五轮独立审阅：模拟已上线旧 undo 的原始幂等键持久结果，再调用新版路由。
 * 默认测试与本诊断分开统计；合成数据库、真 Python，本地直接 handler。
 * 允许可靠回放或明确拒办来源不明的旧键，始终禁止重复消耗备份。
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



it("审阅：升级前已成功的原始undo键重试不能再撤一次", async () => {
 const auto=JSON.parse(execFileSync("python3",["-c","import auto,json; print(json.dumps(auto.new_auto()))"],{encoding:"utf8"}));
 const f=await fixture({auto});
 expect((await (await dispatch(req(f.id,{mode:"event",seed:4}),params(f.id))).json()).ok).toBe(true);
 expect((await (await dispatch(req(f.id,{mode:"event",seed:20}),params(f.id))).json()).ok).toBe(true);
 const {runInSave,withIdempotency}=await import("@/engine-client/run");
 const oldKey=crypto.randomUUID();
 const old=await withIdempotency(oldKey,owner,async()=>{
  const out=await runInSave({saveId:f.id,argv:["undo"],kind:"admin"});
  return {code:out.code,stdout:out.stdout,stderr:out.stderr,version:out.version,persisted:out.persisted,ms:out.ms};
 },db);
 expect(old.value.code).toBe(0);
 const beforeRetry=await readWorld(f.id);
 const res=await undo(req(f.id,{},oldKey),params(f.id));
 const body=await res.json();
 const afterRetry=await readWorld(f.id);
 console.log("升级回放诊断",JSON.stringify({oldVersion:old.value.version,newVersion:body.data?.version,replayed:body.data?.replayed,beforeBackups:Object.keys(beforeRetry.files).filter(p=>p.startsWith("backups/")).length,afterBackups:Object.keys(afterRetry.files).filter(p=>p.startsWith("backups/")).length}));
 expect(afterRetry.files["world.json"].equals(beforeRetry.files["world.json"]),"旧成功请求重试不能再消耗备份或改世界").toBe(true);
 expect((body.ok && body.data?.replayed === true) || (res.status === 409 && body.ok === false),"可确认来源则回放，旧记录来源不明则明确拒办").toBe(true);
},30000);

it("审阅对照：新版同一undo键重试仍只撤一次", async () => {
 const auto=JSON.parse(execFileSync("python3",["-c","import auto,json; print(json.dumps(auto.new_auto()))"],{encoding:"utf8"}));
 const f=await fixture({auto});
 expect((await (await dispatch(req(f.id,{mode:"event",seed:4}),params(f.id))).json()).ok).toBe(true);
 expect((await (await dispatch(req(f.id,{mode:"event",seed:20}),params(f.id))).json()).ok).toBe(true);
 const key=crypto.randomUUID();
 const first=await (await undo(req(f.id,{},key),params(f.id))).json();expect(first.ok).toBe(true);
 const before=await readWorld(f.id);
 const retry=await (await undo(req(f.id,{},key),params(f.id))).json();
 expect(retry.data.replayed).toBe(true);expect(retry.data.version).toBe(first.data.version);
 const after=await readWorld(f.id);expect(after.files["world.json"].equals(before.files["world.json"])).toBe(true);
 expect(Object.keys(after.files).filter(p=>p.startsWith("backups/"))).toEqual(Object.keys(before.files).filter(p=>p.startsWith("backups/")));
},30000);
