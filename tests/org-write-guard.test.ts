import { PGlite } from "@electric-sql/pglite";
import { drizzle } from "drizzle-orm/pglite";
import { migrate } from "drizzle-orm/pglite/migrator";
import { beforeAll, afterAll, expect, it, vi } from "vitest";
const state = vi.hoisted(() => ({ db: null as unknown, engine: vi.fn() }));
vi.mock("@/db", () => ({ getDb: () => state.db }));
vi.mock("@/engine-client/client", () => ({ callEngine: state.engine }));
import * as schema from "@/db/schema";
import { writeDir, loadDir } from "@/engine-client/dir";
import { runInSave } from "@/engine-client/run";
import { emptyOrgExt } from "@/lib/org/schema";
const client = new PGlite();
const db = drizzle(client, { schema });
let user: string;
beforeAll(async () => { state.db = db; await migrate(db, { migrationsFolder: "drizzle" });
  const [row] = await db.insert(schema.appUser).values({ email: "guard@test.invalid" }).returning(); user = row!.id; }, 30000);
afterAll(async () => { await client.close(); });
async function run(enabled: boolean, change: (world: any) => void) {
  const [row] = await db.insert(schema.save).values({ userId: user, name: "写源回归", rulesVersion: "test" }).returning();
  const world = { turn: 0, tc: 100, roster: [{ name: "甲", post: "户部", org: "朝廷" }], ...(enabled ? { org_ext: emptyOrgExt() } : {}) };
  await db.transaction((tx) => writeDir(tx, row!.id, { "world.json": Buffer.from(JSON.stringify(world)), "log.md": Buffer.from("原日志") }));
  const before = await loadDir(db, row!.id);
  state.engine.mockImplementation(async (input) => {
    const next = structuredClone(world); change(next);
    return { code: 0, stdout: "成功", stderr: "", ms: 1,
      files: { ...input.files, "world.json": Buffer.from(JSON.stringify(next)).toString("base64") } };
  });
  const result = await runInSave({ saveId: row!.id, argv: ["act"], kind: "act" });
  return { before, after: await loadDir(db, row!.id), result };
}
it("启用扩展后旧入口不能另写人事，失败保持原文件和版本", async () => {
  const out = await run(true, (world) => { world.roster[0].post = "兵部"; });
  expect(out.result.code).toBe(3); expect(out.result.persisted).toBe(false);
  expect(out.after).toEqual(out.before);
});
it("修改原组织扩展本身也必须通过后续受控流程", async () => {
  const out = await run(true, (world) => { world.org_ext.revision += 1; });
  expect(out.result.persisted).toBe(false); expect(out.after).toEqual(out.before);
});
it("不涉及组织的数值结算保持原保存语义", async () => {
  const out = await run(true, (world) => { world.tc -= 1; });
  expect(out.result.persisted).toBe(true); expect(out.result.version).toBe(1);
});
it("未启用组织扩展的旧档继续走原行为", async () => {
  const out = await run(false, (world) => { world.roster[0].post = "兵部"; });
  expect(out.result.persisted).toBe(true);
});
