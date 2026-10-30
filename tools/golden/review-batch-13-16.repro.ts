import { PGlite } from "@electric-sql/pglite";
import { eq } from "drizzle-orm";
import { drizzle } from "drizzle-orm/pglite";
import { migrate } from "drizzle-orm/pglite/migrator";
import { execFileSync } from "node:child_process";
import { readFileSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { beforeAll, afterAll, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({ db: null as unknown, user: null as { id: string } | null, meta: vi.fn() }));
vi.mock("@/db", () => ({ getDb: () => state.db }));
vi.mock("@/auth/current-user", () => ({ getCurrentUser: async () => state.user }));
vi.mock("@/ai/meta", () => ({ fetchEngineMeta: state.meta }));

import * as schema from "@/db/schema";
import { appUser, save, message } from "@/db/schema";
import { loadDir, writeDir } from "@/engine-client/dir";
import { POST as apply } from "@/app/api/saves/[id]/organization/apply/route";
import { POST as undo } from "@/app/api/saves/[id]/undo/route";
import { POST as dispatch } from "@/app/api/saves/[id]/organization/dispatch/route";
import { seedOrgExt } from "@/lib/org/seed";
import { createMeeting, startMeetingRound, generateNextSpeech, updateMeetingStatus } from "@/lib/meeting/service";
import { sendPlayerMessage } from "@/lib/chat/service";
import { departmentGroupKey, moveDepartment } from "@/lib/org/order";
import { planHandover } from "@/lib/org/changes/plan";
import { departmentUnits } from "@/lib/org/view";

const client = new PGlite();
const db = drizzle(client, { schema });
let owner = "";
let base: Record<string, any>;
const roster = [
  { name: "沈清漪", post: "首辅·内阁", org: "朝廷", fac: "neige", fen: "票拟" },
  { name: "秦惊鸿", post: "兵部", org: "朝廷", fac: "neige", fen: "戎政" },
];

beforeAll(async () => {
  state.db = db;
  await migrate(db, { migrationsFolder: "drizzle" });
  const [u] = await db.insert(appUser).values({ email: "review-batch@test.invalid" }).returning();
  owner = u!.id;
  state.user = { id: owner };
  const metaCode = [
    "import importlib.util,json",
    "spec=importlib.util.spec_from_file_location('review_engine','api/engine/index.py')",
    "module=importlib.util.module_from_spec(spec);spec.loader.exec_module(module)",
    "print(json.dumps(module.meta_op({})['meta'],ensure_ascii=False))",
  ].join("\n");
  state.meta.mockResolvedValue(JSON.parse(execFileSync("python3", ["-c", metaCode], { encoding: "utf8" })));
  const dir = mkdtempSync(path.join(tmpdir(), "xchao-review-fixture-"));
  const file = path.join(dir, "world.json");
  execFileSync("python3", ["sim.py", "--world", file, "init", "--force"]);
  base = JSON.parse(readFileSync(file, "utf8"));
}, 30_000);
afterAll(() => client.close());

async function fixture(enabled = true, noRoster = false, overrides: Record<string, any> = {}) {
  const [row] = await db.insert(save).values({ userId: owner, name: "批次独立复现", rulesVersion: "review", version: 1 }).returning();
  const w = { ...structuredClone(base), ...overrides };
  if (noRoster) delete w.roster; else w.roster = roster;
  const ext = seedOrgExt(row!.id, roster).ext;
  if (enabled) w.org_ext = ext;
  await db.transaction(tx => writeDir(tx, row!.id, {
    "world.json": Buffer.from(JSON.stringify(w)), "log.md": Buffer.from("原日志\n"),
  }));
  return { id: row!.id, ext, w, revision: ext.revision };
}
async function readWorld(id: string) {
  const files = await loadDir(db, id);
  return { files, world: JSON.parse(files["world.json"]!.toString()) };
}
async function request(id: string, ops: unknown[], orgRevision: number | null, key = crypto.randomUUID(), rest = {}) {
  const req = new Request("http://local/api", { method: "POST", headers: { "content-type": "application/json", "idempotency-key": key },
    body: JSON.stringify({ ops, expectedSaveVersion: 1, expectedOrgRevision: orgRevision, ...rest }) });
  const res = await apply(req, { params: Promise.resolve({ id }) });
  return { status: res.status, body: await res.json() };
}

it("缺名册旧档启用必须保全引擎预设人物", async () => {
  const f = await fixture(false, true);
  const result = await request(f.id, [{ op: "enable-org-ext" }], null);
  const after = await readWorld(f.id);
  console.log("复现：缺名册启用", JSON.stringify(result), "启用后人数", after.world.org_ext?.characters.length);
  expect(after.world.org_ext.characters.length).toBeGreaterThan(0);
});

it("微调字段必须校验 CFG_SPEC 范围", async () => {
  const f = await fixture();
  const result = await request(f.id, [{ op: "set-authority", field: "liuzhong_turns", value: -999 }], f.revision);
  const after = await readWorld(f.id);
  console.log("复现：越界参数", result.status, result.body, after.world.auto?.cfg?.liuzhong_turns);
  expect(after.world.auto?.cfg?.liuzhong_turns).not.toBe(-999);
});

it("正式任免成功或封驳都必须推进并记日志与快照", async () => {
  const f = await fixture();
  const appt = f.ext.appointments.find(a => f.ext.characters.find(c => c.id === a.characterId)?.engineName === "秦惊鸿")!;
  const result = await request(f.id, [{ op: "unassign", appointmentId: appt.id }], f.revision, crypto.randomUUID(), { actor: "沈清漪" });
  const after = await readWorld(f.id);
  console.log("复现：正式判定", JSON.stringify(result), "turn", f.w.turn, "→", after.world.turn,
    "日志", after.files["log.md"]!.toString(), "目录", Object.keys(after.files));
  expect(result.body.ok).toBe(true);
  expect(after.world.turn).toBe(f.w.turn + 1);
  expect(after.files["log.md"]!.toString()).not.toBe("原日志\n");
  expect(Object.keys(after.files).length).toBeGreaterThan(2);
});

it("幂等结果必须按存档隔离", async () => {
  const a = await fixture(false), b = await fixture(false);
  const key = crypto.randomUUID(), ops = [{ op: "enable-org-ext" }];
  const first = await request(a.id, ops, null, key);
  const second = await request(b.id, ops, null, key);
  const after = await readWorld(b.id);
  console.log("复现：跨档幂等", first.body.ok, second.body, "第二档已启用", !!after.world.org_ext);
  expect(second.body.ok).toBe(true);
  expect(after.world.org_ext).toBeDefined();
});

it("组织扩展中同一父级的不同部门应能上下移动", () => {
  const a = { id: "u_a", name: "户部", parentId: "root", offices: [], headcount: 0, vacant: true, factions: [] };
  const b = { ...a, id: "u_b", name: "兵部" };
  console.log("复现：同父级排序组", departmentGroupKey(a), departmentGroupKey(b), "移动", moveDepartment([a,b], {}, b, -1));
  expect(moveDepartment([a,b], {}, b, -1)).not.toBeNull();
});

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(r => { resolve = r; });
  return { promise, resolve };
}
const answer = (text: string) => ({ text, model: "fixture", providerName: "fixture", fallback: false, inputTokens: 0, outputTokens: 0, ms: 1 });

it("暂停恢复后前次晚到回复不能完成当前新发言", async () => {
  const f = await fixture();
  const a = deferred<any>(), b = deferred<any>(), enteredA = deferred<void>(), enteredB = deferred<void>();
  const runTask = vi.fn().mockImplementationOnce(() => { enteredA.resolve(); return a.promise; })
    .mockImplementationOnce(() => { enteredB.resolve(); return b.promise; });
  const deps = { runTask, hasRoute: vi.fn().mockResolvedValue(true) } as any;
  const meeting = await createMeeting({ userId: owner, saveId: f.id, topic: "复现", participantIds: f.ext.characters.map(c => c.id) });
  const started = await startMeetingRound({ meetingId: meeting.meeting.id, userId: owner, saveId: f.id }, deps);
  const input = { meetingId: meeting.meeting.id, userId: owner, saveId: f.id, roundNo: started.startedRound.roundNo };
  const first = generateNextSpeech(input, deps);
  await enteredA.promise;
  await updateMeetingStatus({ ...input, status: "paused" }, deps);
  await updateMeetingStatus({ ...input, status: "active" }, deps);
  const second = generateNextSpeech(input, deps);
  await enteredB.promise;
  a.resolve(answer("这是暂停前的旧回复"));
  const resultA = await first;
  b.resolve(answer("这是恢复后的新回复"));
  const resultB = await second;
  console.log("复现：旧回复 discarded", resultA.speech?.discarded, "新回复 discarded", resultB.speech?.discarded);
  expect(resultA.speech?.discarded).toBe(true);
  expect(resultB.speech?.discarded).toBe(false);
}, 15_000);

it("模型配置读取失败后聊天不能留下永久 pending", async () => {
  const f = await fixture();
  const deps = { runTask: vi.fn(), hasRoute: vi.fn().mockRejectedValue(new Error("配置查询瞬断")) } as any;
  await sendPlayerMessage({ userId: owner, saveId: f.id, key: f.ext.characters[0]!.id,
    text: "请回话", idempotencyKey: crypto.randomUUID() }, deps).catch(() => undefined);
  const rows = await db.select().from(message).where(eq(message.saveId, f.id));
  console.log("复现：配置读取失败后的消息", rows.map(r => ({ role: r.role, status: r.status })));
  expect(rows.some(r => r.status === "pending")).toBe(false);
});

it("新 Python 生产函数必须有可调用的 HTTP 入口", () => {
  const code = [
    "import importlib.util,json",
    "result={}",
    "for name in ['authority_change','dispatch']:",
    " spec=importlib.util.spec_from_file_location(name,'api/org/'+name+'.py')",
    " module=importlib.util.module_from_spec(spec);spec.loader.exec_module(module)",
    " result[name]=hasattr(module,'handler') or hasattr(module,'app')",
    "print(json.dumps(result))",
  ].join("\n");
  const result = JSON.parse(execFileSync("python3", ["-c", code], { encoding: "utf8" }));
  console.log("复现：生产 HTTP 入口", result);
  expect(result).toEqual({ authority_change: true, dispatch: true });
});

it("减兼后仍须列出已失职权的在办事项供重验交接", () => {
  const ext = seedOrgExt("handover-review", [
    { name: "苏婉诗", post: "贵妃", org: "后宫", fac: "neiwan" },
    { name: "苏婉诗", post: "总裁", org: "总会", fac: "neiwan" },
  ]).ext;
  const pos = ext.positions.find(p => p.name === "总裁")!;
  const appt = ext.appointments.find(a => a.positionId === pos.id)!;
  const result = planHandover(ext, [{ op: "unassign", appointmentId: appt.id }],
    [{ id: "ZH1", t: "总会查账", who: "苏婉诗", k: "case", due: 5, p: 0 }], 0);
  console.log("复现：免总会职仍兼贵妃的在办分析", result);
  expect(result.tasks.some(t => t.id === "ZH1")).toBe(true);
});

it("合法首长映射不能被请求 schema 拒绝", async () => {
  const f = await fixture();
  const result = await request(f.id, [{ op: "set-authority", field: "unit_heads", value: { 朝廷: "首辅·内阁" } }], f.revision);
  console.log("新增复验：首长映射请求", result);
  expect(result.status).toBe(200);
  expect(result.body.ok).toBe(true);
});

it("同批正式任免与微调成功时不能静默丢弃微调", async () => {
  for (let i = 0; i < 8; i++) {
    const f = await fixture(true, false, { diff: "宽仁", dang: 0,
      loy: { ...base.loy, 沈清漪: [100,100] }, fac: { ...base.fac, neige: 100 } });
    const appt = f.ext.appointments.find(a => f.ext.characters.find(c => c.id === a.characterId)?.engineName === "秦惊鸿")!;
    const result = await request(f.id, [
      { op: "unassign", appointmentId: appt.id },
      { op: "set-authority", field: "liuzhong_turns", value: 1 },
    ], f.revision, crypto.randomUUID(), { actor: "沈清漪" });
    expect(result.body.ok).toBe(true);
    if (!result.body.data.applied) continue;
    const after = await readWorld(f.id);
    console.log("新增复验：成行批次微调", result.body.data.verdict, "留中", after.world.auto?.cfg?.liuzhong_turns);
    expect(after.world.auto?.cfg?.liuzhong_turns).toBe(1);
    return;
  }
  throw new Error("未能构造一个成行分支，不能代签此用例");
}, 20_000);

it("撤销启用后原幂等请求不能宣称组织仍启用", async () => {
  const f = await fixture(false), key = crypto.randomUUID();
  const ops = [{ op: "enable-org-ext" }];
  const first = await request(f.id, ops, null, key);
  expect(first.body.ok).toBe(true);
  const res = await undo(new Request("http://local/undo", { method: "POST",
    headers: { "content-type": "application/json", "idempotency-key": crypto.randomUUID() }, body: "{}" }),
    { params: Promise.resolve({ id: f.id }) });
  expect((await res.json()).ok).toBe(true);
  const after = await readWorld(f.id);
  expect(after.world.org_ext).toBeUndefined();
  const replay = await request(f.id, ops, null, key);
  console.log("新增复验：撤销后的幂等返回", replay.body);
  expect(replay.body.ok && replay.body.data?.enabled && !replay.body.data?.voided).toBe(false);
});

it("角色页实际部门展开后仍能移动真实兄弟组织", () => {
  const a = { id: "u_a", name: "户部", parentId: "root", offices: [], headcount: 0, vacant: true, factions: [] };
  const b = { ...a, id: "u_b", name: "兵部" };
  const actual = departmentUnits({ units: [a,b], members: new Map(), source: "roster", sparse: false });
  const result = moveDepartment(actual, {}, actual[1]!, -1);
  console.log("新增复验：经过角色页实际展开", actual.map(u => ({ name: u.name, parent: u.parent, group: departmentGroupKey(u) })), result);
  expect(result).not.toBeNull();
});

it("技术启用不得顺带变更旧档实际使用的默认官职", async () => {
  const f = await fixture(false, true);
  const meta = await state.meta();
  const result = await request(f.id, [{ op: "enable-org-ext" }], null);
  expect(result.body.ok).toBe(true);
  const after = await readWorld(f.id);
  const changes = after.world.roster.filter((r: any) => r.post !== meta.roster[r.name])
    .map((r: any) => ({ name: r.name, before: meta.roster[r.name], after: r.post }));
  console.log("新增复验：技术启用的默认官职差异", changes);
  expect(changes).toEqual([]);
});

it("分管微调成功后重新投影不能覆盖已接受的新值", async () => {
  const f = await fixture();
  const result = await request(f.id, [
    { op: "set-authority", field: "roster.fen", value: { name: "秦惊鸿", value: "新增验收分管" } },
  ], f.revision);
  expect(result.body.ok).toBe(true);
  expect(result.body.data.applied).toBe(true);
  const after = await readWorld(f.id);
  expect(after.world.roster.find((r: any) => r.name === "秦惊鸿").fen).toBe("新增验收分管");
});

it("撤销派单后组织未变也不能回放成仍已投递", async () => {
  const auto = JSON.parse(execFileSync("python3", ["-c", "import auto,json; print(json.dumps(auto.new_auto()))"], { encoding: "utf8" }));
  const f = await fixture(true, false, { auto });
  const before = await readWorld(f.id);
  const key = crypto.randomUUID();
  const makeReq = () => new Request("http://local/dispatch", { method: "POST",
    headers: { "content-type": "application/json", "idempotency-key": key },
    body: JSON.stringify({ mode: "event", seed: 4 }) });
  const params = { params: Promise.resolve({ id: f.id }) };
  const first = await (await dispatch(makeReq(), params)).json();
  expect(first.ok, JSON.stringify(first)).toBe(true);
  expect(first.data.persisted).toBe(true);
  const res = await undo(new Request("http://local/undo", { method: "POST",
    headers: { "content-type": "application/json", "idempotency-key": crypto.randomUUID() }, body: "{}" }), params);
  expect((await res.json()).ok).toBe(true);
  const after = await readWorld(f.id);
  expect(after.world.evn).toBe(before.world.evn);
  expect(after.world.org_ext).toEqual(before.world.org_ext);
  const replay = await (await dispatch(makeReq(), params)).json();
  expect(replay.ok && replay.data.persisted && !replay.data.voided).toBe(false);
});
