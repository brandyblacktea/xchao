import { PGlite } from "@electric-sql/pglite";
import { drizzle } from "drizzle-orm/pglite";
import { migrate } from "drizzle-orm/pglite/migrator";
import { beforeAll, afterAll, describe, expect, it, vi } from "vitest";
const state = vi.hoisted(() => ({ db: null as unknown, engine: vi.fn() }));
vi.mock("@/db", () => ({ getDb: () => state.db }));
vi.mock("@/engine-client/client", () => ({ callEngine: state.engine }));
import { eq } from "drizzle-orm";
import * as schema from "@/db/schema";
import { writeDir, loadDir } from "@/engine-client/dir";
import { runInSave } from "@/engine-client/run";
import { emptyOrgExt } from "@/lib/org/schema";
import { orgWriteBlocked } from "@/lib/org/write-guard";
import { AUTO_FIXED_BY } from "@/engine-client/argv-whitelist";
import { updateAdvanceModeTx } from "@/lib/cron/advance-mode";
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

describe("组织写闸门 auto_first_enable 许可与边界（2026-11-09 委员会裁决）", () => {
  const baseWorldWithOrg = {
    turn: 0,
    tc: 100,
    org_ext: emptyOrgExt(),
    roster: [{ name: "张居正", post: "首辅", org: "内阁" }],
    roster_gone: [] as Array<{ name: string; post: string; org: string }>,
    posts: { 首辅: { unit: "内阁", rank: 1 } } as Record<string, any>,
  };

  const autoOnWorld = {
    ...baseWorldWithOrg,
    auto: {
      cfg: {
        cadence: "day",
        xun_per_tick: 1,
        unit_heads: ["内阁"],
        piao_posts: ["首辅"],
        nobot_posts: [],
        duty_finance: "户部",
      },
      route: [
        { trigger: "always", action: "tick" },
      ],
    },
  };

  it("首次开启放行", () => {
    const before = Buffer.from(JSON.stringify(baseWorldWithOrg));
    const after = Buffer.from(JSON.stringify(autoOnWorld));
    const blocked = orgWriteBlocked(before, after, "auto_first_enable");
    expect(blocked).toBe(false);
  });

  it("无许可同形状被拦", () => {
    const before = Buffer.from(JSON.stringify(baseWorldWithOrg));
    const after = Buffer.from(JSON.stringify(autoOnWorld));
    const blocked = orgWriteBlocked(before, after, undefined);
    expect(blocked).toBe(true);
  });

  it("命令不符被拦", async () => {
    const [row] = await db
      .insert(schema.save)
      .values({ userId: user, name: "命令不符被拦测试", rulesVersion: "test" })
      .returning();
    await db.transaction((tx) =>
      writeDir(tx, row!.id, {
        "world.json": Buffer.from(JSON.stringify(baseWorldWithOrg)),
        "log.md": Buffer.from("原日志"),
      }),
    );
    state.engine.mockImplementation(async (input) => ({
      code: 0,
      stdout: "成功",
      stderr: "",
      ms: 1,
      files: { ...input.files, "world.json": Buffer.from(JSON.stringify(autoOnWorld)).toString("base64") },
    }));

    // 1) 带有 auto_first_enable，但命令是 auto preset daily（不是 auto on）
    const resPreset = await runInSave({
      saveId: row!.id,
      argv: ["auto", "preset", "daily", "--by", AUTO_FIXED_BY],
      kind: "admin",
      orgWritePermission: "auto_first_enable",
    });
    expect(resPreset.code).toBe(3);
    expect(resPreset.persisted).toBe(false);

    // 2) 带有 auto_first_enable，但命令是 auto on（缺服务端固定常量 --by 圣裁（网页设置））
    const resNoBy = await runInSave({
      saveId: row!.id,
      argv: ["auto", "on"],
      kind: "admin",
      orgWritePermission: "auto_first_enable",
    });
    expect(resNoBy.code).toBe(3);
    expect(resNoBy.persisted).toBe(false);
  });

  it("四项事实任一变化被拦", () => {
    const before = Buffer.from(JSON.stringify(baseWorldWithOrg));

    // 1) org_ext 变了
    const afterExt = structuredClone(autoOnWorld);
    afterExt.org_ext.revision += 1;
    expect(orgWriteBlocked(before, Buffer.from(JSON.stringify(afterExt)), "auto_first_enable")).toBe(true);

    // 2) roster 变了
    const afterRoster = structuredClone(autoOnWorld);
    afterRoster.roster[0]!.post = "次辅";
    expect(orgWriteBlocked(before, Buffer.from(JSON.stringify(afterRoster)), "auto_first_enable")).toBe(true);

    // 3) roster_gone 变了
    const afterGone = structuredClone(autoOnWorld);
    afterGone.roster_gone = [{ name: "旧人", post: "侍郎", org: "户部" }];
    expect(orgWriteBlocked(before, Buffer.from(JSON.stringify(afterGone)), "auto_first_enable")).toBe(true);

    // 4) posts 变了
    const afterPosts = structuredClone(autoOnWorld);
    afterPosts.posts = { ...afterPosts.posts, 户部尚书: { unit: "户部", rank: 2 } };
    expect(orgWriteBlocked(before, Buffer.from(JSON.stringify(afterPosts)), "auto_first_enable")).toBe(true);
  });

  it("关了再开放行", () => {
    // 关了：auto off 后世界状态无 auto，但有 auto_saved
    const closedWorld = {
      ...baseWorldWithOrg,
      auto_saved: structuredClone(autoOnWorld.auto),
    };
    delete (closedWorld as any).auto;

    // 再开：auto on 后 auto_saved 恢复为 auto
    const reOpenedWorld = structuredClone(autoOnWorld);
    delete (reOpenedWorld as any).auto_saved;

    const before = Buffer.from(JSON.stringify(closedWorld));
    const after = Buffer.from(JSON.stringify(reOpenedWorld));

    // 无须显式许可（undefined），因为 auto ?? auto_saved 事实完全一致
    const blocked = orgWriteBlocked(before, after, undefined);
    expect(blocked).toBe(false);
  });

  it("引擎拒绝时 advance_mode 一并回滚", async () => {
    const [row] = await db
      .insert(schema.save)
      .values({ userId: user, name: "回滚测试", rulesVersion: "test", advanceMode: "off", autoOn: false, version: 1 })
      .returning();
    await db.transaction((tx) =>
      writeDir(tx, row!.id, {
        "world.json": Buffer.from(JSON.stringify(baseWorldWithOrg)),
        "log.md": Buffer.from("原日志"),
      }),
    );

    // 引擎执行 auto on 时报错拒绝
    state.engine.mockImplementation(async () => ({
      code: 3,
      stdout: JSON.stringify({ 错误: "引擎模拟拒绝推进命令" }),
      stderr: "engine error",
      ms: 1,
      files: null,
    }));

    await expect(
      db.transaction(async (tx) => {
        return updateAdvanceModeTx(tx, row!.id, user, {
          mode: "lazy",
          preset: "每天 1 旬",
        });
      }),
    ).rejects.toThrow("推进设置保存失败");

    // 验证 save 行及文件状态未被篡改
    const [afterSave] = await db.select().from(schema.save).where(eq(schema.save.id, row!.id));
    expect(afterSave!.advanceMode).toBe("off");
    expect(afterSave!.autoOn).toBe(false);
    expect(afterSave!.version).toBe(1);

    const dir = await loadDir(db, row!.id);
    const w = JSON.parse(dir["world.json"]!.toString("utf8"));
    expect(w.auto).toBeUndefined();
  });

  it("变异验证：改回通用豁免必须变红", () => {
    const before = Buffer.from(JSON.stringify(baseWorldWithOrg));
    const after = Buffer.from(JSON.stringify(autoOnWorld));

    // 如果改回通用豁免（只要旧无 auto 且新有 auto 即放行，不验许可）：
    // 则 orgWriteBlocked(before, after, undefined) 会返回 false；
    // 此处严格断言必须为 true（被拦），任何退化都会使本断言失败变红。
    expect(orgWriteBlocked(before, after, undefined)).toBe(true);
  });
});
