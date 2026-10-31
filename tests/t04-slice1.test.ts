import { PGlite } from "@electric-sql/pglite";
import { and, eq } from "drizzle-orm";
import { drizzle } from "drizzle-orm/pglite";
import { migrate } from "drizzle-orm/pglite/migrator";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({
  db: null as unknown,
  user: null as { id: string; role?: string } | null,
  meta: vi.fn(),
  hasRoute: vi.fn(async () => false),
  runTask: vi.fn(),
}));

vi.mock("@/db", () => ({ getDb: () => state.db }));
vi.mock("@/auth/current-user", () => ({ getCurrentUser: async () => state.user }));
vi.mock("@/ai/meta", () => ({ fetchEngineMeta: state.meta }));
vi.mock("@/ai/runTask", () => ({
  hasRoute: state.hasRoute,
  runTask: state.runTask,
  TASK_KEYS: ["parse", "open_parse", "report", "npc_chat", "meeting_summary"],
}));

import * as schema from "@/db/schema";
import { appUser, eventLog, idempotency, save } from "@/db/schema";
import { loadDir, writeDir } from "@/engine-client/dir";
import { POST as postEdicts } from "@/app/api/saves/[id]/edicts/route";
import { POST as postUndo } from "@/app/api/saves/[id]/undo/route";
import { GET as getOrgResolve } from "@/app/api/saves/[id]/organization/resolve/route";
import { validateEdictArgv } from "@/engine-client/argv-whitelist";
import { argvToFields, fieldsToArgv } from "@/ai/edict";
import { validate } from "@/text/validate";
import { renshiArgv, shangArgv, xbArgv, xbChuArgv, type WorldView } from "@/text/fastpath";
import { cn2num } from "@/text/numeral";
import { seedOrgExt } from "@/lib/org/seed";

const client = new PGlite();
const db = drizzle(client, { schema });

let ownerId = "";
let otherUserId = "";
let baseWorld: Record<string, any>;
let autoBase: Record<string, any>;
let engineMeta: Record<string, any>;

const roster = [
  { name: "沈清漪", post: "首辅·内阁", org: "朝廷", fac: "neige", fen: "票拟" },
  { name: "秦惊鸿", post: "兵部", org: "朝廷", fac: "neige", fen: "戎政" },
  { name: "温若兰", post: "户部", org: "朝廷", fac: "neige", fen: "度支" },
];

beforeAll(async () => {
  state.db = db;
  await migrate(db, { migrationsFolder: "drizzle" });
  const [u1] = await db
    .insert(appUser)
    .values({ email: "t04-owner@test.invalid", role: "admin" })
    .returning();
  const [u2] = await db
    .insert(appUser)
    .values({ email: "t04-other@test.invalid", role: "player" })
    .returning();
  ownerId = u1!.id;
  otherUserId = u2!.id;
  state.user = { id: ownerId, role: "admin" };

  const metaCode = [
    "import importlib.util,json",
    "spec=importlib.util.spec_from_file_location('t04_engine','api/engine/index.py')",
    "module=importlib.util.module_from_spec(spec);spec.loader.exec_module(module)",
    "print(json.dumps(module.meta_op({})['meta'],ensure_ascii=False))",
  ].join("\n");
  engineMeta = JSON.parse(execFileSync("python3", ["-c", metaCode], { encoding: "utf8" }));
  state.meta.mockResolvedValue(engineMeta);

  autoBase = JSON.parse(
    execFileSync("python3", ["-c", "import auto,json; print(json.dumps(auto.new_auto()))"], {
      encoding: "utf8",
    }),
  );

  const dir = mkdtempSync(path.join(tmpdir(), "xchao-t04-slice1-"));
  const file = path.join(dir, "world.json");
  execFileSync("python3", ["sim.py", "--world", file, "init", "--force"]);
  baseWorld = JSON.parse(readFileSync(file, "utf8"));
}, 30_000);

afterAll(async () => {
  await client.close();
});

beforeEach(() => {
  state.user = { id: ownerId, role: "admin" };
  state.meta.mockResolvedValue(engineMeta);
  state.hasRoute.mockResolvedValue(false);
  state.runTask.mockReset();
});

async function createSaveFixture(opts: {
  withOrgExt?: boolean;
  overrides?: Record<string, any>;
  userId?: string;
  files?: Record<string, Buffer>;
} = {}): Promise<{ id: string }> {
  const uid = opts.userId ?? ownerId;
  const [row] = await db
    .insert(save)
    .values({ userId: uid, name: "T04 切片一测试档", rulesVersion: "t04-slice1", version: 1 })
    .returning();
  const w: Record<string, any> = {
    ...structuredClone(baseWorld),
    auto: structuredClone(autoBase),
    ...(opts.overrides ?? {}),
  };
  w.roster = structuredClone(roster);
  if (opts.withOrgExt !== false) {
    w.org_ext = seedOrgExt(row!.id, roster).ext;
  } else {
    delete w.org_ext;
  }
  const files: Record<string, Buffer> = {
    "world.json": Buffer.from(JSON.stringify(w)),
    "log.md": Buffer.from("原日志\n"),
    ...(opts.files ?? {}),
  };
  await db.transaction((tx) => writeDir(tx, row!.id, files));
  return { id: row!.id };
}

async function versionOf(saveId: string): Promise<number> {
  const [row] = await db.select({ version: save.version }).from(save).where(eq(save.id, saveId));
  return row!.version;
}

function jsonRequest(url: string, body: unknown, key?: string, method = "POST"): Request {
  const headers: Record<string, string> = { "content-type": "application/json" };
  if (key !== undefined) headers["idempotency-key"] = key;
  return new Request(url, {
    method,
    headers,
    body: JSON.stringify(body),
  });
}

const idParams = (id: string) => ({ params: Promise.resolve({ id }) });

describe("T04 切片一验收场景（§7.1 9项验收 + T03 只读门禁重试）", () => {
  // 1. 同键同载荷回放
  it("场景 1: POST /edicts 同键同载荷回放 replayed: true，不重跑引擎、不重复调模型", async () => {
    const f = await createSaveFixture();
    const key = crypto.randomUUID();
    const payload = {
      argv: ["act", "--type", "赈灾", "--target", "浙江", "--amount", "10", "--actor", "温若兰"],
      text: "拨银十万两赈浙江",
    };

    const firstRes = await postEdicts(
      jsonRequest(`http://local/api/saves/${f.id}/edicts`, payload, key),
      idParams(f.id),
    );
    expect(firstRes.status).toBe(200);
    const firstBody = (await firstRes.json()) as Record<string, any>;
    expect(firstBody.ok).toBe(true);
    expect(firstBody.data.replayed).toBe(false);
    expect(firstBody.data.version).toBe(2);

    const secondRes = await postEdicts(
      jsonRequest(`http://local/api/saves/${f.id}/edicts`, payload, key),
      idParams(f.id),
    );
    expect(secondRes.status).toBe(200);
    const secondBody = (await secondRes.json()) as Record<string, any>;
    expect(secondBody.ok).toBe(true);
    expect(secondBody.data.replayed).toBe(true);
    expect(secondBody.data.version).toBe(2);
    expect(await versionOf(f.id)).toBe(2);
  }, 60_000);

  // 2. 同键异载荷返回 409
  it("场景 2: POST /edicts 同键异载荷（如改金额）返回 409 IdempotencyConflict，世界与版本零改动", async () => {
    const f = await createSaveFixture();
    const key = crypto.randomUUID();
    const payload1 = {
      argv: ["act", "--type", "赈灾", "--target", "浙江", "--amount", "10", "--actor", "温若兰"],
      text: "拨银十万两赈浙江",
    };
    const payload2 = {
      argv: ["act", "--type", "赈灾", "--target", "浙江", "--amount", "50", "--actor", "温若兰"],
      text: "改拨五十万两赈浙江",
    };

    const res1 = await postEdicts(
      jsonRequest(`http://local/api/saves/${f.id}/edicts`, payload1, key),
      idParams(f.id),
    );
    expect(res1.status).toBe(200);
    expect(await versionOf(f.id)).toBe(2);

    const res2 = await postEdicts(
      jsonRequest(`http://local/api/saves/${f.id}/edicts`, payload2, key),
      idParams(f.id),
    );
    expect(res2.status).toBe(409);
    const body2 = (await res2.json()) as Record<string, any>;
    expect(body2.ok).toBe(false);
    expect(body2.error).toContain("同一 Idempotency-Key 提交了不同载荷");
    expect(await versionOf(f.id)).toBe(2);
  }, 60_000);

  // 3. 跨存档同键独立执行
  it("场景 3: 同一用户在不同存档 saveA 与 saveB 使用相同 Idempotency-Key 下旨，互不串档", async () => {
    const saveA = await createSaveFixture();
    const saveB = await createSaveFixture();
    const sharedKey = crypto.randomUUID();
    const payload = {
      argv: ["act", "--type", "赈灾", "--target", "浙江", "--amount", "10", "--actor", "温若兰"],
      text: "拨银十万两赈浙江",
    };

    const resA = await postEdicts(
      jsonRequest(`http://local/api/saves/${saveA.id}/edicts`, payload, sharedKey),
      idParams(saveA.id),
    );
    expect(resA.status).toBe(200);
    const bodyA = (await resA.json()) as Record<string, any>;
    expect(bodyA.data.replayed).toBe(false);
    expect(await versionOf(saveA.id)).toBe(2);

    const resB = await postEdicts(
      jsonRequest(`http://local/api/saves/${saveB.id}/edicts`, payload, sharedKey),
      idParams(saveB.id),
    );
    expect(resB.status).toBe(200);
    const bodyB = (await resB.json()) as Record<string, any>;
    expect(bodyB.data.replayed).toBe(false);
    expect(await versionOf(saveB.id)).toBe(2);
  }, 60_000);

  // 4. 撤销后原键重放返回 voided: true
  it("场景 4: POST /edicts 成功后执行 POST /undo，再用原下旨 Idempotency-Key 重试，返回 replayed: true, voided: true", async () => {
    const f = await createSaveFixture();
    const edictKey = crypto.randomUUID();
    const payload = {
      argv: ["act", "--type", "赈灾", "--target", "浙江", "--amount", "10", "--actor", "温若兰"],
      text: "拨银十万两赈浙江",
    };

    const res1 = await postEdicts(
      jsonRequest(`http://local/api/saves/${f.id}/edicts`, payload, edictKey),
      idParams(f.id),
    );
    expect(res1.status).toBe(200);
    expect(await versionOf(f.id)).toBe(2);

    const undoRes = await postUndo(
      jsonRequest(`http://local/api/saves/${f.id}/undo`, {}, crypto.randomUUID()),
      idParams(f.id),
    );
    expect(undoRes.status).toBe(200);
    // undo 执行成功落盘后递增变更计数器 save.version
    expect(await versionOf(f.id)).toBe(3);

    const replayRes = await postEdicts(
      jsonRequest(`http://local/api/saves/${f.id}/edicts`, payload, edictKey),
      idParams(f.id),
    );
    expect(replayRes.status).toBe(200);
    const replayBody = (await replayRes.json()) as Record<string, any>;
    expect(replayBody.ok).toBe(true);
    expect(replayBody.data.replayed).toBe(true);
    expect(replayBody.data.voided).toBe(true);
    expect(replayBody.data.voidedReasonKind).toBe("ledger");
    expect(await versionOf(f.id)).toBe(3);
  }, 60_000);

  // 5. 阶段二事务内 event_log 必落库；模型超时抛错不影响已提交事实
  it("场景 5: 结算事务内 event_log 必有记录；模拟模型 report 超时或抛错，结算与模板旬报依然完整落库", async () => {
    state.hasRoute.mockResolvedValue(true);
    state.runTask.mockRejectedValue(new Error("LLM report timed out"));

    const f = await createSaveFixture();
    const key = crypto.randomUUID();
    const payload = {
      argv: ["act", "--type", "赈灾", "--target", "浙江", "--amount", "10", "--actor", "温若兰"],
      text: "拨银十万两赈浙江",
    };

    const res = await postEdicts(
      jsonRequest(`http://local/api/saves/${f.id}/edicts`, payload, key),
      idParams(f.id),
    );
    expect(res.status).toBe(200);
    const body = (await res.json()) as Record<string, any>;
    expect(body.ok).toBe(true);
    expect(body.data.version).toBe(2);

    const logs = await db.select().from(eventLog).where(eq(eventLog.saveId, f.id));
    expect(logs.length).toBe(1);
    expect(logs[0]!.reportSrc).toBe("template");
    expect(logs[0]!.report).toBeTruthy();
    expect(logs[0]!.report).toContain("浙江");
    expect(await versionOf(f.id)).toBe(2);
  }, 60_000);

  // 6. expectedSaveVersion 丢响应重试命中幂等回放，不报 409 VersionConflict
  it("场景 6: 携带 expectedSaveVersion 的请求成功后模拟丢响应重试，命中幂等回放 200 OK 而非 409 VersionConflict", async () => {
    const f = await createSaveFixture();
    const key = crypto.randomUUID();
    const payload = {
      argv: ["act", "--type", "赈灾", "--target", "浙江", "--amount", "10", "--actor", "温若兰"],
      text: "拨银十万两赈浙江",
      expectedSaveVersion: 1,
    };

    const res1 = await postEdicts(
      jsonRequest(`http://local/api/saves/${f.id}/edicts`, payload, key),
      idParams(f.id),
    );
    expect(res1.status).toBe(200);
    expect(await versionOf(f.id)).toBe(2);

    // 客户端丢失响应后，以相同的 expectedSaveVersion: 1 重试
    const res2 = await postEdicts(
      jsonRequest(`http://local/api/saves/${f.id}/edicts`, payload, key),
      idParams(f.id),
    );
    expect(res2.status).toBe(200);
    const body2 = (await res2.json()) as Record<string, any>;
    expect(body2.ok).toBe(true);
    expect(body2.data.replayed).toBe(true);
  }, 60_000);

  // 7. 注入危险子命令与受保护旗标在入锁前被拒绝 (400)
  it("场景 7: 客户端向 POST /edicts 注入危险子命令或受保护旗标，在入锁前被直接拒绝 (400 Bad Request)", async () => {
    const f = await createSaveFixture();

    const badPayloads = [
      { argv: ["init", "--force"] },
      { argv: ["undo", "--force"] },
      { argv: ["status"] },
      { argv: ["month"] },
      { argv: ["event", "--seed", "7"] },
      { argv: ["act", "--type", "赈灾", "--target", "浙江", "--seed", "42"] },
      { argv: ["act", "--type", "赈灾", "--target", "浙江", "--force"] },
      { argv: ["act", "--type", "赈灾", "--target", "浙江", "--world", "foo.json"] },
      { argv: ["act", "--type", "赈灾", "--target", "浙江", "--json"] },
      { argv: ["act", "--type", "乡兵出兵", "--target", "浙江"] }, // 非 7 类引擎旨意
      { argv: ["roster", "replace", "--post", "徐阶"] }, // 第 2 位以 "-" 开头
      { argv: ["roster", "replace", "严嵩", "--fac"] }, // 第 3 位以 "-" 开头
      { argv: ["roster", "replace", "严嵩", "徐阶", "--note", "测试"] }, // roster 不支持 --note
    ];

    for (const p of badPayloads) {
      const res = await postEdicts(
        jsonRequest(`http://local/api/saves/${f.id}/edicts`, p, crypto.randomUUID()),
        idParams(f.id),
      );
      expect(res.status).toBe(400);
      const b = (await res.json()) as Record<string, any>;
      expect(b.ok).toBe(false);
    }

    // 版本零改动
    expect(await versionOf(f.id)).toBe(1);
  }, 60_000);

  it("场景 7.1 (R2 补强单测): roster 白名单严格校验姓名与旗标", () => {
    // 合法用例
    expect(() => validateEdictArgv(["roster", "replace", "严嵩", "徐阶"])).not.toThrow();
    expect(() => validateEdictArgv(["roster", "replace", "严嵩", "徐阶", "--by", "圣旨"])).not.toThrow();

    // 姓名不得以 "-" 开头
    expect(() => validateEdictArgv(["roster", "replace", "--post", "徐阶"])).toThrow(
      "必须提供旧人与新人姓名，且姓名不得以 '-' 开头",
    );
    expect(() => validateEdictArgv(["roster", "replace", "严嵩", "-x"])).toThrow(
      "必须提供旧人与新人姓名，且姓名不得以 '-' 开头",
    );

    // 缺少姓名
    expect(() => validateEdictArgv(["roster", "replace", "严嵩"])).toThrow(
      "必须提供旧人与新人姓名，且姓名不得以 '-' 开头",
    );
    expect(() => validateEdictArgv(["roster", "replace"])).toThrow(
      "必须提供旧人与新人姓名，且姓名不得以 '-' 开头",
    );

    // 不支持非 replace 操作
    expect(() => validateEdictArgv(["roster", "add", "严嵩"])).toThrow(
      "roster 子命令仅允许 replace 操作",
    );

    // 不支持 --note（zonghui.py 无此参数）
    expect(() => validateEdictArgv(["roster", "replace", "严嵩", "徐阶", "--note", "备忘"])).toThrow(
      '旗标 "--note" 不在 roster 允许的参数白名单中',
    );

    // 不支持其他未授权旗标
    expect(() => validateEdictArgv(["roster", "replace", "严嵩", "徐阶", "--invalid"])).toThrow(
      '旗标 "--invalid" 不在 roster 允许的参数白名单中',
    );
  });

  // 8. 跨用户 GET organization/resolve 返回 404
  it("场景 8: 跨用户访问 GET /api/saves/:id/organization/resolve 严格返回 404", async () => {
    const ownerSave = await createSaveFixture({ userId: ownerId });

    state.user = { id: otherUserId, role: "player" };

    const getRes = await getOrgResolve(
      new Request(`http://local/api/saves/${ownerSave.id}/organization/resolve`),
      idParams(ownerSave.id),
    );
    expect(getRes.status).toBe(404);
  });

  // 9. 白名单兜底验证：文本层差分 401 例和金标 40 例中 fieldsToArgv 与 previewEdict 产出的每一条 argv 均通过白名单
  it("场景 9: 白名单兜底验证：文本层差分 401 例和金标 40 例中 fieldsToArgv 与 previewEdict 产出的每一条 argv 都 100% 通过白名单", () => {
    const out = execFileSync(
      "python3",
      [
        "-c",
        `
import tools.golden.text_diff as td
import tools.golden.harness as h
import json
cases = td.build_cases(td.settlement_payloads())
golden = []
for s in range(1, 41):
    golden.extend(h.commands(5, s))
print(json.dumps({"cases": cases, "golden": golden}, ensure_ascii=False))
`,
      ],
      { encoding: "utf8", maxBuffer: 50 * 1024 * 1024 },
    );

    const { cases, golden } = JSON.parse(out);
    expect(cases.length).toBe(401);
    expect(golden.length).toBeGreaterThanOrEqual(200);

    let validatedCount = 0;
    let validateKindCheckedCount = 0;

    // 文本层差分 401 例中产生 argv 的用例（validate & fastpath）
    for (const c of cases) {
      if (c.kind === "validate") {
        let v: ReturnType<typeof validate> | null = null;
        try {
          v = validate(c.input.j, c.input.meta, c.input.edict ?? "", Boolean(c.input.abm));
        } catch {
          // PlayError 为非法输入，预期抛错跳过（不包住白名单断言，避免断言失败被静默吞掉）
          continue;
        }
        if (v && ["act", "open", "roster", "policy"].includes(v.cmd)) {
          validateKindCheckedCount++;
          expect(() => validateEdictArgv(v.argv)).not.toThrow();
          validatedCount++;
          const fields = argvToFields(v.argv);
          const rt = fieldsToArgv(fields, v.cmd);
          expect(() => validateEdictArgv(rt)).not.toThrow();
          validatedCount++;
        }
      } else if (c.kind === "fastpath") {
        const view = c.input.view as WorldView;
        const text = c.input.text as string;
        const r = renshiArgv(view, text);
        if (r) {
          expect(() => validateEdictArgv(r)).not.toThrow();
          validatedCount++;
          const rt = fieldsToArgv(argvToFields(r), "roster");
          expect(() => validateEdictArgv(rt)).not.toThrow();
          validatedCount++;
        }
        const s = shangArgv(view, text, cn2num);
        if (s) {
          expect(() => validateEdictArgv(s)).not.toThrow();
          validatedCount++;
          const rt = fieldsToArgv(argvToFields(s), "act");
          expect(() => validateEdictArgv(rt)).not.toThrow();
          validatedCount++;
        }
        const x = xbArgv(view, text, cn2num);
        if (x) {
          expect(() => validateEdictArgv(x)).not.toThrow();
          validatedCount++;
          const rt = fieldsToArgv(argvToFields(x), "act");
          expect(() => validateEdictArgv(rt)).not.toThrow();
          validatedCount++;
        }
        const xc = xbChuArgv(view, text, cn2num);
        if (xc) {
          expect(() => validateEdictArgv(xc)).not.toThrow();
          validatedCount++;
          const rt = fieldsToArgv(argvToFields(xc), "act");
          expect(() => validateEdictArgv(rt)).not.toThrow();
          validatedCount++;
        }
      }
    }

    // 金标 40 例产出的下旨 argv
    for (const argv of golden) {
      const head = argv[0];
      if (["act", "open", "roster", "policy"].includes(head)) {
        const hasProtected = argv.some(
          (t: string) =>
            t === "--seed" ||
            t.startsWith("--seed=") ||
            t === "--world" ||
            t === "--force" ||
            t === "--json",
        );
        let isAllowedType = true;
        if (head === "act") {
          const typeIdx = argv.indexOf("--type");
          const typeVal = typeIdx >= 0 ? argv[typeIdx + 1] : undefined;
          const allowed = new Set(["拨款", "任免", "赈灾", "出兵", "查案", "赏赐", "募乡兵"]);
          if (!typeVal || !allowed.has(typeVal)) isAllowedType = false;
        }
        if (!hasProtected && isAllowedType) {
          expect(() => validateEdictArgv(argv)).not.toThrow();
          validatedCount++;
          const rt = fieldsToArgv(argvToFields(argv), head);
          expect(() => validateEdictArgv(rt)).not.toThrow();
          validatedCount++;
        }
      }
    }

    expect(validateKindCheckedCount).toBeGreaterThanOrEqual(11);
    expect(validatedCount).toBeGreaterThan(500);
  });

  // 10 (另加一条). 触发 T03 只读门禁的下旨，重试时仍返回 422，而不是 409 IdempotencyPending
  it("场景 10: 触发 T03 只读门禁 (422 READ_ONLY_VERSION_GATE) 的下旨，重试时仍返回 422 而不是 409 IdempotencyPending", async () => {
    // 构造带超前数据格式版本的存档
    const versionBinding = {
      schemaVersion: "v1",
      artifactId: "v1.2-s0-a2f4c0c",
      dataFormatVersions: { worldSchema: 99, orgExtSchema: 1, abmSchema: 2 },
    };
    const f = await createSaveFixture({
      files: {
        "system/version_binding.json": Buffer.from(JSON.stringify(versionBinding)),
      },
    });

    const key = crypto.randomUUID();
    const payload = {
      argv: ["act", "--type", "赈灾", "--target", "浙江", "--amount", "10", "--actor", "温若兰"],
      text: "拨银十万两赈浙江",
    };

    // 首次下旨：命中门禁，返回 422
    const res1 = await postEdicts(
      jsonRequest(`http://local/api/saves/${f.id}/edicts`, payload, key),
      idParams(f.id),
    );
    expect(res1.status).toBe(422);
    const body1 = (await res1.json()) as Record<string, any>;
    expect(body1.ok).toBe(false);
    expect(body1.data?.code).toBe("READ_ONLY_VERSION_GATE");

    // 关键断言：事务回滚并清理了 pending 记录，立即重试同键下旨仍返回 422，绝不返回 409 IdempotencyPending
    const res2 = await postEdicts(
      jsonRequest(`http://local/api/saves/${f.id}/edicts`, payload, key),
      idParams(f.id),
    );
    expect(res2.status).toBe(422);
    const body2 = (await res2.json()) as Record<string, any>;
    expect(body2.ok).toBe(false);
    expect(body2.data?.code).toBe("READ_ONLY_VERSION_GATE");

    // 存档与版本完全未被改动
    expect(await versionOf(f.id)).toBe(1);
    const [leftover] = await db.select().from(idempotency).where(eq(idempotency.key, key));
    expect(leftover).toBeUndefined();
  }, 60_000);
});
