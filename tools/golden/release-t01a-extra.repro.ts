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



it("审阅：连续撤销两次后两笔派单都须永久失效", async () => {
 const auto=JSON.parse(execFileSync("python3",["-c","import auto,json; print(json.dumps(auto.new_auto()))"],{encoding:"utf8"}));
 const f=await fixture({auto}); const k1=crypto.randomUUID(),k2=crypto.randomUUID();
 const a=()=>req(f.id,{mode:"event",seed:4},k1);const b=()=>req(f.id,{mode:"event",seed:20},k2);
 expect((await (await dispatch(a(),params(f.id))).json()).ok).toBe(true);
 expect((await (await dispatch(b(),params(f.id))).json()).ok).toBe(true);
 expect((await doUndo(f.id)).body.ok).toBe(true);expect((await doUndo(f.id)).body.ok).toBe(true);
 const replay=await (await dispatch(a(),params(f.id))).json();
 expect(replay.data.voided,"连续撤销不得让第一笔台账残留有效").toBe(true);
},30000);
it("审阅：组织微调撤销后继续派单，旧微调回执仍须失效", async () => {
 const auto=JSON.parse(execFileSync("python3",["-c","import auto,json; print(json.dumps(auto.new_auto()))"],{encoding:"utf8"}));
 const f=await fixture({auto});const key=crypto.randomUUID();
 const ops=[{op:"set-authority",field:"roster.fen",value:{name:"秦惊鸿",value:"验收分管"}}];
 const first=await applyOps(f.id,ops,f.ext.revision,key);expect(first.body.ok).toBe(true);
 expect((await doUndo(f.id)).body.ok).toBe(true);
 expect((await (await dispatch(req(f.id,{mode:"event",seed:20}),params(f.id))).json()).ok).toBe(true);
 const replay=await applyOps(f.id,ops,f.ext.revision,key);
 expect(replay.body.data.voided).toBe(true);
},30000);
