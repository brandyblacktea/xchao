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



it("审阅：跨部署重叠时同一撤销请求不能在新旧键空间各执行一次",async()=>{
 const auto=JSON.parse(execFileSync("python3",["-c","import auto,json; print(json.dumps(auto.new_auto()))"],{encoding:"utf8"}));
 const f=await fixture({auto});
 expect((await(await dispatch(req(f.id,{mode:"event",seed:4}),params(f.id))).json()).ok).toBe(true);
 expect((await(await dispatch(req(f.id,{mode:"event",seed:20}),params(f.id))).json()).ok).toBe(true);
 const key=crypto.randomUUID();
 const before=(await db.select().from(save).where(eq(save.id,f.id)))[0]!;
 // 旧请求已到达并完成归属读取，但其原始幂等键INSERT还没到数据库；用屏障控制允许的调度顺序。
 expect(before.userId).toBe(owner);
 let release!:()=>void;const gate=new Promise<void>(r=>{release=r});
 const {runInSave,withIdempotency}=await import("@/engine-client/run");
 const oldRequest=(async()=>{await gate;return withIdempotency(key,owner,async()=>{
  const out=await runInSave({saveId:f.id,argv:["undo"],kind:"admin"});
  return {code:out.code,stdout:out.stdout,stderr:out.stderr,version:out.version,persisted:out.persisted,ms:out.ms};
 },db);})();
 const newer=await(await undo(req(f.id,{},key),params(f.id))).json();
 expect(newer.ok).toBe(true);
 release();const older=await oldRequest;
 const after=(await db.select().from(save).where(eq(save.id,f.id)))[0]!;
 const files=(await readWorld(f.id)).files;
 console.log("新旧部署重叠",JSON.stringify({newer:newer.data?.version,older:older.value.version,oldReplayed:older.replayed,beforeVersion:before.version,afterVersion:after.version,backups:Object.keys(files).filter(p=>p.startsWith("backups/")).length}));
 expect(after.version,"新旧入口识别的是同一业务请求，版本最多增加一次").toBe(before.version+1);
 expect(Object.keys(files).filter(p=>p.startsWith("backups/")).length).toBe(1);
},30000);
it("审阅：其他用户的原始键不得改变本用户的撤销结果",async()=>{
 const auto=JSON.parse(execFileSync("python3",["-c","import auto,json; print(json.dumps(auto.new_auto()))"],{encoding:"utf8"}));
 const f=await fixture({auto});
 expect((await(await dispatch(req(f.id,{mode:"event",seed:4}),params(f.id))).json()).ok).toBe(true);
 const [other]=await db.insert(appUser).values({email:"review-other-user@test.invalid"}).returning();
 const key=crypto.randomUUID();
 await db.insert(schema.idempotency).values({key,userId:other!.id,response:{code:0,stdout:"他人记录",stderr:"",version:2,persisted:true,ms:1}});
 const response=await undo(req(f.id,{},key),params(f.id));const body=await response.json();
 console.log("跨用户原始键",JSON.stringify({status:response.status,error:body.error}));
 expect(body.ok,"本用户从未使用此键；他人的旧记录不能决定本用户是否撤销").toBe(true);
 expect(body.data.version).toBe(3);
},30000);
