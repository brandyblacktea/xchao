import { PGlite } from "@electric-sql/pglite";
import { drizzle } from "drizzle-orm/pglite";
import { migrate } from "drizzle-orm/pglite/migrator";
import { afterAll, beforeAll, vi } from "vitest";
import { describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";

import { appUser, save } from "@/db/schema";
import * as schema from "@/db/schema";
import { loadDir, writeDir } from "@/engine-client/dir";
import { dispatchInSave, readInbox } from "@/engine-client/dispatch";
import { runInSave } from "@/engine-client/run";
import { redeliverEngineEvents } from "@/lib/org/redeliver";
import { stableId, SEED_VERSION } from "@/lib/org/seed";
import { ORG_SCHEMA_VERSION, type OrgExt } from "@/lib/org/schema";

/**
 * 真实引擎事件派单的集成验收（P1b-2 工单 §7、验收 C06）。
 *
 * 这一段必须跑**真引擎**：任务书明确说
 * > 只验证一个引擎从不产生的「天象」字符串不足以证明实际投递接通。
 *
 * 所以流程是：
 * 1. `sim.py event --seed N` 真掷一次随机事件（七类之一，有存档改动）；
 * 2. `api/org/dispatch.py:extract` 用引擎自己的 `auto.extract` 抽出事件；
 * 3. 按**组织 ID → 岗位 ID → 当前任职者**解析到人；
 * 4. 收件写进 `inbox/<姓名>.jsonl`，与 world 同一次落库。
 *
 * 库用同进程 PGlite：PGlite 是进程内 WASM，跨进程不共享数据，
 * 起 dev server 反而拿不到同一份库（见 `org-data.integration.test.ts` 的说明）。
 */

const state = vi.hoisted(() => ({ db: null as unknown, user: null as { id: string } | null }));
vi.mock("@/db", () => ({ getDb: () => state.db }));
vi.mock("@/auth/current-user", () => ({ getCurrentUser: async () => state.user }));

const client = new PGlite();
const db = drizzle(client, { schema });

let owner = "";
let id = "";

beforeAll(async () => {
  state.db = db;
  await migrate(db, { migrationsFolder: "drizzle" });
  const [user] = await db.insert(appUser).values({ email: "p1b2-dispatch@test.invalid" }).returning();
  owner = user!.id;
  state.user = { id: owner };
  const [row] = await db.insert(save).values({ userId: owner, name: "派单", rulesVersion: "test" }).returning();
  id = row!.id;
}, 30_000);

afterAll(async () => {
  await client.close();
});

/**
 * 造一份「引擎真的认」的存档：真 world（`ref/live_world.json`）+ 引擎默认的 auto 段
 * + 一份只做技术映射的 org_ext。
 *
 * `auto` 段直接用 `auto.py:new_auto()` 的初值（通过 Python 取，不在这里抄一份），
 * 因为抄一份就会出现「TS 以为的初值」与引擎实际初值不一致的假通过。
 */
async function seedWorld(namespace: string, ext: OrgExt): Promise<Record<string, unknown>> {
  const { execFileSync } = await import("node:child_process");
  const auto = JSON.parse(
    execFileSync(
      process.env.PYTHON_BIN ?? "python3",
      [
        "-c",
        "import sys, json; sys.path.insert(0, '.'); import auto; print(json.dumps(auto.new_auto(), ensure_ascii=False))",
      ],
      { cwd: process.cwd(), env: { ...process.env, PYTHONHASHSEED: "0", PYTHONIOENCODING: "utf-8" } },
    ).toString("utf8"),
  ) as Record<string, unknown>;

  const { readFileSync } = await import("node:fs");
  const world = JSON.parse(readFileSync("ref/live_world.json", "utf8")) as Record<string, unknown>;
  // `event` 的随机事件与 ABM 无关；关掉 ABM 免得拉 numpy 状态文件
  delete world["abm"];
  world["auto"] = auto;
  world["org_ext"] = ext;
  world["turn"] = 7;
  world["date"] = "嘉靖元年三月中旬";
  world["evn"] = 0;
  void namespace;

  await db.transaction((tx) =>
    writeDir(tx, id, {
      "world.json": Buffer.from(JSON.stringify(world), "utf8"),
      "log.md": Buffer.from("原有起居注\n"),
    }),
  );
  await db.update(save).set({ version: 1, draftPlan: null }).where(eq(save.id, id));
  return world;
}

/** 只做技术映射的扩展：户部/兵部/都察院，各一人。 */
function makeExt(namespace: string): OrgExt {
  const u = (name: string) => stableId(namespace, "u", name);
  const p = (org: string, post: string) => stableId(namespace, "p", JSON.stringify([org, post]));
  const c = (name: string) => stableId(namespace, "c", name);
  const a = (name: string, org: string, post: string) => stableId(namespace, "a", JSON.stringify([name, org, post]));
  return {
    schemaVersion: ORG_SCHEMA_VERSION,
    revision: 1,
    enabledAtTurn: 0,
    source: `seed-v${SEED_VERSION}`,
    units: [
      { id: u("朝廷"), name: "朝廷", parentId: null, kind: "court", status: "active" },
      { id: u("钦天监"), name: "钦天监", parentId: null, kind: "custom", status: "active" },
      { id: u("詹事府"), name: "詹事府", parentId: null, kind: "custom", status: "active" },
    ],
    positions: [
      { id: p("朝廷", "户部"), unitId: u("朝廷"), name: "户部", maxHolders: 1 },
      { id: p("朝廷", "兵部"), unitId: u("朝廷"), name: "兵部", maxHolders: 1 },
      { id: p("朝廷", "都察院"), unitId: u("朝廷"), name: "都察院", maxHolders: 1 },
      { id: p("钦天监", "监正"), unitId: u("钦天监"), name: "监正", maxHolders: 1, head: true },
      { id: p("詹事府", "监正"), unitId: u("詹事府"), name: "监正", maxHolders: 1, head: true },
    ],
    characters: [
      { id: c("顾惜珠"), engineName: "顾惜珠", status: "active" },
      { id: c("秦惊鸿"), engineName: "秦惊鸿", status: "active" },
      { id: c("温若兰"), engineName: "温若兰", status: "active" },
      { id: c("袁守拙"), engineName: "袁守拙", status: "active" },
      { id: c("邵元节"), engineName: "邵元节", status: "active" },
    ],
    appointments: [
      { id: a("顾惜珠", "朝廷", "户部"), characterId: c("顾惜珠"), positionId: p("朝廷", "户部"), startTurn: 0, primary: true, source: "seed", status: "active" },
      { id: a("秦惊鸿", "朝廷", "兵部"), characterId: c("秦惊鸿"), positionId: p("朝廷", "兵部"), startTurn: 0, primary: true, source: "seed", status: "active" },
      { id: a("温若兰", "朝廷", "都察院"), characterId: c("温若兰"), positionId: p("朝廷", "都察院"), startTurn: 0, primary: true, source: "seed", status: "active" },
      { id: a("袁守拙", "钦天监", "监正"), characterId: c("袁守拙"), positionId: p("钦天监", "监正"), startTurn: 0, primary: true, source: "seed", status: "active" },
      { id: a("邵元节", "詹事府", "监正"), characterId: c("邵元节"), positionId: p("詹事府", "监正"), startTurn: 0, primary: true, source: "seed", status: "active" },
    ],
    powers: [], grants: [], restrictions: [], requirements: [], flowRoles: [], legacyBindings: [],
  };
}

describe("真引擎事件 → 派单 → 收件", () => {
  // 这些种子是在**这份存档**（`ref/live_world.json` + 第 7 回合）上实跑出来的：
  // 4 → 水旱蝗灾、6 → 丰年商税畅旺、10 → 党争弹章。写死种子是为了让证据可复现，
  // 不是为了挑好看的结果——「无事」也是合法结果，所以下面另有专门用例。
  it("event 模式跑真引擎，事件类别取自引擎的七类映射", async () => {
    const ext = makeExt(id);
    await seedWorld(id, ext);

    const out = await dispatchInSave({ saveId: id, mode: "event", seed: 4, expectedVersion: 1 });
    expect(out.code).toBe(0);
    expect(out.persisted).toBe(true);
    // 引擎的 EV_NAME 只映射这七类；事件必须是其中之一，不是我们自己编的字符串
    expect(out.events.length).toBeGreaterThan(0);
    const KINDS = ["灾", "虏", "倭", "党", "贪工", "贪库", "逆起", "逆破", "丰"];
    for (const ev of out.events) {
      expect(KINDS, `事件类 ${ev.kind} 不是引擎会产生的`).toContain(ev.kind);
      expect(ev.text.length).toBeGreaterThan(0);
    }
    expect(out.events.map((e) => e.kind)).toContain("灾");
  }, 60_000);

  it("灾类事件按「户部」路由真投到人，收件箱里有那一行", async () => {
    const ext = makeExt(id);
    await seedWorld(id, ext);
    const out = await dispatchInSave({ saveId: id, mode: "event", seed: 4, expectedVersion: 1 });

    const rec = out.records.find((r) => r.kind === "灾");
    expect(rec, "灾类事件应有收件记录").toBeTruthy();
    expect(rec!.to).toBe("顾惜珠"); // 路由 ROUTE0 的「灾」lead=户部
    expect(rec!.resolved.lead.via).toContain("路由");
    expect(rec!.resolved.lead.appointmentId).toBe(
      ext.appointments.find((a) => a.positionId === ext.positions.find((p) => p.name === "户部")!.id)!.id,
    );

    const dir = await loadDir(db, id);
    const box = dir["inbox/顾惜珠.jsonl"]?.toString("utf8") ?? "";
    expect(box).toContain(rec!.id);
    // 收件行与引擎同形：有 身份 字段
    expect(box).toContain("\"身份\":\"主办\"");
  }, 60_000);

  it("引擎掷出「无事」时不投递，也不算失败（如实为空）", async () => {
    const ext = makeExt(id);
    await seedWorld(id, ext);
    const out = await dispatchInSave({ saveId: id, mode: "event", seed: 1, expectedVersion: 1 });
    expect(out.events).toEqual([]);
    expect(out.records).toEqual([]);
    expect(out.failures).toEqual([]);
    expect(out.persisted).toBe(true); // 存档照样推进了 evn
  }, 60_000);

  it("同一 seed 重跑得到同一事件（可复现，不是随机碰运气）", async () => {
    const ext = makeExt(id);
    await seedWorld(id, ext);
    const a = await dispatchInSave({ saveId: id, mode: "event", seed: 10, expectedVersion: 1 });

    await seedWorld(id, ext);
    const b = await dispatchInSave({ saveId: id, mode: "event", seed: 10, expectedVersion: 1 });

    expect(b.events.map((e) => e.kind)).toEqual(a.events.map((e) => e.kind));
    expect(b.events.map((e) => e.text)).toEqual(a.events.map((e) => e.text));
    expect(b.records.map((r) => r.to)).toEqual(a.records.map((r) => r.to));
  }, 60_000);

  it("真事件投到指定组织的在任者，而不是同名的另一组织", async () => {
    // 路由表是存档参数（`w["auto"]["route"]`），改它不需要新接口。
    // 把「丰」这一类的 lead 改成**组织名**「詹事府」——两个组织都有「监正」，
    // 若按岗位名全表找人就会串到钦天监的袁守拙。
    const ext = makeExt(id);
    const world = await seedWorld(id, ext);
    ((world["auto"] as Record<string, any>)["route"] as Record<string, any>)["丰"] = { lead: "詹事府", co: [], lvl: 1 };
    await db.transaction((tx) =>
      writeDir(tx, id, { "world.json": Buffer.from(JSON.stringify(world), "utf8"), "log.md": Buffer.from("x\n") }),
    );
    await db.update(save).set({ version: 1 }).where(eq(save.id, id));

    // seed 6 在这份数据上掷出「丰年商税畅旺」
    const out = await dispatchInSave({ saveId: id, mode: "event", seed: 6, expectedVersion: 1 });
    const rec = out.records.find((r) => r.kind === "丰");
    expect(rec, "丰类事件应有收件记录").toBeTruthy();
    expect(rec!.to).toBe("邵元节"); // 詹事府的监正
    expect(rec!.to).not.toBe("袁守拙"); // 钦天监的监正
    expect(rec!.resolved.lead.via).toContain("詹事府");
  }, 60_000);

  it("路由给组织名但该组织首长出缺 → 明确报 vacant，不投给别人", async () => {
    const ext = makeExt(id);
    // 把詹事府的监正免掉（改成已结束）——按 engineName 定位，不写死生成出来的 id
    const shao = ext.characters.find((c) => c.engineName === "邵元节")!;
    ext.appointments = ext.appointments.map((x) => (x.characterId === shao.id ? { ...x, status: "ended" as const } : x));
    const world = await seedWorld(id, ext);
    ((world["auto"] as Record<string, any>)["route"] as Record<string, any>)["丰"] = { lead: "詹事府", co: [], lvl: 1 };
    await db.transaction((tx) =>
      writeDir(tx, id, { "world.json": Buffer.from(JSON.stringify(world), "utf8"), "log.md": Buffer.from("x\n") }),
    );
    await db.update(save).set({ version: 1 }).where(eq(save.id, id));

    const out = await dispatchInSave({ saveId: id, mode: "event", seed: 6, expectedVersion: 1 });
    expect(out.records).toEqual([]);
    const f = out.failures.find((x) => x.kind === "丰");
    expect(f?.reason).toBe("vacant");
  }, 60_000);

  it("同名岗位跨组织：路由给「监正」时是歧义，不串到第一个监正", async () => {
    const ext = makeExt(id);
    const world = await seedWorld(id, ext);
    // 把「丰」这一类的路由主办改成岗位名「监正」（两个组织都有）
    (world["auto"] as Record<string, any>)["route"]["丰"] = { lead: "监正", co: [], lvl: 1 };
    await db.transaction((tx) =>
      writeDir(tx, id, { "world.json": Buffer.from(JSON.stringify(world), "utf8"), "log.md": Buffer.from("x\n") }),
    );
    await db.update(save).set({ version: 1 }).where(eq(save.id, id));

    // 找一个真会掷出「丰」的种子不行（不可控），所以这里直接验解析函数在
    // 同一份 ext 上的行为；集成层只证明 ext 与真实世界能共存。
    const { resolveRouteSubject } = await import("@/lib/org/deliver");
    const r = resolveRouteSubject(ext, "监正", 7, null);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.reason).toBe("ambiguous");

    // 明确引用组织就投给那个组织的人
    const qtj = resolveRouteSubject(ext, "钦天监", 7, null);
    expect(qtj.ok).toBe(true);
    if (qtj.ok) {
      expect(qtj.engineName).toBe("袁守拙");
      expect(qtj.positionId).toBe(ext.positions.find((p) => p.name === "监正" && p.unitId === ext.units.find((u) => u.name === "钦天监")!.id)!.id);
    }
  }, 60_000);

  it("同一幂等 key 重放不双投（版本不动、不重复写收件）", async () => {
    const ext = makeExt(id);
    await seedWorld(id, ext);
    const first = await dispatchInSave({ saveId: id, mode: "event", seed: 5, expectedVersion: 1 });
    expect(first.persisted).toBe(true);
    const afterFirst = (await db.select().from(save).where(eq(save.id, id)))[0]!;
    expect(afterFirst.version).toBe(2);

    // 重放：版本对不上 → 409 语义的拒绝，绝不重新掷骰
    await expect(
      dispatchInSave({ saveId: id, mode: "event", seed: 5, expectedVersion: 1 }),
    ).rejects.toThrow(/版本不匹配/);
  }, 60_000);

  /**
   * 真缺陷（本轮验收发现）：派单路由的载荷指纹里塞了 `row.version`。
   *
   * `row.version` 是服务端每次调用时现读的——第一次写完后它必然变了。
   * 于是「同键同载荷重试」被判成「同键异载荷」，回 409：
   * 玩家点重试永远拿不到原结果，幂等形同失效（还容易让人以为是自己操作错了）。
   *
   * 版本冲突本来就该由 `dispatchInSaveTx` 的 `expectedVersion` 校验负责，
   * 不该混进载荷指纹。这里走**真实路由**（指纹在路由里算，纯函数测不到）。
   */
  it("同键同载荷重试走真实路由 → 回放原结果，不是 409", async () => {
    const { POST } = await import("@/app/api/saves/[id]/organization/dispatch/route");
    const ext = makeExt(id);
    await seedWorld(id, ext);
    const key = `k-same-payload-${Date.now()}`;
    const req = (): Request =>
      new Request("http://local/api", {
        method: "POST",
        headers: { "content-type": "application/json", "idempotency-key": key },
        body: JSON.stringify({ mode: "event", seed: 7 }),
      });
    const params = { params: Promise.resolve({ id }) };

    state.user = { id: owner };
    const first = await POST(req(), params);
    const firstBody = (await first.json()) as { ok: boolean; data?: { replayed: boolean; version: number } };
    expect(firstBody.ok).toBe(true);
    expect(firstBody.data!.replayed).toBe(false);

    // 同一键、同一载荷（seed 一样）——重试必须回放
    const again = await POST(req(), params);
    const againBody = (await again.json()) as { ok: boolean; data?: { replayed: boolean; version: number }; error?: string };
    expect(againBody.ok, `重试被拒：${againBody.error ?? ""}`).toBe(true);
    expect(againBody.data!.replayed).toBe(true);
    expect(againBody.data!.version).toBe(firstBody.data!.version);

    // 换载荷（seed 改了）→ 仍必须拒绝
    const changed = await POST(
      new Request("http://local/api", {
        method: "POST",
        headers: { "content-type": "application/json", "idempotency-key": key },
        body: JSON.stringify({ mode: "event", seed: 8 }),
      }),
      params,
    );
    expect(changed.status).toBe(409);
  }, 60_000);

  it("引擎拒绝（未开自动推进时 tick）→ 不落库、不投递", async () => {
    const ext = makeExt(id);
    await seedWorld(id, ext);
    // 把 auto 拿掉：tick 会以 3 拒办
    const dir = await loadDir(db, id);
    const world = JSON.parse(dir["world.json"]!.toString("utf8")) as Record<string, unknown>;
    delete world["auto"];
    await db.transaction((tx) =>
      writeDir(tx, id, { "world.json": Buffer.from(JSON.stringify(world), "utf8"), "log.md": Buffer.from("x\n") }),
    );
    await db.update(save).set({ version: 1 }).where(eq(save.id, id));

    const out = await dispatchInSave({ saveId: id, mode: "tick", slot: "2026-10-28", expectedVersion: 1 });
    expect(out.persisted).toBe(false);
    expect(out.records).toEqual([]);
    expect((await db.select().from(save).where(eq(save.id, id)))[0]!.version).toBe(1);
  }, 60_000);
});

/**
 * F07：普通推进（runInSave 的 act）必须按 org_ext 重投真实事件。
 *
 * 旧引擎 `auto._holder` 只按职务名在全表找人；这里用两个组织各有一个「监正」，
 * 路由把「灾」交给「钦天监」（首长岗）与「詹事府」协办，验证收件人按组织解析，
 * 且同一事件不会因同名岗位串到另一个人。
 */
describe("普通推进：org_ext 重投", () => {
  const ACT = (seed: number): string[] => [
    "act", "--type", "赈灾", "--target", "浙江", "--amount", "10",
    "--actor", "沈清漪", "--seed", String(seed),
  ];

  async function prepare(
    ext: OrgExt,
    mutate?: (world: Record<string, any>) => void,
  ): Promise<void> {
    await seedWorld(id, ext);
    const dir = await loadDir(db, id);
    const world = JSON.parse(dir["world.json"]!.toString("utf8")) as Record<string, any>;
    world.auto.route["灾"] = { lead: "钦天监", co: ["詹事府"], lvl: 1 };
    mutate?.(world);
    await db.transaction((tx) =>
      writeDir(tx, id, {
        ...dir,
        "world.json": Buffer.from(JSON.stringify(world), "utf8"),
      }),
    );
    await db.update(save).set({ version: 1 }).where(eq(save.id, id));
  }

  async function runAct(
    seed: number,
    ext: OrgExt,
    mutate?: (world: Record<string, any>) => void,
  ): Promise<{ dir: Record<string, Buffer>; stdout: string; world: Record<string, any> }> {
    await prepare(ext, mutate);
    const out = await runInSave({ saveId: id, argv: ACT(seed), kind: "act", expectedVersion: 1 });
    expect(out.code).toBe(0);
    const dir = await loadDir(db, id);
    const world = JSON.parse(dir["world.json"]!.toString("utf8")) as Record<string, any>;
    return { dir, stdout: out.stdout, world };
  }

  async function findDisasterSeed(ext: OrgExt): Promise<number> {
    for (let seed = 1; seed <= 40; seed += 1) {
      await prepare(ext);
      const out = await runInSave({ saveId: id, argv: ACT(seed), kind: "act", expectedVersion: 1 });
      if (out.code !== 0) continue;
      const res = JSON.parse(out.stdout) as { 随机事件?: { 事件?: string } };
      if (res["随机事件"]?.["事件"] === "水旱蝗灾") return seed;
    }
    throw new Error("40 个种子内没有掷出「水旱蝗灾」");
  }

  it("同名岗位按组织解析，不跨组织串人；协办只收一次", async () => {
    const ext = makeExt(id);
    const seed = await findDisasterSeed(ext);
    const { dir } = await runAct(seed, ext);

    const yuan = readInbox(dir, "袁守拙");
    expect(yuan).toHaveLength(1);
    expect(yuan[0]!.kind).toBe("灾");
    expect(yuan[0]!.to).toBe("袁守拙");
    expect(yuan[0]!.co).toEqual(["邵元节"]);
    expect(readInbox(dir, "邵元节")[0]!.身份).toBe("协办");
    // 旧路由若按职务名串人，可能落到名册里的司礼监；新路由不该有它
    expect(readInbox(dir, "魏芷凝")).toEqual([]);
  }, 120_000);

  it("首长出缺时不投给任何人（不退回旧名册）", async () => {
    const ext = makeExt(id);
    const seed = await findDisasterSeed(ext);
    const { dir } = await runAct(seed, ext, (world) => {
      const ch = world.org_ext.characters.find((c: { engineName: string }) => c.engineName === "袁守拙");
      const appointment = world.org_ext.appointments.find((a: { characterId: string }) => a.characterId === ch.id);
      appointment.status = "ended";
    });
    expect(readInbox(dir, "袁守拙")).toEqual([]);
    expect(readInbox(dir, "邵元节")).toEqual([]);
  }, 120_000);

  it("任职到期视为出缺，不投旧人", async () => {
    const ext = makeExt(id);
    const seed = await findDisasterSeed(ext);
    const { dir } = await runAct(seed, ext, (world) => {
      const ch = world.org_ext.characters.find((c: { engineName: string }) => c.engineName === "袁守拙");
      const appointment = world.org_ext.appointments.find((a: { characterId: string }) => a.characterId === ch.id);
      appointment.endTurn = 7; // 当前 turn=7，endTurn 不含终点
    });
    expect(readInbox(dir, "袁守拙")).toEqual([]);
  }, 120_000);

  it("换任后投给新在任者", async () => {
    const ext = makeExt(id);
    const seed = await findDisasterSeed(ext);
    const { dir } = await runAct(seed, ext, (world) => {
      const e = world.org_ext;
      const ch = e.characters.find((c: { engineName: string }) => c.engineName === "袁守拙");
      const old = e.appointments.find((a: { characterId: string }) => a.characterId === ch.id);
      old.status = "ended";
      e.characters.push({ id: "c_new", engineName: "继任监正", status: "active" });
      e.appointments.push({
        id: "a_new", characterId: "c_new", positionId: old.positionId,
        startTurn: 0, primary: true, source: "manual", status: "active",
      });
    });
    const records = readInbox(dir, "继任监正");
    expect(records).toHaveLength(1);
    expect(records[0]!.to).toBe("继任监正");
  }, 120_000);

  it("同人兼任主办与协办只收一次", async () => {
    const ext = makeExt(id);
    const seed = await findDisasterSeed(ext);
    const { dir } = await runAct(seed, ext, (world) => {
      world.auto.route["灾"] = { lead: "钦天监", co: ["钦天监"], lvl: 1 };
    });
    const records = readInbox(dir, "袁守拙");
    expect(records).toHaveLength(1);
    expect(records[0]!.co).toEqual([]);
  }, 120_000);
});

/**
 * F07：tick 也必须重投，并修正 `ticks.jsonl` 最后一行的 recs。
 */
describe("普通推进：tick 重投", () => {
  async function prepareTick(ext: OrgExt, worldSeed: number): Promise<void> {
    await seedWorld(id, ext);
    const dir = await loadDir(db, id);
    const world = JSON.parse(dir["world.json"]!.toString("utf8")) as Record<string, any>;
    world.seed = worldSeed;
    world.auto.route["灾"] = { lead: "钦天监", co: ["詹事府"], lvl: 1 };
    await db.transaction((tx) =>
      writeDir(tx, id, { ...dir, "world.json": Buffer.from(JSON.stringify(world), "utf8") }),
    );
    await db.update(save).set({ version: 1 }).where(eq(save.id, id));
  }

  async function findTickSeed(ext: OrgExt): Promise<number> {
    for (let seed = 1; seed <= 50; seed += 1) {
      await prepareTick(ext, seed);
      const out = await runInSave({
        saveId: id,
        argv: ["tick", "--slot", "2026-10-28"],
        kind: "tick",
        expectedVersion: 1,
      });
      if (out.code !== 0) continue;
      const obj = JSON.parse(out.stdout) as { 旬?: { 随机事件?: { 事件?: string } }[] };
      if (obj["旬"]?.[0]?.["随机事件"]?.["事件"] === "水旱蝗灾") return seed;
    }
    throw new Error("50 个世界种子内 tick 没有掷出「水旱蝗灾」");
  }

  it("runInSave tick 按 org_ext 重投，ticks.jsonl 的 recs 指向新记录", async () => {
    const ext = makeExt(id);
    const seed = await findTickSeed(ext);
    await prepareTick(ext, seed);
    const out = await runInSave({
      saveId: id,
      argv: ["tick", "--slot", "2026-10-28"],
      kind: "tick",
      expectedVersion: 1,
    });
    expect(out.code).toBe(0);
    const body = JSON.parse(out.stdout) as { 旬?: unknown[] };
    expect(Array.isArray(body["旬"])).toBe(true);

    const dir = await loadDir(db, id);
    const records = readInbox(dir, "袁守拙");
    expect(records.length).toBeGreaterThan(0);

    const ticks = dir["ticks.jsonl"]!.toString("utf8").split("\n").filter((l) => l.trim());
    const last = JSON.parse(ticks.at(-1)!) as { r: string; recs?: string[] };
    expect(last.r).toBe("推进");
    expect(last.recs).toContain(records[0]!.id);
  }, 180_000);

  it("dispatchInSave 的 tick 模式同样重投且返回 events/records", async () => {
    const ext = makeExt(id);
    const seed = await findTickSeed(ext);
    await prepareTick(ext, seed);
    const out = await dispatchInSave({
      saveId: id,
      mode: "tick",
      slot: "2026-10-28",
      expectedVersion: 1,
    });
    expect(out.persisted).toBe(true);
    expect(out.events.length).toBeGreaterThan(0);
    expect(out.records.length).toBeGreaterThan(0);
  }, 180_000);

  it("无 org_ext 时 redeliver 不碰目录（字节不变）", async () => {
    const world = Buffer.from(JSON.stringify({ turn: 1, auto: { defer: [] } }));
    const before = { "world.json": world, "log.md": Buffer.from("x\n") };
    const after = { "world.json": world, "log.md": before["log.md"] };
    const out = await redeliverEngineEvents({ before, after, stdout: "{}", kind: "act" });
    expect(out.dir["world.json"]).toBe(world);
    expect(out.dir["world.json"]!.equals(world)).toBe(true);
    expect(out.records).toEqual([]);
    expect(out.events).toEqual([]);
  });
});
