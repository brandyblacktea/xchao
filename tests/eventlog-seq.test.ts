import { PGlite } from "@electric-sql/pglite";
import { drizzle } from "drizzle-orm/pglite";
import { migrate } from "drizzle-orm/pglite/migrator";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({ db: null as unknown }));
vi.mock("@/db", () => ({ getDb: () => state.db }));
import { appendEventLog, kindOfArgv } from "@/ai/edict";
import { appUser, save, eventLog } from "@/db/schema";

const client = new PGlite();
const db = drizzle(client);
let saveId: string;

beforeAll(async () => {
  state.db = db;
  await migrate(db, { migrationsFolder: "drizzle" });
  const [user] = await db.insert(appUser).values({ email: "seq@test.invalid" }).returning();
  const [created] = await db.insert(save).values({ userId: user!.id, name: "并发验收", rulesVersion: "test" }).returning();
  saveId = created!.id;
}, 30000);
afterAll(async () => { await client.close(); });

describe("起居注写入行为", () => {
  it("并发写入不丢报告，序号唯一连续且内容关联正确", async () => {
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      await Promise.all(Array.from({ length: 30 }, (_, i) => appendEventLog({
        saveId, kind: "旨意", line: `原旨-${i}`, report: `旬报-${i}`, res: { 回合: i },
      })));
      const rows = await db.select().from(eventLog).orderBy(eventLog.seq);
      expect(errors).not.toHaveBeenCalled();
      expect(rows).toHaveLength(30);
      expect(rows.map((r) => r.seq)).toEqual(Array.from({ length: 30 }, (_, i) => i + 1));
      for (const row of rows) expect(row.report).toBe(`旬报-${row.turn}`);
    } finally { errors.mockRestore(); }
  });

  it("空日志不产生记录", async () => {
    await appendEventLog({ saveId, kind: "空旬", line: "", res: null });
    expect(await db.select().from(eventLog)).toHaveLength(30);
  });
});

it("展示分类能区分人事、空旬和旨意", () => {
  expect(kindOfArgv(["roster", "replace", "a", "b"])).toBe("人事");
  expect(kindOfArgv(["tick", "--slot", "早"])).toBe("空旬");
  expect(kindOfArgv(["act", "--type", "拨款"])).toBe("旨意");
});
